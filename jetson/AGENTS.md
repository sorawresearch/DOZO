# Physical workcell contributor guide

The [root guide](../AGENTS.md) applies here. The Jetson supplies D455 and RoArm measurements to the research host gateway. A browser page for the workcell belongs in the workbench. A serial recovery or camera acquisition change belongs with the process that owns the device.

## Trace a measurement

1. Find the stable serial or camera identity, frame, polling rate and age limits in the [site profile](../configs/project/site.json). Arm A is camera-right and Arm B is camera-left in this installation. Applications should use the configured identity rather than USB enumeration order.
2. Check [arm telemetry](src/arm_telemetry.py), [workcell telemetry](src/workcell_telemetry.py) and the [monitor](src/workbench_monitor.py). Preserve capture time, last accepted feedback and the reason a reading is unavailable. Report USB presence, recent valid joint feedback, verified supply and calibrated pose separately. An estimated base placement must remain identifiable in the UI.
3. Keep API and permissions changes consistent with the [gateway](../web/access_gateway.py). Several shared files in `jetson/src/` are symlinks to their authored copies in `web/`. Preserve those links and verify the role overlay when changing a shared file. [Overlay checks](../scripts/check_repo.py)

## Separate observation, calibration and motion

The [observation guide](../docs/roarm-observation.en.md) describes RGB/depth snapshots, their timestamps, coordinate frames and the measured transform needed for an arm-base target. Preserve the distinction between a camera-frame candidate and a calibrated command. A device registration establishes identity and a source binding. A new control protocol needs its own driver and commissioning evidence.

For a change to motion handling, trace the request through [workcell controls](src/workcell_controls.py), the local review workflow and the [serial owner's probe](src/arm_a_probe.py). Preserve expiry, fresh feedback, the selected arm, measured travel and return, and the terminal outcome. Use recorded packets, fake serial or a simulator for development. Only an explicitly requested physical experiment goes through the existing supervised controls.

## Verify this role

From the repository root, run `python3 -m unittest discover -s jetson/tests -v`. Include offline, stale, reconnect and partial-sample cases when changing presence or telemetry. Run `make check` for both overlay layouts and the workbench browser fixture if a visible status changes. A Linux-only transport skip on a development Mac still needs Linux evidence for a corresponding release. Follow the [deployment guide](../docs/deployment-guide.en.md) for an authorized device-service deployment. Routine workbench releases target the research host.
