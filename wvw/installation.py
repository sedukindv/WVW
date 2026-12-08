"""Shared installer operations. Passwords only enter through the terminal."""
from __future__ import annotations

import argparse
import getpass
import hashlib
import io
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import tarfile
import urllib.request
import zipfile
from datetime import datetime, timezone

MTX_VERSION = "1.21.4"
DOWNLOADS = {
    "windows_amd64": ("zip", "835645b2700ffce4d2b6cb04bfa0aadce95335da6dfc0d7c2114e6da585734f8"),
    "linux_amd64": ("tar.gz", "be0c05d9c8af8338116977e7f1c3fcb409fbf882075e5ab075cf8baad76a59d2"),
    "linux_arm64": ("tar.gz", "47784081da54c0608ea4dc359f5cfb19880209434769c532b3ed3a67ea99c29d"),
}
SKIP = {"data", ".venv", "venv", ".git", "__pycache__", ".pytest_cache", "node_modules", "instance"}


def stage(source, destination):
    source, destination = Path(source).resolve(), Path(destination).resolve()
    if len(destination.parts) < 3:
        raise ValueError("Use a dedicated application directory")
    if source == destination:
        return
    if source in destination.parents or destination in source.parents:
        raise ValueError("Source and installation directories must be separate")
    if not (source / "app.py").is_file():
        raise ValueError("WVW source directory not found")
    destination.mkdir(parents=True, exist_ok=True)
    # Existing data, encryption keys and unrelated files are never deleted.
    shutil.copytree(source, destination, dirs_exist_ok=True, ignore=lambda folder, names: [
        name for name in names if name in SKIP or name.startswith(".env") or
        name in {".camkey", ".flask_secret"} or name.endswith((".pyc", ".jsonl", ".log"))])


def download(url, digest):
    with urllib.request.urlopen(url, timeout=120) as response:
        raw = response.read(80 * 1024 * 1024 + 1)
    if len(raw) > 80 * 1024 * 1024 or hashlib.sha256(raw).hexdigest() != digest:
        raise ValueError("Downloaded dependency failed SHA-256 verification")
    return raw


def install_mediamtx(root, platform):
    suffix, digest = DOWNLOADS[platform]
    raw = download(f"https://github.com/bluenviron/mediamtx/releases/download/v{MTX_VERSION}/mediamtx_v{MTX_VERSION}_{platform}.{suffix}", digest)
    name = "mediamtx.exe" if platform.startswith("windows") else "mediamtx"
    # Read the one expected member. Do not extract paths from remote archives.
    if suffix == "zip":
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            binary = archive.read(name)
    else:
        with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as archive:
            member = archive.getmember(name)
            if not member.isfile() or member.size > 80 * 1024 * 1024:
                raise ValueError("Invalid MediaMTX binary")
            binary = archive.extractfile(member).read()
    target = Path(root) / "bin" / name
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(binary)
    target.chmod(0o755)
    return target



def _port_is_available(host, port):
    """Return whether this installation can bind its own listener to host:port."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.bind((host, int(port)))
        return True
    except OSError:
        return False


def _avoid_port_conflicts(network):
    """Keep the configured ports when free; otherwise select nearby free ports."""
    reserved = set()
    changes = {}
    listeners = (
        ("port", network.get("bind", "127.0.0.1")),
        ("mtx_api_port", "127.0.0.1"),
        ("mtx_rtsp_port", "127.0.0.1"),
    )
    for field, host in listeners:
        original = int(network[field])
        if original not in reserved and _port_is_available(host, original):
            reserved.add(original)
            continue
        candidate = None
        for port in list(range(original + 1, 65536)) + list(range(1024, original)):
            if port not in reserved and _port_is_available(host, port):
                candidate = port
                break
        if candidate is None:
            raise RuntimeError(f"Не удалось найти свободный порт для {field}")
        network[field] = candidate
        reserved.add(candidate)
        changes[field] = (original, candidate)
    return changes

def choose(question, default=False):
    answer = input(question + (" [Y/n] " if default else " [y/N] ")).strip().lower()
    return default if not answer else answer in {"y", "yes", "д", "да"}


def validate_data_directory(root, data):
    root, data = Path(root).resolve(), Path(data).resolve()
    if len(data.parts) < 3 or data == root or data in root.parents:
        raise ValueError("Use a dedicated data directory separate from application code")
    if data.is_dir() and any(data.iterdir()) and not ((data / 'settings.json').is_file() and (data / 'users.json').is_file()):
        raise ValueError("The selected nonempty directory is not a WVW data directory")
    return root, data


def initialize(root, data, platform):
    from .application import create_app
    from hub import aurora_settings
    from hub.store import protected
    root, data = validate_data_directory(root, data)
    data.mkdir(parents=True, exist_ok=True)
    app = create_app(data, {"REGISTER_EXTENSIONS": False, "RECORDING_BACKGROUND": False,
        "EVENTS_BACKGROUND": False, "LEGACY_DATA_DIR": data / "no-legacy-import"})
    runtime = app.extensions["vwshub"]
    if runtime.store.get_users():
        # Snapshot all existing credentials/settings before installer changes.
        backup = data / "installer-backups"
        backup.mkdir(exist_ok=True)
        target = backup / (datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S-%f") + ".zip")
        with runtime.store.lock, zipfile.ZipFile(target, "x", zipfile.ZIP_DEFLATED) as archive:
            for name in ("users.json", "groups.json", "devices.json", "recorders.json", "settings.json", ".camkey", ".flask_secret"):
                archive.write(data / name, "data/" + name)
            for name, raw in runtime.store.images.iter_backup_files():
                archive.writestr("data/" + name, raw)
        protected(target)
    if runtime.first_setup() and choose("Create an administrator now?", True):
        username = input("Administrator login [admin]: ").strip() or "admin"
        while True:
            password = getpass.getpass("Administrator password (at least 10 characters): ")
            confirmation = getpass.getpass("Repeat password: ")
            if password == confirmation and len(password) >= 10:
                break
            print("Passwords must match and contain at least 10 characters.")
        with app.test_client() as client:
            csrf = client.get("/api/aurora/bootstrap").json["csrf"]
            result = client.post("/api/aurora/setup", json={"username": username, "password": password},
                headers={"X-CSRF-Token": csrf})
            if result.status_code != 200:
                raise ValueError(result.json.get("error", "Administrator setup failed"))
        del password, confirmation
    with app.app_context():
        network = aurora_settings.get("network")
        port_changes = _avoid_port_conflicts(network)
        if port_changes:
            for field, (old_port, new_port) in port_changes.items():
                print(f"Port {old_port} is busy; WVW selected free port {new_port} ({field}).")
            network = aurora_settings.save("network", network)
        if choose("Change web listener (otherwise preserve current settings)?"):
            port_text = input(f"Web port [{network['port']}]: ").strip()
            port = int(port_text or network["port"])
            if not 1 <= port <= 65535 or port in {network["mtx_api_port"], network["mtx_rtsp_port"]}:
                raise ValueError("Invalid or conflicting web port")
            network.update(port=port, bind="0.0.0.0" if choose("Allow connections from the LAN?") else "127.0.0.1")
            aurora_settings.save("network", network)
    instance = data / "installation.json"
    previous = json.loads(instance.read_bytes()) if instance.exists() else {}
    secret = previous.get("mtx_password") or secrets.token_hex(32)
    template = (root / "deploy/vwshub-mediamtx.yml.in").read_text(encoding="utf-8")
    template = template.replace("@API_PASSWORD@", secret)
    template = template.replace("apiAddress: 127.0.0.1:19997", f"apiAddress: 127.0.0.1:{network['mtx_api_port']}")
    template = template.replace("rtspAddress: 127.0.0.1:18554", f"rtspAddress: 127.0.0.1:{network['mtx_rtsp_port']}")
    config = data / "mediamtx.yml"
    config.write_text(template, encoding="utf-8")
    protected(config)
    settings = {"root": str(root), "data": str(data), "mtx_password": secret,
        "mediamtx": str(root / "bin" / ("mediamtx.exe" if platform.startswith("windows") else "mediamtx"))}
    instance.write_text(json.dumps(settings, indent=2), encoding="utf-8")
    protected(instance)
    app.extensions["wvw_recording"].close()
    print(f"Web address: http://{'SERVER-IP' if network['bind']=='0.0.0.0' else '127.0.0.1'}:{network['port']}")
    if runtime.first_setup():
        print("Complete first setup on 127.0.0.1 or through an SSH tunnel.")
    print("Instance settings: " + str(instance))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["stage", "media", "configure", "winsw", "validate-data"])
    parser.add_argument("--root", required=True)
    parser.add_argument("--source")
    parser.add_argument("--data")
    parser.add_argument("--platform", choices=DOWNLOADS)
    args = parser.parse_args()
    if args.action == "stage":
        stage(args.source, args.root)
    elif args.action == "media":
        install_mediamtx(args.root, args.platform)
    elif args.action == "configure":
        initialize(args.root, args.data, args.platform)
    elif args.action == "validate-data":
        validate_data_directory(args.root, args.data)
    else:
        target = Path(args.root) / "bin/WVW-Service.exe"
        target.parent.mkdir(exist_ok=True, parents=True)
        target.write_bytes(download("https://github.com/winsw/winsw/releases/download/v2.12.0/WinSW-x64.exe",
            "05b82d46ad331cc16bdc00de5c6332c1ef818df8ceefcd49c726553209b3a0da"))


if __name__ == "__main__":
    main()
