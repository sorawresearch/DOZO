"""OpenVLA-7B single-image inference. Emit a JSON action trace for research."""

import argparse
import json
from pathlib import Path

from .openvla_actions import decode_openvla_action


def predict_openvla_action(cfg, image_path, instruction):
    import torch
    from PIL import Image
    from transformers import AutoTokenizer
    from prismatic.extern.hf.configuration_prismatic import OpenVLAConfig
    from prismatic.extern.hf.modeling_prismatic import OpenVLAForActionPrediction
    from prismatic.extern.hf.processing_prismatic import (
        PrismaticImageProcessor,
        PrismaticProcessor,
    )

    # Both processors and model classes come from the pinned source checkout.
    # Weights, resize rules, tokenizer vocabulary and normalization statistics
    # must come from the SAME local checkpoint directory.
    path = Path(cfg["checkpoint"]).expanduser().resolve(strict=True)
    precision = {"bfloat16": torch.bfloat16, "float32": torch.float32}[cfg["dtype"]]
    tokenizer = AutoTokenizer.from_pretrained(path, local_files_only=True)
    processor = PrismaticProcessor(
        PrismaticImageProcessor.from_pretrained(path), tokenizer
    )
    model = (
        OpenVLAForActionPrediction.from_pretrained(
            path,
            config=OpenVLAConfig.from_pretrained(path),
            local_files_only=True,
            torch_dtype=precision,
            low_cpu_mem_usage=True,
            attn_implementation="eager",
        )
        .to(cfg["device"])
        .eval()
    )

    dataset_stats = path / "dataset_statistics.json"
    stats_by_key = (
        json.loads(dataset_stats.read_text())
        if dataset_stats.is_file()
        else model.norm_stats
    )
    stats = stats_by_key[cfg["unnorm_key"]]["action"]
    dimensions = len(stats["q01"])  # D from the dataset, nominally 7 for Bridge.
    if isinstance(image_path, Image.Image):
        rgb = image_path.convert("RGB")
    else:
        with Image.open(image_path) as source:
            rgb = source.convert("RGB")
    # [H,W,3] uint8 -> checkpoint-specific channels. The original fused model
    # stacks two separately normalized RGB views to [1,6,224,224]. One prompt
    # token stream [1,L] conditions both views of the same camera exposure.
    prompt = (
        f"In: What action should the robot take to {instruction.strip().lower()}?\nOut:"
    )
    inputs = processor(prompt, rgb, return_tensors="pt").to(
        cfg["device"], dtype=precision
    )
    ids, mask = inputs.input_ids, inputs.attention_mask
    if ids[0, -1].item() != 29871:
        # Match the training separator after Out:. Keep attention mask aligned
        # when appending; it counts text positions, not visual patch positions.
        ids = torch.cat([ids, ids.new_full((1, 1), 29871)], dim=1)
        mask = torch.cat([mask, mask.new_ones((1, 1))], dim=1)
    with torch.inference_mode():
        sequence = model.generate(
            input_ids=ids,
            attention_mask=mask,
            pixel_values=inputs.pixel_values,
            do_sample=False,
            max_new_tokens=dimensions,
        )
    # A decoder-only sequence is [prompt | generated suffix]. Slice at actual
    # prompt length so an early EOS cannot borrow prompt tokens to fill D slots.
    tokens = sequence[0, ids.shape[1] :].cpu().numpy()
    normalized, action = decode_openvla_action(
        tokens, model.vocab_size, model.config.n_action_bins, stats
    )
    return {
        "checkpoint": str(path),
        "unnorm_key": cfg["unnorm_key"],
        "prompt": prompt,
        "rgb_shape": [rgb.height, rgb.width, 3],
        "pixel_values_shape": list(inputs.pixel_values.shape),
        "input_ids_shape": list(ids.shape),
        "action_ids": tokens.tolist(),
        "normalized": normalized.tolist(),
        "action": action.tolist(),
    }


def main(argv=None):
    from dozo.core.paths import CONFIG_DIR
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--config",
        type=Path,
        default=CONFIG_DIR / "robot_learning/policies/vla/openvla/openvla.json",
    )
    from dozo.simulation.robodojo import CAMERAS, public_state, read_camera, read_state
    from PIL import Image

    inputs = parser.add_mutually_exclusive_group(required=True)
    inputs.add_argument("--image", type=Path)
    inputs.add_argument(
        "--observation", type=Path, help="Native sim/observations/<step> folder"
    )
    parser.add_argument("--camera", choices=CAMERAS)
    parser.add_argument(
        "--instruction", help="Defaults to the recorded task for --observation"
    )
    args = parser.parse_args(argv)
    source = args.image
    instruction = args.instruction
    if args.observation:
        state = public_state(read_state(args.observation))
        source = Image.fromarray(
            read_camera(args.observation, args.camera or CAMERAS[0], state)
        )
        instruction = instruction or state["instruction"]
    elif args.camera:
        parser.error("--camera requires --observation")
    if not instruction:
        parser.error("Supply --instruction for a standalone image")
    print(
        json.dumps(
            predict_openvla_action(json.loads(args.config.read_text()), source, instruction),
            indent=2,
        )
    )



if __name__ == "__main__":
    main()
