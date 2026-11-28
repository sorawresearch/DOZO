"""Exercise a real CUDA optimizer and verify checkpoint recovery in a second process."""
import argparse
import hashlib
import json
import os
from pathlib import Path

os.environ.setdefault("CUBLAS_WORKSPACE_CONFIG", ":4096:8")


def check(phase, directory):
    import torch

    if torch.cuda.device_count() != 1:
        raise SystemExit("Select exactly one visible GPU for this setup check.")
    torch.use_deterministic_algorithms(True)
    torch.manual_seed(17)
    device = torch.device("cuda:0")
    # Synthetic joint observations [64, 14] and action targets [64, 7].
    # Fixed data isolates optimizer recovery from sampling and loader order.
    obs = torch.randn(64, 14).to(device)
    target = (0.5 * obs[:, :7] - 0.25 * obs[:, 7:]).tanh()
    model = torch.nn.Sequential(torch.nn.Linear(14, 64), torch.nn.ReLU(), torch.nn.Linear(64, 7)).to(device)
    optimizer = torch.optim.AdamW(model.parameters(), lr=0.01)

    def train(steps):
        for _ in range(steps):
            optimizer.zero_grad(set_to_none=True)
            loss = torch.nn.functional.mse_loss(model(obs), target)
            loss.backward()
            optimizer.step()
        with torch.no_grad():
            return torch.nn.functional.mse_loss(model(obs), target).item()

    def model_digest():
        digest = hashlib.sha256()
        for value in model.state_dict().values():
            digest.update(value.detach().cpu().contiguous().numpy().tobytes())
        return digest.hexdigest()

    checkpoint = directory / "step-8.pt"
    witness = directory / "reference.json"
    if phase == "start":
        directory.mkdir(mode=0o700, parents=True, exist_ok=False)
        initial = train(0)
        midpoint = train(8)
        torch.save({"model": model.state_dict(), "optimizer": optimizer.state_dict()}, checkpoint)
        final = train(8)
        if not final < midpoint < initial:
            raise RuntimeError("The synthetic training loss did not decrease.")
        record = {"checkpoint_sha256": hashlib.sha256(checkpoint.read_bytes()).hexdigest(),
                  "step_16_model_sha256": model_digest(), "loss": [initial, midpoint, final]}
        witness.write_text(json.dumps(record) + "\n")
    else:
        record = json.loads(witness.read_bytes())
        if hashlib.sha256(checkpoint.read_bytes()).hexdigest() != record["checkpoint_sha256"]:
            raise RuntimeError("The checkpoint differs from the saved reference.")
        saved = torch.load(checkpoint, map_location=device, weights_only=True)
        model.load_state_dict(saved["model"])
        optimizer.load_state_dict(saved["optimizer"])
        final = train(8)
        if model_digest() != record["step_16_model_sha256"] or final != record["loss"][-1]:
            raise RuntimeError("Resumed training diverged from the uninterrupted reference.")
    print(json.dumps({"phase": phase, "gpu": torch.cuda.get_device_name(device),
                      "pytorch": str(torch.__version__), "cuda": torch.version.cuda,
                      "peak_allocated_bytes": torch.cuda.max_memory_allocated(device), **record}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=("start", "resume"))
    parser.add_argument("directory", type=Path, help="A new result directory for start; the same directory for resume.")
    args = parser.parse_args()
    check(args.phase, args.directory)
