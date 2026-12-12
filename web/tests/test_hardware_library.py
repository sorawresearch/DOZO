"""Hardware library through the research gateway: packages, checks, entries, sources and access."""

from functools import lru_cache
import hashlib
from http.client import HTTPConnection
from io import BytesIO
import json
import math
import time
from pathlib import Path
import sys
import unittest
from tempfile import TemporaryDirectory
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_workcell_entry as fixtures
from dozo.hardware import packages, sources

from workbench.prepare_model import VENDOR, prepare_model

BASE = "/api/hardware/library"
ACTION = {"X-Workcell-Action": "hardware-library"}


def archive(files, top="roarm_m3"):
    data = BytesIO()
    with zipfile.ZipFile(data, "w") as z:
        for name, content in files.items():
            z.writestr(f"{top}/{name}" if top else name, content)
    return data.getvalue()


@lru_cache(maxsize=1)
def roarm():
    # Exercise the same asset conversion as the workbench, including on a
    # fresh CPU checkout that has never built the JavaScript application.
    with TemporaryDirectory() as folder:
        model = Path(folder)
        prepare_model(model)
        return archive({p.name: p.read_bytes() for p in sorted(model.iterdir())})


README = """# Menagerie
## Menagerie Models
### Arms
| Preview | Name | DoFs | License |
|:---:|---|---|---|
| <a href='https://live.mujoco.org/?model=github:lab/menagerie/main/universal_robots_ur5e/scene.xml'><img src='assets/universal_robots_ur5e-ur5e.png' width=120></a> | UR5e | 6 | [BSD-3-Clause](universal_robots_ur5e/LICENSE) |
### Quadrupeds
| Preview | Name | DoFs | License |
|:---:|---|---|---|
| <a href='https://live.mujoco.org/?model=github:lab/menagerie/main/unitree_go2/scene.xml'><img src='assets/unitree_go2-go2.png' width=120></a> | Unitree Go2 | 12 | [BSD-3-Clause](unitree_go2/LICENSE) |
"""
PNG = b"\x89PNG\r\n\x1a\n" + b"\0" * 24


class FakeGitHub:
    """A public repository with one MJCF model folder at a fixed commit."""

    commit = "a" * 40
    files = {
        "arm/scene.xml": b'<mujoco model="arm"><compiler meshdir="assets"/><asset><mesh file="base.stl"/></asset>'
                         b'<worldbody><body><joint name="j1" range="-1 1"/></body></worldbody></mujoco>',
        "arm/assets/base.stl": b"solid base\nendsolid base\n",
        "arm/run.sh": b"echo unsupported",
        "README.md": b"# menagerie",
    }

    def blob(self, data):
        return hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()

    def open(self, kind, url):
        if "/commits/" in url:
            body = json.dumps({"sha": self.commit}).encode()
        elif "/git/trees/" in url:
            body = json.dumps({"truncated": False, "tree": [
                {"path": k, "type": "blob", "size": len(v), "sha": self.blob(v)} for k, v in self.files.items()]}).encode()
        else:
            body = self.files[url.split(self.commit + "/", 1)[1]]
        return BytesIO(body)


class HardwareLibraryTest(unittest.TestCase):
    setUp = fixtures.WorkcellEntryTest.setUp
    call = fixtures.WorkcellEntryTest.call

    def request(self, path=BASE, body=None, token=None, headers=None):
        status, _, data = self.call(self.research, path, "POST" if body is not None else "GET", data=body,
                                    token=token or self.admin, headers={**ACTION, **(headers or {})})
        return status, json.loads(data)

    def upload(self, data, token=None):
        conn = HTTPConnection(*self.research.server_address, timeout=4)
        try:
            conn.request("POST", BASE + "/packages", body=data, headers={
                **ACTION, "Content-Type": "application/zip", "Cookie": "dozo_session=" + (token or self.admin),
                "Origin": f"http://127.0.0.1:{self.research.server_port}"})
            res = conn.getresponse()
            return res.status, json.loads(res.read())
        finally:
            conn.close()

    def entry(self, **changes):
        return dict(action="save_entry", id="roarm-m3", revision=None, name="RoArm-M3", manufacturer="Waveshare",
                    category="Robot arm", kind="Arm", tags=["Desktop", "6-DoF", "desktop"],
                    description="Lab arm.\nTwo units.", license="Apache-2.0", version="1.0", package=None, source=None) | changes

    def member(self, workcell=True):
        a = self.research.accounts
        a.manage("admin", {"action": "create_account", "user": "member", "password": "portable member secret"})
        token = a.sign_in("member", "portable member secret")["token"]
        if workcell:
            a.manage("admin", {"action": "create_workspace", "id": "workcell", "name": "Workcell"})
            a.manage("admin", {"action": "grant_workspace", "id": "workcell", "subject_type": "user",
                               "subject": "member", "role": "viewer"})
            a.select_workspace(token, "workcell")
        return token

    def test_upload_checks_entry_and_file_readback(self):
        status, manifest = self.upload(roarm())
        self.assertEqual(status, 200, manifest)
        self.assertEqual((manifest["format"], manifest["entry"]), ("URDF", "roarm.urdf"))
        checks = {c["id"]: c["status"] for c in manifest["checks"]}
        self.assertEqual(checks["meshes"], "pass")
        self.assertEqual(checks["inertia"], "pass")
        self.assertEqual(checks["collision"], "pass")
        self.assertEqual(len(manifest["robot"]["meshes"]), 7)
        self.assertAlmostEqual(manifest["robot"]["mass_kg"], 0.449, places=2)
        self.assertEqual(self.upload(roarm())[1]["id"], manifest["id"])  # Same bytes, same package.
        status, file = self.call(self.research, f"{BASE}/packages/{manifest['id']}/files/link1.stl", token=self.admin)[::2]
        self.assertEqual((status, file), (200, (VENDOR / "meshes/roarm_m3/link1.stl").read_bytes()))
        self.assertEqual(self.call(self.research, f"{BASE}/packages/{manifest['id']}/files/manifest.json",
                                   token=self.admin)[0], 404)

        status, state = self.request(body=self.entry(package=manifest["id"]))
        self.assertEqual(status, 200, state)
        saved = state["entries"][0]
        self.assertEqual(saved["tags"], ["desktop", "6-dof"])
        self.assertEqual((saved["package"]["format"], saved["package"]["files"]), ("URDF", 8))
        self.assertEqual(self.request(body=self.entry())[0], 409)  # Stale revision.
        self.assertEqual(self.request(body=self.entry(revision=saved["revision"], kind="Humanoid"))[0], 400)
        self.assertEqual(self.request(body=self.entry(revision=saved["revision"], package="0" * 64))[0], 409)
        removal = dict(action="remove_entry", id="roarm-m3", revision=saved["revision"], confirmation="roarm-m3")
        self.assertEqual(self.request(body=removal)[0], 200)
        with self.research.accounts.transaction(write=False) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM hardware_library").fetchone()[0], 0)

    def test_archive_rejections_leave_no_package(self):
        for data, message in ((b"not a zip", "zip"),
                              (archive({"a/../../escape.urdf": "<robot/>"}), "relative"),
                              (archive({"robot.urdf": "<robot/>", "tool.py": "print()"}), "Unsupported")):
            status, body = self.upload(data)
            self.assertEqual(status, 400)
            self.assertIn(message, body["error"])
        link = zipfile.ZipInfo("model/robot.urdf")
        link.external_attr = 0o120777 << 16
        data = BytesIO()
        with zipfile.ZipFile(data, "w") as z:
            z.writestr(link, "/etc/passwd")
        self.assertEqual(self.upload(data.getvalue())[0], 400)
        missing = self.upload(archive({"robot.urdf": '<robot name="r"><link name="a"><visual><geometry>'
                                                     '<mesh filename="package://r/meshes/a.stl"/></geometry></visual></link></robot>'}))[1]
        self.assertEqual({c["id"]: c["status"] for c in missing["checks"]}["meshes"], "fail")
        store = self.root / "var/dozo/hardware/packages"
        self.assertEqual([p.name for p in store.iterdir() if p.name.startswith(".")], [])

    def test_access_viewer_editor_and_other_workspace(self):
        self.request(body=self.entry())
        self.request(body=dict(action="save_device", id="arm-a", name="Arm A", model_id="roarm-m3", role="Left",
                               interface="USB", identifier="serial 1", observation="arm_A", revision=None),
                     path="/api/admin/hardware")
        self.assertEqual(self.call(self.research, BASE)[0], 401)
        outsider = self.member(workcell=False)
        self.assertEqual(self.request(token=outsider)[0], 403)
        self.research.accounts.manage("admin", {"action": "create_workspace", "id": "workcell", "name": "Workcell"})
        self.research.accounts.manage("admin", {"action": "grant_workspace", "id": "workcell", "subject_type": "user",
                                                "subject": "member", "role": "viewer"})
        self.research.accounts.select_workspace(outsider, "workcell")
        status, state = self.request(token=outsider)
        self.assertEqual(status, 200)
        self.assertFalse(state["can_edit"])
        self.assertEqual(state["devices"][0]["identifier"], "")
        self.assertEqual(state["entries"][0]["devices"], ["arm-a"])
        self.assertEqual(self.request(token=outsider, body=self.entry(id="other"))[0], 403)
        self.assertEqual(self.upload(archive({"robot.urdf": "<robot/>"}), token=outsider)[0], 403)
        self.assertEqual(self.request(body=self.entry(id="other"), headers={"X-Workcell-Action": "access"})[0], 403)
        self.assertEqual(self.request(body=self.entry(id="other"), headers={"X-Dozo-Workspace": "elsewhere"})[0], 409)
        self.assertEqual(self.request()[1]["devices"][0]["identifier"], "serial 1")
        # The Devices and Sources tabs read their own part, which matches the whole library for each reader.
        a = self.research.accounts
        a.manage("admin", {"action": "create_account", "user": "editor", "password": "portable editor secret"})
        a.manage("admin", {"action": "grant_workspace", "id": "workcell", "subject_type": "user", "subject": "editor", "role": "editor"})
        editor = a.sign_in("editor", "portable editor secret")["token"]
        a.select_workspace(editor, "workcell")
        for token in (self.admin, outsider, editor):
            whole = self.request(token=token)[1]
            status, devices = self.request(BASE + "?part=devices", token=token)
            self.assertEqual(status, 200)
            self.assertEqual((devices["devices"], devices["can_edit"], devices["counts"]), (whole["devices"], whole["can_edit"], whole["counts"]))
            self.assertEqual(devices["models"], [{"id": e["id"], "name": e["name"]} for e in whole["entries"]])
            status, linked = self.request(BASE + "?part=sources", token=token)
            self.assertEqual(status, 200)
            self.assertEqual((linked["sources"], linked["suggested_sources"], linked["uploads"]),
                             (whole["sources"], whole["suggested_sources"], sum(not e["source"] for e in whole["entries"])))
            self.assertNotIn("entries", devices | linked)
        self.assertEqual(whole["counts"], {"entries": 1, "devices": 1, "sources": 0})
        self.assertEqual(self.request(BASE + "?part=entries")[0], 400)
        a.manage("admin", {"action": "create_account", "user": "stranger", "password": "portable stranger secret"})
        a.manage("admin", {"action": "create_workspace", "id": "lab", "name": "Lab"})
        a.manage("admin", {"action": "grant_workspace", "id": "lab", "subject_type": "user", "subject": "stranger", "role": "editor"})
        stranger = a.sign_in("stranger", "portable stranger secret")["token"]
        a.select_workspace(stranger, "lab")
        self.assertEqual(self.request(token=stranger)[0], 403)
        self.assertEqual(self.request(BASE + "?part=devices", token=stranger)[0], 403)
        self.assertEqual(self.call(self.research, BASE + "?part=sources")[0], 401)

    def test_empty_and_concurrent_catalog_reads_use_independent_files(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Barrier

        source = {"repository": "lab/robots", "commit": "a" * 40}
        with patch.object(sources, "_spec", return_value=None) as lookup:
            self.assertEqual(sources.catalog(self.root, source), [])
            self.assertEqual(sources.catalog(self.root, source), [])
            lookup.assert_called_once()
        ready = Barrier(2, timeout=5)
        source["commit"] = "b" * 40

        def download(source, name, spec, target):
            target.write_text(README)
            ready.wait()

        with patch.object(sources, "_spec", return_value=(len(README), "digest")), \
                patch.object(sources, "_download", download), ThreadPoolExecutor(2) as pool:
            results = list(pool.map(lambda _: sources.catalog(self.root, source), range(2)))
        self.assertEqual(results, [sources.parse_catalog(README)] * 2)

    def test_menagerie_catalog_rows_and_package_picture(self):
        rows = sources.parse_catalog(README)
        self.assertEqual([(r["folder"], r["name"], r["section"], r["dofs"], r["license"]) for r in rows],
                         [("universal_robots_ur5e", "UR5e", "Arms", 6, "BSD-3-Clause"),
                          ("unitree_go2", "Unitree Go2", "Quadrupeds", 12, "BSD-3-Clause")])
        self.assertEqual(rows[0]["preview"], "assets/universal_robots_ur5e-ur5e.png")
        self.assertEqual(sources.parse_catalog("# no table"), [])
        self.assertEqual(packages.picture(["ur5e.xml", "ur5e.png", "assets/tex.png", "a.jpg"], "ur5e.xml"), "ur5e.png")
        self.assertEqual(packages.picture(["scene.xml", "assets/tex.png"], "scene.xml"), None)

    def test_malformed_license_uses_the_preview_folder(self):
        preview = '<a href="?model=github:org/repo/main/arm/robot.xml">'
        rows = sources.parse_catalog("## Menagerie Models\n### Arms\n| " + preview + " | Arm | 6 | " + "[" * 50000 + " |")
        self.assertEqual([(r["folder"], r["license"]) for r in rows], [("arm", None)])

    def test_catalog_ignores_broken_previews_without_losing_models(self):
        rows = sources.parse_catalog("""## Menagerie Models
### Arms
| <img src='unfinished.png' | First | 6 | [BSD](first/LICENSE) |
| <img <a src='not-an-image.png'> | Second | 7 | [MIT](second/LICENSE) |
| <img <img alt="arm" src="arm.png"> | Third | 5 | [MIT](third/LICENSE) |
""")
        self.assertEqual([(r["folder"], r["preview"]) for r in rows],
                         [("first", None), ("second", None), ("third", "arm.png")])

    def test_github_source_link_browse_import_and_provenance(self):
        fake = FakeGitHub()
        fake.files = {**FakeGitHub.files, "README.md": README.encode(), "arm/arm.png": PNG,
                      "assets/universal_robots_ur5e-ur5e.png": PNG}
        with patch.object(sources, "open_url", fake.open):
            link = dict(action="link_source", kind="github", repository="https://github.com/lab/menagerie", revision="main", label="")
            status, state = self.request(body=link)
            self.assertEqual(status, 200, state)
            source = state["sources"][0]
            self.assertEqual((source["commit"], source["label"]), (fake.commit, "menagerie"))
            self.assertEqual(self.request(body=link)[0], 409)
            status, listing = self.request(f"{BASE}/sources/{source['id']}")
            self.assertEqual([(e["name"], e["type"]) for e in listing["entries"]],
                             [("arm", "folder"), ("assets", "folder"), ("README.md", "file")])
            status, catalog = self.request(f"{BASE}/sources/{source['id']}/catalog")
            self.assertEqual(status, 200, catalog)
            self.assertEqual(len(catalog["entries"]), 2)
            first = catalog["entries"][0]
            self.assertEqual((first["folder"], first["category"], first["kind"], first["maker"]),
                             ("universal_robots_ur5e", "Robot arm", "Arm", "Universal Robots"))
            image = f"{BASE}/sources/{source['id']}/image?path="
            code, headers, body = self.call(self.research, image + "assets/universal_robots_ur5e-ur5e.png", token=self.admin)
            self.assertEqual((code, headers["Content-Type"], body), (200, "image/png", PNG))
            self.assertIn("must-revalidate", headers["Cache-Control"])
            self.assertEqual(self.call(self.research, image + "assets/universal_robots_ur5e-ur5e.png", token=self.admin,
                                       headers={"If-None-Match": headers["ETag"]})[0], 304)
            self.assertEqual(self.call(self.research, image + "README.md", token=self.admin)[0], 400)
            self.assertEqual(self.call(self.research, image + "../x.png", token=self.admin)[0], 400)
            self.assertEqual(self.call(self.research, image + "assets/universal_robots_ur5e-ur5e.png", token=self.member(False))[0], 403)
            status, state = self.request(body=dict(action="import", source=source["id"], path="arm"))
            self.assertEqual(status, 200, state)
            package = state["package"]
            self.assertEqual((package["format"], package["entry"]), ("MJCF", "scene.xml"))
            self.assertEqual(sorted(f["path"] for f in package["files"]), ["arm.png", "assets/base.stl", "scene.xml"])
            self.assertEqual({c["id"]: c["status"] for c in package["checks"]}["meshes"], "pass")
            status, state = self.request(body=self.entry(package=package["id"], source={"id": source["id"], "path": "arm"}))
            self.assertEqual(state["entries"][0]["source"], {"kind": "github", "repository": "lab/menagerie",
                                                             "commit": fake.commit, "path": "arm"})
            self.assertEqual(state["entries"][0]["package"]["picture"], "arm.png")
            fake.files["arm/scene.xml"] = fake.files["arm/scene.xml"].replace(b"arm", b"ARM", 1)  # Same size, other bytes.
            status, error = self.request(body=dict(action="import", source=source["id"], path="arm"))
            self.assertEqual(status, 400)
            self.assertIn("verification", error["error"])
        self.assertEqual(self.request(body=dict(action="remove_source", id=source["id"]))[0], 200)
        self.assertEqual(self.request()[1]["entries"][0]["source"]["commit"], fake.commit)

    def test_source_is_bound_to_the_imported_bytes(self):
        fake = FakeGitHub()
        with patch.object(sources, "open_url", fake.open):
            source = self.request(body=dict(action="link_source", kind="github", repository="lab/models"))[1]["sources"][0]
            package = self.request(body=dict(action="import", source=source["id"], path=""))[1]["package"]
        local = self.upload(archive({"robot.urdf": "<robot name='mine'/>"}))[1]["id"]
        binding = {"id": source["id"], "path": ""}
        self.assertEqual(self.request(body=self.entry(package=local, source=binding))[0], 409)
        saved = self.request(body=self.entry(package=package["id"], source=binding))[1]["entries"][0]
        replacement = self.entry(revision=saved["revision"], package=local)
        del replacement["source"]
        new = self.request(body=replacement)[1]["entries"][0]
        self.assertEqual((new["package"]["id"], new["source"], new["source_verified"]), (local, None, None))
        self.assertTrue(saved["source_verified"])
        self.assertEqual(sources.parse(next(s for s in packages.limits()["suggested_sources"]
                                            if s["kind"] == "huggingface"))["group"], "datasets")

    def test_vendor_index_legacy_repair_and_authenticated_revalidation(self):
        original = b'{"manufacturer":"lab"}'
        data = archive({"manifest.json": original, "arm.urdf": "<robot name='arm'/>"})
        manifest = self.upload(data)[1]
        path = f"{BASE}/packages/{manifest['id']}/files/manifest.json"
        code, headers, received = self.call(self.research, path, token=self.admin)
        self.assertEqual((code, received), (200, original))
        self.assertIn("must-revalidate", headers["Cache-Control"])
        validator = {"If-None-Match": headers["ETag"]}
        self.assertEqual(self.call(self.research, path, token=self.admin, headers=validator)[::2], (304, b""))
        self.assertEqual(self.call(self.research, path, headers=validator)[0], 401)
        self.assertEqual(self.call(self.research, path, token=self.member(False), headers=validator)[0], 403)
        folder = packages.store_root(self.root) / manifest["id"]
        (folder / packages.METADATA).replace(folder / "manifest.json")
        self.assertEqual(self.request(f"{BASE}/packages/{manifest['id']}")[1]["preview"]["entry"], "arm.urdf")
        self.assertEqual(self.call(self.research, path, token=self.admin)[0], 404)
        (folder / "arm.urdf").unlink()
        self.assertEqual(self.upload(data)[1]["id"], manifest["id"])
        self.assertEqual(self.call(self.research, path, token=self.admin)[2], original)
        self.assertEqual((folder / "arm.urdf").read_text(), "<robot name='arm'/>")

    def test_mixed_formats_typed_units_and_checked_dependencies(self):
        mjcf = """<mujoco><compiler angle="degree"/><worldbody><body><joint name="hinge" range="-90 90"/>
                  <joint type="slide" name="slide" range="0 .15"/></body></worldbody>
                  <include file="parts/child.xml"/></mujoco>"""
        gltf = json.dumps({"asset": {"version": "2.0"}, "buffers": [{"uri": "buffers/arm.bin", "byteLength": 1}]})
        assets = {"arm.xml": mjcf, "show.gltf": gltf, "parts/child.xml": "<mujocoinclude/>", "buffers/arm.bin": b"A"}
        manifest = self.upload(archive(assets))[1]
        self.assertEqual(manifest["preview"], {"format": "glTF", "entry": "show.gltf"})
        self.assertEqual(manifest["simulation"], {"format": "MJCF", "entry": "arm.xml"})
        hinge, slide = manifest["robot"]["joints"]
        self.assertEqual((hinge["unit"], hinge["upper"], slide["unit"], slide["upper"]), ("rad", math.pi / 2, "m", .15))
        del assets["parts/child.xml"], assets["buffers/arm.bin"]
        missing = self.upload(archive(assets))[1]
        self.assertIsNone(missing["preview"])
        checks = {c["id"]: c["status"] for c in missing["checks"]}
        self.assertEqual((checks["parse"], checks["viewer"]), ("fail", "fail"))
        textured = {"parts/robot.urdf": """<robot><material name="lens"><texture filename="../assets/lens.png"/>
                    </material><link name="body"/></robot>""", "assets/lens.png": b"image"}
        self.assertEqual(self.upload(archive(textured))[1]["robot"]["textures"], {"../assets/lens.png": "assets/lens.png"})

    def test_only_expired_never_saved_packages_can_be_collected(self):
        from hardware_library import collect_drafts
        a = self.upload(archive({"m.urdf": "<robot name='original'/>"}))[1]["id"]
        b = self.upload(archive({"m.urdf": "<robot name='updated'/>"}))[1]["id"]
        draft = self.upload(archive({"m.urdf": "<robot name='canceled'/>"}))[1]["id"]
        first = self.request(body=self.entry(package=a))[1]["entries"][0]
        second = self.request(body=self.entry(revision=first["revision"], package=b))[1]["entries"][0]
        self.request(body={"action": "remove_entry", "id": second["id"], "revision": second["revision"], "confirmation": second["id"]})
        status, lifecycle = self.request(BASE + "/packages")
        self.assertEqual(status, 200)
        self.assertEqual({row["package"] for row in lifecycle["drafts"]}, {draft})
        self.assertEqual({row["package"] for row in lifecycle["versions"]}, {a, b})
        soon = time.time() + packages.limits()["draft_retention_s"]
        with self.research.accounts.transaction() as db:
            collect_drafts(db, self.root, now=soon - 10)
            self.assertTrue((packages.store_root(self.root) / draft).is_dir())
            collect_drafts(db, self.root, now=soon + 10)
        self.assertEqual(self.request(f"{BASE}/packages/{draft}")[0], 404)
        # An unclassified pre-upgrade folder has no trustworthy history; show it for inspection and preserve it.
        old = packages.store_root(self.root) / ("0" * 64)
        old.mkdir()
        self.assertEqual(self.request(BASE + "/packages")[1]["unclassified"], [old.name])
        for identity in (a, b):
            self.assertEqual(self.request(f"{BASE}/packages/{identity}")[0], 200)

    def test_catalog_revalidation_detects_a_missing_index(self):
        package = self.upload(roarm())[1]["id"]
        self.request(body=self.entry(package=package))
        status, headers, _ = self.call(self.research, BASE, token=self.admin)
        self.assertEqual(status, 200)
        validator = {"If-None-Match": headers["ETag"]}
        self.assertEqual(self.call(self.research, BASE, token=self.admin, headers=validator)[0], 304)
        (packages.store_root(self.root) / package / packages.METADATA).unlink()
        status, _, payload = self.call(self.research, BASE, token=self.admin, headers=validator)
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(payload)["entries"][0]["package"], {"id": package, "missing": True})

    def test_hub_dataset_directory_pagination_and_one_folder_import(self):
        digest = "b" * 40
        model = b'<robot name="sensor"/>'
        blob = hashlib.sha256(model).hexdigest()
        urls = []
        def remote(kind, url):
            urls.append(url)
            headers = {}
            if "/revision/main?" in url:
                payload = {"sha": digest}
            elif "/tree/" in url and "/kit?" in url:
                payload = [{"type": "file", "path": "kit/model.urdf", "size": len(model), "lfs": {"oid": blob}}]
            elif "cursor=" in url:
                payload = [{"type": "directory", "path": "second"}]
            elif "/tree/" in url:
                payload = [{"type": "directory", "path": "kit"}]
                headers["Link"] = '<' + url + '&cursor=page2>; rel="next"'
            else:
                self.assertIn("/datasets/nvidia/simready-assets/resolve/", url)
                return BytesIO(model)
            stream = BytesIO(json.dumps(payload).encode())
            stream.headers = headers
            return stream
        with patch.object(sources, "open_url", remote):
            config = next(s for s in packages.limits()["suggested_sources"] if s["kind"] == "huggingface")
            status, state = self.request(body={k:config[k] for k in ("kind","repository","label")} | {"action":"link_source"})
            self.assertEqual(status, 200)
            key = state["sources"][0]["id"]
            url = f"{BASE}/sources/{key}"
            status, listing = self.request(url)
            self.assertEqual([e["name"] for e in listing["entries"]], ["kit", "second"])
            network = len(urls)
            self.assertEqual(self.request(url)[1], listing)
            self.assertEqual(len(urls), network)
            status, result = self.request(body={"action":"import", "source":key, "path":"kit"})
            self.assertEqual((status,result["package"]["entry"]), (200,"model.urdf"))
            self.assertTrue(all("/api/datasets/" in value for value in urls if "/api/" in value))
            self.assertFalse(any("?blobs=true" in value for value in urls))
            self.assertEqual(sum("/kit?recursive=true" in value for value in urls), 1)

    def test_source_parsing(self):
        parsed = sources.parse({"kind": "huggingface", "repository": "https://huggingface.co/datasets/nvidia/simready-assets/tree/main"})
        self.assertEqual((parsed["group"], parsed["repository"], parsed["revision"]), ("datasets", "nvidia/simready-assets", "main"))
        self.assertEqual(sources.parse({"kind": "huggingface", "repository": "lerobot/so100"})["group"], "models")
        for bad in ({"kind": "gitlab", "repository": "a/b"}, {"kind": "github", "repository": "a/../b"},
                    {"kind": "github", "repository": "a/b", "revision": "../main"}):
            with self.assertRaises(ValueError):
                sources.parse(bad)
        with self.assertRaises(ValueError):
            sources.Redirect(sources.HOSTS["github"]).redirect_request(None, None, 302, "", {}, "https://example.com/x")


if __name__ == "__main__":
    unittest.main()
