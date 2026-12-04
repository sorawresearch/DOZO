"""Append immutable group assignments under the same transaction as the dataset version."""
import json

from .integrity import digest_json


def assign(store, db, name, channel, sources, rows, fraction, parent_id, declared, seed):
    if seed is not None and (type(seed) is not int or not 0 <= seed <= 2**31 - 1 or parent_id is not None):
        raise ValueError("Use an integer split seed for a new plan, or extend an existing plan.")
    if declared is None:
        declared = {}
    if not isinstance(declared, dict) or set(declared) - set(rows) or any(
            not isinstance(value, str) or not 1 <= len(value.strip()) <= 128 or not value.isprintable()
            for value in declared.values()):
        raise ValueError("Capture group labels must identify selected runs and contain 1–128 printable characters.")
    selected = {s["channel_sha256"] for s in sources}
    parent = None
    if parent_id is not None:
        row = db.execute("SELECT * FROM versions WHERE name=? AND id=?", (name, parent_id)).fetchone()
        if not row or (parent := store._manifest(row))["channel"] != channel:
            raise ValueError("Choose a split parent from the same workspace, dataset and channel.")
    elif seed is None:
        for row in db.execute("SELECT * FROM versions WHERE name=? ORDER BY version DESC", (name,)):
            candidate = json.loads(row[5])
            if candidate["channel"] == channel and all(s["channel_sha256"] in selected for s in candidate["sources"]):
                parent = store._manifest(row)
                break
    old = parent["sources"] if parent else []
    prior = parent["split_policy"] if parent and "split_policy" in parent else {}
    if parent and prior.get("validation_fraction", fraction) != fraction:
        raise ValueError("The validation fraction changed. Choose a new split seed for this experiment.")
    old_groups = {s["channel_sha256"]: s for s in old}
    graph = {}
    for source in sources:
        key, sha = source["run_id"], source["channel_sha256"]
        native = rows[key].get("capture_session_id")
        previous = old_groups.get(sha, {})
        if native:
            label = str(native)
            origin, group = "recorded_session", digest_json(["recorded_session", label])
        elif key in declared:
            label = declared[key].strip()
            origin, group = "declared_session", digest_json(["declared_session", label])
        else:
            origin, group = previous.get("group_origin", "projection"), previous.get("split_group", sha)
            label = previous.get("group_label")
        source.update(split_group=group, group_origin=origin)
        if label is not None:
            source["group_label"] = label
        graph.setdefault("g:" + group, set()).add("s:" + sha)
        graph.setdefault("s:" + sha, set()).add("g:" + group)
    seed = prior.get("seed", 0) if seed is None else seed
    plan_id = prior.get("plan_id") or digest_json(["frozen-groups-v1", channel, fraction, seed,
                   sorted(s["channel_sha256"] for s in old) if old else sorted(graph)])
    policy = {"mode": "frozen-groups-v1", "plan_id": plan_id, "seed": seed, "validation_fraction": fraction}
    known = dict(db.execute("SELECT member,side FROM split_members WHERE name=? AND plan=?",
                            (name, plan_id)))
    for source in old:
        sha = source["channel_sha256"]
        for member in ("s:" + sha, "g:" + source.get("split_group", sha)):
            if known.setdefault(member, source["split"]) != source["split"]:
                raise ValueError("The selected parent conflicts with this frozen split plan.")
    assigned, fresh, sides = {}, [], []
    remaining = set(graph)
    while remaining:
        component, stack = set(), [remaining.pop()]
        while stack:
            member = stack.pop()
            component.add(member)
            adjacent = graph[member] & remaining
            remaining.difference_update(adjacent)
            stack.extend(adjacent)
        previous = {known[m] for m in component if m in known}
        if len(previous) > 1:
            raise ValueError("This capture group joins frozen train and validation examples.")
        if previous:
            side = previous.pop()
            sides.append(side)
            assigned.update(dict.fromkeys(component, side))
        else:
            fresh.append(sorted(component))
    fresh.sort(key=lambda group: digest_json([seed, group]))
    total = len(fresh) + len(sides)
    target = max(1, int(fraction * total)) if total > 1 else 0
    validation = min(max(0, target - sides.count("validation")),
                     max(0, len(fresh) - int("train" not in sides)))
    for index, component in enumerate(fresh):
        assigned.update(dict.fromkeys(component, "validation" if index < validation else "train"))
    sizes = {"train": 0, "validation": 0}
    for source in sources:
        source["split"] = assigned["g:" + source["split_group"]]
        sizes[source["split"]] += source["sample_count"]
    if not sizes["train"]:
        raise ValueError("The entire selection belongs to frozen validation groups. Include a training group.")
    db.executemany("INSERT OR IGNORE INTO split_members VALUES(?,?,?,?)",
                   ((name, plan_id, key, side) for key, side in {**known, **assigned}.items()))
    return sizes, policy
