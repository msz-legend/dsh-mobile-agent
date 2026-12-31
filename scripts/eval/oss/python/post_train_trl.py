# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 DSH Mobile Agent contributors

"""Real TRL integration: multi-step SFT + DPO on a tiny local causal LM,
with before/after preference-margin evaluation.

Third-party stack: TRL SFTTrainer / DPOTrainer, transformers AutoModelForCausalLM,
datasets.Dataset. The model is a random 4M-param llama checkpoint checked into
.toolchain/models/tiny-llama (or --model). CPU only, deterministic (seed=0), no network.

Beyond per-step loss, this scores (chosen, rejected) text pairs by teacher-forced
mean logprob over the response tokens (margin = chosen - rejected), evaluated three
times: on the base model before training (marginBefore), after SFT (marginAfterSft)
and after DPO (marginAfterDpo). marginDeltaDpo shows the post-training pipeline
measurably shifts the model's preference ordering strength. On random tiny weights
this proves measurability of the chain, not production-grade gains.

Evaluation pairs reuse the DPO input pairs (same 指令/回答 template as the SFT
texts). Each text is scored in a single-sequence forward pass (no batching, so no
padding tokens are involved; only real response tokens are averaged).

Usage: python post_train_trl.py <input.json>
Input: {"model": "...", "workdir": "...", "sft":[{"text":"..."}],
        "dpo":[{"prompt":"...","chosen":"...","rejected":"..."}],
        "sftSteps":4, "dpoSteps":3, "maxLength":128}
"""
import json
import sys
import time
from pathlib import Path

import torch
from datasets import Dataset
from trl import SFTConfig, SFTTrainer, DPOConfig, DPOTrainer
from transformers import AutoModelForCausalLM, AutoTokenizer


def mean_response_logprob(model, tokenizer, full_text, prefix_text):
    """Teacher-forced mean logprob of tokens after prefix_text in full_text.

    Returns None for degenerate sequences (too short / empty response span).
    Single-sequence forward pass, so every counted token is a real response token.
    """
    input_ids = tokenizer(full_text, add_special_tokens=False)["input_ids"]
    n_prefix = len(tokenizer(prefix_text, add_special_tokens=False)["input_ids"])
    if len(input_ids) < 2 or n_prefix >= len(input_ids):
        return None
    ids = torch.tensor([input_ids], dtype=torch.long)
    with torch.no_grad():
        logits = model(input_ids=ids).logits[0]  # [T, V]
    log_probs = torch.log_softmax(logits.float(), dim=-1)
    targets = ids[0, 1:]  # token t is predicted from position t-1
    token_lp = log_probs[:-1].gather(1, targets.unsqueeze(1)).squeeze(1)
    resp_lp = token_lp[n_prefix - 1:]  # response span: positions n_prefix..T-1
    if resp_lp.numel() == 0:
        return None
    return float(resp_lp.mean())


def build_eval_rows(dpo_payload):
    """Turn (prompt, chosen, rejected) rows into scored text pairs, same template as SFT texts."""
    rows = []
    for row in dpo_payload:
        if not isinstance(row, dict):
            continue
        prompt, chosen, rejected = row.get("prompt"), row.get("chosen"), row.get("rejected")
        if isinstance(prompt, str) and isinstance(chosen, str) and isinstance(rejected, str):
            prefix = f"指令：{prompt}\n回答："
            rows.append({
                "prefix": prefix,
                "chosen_text": prefix + chosen,
                "rejected_text": prefix + rejected,
            })
    return rows


def eval_pair_margin(model, tokenizer, eval_rows):
    """Mean of (mean logprob chosen - mean logprob rejected) over valid pairs.

    Returns (margin, n_pairs) with margin None when no pair is scoreable.
    """
    was_training = model.training
    model.eval()
    margins = []
    for row in eval_rows:
        chosen_lp = mean_response_logprob(model, tokenizer, row["chosen_text"], row["prefix"])
        rejected_lp = mean_response_logprob(model, tokenizer, row["rejected_text"], row["prefix"])
        if chosen_lp is not None and rejected_lp is not None:
            margins.append(chosen_lp - rejected_lp)
    if was_training:
        model.train()
    if not margins:
        return None, 0
    return sum(margins) / len(margins), len(margins)


def main() -> int:
    payload = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    model_dir = payload["model"]
    tokenizer = AutoTokenizer.from_pretrained(model_dir)
    if tokenizer.pad_token is None:
        tokenizer.pad_token = tokenizer.eos_token
    started = time.time()

    torch.manual_seed(0)
    sft_data = Dataset.from_list(payload["sft"])
    sft_args = SFTConfig(
        output_dir=str(Path(payload["workdir"]) / "sft-out"),
        max_steps=int(payload.get("sftSteps", 4)),
        per_device_train_batch_size=1,
        gradient_accumulation_steps=1,
        learning_rate=5e-5,
        logging_steps=1,
        save_strategy="no",
        report_to="none",
        use_cpu=True,
        bf16=False,
        fp16=False,
        max_length=int(payload.get("maxLength", 256)),
        packing=False,
        dataset_text_field="text",
        remove_unused_columns=False,
        dataloader_num_workers=0,
        seed=0,
    )
    dpo_data = Dataset.from_list(payload["dpo"])
    eval_rows = build_eval_rows(payload["dpo"])

    # --- before: base weights, untouched ---
    sft_model = AutoModelForCausalLM.from_pretrained(model_dir)
    margin_before, n_pairs = eval_pair_margin(sft_model, tokenizer, eval_rows)

    # --- SFT (multi-step) ---
    sft_trainer = SFTTrainer(model=sft_model, args=sft_args, train_dataset=sft_data, processing_class=tokenizer)
    sft_result = sft_trainer.train()
    sft_loss = float(sft_result.training_loss)
    margin_after_sft, _ = eval_pair_margin(sft_model, tokenizer, eval_rows)

    # --- DPO (multi-step, fresh base weights like a real post-training fork) ---
    dpo_args = DPOConfig(
        output_dir=str(Path(payload["workdir"]) / "dpo-out"),
        max_steps=int(payload.get("dpoSteps", 3)),
        per_device_train_batch_size=1,
        gradient_accumulation_steps=1,
        learning_rate=5e-5,
        logging_steps=1,
        save_strategy="no",
        report_to="none",
        use_cpu=True,
        bf16=False,
        fp16=False,
        max_length=int(payload.get("maxLength", 256)),
        remove_unused_columns=False,
        dataloader_num_workers=0,
        seed=0,
    )
    dpo_model = AutoModelForCausalLM.from_pretrained(model_dir)
    dpo_trainer = DPOTrainer(model=dpo_model, args=dpo_args, train_dataset=dpo_data, processing_class=tokenizer)
    dpo_result = dpo_trainer.train()
    dpo_loss = float(dpo_result.training_loss)
    margin_after_dpo, _ = eval_pair_margin(dpo_model, tokenizer, eval_rows)

    def rnd(value):
        return None if value is None else round(value, 4)

    margin_delta_dpo = (
        None if (margin_after_dpo is None or margin_before is None)
        else margin_after_dpo - margin_before
    )

    print(json.dumps({
        "ok": True,
        "tools": {"torch": torch.__version__, "trl": __import__("trl").__version__,
                  "transformers": __import__("transformers").__version__},
        "torchThreads": int(torch.get_num_threads()),
        "sft": {"examples": len(sft_data), "steps": int(payload.get("sftSteps", 4)), "loss": round(sft_loss, 4)},
        "dpo": {"examples": len(dpo_data), "steps": int(payload.get("dpoSteps", 3)), "loss": round(dpo_loss, 4)},
        "marginBefore": rnd(margin_before),
        "marginAfterSft": rnd(margin_after_sft),
        "marginAfterDpo": rnd(margin_after_dpo),
        "marginDeltaDpo": rnd(margin_delta_dpo),
        "marginPairs": n_pairs,
        "elapsedSec": round(time.time() - started, 1),
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
