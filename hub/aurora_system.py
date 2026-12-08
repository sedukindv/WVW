"""System, audit and backup contracts for Aurora; canonical restore stays atomic."""
from __future__ import annotations
import io
import json
import os
import platform
import re
import shutil
import socket
import time
import uuid
from datetime import datetime, timezone

from flask import Response, abort, current_app, jsonify, request, send_file

from . import aurora_settings as settings
from .aurora_api import require, rt, legacy
from .backup import MAX_BYTES, validate_backup
from .core import body


def info():
    import psutil
    from urllib.parse import urlsplit
    address=urlsplit(request.host_url)
    memory=psutil.virtual_memory()
    disk=psutil.disk_usage(str(rt().store.base_dir))
    recorder = current_app.extensions.get("wvw_recording")
    database_ok = False
    if recorder:
        try:
            with recorder.database() as database:
                database_ok = database.execute("PRAGMA quick_check").fetchone()[0] == "ok"
        except Exception:
            pass
    media = current_app.extensions.get("vwshub_media")
    media_stats = media.stats() if media else {}
    return {"version":settings.VERSION,"platform":platform.system()+" "+platform.release(),"python":platform.python_version(),
        "hostname":socket.gethostname(),"cpu":psutil.cpu_percent(),"cores":psutil.cpu_count(),
        "memory":{"used":memory.used,"total":memory.total,"percent":memory.percent},
        "disk":{"used":disk.used,"total":disk.total,"free":disk.free,"percent":disk.percent},
        "database_ok": database_ok,
        "media": {"available": bool(media), "running": media_stats.get("live_streams", 0), "limit": settings.get("media")["max_live"]},
        "uptime":int(time.monotonic()-rt().started),"bind":{
            "host":current_app.config.get("WVW_ACTIVE_HOST",address.hostname),
            "port":current_app.config.get("WVW_ACTIVE_PORT",address.port or (443 if address.scheme=='https' else 80)),
            "managed":current_app.config.get('NETWORK_UI_MANAGED',False),
            "restart_available":bool(current_app.config.get("RESTART_COMMAND"))},
        "ffmpeg":bool(shutil.which('ffmpeg') or current_app.config.get('FFMPEG')),
        "ffprobe":bool(shutil.which('ffprobe') or current_app.config.get('FFPROBE'))}


def logs_filtered():
    runtime = rt()
    user = runtime.current_user()
    allowed = {camera["id"] for camera in runtime.visible_devices(user)}
    allowed.update(camera.get("recorder_id") for camera in runtime.visible_devices(user))
    rows = []
    with runtime.store.lock:
        for base in (runtime.store.audit_file, runtime.hardware.path):
            for path in [base, *[base.with_name(base.name + f".{index}") for index in (1, 2, 3)]]:
                if not path.is_file():
                    continue
                with path.open(encoding="utf-8") as stream:
                    for line in stream:
                        try:
                            value = json.loads(line)
                        except ValueError:
                            continue
                        if isinstance(value, dict):
                            rows.append(value)
    items = []
    for row in rows:
        action = row.get("action", row.get("event", ""))
        category = action.split(".")[0]
        category = {"recording": "record", "inventory": "devices", "device": "devices", "channel": "devices", "user": "users", "space": "spaces", "server": "system"}.get(category, category)
        detail = row.get("detail", {})
        device = row.get("device", {})
        target = str(detail.get("device_id", detail.get("channel_id", detail.get("id", "")))) if isinstance(detail, dict) else ""
        if not target and isinstance(device, dict):
            target = str(device.get("recorder_id") or device.get("id") or "")
        actor = row.get("actor", "system")
        if user["role"] != "admin" and target not in allowed and actor != user["username"]:
            continue
        detail_result = detail.get("result") if isinstance(detail, dict) else None
        failed = row.get("level") == "error" or detail_result == "failed" or any(word in action for word in ("failed", "error", "rejected", "unreachable"))
        result = "warning" if row.get("level") == "warning" else "error" if failed else "cancelled" if detail_result == "cancelled" else "ok"
        item = {"at": row.get("time", ""), "actor": actor, "action": action, "category": category,
            "result": result, "target": target,
            "detail": json.dumps(detail, ensure_ascii=False) if detail else ""}
        args = request.args
        if any(args.get(key) and item[key] != args[key] for key in ("category", "actor", "result", "target")):
            continue
        if args.get("q") and args["q"].casefold() not in json.dumps(item, ensure_ascii=False).casefold():
            continue
        if args.get("from") and item["at"] < args["from"]:
            continue
        if args.get("to") and item["at"] > args["to"]:
            continue
        items.append(item)
    return sorted(items, key=lambda item: item["at"], reverse=True)


def register_system_ui(bp):
    @bp.get('/channels/<identifier>/health')
    def channel_health(identifier):
        user = require()
        runtime = rt()
        camera = runtime.get_camera(identifier)
        if camera is None:
            abort(404)
        if not runtime.can_access_camera(user, identifier):
            abort(403)
        # Evidence from this exact channel only. Opening the card sends no probes.
        rows = [row for row in runtime.hardware.entries(1000)
                if row.get('detail', {}).get('channel_id', row.get('device', {}).get('id')) == identifier]
        def evidence(events, profile=None):
            row = next((item for item in rows if item.get('event') in events and
                        (profile is None or item.get('detail', {}).get('stream') == profile)), None)
            if row is None:
                return {'state': 'unknown', 'at': None, 'stage': None, 'reason_code': None}
            detail = row.get('detail', {})
            state = 'error' if row.get('level') == 'error' or detail.get('result') == 'failed' else 'warning' if row.get('level') == 'warning' else 'ok'
            if detail.get('result') == 'cancelled': state = 'cancelled'
            return {'state': state, 'at': row.get('time'), 'stage': detail.get('stage'),
                    'reason_code': detail.get('reason_code'), 'event': row.get('event'),
                    'records': detail.get('records')}
        result = {'main': evidence({'live.ready', 'live.failed', 'live.profile_probe'}, 'main'),
                  'sub': evidence({'live.ready', 'live.failed', 'live.profile_probe'}, 'sub')}
        from .aurora_api import scopes
        if scopes(user)['archive_view']:
            result['archive'] = evidence({'archive.list', 'archive.list_failed', 'archive.first_frame', 'archive.failed', 'archive.closed'})
            recorder = current_app.extensions.get('wvw_recording')
            if recorder:
                with recorder.database() as database:
                    local = database.execute('SELECT COUNT(*), MIN(start), MAX(start+duration) FROM recordings WHERE channel_id=?', (identifier,)).fetchone()
                active = next((item for item in recorder.status() if item['channel_id'] == identifier), {})
                result['recording'] = {'segments': local[0], 'start': local[1], 'end': local[2],
                    'active': active.get('recording', False), 'error': bool(recorder.errors.get(identifier))}
        return jsonify(services=result, sampled_at=datetime.now(timezone.utc).isoformat())

    @bp.get('/system')
    def system():
        require('settings_manage')
        return jsonify(info())

    @bp.get('/system/network')
    def network():
        require('settings_manage')
        import psutil
        stats=psutil.net_if_stats()
        interfaces=[]
        for name,addresses in psutil.net_if_addrs().items():
            stat=stats.get(name)
            interfaces.append({'name':name,'operstate':'up' if stat and stat.isup else 'down','mtu':stat.mtu if stat else 0,
                'mac':next((a.address for a in addresses if a.family==psutil.AF_LINK),''),
                'addresses':[{'address':a.address,'netmask':a.netmask} for a in addresses if a.family in (socket.AF_INET,socket.AF_INET6)]})
        return jsonify(interfaces=interfaces,gateway='',dns=[],can_apply=False,
            message='Сетевые интерфейсы сервера доступны для чтения. Адреса ОС настраиваются средствами операционной системы.')

    @bp.get("/system/encoders")
    def encoders():
        require("settings_manage")
        from wvw.encoding import available_encoders
        binary = current_app.config.get("FFMPEG") or shutil.which("ffmpeg")
        return jsonify(encoders=available_encoders(binary))

    @bp.post('/system/restart')
    def restart():
        require('settings_manage')
        _,response=legacy('/api/server/restart','POST',body())
        return response

    @bp.post('/system/update/check')
    def updates():
        require('settings_manage')
        handler = current_app.extensions.get("wvw_update_check")
        if handler:
            return handler()
        # Do not claim that a remote release was checked when no update feed is configured.
        return jsonify(current=settings.VERSION,latest=None,available=False,checked=False,
            message='Автоматический источник обновлений не настроен. Устанавливайте проверенный пакет WVW вручную.')

    @bp.get('/system/diagnostics')
    def diagnostics():
        require('settings_manage')
        recording=current_app.extensions['wvw_recording']
        hardware=rt().hardware.entries(300)
        system_info = info()
        catalog_ok = True
        try:
            rt().store.get_devices()
            rt().store.get_recorders()
        except Exception:
            catalog_ok = False
        return jsonify(system=system_info,checks=[
            {'name':'FFmpeg','state':'ok' if recording.binary('ffmpeg') else 'error','detail':recording.binary('ffmpeg') or 'Не установлен'},
            {'name':'FFprobe','state':'ok' if recording.binary('ffprobe') else 'error','detail':recording.binary('ffprobe') or 'Не установлен'},
            {'name':'Каталог данных','state':'ok' if catalog_ok else 'error','detail':str(rt().store.base_dir)},
            {'name':'Индекс записи SQLite','state':'ok' if system_info['database_ok'] else 'error','detail':'PRAGMA quick_check'},
            {'name':'Запись WVW','state':'warn' if recording.errors else 'ok','detail':str(recording.errors) if recording.errors else 'Сервис готов'},
            {'name':'Оборудование','state':'info','detail':'Данные последней диагностики; сетевой опрос при открытии отчёта не выполняется'}],
            errors=[{'at':r.get('time'),'action':r.get('event'),'target':r.get('device')} for r in hardware if r.get('level')=='error'][:30],
            hardware=hardware,recording={'active':recording.status(),'usage':recording.usage()})

    @bp.post('/system/mediamtx/check')
    def check_mediamtx():
        require('settings_manage')
        media = current_app.extensions.get('vwshub_media')
        if not media:
            return jsonify(ok=False, message='Медиасервис отключён в этом экземпляре')
        from .live_mtx import LiveMediaError
        try:
            media.live_sources.client.health()
            return jsonify(ok=True, message='Control API MediaMTX доступен')
        except LiveMediaError as error:
            return jsonify(ok=False, message=str(error))

    @bp.get('/logs')
    @bp.get('/logs/export')
    def logs():
        require('logs_view')
        items=logs_filtered()
        if request.path.endswith('/export'):
            import csv
            if request.args.get('anonymized') == '1':
                from .journal import anonymized
                items = anonymized(items)
            output = io.StringIO()
            fields = ("at", "actor", "category", "action", "target", "result", "detail")
            writer = csv.writer(output)
            writer.writerow(fields)
            for item in items:
                cells = [str(item.get(key, "")) for key in fields]
                writer.writerow(["'" + value if value.startswith(("=", "+", "-", "@")) else value for value in cells])
            return Response("\ufeff" + output.getvalue(), mimetype="text/csv; charset=utf-8",
                headers={"Content-Disposition": 'attachment; filename="wvw-journal.csv"'})
        try:limit=max(1,min(5000,int(request.args.get('limit',100))));offset=max(0,int(request.args.get('offset',0)))
        except ValueError:raise ValueError('Некорректный диапазон журнала') from None
        total_events = len(items)
        if request.args.get('group') == '1':
            from .journal import group_repetitions
            items = group_repetitions(items)
        return jsonify(items=items[offset:offset+limit],total=len(items),total_events=total_events)

    @bp.post('/logs/clear')
    def clear_logs():
        require('users_manage')
        count=len(rt().store.logs(5000))
        legacy('/api/logs/clear','POST',{'confirm':True,'kind':'audit'})
        legacy('/api/logs/clear','POST',{'confirm':True,'kind':'hardware'})
        return jsonify(removed=count)

    def backups_dir():
        folder=rt().store.base_dir/'backups'
        folder.mkdir(exist_ok=True)
        if folder.resolve().parent != rt().store.base_dir.resolve():
            raise ValueError('Небезопасный каталог копий')
        return folder

    @bp.get('/backups')
    def backups():
        require('settings_manage')
        return jsonify(items=[{'name':p.name,'size':p.stat().st_size,
            'created_at':datetime.fromtimestamp(p.stat().st_mtime,timezone.utc).isoformat()}
            for p in sorted(backups_dir().glob('WVW-*.zip'),reverse=True)])

    @bp.post('/backup')
    def create_backup():
        require('settings_manage')
        _,response=legacy('/api/backup')
        response.direct_passthrough=False
        raw=response.get_data()
        validate_backup(raw)
        name='WVW-'+datetime.now(timezone.utc).strftime('%Y%m%d-%H%M%S')+'-'+uuid.uuid4().hex[:8]+'.zip'
        folder=backups_dir()
        (folder/name).write_bytes(raw)
        # Only application-created files in this exact directory are retained.
        for old in sorted(folder.glob('WVW-*.zip'),reverse=True)[12:]:
            if old.resolve().parent==folder.resolve() and re.fullmatch(r'WVW-\d{8}-\d{6}-[a-f0-9]{8}\.zip',old.name):
                old.unlink()
        return jsonify(name=name)

    @bp.get('/backup/download')
    def download_backup():
        require('settings_manage')
        name=request.args.get('name','')
        if not re.fullmatch(r'WVW-\d{8}-\d{6}-[a-f0-9]{8}\.zip',name):abort(404)
        path=backups_dir()/name
        if not path.is_file() or path.resolve().parent!=backups_dir().resolve():abort(404)
        return send_file(path,as_attachment=True,download_name=name,mimetype='application/zip')

    @bp.post('/backup/restore')
    def restore_backup():
        require('settings_manage')
        raw=request.get_data(cache=False)
        if len(raw)>MAX_BYTES:raise ValueError('Backup: ZIP до 16 МБ')
        _,summary=validate_backup(raw)
        check_backup_digest(summary)
        recording=current_app.extensions['wvw_recording']
        recording.suspended.set()
        try:
            for identifier in list(recording.workers):recording.stop(identifier)
            result,response=legacy('/api/backup/restore','POST',form={'file':(io.BytesIO(raw),'backup.zip'),
                'confirmation':'RESTORE','sha256':summary['sha256']})
        finally:
            recording.suspended.clear()
        return jsonify(ok=True,login_required=True)

    @bp.post('/setup/restore')
    def setup_restore():
        runtime=rt()
        if request.remote_addr not in {'127.0.0.1','::1'}:abort(403)
        if not runtime.first_setup():abort(409,description='Система уже настроена')
        raw=request.get_data(cache=False)
        files,summary=validate_backup(raw)
        check_backup_digest(summary)
        from flask import g,session
        runtime.maintenance=True
        try:
            with runtime.store.lock:
                if not runtime.first_setup():abort(409,description='Первый администратор уже создан')
                runtime.store.images.snapshot('restore','restore-backups')
                runtime.store.restore(files)
                current_app.secret_key=os.getenv('FLASK_SECRET_KEY') or files['.flask_secret'].decode().strip()
                session.clear();g.vwshub_user=None
        finally:
            runtime.maintenance=False
        runtime.store.audit('system','server.setup_restored',{'users':summary['users'],'cameras':summary['cameras']})
        return jsonify(ok=True,login_required=True)

    def check_backup_digest(summary):
        expected = request.headers.get("X-Backup-Sha256")
        if expected and expected != summary["sha256"]:
            abort(409, description="Файл копии изменился после проверки")

    def inspect_backup():
        files, summary = validate_backup(request.get_data(cache=False))
        settings_data = json.loads(files["settings.json"])
        summary["walls"] = len(settings_data.get("aurora_state", {}).get("walls", []))
        summary["zones"] = sum(len(space.get("zones", [])) for space in json.loads(files["groups.json"]))
        return jsonify(summary)

    @bp.post("/backup/inspect")
    def backup_inspect():
        require("settings_manage")
        return inspect_backup()

    @bp.post("/setup/inspect")
    def setup_inspect():
        if request.remote_addr not in {"127.0.0.1", "::1"}:
            abort(403)
        if not rt().first_setup():
            abort(409)
        return inspect_backup()
