"""Execute a precommitted paired native study with one frozen visual checkpoint per treatment.

Development, sealed native evaluation, and reconstructed-family transfer are separate
commands. No physical driver is imported. The policy sees one pre-grasp RGB image
and the initial base angle, while the scorekeeper alone observes per-step contacts.
"""
import argparse
from contextlib import contextmanager, nullcontext
import copy
import fcntl
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

import numpy as np
from PIL import Image

from .world_learning_agent import review
from .world_learning_policy import world_learning_observation, predict_world_learning_trajectory
from .world_learning_protocol import commit, digest, prior_procedure, write_once
from dozo.scenes.capture import camera_recording
from dozo.scenes.grasp_evidence import HoldWindow
from dozo.scenes.grasp_expert import commands


def read(path):
    return json.loads(path.read_text())


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def position(layout, radius):
    return np.random.default_rng(layout["seed"]).uniform(-np.array(radius), radius, size=2)


class Campaign:
    def __init__(self, root, folder):
        self.root, self.folder = root, folder
        self.commit = read(folder / "commitment.json")
        self.profile = self.commit["profile"]
        self.plan = read(folder / "reference-plan.json")
        if self.plan.get("engine") != "mujoco" or self.plan.get("settings", {}).get("task_id") != self.profile["task"]:
            raise ValueError("Select a native MuJoCo yellow-cube grasp plan.")
        if digest(self.plan) != self.commit["reference_plan_sha256"]:
            raise ValueError("The immutable reference plan changed.")
        if digest({k: v for k,v in self.commit.items() if k != "sha256"}) != self.commit["sha256"]:
            raise ValueError("Split commitment digest differs.")
        self.prior = prior_procedure(folder)
        if (self.prior or {}).get("source_sha256") != self.commit.get("prior_skill", {}).get("source_sha256"):
            raise ValueError("Prior skill card differs from the precommitted development protocol.")
        self.splits = self.commit["splits"]
        sys.path.insert(0, str(root / "mujoco"))
        from authored_scene import Backend
        self.backend = Backend

    def plan_for(self, layout, partition, external=None):
        plan = copy.deepcopy(self.plan)
        cfg = self.profile
        if external is None:
            delta = layout.get("offset")
            if delta is None:
                delta = position(layout, cfg["base_radius_m"] if partition == "base" else cfg["radius_m"])
            obj = next(o for o in plan["scene"]["objects"] if o["id"] == plan["target_id"])
            obj["position_m"][:2] = (np.array(obj["position_m"][:2]) + delta).tolist()
        else:
            # Each editor-provided plan is already fully materialized from a sealed cousin seed.
            plan = copy.deepcopy(external)
        plan["settings"]["image_size_px"] = cfg["image_size_px"]
        return plan

    @contextmanager
    def _active_backend(self, folder, plan):
        backend = self.backend(folder, plan)
        try:
            yield backend
        finally:
            backend.renderer.close()

    def rollout(self, partition, label, layout, repetition=0, checkpoint=None, external=None, transfer_hold=False,
                *, prepared=None):
        sub = Path("trials") / partition / label / (layout["id"] + f"-{repetition}")
        folder = self.folder / sub
        folder.mkdir(parents=True, exist_ok=False)
        if prepared is None:
            plan = self.plan_for(layout, partition, external)
            active = self._active_backend(folder, plan)
        else:
            plan, backend, xml = prepared
            (folder / "scene.xml").write_bytes(xml)
            active = nullcontext(backend)
        with active as backend:
            # Reset perturbations are deterministic and shared by all treatments for a layout.
            initial = np.r_[plan["grasp"]["scene"]["home_arm_rad"], plan["grasp"]["motion"]["open_jaw_rad"]]
            initial[0] += np.random.default_rng(layout["seed"] + repetition).uniform(*plan["settings"]["base_start_offset_rad"])
            backend.reset(initial)
            window = HoldWindow(plan, backend.grasp_sample())
            rgb = backend.frame()
            Image.fromarray(rgb).save(folder / "start.jpg", quality=92)
            feature = world_learning_observation(rgb, backend.control_joints(), plan["grasp"]["mujoco"]["yellow_mask"])
            if checkpoint:
                with np.load(checkpoint, allow_pickle=False) as weights:
                    actions = predict_world_learning_trajectory(weights, feature)
                actions = np.clip(actions, *backend.control_bounds().T)
            else:
                actions = np.array(list(commands(plan, backend)))
            if transfer_hold:
                extra = round(self.profile["extended_hold_s"] * plan["settings"]["fps"])
                actions = np.concatenate([actions, np.repeat(actions[-1:], extra, axis=0)])
            stride = self.profile["replay_stride"]
            video_cfg = dict(plan["settings"], fps=plan["settings"]["fps"] / stride)
            trace = []
            with camera_recording(folder, video_cfg) as record:
                for step, action in enumerate(actions):
                    if step % stride == 0:
                        record(backend.frame())
                    measurements = backend.advance_grasp(action)
                    window.extend(measurements)
                    trace.append(measurements)
                last_rgb = backend.frame()
                record(last_rgb)
            Image.fromarray(last_rgb).save(folder / "end.jpg", quality=92)
            np.savez_compressed(folder / "trace.npz", joint_setpoints=actions, camera_feature=feature,
                                native_hold_samples=np.asarray(trace), initial_joints_rad=initial,
                                initial_grasp_sample=window.initial)
            metrics = window.metrics()
            # A transferred longer-hold task requires the entire extended window to pass, not only its last second.
            if transfer_hold:
                from dozo.simulation.grasp_settings import passed_grasp
                n = round((plan["grasp"]["motion"]["hold_seconds"] + self.profile["extended_hold_s"]) * window.hz)
                rows = np.asarray(trace).reshape(-1, 3)[-n:]
                lift = 1000 * (rows[:, 0].min() - window.initial[0])
                bilateral = np.mean(rows[:, 1] == 2)
                supports = int(rows[:, 2].sum())
                metrics.update(minimum_hold_lift_mm=float(lift),bilateral_hold_fraction=float(bilateral),
                               table_contact_steps=supports,hold_steps=n,hold_seconds=n/window.hz,
                               task_success=bool(passed_grasp(window.evaluation,lift,bilateral,supports)))
            row = {"partition":partition, "model":label, "world":layout["id"], "repetition":repetition,
                   "metrics":metrics,"folder":sub.as_posix(),"replay":(sub/"replay.mp4").as_posix(),
                   "replay_sha256":sha(folder/"replay.mp4"),"trace_sha256":sha(folder/"trace.npz"),
                   "native_scene_sha256":sha(folder/"scene.xml"),"engine_version":str(backend.version),
                   "checkpoint_sha256":sha(checkpoint) if checkpoint else None}
            write_once(folder/"result.json",row)
            print(partition,label,layout["id"],repetition,metrics["task_success"],round(metrics["minimum_hold_lift_mm"],2),flush=True)
            return row

    def expert_rows(self, partition, layouts):
        rows = [self.rollout(partition, "expert", layout) for layout in layouts]
        if not all(row["metrics"]["task_success"] for row in rows):
            raise RuntimeError("Some requested expert labels failed native grasp verification. See individual trials.")
        return rows

    def fit(self, name, rows):
        features, actions = [], []
        for row in rows:
            if row["partition"] not in ("base", "corrections", "control") or not row["metrics"]["task_success"]:
                raise ValueError("Only successful development-side expert demonstrations can train this model.")
            with np.load(self.folder / row["folder"] / "trace.npz", allow_pickle=False) as sample:
                features.append(sample["camera_feature"])
                actions.append(sample["joint_setpoints"])
        dataset = self.folder / (name + "-demonstrations.npz")
        with dataset.open("xb") as stream:
            np.savez_compressed(stream, features=np.stack(features), actions=np.stack(actions))
        checkpoint = self.folder / (name + ".npz")
        # The native simulator and CUDA learner have independently locked Python environments.
        subprocess.run([str(self.root / ".openvla-venv/bin/python"), "-m", "dozo.robot_learning.policies.agentic_robotics.world_learning.world_learning_policy",
                        str(dataset), str(checkpoint), str(self.profile["feature_ridge"])], check=True, timeout=180)
        result = {"file":checkpoint.name, "sha256":sha(checkpoint), "dataset_sha256":sha(dataset),
                  "expert_trials":[row["folder"] for row in rows], "policy_type":"camera_joint_trajectory_ridge"}
        with np.load(checkpoint, allow_pickle=False) as fitted:
            result["training_device"] = str(fitted["device"])
        return result

    def develop(self):
        base = self.expert_rows("base", self.splits["base"])
        baseline = self.fit("baseline",base)
        dev = [self.rollout("development","baseline",layout,checkpoint=self.folder/baseline["file"]) for layout in self.splits["development"]]
        self.folder.joinpath("development-results.json").write_text(json.dumps(dev,indent=2))
        decision = review(self.folder,dev,self.profile["corrective_examples"],self.root / "bin/codex",self.prior)
        corrections = []
        for i in range(self.profile["corrective_examples"] if decision["targets"] else 0):
            source_id = decision["targets"][i % len(decision["targets"])]
            source = next(layout for layout in self.splits["development"] if layout["id"] == source_id)
            seed = int(digest(["correction",source["seed"],i])[:8],16)
            delta = position(source,self.profile["radius_m"]) + position({"seed":seed},[self.profile["corrective_jitter_m"]]*2)
            corrections.append({"id":f"correction-{i:03}","source":source_id,"offset":delta.tolist(),"seed":seed})
        write_once(self.folder / "corrections.json",corrections)
        improved = self.fit("improved",base+self.expert_rows("corrections",corrections))
        control = self.fit("random_control",base+self.expert_rows("control",self.splits["control"][:len(corrections)]))
        models = {"baseline":baseline,"improved":improved,"random_control":control}
        improved_dev = [self.rollout("development","improved",layout,checkpoint=self.folder/improved["file"]) for layout in self.splits["development"]]
        passed = sum(int(r["metrics"]["task_success"]) for r in improved_dev)
        accepted = passed / len(improved_dev) >= self.profile["skill_minimum_dev_success_fraction"]
        freeze = {"schema":"dozo.world-learning.freeze.v1","models":models,"commitment_sha256":self.commit["sha256"],
                  "agent":decision,"skill":{"description":decision["skill"],"applicability":"Stationary single yellow cuboid, calibrated fixed RGB framing, RoArm-M3 and a supported native scene.",
                  "checkpoint_sha256":improved["sha256"],"development_passed":passed,"development_total":len(improved_dev),
                  "qualified":accepted,"evidence":[r["folder"] for r in improved_dev]}}
        write_once(self.folder / "freeze.json",freeze)

    def reuse(self, plan, output, seed):
        """Apply a previously qualified frozen skill to a separate user-supplied simulated scene."""
        if plan.get("engine") != "mujoco" or not plan.get("target_id") or not plan.get("robot_id"):
            raise ValueError("Skill reuse requires an authored native MuJoCo manipulation plan.")
        freeze = read(self.folder / "freeze.json")
        skill = freeze["skill"]
        record = freeze["models"]["improved"]
        checkpoint = self.folder / record["file"]
        if not skill["qualified"] or sha(checkpoint) != skill["checkpoint_sha256"]:
            raise ValueError("The nominated skill has no qualified, matching frozen checkpoint.")
        source = self.folder
        output.mkdir(parents=True, exist_ok=False)
        write_once(output / "reuse-request.json", {"schema":"dozo.world-learning.reuse.v1",
                   "source_freeze_sha256":sha(source/"freeze.json"),"plan_digest":digest(plan),"seed":seed})
        self.folder = output
        try:
            trial = self.rollout("reuse","improved",{"id":"new-scene","seed":seed},0,checkpoint,plan,True)
            write_once(output / "results.json", {"schema":"dozo.world-learning.skill-reuse.v1",
                       "source_freeze_sha256":sha(source/"freeze.json"),"skill":skill,"trials":[trial]})
        finally:
            self.folder = source

    def evaluate(self, partition, external=None):
        freeze = read(self.folder / "freeze.json")
        if freeze["commitment_sha256"] != self.commit["sha256"]:
            raise ValueError("Frozen record does not match registered splits.")
        sealed = self.folder / (partition+"-reserved.json")
        write_once(sealed,{"freeze_sha256":sha(self.folder / "freeze.json"),"layouts":self.splits[partition],
                           "external_digest":digest(external) if external else None})
        trials = []
        if external and set(external["plans"]) != {layout["id"] for layout in self.splits[partition]}:
            raise ValueError("Integrated scene set must exactly match the precommitted layout IDs.")
        for layout in self.splits[partition]:
            external_plan = external["plans"][layout["id"]] if external else None
            plan = self.plan_for(layout, partition, external_plan)
            with TemporaryDirectory(prefix=".native-layout-", dir=self.folder) as temporary:
                staging = Path(temporary)
                with self._active_backend(staging, plan) as backend:
                    prepared = plan, backend, (staging / "scene.xml").read_bytes()
                    for repeat in range(self.profile["repetitions"]):
                        for name, model in freeze["models"].items():
                            path = self.folder / model["file"]
                            if sha(path) != model["sha256"]:
                                raise ValueError("Frozen model checksum differs.")
                            trials.append(self.rollout(partition, name, layout, repeat, path,
                                                       transfer_hold=bool(external), prepared=prepared))
        write_once(self.folder / (partition+"-results.json"),trials)
        all_trials = [read(p) for p in sorted((self.folder/"trials").glob("*/*/*/result.json"))]
        result = {"schema":"dozo.world-learning.study.v1","commitment_sha256":self.commit["sha256"],
                  "freeze_sha256":sha(self.folder / "freeze.json"),"models":freeze["models"],
                  "skill":freeze["skill"],"agent":freeze["agent"],
                  "trials":[t for t in all_trials if t["model"] in freeze["models"]],
                  "demonstrations":[t for t in all_trials if t["model"] == "expert"],
                  "partitions_completed":[p for p in ("heldout","integrated") if (self.folder/(p+"-results.json")).is_file()]}
        if external:
            result["integration"] = {k:v for k,v in external.items() if k != "plans"}
        tmp = self.folder/"results.tmp"
        tmp.write_text(json.dumps(result,indent=2,allow_nan=False))
        tmp.replace(self.folder/"results.json")


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("stage",choices=["commit","develop","heldout","integrated","reuse"])
    p.add_argument("folder",type=Path)
    p.add_argument("--root",type=Path,required=True,help="Installed research runtime (provides native assets and interpreters).")
    p.add_argument("--external-plans",type=Path,help="Digestable set of preselected reconstructed cousin plans.")
    p.add_argument("--reuse-plan",type=Path,help="Native scene plan to run with a qualified skill.")
    p.add_argument("--reuse-output",type=Path,help="New directory for a separate skill reuse record.")
    p.add_argument("--reuse-seed",type=int,default=0,help="Initial arm perturbation seed for independent reuse.")
    p.add_argument("--lease-fd", type=int, help=argparse.SUPPRESS)
    a = p.parse_args()
    if a.stage == "commit":
        commit(read(a.folder/"world-learning.json"),read(a.folder/"reference-plan.json"),a.folder)
        return
    path = a.root / "logs/simulation-gpu.lock"
    # The web worker transfers the already-acquired file description through every stage.
    with (path.open("a") if a.lease_fd is None else os.fdopen(a.lease_fd, "a")) as lease:
        if not os.path.samestat(os.fstat(lease.fileno()), path.stat()):
            raise ValueError("The inherited descriptor is not the research GPU lease.")
        fcntl.flock(lease,fcntl.LOCK_EX|fcntl.LOCK_NB)
        app = Campaign(a.root,a.folder)
        if a.stage == "develop":
            app.develop()
        elif a.stage == "reuse":
            if not a.reuse_plan or not a.reuse_output or a.reuse_seed < 0:
                raise ValueError("Supply a reuse plan, new output directory and nonnegative seed.")
            app.reuse(read(a.reuse_plan),a.reuse_output,a.reuse_seed)
        elif a.stage == "integrated":
            if not a.external_plans:
                raise ValueError("Integrated evaluation requires reconstructed native plans.")
            app.evaluate(a.stage,read(a.external_plans))
        else:
            app.evaluate(a.stage)


if __name__ == "__main__":
    main()
