"""Exercise personal matrix settings and imported evidence through the authenticated gateway."""
import hashlib
import json
import unittest

import test_workcell_entry as fixture


class ArenaWorkspaceTest(unittest.TestCase):
    setUp = fixture.WorkcellEntryTest.setUp
    call = fixture.WorkcellEntryTest.call

    def request(self, suffix, token, data=None, workspace="bench", headers=None):
        return self.call(self.research, "/api/arena" + suffix, "GET" if data is None else "POST",
                         token=token, data=data, headers={"X-Workcell-Action":"arena",
                         "X-Dozo-Workspace":workspace, **(headers or {})})

    def test_private_workspace_models_algorithms_and_score_mappings(self):
        from io import BytesIO
        from unittest.mock import patch
        from adapter_api import BASE
        from dozo.hub.imports import Imports
        from dozo.hub.worker import Worker
        from dozo.core.paths import CONFIG_DIR
        auth = self.research.accounts
        auth.manage("admin", {"action":"create_workspace","id":"bench","name":"Local models"})
        auth.select_workspace(self.admin, "bench")
        algorithm = json.loads((CONFIG_DIR / "integrations/radial-step.json").read_bytes())
        status, _, body = self.call(self.research, BASE, "POST", token=self.admin, data=algorithm,
            headers={"X-Workcell-Action":"adapter","X-Dozo-Workspace":"bench"})
        self.assertEqual(status, 201, body)
        hub = Imports(self.root)
        hub.submit("bench","admin",{"kind":"model","repository":"private/reach-policy","revision":"main","files":["weights.txt"]})
        payload = b"fixture"
        commit = "a" * 40
        metadata = {"sha":commit, "siblings":[{"rfilename":"weights.txt","size":len(payload),
                                                 "lfs":{"sha256":hashlib.sha256(payload).hexdigest()}}]}
        with patch("dozo.hub.provider.open_url", side_effect=lambda url, timeout:
                   BytesIO(json.dumps(metadata).encode() if "/api/models/" in url else payload)):
            self.assertTrue(Worker(hub, auth).run_one())
        def read(workspace="bench", focus=""):
            status, _, body = self.request(focus, self.admin, workspace=workspace)
            self.assertEqual(status, 200)
            return json.loads(body)
        scoped = read()
        native = [m for m in scoped["models"] if m.get("workspace_registration")]
        self.assertEqual({m["name"] for m in native}, {"private/reach-policy · " + commit[:10], algorithm["name"] + " · 1.0.0"})
        ids = {m["id"] for m in native}
        self.assertFalse(any(p["model"] in ids for p in scoped["published"]))
        model = native[0]["id"]
        config = {"label":"Workspace only","unit":"points","metric":"Score","higher_is_better":True,
                  "model_column":"model","score_column":"score","mapping":{"Mine":model},"protocol":"Fixture"}
        source = {"text":"model,score\nMine,52\nOther,81\n","source_url":"https://example.org/local.csv"}
        def save(workspace):
            status, _, body = self.request("/imports/preview", self.admin, source, workspace)
            self.assertEqual(status, 200)
            return self.request("/imports/save", self.admin,
                                dict(config, preview_id=json.loads(body)["preview_id"]), workspace)[0]
        self.assertEqual(save("bench"), 200)
        row = read()["imports"][0]["rows"][0]
        self.assertEqual((row["model"],row["value"],row["rank"]), (model,52,2))
        auth.select_workspace(self.admin, "legacy")
        for full in (False, True):
            self.request("/preferences", self.admin, {"full_list":full}, "legacy")
            other = read("legacy", "?models=" + model)
            self.assertFalse(any(m["id"] in ids for m in other["models"]))
            self.assertFalse(other["imports"])
        self.assertEqual(save("legacy"), 400)

    def test_personal_settings_and_workspace_board_through_http(self):
        auth = self.research.accounts
        auth.manage("admin", {"action":"create_workspace","id":"bench","name":"Benchmark lab"})
        auth.manage("admin", {"action":"create_account","user":"reader","password":"temporary test password"})
        auth.manage("admin", {"action":"grant_workspace","id":"bench","subject_type":"user",
                              "subject":"reader","role":"viewer"})
        auth.manage("admin", {"action":"create_account","user":"curator","password":"temporary test password"})
        auth.manage("admin", {"action":"grant_workspace","id":"bench","subject_type":"user",
                              "subject":"curator","role":"editor"})
        editor = auth.sign_in("curator", "temporary test password")["token"]
        auth.select_workspace(editor, "bench")
        viewer = auth.sign_in("reader", "temporary test password")["token"]
        auth.select_workspace(viewer, "bench")
        auth.select_workspace(self.admin, "bench")

        def read(token, query=""):
            status, _, body = self.request(query, token)
            self.assertEqual(status, 200)
            return json.loads(body)
        tracked = read(viewer)
        self.assertFalse(tracked["full_list"])
        self.assertEqual({m["id"] for m in tracked["models"]}, set(tracked["tracked_models"]))
        self.assertGreater(next(r["official_rank"] for r in tracked["published"] if
            r["model"] == "pi05-robodojo" and r["benchmark"] == "robodojo-sim" and r["suite"] == "average"), 5)
        self.assertEqual(self.request("/preferences", viewer, {"full_list": True})[0], 200)
        self.assertGreater(len(read(viewer)["models"]), len(tracked["models"]))
        self.assertEqual(read(viewer, "?list=tracked")["models"], tracked["models"])
        self.assertTrue(read(viewer)["full_list"])
        self.assertTrue(read(editor, "?list=full")["full_list"])
        self.assertFalse(read(editor)["full_list"])
        self.assertEqual(self.request("/preferences", viewer, {"full_list": False})[0], 200)
        defaults = read(viewer)["matrix"]
        save = {"visible_benchmarks":["libero/long"],"revision":defaults["revision"]}
        self.assertEqual(self.request("/preferences", viewer, save, headers={"X-Workcell-Action":""})[0], 403)
        self.assertEqual(self.request("/preferences", viewer, save, headers={"Origin":"https://example.org"})[0], 403)
        self.assertEqual(self.request("/preferences", viewer, save, workspace="other")[0], 409)
        self.assertEqual(self.request("/preferences", viewer, save)[0], 200)
        self.assertEqual(read(viewer)["matrix"]["visible_benchmarks"], ["libero/long"])
        self.assertEqual(read(self.admin)["matrix"], defaults)
        lab = {"scope":"workspace","visible_benchmarks":["libero"],"revision":read(viewer)["matrix"]["revision"]}
        self.assertEqual(self.request("/preferences", viewer, lab)[0], 403)
        lab["revision"] = read(editor)["matrix"]["revision"]
        self.assertEqual(self.request("/preferences", editor, lab)[0], 200)
        self.assertEqual(read(self.admin)["matrix"]["visible_benchmarks"], ["libero"])
        self.assertEqual(read(viewer)["matrix"]["visible_benchmarks"], ["libero/long"])
        raw = "policy,score\nPI test,25\nUnmapped,32\n"
        source = {"source_url":"https://example.org/board.csv","text":raw}
        self.assertEqual(self.request("/imports/preview", viewer, source)[0], 403)
        status, _, body = self.request("/imports/preview", editor, source)
        self.assertEqual(status, 200, body)
        add = {"preview_id":json.loads(body)["preview_id"],"label":"Research results","metric":"Trial score",
               "protocol":"Evaluation protocol A","unit":"points","higher_is_better":True,
               "model_column":"policy","score_column":"score","mapping":{"PI test":"pi05"}}
        status, _, body = self.request("/imports/save", editor, add)
        self.assertEqual(status, 200, body)
        board = json.loads(body)
        with self.assertRaisesRegex(ValueError, "still owns resources"):
            auth.manage("admin", {"action": "delete_workspace", "id": "bench"})
        self.assertEqual(read(viewer)["imports"][0]["id"], board["id"])
        # The Sources view reads its own part: the same rows the whole arena gives each reader, without any
        # imported board, matrix preference or workspace evaluation.
        from arena_api import SOURCES_PART
        auth.manage("admin", {"action":"create_workspace","id":"other","name":"Other lab"})
        auth.manage("admin", {"action":"create_account","user":"outsider","password":"temporary test password"})
        auth.manage("admin", {"action":"grant_workspace","id":"other","subject_type":"user","subject":"outsider","role":"editor"})
        outsider = auth.sign_in("outsider", "temporary test password")["token"]
        auth.select_workspace(outsider, "other")
        for token, workspace in ((viewer, "bench"), (editor, "bench"), (outsider, "other")):
            status, _, body = self.call(self.research, "/api/arena", token=token, headers={"X-Dozo-Workspace": workspace})
            whole = json.loads(body)
            status, _, body = self.call(self.research, "/api/arena?part=sources", token=token, headers={"X-Dozo-Workspace": workspace})
            self.assertEqual(status, 200, body)
            part = json.loads(body)
            self.assertEqual(part, {key: whole[key] for key in SOURCES_PART if key in whole})
            self.assertTrue({"imports", "matrix", "lab", "checkpoints"}.isdisjoint(part))
            self.assertEqual(len(whole["imports"]), 1 if workspace == "bench" else 0)
        self.assertEqual(self.call(self.research, "/api/arena?part=matrix", token=viewer, headers={"X-Dozo-Workspace": "bench"})[0], 400)
        self.assertEqual(self.call(self.research, "/api/arena?part=sources")[0], 401)
        self.assertEqual(board["sha256"], hashlib.sha256(raw.encode()).hexdigest())
        link = "/imports/" + board["id"] + "/snapshot/" + board["sha256"]
        status, headers, content = self.request(link, viewer)
        self.assertEqual((status, content), (200, raw.encode()))
        self.assertTrue(headers["Content-Disposition"].startswith("attachment"))
        status, head, content = self.call(self.research, "/api/arena" + link, "HEAD", token=viewer)
        self.assertEqual((status, int(head["Content-Length"]), content), (200, len(raw.encode()), b""))
        self.assertEqual(board["created_by"], "curator")
        self.assertEqual(self.request(link, "")[0], 401)
        rev = {"id":board["id"],"revision":board["revision"]}
        self.assertEqual(self.request("/imports/remove", viewer, rev)[0], 403)
        auth.select_workspace(self.admin, "legacy")
        self.assertFalse(read(self.admin)["imports"])
        self.assertEqual(self.request(link, self.admin, workspace="legacy")[0], 404)
        self.assertEqual(self.request("/imports/remove", self.admin, rev, workspace="legacy")[0], 404)
        auth.select_workspace(self.admin, "bench")
        self.assertEqual(self.request("/imports/remove", self.admin, rev)[0], 200)
        self.assertEqual(self.request(link, viewer)[0], 404)
        auth.manage("admin", {"action": "delete_workspace", "id": "bench"})
