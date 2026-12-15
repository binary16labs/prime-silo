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
TARGETS = ["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"]
RANK, ALPHA, SEED = 16, 16, 3407

import format as fmt  # noqa: E402  shared with eval


def refuse_onedrive(p, what):
    if "onedrive" in str(Path(p).resolve()).lower():
        raise SystemExit(f"[ag] {what} is under OneDrive ({p}); training rows and runs stay outside it")


def load_rows(path):
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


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
    from transformers import DataCollatorForSeq2Seq, Trainer, TrainingArguments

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
    examples, lens, learned = [], [], 0
    for r in rows:
        input_ids, labels = fmt.encode_ag(r, tokenizer, MAX_SEQ)  # raises on template drift / overlength
        examples.append({"input_ids": input_ids, "labels": labels, "attention_mask": [1] * len(input_ids)})
        lens.append(len(input_ids))
        learned += sum(1 for x in labels if x != fmt.IGNORE)
    ds = Dataset.from_list(examples)
    print(f"[ag] rows={len(rows)} tokens max={max(lens)} mean={sum(lens)//len(lens)} learned={learned} "
          f"epochs={EPOCHS} lr={LR} ga={GRAD_ACCUM} trainable={trainable}")

    collator = DataCollatorForSeq2Seq(tokenizer, label_pad_token_id=fmt.IGNORE, padding=True)
    trainer = Trainer(
        model=model, train_dataset=ds, data_collator=collator,
        args=TrainingArguments(
            num_train_epochs=EPOCHS, per_device_train_batch_size=1, gradient_accumulation_steps=GRAD_ACCUM,
            warmup_ratio=0.05, learning_rate=LR, logging_steps=5,
            optim="adamw_8bit", weight_decay=0.01, lr_scheduler_type="cosine",
            seed=SEED, dataloader_num_workers=0, bf16=True, fp16=False,
            save_strategy="steps", save_steps=50, save_total_limit=2,
            output_dir=str(OUT / "trainer"), report_to="none",
        ),
    )
    t0 = time.time()
    trainer.train()
    wall = time.time() - t0

    losses = [round(float(h["loss"]), 5) for h in trainer.state.log_history if "loss" in h]
    adapter_dir = OUT / "adapter"
    model.save_pretrained(str(adapter_dir))
    tokenizer.save_pretrained(str(adapter_dir))
    result = {
        "schema": "aamp.agent_train_result/1",
        "base_model": BASE_MODEL, "init_adapter": INIT or None, "init_check": init_info,
        "train_file": TRAIN_FILE, "rocm_build": f"torch {torch.__version__} / hip {torch.version.hip}",
        "device": arch, "vram_gib": vram, "rows": len(rows),
        "tokens": {"max": max(lens), "mean": sum(lens) // len(lens), "learned": learned},
        "hparams": {"rank": RANK, "lora_alpha": ALPHA, "lr": LR, "schedule": "cosine", "max_seq": MAX_SEQ,
                    "epochs": EPOCHS, "batch": 1, "grad_accum": GRAD_ACCUM, "seed": SEED,
                    "masking": "assistant_turns_only (loss:false turns excluded)", "dtype": "bf16",
                    "loader": "unsloth.FastModel", "format": "chat template with tools (stream AG)"},
        "logged_losses": losses, "first_loss": losses[0] if losses else None,
        "final_loss": losses[-1] if losses else None, "wall_s": round(wall, 1), "adapter_dir": str(adapter_dir),
    }
    (OUT / "train_result.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(f"[ag] done in {wall/60:.1f} min — loss {result['first_loss']} -> {result['final_loss']}; adapter -> {adapter_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
