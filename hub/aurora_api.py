"""Aurora UI contracts over the stable catalog, authentication and hardware API.

No second catalog or authentication system is maintained. Internal calls execute
the original Flask routes with the same signed session and their normal guards.
"""
from __future__ import annotations

import copy
import ipaddress
import json
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote, urlencode

from flask import Blueprint, abort, current_app, g, jsonify, request, send_from_directory, session
from werkzeug.test import EnvironBuilder
from flask.ctx import RequestContext

from . import access, aurora_settings as settings
from .core import body, csrf_token, text
from .workspace import commit_catalog, icon_name, inventory_public, spaces_public, uid

SCOPES = {
    "live_view": {"ru": "Просмотр", "en": "Live view"},
    "walls_edit": {"ru": "Редактирование видеостен", "en": "Edit walls"},
    "archive_view": {"ru": "Просмотр архива", "en": "View archive"},
    "archive_export": {"ru": "Скачивание архива", "en": "Export archive"},
    "manual_record": {"ru": "Запись на сервер", "en": "Server recording"},
    "events_view": {"ru": "События и тревоги", "en": "Events and alarms"},
    "devices_manage": {"ru": "Управление устройствами (администратор)", "en": "Device management (administrator)"},
    "users_manage": {"ru": "Управление пользователями (администратор)", "en": "Manage users (administrator)"},
    "logs_view": {"ru": "Просмотр журнала", "en": "View log"},
    "settings_manage": {"ru": "Настройки (администратор)", "en": "Settings (administrator)"},
    "edit_spaces": {"ru": "Редактирование пространств", "en": "Edit spaces"},
    "create_devices": {"ru": "Добавление устройств", "en": "Add devices"},
}


def rt():
    return current_app.extensions["vwshub"]


def scopes(user):
    if not user:
        return {key: False for key in SCOPES}
    admin = user.get("role") == "admin"
    f = access.features(user)
    extra = user.get("aurora_scopes", {})
    return {"live_view": f["live"], "archive_view": f["archive_view"],
            "archive_export": f["archive_export"], "walls_edit": admin or extra.get("walls_edit", True),
            "manual_record": admin or extra.get("manual_record", False),
            "events_view": admin or extra.get("events_view", False),
            "devices_manage": admin, "users_manage": admin, "logs_view": admin or extra.get("logs_view", False),
            "settings_manage": admin, "edit_spaces": f["edit_spaces"],
            "create_devices": f["create_devices"]}


def user_public(user):
    if not user:
        return None
    return {"id": user["username"], "username": user["username"],
            "display_name": user.get("alias") or user["username"],
            "avatar": user.get("avatar", ""), "role": "admin" if user["role"] == "admin" else "user",
            "enabled": user.get("active", True), "theme": user.get("theme", "auto"),
            "language": user.get("language", "ru"), "timezone": user.get("timezone", ""),
            "scopes": scopes(user), "can_edit": access.editor(user),
            "grants": [{"kind": kind[:-1] if kind != "channels" else "channel", "target_id": key, "level": level}
                       for kind, values in access.grants(user).items() for key, level in values.items()]}


def require(scope=None):
    user = rt().current_user()
    if not user:
        abort(401)
    if scope and not scopes(user).get(scope):
        abort(403)
    return user


def legacy(path, method="GET", data=None, *, form=None):
    """Dispatch a canonical endpoint, preserving session, origin and ACL checks."""
    app = current_app._get_current_object()
    headers = {key: value for key, value in request.headers if key.lower() not in {"content-length", "content-type"}}
    builder = EnvironBuilder(path=path, method=method, base_url=request.host_url,
                             headers=headers, json=data if form is None and data is not None else None, data=form,
                             environ_overrides={"REMOTE_ADDR": request.remote_addr or "127.0.0.1"})
    context = RequestContext(app, builder.get_environ(), session=session._get_current_object())
    try:
        with context:
            response = app.full_dispatch_request()
            if response.status_code >= 400:
                abort(response)
            return response.get_json(silent=True), response
    finally:
        builder.close()


def _device(identifier):
    user = require()
    item = next((d for d in inventory_public(rt(), user) if d["id"] == identifier), None)
    if not item:
        abort(404)
    return item


def _device_public(item):
    raw = next((d for d in rt().store.get_recorders() if d["id"] == item["id"]), {})
    connection = item.get("connection", {})
    mode = item.get("connection_mode") or item.get("protocol", "dvrip")
    status = raw.get("status", "unknown")
    meta = raw.get("aurora", {})
    result = {"id": item["id"], "name": item["name"], "kind": "nvr" if item["kind"] == "recorder" else "camera",
              "protocol": mode, "host": item["ip"], "port": item["port"],
              "rtsp_port": connection.get("rtsp_port", 554), "username": connection.get("username", ""),
              "has_password": item.get("has_password", False), "can_edit": item.get("can_edit", False),
              "enabled": meta.get("enabled", True), "hidden": meta.get("hidden", False),
              "events_enabled": meta.get("events_enabled", False), "model": meta.get("model", ""),
              "vendor": meta.get("vendor", ""), "status": status,
              "last_check": meta.get("last_check"), "capabilities": meta.get("capabilities", {}),
              "health": meta.get("health", {}),
              "web_url": "http://" + ("[" + item["ip"] + "]" if ":" in item["ip"] else item["ip"]) + "/"}
    channels = []
    for c in item["channels"]:
        hidden = bool(c.get("is_hidden") or result["hidden"] or not result["enabled"])
        channels.append({"id": c["id"], "device_id": item["id"], "number": int(c.get("channel", 0)) + 1,
                         "name": c["name"], "hidden": hidden, "channel_hidden": bool(c.get("is_hidden")), "enabled": c.get("enabled", True),
                         "can_edit": c.get("can_edit", False), "can_manage": c.get("can_manage", False),
                         "main_path": c.get("rtsp_path", ""), "sub_path": c.get("rtsp_sub_path", ""),
                         "status": c.get("status", "unknown"), "audio": c.get("audio_enabled", False),
                         "archive_supported": c.get("archive_supported", False), "events_enabled": c.get("events_enabled", True)})
    result["channels"] = channels
    return result


def catalog():
    return [_device_public(d) for d in inventory_public(rt(), require())]


def _user_payload(data):
    result = {k: data[k] for k in ("username", "password", "theme", "language", "timezone", "avatar") if k in data}
    if "display_name" in data:
        result["alias"] = data["display_name"]
    if "role" in data:
        result["role"] = "viewer" if data["role"] == "user" else data["role"]
    if "enabled" in data:
        result["active"] = data["enabled"]
    if "grants" in data:
        values = data["grants"]
        if not isinstance(values, list) or len(values) > 4096:
            raise ValueError("Некорректные области доступа")
        kinds = {"space": "spaces", "zone": "zones", "channel": "channels", "device": "devices"}
        result["grants"] = {k: {} for k in access.KINDS}
        for grant in values:
            if not isinstance(grant, dict) or grant.get("kind") not in kinds or grant.get("level") not in {"read", "edit"}:
                raise ValueError("Права объекта: просмотр или редактирование")
            result["grants"][kinds[grant["kind"]]][str(grant.get("target_id", ""))] = grant["level"]
    if "scopes" in data:
        s = data["scopes"]
        if not isinstance(s, dict) or set(s) - set(SCOPES) or any(type(v) is not bool for v in s.values()):
            raise ValueError("Некорректные разрешения")
        result["permissions"] = {k: s[v] for k, v in {"live": "live_view", "archive_view": "archive_view",
            "archive_export": "archive_export", "edit_spaces": "edit_spaces", "create_devices": "create_devices"}.items() if v in s}
        result["aurora_scopes"] = {k: s[k] for k in ("walls_edit", "manual_record", "events_view", "logs_view") if k in s}
    return result


def _save_device(data, identifier=None):
    old = _device(identifier) if identifier else None
    if old and not old["can_edit"]:
        abort(403)
    if not old and not access.features(require())["create_devices"]:
        abort(403)
    protocol = data.get("protocol", (old or {}).get("connection_mode", (old or {}).get("protocol", "dvrip")))
    if protocol not in {"dvrip", "onvif", "rtsp"}:
        raise ValueError("Неизвестный протокол")
    if "kind" in data and data["kind"] not in {"nvr", "camera"}:
        raise ValueError("Неизвестный тип устройства")
    metadata = {}
    for key in ("model", "vendor"):
        if key in data:
            metadata[key] = text(data[key], key, 100)
    for key in ("hidden", "enabled", "events_enabled"):
        if key in data:
            if type(data[key]) is not bool:
                raise ValueError("Ожидается логическое значение")
            metadata[key] = data[key]
    channels = data.get("channels", [])
    if not isinstance(channels, list) or len(channels) > 512 or any(not isinstance(c, dict) for c in channels):
        raise ValueError("Некорректные каналы")
    connection = {**(old or {}).get("connection", {})}
    fields = {"host": "ip", "port": "port", "rtsp_port": "rtsp_port", "username": "username", "password": "password"}
    connection.update({v: data[k] for k, v in fields.items() if k in data})
    connection["protocol"] = "dvrip" if protocol == "dvrip" else "onvif"
    initial = (channels or [{}])[0]
    if "main_path" in initial:
        connection["rtsp_path"] = initial["main_path"]
    payload = {"name": data.get("name", (old or {}).get("name")), "kind": "recorder" if data.get("kind", "nvr" if old and old["kind"] == "recorder" else "camera") == "nvr" else "camera",
               "connection": connection, "connection_mode": protocol}
    if identifier:
        payload["id"] = identifier
    if not identifier and payload["kind"] == "recorder":
        if data.get("probe_token"):
            payload.update(probe_token=data["probe_token"], selected=data.get("selected"))
        else:
            probe, _ = legacy("/api/inventory/probe", "POST", payload)
            payload.update(probe_token=probe["probe_token"], selected=[{"source_key": c["source_key"], "name": c["name"]} for c in probe["channels"]])
    result, _ = legacy("/api/inventory", "POST", payload)
    identifier = result["id"]
    with rt().store.lock:
        devices = rt().store.get_recorders()
        target = next(d for d in devices if d["id"] == identifier)
        target.setdefault("aurora", {}).update(metadata)
        rt().store.save_recorders(devices)
    return _device_public(_device(identifier))


def check_listener_change(app, data):
    if not app.config.get("NETWORK_UI_MANAGED"):
        return
    import socket

    network = settings._validate("network", {**settings.get("network"), **data})
    port = network["port"]
    if port == app.config.get("WVW_ACTIVE_PORT"):
        return
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.bind((network["bind"], port))
    except OSError:
        raise ValueError(f"Сервер не может занять порт {port}. Выберите свободный порт.") from None


def register_aurora(app, runtime):
    bp = Blueprint("aurora", __name__, url_prefix="/api/aurora")
    from datetime import timedelta
    with app.app_context():
        app.config["PERMANENT_SESSION_LIFETIME"]=timedelta(hours=settings.get("general")["session_hours"])

    @bp.get("/bootstrap")
    def bootstrap():
        data = settings.public()
        data.update(user=user_public(runtime.current_user()), setup_required=runtime.first_setup(),
                    events_new=0, server_time=datetime.now(timezone.utc).isoformat())
        return jsonify(data)

    @bp.post("/auth/login")
    def login():
        data, _ = legacy("/login", "POST", body())
        g.pop("vwshub_user", None)
        return jsonify(user=user_public(runtime.current_user()), csrf=data["csrf_token"])

    @bp.post("/auth/logout")
    def logout():
        legacy("/logout", "POST", {})
        g.pop("vwshub_user", None)
        return jsonify(ok=True)

    @bp.get("/auth/me")
    def me():
        return jsonify(user=user_public(require()), csrf=csrf_token())

    @bp.get('/revision')
    def revision():
        return jsonify(revision=runtime.store.revision,user=user_public(require()))

    @bp.post("/setup")
    def setup():
        if request.remote_addr not in {"127.0.0.1", "::1"} and not app.config.get("ALLOW_REMOTE_SETUP", False):
            abort(403, description="Первую настройку выполните локально или через SSH-туннель")
        data = body()
        sections = ("branding", "general", "appearance", "media")
        for section in sections:
            if section not in data:
                continue
            patch = data[section]
            if not isinstance(patch, dict) or set(patch) - set(settings.DEFAULTS[section]):
                raise ValueError("Некорректный раздел первоначальной настройки")
            prepared = settings._validate(section, {**settings.get(section), **patch})
            if section == "general":
                from .core import timezone_preference
                timezone_preference(prepared["timezone"])
            if section == "branding":
                from .store import safe_image
                for key in ("logo", "favicon"):
                    safe_image(prepared[key])
        result, _ = legacy("/setup", "POST", {**data, "alias": data.get("display_name", "")})
        g.pop("vwshub_user", None)
        for section in sections:
            if isinstance(data.get(section), dict):
                settings.save(section, data[section])
        return jsonify(ok=True, user=user_public(runtime.current_user()), csrf=result["csrf_token"])

    @bp.post("/profile")
    def profile():
        data = body()
        if "display_name" in data:
            data["alias"] = data.pop("display_name")
        result, _ = legacy("/api/profile", "POST", data)
        g.pop("vwshub_user", None)
        return jsonify(user=user_public(runtime.current_user()))

    @bp.route("/users", methods=["GET", "POST"])
    @bp.route("/users/<identifier>", methods=["PUT", "DELETE"])
    def users(identifier=None):
        require("users_manage")
        if request.method == "GET":
            return jsonify(items=[user_public(u) for u in runtime.store.get_users()], scopes=SCOPES, roles=["admin", "user"])
        path = "/api/users" + ("/" + quote(identifier, safe="") if identifier else "")
        result, response = legacy(path, request.method, _user_payload(body()) if request.method != "DELETE" else {})
        return jsonify(ok=True), response.status_code

    @bp.route("/devices", methods=["GET", "POST"])
    @bp.route("/devices/<identifier>", methods=["PUT", "DELETE"])
    def devices(identifier=None):
        require()
        if request.method == "GET":
            return jsonify(items=catalog())
        if request.method == "DELETE":
            legacy("/api/inventory/" + identifier, "DELETE", {"confirm": True})
            return jsonify(ok=True)
        return jsonify(device=_save_device(body(), identifier)), 201 if identifier is None else 200

    @bp.post("/devices/probe")
    def probe_device():
        user = require()
        data = body()
        if not access.features(user)["create_devices"]:
            abort(403)
        protocol = data.get("protocol", "dvrip")
        if protocol not in {"dvrip", "onvif"}:
            raise ValueError("Для определения каналов выберите DVRIP или ONVIF")
        fields = {"host": "ip", "port": "port", "rtsp_port": "rtsp_port", "username": "username", "password": "password"}
        connection = {value: data[key] for key, value in fields.items() if key in data}
        connection["protocol"] = protocol
        result, _ = legacy("/api/inventory/probe", "POST", {
            "name": data.get("name"), "kind": "recorder", "connection_mode": protocol, "connection": connection,
        })
        return jsonify(result)

    @bp.post("/users/<identifier>/clone")
    def clone_user(identifier):
        require("users_manage")
        result,response=legacy("/api/users/"+quote(identifier,safe="")+"/clone","POST",_user_payload(body()))
        return jsonify(ok=True),response.status_code

    @bp.route("/channels", methods=["GET"])
    @bp.route("/channels/<identifier>", methods=["PUT", "DELETE"])
    def channels(identifier=None):
        user = require()
        if request.method == "GET":
            return jsonify(items=[c for d in catalog() for c in d["channels"] if not c["hidden"] and c["enabled"]])
        if request.method == "DELETE":
            legacy("/api/inventory/channels/" + identifier, "DELETE", {"confirm": True})
            return jsonify(ok=True)
        data = body()
        camera = runtime.get_camera(identifier)
        if not camera:
            abort(404)
        if not runtime.can_edit_camera(user, identifier):
            abort(403)
        connection_patch = {}
        if any(k in data for k in ("main_path", "sub_path", "enabled", "events_enabled")):
            if not access.manages_source(user, camera):
                abort(403)
            for key in ("main_path", "sub_path"):
                if key in data:
                    value = text(data[key], "Путь RTSP", 2000)
                    if value and (not value.startswith("/") or any(c in value for c in "\r\n")):
                        raise ValueError("Путь RTSP должен начинаться с /")
                    connection_patch["rtsp_path" if key == "main_path" else "rtsp_sub_path"] = value
            if "enabled" in data:
                if type(data["enabled"]) is not bool:
                    raise ValueError("enabled: ожидается логическое значение")
                connection_patch["enabled"] = data["enabled"]
            if "events_enabled" in data:
                if type(data["events_enabled"]) is not bool:
                    raise ValueError("Ожидается логическое значение events_enabled")
                connection_patch["events_enabled"] = data["events_enabled"]
        patch = {k: data[k] for k in ("name",) if k in data}
        if "hidden" in data:
            patch["is_hidden"] = data["hidden"]
        if patch:
            legacy("/api/inventory/channels/" + identifier, "PATCH", patch)
        if connection_patch:
            with runtime.store.lock:
                values = runtime.store.get_devices()
                camera = next(c for c in values if c["id"] == identifier)
                changed = any(camera.get(k) != v for k, v in connection_patch.items())
                camera.update(connection_patch)
                runtime.store.save_devices(values)
            if changed:
                invalidate = app.extensions.get("vwshub_invalidate_camera")
                if invalidate:
                    invalidate(identifier)
        return jsonify(channel=next(c for d in catalog() for c in d["channels"] if c["id"] == identifier))

    @bp.post("/devices/<identifier>/check")
    def check_device(identifier):
        device = _device(identifier)
        if not device["can_edit"]:
            abort(403)
        from .catalog import check_status
        parent = next((d for d in runtime.store.get_recorders() if d['id'] == identifier), None)
        if parent is None:
            abort(404)
        connection = parent.get('connection', {})
        sources = [{**c, **{k:connection[k] for k in ('ip','port','protocol') if k in connection}}
                   for c in runtime.store.get_devices() if c.get('recorder_id') == identifier]
        values, checked = check_status(runtime, app, sources or [{**connection, 'id':identifier, 'name':parent['name']}])
        status = next((s for s in values.values() if s.get('online')), next(iter(values.values()), {}))
        health = {}
        rank = {'unknown':0, 'error':1, 'ok':2}
        for observed in values.values():
            for name, observation in observed.get('services', {}).items():
                level = {'confirmed':'ok','reachable':'ok','unreachable':'error'}.get(observation.get('state'),'unknown')
                if name not in health or rank[level] > rank[health[name]['state']]:
                    health[name] = {'state':level, 'reason':observation.get('evidence','')}
        with runtime.store.lock:
            devices=runtime.store.get_recorders()
            target=next((d for d in devices if d['id']==identifier), None)
            if target is None: abort(404)
            if target.get('connection') != connection: abort(409, description='Подключение изменилось во время проверки')
            target.setdefault('aurora',{}).update(last_check=checked,health=health)
            runtime.store.save_recorders(devices)
        return jsonify(ok=bool(status.get('online')),status=status,health=health,checked_at=checked,
            reason=status.get('reason','Статус не определён'))

    @bp.post('/live/stop')
    def stop_live():
        data=body()
        _,response=legacy('/api/live/stop','POST',{'cam_id':data.get('channel_id'),
            'stream':data.get('profile','main'),'container':data.get('container','ts'),
            **({'consumer':data['consumer']} if data.get('consumer') else {})})
        return response

    @bp.get('/channels/<identifier>/profiles')
    def source_profiles(identifier):
        require('live_view')
        if not runtime.can_access_camera(runtime.current_user(),identifier):abort(403)
        profiles={}
        for name in ('main','sub'):
            result,_=legacy('/api/live/capabilities?'+urlencode({'cam_id':identifier,'stream':name}))
            caps=result.get('live_video',{})
            profiles[name]={'available':caps.get('codec') in ('h264','hevc'),**caps}
        return jsonify(profiles=profiles)

    @bp.post("/devices/<identifier>/probe-channels")
    def probe_existing_channels(identifier):
        device = _device(identifier)
        if not device["can_edit"]:
            abort(403)
        if device["kind"] != "recorder":
            raise ValueError("Поиск дополнительных каналов доступен для регистратора")
        result, _ = legacy("/api/inventory/probe", "POST", {
            "id": identifier, "name": device["name"], "connection": {},
        })
        return jsonify(result)

    @bp.post("/devices/<identifier>/sync-channels")
    def sync_channels(identifier):
        device = _device(identifier)
        if not device["can_edit"]:
            abort(403)
        data = body() if request.is_json else {}
        if data:
            token = data.get("probe_token")
            selected = data.get("selected")
            if not isinstance(token, str) or not token or not isinstance(selected, list) or not selected:
                raise ValueError("Сначала найдите и выберите каналы")
        else:
            probe, _ = legacy("/api/inventory/probe", "POST", {"id": identifier, "name": device["name"], "connection": {}})
            token = probe["probe_token"]
            selected = [{"source_key": c["source_key"], "name": c["name"]} for c in probe["channels"]]
        result, _ = legacy("/api/inventory", "POST", {"id": identifier, "name": device["name"], "connection": {},
            "probe_token": token, "selected": selected})
        return jsonify(ok=True, added=len(result.get("created", [])), channels=_device_public(_device(identifier))["channels"])

    @bp.get("/settings")
    def settings_all():
        require("settings_manage")
        return jsonify(sections=settings.all_settings(), version=settings.VERSION)

    @bp.post("/settings/<section>")
    def settings_save(section):
        require("settings_manage")
        data = body()
        if section == "network":
            check_listener_change(app, data)
        return jsonify(settings=settings.save(section, data))

    @bp.get("/timezones")
    def timezones():
        from zoneinfo import available_timezones
        return jsonify(items=sorted(available_timezones()))

    @bp.post("/images")
    def image_upload():
        if not runtime.first_setup():
            require()
        elif request.remote_addr not in {"127.0.0.1", "::1"}:
            abort(403)
        from .store import safe_image
        value = safe_image(body().get("data_url"))
        if not value:
            raise ValueError("Изображение не передано")
        return jsonify(url=value if runtime.first_setup() else runtime.store.images.persist(value))

    from .aurora_catalog import register_catalog_ui
    register_catalog_ui(bp)
    from .local_archive import register_local_archive
    register_local_archive(app, runtime, bp)
    from .aurora_system import register_system_ui
    register_system_ui(bp)
    from .events import register_events_ui
    register_events_ui(app, runtime, bp)
    from wvw.themes import register_themes
    register_themes(bp)
    from wvw.system import register_system
    register_system(app, runtime, bp)
    from wvw.downloads import register_downloads
    register_downloads(app, runtime, bp)
    app.register_blueprint(bp)
    @app.after_request
    def prune_saved_sources(response):
        if getattr(g,'catalog_start_revision',runtime.store.revision)!=runtime.store.revision:
            from .aurora_catalog import prune_walls
            prune_walls()
        return response
    project = Path(__file__).resolve().parents[1]

    def shell():
        return send_from_directory(project / "ui", "index.html", max_age=0)

    app.view_functions["index"] = shell
    # The SPA handles login/setup using the same signed Flask session.
    original_login = app.view_functions["login"]
    original_setup = app.view_functions["setup"]
    app.view_functions["login"] = lambda: shell() if request.method == "GET" else original_login()
    def setup_view():
        if request.method == "GET":
            return shell()
        if request.remote_addr not in {"127.0.0.1", "::1"} and not app.config.get("ALLOW_REMOTE_SETUP", False):
            abort(403)
        return original_setup()
    app.view_functions["setup"] = setup_view

    @app.get("/aurora-assets/<path:name>", endpoint="aurora_asset")
    def asset(name):
        if name.startswith(settings.VERSION+"/"):
            name=name[len(settings.VERSION)+1:]
        response=send_from_directory(project / "ui", name, max_age=0)
        response.cache_control.no_cache=True
        return response
