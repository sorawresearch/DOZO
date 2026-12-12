"""One site profile for browser routing, service listeners and read-only hardware."""
from functools import lru_cache
import hashlib
from ipaddress import IPv4Address, IPv6Address, ip_address, ip_network
import json
import math
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
FILE = ROOT / "configs/project/site.json"
_OPERATOR_NETWORKS = tuple(map(ip_network, ("100.64.0.0/10", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")))
_DNS_LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
_BROWSER_ORIGIN = re.compile(
    rf"(https?)://(\[[a-f0-9:.]+\]|{_DNS_LABEL}(?:\.{_DNS_LABEL})*)(?::([0-9]{{1,5}}))?/?",
    re.ASCII | re.IGNORECASE,
)


def _keys(obj, names):
    if not isinstance(obj, dict) or set(obj) != set(names.split()):
        raise ValueError(f"Expected exactly these site settings: {names}")


def _integer(obj, name, lower, upper):
    if type(obj[name]) is not int or not lower <= obj[name] <= upper:
        raise ValueError(f"Invalid {name}: expected integer in [{lower}, {upper}]")


def listen_address(value):
    if value == "*":
        return value
    try:
        address = ip_address(value) if isinstance(value, str) else None
    except ValueError:
        address = None
    if address is None or address.is_multicast or str(address) == "255.255.255.255":
        raise ValueError("Enter * or a local IPv4 or IPv6 listen address.")
    return str(address)


def eligible_operator_address(value, network):
    """A directly connected client on a private IPv4 network can identify an operator device."""
    ip = ip_address(value)
    return value not in (network["research"]["host"], network["workcell"]["host"]) and any(
        ip in prefix and ip not in (prefix.network_address, prefix.broadcast_address) for prefix in _OPERATOR_NETWORKS
    )


def normalize_browser_origin(value):
    match = _BROWSER_ORIGIN.fullmatch(value) if isinstance(value, str) else None
    if not match:
        raise ValueError("Expected an HTTP or HTTPS browser origin with a host and optional port.")
    scheme, host, port = match.groups()
    scheme, host = scheme.lower(), host.lower()
    if host.startswith("["):
        host = f"[{IPv6Address(host[1:-1])}]"
    elif len(host) > 253:
        raise ValueError("The browser origin hostname exceeds 253 characters.")
    default_port = 443 if scheme == "https" else 80
    number = int(port) if port else default_port
    if not 1 <= number <= 65535:
        raise ValueError("The browser origin port must be between 1 and 65535.")
    return f"{scheme}://{host}" + (f":{number}" if number != default_port else "")


def check_site_profile_path(path, *, allow_template=False):
    """Keep private profiles out of the release and remote compute archives."""
    path = Path(path).resolve()
    if path == FILE.resolve():
        if allow_template:
            return
        raise ValueError("Keep the distributed site template unchanged. Use a *.local.json filename.")
    # On case-insensitive filesystems resolve() can keep the caller's directory spelling.
    for folder in path.parents:
        name = folder.name.casefold()
        if name not in {"configs", "dozo"} or not folder.parent.exists() or not folder.parent.samefile(ROOT):
            continue
        if name == "dozo":
            raise ValueError("Keep private site profiles outside the dozo/ package.")
        if not path.name.endswith(".local.json"):
            raise ValueError("Use a *.local.json filename for private site profiles under configs/.")


def profile_path(path=FILE):
    """Use an installation's private profile when present, including for staged releases."""
    path = Path(path)
    if path.name == "site.json":
        override = path.with_name("site.local.json")
        if override.exists():
            return override
    return path


def read_site(path=FILE):
    return validate_site(json.loads(profile_path(path).read_text(encoding="utf-8")))


def require_workcell(profile):
    """Refuse station operations on a simulation-only installation."""
    station = profile["network"]["workcell"]
    if not station["enabled"]:
        raise ValueError("Configure an enabled workcell host in the private site profile before accessing a station.")
    return station


def validate_site(site):
    """Upgrade schema-v1 profiles in memory and reject invalid endpoints before use."""
    if not isinstance(site, dict):
        raise ValueError("Site settings must be a JSON object.")
    site.setdefault("labels", {"research": "Simulation Computer", "workcell": "Onboard Computer",
                               "camera": "Depth camera", "arm_A": "Arm channel A", "arm_B": "Arm channel B"})
    _keys(site["labels"], "research workcell camera arm_A arm_B")
    if any(not isinstance(label, str) or not label.strip() or label != label.strip()
           or not label.isprintable() or len(label) > 80 for label in site["labels"].values()):
        raise ValueError("Display names must be single-line text of 1 to 80 characters.")
    _keys(site, "schema_version network camera arms spatial_reference telemetry ui labels")
    _integer(site, "schema_version", 1, 1)
    net, camera, arms, ui = (site[k] for k in ("network", "camera", "arms", "ui"))
    _keys(net, "research workcell camera_preview_port studio_port operator_clients")
    for role in ("research", "workcell"):
        node = net[role]
        if isinstance(node, dict):
            node.setdefault("listen_host", "*" if role == "research" else node.get("host"))
            if role == "research":
                node.setdefault("browser_origins", [])
            else:
                node.setdefault("enabled", True)  # Older commissioned stations had an explicit peer address.
        _keys(node, "host listen_host port tunnel_port" + (" browser_origins" if role == "research" else " enabled"))
        if role == "workcell" and type(node["enabled"]) is not bool:
            raise ValueError("Workcell enablement must be a boolean.")
        if role == "research":
            if not isinstance(node["browser_origins"], list):
                raise ValueError("browser_origins must be a list of HTTP or HTTPS origins.")
            node["browser_origins"] = [normalize_browser_origin(value) for value in node["browser_origins"]]
        address = IPv4Address(node["host"]) if isinstance(node["host"], str) else None
        if address is None or address.is_unspecified or address.is_multicast or str(address) == "255.255.255.255":
            raise ValueError(f"Invalid address for {role}")
        node["listen_host"] = listen_address(node["listen_host"])
        for key in ("port", "tunnel_port"):
            _integer(node, key, 1, 65535)
    for key in ("camera_preview_port", "studio_port"):
        _integer(net, key, 1, 65535)
    if net["research"]["port"] == net["studio_port"]:
        raise ValueError("Research gateway and Studio must use distinct ports.")
    if ((net["research"]["host"], net["research"]["port"]) == (net["workcell"]["host"], net["workcell"]["port"]) or
            net["research"]["tunnel_port"] == net["workcell"]["tunnel_port"] or
            net["camera_preview_port"] == net["workcell"]["port"]):
        raise ValueError("Research and station endpoints must use distinct ports on a shared host")
    if not isinstance(net["operator_clients"], list):
        raise ValueError("operator_clients must be a list of IPv4 addresses")
    for ip in net["operator_clients"]:
        if not isinstance(ip, str) or IPv4Address(ip).is_unspecified:
            raise ValueError("Invalid operator client")
    _keys(camera, "serial width height sensor_fps publish_fps preview_fps remote_width remote_height remote_fps remote_jpeg_quality")
    if not isinstance(camera["serial"], str) or (camera["serial"] and not re.fullmatch(r"[0-9]{1,32}", camera["serial"])):
        raise ValueError("Invalid camera serial")
    for axis in ("width", "height"):
        _integer(camera, axis, 1, 8192)
        _integer(camera, "remote_" + axis, 1, camera[axis])
    _integer(camera, "sensor_fps", 1, 120)
    for rate in ("preview_fps", "publish_fps"):
        _integer(camera, rate, 1, camera["sensor_fps"])
    _integer(camera, "remote_fps", 1, camera["publish_fps"])
    _integer(camera, "remote_jpeg_quality", 1, 100)
    if isinstance(arms, dict):
        arms.setdefault("supply_voltage_range_v", [7, 12.6])
        arms.setdefault("feedback_reopen_s", 15)  # Upgrade existing schema-v1 site profiles.
    _keys(arms, "ports baudrate query_interval_s feedback_reopen_s supply_voltage_range_v")
    voltage = arms["supply_voltage_range_v"]
    if (not isinstance(voltage, list) or len(voltage) != 2
            or any(type(v) not in (int, float) or not math.isfinite(v) for v in voltage)
            or not 0 < voltage[0] < voltage[1]):
        raise ValueError("Expected two increasing positive rated supply voltages.")
    if not isinstance(arms["ports"], dict) or not set(arms["ports"]) <= {"arm_A", "arm_B"}:
        raise ValueError("The built-in serial driver supports optional arm_A and arm_B channels.")
    ports = list(arms["ports"].values())
    if any(not isinstance(p, str) or not p.isprintable() or Path(p).parent != Path("/dev/serial/by-id") or Path(p).name in (".", "..") for p in ports) or len(set(ports)) != len(ports):
        raise ValueError("Use a unique stable USB device path for each configured serial channel")
    _integer(arms, "baudrate", 1, 4000000)
    if type(arms["query_interval_s"]) not in (float, int) or not 0.05 <= arms["query_interval_s"] <= 60:
        raise ValueError("Invalid arm query interval")
    _integer(arms, "feedback_reopen_s", 5, 3600)
    reference = site["spatial_reference"]
    _keys(reference, "base_spacing_m base_center_y_m")
    for name, value in reference.items():
        if type(value) not in (int, float) or not math.isfinite(value):
            raise ValueError(f"Invalid spatial reference distance: {name}")
    if reference["base_spacing_m"] <= 0:
        raise ValueError("Spatial reference base spacing must be positive")
    telemetry = site["telemetry"]
    _keys(telemetry, "interval_s retention_s chart_window_s page_size")
    _integer(telemetry, "interval_s", 1, 60)
    _integer(telemetry, "retention_s", 60, 30 * 86400)
    _integer(telemetry, "page_size", 10, 2000)
    _integer(telemetry, "chart_window_s", telemetry["interval_s"] * 2, min(telemetry["retention_s"], telemetry["page_size"] * telemetry["interval_s"]))
    if not isinstance(ui, dict):
        raise ValueError("Expected an object for site UI settings")
    ui.setdefault("monitor_confirmation_samples", 2)
    ui.setdefault("history_reconcile_s", 300)
    ui.setdefault("report_concurrency", 3)
    ui.setdefault("catalog_preview_ms", 30000)
    ui.setdefault("response_cache_entries", 48)
    ui.setdefault("response_cache_bytes", 8 * 1024 * 1024)
    _integer(ui, "response_cache_bytes", 1024, 256 * 1024 * 1024)
    ui.setdefault("response_cache_item_bytes", min(1024 * 1024, ui["response_cache_bytes"]))
    _keys(ui, "report_concurrency catalog_preview_ms response_cache_bytes response_cache_item_bytes response_cache_entries monitor_poll_ms tasks_poll_ms catalog_poll_ms launch_poll_ms library_poll_ms history_reconcile_s run_poll_ms telemetry_poll_ms calibration_poll_ms insights_poll_ms request_timeout_ms action_timeout_ms history_page_size monitor_stale_s monitor_confirmation_samples notice_duration_ms notice_stack_limit")
    for field in ui:
        if field == "report_concurrency":
            _integer(ui, field, 1, 6)
        elif field == "catalog_preview_ms":
            _integer(ui, field, 0, 300000)
        elif field == "response_cache_entries":
            _integer(ui, field, 1, 512)
        elif field == "response_cache_item_bytes":
            _integer(ui, field, 1, ui["response_cache_bytes"])
        elif field == "response_cache_bytes":
            continue
        elif field in ("notice_stack_limit", "monitor_confirmation_samples"):
            _integer(ui, field, 1, 10)
        elif field == "notice_duration_ms":
            _integer(ui, field, 1000, 3600000)
        elif field == "history_reconcile_s":
            _integer(ui, field, 5, 3600)
        elif field == "history_page_size":
            _integer(ui, field, 1, 200)
        elif field.endswith("_s"):
            _integer(ui, field, 1, 3600)
        else:
            _integer(ui, field, 50, 3600000)
    return site


site = lru_cache(maxsize=1)(read_site)


def arm_feedback_window(settings):
    """Two seconds at normal poll rates, or two query intervals on slower links."""
    return max(2, 2 * settings["arms"]["query_interval_s"])


def configured_devices(profile):
    """The workcell devices this installation's site profile binds; the rest do not exist here."""
    station = profile["network"]["workcell"]["enabled"]
    ports = profile["arms"]["ports"]
    return dict(workcell=station, camera=station and bool(profile["camera"]["serial"]),
                arm_A=station and "arm_A" in ports, arm_B=station and "arm_B" in ports)


def public_site(role):
    profile = site()
    net = profile["network"]
    camera = profile["camera"]
    endpoints = {name: {key: net[name][key] for key in ("host", "port", "tunnel_port")}
                 for name in ("research", "workcell")}
    public = dict(**endpoints, studio_port=net["studio_port"], ui=profile["ui"],
                  labels=profile["labels"], spatial_reference=profile["spatial_reference"], telemetry=profile["telemetry"],
                  arm_feedback_stale_s=arm_feedback_window(profile),
                  arm_supply_voltage_range_v=profile["arms"]["supply_voltage_range_v"],
                  camera={key: camera[key] for key in ("width", "height", "remote_width", "remote_height", "publish_fps", "remote_fps")},
                  workcell_devices=configured_devices(profile))
    # A public revision must not fingerprint private USB identifiers or operator addresses.
    public["revision"] = hashlib.sha256(json.dumps(public, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    return {"role": role, **public}


if __name__ == "__main__":
    import argparse
    args = argparse.ArgumentParser(description=__doc__)
    output = args.add_mutually_exclusive_group()
    output.add_argument("--public", choices=("research", "workcell"))
    output.add_argument("--hosts", action="store_true", help="Print the research and workcell IPv4 addresses in that order.")
    output.add_argument("--station-hosts", action="store_true", help="Print both peers only if a station is enabled.")
    opts = args.parse_args()
    if opts.hosts or opts.station_hosts:
        profile = site()
        if opts.station_hosts:
            try:
                require_workcell(profile)
            except ValueError as error:
                args.error(str(error))
        network = profile["network"]
        print(network["research"]["host"], network["workcell"]["host"])
    elif opts.public:
        print(json.dumps(public_site(opts.public)))
    else:
        print(f"Validated {profile_path()}. Public configuration revision: {public_site('research')['revision']}")
