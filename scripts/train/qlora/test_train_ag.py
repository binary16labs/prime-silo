#!/usr/bin/env python3
"""Pure tests for the AG trainer's early stop (owner 12-16: "efficient and not overfitted").
    python scripts/train/qlora/test_train_ag.py        (no GPU, no model)
"""
import tempfile
from pathlib import Path

import train_qlora_ag as ag

passed = 0


def check(name, fn):
    global passed
    fn()
    passed += 1
    print(f"  ok  {name}")


def t_improves_then_stalls():
    s = ag.DevStop(patience=3, min_delta=0.001)
    seq = [(0, 0.50), (10, 0.40), (20, 0.35), (30, 0.351), (40, 0.3495), (50, 0.36)]
    stops = [s.see(st, v) for st, v in seq]
    assert stops == [False, False, False, False, False, True], stops
    assert s.best_step == 20 and abs(s.best - 0.35) < 1e-9, (s.best_step, s.best)
    assert [h["step"] for h in s.history] == [0, 10, 20, 30, 40, 50]


def t_tiny_gain_is_not_a_gain():
    s = ag.DevStop(patience=2, min_delta=0.01)
    assert not s.see(0, 1.0)
    assert not s.see(10, 0.995)  # under min_delta: counts as no gain
    assert s.see(20, 0.992)
    assert s.best_step == 0


def t_steady_gain_never_stops():
    s = ag.DevStop(patience=1, min_delta=0.0)
    assert not any(s.see(i * 10, 1.0 - i * 0.01) for i in range(20))
    assert s.best_step == 190


def t_new_best_resets_patience():
    s = ag.DevStop(patience=2, min_delta=0.0)
    assert [s.see(st, v) for st, v in [(0, 1.0), (10, 1.1), (20, 0.9), (30, 1.0)]] == [False, False, False, False]
    assert s.see(40, 1.0) and s.best_step == 20


def t_pad_fixed():
    ex = [{"input_ids": [1, 2, 3], "labels": [-100, 2, 3], "attention_mask": [1, 1, 1]},
          {"input_ids": [4] * 600, "labels": [4] * 600, "attention_mask": [1] * 600}]
    out, width = ag.pad_fixed(ex, 0)
    assert width == 1024 and {len(e["input_ids"]) for e in out} == {1024}, width
    assert out[0]["labels"][3:] == [ag.fmt.IGNORE] * 1021 and out[0]["attention_mask"][3:] == [0] * 1021
    assert out[0]["input_ids"][:3] == [1, 2, 3] and out[0]["labels"][:3] == [-100, 2, 3], "real tokens untouched"
    assert sum(x != ag.fmt.IGNORE for x in out[1]["labels"]) == 600, "pads are never scored"
    assert ag.pad_fixed([], 0) == ([], 0)


def t_fit_dev():
    ex = [{"input_ids": [1] * n, "labels": [1] * n, "attention_mask": [1] * n} for n in (100, 2560, 2561, 3900)]
    kept, out = ag.fit_dev(ex, 2560)
    assert [len(e["input_ids"]) for e in kept] == [100, 2560] and out == 2
    padded, width = ag.pad_fixed(kept, 0, multiple=1000, cap=2560)
    assert width == 2560 and {len(e["input_ids"]) for e in padded} == {2560}, "the cap bounds the rounded width"


def t_resume_history():
    import json
    with tempfile.TemporaryDirectory() as d:
        (Path(d) / "trainer_state.json").write_text(json.dumps({"log_history": [
            {"eval_loss": 0.744, "step": 0}, {"loss": 0.06, "step": 5}, {"eval_loss": 0.419, "step": 10},
            {"eval_loss": 0.145, "step": 60}]}), encoding="utf-8")
        h = ag.dev_history_from(d)
        assert h == [(0, 0.744), (10, 0.419), (60, 0.145)], h
        s = ag.DevStop(3, 0.0005)
        for st, v in h:
            s.see(st, v)
        assert s.best_step == 60 and s.bad == 0, "a resumed run keeps its best and its patience"


def t_pick_best():
    with tempfile.TemporaryDirectory() as d:
        (Path(d) / "checkpoint-20").mkdir()
        (Path(d) / "checkpoint-20" / "adapter_model.safetensors").write_bytes(b"x")
        assert ag.pick_best(d, 20).name == "checkpoint-20"
        assert ag.pick_best(d, 0) is None, "step 0 = the starting adapter was best"
        try:
            ag.pick_best(d, 30)
        except SystemExit as e:
            assert "holds no adapter" in str(e)
        else:
            raise AssertionError("a missing best checkpoint must refuse")


check("dev loss: best is kept, stop after `patience` checks without a new best", t_improves_then_stalls)
check("NEG a gain smaller than min_delta does not reset patience", t_tiny_gain_is_not_a_gain)
check("NEG steady gains never stop the run", t_steady_gain_never_stops)
check("a new best resets patience (a dip after a bad check does not stop the run)", t_new_best_resets_patience)
check("dev rows padded to ONE shape; pads masked and never scored", t_pad_fixed)
check("dev rows over the memory budget are left out and counted; padding never exceeds it", t_fit_dev)
check("resume: the checkpoint's dev history is carried over (training losses ignored)", t_resume_history)
check("best checkpoint chosen from disk; step 0 means no new adapter; a missing one refuses", t_pick_best)
print(f"\n{passed} train-AG tests passed")
