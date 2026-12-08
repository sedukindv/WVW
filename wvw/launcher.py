"""A single owner restarts WVW and verifies source updates before keeping them."""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from .updates import apply_staged, rollback


def data_directory(root):
    return Path(os.getenv("WVW_DATA_DIR") or os.getenv("VWSHUB_DATA_DIR") or os.getenv("WEBVMS_DATA_DIR") or root / "data").resolve()


def wait_for_health(data_dir, child, expected_version):
    settings_file = data_dir / "settings.json"
    try:
        settings = json.loads(settings_file.read_bytes()) if settings_file.exists() else {}
        network = settings.get("aurora", {}).get("network", {})
        port = int(os.getenv("PORT", str(network.get("port", 5000))))
    except (OSError, ValueError, AttributeError):
        return False
    url = f"http://127.0.0.1:{port}/health"
    deadline = time.monotonic() + 40
    while time.monotonic() < deadline and child.poll() is None:
        try:
            with urllib.request.urlopen(url, timeout=1) as response:
                result = json.loads(response.read(4096))
            if result.get("version") == expected_version:
                return True
        except (OSError, ValueError):
            pass
        time.sleep(.5)
    return False


def stop_child(child):
    if child.poll() is not None:
        return
    child.terminate()
    try:
        child.wait(timeout=15)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait(timeout=5)


def main():
    root = Path(__file__).resolve().parents[1]
    if "--worker" in sys.argv:
        from .application import create_app, run
        app = create_app(config={"WVW_MANAGED_LAUNCHER": True})
        run(app)
        return
    data_dir = data_directory(root)
    request_file = data_dir / ".wvw-restart.json"
    # A request belongs to the worker that created it, never to a later launch.
    request_file.unlink(missing_ok=True)
    update = None
    pending_restart = None
    while True:
        child = subprocess.Popen([sys.executable, str(root / "app.py"), "--worker"], cwd=root)
        try:
            if pending_restart:
                if not wait_for_health(data_dir, child, pending_restart["version"]):
                    stop_child(child)
                    from hub.store import DataStore
                    store = DataStore(data_dir, data_dir / "no-legacy")
                    settings = store.get_settings()
                    settings.setdefault("aurora", {}).setdefault("network", {}).update(pending_restart["listener"])
                    store.save_settings(settings)
                    (data_dir / "RESTART_RESULT.json").write_bytes(json.dumps({"ok": False, "listener_restored": True}).encode())
                    pending_restart = None
                    continue
                (data_dir / "RESTART_RESULT.json").write_bytes(json.dumps({"ok": True}).encode())
                pending_restart = None
            if update:
                if not wait_for_health(data_dir, child, update["version"]):
                    stop_child(child)
                    rollback(root, data_dir, update["id"])
                    from hub.backup import validate_backup
                    from hub.store import DataStore
                    configuration = data_dir / "updates" / update["id"] / "configuration.zip"
                    if configuration.is_file():
                        files, _ = validate_backup(configuration.read_bytes())
                        DataStore(data_dir, data_dir / "no-legacy").restore(files)
                    (data_dir / "UPDATE_RESULT.json").write_bytes(json.dumps({"ok": False, "rolled_back": True, "version": update["version"]}).encode())
                    update = None
                    continue
                (data_dir / "UPDATE_RESULT.json").write_bytes(json.dumps({"ok": True, "version": update["version"]}).encode())
                update = None
            code = child.wait()
        except KeyboardInterrupt:
            stop_child(child)
            return
        if not request_file.is_file():
            raise SystemExit(code)
        try:
            request = json.loads(request_file.read_bytes())
            if not isinstance(request, dict):
                raise ValueError("Invalid restart request")
        finally:
            request_file.unlink(missing_ok=True)
        identifier = request.get("update")
        if not identifier:
            listener = request.get("previous_listener", {})
            if listener.get("bind") in {"127.0.0.1", "0.0.0.0"} and type(listener.get("port")) is int and 1 <= listener["port"] <= 65535:
                pending_restart = {"listener": listener, "version": request.get("version")}
        if identifier:
            try:
                summary = apply_staged(root, data_dir, identifier)
                update = {"id": identifier, "version": summary["version"]}
            except Exception as error:
                (data_dir / "UPDATE_RESULT.json").write_bytes(json.dumps({"ok": False, "error": str(error)}).encode())
