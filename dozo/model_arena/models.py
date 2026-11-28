"""Expose the same pinned weights and GPU admission rules used by Foundation training."""
import json
from functools import lru_cache
from pathlib import Path

from dozo.core.paths import CONFIG_DIR


@lru_cache(maxsize=32)
def _model_profile(path, revision):
    # The stat-based cache refreshes when a release replaces the registration.
    model = json.loads(path.read_bytes())
    source = model.get("source")
    source_url = f"{source['url']}/tree/{source['revision']}" if source else None
    citations = model.get("references", [])
    modes = []
    for stage, recipe in model["stages"].items():
        variants = recipe.get("memory_by_setting", {}).get("min_total_memory_gib", {})
        for variant, required in (variants or {None: recipe.get("min_total_memory_gib")}).items():
            modes.append({
                "stage": stage, "variant": variant, "min_gpus": recipe.get("min_gpus", 1),
                "min_total_memory_gib": required, "min_memory_gib_per_gpu": recipe.get("min_memory_gib"),
                "guidance": recipe.get("hardware"), "source_url": citations[0]["url"] if citations else source_url,
            })
    weights = [{"id": w["id"], "label": w["repo"], "url": w["url"], "revision": w["revision"],
                "bytes": w.get("bytes")} for w in model["weights"]]
    sizes = [w["bytes"] for w in weights]
    return {
        "source_url": source_url, "weights": weights,
        "artifact_bytes": sum(sizes) if sizes and all(n is not None for n in sizes) else None,
        "stages": list(model["stages"]), "modes": modes, "notes": model.get("availability_note"),
        "references": citations, "related_releases": model.get("related_releases", []),
    }


def resource_profile(model, config_dir=CONFIG_DIR):
    identity = model.get("foundation_id")
    if not identity:
        return None
    if Path(identity).name != identity or identity in {".", ".."}:
        raise ValueError("Invalid foundation catalog identifier")
    path = config_dir / "research/foundation" / (identity + ".json")
    stat = path.stat()
    return _model_profile(path, (stat.st_mtime_ns, stat.st_size, stat.st_ino))
