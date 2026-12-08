"""Authenticated restart and source release staging for the managed launcher."""
from __future__ import annotations

import hashlib
import json
import os
import threading
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path

from flask import abort, current_app, jsonify, request

from hub.aurora_api import legacy, require, rt
from hub.aurora_settings import VERSION
from hub.backup import validate_backup
from hub.core import body
from .updates import MAX_PACKAGE, stage_package, version

REPOSITORY = "sedukindv/WVW"


def read_url(url, limit, headers=None):
    outbound = urllib.request.Request(url, headers={"Accept": "application/vnd.github+json", "User-Agent": "WVW/" + VERSION, **(headers or {})})
    with urllib.request.urlopen(outbound, timeout=12) as response:
        data = response.read(limit + 1)
    if len(data) > limit:
        raise ValueError("Превышен размер ответа сервера обновлений")
    return data


def register_system(app, runtime, bp):
    restarting = threading.Event()

    def schedule_restart(update=None):
        if not app.config.get("WVW_MANAGED_LAUNCHER"):
            raise ValueError("Для перезапуска и установки запустите WVW через python app.py")
        if restarting.is_set():
            abort(409, description="Перезапуск уже выполняется")
        restarting.set()
        data_dir = runtime.store.base_dir
        def finish():
            time.sleep(1)
            try:
                path = data_dir / ".wvw-restart.json"
                temporary = path.with_suffix(".tmp")
                listener = {"bind": app.config.get("WVW_ACTIVE_HOST"), "port": app.config.get("WVW_ACTIVE_PORT")}
                temporary.write_bytes(json.dumps({"update": update, "previous_listener": listener, "version": VERSION}).encode())
                os.replace(temporary, path)
            except Exception as error:
                runtime.store.audit("system", "server.restart_failed", {"error_type": type(error).__name__})
                restarting.clear()
                return
            # A failed cleanup must still return ownership to the launcher.
            for key, method in (("wvw_recording", "close"), ("wvw_events", "close"), ("vwshub_media", "stop_all")):
                service = app.extensions.get(key)
                if service:
                    try:
                        getattr(service, method)()
                    except Exception as error:
                        runtime.store.audit("system", "server.cleanup_failed", {"service": key, "error_type": type(error).__name__})
            os._exit(0)
        threading.Thread(target=finish, daemon=True, name="wvw-restart").start()

    if app.config.get("WVW_MANAGED_LAUNCHER"):
        app.config["RESTART_COMMAND"] = ["managed-wvw-launcher"]
        def restart():
            require("settings_manage")
            if body().get("confirm") is not True:
                raise ValueError("Подтвердите перезапуск")
            schedule_restart()
            return jsonify(ok=True), 202
        app.view_functions["restart"] = restart

    def update_check():
        require("settings_manage")
        try:
            release = json.loads(read_url(f"https://api.github.com/repos/{REPOSITORY}/releases/latest", 1024 * 1024))
            tag = release.get("tag_name", "")
            release_version = version(tag)
            package_name = "WVW-" + tag.removeprefix("v") + ".zip"
            asset = next((item for item in release.get("assets", []) if item.get("name") == package_name), None)
            digest = next((item for item in release.get("assets", []) if item.get("name") == package_name.removesuffix(".zip") + ".sha256.txt"), None)
            available = release_version > version(VERSION)
            prepared = {"tag": tag, "asset": asset, "digest": digest}
            app.extensions["wvw_latest_release"] = prepared
            now = datetime.now(timezone.utc).isoformat()
            notes = str(release.get("body") or "")[:20000]
            with runtime.store.lock:
                stored = runtime.settings()
                stored.setdefault("aurora", {})["update"] = {"channel": "stable", "last_check": now, "latest": tag, "notes": notes}
                runtime.store.save_settings(stored)
            return jsonify(checked=True, current=VERSION, latest=tag, available=available,
                installable=bool(available and asset and digest and app.config.get("WVW_MANAGED_LAUNCHER")),
                notes=notes, message="Доступна новая версия" if available else "Новых публичных выпусков для этой установки нет")
        except (OSError, ValueError, StopIteration, urllib.error.HTTPError) as error:
            runtime.audit("update.check_failed", {"error_type": type(error).__name__})
            return jsonify(checked=False, available=False, current=VERSION,
                message="Проверка выпусков GitHub не завершилась. Проверьте доступ к серверу обновлений."), 502

    app.extensions["wvw_update_check"] = update_check

    def save_upload(raw):
        if not raw or len(raw) > MAX_PACKAGE:
            raise ValueError("Выберите ZIP обновления до 64 МБ")
        folder = runtime.store.base_dir / "updates"
        folder.mkdir(exist_ok=True)
        temporary = folder / ("upload-" + uuid.uuid4().hex + ".zip")
        try:
            temporary.write_bytes(raw)
            identifier, summary = stage_package(temporary, runtime.store.base_dir)
            summary["id"] = identifier
            summary["apply_available"] = bool(app.config.get("WVW_MANAGED_LAUNCHER"))
            return summary
        finally:
            temporary.unlink(missing_ok=True)

    @bp.post("/updates/inspect")
    def inspect():
        require("settings_manage")
        return jsonify(save_upload(request.get_data(cache=False)))

    @bp.post("/updates/download")
    def download():
        require("settings_manage")
        release = app.extensions.get("wvw_latest_release")
        if not release or not release["asset"] or not release["digest"]:
            raise ValueError("Сначала проверьте наличие выпуска с ZIP и SHA-256")
        prefix = f"https://github.com/{REPOSITORY}/releases/download/{release['tag']}/"
        urls = [release[key].get("browser_download_url", "") for key in ("asset", "digest")]
        if any(not url.startswith(prefix) for url in urls):
            raise ValueError("Некорректный адрес выпуска")
        raw = read_url(urls[0], MAX_PACKAGE, {"Accept": "application/octet-stream"})
        expected = read_url(urls[1], 2048, {"Accept": "text/plain"}).decode().split()[0].lower()
        if hashlib.sha256(raw).hexdigest() != expected:
            raise ValueError("Контрольная сумма выпуска не совпала")
        return jsonify(save_upload(raw))

    @bp.post("/updates/<identifier>/apply")
    def apply(identifier):
        require("settings_manage")
        data = body()
        if data.get("confirm") is not True:
            raise ValueError("Подтвердите обновление")
        if not identifier.isalnum() or len(identifier) != 32:
            raise ValueError("Некорректный ID обновления")
        folder = runtime.store.base_dir / "updates" / identifier
        inspection = json.loads((folder / "inspection.json").read_bytes()) if (folder / "inspection.json").is_file() else None
        if not inspection or data.get("sha256") != inspection["sha256"]:
            raise ValueError("Пакет изменился после проверки")
        root = Path(__file__).resolve().parents[1]
        if not os.access(root, os.W_OK):
            raise ValueError("Службе WVW нужны права записи в каталог приложения")
        _, response = legacy("/api/backup")
        response.direct_passthrough = False
        raw = response.get_data()
        validate_backup(raw)
        (folder / "configuration.zip").write_bytes(raw)
        runtime.audit("update.apply", {"version": inspection["version"], "sha256": inspection["sha256"]})
        schedule_restart(identifier)
        return jsonify(ok=True, version=inspection["version"]), 202
