"""Exercise the browser calibration API with synthetic native-format D455 data."""

import io
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "web/tests"), str(ROOT / "tests")]
import test_workcell_entry as gateway  # noqa: E402
from test_tcp_sample import capture, cloud, replace, K  # noqa: E402
from calibration_api import BASE  # noqa: E402


class CalibrationWorkflowTest(unittest.TestCase):
    setUp = gateway.WorkcellEntryTest.setUp
    call = gateway.WorkcellEntryTest.call

    def test_downgrade_during_capture_discards_staged_frames(self):
        auth = self.research.accounts
        policy = self.root / "configs/project/resource-access.json"
        policy.parent.mkdir(parents=True)
        shutil.copyfile(ROOT / "configs/project/resource-access.json", policy)
        auth.manage("admin", {"action": "create_account", "user": "writer", "password": "fixture calibration operator"})
        auth.manage("admin", {"action": "create_workspace", "id": "workcell", "name": "Workcell"})
        grant = {"action": "grant_workspace", "id": "workcell", "subject_type": "user", "subject": "writer"}
        auth.manage("admin", dict(grant, role="editor"))
        token = auth.sign_in("writer", "fixture calibration operator")["token"]
        auth.select_workspace(token, "workcell")
        headers = {"X-Workcell-Action": "calibrate"}
        status, _, payload = self.call(self.research, BASE, "POST", token=token, headers=headers,
                                       data={"title": "Transient capture", "mode": "reported_tcp"})
        self.assertEqual(status, 201)
        record = json.loads(payload)
        path = BASE + "/" + record["id"]
        folder = self.root / "var/dozo/calibrations" / record["id"]
        original = (folder / "record.json").read_bytes()

        def acquire(collection, slot, *, snapshot):
            name = "pose-" + "1" * 16
            (collection.folder / name).mkdir()
            (collection.folder / name / "raw").write_bytes(b"synthetic frame")
            collection.pending = {"slot": slot, "id": name}
            auth.manage("admin", dict(grant, role="viewer"))

        with patch("calibration_api.Collection.capture", acquire):
            status, _, _ = self.call(self.research, path + "/capture", "POST", token=token, headers=headers,
                                     data={"slot": 0, "revision": record["revision"]})
        self.assertEqual(status, 403)
        self.assertEqual((folder / "record.json").read_bytes(), original)
        self.assertFalse(list(folder.glob("pose-*")))
        self.assertFalse(list(folder.glob(".capture-*")))
        self.assertEqual(self.call(self.research, path, token=token)[0], 200)
        for action in ("capture", "mark", "accept"):
            self.assertEqual(self.call(self.research, path + "/" + action, "POST", token=token,
                                       headers=headers, data={"revision": record["revision"]})[0], 403)

        # Even a global administrator may change workspace in another tab during collection.
        def switch_workspace(collection, slot, *, snapshot):
            (collection.folder / "pose-staged").mkdir()
            auth.select_workspace(self.admin, "workcell")
        with patch("calibration_api.Collection.capture", switch_workspace):
            status, _, _ = self.call(self.research, path + "/capture", "POST", token=self.admin, headers=headers,
                                     data={"slot": 0, "revision": record["revision"]})
        self.assertEqual(status, 409)
        self.assertEqual((folder / "record.json").read_bytes(), original)
        self.assertFalse(list(folder.glob("pose-*")))

    def test_record_verify_resume_accept_and_export(self):
        self.enterContext(patch.dict("calibration_api.SITE", {"camera": {"serial": "100000000001"}}))
        policy = self.root / "configs/project/resource-access.json"
        policy.parent.mkdir(parents=True)
        shutil.copyfile(ROOT / "configs/project/resource-access.json", policy)
        headers = {"X-Workcell-Action": "calibrate"}

        def post(path, payload, status=200, token=None):
            actual, _, data = self.call(
                self.research,
                path,
                "POST",
                token=token or self.admin,
                headers=headers,
                data=payload,
            )
            self.assertEqual(actual, status, data)
            return json.loads(data)

        self.assertEqual(self.call(self.research, BASE)[0], 401)
        auth = self.research.accounts
        auth.manage(
            "admin",
            {
                "action": "create_account",
                "user": "operator",
                "password": "temporary operator password",
            },
        )
        auth.manage(
            "admin",
            {"action": "create_workspace", "id": "workcell", "name": "Workcell"},
        )

        def grant(role):
            auth.manage(
                "admin",
                {
                    "action": "grant_workspace",
                    "id": "workcell",
                    "subject_type": "user",
                    "subject": "operator",
                    "role": role,
                },
            )
            token = auth.sign_in("operator", "temporary operator password")["token"]
            auth.select_workspace(token, "workcell")
            return token

        editor = grant("viewer")
        create = {"title": "Camera mount survey", "mode": "reported_tcp"}
        post(BASE, create, 403, token=editor)
        editor = grant("editor")
        item = post(BASE, create, 201, token=editor)
        path = BASE + "/" + item["id"]
        self.assertEqual(item["status"], "draft")
        post(path + "/capture", {"revision": 0, "slot": 0}, 409)
        post(path + "/accept", {"revision": item["revision"]}, 400)
        points = [
            (14, 12, 0.01),
            (48, 12, 0.02),
            (14, 36, 0.03),
            (48, 36, 0.04),
            (32, 24, 0.11),
            (28, 14, -0.04),
            (34, 30, 0.07),
            (40, 21, -0.02),
        ]
        counter = 0
        for slot, (u, v, delta) in enumerate(points):

            def frozen(command, **kwargs):
                nonlocal counter
                self.assertEqual(Path(command[-1]).name, "snapshot.py")
                counter += 1
                folder = self.root / f"source-{counter}"
                capture(folder, 1000 + counter, counter)
                cloud(folder, z_delta=delta)
                nx, ny = (u - K["ppx"]) / K["fx"], (v - K["ppy"]) / K["fy"]
                z = (0.5 + delta) / (1 - 0.03 * nx)
                replace(
                    folder,
                    "monitor-status.json",
                    lambda m: m["arms"]["arm_A"]["sample"].update(
                        x=1000 * (nx * z + 0.12),
                        y=1000 * (ny * z + 0.06),
                        z=1000 * (z - 0.1),
                    ),
                )
                data = io.BytesIO()
                with tarfile.open(fileobj=data, mode="w") as archive:
                    for member in folder.iterdir():
                        archive.add(member, arcname=member.name)
                return subprocess.CompletedProcess(command, 0, stdout=data.getvalue())

            with (
                patch("task_feed.subprocess.run", frozen),
                patch("collect_tcp.time.sleep"),
            ):
                item = post(
                    path + "/capture",
                    {"slot": slot, "revision": item["revision"]},
                    token=editor,
                )
            restored = json.loads(self.call(self.research, path, token=editor)[2])
            self.assertEqual(restored["pending"], item["pending"])
            img = self.call(
                self.research, path + "/image/" + item["pending"]["id"], token=editor
            )
            self.assertEqual(
                (img[0], img[1]["Content-Type"], img[2][:2]),
                (200, "image/jpeg", b"\xff\xd8"),
            )
            item = post(
                path + "/mark",
                {
                    "id": item["pending"]["id"],
                    "u": u,
                    "v": v,
                    "revision": item["revision"],
                },
                token=editor,
            )
        self.assertEqual(item["status"], "validated", item["fit_error"])
        self.assertEqual(len(item["validation"]["holdout_errors_m"]), 2)
        self.assertEqual(
            self.call(self.research, path + "/export", token=editor)[0], 404
        )
        post(path + "/accept", {"revision": item["revision"]}, 403, token=editor)
        # Long-lived tabs cannot approve a measurement after their administrator session was revoked.
        from calibration_api import state
        stale_admin = auth.sign_in("admin", "temporary test password")["token"]
        def revoke_before_accept(folder):
            auth.sign_out(stale_admin)
            return state(folder)
        with patch("calibration_api.state", side_effect=revoke_before_accept):
            post(path + "/accept", {"revision": item["revision"]}, 403, token=stale_admin)
        self.assertEqual(self.call(self.research, path + "/export", token=editor)[0], 404)
        with patch.dict("calibration_api.SITE", {"camera": {"serial": "another-device"}}):
            post(path + "/accept", {"revision": item["revision"]}, 409)
        item = post(path + "/accept", {"revision": item["revision"]})
        self.assertEqual(item["status"], "accepted")
        export = json.loads(self.call(self.research, path + "/export", token=editor)[2])
        self.assertEqual(export["accepted_by"], "admin")
        self.assertAlmostEqual(
            export["T_arm_A_base_color_optical"][0][3], 0.12, places=5
        )
        post(path + "/capture", {"revision": item["revision"], "slot": 0}, 409)
        pairs = json.loads(self.call(self.research, path + "/pairs", token=editor)[2])
        self.assertEqual([len(pairs[n]) for n in ("fit", "holdout")], [6, 2])

        viewer = grant("viewer")
        for method in ("GET", "HEAD"):
            self.assertEqual(self.call(self.research, path + "/export", method, token=viewer)[0], 200)
        # A user granted two workspaces sees shared workcell exports only in the workcell.
        auth.manage("admin", {"action": "create_workspace", "id": "other", "name": "Other"})
        auth.manage("admin", {"action": "grant_workspace", "id": "other", "subject_type": "user",
                              "subject": "operator", "role": "editor"})
        auth.select_workspace(viewer, "other")
        for endpoint in (BASE, path, path + "/export", path + "/pairs"):
            for method in ("GET", "HEAD"):
                self.assertEqual(self.call(self.research, endpoint, method, token=viewer)[0], 403)
        post(path + "/accept", {"revision": item["revision"]}, 403, token=viewer)
