"""Example plug-in, evaluator side: development checks judged against the hidden explanation.

Only the gate imports this module; the improver never does. It is the only module of the example, apart
from the target simulation itself, that reads a key's hidden installation (``target.hidden_device``).

``development_check(artifact, key, streams, params)`` for one artifact on one key:

1. The uncorrected robot lifts from the original side (stream ``development``, key, ``failure``). If that
   lift is level the key has no failure to assign and the result is None. Development rows come only
   from keys where the incumbent fails, and the failure is the uncorrected deployment, which
   no artifact influences. So the incumbent and the candidate checked on one key are both None or both
   rows, and a caller pairs them by key.
2. The artifact handles the failure. Lift ``i`` draws from (``development``, key, ``attempt``, ``i``), so
   two artifacts that send the same command on the same key see the same reading.
3. Healthy starts: a uniform reference box on the same robot, lifted from each side before the correction
   (command 0) and after it (the correction's reference command), both on one draw per side. Empty when
   the artifact abstained.
4. Verified: a correction was submitted, its noise-free misalignment on the hidden installation is within
   ``LEVEL_MM`` from both sides, and no healthy start went from pass to fail.

``executions`` counts the target lifts: the failure, the artifact's lifts and the reference lifts.
"""

from . import improver, target


def development_check(artifact, key, streams, params):
    failure = target.execute(params, key, streams, 1, 0.0, ("development", "failure"))
    if failure["bin"] == "level":
        return None
    run = improver.run_case(
        artifact, failure,
        lambda index, side, command_mm: target.execute(params, key, streams, side, command_mm,
                                                       ("development", "attempt", index)),
        trace=False)
    correction = run["correction"]
    before, after = [], []
    if correction is not None:
        for side in (1, -1):
            draw = ("development", "healthy", side)
            before.append(target.execute(params, key, streams, side, 0.0, draw, reference=True)["bin"] == "level")
            after.append(target.execute(params, key, streams, side, improver.reference_command(correction, side),
                                        draw, reference=True)["bin"] == "level")
    device = target.hidden_device(params, key, streams)
    verified = (correction is not None
                and all(abs(target.misalignment(device, side, improver.command(correction, side))) <= target.LEVEL_MM
                        for side in (1, -1))
                and not any(was and not now for was, now in zip(before, after)))
    return {"verified": verified, "healthy_before": before, "healthy_after": after,
            "executions": 1 + run["attempts"] + len(before) + len(after)}
