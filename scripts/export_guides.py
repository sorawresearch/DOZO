"""Export standalone English and Chinese manuals from the maintained documentation."""
import argparse
import json
from pathlib import Path
import posixpath
import re

ROOT = Path(__file__).resolve().parents[1]
# Each repository names itself once, in the workbench package metadata.
REPOSITORY = json.loads((ROOT / "workbench/package.json").read_text(encoding="utf-8"))["repository"]["url"]
DEFAULT_SOURCE_BASE = REPOSITORY + "/blob/main/"
# The tracked compilation lives in docs/, so relative links resolve in whichever repository holds it.
TRACKED_SOURCE_BASE = "../"
# A topic name selects both translations. Pairs specify language-specific source files.
CHAPTERS = (
    ("deployment.md", None),
    "site-setup",
    "mujoco-grasp",
    ("remote-access.md", None),
    ("jetson-monitor.md", None),
    "workbench",
    "research-assistant",
    "foundation-training",
    "gateway-https",
    "integrations",
    "inference-adapters",
    "scene-studio",
    "world-transfer",
    "photo-reconstruction",
    "world-learning",
    "physical-station",
    "project-operations",
    "configuration",
    "research-config",
    "grasp-protocol",
    "data-training",
    "training-benchmarks",
    "../dozo/robot_learning/policies/vla/openvla/openvla-finetune",
    "robot-benchmarks",
    ("monitoring-metrics.md", "monitoring-metrics.zh-CN.md"),
    (None, "deployment-guide.zh-CN.md"),
)


ENGLISH_COVER = (
    "# DOZO Deployment and Operations Guide\n\n"
    "DOZO: An Open Platform for Physical AI Research, by CyPhAI Labs. "
    "It carries a capture into simulation, datasets and training, then back to evaluation and a hardware deployment. "
    "The research host serves the workbench and the workers. A device station supplies live observations and, once commissioned, runs a deployed trial."
)
LOCKS = ("requirements.lock.txt", "workbench-requirements.lock.txt", "firmware-requirements.lock.txt")


def chapter(name, source_base, anchors):
    """Make local file links portable when a chapter leaves its source directory."""
    path = ROOT / "docs" / name
    folder = posixpath.dirname(posixpath.join("docs", name))

    def replace(match):
        target = match[2]
        if "://" in target or target.startswith(("#", "/")):
            return match[0]
        location = posixpath.normpath(posixpath.join(folder, target))
        return f"[{match[1]}]({anchors.get(location, source_base + location)})"

    return re.sub(r"\[([^\]]+)\]\(([^)]+)\)", replace, path.read_text(encoding="utf-8"))


def render(language, source_base):
    names = [f"{topic}.{language}.md" if isinstance(topic, str) else topic[0 if language == "en" else 1]
             for topic in CHAPTERS]
    names = [name for name in names if name]
    anchors = {posixpath.normpath("docs/" + name): "#chapter-" + Path(name).name.split(".")[0] for name in names}
    if len(set(anchors.values())) != len(names):
        raise ValueError("Standalone guide chapters need unique anchors.")
    cover = ENGLISH_COVER if language == "en" else chapter("deployment-cover.zh-CN.md", source_base, anchors).rstrip()
    sections = [cover]
    for name in names:
        anchor = anchors[posixpath.normpath("docs/" + name)][1:]
        sections.append(f'<a id="{anchor}"></a>\n\n' + chapter(name, source_base, anchors))
    body = "\n\n---\n\n".join(sections)
    for name in LOCKS:
        lock = (ROOT / "jetson/environment" / name).read_text(encoding="utf-8")
        body += f"\n\n## Jetson dependency lock: {name}\n\n```text\n{lock}```\n"
    return body


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", nargs="?", type=Path, help="Write both standalone language editions here.")
    parser.add_argument("--check", action="store_true", help="Render both guides and check the tracked English compilation.")
    parser.add_argument("--source-base", default=DEFAULT_SOURCE_BASE,
                        help="Web URL of the source tree, including its published revision.")
    args = parser.parse_args()
    source_base = args.source_base.rstrip("/") + "/"
    if args.output is None and not args.check:
        parser.error("supply an output directory or --check")

    manuals = {lang: render(lang, source_base) for lang in ("en", "zh-CN")}
    if args.check:
        if (ROOT / "docs/deployment-guide.en.md").read_text(encoding="utf-8") != render("en", TRACKED_SOURCE_BASE):
            raise SystemExit("English deployment guide is stale. Run make refresh-guide.")
        print("Both deployment guides render. The checked-in English guide matches its sources.")
    if args.output:
        args.output.mkdir(parents=True, exist_ok=True)
        for language, manual in manuals.items():
            (args.output / f"DOZO-Deployment-Guide.{language}.md").write_text(manual, encoding="utf-8")
        print(f"Exported English and Chinese guides to {args.output.resolve()}")


if __name__ == "__main__":
    main()
