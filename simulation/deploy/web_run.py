"""Run the selected experiment on the configured research host and record its outcome."""
import argparse
import json
import os
import subprocess
import time
from pathlib import Path
from workbench_project import load_project

load_project()
from dozo.core.records import write_json as save
from dozo.simulation.protocols import digest
from dozo.simulation.recording import outcome, seal

ROOT = Path(__file__).resolve().parents[1]


def execute(preset, run_id):
    logs = ROOT / "logs"
    state = logs / "web-simulation.json"
    run = ROOT / "var/runs" / run_id
    report = dict(preset=preset, id=run_id, state="running", started_at=time.time(), log=str(logs / (run_id + ".log")))
    locks = tuple(int(fd) for fd in os.environ["DOZO_SIM_LOCK_FDS"].split(","))
    try:
        env = os.environ.copy()
        # Each method, including D455's two separate localizations, reads the
        # same immutable protocol snapshot. Never rewrite the site's defaults.
        pinned_digest = env.get("DOZO_LAUNCH_DIGEST")
        if pinned_digest:
            report["launch_digest"] = pinned_digest
            plan = json.loads((logs / (run_id + ".launch.json")).read_text())
            if digest(plan) != pinned_digest or plan["preset"] != preset:
                raise ValueError("Launch snapshot failed its integrity check")
        else:
            # Direct launcher calls take their own snapshot of the active configuration.
            from simulation_catalog import launch_plan, resolve_task
            task = resolve_task(preset, env.get("DOZO_SIM_TASK"))
            plan = launch_plan(preset, task, env.get("DOZO_SIM_METHOD"), env.get("DOZO_SIM_MODEL") or None)
        pin = logs / (run_id + ".launch.json")
        if not pinned_digest:
            save(pin, plan)
        if "grasp" in plan:
            env["DOZO_GRASP_CONFIG"] = str(pin)
        env["DOZO_GPU_INDEX"] = str(plan["execution"]["gpu_index"])
        task, method, settings = plan["task"], plan["method"], plan["execution"]
        report.update(task=task, method=method["label"], method_id=method["id"],
                      requested_model=plan["requested_model"], catalog_revision=plan["catalog_revision"],
                      launch_digest=digest(plan))
        if "template_revision" in plan:
            report["template_revision"] = plan["template_revision"]
        env["DOZO_ROOT"] = str(ROOT)
        config = logs / (run_id + ".config.json")
        save(config, plan["protocol"])
        env["DOZO_SIM_CONFIG"] = str(config)
        if method["models"]:
            report["model"] = plan["protocol"]["model"]
        save(state, report)
        run.parent.mkdir(parents=True, exist_ok=True)
        if preset == "isaac-grasp":
            control = ["--open-jaw", "--publish"] if method["id"] == "open-jaw" else []
            if method["id"] == "agentic_policy_base":
                control = ["--agentic-policy-base"]
            subprocess.run([ROOT / "bin/dozo-container", ROOT / "deploy/isaac/live_grasp.py", run, *control],
                           check=True, pass_fds=locks, timeout=settings["isaac_timeout_s"], env=env)
        elif preset == "workcell":
            subprocess.run([ROOT / "runtime/.venv/bin/python", ROOT / "deploy/workcell_run.py", run],
                           check=True, pass_fds=locks, env={**env, "PYTHONPATH": str(ROOT / "deploy/workcell")})
        elif preset == "mujoco":
            control = ["--open-jaw"] if method["id"] == "open-jaw" else []
            subprocess.run([ROOT / ".mujoco-venv/bin/python", ROOT / "mujoco/grasp.py", run, *control, "--seed", str(settings["seed"]),
                            "--realtime", "--public", ROOT / "var/visualization/live"], check=True, pass_fds=locks, env=env)
        else:
            raise ValueError("Unsupported simulation preset.")
        result = json.loads((run / "result.json").read_text())
        report.update(state="finished", outcome=outcome(result), result=str(run / "result.json"))
        if result.get("error"):
            raise RuntimeError(str(result["error"])[:240])
    except subprocess.CalledProcessError as exc:
        report.update(state="failed", error=f"Simulation exited with code {exc.returncode}. See run log.")
    except Exception as exc:
        report.update(state="failed", error=str(exc))
    finally:
        report["finished_at"] = time.time()
        try:
            seal(report, run)
        except (OSError, RuntimeError, ValueError) as exc:
            report["state"] = "failed"
            report["recording_error"] = str(exc)
            report.setdefault("error", str(exc))
        # Commit the per-run record before updating the replaceable live status views.
        save(logs / (run_id + ".json"), report)
        save(state, report)
    return report["state"] == "finished"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("preset")
    parser.add_argument("id")
    args = parser.parse_args()
    raise SystemExit(0 if execute(args.preset, args.id) else 1)
