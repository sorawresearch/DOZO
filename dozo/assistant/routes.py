"""Resolve what one assistant turn may reach: the upstream, its credential, the model's options and the effort.

``turn`` is the admission step for a new turn. It reads the member's choice for the place, checks that the workspace
allows it, and returns a ``ModelRoute``: everything the gateway's relay needs to forward the worker's requests, and
the model facts the worker needs to shape them. The worker itself receives no key and no provider address.
"""
from dataclasses import dataclass
import os
from pathlib import Path

from . import local_servers, registry, relay, store
from .config import home


@dataclass
class ModelRoute:
    """One turn's model, as admitted.

    Attributes:
        provider (str): Profile provider id.
        label (str): Provider label, e.g. ``"Codex"``.
        kind (str): ``"hosted"``, ``"local"`` or ``"plan"``.
        api (str): The request shape the worker speaks, one of ``registry.APIS``.
        model (str): Model id.
        effort (str | None): The level the turn sends: the saved level when the model lists it, else its documented
            default, else None (the provider's own default). For a plan, the saved level; the plan bridge keeps it only
            when the plan tool lists it for the model.
        efforts (list[str]): The levels the model lists; empty when nobody documents any.
        window (int | None): Context window in tokens, or None when unknown.
        input_max (int | None): A separate input-only ceiling when documented.
        upstream (str | None): Base URL the relay forwards to. None for a plan.
        key (str | None): The credential for ``upstream``, or None (keyless local server, plan, scripted turn).
        plan (str | None): ``"claude-code"`` or ``"codex"`` for a plan.
        workdir (pathlib.Path | None): The plan tool's private working directory.
    """

    provider: str
    label: str
    kind: str
    api: str
    model: str
    effort: str | None
    efforts: list
    window: int | None
    upstream: str | None = None
    key: str | None = None
    plan: str | None = None
    workdir: Path | None = None
    input_max: int | None = None

    def relay_route(self):
        """The relay's view of this route.

        Returns:
            relay.Route: Upstream, key header, model and plan settings.
        """
        spec = store.profile()["providers"][self.provider]
        return relay.Route(provider=self.provider, label=self.label, api=self.api, model=self.model,
                           upstream=self.upstream, headers=registry.key_headers(spec, self.key) if self.key else {},
                           plan=self.plan, effort=self.effort, workdir=self.workdir)

    def worker_model(self, base_url):
        """The ``init.model`` object the worker receives.

        Args:
            base_url (str): The relay base URL for this route.

        Returns:
            dict: ``{"provider", "label", "model", "kind", "api", "base_url", "effort", "efforts", "window"}``. A plan
            turn sends no effort to the worker: the plan bridge applies it.
        """
        return {"provider": self.provider, "label": self.label, "model": self.model, "kind": self.kind,
                "api": self.api, "base_url": base_url, "effort": None if self.plan else self.effort,
                "efforts": [] if self.plan else self.efforts, "window": self.window}


def plan_workdir(root, engine):
    """The private, empty working directory a plan tool runs in.

    Args:
        root: Research data root.
        engine (str): ``"claude-code"`` or ``"codex"``.

    Returns:
        pathlib.Path: ``var/dozo/ra/plans/<engine>`` under the assistant home, mode 0700.
    """
    path = home(root) / "plans" / engine
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(path, 0o700)
    return path


def turn(root, user, workspace, place, *, scripted=False):
    """Admit one new turn and resolve its model route.

    Args:
        root: Research data root.
        user (str): Account id.
        workspace (str): Workspace id.
        place (str): ``"chat"`` or ``"window"``.
        scripted (bool): The faux worker scripts the model: a missing hosted key, a model outside the catalog and an
            unreachable local server are allowed. The provider must still be enabled, a local server approved and a
            plan open to the account.

    Returns:
        tuple[dict, dict, ModelRoute]: ``(workspace_values, personal_values, route)``.

    Raises:
        ValueError: The provider is off, a hosted turn has no key or a model the workspace has not enabled, a local
        server is not approved, or the account may not use the plan.

    Example:
        A member whose chat model is ``{"provider": "anthropic", "model": "claude-opus-5-5", "effort": "max"}`` gets
        a route with ``api == "anthropic-messages"``, ``effort == "max"``, ``window == 1000000`` and the workspace key.
    """
    current = store.settings(root, user, workspace)
    team, personal = current["workspace"]["values"], current["personal"]["values"]
    choice = personal["models"][place]
    provider, model = choice["provider"], choice["model"]
    spec = store.profile()["providers"][provider]
    if not team["providers"][provider]["enabled"]:
        raise ValueError("This provider is turned off in the workspace.")
    family = spec["kind"]
    if family == "plan":
        if not store.plan_allowed(root, provider, user):
            raise ValueError(f"{spec['label']} is not available to your account. A site administrator can open it to you.")
        opts = registry.options(spec, model)
        return team, personal, ModelRoute(
            provider=provider, label=spec["label"], kind=family, api=registry.COMPLETIONS, model=model,
            effort=choice.get("effort"), efforts=opts["efforts"], window=opts["window"], plan=provider,
            workdir=plan_workdir(root, provider), input_max=opts["input_max"])
    if family == "local":
        default = team["providers"][provider]["base_url"]
        endpoint = choice.get("endpoint", default)
        store.check_endpoint(endpoint)
        key = store.local_key(root, workspace, endpoint, default)
        local_servers.require_key_transport(endpoint, key)
        details = None if scripted else local_servers.describe(endpoint, model, key)
        opts = registry.options(spec, model, details or {})
        return team, personal, ModelRoute(
            provider=provider, label=spec["label"], kind=family, api=registry.COMPLETIONS, model=model,
            effort=registry.resolved_effort(choice.get("effort"), opts), efforts=opts["efforts"],
            window=opts["window"], input_max=opts["input_max"], upstream=endpoint, key=key)
    key = store.provider_key(root, workspace, provider)
    catalogs = store.provider_catalogs(root, workspace)
    if not scripted:
        if not key:
            raise ValueError(f"No {spec['label']} key is set for this workspace. An editor adds it in Settings.")
        store.check_model(team, choice, catalogs)
    opts = registry.options(spec, model, catalogs[provider]["details"].get(model))
    return team, personal, ModelRoute(
        provider=provider, label=spec["label"], kind=family, api=spec["run_api"], model=model,
        effort=registry.resolved_effort(choice.get("effort"), opts), efforts=opts["efforts"], window=opts["window"],
        input_max=opts["input_max"], upstream=spec["base_url"], key=key)
