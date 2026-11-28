"""Read explicitly mapped benchmark cells from versioned publisher tables."""
import hashlib
from html.parser import HTMLParser
import json
import re
import urllib.request

from dozo.core.paths import CONFIG_DIR
from . import robodojo


def configuration():
    return json.loads((CONFIG_DIR / "model_arena/extractors.json").read_bytes())


def fetch_bytes(url):
    limits = configuration()["transport"]
    request = urllib.request.Request(url, headers={"User-Agent": "DOZO-Model-Arena/1", "Accept": "*/*"})
    with urllib.request.urlopen(request, timeout=limits["timeout_seconds"]) as response:
        body = response.read(limits["max_source_bytes"] + 1)
    if len(body) > limits["max_source_bytes"]:
        raise ValueError("Publisher document exceeds the configured size limit")
    return body


def normalized(text):
    return " ".join(text.split())


class Tables(HTMLParser):
    """Extract visible table cells within LaTeXML figure IDs; ignore alternative TeX annotations."""
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.tables = {}
        self.figure = None
        self.rows = self.row = self.cell = None
        self.skip = 0

    def handle_starttag(self, tag, attrs):
        if tag == "figure":
            self.figure = dict(attrs).get("id")
        elif tag == "table" and self.figure:
            self.rows = []
            self.tables.setdefault(self.figure, []).append(self.rows)
        elif self.rows is not None:
            if tag == "tr":
                self.row = []
            elif tag in ("td", "th") and self.row is not None:
                self.cell = []
            elif tag in ("annotation", "annotation-xml"):
                self.skip += 1

    def handle_data(self, data):
        if self.cell is not None and not self.skip:
            self.cell.append(data)

    def handle_endtag(self, tag):
        if tag in ("annotation", "annotation-xml") and self.skip:
            self.skip -= 1
        elif tag in ("td", "th") and self.cell is not None:
            self.row.append(normalized(" ".join(self.cell)))
            self.cell = None
        elif tag == "tr" and self.row is not None:
            self.rows.append(self.row)
            self.row = None
        elif tag == "table":
            self.rows = self.row = self.cell = None
        elif tag == "figure":
            self.figure = None


def markdown_tables(text):
    tables, current = [], []
    for line in [*text.splitlines(), ""]:
        if line.strip().startswith("|"):
            cells = [normalized(c) for c in line.strip().strip("|").split("|")]
            if not all(re.fullmatch(r":?-+:?", c) for c in cells):
                current.append(cells)
        elif current:
            tables.append(current)
            current = []
    return tables


def percentage(cell):
    if re.fullmatch(r"\*\*[^*]+\*\*", cell):
        cell = cell[2:-2]
    match = re.fullmatch(r"(\d+(?:\.\d+)?)\s*%?(?:\s*±\s*\d+(?:\.\d+)?\s*%?)?", cell)
    if not match or not 0 <= float(match[1]) <= 100:
        raise ValueError("Publisher table contains a missing or ambiguous percentage")
    return float(match[1])


def extract(tables, spec):
    selected = [table for table in tables if spec["header"] in table]
    if len(selected) > 1 and spec.get("rows"):
        col = spec.get("method_column", 0)
        methods = {r["method"] for r in spec["rows"]}
        selected = [table for table in selected if methods <= {r[col] for r in table if len(r) > col}]
    if len(selected) != 1:
        raise ValueError("Publisher table header is missing or ambiguous: " + spec["locator"])
    table = selected[0]
    header = spec["header"]
    if spec.get("layout") == "counted_rate":
        metrics = {r[0]:r[1] for r in table if len(r) == 2}
        expected = ("Episodes", "Successes", "Episode success rate")
        if any(sum(r[:1] == [k] for r in table) != 1 for k in expected):
            raise ValueError("Publisher episode counts are missing or ambiguous")
        episodes, successes = int(metrics["Episodes"]), int(metrics["Successes"])
        rate = percentage(metrics["Episode success rate"])
        if not 0 <= successes <= episodes or episodes <= 0 or abs(successes / episodes * 100 - rate) > 0.00501:
            raise ValueError("Published success rate and episode counts disagree")
        return [dict(model=spec["model"], suite="average", value=rate, episodes=episodes, successes=successes)]
    readings = []
    for row_spec in spec["rows"]:
        after = row_spec.get("after")
        seen_header = False
        seen_anchor = not after
        candidates = []
        for row in table:
            if row == header:
                seen_header = True
            elif spec.get("stop_header") == row:
                seen_header = False
            if after and after in row:
                seen_anchor = True
            col = spec.get("method_column", 0)
            if seen_anchor and seen_header and len(row) > col and row[col] == row_spec["method"]:
                candidates.append(row)
        if len(candidates) != 1:
            raise ValueError("Publisher model row is missing or ambiguous: " + row_spec["method"])
        row = candidates[0]
        if len(row) != spec["row_width"]:
            raise ValueError("Publisher changed the benchmark table columns")
        for suite, index in spec["columns"].items():
            readings.append(dict(model=row_spec["model"], suite=suite, value=percentage(row[index])))
    return readings


def verified_evidence(source, evidence):
    """Require an immutable official revision, exact document digest, and table locator."""
    if not evidence or not re.fullmatch(r"[a-f0-9]{64}", str(evidence.get("source_sha256", ""))):
        return False
    revision = evidence.get("source_revision", "")
    if source["kind"] == "robodojo":
        return robodojo.evidence_valid(evidence)
    if source["kind"] == "arxiv" and re.fullmatch(r"arXiv v[0-9]+", revision):
        document = "https://arxiv.org/html/" + source["arxiv"] + revision.split()[1]
    elif source["kind"] == "github" and re.fullmatch(r"commit [a-f0-9]{40}", revision):
        document = f"https://github.com/{source['repo']}/blob/{revision.split()[1]}/{source.get('path', 'README.md')}"
    elif source["kind"] == "huggingface" and re.fullmatch(r"rev [a-f0-9]{40}", revision):
        document = f"https://huggingface.co/{source['repo']}/blob/{revision.split()[1]}/README.md"
    else:
        return False
    url = evidence.get("evidence_url", "")
    return bool(evidence.get("locator") and url.startswith(document + "#") and url.split("#", 1)[1])


def parameter_evidence_url(src, revision):
    if src["kind"] != "huggingface" or not re.fullmatch(r"rev [0-9a-f]{40}", revision or ""):
        raise ValueError("Refresh the source to obtain a pinned parameter count before accepting it.")
    return f"https://huggingface.co/api/models/{src['repo']}/revision/{revision[4:]}"


def read_source(src, fetch=fetch_bytes, *, archive=None):
    rules = [spec for spec in configuration()["tables"] if spec["source"] == src["id"]]
    found = {"values": {}, "scores": []}
    kind = src["kind"]
    if kind == "robodojo":
        board = robodojo.read_board(src, fetch, archive)
        return {**found, "version": "sha256 " + board["source_sha256"], "board": board}
    if kind == "arxiv":
        paper = src["arxiv"]
        abstract = fetch("https://arxiv.org/abs/" + paper).decode()
        links = set(re.findall(r"(?:arxiv\.org)?/html/" + re.escape(paper) + r'(v[0-9]+)["#?]', abstract))
        if len(links) != 1:
            # Some legacy abstracts have no HTML version. Their history still identifies the revision.
            links = set(re.findall(r"\[(v[0-9]+)\]", abstract))
            if not links or rules:
                raise ValueError("arXiv did not identify a versioned HTML paper")
        revision = max(links, key=lambda s: int(s[1:]))
        found["version"] = "arXiv " + revision
        document_url = "https://arxiv.org/html/" + paper + revision
        evidence_url = document_url
    elif kind == "github":
        repo, path = src["repo"], src.get("path", "README.md")
        commits = json.loads(fetch(f"https://api.github.com/repos/{repo}/commits?path={path}&per_page=1"))
        sha = commits[0]["sha"] if isinstance(commits, list) and commits else ""
        if not re.fullmatch(r"[0-9a-f]{40}", sha):
            raise ValueError("GitHub did not return a valid file revision")
        found["version"] = "commit " + sha
        document_url = f"https://raw.githubusercontent.com/{repo}/{sha}/{path}"
        evidence_url = f"https://github.com/{repo}/blob/{sha}/{path}"
    elif kind == "huggingface":
        repo = src["repo"]
        card = json.loads(fetch("https://huggingface.co/api/models/" + repo))
        if not isinstance(card, dict) or not isinstance(card.get("safetensors") or {}, dict):
            raise ValueError("Hugging Face returned an invalid model metadata document")
        sha = card.get("sha", "")
        if not re.fullmatch(r"[0-9a-f]{40}", sha):
            raise ValueError("Hugging Face did not return a valid model revision")
        total = (card.get("safetensors") or {}).get("total")
        if type(total) is int and total > 0:
            found["values"]["params"] = round(total / 1e9, 3)
        found["version"] = "rev " + sha
        document_url = f"https://huggingface.co/{repo}/raw/{sha}/README.md"
        evidence_url = f"https://huggingface.co/{repo}/blob/{sha}/README.md"
    else:
        found["version"] = "sha256 " + hashlib.sha256(fetch(src["url"])).hexdigest()
    if not rules:
        return found
    body = fetch(document_url)
    found["source_sha256"] = hashlib.sha256(body).hexdigest()
    found["document_url"] = document_url
    text = body.decode()
    if kind == "arxiv":
        parsed = Tables()
        parsed.feed(text)
    else:
        markdown = markdown_tables(text)
    for spec in rules:
        tables = parsed.tables.get(spec["anchor"], []) if kind == "arxiv" else markdown
        url = evidence_url + "#" + spec["anchor"]
        names = {row["model"]: row["method"].removeprefix("**").removesuffix("**") for row in spec.get("rows", [])}
        for score in extract(tables, spec):
            found["scores"].append({**score, "reported_model": names.get(score["model"], src.get("repo")),
                                    "benchmark": spec["benchmark"], "locator": spec["locator"],
                                    "source_revision": found["version"], "source_sha256": found["source_sha256"],
                                    "evidence_url": url})
    if archive is not None:
        archive(found["source_sha256"], body)
    return found
