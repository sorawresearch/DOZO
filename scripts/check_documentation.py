"""Check local file links in first-party Markdown from a Git checkout."""

import re
import subprocess
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]
LINK = re.compile(r'\]\(\s*(?:<([^>]+)>|([^()\s]+))(?:\s+"[^"]*")?\s*\)')


def broken_links():
    """Resolve file paths relative to each guide, including new uncommitted guides."""
    names = subprocess.check_output(
        ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--",
         "*.md", ":(exclude)third_party/**"], cwd=ROOT,
    ).decode().split("\0")
    # An ordinary clone includes gitlinks. Links into an optional upstream can
    # only be checked when its pinned working tree has been initialized.
    staged = subprocess.check_output(
        ["git", "ls-files", "--stage", "-z", "--", "third_party"], cwd=ROOT,
    ).decode().split("\0")
    missing_upstreams = []
    for entry in staged:
        if entry.startswith("160000 "):
            module = ROOT / entry.split("\t", 1)[1]
            if not (module / ".git").exists():
                missing_upstreams.append(module)
    for name in sorted(set(filter(None, names))):
        page = ROOT / name
        if not page.is_file() or page.is_symlink():
            continue
        fence = None
        for number, line in enumerate(page.read_text(encoding="utf-8").splitlines(), 1):
            delimiter = re.match(r"^ {0,3}(`{3,}|~{3,})", line)
            if delimiter and fence is None:
                fence = delimiter[1]
            elif delimiter and delimiter[1].startswith(fence):
                fence = None
            elif fence is None:
                for match in LINK.finditer(line):
                    target = match[1] or match[2]
                    parts = urlsplit(target)
                    if parts.scheme or parts.netloc or not parts.path or parts.path.startswith("/"):
                        continue
                    local = (page.parent / unquote(parts.path)).resolve()
                    if any(local.is_relative_to(module) for module in missing_upstreams):
                        continue
                    if not local.exists():
                        yield f"{name}:{number}: {target}"


if __name__ == "__main__":
    errors = list(broken_links())
    if errors:
        raise SystemExit("\n".join(errors))
    print("Local Markdown file links resolve.")
