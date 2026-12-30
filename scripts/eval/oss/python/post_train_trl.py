# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 DSH Mobile Agent contributors

"""Real TRL smoke: one SFT step + one DPO step on a tiny local causal LM.

Third-party stack: TRL SFTTrainer / DPOTrainer, transformers AutoModelForCausalLM,
datasets.Dataset. The model is a random 4M-param llama checkpoint checked into
.toolchain/models/tiny-llama (or --model). CPU only, deterministic, no network.

Usage: python post_train_trl.py <input.json>
Input: {"model": "...", "sft":[{"text":"..."}], "dpo":[{"prompt":"...","chosen":"...","rejected":"..."}]}
"""
import json
import sys
import time
from pathlib import Path

import torch
from datasets import Dataset
from trl import SFTConfig, SFTTrainer, DPOConfig, DPOTrainer
from transformers import AutoModelForCausalLM, AutoTokenizer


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
        max_steps=int(payload.get("sftSteps", 1)),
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
    sft_model = AutoModelForCausalLM.from_pretrained(model_dir)
    sft_trainer = SFTTrainer(model=sft_model, args=sft_args, train_dataset=sft_data, processing_class=tokenizer)
    sft_result = sft_trainer.train()
    sft_loss = float(sft_result.training_loss)

    dpo_data = Dataset.from_list(payload["dpo"])
    dpo_args = DPOConfig(
        output_dir=str(Path(payload["workdir"]) / "dpo-out"),
        max_steps=int(payload.get("dpoSteps", 1)),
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

    print(json.dumps({
        "ok": True,
        "tools": {"torch": torch.__version__, "trl": __import__("trl").__version__,
                  "transformers": __import__("transformers").__version__},
        "torchThreads": int(torch.get_num_threads()),
        "sft": {"examples": len(sft_data), "steps": int(payload.get("sftSteps", 1)), "loss": round(sft_loss, 4)},
        "dpo": {"examples": len(dpo_data), "steps": int(payload.get("dpoSteps", 1)), "loss": round(dpo_loss, 4)},
        "elapsedSec": round(time.time() - started, 1),
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
