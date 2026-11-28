"""Read a maintainer's YAML overrides into the same site schema used by the gateway."""

from pathlib import Path


def apply_site_yaml(path: Path, settings: dict) -> dict:
    try:
        import yaml
    except ModuleNotFoundError as exc:
        raise ValueError("Install the setup reader with uv pip install -r scripts/setup-requirements.txt.") from exc

    class SiteLoader(yaml.SafeLoader):
        def construct_mapping(self, node, deep=False):
            keys = [self.construct_object(key) for key, _ in node.value]
            if any(type(key) is not str for key in keys) or len(set(keys)) != len(keys):
                raise ValueError("Site YAML requires unique text keys in every mapping.")
            return super().construct_mapping(node, deep=deep)

    with path.open("rb") as stream:
        raw = stream.read(65537)
    if len(raw) > 65536:
        raise ValueError("Site YAML must fit within 64 KiB.")
    try:
        depth = 0
        for event in yaml.parse(raw, Loader=SiteLoader):
            if getattr(event, "anchor", None) or getattr(event, "tag", None):
                raise ValueError("Use literal site settings without YAML anchors or explicit tags.")
            if isinstance(event, yaml.events.CollectionStartEvent):
                depth += 1
                if depth > 12:
                    raise ValueError("Site YAML exceeds the maximum nesting depth.")
            elif isinstance(event, yaml.events.CollectionEndEvent):
                depth -= 1
        overrides = yaml.load(raw, Loader=SiteLoader)
    except yaml.YAMLError as exc:
        mark = getattr(exc, "problem_mark", None)
        where = f" at line {mark.line + 1}" if mark else ""
        raise ValueError(f"Invalid site YAML{where}.") from exc
    if not isinstance(overrides, dict) or not overrides:
        raise ValueError("Site YAML must contain a nonempty mapping of site fields.")

    def merge(target, patch):
        for key, value in patch.items():
            if isinstance(value, dict) and isinstance(target.get(key), dict):
                merge(target[key], value)
            else:
                target[key] = value

    merge(settings, overrides)
    return settings
