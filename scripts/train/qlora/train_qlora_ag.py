#!/usr/bin/env python3
"""AG QLoRA — train a home_code agent (stream AG: multi-turn messages + tools) on gemma-4-E4B.

Rows come from home_code `node scripts/home.mjs agent-train build <agent>`: already privacy-gated,
held-out test questions removed, written OUTSIDE OneDrive. Each row is rendered through the model's
own chat template WITH its tools (format.encode_ag), so the training text is byte-for-byte what LM
Studio renders at serve time; loss falls only on the model's own turns (tool calls and answers),
never on the system prompt, tool declarations, user turns or tool results.

Same proven gemma-4 recipe as train_qlora_p5.py (FastModel, 4-bit base, the Processor's inner
GemmaTokenizer, bf16, plain HF Trainer over pre-tokenized rows, batch 1, one GPU job).

AG_INIT_ADAPTER continues training an existing LoRA (e.g. the EP-A tool-use tune) instead of
starting from zero: a fresh LoRA of the SAME rank/alpha/targets is created through unsloth (so its
training patches apply) and the saved weights are loaded into it; the load is checked, not trusted.

Run from a vcvars64 shell in the gemma-4 venv (transformers==5.5.0, unsloth==2026.8.5):
    set AG_TRAIN=F:/training/agents/librarian/<rows>/train.jsonl
    set AG_OUT=F:/training/agents/librarian/runs/<run>
    set AG_INIT_ADAPTER=F:/training/agents/librarian/base/epa-adapter   (optional)
    python scripts/train/qlora/train_qlora_ag.py

AG_DEV (owner 12-16: "efficient and not overfitted"): held-out rows scored every AG_EVAL_STEPS steps
(and once before the first step); training stops after AG_PATIENCE scores in a row without a new
best, and the BEST checkpoint (not the last) becomes the adapter. The trainer never reloads a
checkpoint into the live model: the best one is chosen from disk afterwards, so nothing unsloth
patched is re-initialised.
"""

import json
import os
import time
from pathlib import Path

os.environ.setdefault("HF_HOME", r"F:/hf-cache")
os.environ.setdefault("HF_HUB_OFFLINE", "1")

HERE = Path(__file__).resolve().parent
TRAIN_FILE = os.environ.get("AG_TRAIN", "")
OUT = Path(os.environ.get("AG_OUT", ""))
INIT = os.environ.get("AG_INIT_ADAPTER", "")
BASE_MODEL = os.environ.get("AG_BASE", "unsloth/gemma-4-E4B-it-unsloth-bnb-4bit")
MAX_SEQ = int(os.environ.get("AG_MAX_SEQ", "4096"))
EPOCHS = float(os.environ.get("AG_EPOCHS", "1"))
LR = float(os.environ.get("AG_LR", "1e-4"))
GRAD_ACCUM = int(os.environ.get("AG_GRAD_ACCUM", "8"))
MAX_ROWS = int(os.environ.get("AG_MAX_ROWS", "0"))  # smoke cap; 0 = all
DEV_FILE = os.environ.get("AG_DEV", "")
EVAL_STEPS = int(os.environ.get("AG_EVAL_STEPS", "10"))
PATIENCE = int(os.environ.get("AG_PATIENCE", "3"))
DEV_MAX = int(os.environ.get("AG_DEV_MAX", "40"))  # dev rows scored per check (bounded cost)
MIN_DELTA = float(os.environ.get("AG_MIN_DELTA", "0.0005"))
# Eval builds the full 262k-wide logits (training's fused loss does not): at 4,096 tokens that is a
# 4 GiB tensor and the 16 GB card runs out (12-16). Dev rows longer than this are left out, counted.
DEV_MAX_TOKENS = int(os.environ.get("AG_DEV_MAX_TOKENS", "2048"))
# 12-17: the run stalled at step 66 with 15.6 GB dedicated + 7 GB SHARED (Windows paging GPU memory
# to RAM, 0.1 GB RAM free): the caching allocator grows over many row lengths. The cache is released
# after EVERY step, and AG_RESUME continues from a saved checkpoint with its dev history.
RESUME = os.environ.get("AG_RESUME", "")
# 12-17: on the 16 GB T480 both v5 runs slowed from step 61 and stalled at step 66 (GPU memory paged
# into system RAM). Training rows over this length are left out and counted; 0 = keep every row.
TRAIN_MAX_TOKENS = int(os.environ.get("AG_TRAIN_MAX_TOKENS", "0"))
# Releasing the cache after EVERY step made it worse on Windows (12-17): memory handed back to the
# driver came back as shared (system RAM) memory and steps slowed 45 s -> 100 s+. Default = release
# only around dev checks, which ran steps 1-60 at a steady 43 s.
RELEASE_EVERY_STEP = os.environ.get("AG_RELEASE_EVERY_STEP", "0") == "1"
# Mid-run checks hung (12-17): after steps on 3.9k-token rows the caching allocator held ~15.8 of
# 15.9 GB, the eval's logits did not fit, and the GPU sat idle while Windows paged its memory. The
# cache is released before every check and after it, so each check starts as clean as step 0's.
TARGETS = ["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"]
RANK, ALPHA, SEED = 16, 16, 3407

import format as fmt  # noqa: E402  shared with eval


def refuse_onedrive(p, what):
    if "onedrive" in str(Path(p).resolve()).lower():
        raise SystemExit(f"[ag] {what} is under OneDrive ({p}); training rows and runs stay outside it")


def load_rows(path):
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


class DevStop:
    """Stop after `patience` dev scores in a row that do not beat the best by `min_delta`."""

    def __init__(self, patience, min_delta):
        self.patience, self.min_delta = patience, min_delta
        self.best, self.best_step, self.bad, self.history = None, None, 0, []

    def see(self, step, loss):
        self.history.append({"step": step, "dev_loss": round(float(loss), 5)})
        if self.best is None or loss < self.best - self.min_delta:
            self.best, self.best_step, self.bad = float(loss), step, 0
            return False
        self.bad += 1
        return self.bad >= self.patience


def fit_dev(examples, max_tokens):
    """Dev rows that fit the eval memory budget, and how many were left out."""
    kept = [e for e in examples if len(e["input_ids"]) <= max_tokens]
    return kept, len(examples) - len(kept)


def dev_history_from(checkpoint):
    """The dev scores a checkpoint's run had logged (step 0 included), to carry early stopping across a resume."""
    state = json.loads((Path(checkpoint) / "trainer_state.json").read_text(encoding="utf-8"))
    return [(int(h["step"]), float(h["eval_loss"])) for h in state.get("log_history", []) if "eval_loss" in h]


def pad_fixed(examples, pad_id, multiple=512, cap=None):
    """Pad every dev row to ONE length (the longest, rounded up). On this ROCm stack each new
    sequence length compiles a kernel: unpadded dev rows took ~97 s each (12-16), one shape ~1 s.
    Pads are masked out and never scored."""
    if not examples:
        return examples, 0
    width = -(-max(len(e["input_ids"]) for e in examples) // multiple) * multiple
    if cap:
        width = min(width, cap)  # never wider than the memory budget (rows were already fitted to it)
    out = []
    for e in examples:
        k = width - len(e["input_ids"])
        out.append({"input_ids": e["input_ids"] + [pad_id] * k, "labels": e["labels"] + [fmt.IGNORE] * k,
                    "attention_mask": e["attention_mask"] + [0] * k})
    return out, width


def pick_best(trainer_dir, best_step):
    """The saved checkpoint for the best dev score; refuses if it was not saved."""
    ck = Path(trainer_dir) / f"checkpoint-{best_step}"
    if best_step == 0:
        return None  # the starting adapter was best: training did not help
    if not (ck / "adapter_model.safetensors").exists():
        raise SystemExit(f"[ag] best dev score was at step {best_step} but {ck} holds no adapter")
    return ck


def load_init_adapter(model, init_dir):
    """Load saved LoRA weights into the fresh unsloth LoRA. Returns counts; raises on mismatch."""
    from peft import set_peft_model_state_dict
    from safetensors.torch import load_file

    cfg = json.loads((Path(init_dir) / "adapter_config.json").read_text(encoding="utf-8"))
    if cfg.get("r") != RANK or cfg.get("lora_alpha") != ALPHA or sorted(cfg.get("target_modules", [])) != sorted(TARGETS):
        raise SystemExit(f"[ag] init adapter shape differs (r={cfg.get('r')} alpha={cfg.get('lora_alpha')} "
                         f"targets={cfg.get('target_modules')}); refusing to mix")
    if cfg.get("base_model_name_or_path") != BASE_MODEL:
        raise SystemExit(f"[ag] init adapter was trained on {cfg.get('base_model_name_or_path')}, not {BASE_MODEL}")
    sd = load_file(str(Path(init_dir) / "adapter_model.safetensors"))
    res = set_peft_model_state_dict(model, sd)
    if res.unexpected_keys:
        raise SystemExit(f"[ag] {len(res.unexpected_keys)} adapter tensors did not match the model")
    lora = [n for n, _ in model.named_parameters() if "lora_" in n]
    missing_lora = [k for k in res.missing_keys if "lora_" in k]
    if missing_lora:
        raise SystemExit(f"[ag] {len(missing_lora)} LoRA tensors were not loaded")
    # Every saved tensor must now sit in the model bit-for-bit. (Not "every lora_B is non-zero":
    # the saved adapter itself has zero B on the vision/audio towers and on the KV-shared text
    # layers, which text-only training never reaches.)
    import torch
    params = dict(model.named_parameters())
    differ = 0
    for k, v in sd.items():
        mk = k.replace(".lora_A.weight", ".lora_A.default.weight").replace(".lora_B.weight", ".lora_B.default.weight")
        p = params.get(mk)
        if p is None or not torch.equal(p.detach().to("cpu", v.dtype), v):
            differ += 1
    if differ:
        raise SystemExit(f"[ag] {differ}/{len(sd)} adapter tensors are missing or differ after load")
    nonzero_b = sum(1 for k, v in sd.items() if "lora_B" in k and v.abs().sum().item() > 0)
    return {"tensors_loaded": len(sd), "tensors_equal": len(sd), "lora_params": len(lora), "lora_B_nonzero": nonzero_b}


def main() -> int:
    if not TRAIN_FILE or not str(OUT) or str(OUT) == ".":
        raise SystemExit("[ag] set AG_TRAIN and AG_OUT")
    refuse_onedrive(TRAIN_FILE, "AG_TRAIN")
    if DEV_FILE:
        refuse_onedrive(DEV_FILE, "AG_DEV")
    refuse_onedrive(OUT, "AG_OUT")
    OUT.mkdir(parents=True, exist_ok=True)

    import torch
    if not torch.cuda.is_available():
        raise SystemExit("[ag] torch.cuda not available — attach the eGPU; aborting")
    props = torch.cuda.get_device_properties(0)
    arch = getattr(props, "gcnArchName", "") or ""
    vram = round(props.total_memory / 1024**3, 2)
    print(f"[ag] device={arch} vram={vram}GiB torch={torch.__version__} hip={torch.version.hip}")

    from unsloth import FastModel
    from datasets import Dataset
    from transformers import DataCollatorForSeq2Seq, Trainer, TrainerCallback, TrainingArguments

    model, processor = FastModel.from_pretrained(
        model_name=BASE_MODEL, max_seq_length=MAX_SEQ, load_in_4bit=True,
        dtype=torch.bfloat16, full_finetuning=False,
    )
    tokenizer = getattr(processor, "tokenizer", processor)
    model = FastModel.get_peft_model(
        model, r=RANK, lora_alpha=ALPHA, lora_dropout=0.0, bias="none", target_modules=TARGETS,
        use_gradient_checkpointing="unsloth", random_state=SEED,
    )
    init_info = load_init_adapter(model, INIT) if INIT else None
    if init_info:
        print(f"[ag] continued from {INIT}: {init_info}")
    trainable = sum(p.numel() for p in model.parameters() if p.requires_grad)
    if not trainable:
        raise SystemExit("[ag] no trainable parameters")

    rows = load_rows(TRAIN_FILE)
    if MAX_ROWS:
        rows = rows[:MAX_ROWS]
        print(f"[ag] SMOKE: capped to {len(rows)} rows")
    bad = [r.get("id") for r in rows if not fmt.is_ag(r)]
    if bad:
        raise SystemExit(f"[ag] {len(bad)} rows are not stream AG")
    def encode(rs):
        ex, ls, lt = [], [], 0
        for r in rs:
            input_ids, labels = fmt.encode_ag(r, tokenizer, MAX_SEQ)  # raises on template drift / overlength
            ex.append({"input_ids": input_ids, "labels": labels, "attention_mask": [1] * len(input_ids)})
            ls.append(len(input_ids))
            lt += sum(1 for x in labels if x != fmt.IGNORE)
        return ex, ls, lt

    examples, lens, learned = encode(rows)
    train_skipped = 0
    if TRAIN_MAX_TOKENS:
        examples, train_skipped = fit_dev(examples, TRAIN_MAX_TOKENS)
        lens = [len(e["input_ids"]) for e in examples]
        learned = sum(1 for e in examples for x in e["labels"] if x != fmt.IGNORE)
        print(f"[ag] training rows over {TRAIN_MAX_TOKENS} tokens left out: {train_skipped}")
    ds = Dataset.from_list(examples)
    dev_ds, dev_rows, dev_skipped = None, 0, 0
    if DEV_FILE:
        dev = load_rows(DEV_FILE)
        if any(not fmt.is_ag(r) for r in dev):
            raise SystemExit("[ag] dev rows are not stream AG")
        train_ids = {r.get("id") for r in rows}
        if any(r.get("id") in train_ids for r in dev):
            raise SystemExit("[ag] a dev row is also a training row")
        pad_id = tokenizer.pad_token_id if tokenizer.pad_token_id is not None else tokenizer.eos_token_id
        dev_fit, dev_skipped = fit_dev(encode(dev)[0], DEV_MAX_TOKENS)
        dev_fit = dev_fit[: DEV_MAX] if DEV_MAX else dev_fit
        if not dev_fit:
            raise SystemExit(f"[ag] no dev row fits {DEV_MAX_TOKENS} tokens")
        dev_ex, dev_width = pad_fixed(dev_fit, pad_id, cap=DEV_MAX_TOKENS)
        dev_ds, dev_rows = Dataset.from_list(dev_ex), len(dev_fit)
        print(f"[ag] dev rows={dev_rows} padded to {dev_width} tokens (one shape); {dev_skipped} longer rows left out")
    print(f"[ag] rows={len(examples)} tokens max={max(lens)} mean={sum(lens)//len(lens)} learned={learned} "
          f"epochs={EPOCHS} lr={LR} ga={GRAD_ACCUM} trainable={trainable}")

    collator = DataCollatorForSeq2Seq(tokenizer, label_pad_token_id=fmt.IGNORE, padding=True)
    stop = DevStop(PATIENCE, MIN_DELTA)

    def release():
        import gc
        gc.collect()
        torch.cuda.empty_cache()

    class DevStopCallback(TrainerCallback):
        def on_step_end(self, args, state, control, **kw):
            if RELEASE_EVERY_STEP or state.global_step % every == 0:  # a check follows this step
                release()

        def on_evaluate(self, args, state, control, metrics=None, **kw):
            release()
            if metrics and "eval_loss" in metrics and stop.see(state.global_step, metrics["eval_loss"]):
                print(f"[ag] dev loss has not improved for {PATIENCE} checks: stopping at step {state.global_step}")
                control.should_training_stop = True

    every = EVAL_STEPS if dev_ds is not None else 50
    trainer = Trainer(
        model=model, train_dataset=ds, eval_dataset=dev_ds, data_collator=collator,
        callbacks=[DevStopCallback()] if dev_ds is not None else [],
        args=TrainingArguments(
            num_train_epochs=EPOCHS, per_device_train_batch_size=1, gradient_accumulation_steps=GRAD_ACCUM,
            warmup_ratio=0.05, learning_rate=LR, logging_steps=5,
            optim="adamw_8bit", weight_decay=0.01, lr_scheduler_type="cosine",
            seed=SEED, dataloader_num_workers=0, bf16=True, fp16=False,
            save_strategy="steps", save_steps=every, save_total_limit=None if dev_ds is not None else 2,
            eval_strategy="steps" if dev_ds is not None else "no", eval_steps=every if dev_ds is not None else None,
            per_device_eval_batch_size=1, prediction_loss_only=True,  # never keep 262k-wide logits
            output_dir=str(OUT / "trainer"), report_to="none",
        ),
    )
    t0 = time.time()
    if dev_ds is not None and RESUME:
        for st, v in dev_history_from(RESUME):
            stop.see(st, v)
        print(f"[ag] resuming from {RESUME}: dev history {stop.history}, best step {stop.best_step}")
    elif dev_ds is not None:
        start = trainer.evaluate()["eval_loss"]  # the starting adapter's dev score is step 0
        stop.see(0, start)
        print(f"[ag] dev loss before training: {start:.5f} over {dev_rows} rows")
    trainer.train(resume_from_checkpoint=RESUME or None)
    wall = time.time() - t0

    losses = [round(float(h["loss"]), 5) for h in trainer.state.log_history if "loss" in h]
    adapter_dir = OUT / "adapter"
    chosen = "last step"
    if dev_ds is not None:
        best = pick_best(OUT / "trainer", stop.best_step)
        if best is None:
            chosen = "none: the starting adapter scored best on dev, so no new adapter is written"
            adapter_dir = None
        else:
            import shutil
            shutil.copytree(best, adapter_dir, dirs_exist_ok=True,
                            ignore=shutil.ignore_patterns("optimizer.pt", "scheduler.pt", "rng_state.pth", "training_args.bin"))
            chosen = f"best dev score, {best.name}"
    else:
        model.save_pretrained(str(adapter_dir))
        tokenizer.save_pretrained(str(adapter_dir))
    result = {
        "schema": "aamp.agent_train_result/1",
        "base_model": BASE_MODEL, "init_adapter": INIT or None, "init_check": init_info,
        "train_file": TRAIN_FILE, "resumed_from": RESUME or None,
        "train_rows_left_out_too_long": train_skipped, "train_max_tokens": TRAIN_MAX_TOKENS or None, "rocm_build": f"torch {torch.__version__} / hip {torch.version.hip}",
        "device": arch, "vram_gib": vram, "rows": len(examples),
        "tokens": {"max": max(lens), "mean": sum(lens) // len(lens), "learned": learned},
        "hparams": {"rank": RANK, "lora_alpha": ALPHA, "lr": LR, "schedule": "cosine", "max_seq": MAX_SEQ,
                    "epochs": EPOCHS, "batch": 1, "grad_accum": GRAD_ACCUM, "seed": SEED,
                    "masking": "assistant_turns_only (loss:false turns excluded)", "dtype": "bf16",
                    "loader": "unsloth.FastModel", "format": "chat template with tools (stream AG)"},
        "logged_losses": losses, "first_loss": losses[0] if losses else None,
        "final_loss": losses[-1] if losses else None, "wall_s": round(wall, 1),
        "adapter_dir": str(adapter_dir) if adapter_dir else None, "adapter_is": chosen,
        "dev": None if dev_ds is None else {
            "file": DEV_FILE, "rows_scored": dev_rows, "rows_left_out_too_long": dev_skipped, "max_tokens": DEV_MAX_TOKENS, "every_steps": EVAL_STEPS, "patience": PATIENCE,
            "min_delta": MIN_DELTA, "history": stop.history, "best_step": stop.best_step,
            "best_dev_loss": round(stop.best, 5), "steps_run": trainer.state.global_step,
            "stopped_early": trainer.state.global_step < trainer.state.max_steps},
    }
    (OUT / "train_result.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(f"[ag] done in {wall/60:.1f} min — loss {result['first_loss']} -> {result['final_loss']}; adapter = {chosen} -> {adapter_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
