"""How each assistant provider is reached, and the official options of its models.

The registry is part of the installed assistant profile (``configs/assistant/assistant.json``). Each entry under
``providers`` has a ``kind``:

* ``hosted``: a cloud provider reached with a workspace key. ``base_url`` is the fixed upstream the relay calls,
  ``run_api`` is the API a turn speaks and ``key_header`` names the header the key travels in.
* ``local``: an OpenAI-compatible server on an address the deployment operator approved (``worker.local_endpoints``).
* ``plan``: the operator's Claude Code or Codex subscription, driven through the installed command-line tool.

``known`` lists official per-model facts copied from the provider's documentation (verified 2026-12-09):
``{id, name, window, input_max?, efforts, effort_default, status?, note?}``. ``window`` is the context window in
tokens, or ``null`` when the documentation gives no exact number. ``efforts`` are the levels the model takes on the
route RA uses, lowest first, and ``effort_default`` the level the provider applies when a request names none. A
value the documentation does not give stays empty; RA never fills it with a guess.

A model's options come from the provider's live list where it reports them, else from ``known``, else nothing
(:func:`options`).
"""

# Every effort level and plan mode, lowest first. "ultra" (Codex) and "ultracode" (Claude Code) are plan modes.
EFFORTS = ("none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "ultracode")
PLAN_MODES = ("ultra", "ultracode")
LABELS = {"none": "None", "minimal": "Minimal", "low": "Low", "medium": "Medium", "high": "High",
          "xhigh": "Extra high", "max": "Max", "ultra": "Ultra", "ultracode": "Ultracode"}
KINDS = ("hosted", "local", "plan")
# The request shape a hosted provider's turns use: Anthropic Messages, OpenAI Responses, the native Gemini API, or
# OpenAI Chat Completions. Local servers and plans always speak Chat Completions.
APIS = ("anthropic-messages", "openai-responses", "google-generative-ai", "openai-completions")
COMPLETIONS = "openai-completions"
# "authorization" sends a Bearer credential; the others send the key as that header's value.
KEY_HEADERS = ("authorization", "x-api-key", "x-goog-api-key", "x-litellm-api-key")
STATUSES = ("legacy", "preview", "deprecated")
PLANS = ("claude-code", "codex")


def levels(values):
    """Keep the effort names in ``values`` that RA knows, in the vocabulary's order.

    Args:
        values: Any iterable. Items that are not one of ``EFFORTS`` are ignored.

    Returns:
        list[str]: Distinct levels, lowest first.

    Example:
        ``levels(["high", "low", "persistent"])`` is ``["low", "high"]``.
    """
    given = {value for value in values if isinstance(value, str)}
    return [level for level in EFFORTS if level in given]


def _check_known(provider, model):
    """Raise ValueError when one ``known`` entry is not in the documented shape."""
    if not isinstance(model, dict) or not isinstance(model.get("id"), str) or not isinstance(model.get("name"), str):
        raise ValueError(f"The assistant registry describes a {provider} model without an id and name.")
    efforts = model.get("efforts")
    window, input_max = model.get("window"), model.get("input_max")
    if (not isinstance(efforts, list) or efforts != levels(efforts) or len(efforts) != len(set(efforts))
            or (model.get("effort_default") is not None and model["effort_default"] not in efforts)
            or ("ultracode" in efforts and ("xhigh" not in efforts or provider != "claude-code"))
            or ("ultra" in efforts and provider != "codex")
            or not (window is None or (type(window) is int and window > 0))
            or not (input_max is None or (type(input_max) is int and 0 < input_max <= (window or input_max)))
            or model.get("status") not in (None, *STATUSES)
            or not isinstance(model.get("note", ""), str)
            or not isinstance(model.get("aliases", []), list)
            or not all(isinstance(alias, str) and alias and alias != model["id"] for alias in model.get("aliases", []))):
        raise ValueError(f"The assistant registry describes {provider} model {model['id']} wrongly.")


def check(profile):
    """Check the registry fields of every provider in a loaded profile.

    Args:
        profile (dict): The parsed assistant profile.

    Returns:
        None.

    Raises:
        ValueError: A provider has an unknown ``kind``; a hosted provider lacks an https ``base_url``, a known
        ``run_api`` or ``key_header``; a ``known`` model has unordered or unknown levels, a default outside its levels,
        a plan mode on the wrong provider, a window that is not a positive integer, or an alias that is empty or names
        another model.
    """
    for provider, spec in profile["providers"].items():
        kind = spec.get("kind")
        if kind not in KINDS:
            raise ValueError(f"The assistant registry gives {provider} an unknown kind.")
        if kind == "hosted" and (not isinstance(spec.get("base_url"), str) or spec.get("run_api") not in APIS
                                 or spec.get("key_header") not in KEY_HEADERS):
            raise ValueError(f"The assistant registry describes how to reach {provider} wrongly.")
        if kind == "plan" and provider not in PLANS:
            raise ValueError(f"The assistant registry names an unknown plan {provider}.")
        names = []
        for model in spec.get("known", []):
            _check_known(provider, model)
            names += [model["id"], *model.get("aliases", [])]
        if len(names) != len(set(names)):
            raise ValueError(f"The assistant registry names one {provider} model id twice.")
        windows = spec.get("codex_windows", {})
        if not isinstance(windows, dict) or any(type(v) is not int or v <= 0 for v in windows.values()):
            raise ValueError(f"The assistant registry gives {provider} invalid windows.")


def known(spec, model):
    """The registry's entry for one model, matched by its exact id or a documented alias.

    Args:
        spec (dict): One provider entry from the profile.
        model (str): Model id or alias as the provider names it.

    Returns:
        dict | None: The ``known`` entry, or ``None`` when the registry does not describe the model.
    """
    return next((entry for entry in spec.get("known", []) if model == entry["id"] or model in entry.get("aliases", [])),
                None)


def options(spec, model, details=None):
    """The official options of one model: the live list's values where it reports them, else the registry's.

    Args:
        spec (dict): The provider's profile entry.
        model (str): Model id.
        details (dict | None): What the provider's own list reported for this model: any of ``name``, ``window``,
            ``efforts``, ``effort_default`` and ``status``. A key that is present wins, even when it is empty.

    Returns:
        dict: ``{"name": str, "window": int | None, "input_max": int | None, "efforts": list[str],
        "effort_default": str | None, "status": str | None, "note": str | None}``. ``efforts`` is empty and
        ``window`` is ``None`` where nobody documents them. ``effort_default`` is always one of ``efforts`` or None.

    Example:
        ``options(anthropic, "claude-opus-5-5")["efforts"]`` is ``["low", "medium", "high", "xhigh", "max"]``.
    """
    entry = known(spec, model) or {}
    details = details or {}
    efforts = levels(details["efforts"]) if "efforts" in details else list(entry.get("efforts", []))
    default = details["effort_default"] if "effort_default" in details else entry.get("effort_default")
    window = details.get("window") or entry.get("window") or spec.get("codex_windows", {}).get(model)
    input_max = entry.get("input_max")
    return {
        "name": details.get("name") or entry.get("name") or model,
        "window": window,
        "input_max": input_max if input_max is not None and (window is None or input_max < window) else None,
        "efforts": efforts,
        "effort_default": default if default in efforts else None,
        "status": details.get("status") or entry.get("status"),
        "note": entry.get("note"),
    }


def resolved_effort(effort, opts):
    """The effort a turn sends: the saved level if the model lists it, else its documented default, else None.

    Args:
        effort (str | None): The saved level, or None when the member never chose one.
        opts (dict): Return value of :func:`options`.

    Returns:
        str | None: A level from ``opts["efforts"]``, or None, so that the provider's (or the plan tool's) own
        default applies. A saved level the model does not list is never turned into a different level.
    """
    if effort in opts["efforts"]:
        return effort
    return opts["effort_default"]


def key_headers(spec, key):
    """The header that carries a provider key.

    Args:
        spec (dict): The provider's profile entry. ``key_header`` defaults to ``authorization``.
        key (str): The secret.

    Returns:
        dict[str, str]: ``{"Authorization": "Bearer <key>"}`` or ``{<header>: <key>}``.
    """
    header = spec.get("key_header", "authorization")
    return {"Authorization": "Bearer " + key} if header == "authorization" else {header: key}


def public(profile):
    """The registry facts the settings screen shows: labels, kinds, known models and effort labels.

    Args:
        profile (dict): The parsed assistant profile.

    Returns:
        dict: ``{"efforts": [{"id", "label"}], "providers": {id: {"kind", "known": [options + id]}}}``.
    """
    providers = {}
    for provider, spec in profile["providers"].items():
        providers[provider] = {"kind": spec["kind"],
                               "known": [{"id": m["id"], **({"aliases": m["aliases"]} if m.get("aliases") else {}),
                                          **options(spec, m["id"])} for m in spec.get("known", [])]}
    return {"efforts": [{"id": level, "label": LABELS[level]} for level in EFFORTS], "providers": providers}
