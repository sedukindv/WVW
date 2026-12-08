"""Own the dedicated MediaMTX child and the restart-aware WVW launcher."""
from __future__ import annotations
import argparse
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import threading


def configuration(path):
    value = json.loads(Path(path).read_bytes())
    root, data = Path(value["root"]).resolve(), Path(value["data"]).resolve()
    binary = Path(value["mediamtx"]).resolve()
    if not (root / "app.py").is_file() or not binary.is_file() or not (data / "mediamtx.yml").is_file():
        raise ValueError("Installation incomplete. Run the installer again.")
    env = os.environ.copy()
    env.update(WVW_DATA_DIR=str(data), VWSHUB_LIVE_MEDIAMTX_USER="vwshub-api",
        VWSHUB_LIVE_MEDIAMTX_PASSWORD=value["mtx_password"], PYTHONUNBUFFERED="1")
    # Web listener stays in site settings so changing it in the UI still works.
    env.pop("HOST", None)
    env.pop("PORT", None)
    return root, data, binary, env


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", required=True)
    args = parser.parse_args()
    root, data, binary, env = configuration(args.config)
    stopped = threading.Event()
    children = []
    def stop(*_):
        stopped.set()
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        children.append(subprocess.Popen([str(binary), str(data / "mediamtx.yml")], cwd=root, env=env, start_new_session=os.name != "nt"))
        children.append(subprocess.Popen([sys.executable, str(root / "app.py")], cwd=root, env=env, start_new_session=os.name != "nt"))
        while not stopped.wait(.5):
            if any(child.poll() is not None for child in children):
                raise RuntimeError("A WVW component stopped. See the service log.")
    finally:
        # Stop the full child process tree, including nested workers and FFmpeg.
        for child in reversed(children):
            if child.poll() is None:
                if os.name == "nt":
                    # /T also terminates FFmpeg and the nested web worker.
                    subprocess.run(["taskkill", "/PID", str(child.pid), "/T", "/F"], capture_output=True)
                else:
                    os.killpg(child.pid, signal.SIGTERM)
                try:
                    child.wait(timeout=20)
                except subprocess.TimeoutExpired:
                    if os.name == "nt": child.kill()
                    else: os.killpg(child.pid, signal.SIGKILL)
                    child.wait(timeout=5)


if __name__ == "__main__":
    main()
