#!/usr/bin/env python3
"""Tests for stream AG in format.py (no GPU, no model).

    python scripts/train/qlora/test_format_ag.py                 # fake template: masking rules + NEG cases
    AG_REAL_ROWS=<train.jsonl> HF_HOME=<cache> python ...         # + the real gemma-4 tokenizer over every row

The real pass proves, per row: piecewise tokenization == whole-string tokenization (so span edges
cannot shift tokens), and the learned tokens decode to exactly the assistant turns that are targets.
"""
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import format as fmt  # noqa: E402

passed = 0


def check(name, fn):
    global passed
    fn()
    passed += 1
    print(f"  ok  {name}")


class FakeTok:
    """Char-level tokenizer with a tiny prefix-stable template (or a broken one)."""

    def __init__(self, stable=True):
        self.stable = stable

    def apply_chat_template(self, msgs, tools=None, tokenize=False, add_generation_prompt=False):
        out = "<s>" + (f"<tools>{len(tools)}</tools>" if tools else "")
        for m in msgs:
            r = m["role"]
            if r == "assistant":
                calls = "".join(f"<call>{c['function']['name']}</call>" for c in m.get("tool_calls") or [])
                out += f"<a>{calls}{m.get('content') or ''}</a>"
            else:
                out += f"<{r}>{m['content']}</{r}>"
        if add_generation_prompt:
            out += "<a>"
        if not self.stable:
            out += f"<n{len(msgs)}>"  # changes with length: never a prefix of the full render
        return out

    def __call__(self, text, add_special_tokens=False):
        return {"input_ids": [ord(c) for c in text]}


ROW = {
    "schema": fmt.AG_SCHEMA, "id": "r1",
    "tools": [{"type": "function", "function": {"name": "find"}}],
    "messages": [
        {"role": "system", "content": "SYS"},
        {"role": "user", "content": "how many?"},
        {"role": "assistant", "content": "", "tool_calls": [{"function": {"name": "bad", "arguments": {}}}], "loss": False},
        {"role": "tool", "content": "ERR"},
        {"role": "assistant", "content": "", "tool_calls": [{"function": {"name": "find", "arguments": {}}}]},
        {"role": "tool", "content": "RES"},
        {"role": "assistant", "content": "3 files."},
    ],
}


def learned_text(ids, labels):
    out, cur = [], ""
    for i, l in zip(ids, labels):
        if l != fmt.IGNORE:
            cur += chr(i)
        elif cur:
            out.append(cur)
            cur = ""
    if cur:
        out.append(cur)
    return out


def t_targets():
    ids, labels = fmt.encode_ag(ROW, FakeTok(), 10_000)
    assert len(ids) == len(labels)
    assert learned_text(ids, labels) == ["<call>find</call></a>", "3 files.</a>"], learned_text(ids, labels)
    text = "".join(chr(i) for i in ids)
    assert text == FakeTok().apply_chat_template(ROW["messages"], tools=ROW["tools"])


def t_no_context_learned():
    ids, labels = fmt.encode_ag(ROW, FakeTok(), 10_000)
    got = "".join(learned_text(ids, labels))
    for s in ("SYS", "how many?", "ERR", "RES", "<tools>", "bad"):
        assert s not in got, s


def t_dispatch():
    assert fmt.encode_nll(ROW, FakeTok(), 10_000) == fmt.encode_ag(ROW, FakeTok(), 10_000)
    assert fmt.is_ag({"stream": "AG"}) and not fmt.is_ag({"stream": "T"})


def t_neg_unstable():
    try:
        fmt.encode_ag(ROW, FakeTok(stable=False), 10_000)
    except ValueError as e:
        assert "prefix-stable" in str(e)
    else:
        raise AssertionError("unstable template accepted")


def t_neg_long():
    try:
        fmt.encode_ag(ROW, FakeTok(), 20)
    except ValueError as e:
        assert "max_len" in str(e)
    else:
        raise AssertionError("overlength row accepted (must not be truncated)")


def t_neg_nothing():
    r = json.loads(json.dumps(ROW))
    for m in r["messages"]:
        if m["role"] == "assistant":
            m["loss"] = False
    try:
        fmt.encode_ag(r, FakeTok(), 10_000)
    except ValueError as e:
        assert "no assistant turn" in str(e)
    else:
        raise AssertionError("row with nothing to learn accepted")


check("targets = the model's own turns (call through hand-off, answer through end-of-turn); text unchanged", t_targets)
check("system, tool declarations, user, tool results and the loss:false call are never learned", t_no_context_learned)
check("encode_nll sends AG rows to encode_ag; other streams untouched", t_dispatch)
check("NEG a template that is not prefix-stable is refused", t_neg_unstable)
check("NEG an overlength row is refused, never truncated", t_neg_long)
check("NEG a row with no learnable turn is refused", t_neg_nothing)

real = os.environ.get("AG_REAL_ROWS")
if real:
    os.environ.setdefault("HF_HUB_OFFLINE", "1")
    from transformers import AutoTokenizer  # same tokenizer files the trainer's Processor wraps

    tok = AutoTokenizer.from_pretrained(os.environ.get("AG_BASE", "unsloth/gemma-4-E4B-it-unsloth-bnb-4bit"))
    rows = [json.loads(line) for line in open(real, encoding="utf-8") if line.strip()]

    def t_real():
        longest, skipped = 0, 0
        for r in rows:
            ids, labels = fmt.encode_ag(r, tok, 4096)
            full, spans = fmt.ag_spans(r, tok)
            assert ids == tok(full, add_special_tokens=False)["input_ids"], f"{r['id']}: piecewise != whole tokenization"
            runs, cur = [], []
            for i, l in zip(ids, labels):
                if l != fmt.IGNORE:
                    cur.append(i)
                elif cur:
                    runs.append(cur)
                    cur = []
            if cur:
                runs.append(cur)
            assert [tok.decode(x) for x in runs] == [full[s:e] for s, e in spans], f"{r['id']}: learned tokens != target turns"
            n_targets = sum(1 for m in r["messages"] if m["role"] == "assistant" and m.get("loss") is not False)
            assert len(spans) == n_targets
            skipped += sum(1 for m in r["messages"] if m.get("loss") is False)
            longest = max(longest, len(ids))
        print(f"      {len(rows)} rows, longest {longest} tokens, {skipped} loss:false turns kept as context")

    check("REAL gemma-4 tokenizer: every row tokenizes identically piecewise, and learns exactly its target turns", t_real)

print(f"\n{passed} format-AG tests passed")
