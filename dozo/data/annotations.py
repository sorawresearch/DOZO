"""Validate episode labels and augmentation recipes before they reach the dataset catalog.

Frames are indexed by measured state: state k of a source is the observation before
transition k, and the last index (sample_count) is the final next_state. Boxes and
points use coordinates normalized to the frame (0–1, origin at the top left).
"""

import math

OUTCOMES = ("success", "unsuccessful", "error")
QUALITIES = ("good", "usable", "exclude")
STATUSES = ("labeled", "review")
LIMITS = dict(instruction=500, note=2000, tag=40, tags=16, label=40, segments=64, boxes=1000, points=1000)
# Suggestions only. Any printable label within the limits is accepted.
SCHEMA = dict(
    outcomes=list(OUTCOMES), qualities=list(QUALITIES), statuses=list(STATUSES), limits=LIMITS,
    tags=["regrasp", "occlusion", "table contact", "slow approach"],
    segment_labels=["reach", "close gripper", "lift and hold", "release"],
    object_labels=["yellow cube", "gripper"],
)


def annotation_schema(labels):
    """Extend the defaults with labels seen in this dataset. Preserve default menu order."""
    observed = {field: set() for field in ("tags", "segment_labels", "object_labels")}
    for label in labels:
        observed["tags"].update(label["tags"])
        # The on-disk tuples end with a label: [start, end, label], [frame, x, y, w, h, label],
        # and [frame, x, y, label]. Keep old annotation exports readable without rewriting them.
        observed["segment_labels"].update(segment[2] for segment in label["segments"])
        observed["object_labels"].update(box[5] for box in label["boxes"])
        observed["object_labels"].update(point[3] for point in label["points"])
    return {
        **SCHEMA,
        **{field: SCHEMA[field] + sorted(values.difference(SCHEMA[field])) for field, values in observed.items()},
    }


def _text(value, limit, what, *, multiline=False, required=False):
    if value is None and not required:
        return None
    if not isinstance(value, str):
        raise ValueError(f"{what} must be text")
    value = value.strip()
    allowed = value.replace("\n", "").replace("\t", "") if multiline else value
    if len(value) > limit or not allowed.isprintable() or (required and not value):
        raise ValueError(f"{what} must be {'1' if required else '0'}–{limit} printable characters")
    return value or None


def _index(value, frames, what):
    if type(value) is not int or not 0 <= value < frames:
        raise ValueError(f"{what} must be a frame index from 0 to {frames - 1}")
    return value


def _unit(value, what):
    if type(value) not in (int, float) or not math.isfinite(value) or not 0 <= value <= 1:
        raise ValueError(f"{what} must be a normalized coordinate from 0 to 1")
    return round(float(value), 5)


def validate_label(label, frames):
    """Return the canonical label for one episode with `frames` measured states."""
    if not isinstance(label, dict) or set(label) - {"instruction", "outcome", "quality", "tags", "note",
                                                    "segments", "boxes", "points"}:
        raise ValueError("Unknown annotation field")
    outcome, quality = label.get("outcome"), label.get("quality")
    if outcome not in (None, *OUTCOMES) or quality not in (None, *QUALITIES):
        raise ValueError("Choose a listed outcome and quality")
    tags = label.get("tags", [])
    if not isinstance(tags, list) or len(tags) > LIMITS["tags"]:
        raise ValueError(f"Use at most {LIMITS['tags']} tags")
    tags = [_text(t, LIMITS["tag"], "A tag", required=True) for t in tags]
    if len(set(tags)) != len(tags):
        raise ValueError("Tags must be distinct")
    segments = label.get("segments", [])
    if not isinstance(segments, list) or len(segments) > LIMITS["segments"]:
        raise ValueError(f"Use at most {LIMITS['segments']} segments")
    clean = []
    for row in segments:
        if not isinstance(row, list) or len(row) != 3:
            raise ValueError("A segment is [start, end, label]")
        start, end = _index(row[0], frames, "Segment start"), _index(row[1], frames, "Segment end")
        if start >= end:
            raise ValueError("A segment must end after it starts")
        clean.append([start, end, _text(row[2], LIMITS["label"], "A segment label", required=True)])
    clean.sort()
    if any(a[1] > b[0] for a, b in zip(clean, clean[1:])):
        raise ValueError("Subtask segments must not overlap")
    boxes = label.get("boxes", [])
    if not isinstance(boxes, list) or len(boxes) > LIMITS["boxes"]:
        raise ValueError(f"Use at most {LIMITS['boxes']} boxes")
    clean_boxes = []
    for row in boxes:
        if not isinstance(row, list) or len(row) != 6:
            raise ValueError("A box is [frame, x, y, width, height, label]")
        frame = _index(row[0], frames, "Box frame")
        x, y, w, h = (_unit(v, "A box coordinate") for v in row[1:5])
        if w <= 0 or h <= 0 or x + w > 1.00001 or y + h > 1.00001:
            raise ValueError("A box must have a positive size inside the frame")
        clean_boxes.append([frame, x, y, w, h, _text(row[5], LIMITS["label"], "An object label", required=True)])
    if len({(b[0], b[5]) for b in clean_boxes}) != len(clean_boxes):
        raise ValueError("Each object has at most one box per keyframe")
    points = label.get("points", [])
    if not isinstance(points, list) or len(points) > LIMITS["points"]:
        raise ValueError(f"Use at most {LIMITS['points']} keypoints")
    clean_points = []
    for row in points:
        if not isinstance(row, list) or len(row) != 4:
            raise ValueError("A keypoint is [frame, x, y, label]")
        clean_points.append([_index(row[0], frames, "Keypoint frame"), _unit(row[1], "A keypoint coordinate"),
                             _unit(row[2], "A keypoint coordinate"),
                             _text(row[3], LIMITS["label"], "A keypoint label", required=True)])
    return dict(instruction=_text(label.get("instruction"), LIMITS["instruction"], "The instruction"),
                outcome=outcome, quality=quality, tags=tags,
                note=_text(label.get("note"), LIMITS["note"], "The note", multiline=True),
                segments=clean, boxes=sorted(clean_boxes), points=sorted(clean_points))


# Each transform: parameter -> (min, max, integer). The workbench sends every field.
TRANSFORMS = {
    "image": {
        "crop": {"min_scale": (0.5, 1.0, False)},
        "color_jitter": {"strength": (0.0, 0.5, False), "hue": (0.0, 0.1, False)},
        "camera_shift": {"pixels": (0, 32, True)},
        "noise": {"sigma": (0.0, 0.1, False)},
        "background": {},
    },
    "trajectory": {
        "action_noise": {"sigma": (0.0, 0.1, False)},
        "temporal_stride": {"max_stride": (1, 4, True)},
        "mirror": {},
    },
    "language": {"paraphrase": {}},
}
MAX_PARAPHRASES = 8


def unavailable(channel):
    """Transforms that cannot be enabled for a channel in this workcell, with the reason."""
    reasons = {
        "background": "These runs record RGB frames only. Background randomization needs segmentation masks.",
        "mirror": "Arm A and Arm B bases are not symmetric in this workcell, so a mirrored trajectory is not executable.",
    }
    if channel != "robodojo-joint-control-v1":
        reasons["action_noise"] = "This channel records measured states only; it has no commanded action to perturb."
    return reasons


def validate_recipe(recipe, channel):
    if not isinstance(recipe, dict) or set(recipe) != {"image", "trajectory", "language", "copies", "seed"}:
        raise ValueError("Send image, trajectory, language, copies and seed")
    blocked = unavailable(channel)
    clean = {}
    for group, transforms in TRANSFORMS.items():
        given = recipe[group]
        if not isinstance(given, dict) or set(given) != set(transforms):
            raise ValueError(f"Send every {group} transform")
        clean[group] = {}
        for name, params in transforms.items():
            value = given[name]
            extra = {"variants"} if name == "paraphrase" else set()
            if not isinstance(value, dict) or set(value) != {"enabled", *params, *extra} or type(value["enabled"]) is not bool:
                raise ValueError(f"Invalid {name.replace('_', ' ')} settings")
            if value["enabled"] and name in blocked:
                raise ValueError(blocked[name])
            out = {"enabled": value["enabled"]}
            for key, (low, high, integer) in params.items():
                n = value[key]
                if type(n) not in ((int,) if integer else (int, float)) or not math.isfinite(n) or not low <= n <= high:
                    raise ValueError(f"{name.replace('_', ' ').capitalize()} {key.replace('_', ' ')} must be from {low} to {high}")
                out[key] = n if integer else float(n)
            if extra:
                variants = value["variants"]
                if not isinstance(variants, list) or len(variants) > MAX_PARAPHRASES:
                    raise ValueError(f"Use at most {MAX_PARAPHRASES} paraphrases")
                out["variants"] = [_text(v, LIMITS["instruction"], "A paraphrase", required=True) for v in variants]
                if value["enabled"] and not out["variants"]:
                    raise ValueError("Write at least one reviewed paraphrase or turn paraphrasing off")
            clean[group][name] = out
    copies, seed = recipe["copies"], recipe["seed"]
    if type(copies) is not int or not 1 <= copies <= 8:
        raise ValueError("Copies per sample must be from 1 to 8")
    if type(seed) is not int or not 0 <= seed < 2 ** 31:
        raise ValueError("The preview seed must be an integer from 0 to 2^31 − 1")
    return dict(clean, copies=copies, seed=seed)
