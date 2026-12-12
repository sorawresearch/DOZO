"""Create the private, per-installation DOZO site profile. Run from a source checkout."""

import argparse
import json
import os
from pathlib import Path
import sys
from tempfile import NamedTemporaryFile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "web"))
from site_config import FILE, check_site_profile_path, eligible_operator_address, validate_site


def assignments(values, settings, allowed, name):
    for value in values or ():
        key, sep, entry = value.partition("=")
        if not sep or key not in allowed or not entry:
            raise ValueError(f"{name} requires KEY=VALUE. Allowed keys: {', '.join(sorted(allowed))}.")
        settings[key] = entry


def write_private(path, settings, update):
    """A failed validation or simultaneous first setup must leave the previous file intact."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as handle:
        tmp = Path(handle.name)
        try:
            json.dump(settings, handle, indent=2, ensure_ascii=False)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
            if update:
                os.replace(tmp, path)
            else:
                os.link(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--research-host", metavar="IP", help="IPv4 address advertised by the research gateway.")
    cli.add_argument("--listen-host", metavar="ADDRESS", help="Gateway bind address. Use * to listen on all interfaces.")
    cli.add_argument("--research-port", type=int, help="HTTPS gateway port on the research host.")
    cli.add_argument("--studio-port", type=int, help="Local MuJoCo Studio port on the research host.")
    cli.add_argument("--workcell-host", metavar="IP", help="Enroll a station endpoint; omit for a standalone gateway.")
    cli.add_argument("--operator-client", action="append", metavar="IP", help="A trusted operator device. Repeat for multiple clients.")
    cli.add_argument("--browser-origin", action="append", metavar="HTTPS_URL", help="An approved HTTPS browser origin. Repeat as needed.")
    cli.add_argument("--camera-serial", help="Serial for the optional RealSense collector.")
    cli.add_argument("--arm-port", action="append", metavar="CHANNEL=PATH", help="Bind arm_A or arm_B to a stable /dev/serial/by-id path.")
    cli.add_argument("--label", action="append", metavar="ROLE=NAME", help="Name research, workcell, camera, arm_A or arm_B in the UI.")
    cli.add_argument("--from-file", type=Path, metavar="PROFILE", help="Apply a YAML site override or import a complete JSON profile.")
    cli.add_argument("--output", type=Path, default=FILE.with_name("site.local.json"), help="Private profile destination.")
    cli.add_argument("--update", action="store_true", help="Update selected fields in an existing private profile.")
    args = cli.parse_args()
    try:
        check_site_profile_path(args.output)
    except (OSError, ValueError) as error:
        cli.error(str(error))
    if args.output.is_symlink():
        cli.error("Choose a regular private output file.")
    if args.output.exists() and not args.update:
        cli.error("The private profile already exists. Pass --update to edit it.")
    if args.update and not args.output.is_file():
        cli.error("The profile does not exist yet. Omit --update to create it.")
    yaml_input = args.from_file and args.from_file.suffix.lower() in {".yaml", ".yml"}
    if args.output.suffix.lower() != ".json":
        cli.error("The validated runtime profile must have a .json filename.")
    if args.from_file and args.update and not yaml_input:
        cli.error("Choose either a new import or an update of the existing private profile.")
    try:
        source = args.output if args.update else FILE
        if args.from_file and not yaml_input:
            source = args.from_file
        settings = validate_site(json.loads(source.read_text(encoding="utf-8")))
        if yaml_input:
            from site_yaml import apply_site_yaml
            settings = validate_site(apply_site_yaml(args.from_file, settings))
        net = settings["network"]
        if args.research_host:
            net["research"]["host"] = args.research_host
            net["research"]["listen_host"] = args.research_host
        if args.listen_host:
            net["research"]["listen_host"] = args.listen_host
        if args.research_port is not None:
            net["research"]["port"] = args.research_port
        if args.studio_port is not None:
            net["studio_port"] = args.studio_port
        if args.workcell_host:
            net["workcell"].update(host=args.workcell_host, listen_host=args.workcell_host, enabled=True)
        if args.operator_client is not None:
            net["operator_clients"] = args.operator_client
        if args.browser_origin is not None:
            net["research"]["browser_origins"] = args.browser_origin
        if args.camera_serial or args.arm_port:
            if not net["workcell"]["enabled"]:
                raise ValueError("Enable the workcell before binding physical devices.")
        if args.camera_serial:
            settings["camera"]["serial"] = args.camera_serial
        assignments(args.arm_port, settings["arms"]["ports"], {"arm_A", "arm_B"}, "--arm-port")
        if yaml_input and not net["workcell"]["enabled"] and (settings["camera"]["serial"] or settings["arms"]["ports"]):
            raise ValueError("Enable the workcell before binding physical devices.")
        assignments(args.label, settings["labels"], settings["labels"], "--label")
        settings = validate_site(settings)
        if any(not origin.startswith("https://") for origin in net["research"]["browser_origins"]):
            raise ValueError("The gateway requires HTTPS browser origins.")
        if any(not eligible_operator_address(client, net) for client in net["operator_clients"]):
            raise ValueError("Trusted operator clients must be distinct private IPv4 devices on your network.")
        write_private(args.output, settings, args.update)
    except (OSError, ValueError, TypeError, KeyError, AttributeError) as exc:
        cli.error(str(exc))
    print(f"Saved private site settings to {args.output}. Restart affected services after installing the profile.")


if __name__ == "__main__":
    main()
