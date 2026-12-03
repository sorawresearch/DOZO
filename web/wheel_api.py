"""Workspace-owned wheel installations with optional atomic registration of packaged manifests."""

import re

from json_request import request_body
from dozo.data.integrity import digest_json
from dozo.integrations import adapters, catalog, wheels, wheel_worker


def upload(h, actor, authorize):
    root, workspace = h.server.launch_root, actor["workspace"]
    with authorize(h, actor, "workspace_edit"):
        pass
    cfg = wheels.settings()
    body = request_body(h, cfg["max_bundle_bytes"] * 4 // 3 + 16384)
    adapters.keys(body, ("files", "register_manifests"), "Wheel upload")
    if type(body["register_manifests"]) is not bool:
        raise ValueError("Choose whether to register the embedded manifests.")
    files = body["files"]
    pins = wheels.payload(files)
    image = wheel_worker.image_id(root)
    digest = digest_json([image, pins])
    with wheel_worker.worker(root, image, files) as (proc, metadata):
        adapters.keys(
            metadata,
            ("distribution", "version", "runtimes", "manifests"),
            "Wheel metadata",
        )
        runtimes = metadata["runtimes"]
        if (
            not adapters.text(metadata["distribution"])
            or not adapters.text(metadata["version"])
            or not isinstance(runtimes, list)
            or not 1 <= len(runtimes) <= 128
            or not all(adapters.identifier(key) for key in runtimes)
            or len(set(runtimes)) != len(runtimes)
        ):
            raise ValueError("Invalid workspace wheel entry points.")
        manifests = metadata.pop("manifests") if body["register_manifests"] else []
        if not isinstance(manifests, list) or len(manifests) > 16:
            raise ValueError("Invalid embedded adapter manifests.")
        for manifest in manifests:
            adapters.manifest_contract(manifest)
            if manifest["adapter"] not in runtimes:
                raise ValueError(
                    "An embedded manifest names an entry point outside the primary wheel."
                )
            wheel_worker.select(proc, manifest)
    info = dict(
        **{k: metadata[k] for k in ("distribution", "version", "runtimes")},
        digest=digest,
        image=image,
        files=pins,
    )
    with authorize(h, actor, "workspace_edit") as auth, catalog.store(root, True) as db:
        created = wheels.save(db, workspace, info, files)
        entries = []
        for manifest in manifests:
            entry, added = catalog.register(
                db, actor, manifest, wheels.PREFIX + digest, None
            )
            created |= added
            entries.append(entry)
        if created:
            h.server.accounts._audit(
                auth, actor["user"], "install_workspace_wheel", workspace + "/" + digest
            )
    return h.json_reply(
        201 if created else 200, {"installation": info, "entries": entries}
    )


def serve(h, actor, authorize, delete_digest=None):
    workspace = actor["workspace"]
    if h.command in ("GET", "HEAD") and delete_digest is None:
        with (
            authorize(h, actor, "workspace_view"),
            catalog.store(h.server.launch_root) as db,
        ):
            return h.json_reply(200, {"installations": wheels.inventory(db, workspace)})
    if h.command != "POST":
        return h.json_reply(405, {"error": "Unsupported wheel operation."})
    if h.headers.get("X-Workcell-Action") != "adapter":
        raise PermissionError("Choose an authenticated workspace wheel action.")
    if delete_digest is None:
        return upload(h, actor, authorize)
    with authorize(h, actor, "workspace_edit") as auth:
        if request_body(h, 256) != {"digest": delete_digest}:
            raise ValueError("Confirm the installed wheel digest.")
        with catalog.store(h.server.launch_root, True) as db:
            wheels.remove(db, workspace, delete_digest)
            h.server.accounts._audit(
                auth,
                actor["user"],
                "remove_workspace_wheel",
                workspace + "/" + delete_digest,
            )
    return h.json_reply(200, {"deleted": True})


DELETE = re.compile(r"/api/integrations/adapters/wheels/([a-f0-9]{64})/delete\Z")
