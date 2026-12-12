"""Plug-in contract: a profile entry names an improver module, and only the gate imports its evaluator.

Plug-ins are declared in the RSI profile, never discovered. :func:`load` imports the entry's
``module`` (the improver) and nothing else. The improver module defines:

- ``ARTIFACT_KIND``: a string such as ``"rule_table_v1"``. An artifact is a JSON object.
- ``initial(params) -> artifact``: the first artifact of a line. ``params`` are the entry's parameters.
- ``grammar(artifact) -> {rule: [alternative options]}``: the single-rule edits of ``artifact``.
- ``apply(artifact, rule, option) -> artifact``: a new artifact with one rule set to ``option``.
- ``environment(params, streams) -> Environment``: where cases happen (see :class:`Environment`:
  ``handle``, ``deploy`` and the optional ``attach_deployment``).
- ``predictor(params) -> Predictor | None``: counterfactual scoring (see :class:`Predictor`).
- ``CREDIT``: tuple of credit rule names it supports. Each must be in ``credit.BUILT_IN`` once the module
  is imported, so a plug-in's own rule registers itself on import.
- ``PROPOSERS``: tuple of proposer names it supports.
- ``EVALUATOR``: dotted path of the evaluator module, under ``dozo.robot_learning.``.

and optionally:

- ``after_reject(incumbent, candidate) -> artifact | None``: the incumbent adjusted after a rejection.
- ``label(artifact) -> str``: a short human-readable name.
- ``priority(artifact) -> tuple[str, ...]``: the order in which rules are reviewed (credit tie-breaking).
  Without it the review order is the grammar's rule names, sorted (:func:`review_priority`).

The evaluator module, imported by :func:`load_evaluator` for the gate only, defines
``development_check(artifact, key, streams, params) -> dict | None``. ``params`` are the line's plug-in
parameters, the same ones ``environment`` and ``predictor`` receive, so the check runs on the same
target. It returns ``{"verified": bool, "healthy_before": [bool], "healthy_after": [bool],
"executions": int}`` for one artifact on ``key``, or ``None`` when ``key`` has no failure to assign.
Whether a key has a failure must not depend on the artifact, so a caller that checks the incumbent and the
candidate on the same key gets two rows or two ``None``.

A stream factory ``streams(purpose, *parts) -> random.Random`` is bound by the loop to the line's seed,
stream key and generation (``records.stream``). Every random draw of a plug-in comes from a stream named
by purpose and parts, so the same key gives the same noise to every artifact.

Boundary: the improver's import graph must not reach its evaluator module or
``dozo.robot_learning.rsi.gates``. :func:`improver_imports` lists that graph statically.
"""

import ast
import importlib
import inspect
from dataclasses import dataclass
from pathlib import Path
from types import ModuleType
from typing import Optional, Protocol

import dozo

from . import credit

PACKAGE = "dozo.robot_learning."
GATES = "dozo.robot_learning.rsi.gates"
REQUIRED_FUNCTIONS = ("initial", "grammar", "apply", "environment", "predictor")
OPTIONAL_FUNCTIONS = ("after_reject", "label", "priority")


class Environment(Protocol):
    """Improver side. Cases happen here; the gate never sees this object."""

    def handle(self, artifact: dict, key: str, streams) -> Optional[dict]:
        """Handle the failure of ``key`` with ``artifact``: a ``dozo.rsi.case.v1`` case with
        ``deployment`` None, or None when ``key`` has no failure."""

    def deploy(self, artifact: dict, case: dict, key: str, streams) -> dict:
        """The later deployment of the correction ``case`` submitted: ``{"success": bool, "readings": list}``."""

    def attach_deployment(self, case: dict, deployment: dict) -> dict:
        """Optional. A new case (the input is not changed) with ``deployment`` stored as
        ``case["deployment"]`` and its readings added as readouts ``{"stage": "deployment", "value", "chosen",
        "rival"}`` of the decision that committed those forecasts. The loop calls it after ``deploy`` and
        before charging the ledger, so forecast credit sees
        deployment misses. Without it the loop only stores ``case["deployment"]``."""


class Predictor(Protocol):
    """Improver side. Scores artifacts on stored cases without spending target executions."""

    replays_per_case: int  # grid of the per-case mean is 1 / replays_per_case (gates.prior_variance)

    def gain(self, candidate: dict, incumbent: dict, library: list, streams) -> "tuple[float, float]":
        """Mean paired difference of candidate minus incumbent over ``library`` and its standard error."""

    def deployment(self, case: dict, key: str, streams) -> float:
        """Forecast probability that the correction of ``case`` succeeds when deployed."""

    def pool(self) -> int:
        """Number of stored cases behind the most recent ``gain``."""


@dataclass(frozen=True)
class Plugin:
    entry: dict
    improver: ModuleType
    evaluator_module: str


def _is_names(value):
    return isinstance(value, tuple) and bool(value) and all(isinstance(name, str) and name for name in value)


def load(entry: dict) -> Plugin:
    """Import the entry's improver module and check it against the contract and the entry."""
    name = entry.get("module")
    if not isinstance(name, str) or not name.startswith(PACKAGE):
        raise ValueError(f"plug-in module must be under {PACKAGE}: {name!r}")
    module = importlib.import_module(name)
    missing = [attr for attr in ("ARTIFACT_KIND", *REQUIRED_FUNCTIONS, "CREDIT", "PROPOSERS", "EVALUATOR")
               if not hasattr(module, attr)]
    if missing:
        raise ValueError(f"{name} is not an RSI plug-in: missing {', '.join(missing)}")
    for attr in REQUIRED_FUNCTIONS + tuple(a for a in OPTIONAL_FUNCTIONS if hasattr(module, a)):
        if not callable(getattr(module, attr)):
            raise ValueError(f"{name}.{attr} must be callable")
    if not isinstance(module.ARTIFACT_KIND, str) or not module.ARTIFACT_KIND:
        raise ValueError(f"{name}.ARTIFACT_KIND must be a non-empty string")
    for attr in ("CREDIT", "PROPOSERS"):
        if not _is_names(getattr(module, attr)):
            raise ValueError(f"{name}.{attr} must be a non-empty tuple of names")
    unknown = [rule for rule in module.CREDIT if rule not in credit.BUILT_IN]
    if unknown:
        raise ValueError(f"{name} supports unregistered credit rules: {', '.join(unknown)}")
    evaluator = module.EVALUATOR
    if not isinstance(evaluator, str) or not evaluator.startswith(PACKAGE) or evaluator in (name, GATES):
        raise ValueError(f"{name}.EVALUATOR must name a separate module under {PACKAGE}: {evaluator!r}")
    if entry.get("artifact_kind", module.ARTIFACT_KIND) != module.ARTIFACT_KIND:
        raise ValueError(f"entry artifact kind {entry['artifact_kind']!r} is not {module.ARTIFACT_KIND!r}")
    for field, supported in (("credit", module.CREDIT), ("proposers", module.PROPOSERS)):
        extra = [item for item in entry.get(field, ()) if item not in supported]
        if extra:
            raise ValueError(f"entry {field} {', '.join(extra)} not supported by {name}")
    return Plugin(entry=dict(entry), improver=module, evaluator_module=evaluator)


def load_evaluator(plugin: Plugin) -> ModuleType:
    """Import the plug-in's evaluator module. Only the gate calls this."""
    module = importlib.import_module(plugin.evaluator_module)
    check = getattr(module, "development_check", None)
    if not callable(check):
        raise ValueError(f"{plugin.evaluator_module} has no development_check")
    try:
        inspect.signature(check).bind(None, None, None, None)
    except TypeError:
        raise ValueError(f"{plugin.evaluator_module}.development_check must take "
                         "(artifact, key, streams, params)") from None
    return module


def review_priority(plugin: Plugin, artifact: dict) -> "tuple[str, ...]":
    """The artifact's review order of rules: the plug-in's ``priority`` or the sorted grammar rule names."""
    order = getattr(plugin.improver, "priority", None)
    if order is not None:
        return tuple(order(artifact))
    return tuple(sorted(plugin.improver.grammar(artifact)))


def _root():
    return Path(next(iter(dozo.__path__))).resolve().parent


def _source(name):
    base = _root().joinpath(*name.split("."))
    for path in (base.with_name(base.name + ".py"), base / "__init__.py"):
        if path.is_file():
            return path
    return None


def _parents(name):
    parts = name.split(".")
    return [".".join(parts[:index]) for index in range(1, len(parts))]


def _type_checking(test):
    return ((isinstance(test, ast.Name) and test.id == "TYPE_CHECKING")
            or (isinstance(test, ast.Attribute) and test.attr == "TYPE_CHECKING"))


def _runnable(nodes, functions):
    """AST nodes that can run. ``if TYPE_CHECKING:`` bodies never do; function bodies only when called,
    so they are skipped unless ``functions``."""
    for node in nodes:
        if isinstance(node, ast.If) and _type_checking(node.test):
            yield from _runnable(node.orelse, functions)
            continue
        if not functions and isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            continue
        yield node
        yield from _runnable(ast.iter_child_nodes(node), functions)


def _imports(name, path, functions):
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    package = name if path.name == "__init__.py" else name.rpartition(".")[0]
    found = set()
    for node in _runnable([tree], functions):
        if isinstance(node, ast.Import):
            found.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            if node.level:
                parts = package.split(".")
                base = ".".join(parts[:len(parts) - node.level + 1])
                origin = f"{base}.{node.module}" if node.module else base
            else:
                origin = node.module
            found.add(origin)
            found.update(f"{origin}.{alias.name}" for alias in node.names if alias.name != "*")
    return found


def improver_imports(module_name: str) -> "set[str]":
    """Modules under ``dozo`` that the improver ``module_name`` imports, found by reading source.

    Inside the plug-in's own package (the improver's package, or the improver itself when it is a
    package) every ``import`` and ``from ... import`` counts, including those inside functions, so a lazy
    import of the evaluator is caught. Elsewhere only import-time statements count: a platform module's
    lazy import belongs to that module, not to the plug-in. Relative imports are resolved, the parent
    packages every import runs are included, ``if TYPE_CHECKING:`` blocks are skipped, and dynamic imports
    (``importlib.import_module``) are not followed. The result excludes ``module_name``.
    """
    start = _source(module_name) if module_name.startswith("dozo.") else None
    if start is None:
        raise ValueError(f"no source for {module_name!r} under dozo")
    scope = module_name if start.name == "__init__.py" else module_name.rpartition(".")[0]
    reached = set()
    pending = [module_name, *_parents(module_name)]
    while pending:
        name = pending.pop()
        if name in reached or not (name == "dozo" or name.startswith("dozo.")):
            continue
        path = _source(name)
        if path is None:
            continue
        reached.add(name)
        own = name == scope or name.startswith(scope + ".")
        for imported in _imports(name, path, functions=own):
            pending.extend([imported, *_parents(imported)])
    reached.discard(module_name)
    return reached
