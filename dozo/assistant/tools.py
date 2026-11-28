"""Tools the research assistant can call inside the gateway process.

Each call uses the member's workspace, role, and visibility. A tool returns::

    {"text": str, "summary": str, "parts"?: list[dict]}

``text`` is what the model reads, capped around 30_000 characters by
``_compact``. ``summary`` is the short transcript line. ``parts`` are
operator-visible blocks. A part is ``{"kind": str, "title"?: str, "data": dict}``.
Known kinds with a dedicated renderer are ``table``, ``chart.line``,
``chart.bar``, ``metrics``, ``json``, ``code``, ``diff``, ``plan``, and ``ref``.
Any other kind that matches the name pattern is stored and downloaded as JSON.

A tool with ``run is None`` is dispatched by its registered name through
``Caller.resource``. The gateway implements those names in ``web/ra_resources.py``.
"""
from dataclasses import dataclass
import json
import math
import re
from typing import Callable

REF_TYPES = ("run", "model", "checkpoint", "dataset", "file")
LIMIT = 30000


@dataclass
class Caller:
    """Identity and callbacks for one tool invocation.

    Attributes:
        root: Research data root.
        user (str): Account id.
        workspace (str): Workspace id.
        editor (bool): True when this account may change the workspace.
        include (Callable[[str], bool] | None): Visibility of a training-run
            or benchmark id. ``None`` means the caller may see every id.
        refresh (Callable[[], Caller] | None): Rebuild this object from the
            current login. Used before an approved action so a role change
            is observed. May raise ``ToolError``.
        resource (Callable[[str, ...], dict] | None): ``resource(tool_name, **args)``
            for tools that have no local ``run``. Returns the same dict shape
            as a local tool. ``None`` outside an authenticated workspace.
        arena_view (Callable | None): ``arena_view(operator=bool, include=...)``
            returning the arena overview dict. ``None`` falls back to a live
            ``leaderboards.overview`` scan.
    """
    root: object
    user: str
    workspace: str
    editor: bool
    include: Callable | None = None  # visibility of training runs in this workspace
    refresh: Callable | None = None  # verify current membership, role and workspace at dispatch
    resource: Callable | None = None  # scoped gateway catalog operations
    arena_view: Callable | None = None  # cached arena view, filtered at dispatch


@dataclass
class Tool:
    """One registered tool. The settings profile must list the same ``name``.

    Attributes:
        name (str): Stable id stored in workspace settings and in
            ``tool.name`` transcript events.
        label (str): Short name for the settings page.
        kind (str): ``"read"`` or ``"act"``. An ``act`` tool requires ``editor``.
        description (str): Text sent to the model.
        parameters (dict): JSON Schema object,
            ``{"type": "object", "properties": dict, "required": list[str],
            "additionalProperties": false}``.
        run (Callable[[Caller, ...], dict] | None): Local implementation.
            ``None`` means ``Caller.resource(name, **args)``.
        note (str): Settings-page description. Empty uses ``description``.
    """
    name: str
    label: str
    kind: str  # read | act
    description: str
    parameters: dict
    run: Callable | None = None  # The scoped gateway handles tools without a local function.
    note: str = ""  # what the Settings page says; the description is written for the model


class ToolError(Exception):
    """A tool failure whose message is safe to send back to the model.

    The turn records ``tool.state == "failed"`` and returns the message as
    ``tool_result.text`` with ``isError`` true. The model may try another
    approach. Bugs that are not ``ToolError`` are also answered, but only the
    exception type name is shown.
    """


def _compact(value):
    """Serialize a tool payload for the model, truncating past ``LIMIT`` characters.

    Args:
        value: Any object ``json.dumps`` accepts, plus objects whose ``str``
            form is used via ``default=str``.

    Returns:
        str: Compact JSON, UTF-8 characters preserved. Longer than ``LIMIT``
        (30000) becomes ``text[:30000] + " …[truncated]"``.
    """
    text = json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=str)
    return text if len(text) <= LIMIT else text[:LIMIT] + " …[truncated]"


def _schema(properties=None, required=()):
    """Build a closed JSON Schema object for a tool.

    Args:
        properties (dict | None): Map of parameter name to a JSON Schema
            fragment, for example ``{"run_id": {"type": "string"}}``.
        required: Iterable of parameter names. Stored as a list.

    Returns:
        dict: ``{"type": "object", "properties": dict, "required": list,
        "additionalProperties": False}``.
    """
    return {"type": "object", "properties": properties or {}, "required": list(required), "additionalProperties": False}


# ----- arena -------------------------------------------------------------------------------------

def _arena(caller):
    """Return the arena overview the result tools filter.

    Args:
        caller (Caller): Uses ``arena_view`` when the gateway installed a
            snapshot. Otherwise calls ``leaderboards.overview``, which scans
            lab runs.

    Returns:
        dict: Includes ``models`` (list of model records with ``id`` and
        ``name``), ``sources``, ``published``, ``protocols``, ``families``,
        and ``lab``.
    """
    if caller.arena_view is not None:
        return caller.arena_view(operator=caller.editor, include=caller.include)
    from dozo.model_arena import leaderboards as arena
    return arena.overview(caller.root, caller.editor, include=caller.include)


def arena_results(caller, model=None, benchmark=None, limit=60):
    """Filter published arena rows and this workspace's lab rows.

    Args:
        caller (Caller): Passed to ``_arena``.
        model (str | None): Case-insensitive substring of the model name, or
            an exact model id. The match folds ``pi`` and ``π``.
        benchmark (str | None): Exact protocol id. Unknown ids raise.
        limit (int): Maximum published rows, clamped to 1..200. Default 60.

    Returns:
        dict: ``text`` is compact JSON ``{"published": list, "lab": list,
        "benchmarks": list[str]}``. ``summary`` is ``"{n} published values"``.
        ``parts`` is one ``table`` part, or ``[]`` when no published row matches.
        Each published item includes ``model``, ``model_id``, ``benchmark``,
        ``suite``, ``value`` (number), ``unit`` (str), ``protocol``,
        ``publisher_rank``, ``episodes``, and ``source``.

    Raises:
        ToolError: ``benchmark`` is not in ``data["protocols"]``.
    """
    data = _arena(caller)
    names = {m["id"]: m["name"] for m in data["models"]}
    sources = {s["id"]: s["title"] for s in data["sources"]}
    needle = (model or "").casefold().replace("pi", "π")
    rows = [p for p in data["published"]
            if (not benchmark or p["benchmark"] == benchmark)
            and (not model or needle in names.get(p["model"], p["model"]).casefold().replace("pi", "π") or model == p["model"])]
    if benchmark and benchmark not in data["protocols"]:
        raise ToolError("Unknown benchmark. Known: " + ", ".join(data["protocols"]))
    rows.sort(key=lambda p: (p["benchmark"], p["suite"], -p["value"]))
    rows = rows[:max(1, min(int(limit or 60), 200))]
    out = [{"model": names.get(p["model"], p["model"]), "model_id": p["model"], "benchmark": p["benchmark"],
            "suite": p["suite"], "value": p["value"], "unit": p.get("metric_unit") or "%",
            "protocol": p["protocol"] + (": " + p["deviation"] if p.get("deviation") else ""),
            "publisher_rank": p.get("official_rank"), "of": p.get("ranked_entries"), "episodes": p.get("episodes"),
            "third_party": p["third_party"], "status": p["status"], "source": sources.get(p["source"], p["source"]),
            "evidence": p.get("evidence_url")} for p in rows]
    lab = [{"checkpoint": r["checkpoint"], "suite": r["suite"], "value": r["value"], "unit": r.get("unit") or "%",
            "episodes": r.get("episodes"), "comparable": r["comparable"], "run": r["run_id"]}
           for r in data["lab"] if not benchmark or benchmark.startswith("lab")]
    part = {"kind": "table", "title": "Published results" + (" · " + benchmark if benchmark else "") + (" · " + model if model else ""),
            "data": {"columns": ["Model", "Benchmark", "Suite", "Value", "Unit", "Rank", "Protocol", "Source"],
                     "rows": [[r["model"], r["benchmark"], r["suite"], r["value"], r["unit"],
                               f"#{r['publisher_rank']}/{r['of']}" if r["publisher_rank"] else "",
                               r["protocol"], r["source"]] for r in out]}}
    return {"text": _compact({"published": out, "lab": lab[:40], "benchmarks": list(data["protocols"])}),
            "summary": f"{len(out)} published values", "parts": [part] if out else []}


def arena_models(caller, query=None):
    """List arena models, excluding the ``robodojo-entries`` family.

    Args:
        caller (Caller): Passed to ``_arena``.
        query (str | None): Case-insensitive substring of the model name or
            its publisher family name.

    Returns:
        dict: ``text`` is a JSON list of ``{id, name, publisher, variant_of,
        params_b, license, open_weights, memory_gb}``. ``memory_gb`` is
        ``{"inference": number|None, "lora": number|None}``. ``parts`` is one
        table titled ``"Models in the arena"``.
    """
    data = _arena(caller)
    families = {f["id"]: f["name"] for f in data["families"]}
    q = (query or "").casefold()
    rows = [m for m in data["models"] if m["family"] != "robodojo-entries"
            and (not q or q in (m["name"] + " " + families.get(m["family"], "")).casefold())]
    out = [{"id": m["id"], "name": m["name"], "publisher": families.get(m["family"]), "variant_of": m.get("parent_model"),
            "params_b": m["params"]["value"], "license": m.get("license"), "open_weights": m.get("open_weights"),
            "memory_gb": {k: (v or {}).get("gb") for k, v in (m.get("memory") or {}).items()}} for m in rows]
    return {"text": _compact(out), "summary": f"{len(out)} models",
            "parts": [{"kind": "table", "title": "Models in the arena", "data": {
                "columns": ["Model", "Publisher", "Parameters (B)", "Inference GB", "LoRA GB"],
                "rows": [[m["name"], m["publisher"], m["params_b"], m["memory_gb"].get("inference"), m["memory_gb"].get("lora")] for m in out]}}]}


def arena_refresh(caller):
    """Start a pull of every registered arena source.

    Args:
        caller (Caller): ``editor`` must be true. ``user`` is recorded as the
            pull owner.

    Returns:
        dict: ``text`` is ``{"pull": str|None, "state": str|None}``.
        ``summary`` is ``"source pull started"``.

    Raises:
        ToolError: The caller is not an editor, or a pull is already running.
    """
    from dozo.model_arena import leaderboards as arena
    if not caller.editor:
        raise ToolError("Refreshing results needs editor access to this workspace.")
    try:
        pull = arena.start_pull(caller.root, caller.user)
    except RuntimeError as exc:
        raise ToolError(str(exc)) from exc
    return {"text": _compact({"pull": pull.get("id"), "state": pull.get("state")}), "summary": "source pull started"}


# ----- training and benchmark runs -----------------------------------------------------------------

def runs_list(caller, kind=None, limit=20):
    """List training and benchmark runs without probing GPUs.

    Args:
        caller (Caller): ``include`` hides runs the account cannot see.
        kind (str | None): ``"finetune"``, ``"foundation"``, ``"benchmark"``,
            or ``None`` for every kind.
        limit (int): Clamped to 1..100. Default 20.

    Returns:
        dict: ``text`` is a JSON list. Each run keeps ``id``, ``kind``,
        ``state``, ``label``, ``suite``, ``parent_id``, ``model_id``,
        ``recipe``, ``created_at``, ``updated_at``, and ``has_checkpoint``.
        ``parts`` is up to six ``ref`` parts with ``data.type == "run"``.
    """
    from dozo.training import registry_index, vla_runs
    with registry_index.open_index(caller.root) as project:
        runs = vla_runs.listed_runs(caller.root, project, caller.include)
    runs = [r for r in runs if not kind or r.get("kind") == kind][:max(1, min(int(limit or 20), 100))]
    out = [{k: r.get(k) for k in ("id", "kind", "state", "label", "suite", "parent_id", "model_id", "recipe", "created_at",
                                  "updated_at", "has_checkpoint")} for r in runs]
    return {"text": _compact(out), "summary": f"{len(out)} runs",
            "parts": [{"kind": "ref", "data": {"type": "run", "id": r["id"], "label": r.get("label") or r["id"],
                                                "detail": " · ".join(str(x) for x in (r["kind"], r["state"], r.get("suite")) if x)}}
                      for r in out[:6]]}


def run_detail(caller, run_id):
    """Read one run's state, metrics, and recent history.

    Args:
        caller (Caller): ``include``, when set, must accept ``run_id``.
        run_id (str): ``vla-`` plus 32 lowercase hex digits.

    Returns:
        dict: ``text`` is the compact JSON of ``vla_runs.detail``. ``summary``
        names the run state. ``parts`` may include a ``ref`` to the run.

    Raises:
        ToolError: The id is malformed, invisible, or unknown.
    """
    from dozo.training import vla_runs
    if not isinstance(run_id, str) or not re.fullmatch(r"vla-[0-9a-f]{32}", run_id):
        raise ToolError("Give a run ID such as vla-0123…")
    if caller.include is not None and not caller.include(run_id):
        raise ToolError("No such run in this workspace.")
    try:
        item = vla_runs.detail(caller.root, run_id)
    except (FileNotFoundError, KeyError, ValueError) as exc:
        raise ToolError("No such run in this workspace.") from exc
    keep = {k: item.get(k) for k in ("id", "kind", "state", "label", "suite", "parent_id", "model_id", "error", "created_at")}
    bench = item.get("benchmark") or {}
    keep["benchmark"] = {k: bench.get(k) for k in ("suite", "episodes", "planned_episodes", "metrics", "kind", "tasks")} if bench else None
    keep["history_tail"] = (item.get("history") or [])[-20:]
    metrics = bench.get("metrics") or {}
    parts = [{"kind": "metrics", "title": keep.get("label") or run_id, "data": {"items": [
        {"label": k.replace("_", " "), "value": v, "note": f"{bench.get('episodes')} episodes" if bench.get("episodes") else None}
        for k, v in metrics.items() if isinstance(v, (int, float))]}}] if metrics else []
    return {"text": _compact(keep), "summary": keep.get("state") or "read", "parts": parts}


# ----- the web -----------------------------------------------------------------------------------

def web_fetch(caller, url):
    """Read a public HTTPS page or PDF as text for the model.

    The fetch shares the arena importer's four slots and its deadline.
    Redirect and URL checks live in that importer.

    Args:
        caller (Caller): Unused. The page is not a workspace file.
        url (str): Public ``https`` URL.

    Returns:
        dict: ``text`` is the extracted page text, possibly truncated.
        ``summary`` names the host or the failure.

    Raises:
        ToolError: The URL is rejected or the fetch fails.
    """
    from dozo.model_arena import imports as arena_imports, tables as arena_tables
    try:
        raw = arena_imports._fetch(arena_imports._url(url))
    except (ValueError, OSError, RuntimeError) as exc:
        raise ToolError(str(exc) or "The page could not be read.") from exc
    if raw.lstrip().startswith(b"%PDF-"):
        import pymupdf
        try:
            with pymupdf.open(stream=raw, filetype="pdf") as document:
                if document.needs_pass or document.page_count > arena_imports.settings()["paper_pages"]:
                    raise ToolError("This PDF requires a password or exceeds the configured page limit.")
                pages, chars = [], 0
                for index, page in enumerate(document, 1):
                    content = page.get_text()[:LIMIT - chars]
                    if content.strip():
                        section = f"[Page {index}]\n" + content
                        pages.append(section)
                        chars += len(section)
                    if chars >= LIMIT:
                        break
            if not pages:
                raise ToolError("This PDF has no extractable text. Upload a text version.")
            return {"text": "\n".join(pages)[:LIMIT], "summary": f"Read text from {len(pages)} PDF pages"}
        except (RuntimeError, pymupdf.FileDataError) as exc:
            raise ToolError("The document could not be read as a PDF.") from exc
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ToolError("The source is not a UTF-8 page or a supported paper.") from exc
    if text.lstrip().startswith("<"):
        text = re.sub(r"(?is)<(script|style)\b.*?</\1>", " ", text)
        text = arena_tables.plain_text(text)
    text = re.sub(r"\n\s*\n+", "\n\n", text)
    return {"text": text[:LIMIT], "summary": f"{len(raw) // 1024 or 1} KB read"}


# ----- presenting results ------------------------------------------------------------------------

def _finite(value):
    """True for a real finite number. ``True`` and ``False`` are not numbers.

    Args:
        value: Candidate.

    Returns:
        bool: ``int`` or ``float``, not ``bool``, and ``math.isfinite``.
    """
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _check_part(kind, data):
    """Reject a part the browser cannot render, and cap its JSON size.

    Args:
        kind (str): 1..48 characters matching ``[a-z][a-z0-9_.-]*``.
        data (dict): Kind-specific payload.

            * ``table``: ``{columns: list[str], rows: list[list]}``, at most 500 rows.
            * ``chart.line``: ``{series: [{name: str, points: [[x, y], ...]}]}``,
              at most 8 series and 2000 numeric points each.
            * ``chart.bar``: ``{bars: [{label: str, value: number}]}``, at most 60 bars.
            * ``metrics``: ``{items: [{label: str, value, unit?: str, note?: str}]}``,
              at most 12 items. ``value`` is a string, bool, finite number, or null.
            * ``code``: ``{code: str}`` up to 40000 characters, optional ``language``.
            * ``diff``: ``{path: str, before: str, after: str}``.
            * ``plan``: ``{steps: [{text: str, state: "todo"|"doing"|"done"}]}``,
              at most 20 steps.
            * ``ref``: ``{type: "run"|"model"|"checkpoint"|"dataset"|"file", id: str}``.
            * Any other kind, including ``json``, is accepted when
              ``json.dumps(data)`` is at most 200_000 characters.

    Returns:
        None.

    Raises:
        ToolError: The kind name, the payload, or the size is illegal.

    Example:
        ``_check_part("metrics", {"items": [{"label": "Success", "value": 0.8}]})``
        returns ``None``. ``_check_part("table", {"columns": ["A"], "rows": [[1], [2, 3]]})``
        raises because a row length differs from the column count.
    """
    if not isinstance(kind, str) or not re.fullmatch(r"[a-z][a-z0-9_.-]{0,47}", kind):
        raise ToolError("Enter a valid result kind.")
    if not isinstance(data, dict):
        raise ToolError("data must be an object")
    scalar = lambda v: v is None or isinstance(v, (str, bool)) or _finite(v)
    if kind == "table":
        cols, rows = data.get("columns"), data.get("rows")
        if not (isinstance(cols, list) and all(isinstance(c, str) for c in cols) and isinstance(rows, list)
                and len(rows) <= 500 and all(isinstance(r, list) and len(r) == len(cols) and all(map(scalar, r)) for r in rows)):
            raise ToolError("table needs columns: [str] and rows: [[value per column]] (up to 500 rows)")
    elif kind == "chart.line":
        series = data.get("series")
        if not (isinstance(series, list) and 0 < len(series) <= 8 and all(
                isinstance(s, dict) and isinstance(s.get("name"), str) and isinstance(s.get("points"), list)
                and 0 < len(s["points"]) <= 2000 and all(isinstance(p, list) and len(p) == 2 and all(map(_finite, p)) for p in s["points"])
                for s in series)):
            raise ToolError("chart.line needs series: [{name, points: [[x, y], …]}] with numbers")
    elif kind == "chart.bar":
        bars = data.get("bars")
        if not (isinstance(bars, list) and 0 < len(bars) <= 60 and all(
                isinstance(b, dict) and isinstance(b.get("label"), str) and _finite(b.get("value")) for b in bars)):
            raise ToolError("chart.bar needs bars: [{label, value}]")
    elif kind == "metrics":
        items = data.get("items")
        if not (isinstance(items, list) and 0 < len(items) <= 12 and all(
                isinstance(i, dict) and isinstance(i.get("label"), str) and "value" in i and scalar(i["value"])
                and all(i.get(k) is None or isinstance(i[k], str) for k in ("note", "unit")) for i in items)):
            raise ToolError("metrics needs items: [{label, value, unit?, note?}]")
    elif kind == "code":
        if not isinstance(data.get("code"), str) or len(data["code"]) > 40000:
            raise ToolError("code needs code: str and optionally language")
    elif kind == "diff":
        if not all(isinstance(data.get(k), str) for k in ("path", "before", "after")):
            raise ToolError("diff needs path, before and after as text")
    elif kind == "plan":
        steps = data.get("steps")
        if not (isinstance(steps, list) and 0 < len(steps) <= 20 and all(
                isinstance(s, dict) and isinstance(s.get("text"), str) and s.get("state") in ("todo", "doing", "done") for s in steps)):
            raise ToolError("plan needs steps: [{text, state: todo|doing|done}]")
    elif kind == "ref":
        if data.get("type") not in REF_TYPES or not isinstance(data.get("id"), str):
            raise ToolError("ref needs a run, model, checkpoint, dataset or file and an ID")
    if len(json.dumps(data)) > 200000:
        raise ToolError("The result is too large to show. Summarize it first.")


def present(caller, kind, data, title=None):
    """Show a structured block in the transcript. The model is told it was shown.

    Args:
        caller (Caller): Unused. Present does not read the workspace.
        kind (str): See ``_check_part``.
        data (dict): See ``_check_part``.
        title (str | None): Optional heading, at most 160 characters.

    Returns:
        dict: ``{"text": "Shown to the user.", "summary": kind,
        "parts": [{"kind": kind, "title": title, "data": data}]}``.

    Example:
        ``present(caller, "metrics", {"items": [{"label": "Success", "value": 0.8, "unit": "%"}]}, "Held-out")``
        stores one metrics part. The number's unit stays in ``data``; the prose
        reply explains it separately.
    """
    _check_part(kind, data)
    if title is not None and (not isinstance(title, str) or len(title) > 160):
        raise ToolError("title must be text up to 160 characters")
    return {"text": "Shown to the user.", "summary": kind, "parts": [{"kind": kind, "title": title, "data": data}]}


TOOLS = {t.name: t for t in (
    Tool("world_skill_recall", "Recall a validated manipulation procedure", "read",
         "Retrieve workspace skill cards from native development evidence by manipulation phase and object.",
         _schema({"scene": {"type": "string"}, "robot": {"type": "string"},
                  "phases": {"type": "array", "items": {"type": "string"}},
                  "objects": {"type": "array", "items": {"type": "string"}}})),
    Tool("world_development_evidence", "Inspect world development evidence", "read",
         "List world families or read workspace development rollouts and candidate experience. "
         "Use family_id for evidence. Sealed and physical trials are excluded.",
         _schema({"family_id": {"type": "string"}})),
    Tool("world_revision_candidate", "Create a candidate world revision", "act",
         "Use a failed development rollout to create a bounded, reproducible candidate family. "
         "Keep the original scene and capture, vary XY layouts only, and explain the hypothesis. "
         "The candidate needs independent evaluation.",
         _schema({"family_id": {"type": "string"}, "run_id": {"type": "string"}, "name": {"type": "string"},
                  "seed": {"type": "integer", "minimum": 0}, "count": {"type": "integer", "minimum": 1},
                  "offset_xy_m": {"type": "number", "exclusiveMinimum": 0},
                  "hypothesis": {"type": "string"}, "applicability": {"type": "string"}},
                 ["family_id", "run_id", "name", "seed", "count", "offset_xy_m", "hypothesis", "applicability"])),
    Tool("workspace_resources", "Find workspace data and files", "read", "Find active workspace files and datasets by name or ID.",
         _schema({"query": {"type": "string"}})),
    Tool("workspace_read_text", "Read a workspace text file", "read", "Read a UTF-8 workspace file to inspect data or revise a script.",
         _schema({"file_id": {"type": "string"}}, ["file_id"])),
    Tool("workspace_write_text", "Save a script or text artifact", "act",
         "Save a new UTF-8 workspace file. To revise an existing file provide its source_file_id and expected_sha256. "
         "The prior version remains available. The file is never executed.",
         _schema({k: {"type": "string"} for k in ("name", "content", "source_file_id", "expected_sha256")}, ["name", "content"])),
    Tool("workspace_manage_file", "Manage a workspace file", "act", "Rename, archive or restore a workspace file.",
         _schema({"file_id": {"type": "string"}, "action": {"type": "string", "enum": ["rename", "archive", "restore"]},
                  "name": {"type": "string"}}, ["file_id", "action"])),
    Tool("arena_results", "Arena results", "read",
         "Published benchmark results in the model arena, with units, protocol, publisher rank, episodes and source, "
         "plus this workspace's lab measurements. Filter by model name or ID and by benchmark ID.",
         _schema({"model": {"type": "string"}, "benchmark": {"type": "string"}, "limit": {"type": "integer", "minimum": 1, "maximum": 200}}),
         arena_results),
    Tool("arena_models", "Arena models", "read",
         "Models in the arena with publisher, parameters, license and GPU memory needs.",
         _schema({"query": {"type": "string"}}), arena_models),
    Tool("runs_list", "Runs", "read",
         "Training and benchmark runs in this workspace, newest first.",
         _schema({"kind": {"type": "string", "enum": ["finetune", "foundation", "benchmark"]},
                  "limit": {"type": "integer", "minimum": 1, "maximum": 100}}), runs_list),
    Tool("run_detail", "Run detail", "read",
         "One run's state, benchmark metrics, episodes and recent metric history.",
         _schema({"run_id": {"type": "string"}}, ["run_id"]), run_detail),
    Tool("present", "Show a result", "read",
         "Show a structured result to the user: table {columns, rows}, chart.line {series: [{name, points}], x_label, y_label}, "
         "chart.bar {bars: [{label, value}], unit}, metrics {items: [{label, value, unit, note}]}, json {value}, "
         "code {language, code}, diff {path, before, after}, plan {steps: [{text, state}]}, ref {type, id, label}. "
         "Use it for numbers the user will compare; keep prose for the explanation.",
         _schema({"kind": {"type": "string"}, "title": {"type": "string"}, "data": {"type": "object"}}, ["kind", "data"]),
         present, "Tables, charts, metrics, plans and code in the conversation"),
    Tool("web_fetch", "Read a web page", "read",
         "Read a public HTTPS page or paper as text.", _schema({"url": {"type": "string"}}, ["url"]), web_fetch),
    Tool("arena_refresh", "Refresh arena results", "act",
         "Start a pull of every registered arena source. Changes are listed for review before they count.",
         _schema(), arena_refresh),
)}


def call(caller, name, args):
    """Run one tool by its registered name.

    Args:
        caller (Caller): Identity and callbacks.
        name (str): Key in ``TOOLS``.
        args (dict): JSON object from the model. Keys must match the tool
            schema. Unexpected keywords surface as ``ToolError``.

    Returns:
        dict: ``{"text": str, "summary": str, "parts": list[dict]}``. ``parts``
        may be omitted by a tool; the turn treats a missing list as empty.

    Raises:
        ToolError: Unknown tool, non-object arguments, a local or gateway
        failure, or no ``Caller.resource`` for a gateway tool.

    Example:
        ``call(caller, "present", {"kind": "metrics", "data": {"items":
        [{"label": "Success", "value": 0.8}]}})`` returns
        ``{"text": "Shown to the user.", "summary": "metrics", "parts": [...]}``.
    """
    tool = TOOLS.get(name)
    if tool is None:
        raise ToolError("Unknown tool.")
    if not isinstance(args, dict):
        raise ToolError("Arguments must be an object.")
    try:
        if tool.run is not None:
            return tool.run(caller, **args)
        if caller.resource is None:
            raise ToolError("This tool requires an authenticated workspace.")
        try:
            return caller.resource(name, **args)
        except (ValueError, PermissionError) as exc:
            raise ToolError(str(exc)) from exc
    except TypeError as exc:
        raise ToolError(f"Invalid arguments for {name}: {exc}") from exc


def describe(name, args):
    """One short line for the transcript and the approval card.

    Args:
        name (str): Tool name.
        args (dict): The model's arguments. Non-dict values are stringified
            and the result is clipped.

    Returns:
        str: At most a few hundred characters. ``workspace_write_text``,
        ``world_revision_candidate``, ``arena_refresh``, and ``web_fetch``
        have dedicated sentences. Other tools join ``key=value`` pairs,
        skipping dict and list values, and clip at 200 characters.
    """
    if name == "workspace_write_text":
        return "Save " + str(args.get("name", ""))[:140] + " in this workspace. Inspect the proposed content before approval."
    if name == "world_revision_candidate":
        return (f"Create {args.get('count')} candidate layouts (XY variation {args.get('offset_xy_m')} m) "
                f"from development run {args.get('run_id')}.")
    if name == "arena_refresh":
        return "Pull every registered arena source again. New values wait for review."
    if name == "web_fetch":
        return "Read " + str(args.get("url", ""))[:200]
    return ", ".join(f"{k}={v}" for k, v in args.items() if not isinstance(v, (dict, list)))[:200]
