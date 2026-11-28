"""Import the operator-selected models and devices into an empty hardware inventory."""

import argparse
import io
import json
from pathlib import Path
import zipfile

from workbench_project import load_project

load_project()
from accounts import Accounts
from dozo.hardware import packages
from hardware_library import save_entry
from hardware_registry import _change, admission_snapshot


def bind_site(root, profile):
    config = json.loads(profile.read_text())
    authority = Accounts(root)
    migration = "hardware-site-inventory-v1"
    with authority.transaction() as db:
        if db.execute("SELECT 1 FROM metadata WHERE id=?", (migration,)).fetchone():
            return {"status": "already applied"}
        if db.execute("SELECT 1 FROM hardware_models UNION ALL SELECT 1 FROM hardware_devices LIMIT 1").fetchone():
            raise ValueError("An inventory already exists. Bind the existing records in Manage inventory.")
        before = admission_snapshot(db)["devices"]
        if any(row["observation"] in {"arm_A", "arm_B"} and before[row["observation"]]
               for row in config["devices"]):
            raise ValueError("Exclude the selected physical arms before importing this site inventory.")
        for row in config["models"]:
            model = dict(row)
            bundled_entry = model.pop("bundled_entry", None)
            if bundled_entry:
                entry = (root / bundled_entry).resolve(strict=True)
                allowed = [root.resolve() / "workbench/model", root.resolve() / "workbench/hardware-models"]
                if not entry.is_file() or not any(entry.is_relative_to(base) for base in allowed):
                    raise ValueError("The installed hardware description is unavailable.")
                folder = entry.parent
                with io.BytesIO() as stream:
                    with zipfile.ZipFile(stream, "w") as archive:
                        for asset in sorted(folder.iterdir()):
                            if asset.is_file() and not asset.is_symlink() and packages.permitted(asset.name):
                                archive.write(asset, asset.name)
                    stream.seek(0)
                    model["package"] = packages.store_archive(root, stream)["id"]
            save_entry(db, root, {**model, "action": "save_entry", "revision": None})
        for row in config["devices"]:
            _change(db, {**row, "action": "save_device", "revision": None, "identifier": row.get("identifier", "")})
        after = admission_snapshot(db)["devices"]
        if any(after.get(key) != value for key, value in before.items()) or any(
                after[key] for key in after.keys() - before.keys()):
            raise ValueError("Registration changed the existing monitoring selection.")
        db.execute("INSERT INTO metadata(id) VALUES(?)", (migration,))
        authority._audit(db, "local-console", "bind_site_inventory", migration)
        return {"status": "applied", "devices": [d["id"] for d in config["devices"]], "selection": after}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--root", required=True, type=Path)
    cli.add_argument("--profile", required=True, type=Path, help="Your private hardware inventory JSON file.")
    arguments = cli.parse_args()
    root = arguments.root.resolve(strict=True)
    if not (root / "var/dozo/auth/accounts.sqlite3").is_file():
        cli.error("Choose an existing research gateway installation.")
    print(json.dumps(bind_site(root, arguments.profile)))
