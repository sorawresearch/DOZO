"""Benchmark coverage, scoring denominators, and paired sample identity."""
import base64
import hashlib
import io
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

from dozo.robot_learning.evaluation.heldout_actions import frame_metrics, paired_summary
from dozo.robot_learning.evaluation.robot_benchmark import publish_progress, read_protocol, summarize, trial

CONFIG = Path(__file__).resolve().parents[1] / "configs/evaluation"


class RobotBenchmarkTests(unittest.TestCase):
    def test_registered_protocols_and_task_identities(self):
        smoke = read_protocol(CONFIG / "libero-spatial-smoke.json")
        coverage = read_protocol(CONFIG / "libero-spatial-coverage.json")
        self.assertEqual([t["index"] for t in coverage["tasks"]], list(range(10)))
        self.assertEqual([coverage["tasks"][s["index"]]["id"] for s in smoke["tasks"]],
                         [t["id"] for t in smoke["tasks"]])
        self.assertEqual(coverage["environment"], smoke["environment"])
        with TemporaryDirectory() as folder:
            broken = Path(folder) / "invalid.json"
            broken.write_text(json.dumps({**smoke, "initial_states":[0,0]}))
            with self.assertRaises(ValueError):
                read_protocol(broken)

    def test_live_frames_match_native_policy_inputs_and_replace_previous_observations(self):
        from PIL import Image
        cfg = dict(read_protocol(CONFIG / "libero-spatial-smoke.json"), max_steps=3, progress_interval_steps=2)
        task = cfg["tasks"][0]
        packets, pngs = [], []
        for step in range(4):
            png = io.BytesIO()
            Image.new("RGB", (cfg["camera_size"],) * 2, (step, 20, 30)).save(png, format="PNG")
            raw = png.getvalue()
            pngs.append(raw)
            packet = dict(rgb_png=base64.b64encode(raw).decode("ascii"), image_sha256=hashlib.sha256(raw).hexdigest())
            if step:
                packet.update(stage="step", step=step, reward=0, success=False, terminal=step==3, termination="horizon")
            else:
                packet.update(stage="reset", instruction=task["id"].replace("_", " "), bddl_sha256="b", initial_state_sha256="i")
            packets.append(packet)
        with TemporaryDirectory() as temp:
            out = Path(temp)
            (out / "replays").mkdir()
            (out / ".recording-task-0-init-49.mp4").write_bytes(b"synthetic replay")
            proc = Mock(stdin=io.StringIO(), stdout=io.StringIO())
            proc.wait.return_value = proc.poll.return_value = 0
            policy = Mock()
            policy.predict.return_value = [0.] * 7
            rows = io.StringIO()
            observed = []
            def progress(step, latency, sha, raw):
                report = {"active_episode": {"frame_sha256": sha}}
                publish_progress(out, report, raw)
                saved, = out.glob(".live-policy-*.png")
                self.assertEqual(saved.read_bytes(), pngs[step])
                self.assertEqual(sha, packets[step]["image_sha256"])
                observed.append(step)
            with patch("dozo.robot_learning.evaluation.robot_benchmark.subprocess.Popen", return_value=proc), \
                    patch("dozo.robot_learning.evaluation.robot_benchmark.receive", side_effect=packets):
                result = trial(cfg, out / "protocol", task, 49, out, policy, rows, {}, progress)
            self.assertEqual((result["status"], result["steps"], observed), ("scored", 3, [0, 2]))
            self.assertEqual([c.args[0].getpixel((0,0))[0] for c in policy.predict.call_args_list], [0,1,2])
            actions = [json.loads(row) for row in rows.getvalue().splitlines()]
            self.assertEqual(actions[1]["next_observation_sha256"], packets[2]["image_sha256"])
            publish_progress(out, {"status": "completed"})
            self.assertEqual(list(out.glob(".live-policy*")), [])

    def test_incomplete_coverage_and_native_failures_stay_visible(self):
        cfg = read_protocol(CONFIG / "libero-spatial-smoke.json")
        task, other = [t["id"] for t in cfg["tasks"]]
        trials = [dict(task_id=task, status="scored", success=False, termination="horizon", steps=4, inference_ms=120),
                  dict(task_id=other, status="error", steps=1, inference_ms=20)]
        report = summarize(cfg, trials, {}, "failed")
        self.assertEqual((report["episodes"], report["planned_episodes"], report["errors"]), (1,2,1))
        self.assertEqual(report["metrics"]["mean_inference_ms"],28)
        self.assertEqual(report["metrics"]["success_rate"],0)
        self.assertIsNone(report["tasks"][1]["metrics"]["success_rate"])
        self.assertIsNone(summarize(cfg, [], {}, "running")["metrics"]["success_rate"])
        trials[0].update(termination="invalid_action",steps=0,inference_ms=0)
        self.assertEqual(summarize(cfg, trials, {}, "failed")["tasks"][0]["metrics"]["success_rate"],0)

    def test_offline_uses_measured_dimensions_and_rejects_different_frame_pairs(self):
        cfg = read_protocol(CONFIG / "libero-heldout-actions.json")
        rows=[]
        for t in cfg["tasks"]:
            keys = dict(task=t["id"], episode=2, frame=4, target=[0,0,0,0,0,0,1],
                        target_tokens=list(range(7)), inference_ms=40)
            rows.extend([{**keys,"stage":"base","prediction":None,"predicted_tokens":[]},
                         {**keys,"stage":"adapted","prediction":[1,1,1,0,0,0,1],"predicted_tokens":list(range(7))}])
        out=paired_summary(cfg,rows,{})
        self.assertEqual((out["samples"],out["episodes"],out["errors"]), (2,2,0))
        self.assertEqual((out["metrics"]["translation_rmse"],out["metrics"]["rotation_rmse"],
                          out["metrics"]["gripper_accuracy"],out["metrics"]["token_accuracy"]), (1,0,1,1))
        self.assertIsNone(out["base_metrics"]["gripper_accuracy"])
        self.assertEqual(out["base_metrics"]["valid_action_fraction"],0)
        self.assertNotIn("success_rate",out["metrics"])
        rows[-1]["frame"]=5
        with self.assertRaises(ValueError):
            paired_summary(cfg,rows,{})
        self.assertIsNone(frame_metrics([])["token_accuracy"])
