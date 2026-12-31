#!/usr/bin/env python3
"""
Admin CLI for paired phones. Runs with plain ``python3`` (stdlib only) from the repo or the installed plugin:

    python3 server/phone_bridge/cli.py list                  # list all paired devices
    python3 server/phone_bridge/cli.py revoke <device-id>    # revoke a device
    python3 server/phone_bridge/cli.py fingerprint           # show the TLS certificate fingerprint

    # installed plugin:  python3 ~/.hermes/plugins/phone_bridge/cli.py list

Options ``--devices-path`` / ``--tls-dir`` point at other files (tests). Without them the files under
``$HERMES_HOME/phone_bridge`` are used (``HERMES_HOME`` defaults to ``~/.hermes``).

Hermes has no plugin hook for a ``hermes phone`` subcommand, so there is no such command.

``revoke`` edits devices.json only. The running bridge notices the change on its own (within about a second):
it closes the device's WebSocket and answers its next request with 401. No restart is needed.
"""

import argparse
import datetime
import json
import os
import subprocess
import sys
import time
import uuid
from pathlib import Path


def _hermes_home() -> Path:
    env = os.environ.get("HERMES_HOME")
    if env:
        return Path(env).expanduser()
    try:
        from hermes_constants import get_hermes_home  # only when running under Hermes's interpreter
        return Path(get_hermes_home())
    except ImportError:
        return Path.home() / ".hermes"


def _devices_path(args) -> Path:
    if args.devices_path:
        return Path(args.devices_path).expanduser()
    return _hermes_home() / "phone_bridge" / "devices.json"


def _load_devices(path: Path) -> dict:
    try:
        return json.loads(path.read_text("utf-8")).get("devices", {})
    except (OSError, ValueError, AttributeError):
        return {}


def cmd_list(args) -> None:
    devices = _load_devices(_devices_path(args))
    if not devices:
        print("No paired devices.")
        return
    print(f"Paired devices ({len(devices)}):")
    print()
    for did, d in sorted(devices.items(), key=lambda x: x[1].get("name", "")):
        expires = d.get("expiresAt", "")
        if d.get("revoked"):
            status = "REVOKED"
        elif isinstance(expires, (int, float)) and expires < time.time():
            status = "EXPIRED"
        else:
            status = "active"
        if isinstance(expires, (int, float)):
            expires = datetime.datetime.fromtimestamp(expires, tz=datetime.timezone.utc).isoformat()
        print(f"  {did}")
        print(f"    Name:     {d.get('name', '?')}")
        print(f"    Platform: {d.get('platform', '?')} v{d.get('appVersion', '?')}")
        print(f"    Created:  {d.get('createdAt', '?')}")
        print(f"    Last:     {d.get('lastSeen', '?')}")
        print(f"    Expires:  {expires}")
        print(f"    Status:   {status}")
        print()


def cmd_revoke(args) -> None:
    path = _devices_path(args)
    try:
        data = json.loads(path.read_text("utf-8"))
    except (OSError, ValueError):
        print("Could not read devices.json", file=sys.stderr)
        sys.exit(1)
    devices = data.get("devices", {})
    if args.device_id not in devices:
        print(f"Device {args.device_id!r} not found", file=sys.stderr)
        sys.exit(1)
    devices[args.device_id]["revoked"] = True
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{uuid.uuid4().hex[:6]}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(json.dumps(data, indent=2))
    os.chmod(tmp, 0o600)
    tmp.replace(path)
    name = devices[args.device_id].get("name", "?")
    print(f"Revoked {name} ({args.device_id}). A running bridge drops its connection and rejects its token "
          f"within about a second; no restart needed.")


def cmd_fingerprint(args) -> None:
    tls_dir = Path(args.tls_dir).expanduser() if args.tls_dir else _hermes_home() / "phone_bridge" / "tls"
    cert_path = tls_dir / "cert.pem"
    if not cert_path.exists():
        print("No TLS certificate found — bridge is running without TLS.", file=sys.stderr)
        sys.exit(1)
    try:
        out = subprocess.run(
            ["openssl", "x509", "-fingerprint", "-sha256", "-noout", "-in", str(cert_path)],
            capture_output=True, text=True, timeout=5, check=True
        )
        fp = out.stdout.strip().split("=", 1)[-1].strip()
        print("TLS fingerprint (SHA-256):")
        print(f"  {fp}")
        print()
        print("Paste this in the phone app when pairing to enable certificate pinning.")
    except (subprocess.CalledProcessError, FileNotFoundError):
        print("openssl not available; run manually:", file=sys.stderr)
        print(f"  openssl x509 -fingerprint -sha256 -noout -in {cert_path}", file=sys.stderr)
        sys.exit(1)


def main(argv=None) -> None:
    parser = argparse.ArgumentParser(description="Hermes Phone Bridge device management")
    parser.add_argument("--devices-path", help="path to devices.json (default: ~/.hermes/phone_bridge/devices.json)")
    parser.add_argument("--tls-dir", help="path to TLS directory (default: ~/.hermes/phone_bridge/tls)")

    sub = parser.add_subparsers(dest="command")
    sub.add_parser("list", help="list all paired devices")
    revoke = sub.add_parser("revoke", help="revoke a device token")
    revoke.add_argument("device_id", help="device id to revoke")
    sub.add_parser("fingerprint", help="show TLS certificate fingerprint")

    args = parser.parse_args(argv)
    if args.command == "list":
        cmd_list(args)
    elif args.command == "revoke":
        cmd_revoke(args)
    elif args.command == "fingerprint":
        cmd_fingerprint(args)
    else:
        parser.print_help()


if __name__ == "__main__":
    main()
