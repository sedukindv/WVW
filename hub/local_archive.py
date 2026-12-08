"""Local recording controls and archive endpoints, using the same camera ACL."""
from __future__ import annotations
import json
import subprocess
import tempfile
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from .localization import resolve_timezone

from flask import Blueprint, Response, abort, current_app, jsonify, request, send_file, session, stream_with_context

from . import aurora_settings as settings
from .aurora_api import require, rt, scopes
from .core import body
from .recording import RecordingError, register_recording


def service():
    return current_app.extensions["wvw_recording"]


def camera(export=False):
    user = require("archive_export" if export else "archive_view")
    cid = str(request.args.get("cam_id") or request.args.get("channel_id") or "")
    if not rt().can_access_camera(user, cid):
        abort(403)
    return user, rt().get_camera(cid)


def zone():
    name = request.args.get("tz") or (rt().current_user() or {}).get("timezone") or settings.get("general")["timezone"]
    try:
        return resolve_timezone(name)
    except (ValueError, KeyError):
        raise ValueError("Неизвестный часовой пояс") from None


def parse_time(value):
    try:
        date = datetime.fromisoformat(str(value))
        if date.tzinfo is None:
            date = date.replace(tzinfo=zone())
        return date.timestamp()
    except (ValueError, OverflowError):
        raise ValueError("Некорректная дата архива") from None


def local_time(value):
    return datetime.fromtimestamp(value, zone()).strftime("%Y-%m-%d %H:%M:%S")


def public_record(row):
    c = rt().get_camera(row["channel_id"]) or {}
    return {"id": row["id"], "channel_id": row["channel_id"], "channel_name": c.get("name", ""), "kind": "wvw",
        "start_at": datetime.fromtimestamp(row["start"], timezone.utc).isoformat(),
        "end_at": datetime.fromtimestamp(row["start"] + row["duration"], timezone.utc).isoformat(),
        "duration": row["duration"], "size": row["size"], "status": "ready"}


def register_local_archive(app, runtime, bp):
    recorder = register_recording(app, runtime)
    local = Blueprint("local_archive", __name__, url_prefix="/api/local-archive")
    active = {}
    cancelled = {}
    active_lock = threading.RLock()
    capacity = threading.BoundedSemaphore(max(1, int(runtime.settings()["resources"].get("max_archive_streams", 4))))

    @app.errorhandler(RecordingError)
    def recording_error(exc):
        return jsonify(error=str(exc)), 409

    @bp.get("/record/status")
    def status():
        user = require("manual_record")
        allowed = {c["id"] for c in runtime.visible_devices(user)}
        cfg=settings.get("recording")
        cfg['channels']=[cid for cid in cfg['channels'] if cid in allowed]
        return jsonify(settings=cfg,
            usage=recorder.usage(), active=[r for r in recorder.status() if r["channel_id"] in allowed],
            database=[public_record(r) for r in reversed(recorder.rows()) if r["channel_id"] in allowed][:100],
            errors={key: value for key, value in recorder.errors.items() if key in allowed},
            can_configure=user["role"] == "admin")

    @bp.post("/record/settings")
    def configure():
        require("settings_manage")
        data = body()
        known = {c["id"] for c in runtime.store.get_devices()}
        if not isinstance(data.get("channels", []), list) or set(data.get("channels", [])) - known:
            raise ValueError("Выбран неизвестный канал")
        value = settings.save("recording", data)
        # A disabled schedule stops its automatic writers; manual recording is
        # independent and can still be stopped by its owner.
        for identifier, worker in list(recorder.workers.items()):
            if worker["owner"] == "system" and (not value["enabled"] or identifier not in value["channels"]):
                recorder.stop(identifier)
        return jsonify(settings=value)

    @bp.post("/record/start")
    def start():
        user = require("manual_record")
        identifiers = body().get("channel_ids", [])
        if not isinstance(identifiers, list) or not identifiers or len(identifiers) > 512 or any(not isinstance(i, str) for i in identifiers):
            raise ValueError("Выберите каналы записи")
        # Validate the entire request before opening any stream.
        if any(not runtime.can_access_camera(user, i) for i in identifiers):
            abort(403)
        started, failed = [], []
        for identifier in dict.fromkeys(identifiers):
            try:
                recorder.start(runtime.get_camera(identifier), user["username"])
                started.append(identifier)
            except RecordingError as exc:
                failed.append({"channel_id": identifier, "error": str(exc)})
        runtime.audit("recording.started", {"channels": started, "failed": len(failed)})
        return jsonify(started=started, failed=failed)

    @bp.post("/record/stop")
    def stop():
        user = require("manual_record")
        ids = body().get("channel_ids")
        if ids is not None and (not isinstance(ids, list) or len(ids) > 512 or any(not isinstance(i, str) for i in ids)):
            raise ValueError("Некорректные каналы записи")
        if user["role"] == "admin":
            cfg = settings.get("recording")
            if ids is None:
                settings.save("recording", {"enabled": False})
            else:
                settings.save("recording", {"channels": [cid for cid in cfg["channels"] if cid not in ids]})
        for identifier, worker in list(recorder.workers.items()):
            if ids is not None and identifier not in ids:
                continue
            if user["role"] == "admin" or worker["owner"] == user["username"]:
                recorder.stop(identifier)
        runtime.audit("recording.stopped")
        return jsonify(ok=True)

    @bp.get("/recordings/<identifier>/file")
    def recording_file(identifier):
        row = recorder.get(identifier)
        if not row:
            abort(404)
        user = require("archive_export" if request.args.get("download") == "1" else "archive_view")
        if not runtime.can_access_camera(user, row["channel_id"]):
            abort(403)
        path = recorder.path(row["path"])
        if not path.is_file():
            abort(404)
        response = send_file(path, mimetype="video/mp4", as_attachment=request.args.get("download") == "1",
            download_name="WVW-" + identifier + ".mp4", conditional=True)
        response.headers["Cache-Control"] = "private, no-store"
        return response

    @local.get("/recordings")
    def recordings():
        _, cam = camera()
        start, end = parse_time(request.args.get("start")), parse_time(request.args.get("end"))
        if not 0 < end - start <= 180*86400:
            raise ValueError("Период архива: до 180 дней")
        rows = recorder.rows(cam["id"], start, end)
        return jsonify([{"FileName": r["id"], "BeginTime": local_time(r["start"]),
            "EndTime": local_time(r["start"] + r["duration"]), "FileLength": r["size"], "Channel": cam.get("channel", 0)}
            for r in rows if recorder.path(r["path"]).is_file()])

    @local.get("/archive/capabilities")
    def capabilities():
        _, cam = camera()
        audio = any(r["audio"] for r in recorder.rows(cam["id"], limit=100))
        return jsonify(audio={"enabled": audio, "supported": audio, "reason": "Нет аудио в записях WVW" if not audio else ""})

    def playback_key(play_id):
        if not isinstance(play_id, str) or len(play_id) != 32 or any(c not in "0123456789abcdef" for c in play_id):
            return None
        token = session.get("csrf_token")
        return (token, play_id) if token else None

    def terminate(process):
        if process and process.poll() is None:
            try:
                process.terminate()
            except ProcessLookupError:
                pass

    @local.post("/archive/stop")
    def stop_playback():
        require("archive_view")
        key = playback_key(body().get("play_id"))
        if key is None:
            return jsonify(ok=True)
        with active_lock:
            now = time.monotonic()
            while cancelled and (next(iter(cancelled.values())) < now - 60 or len(cancelled) >= 4096):
                cancelled.pop(next(iter(cancelled)))
            cancelled.pop(key, None)
            cancelled[key] = now
            terminate(active.get(key))
        return jsonify(ok=True)

    @local.get("/playback")
    @local.get("/download")
    @local.get("/archive/audio")
    def playback():
        download = request.path.endswith("/download")
        audio = request.path.endswith("/archive/audio")
        output_format=request.args.get('format',settings.get('general')['archive_format']) if download else 'mp4'
        if output_format not in {'mp4','mkv','avi','original'}:raise ValueError('Неизвестный формат экспорта')
        user, cam = camera(export=download)
        start, end = parse_time(request.args.get("start")), parse_time(request.args.get("end"))
        if not 0 < end-start <= 48*3600:
            raise ValueError("Фрагмент: от одной секунды до 48 часов")
        rows = recorder.rows(cam["id"], start, end)
        exact = request.args.get("path")
        if exact:
            rows = [r for r in rows if r["id"] == exact]
        if not rows:
            abort(404, description="В выбранном периоде нет записей WVW")
        if any(not recorder.path(r["path"]).is_file() for r in rows):
            abort(404, description="Запись удалена по сроку хранения")
        if audio and not any(r["audio"] for r in rows):
            abort(409, description="В записи нет аудио")
        if output_format=='original' and (len({r['codec'] for r in rows})!=1 or rows[0]['codec'] not in {'h264','hevc'}):
            abort(415,description='Оригинальный экспорт требует одинаковый H.264/H.265 во всех файлах')
        extension='h265' if output_format=='original' and rows[0]['codec']=='hevc' else 'h264' if output_format=='original' else output_format
        mime={'mp4':'video/mp4','mkv':'video/x-matroska','avi':'video/x-msvideo','h264':'video/h264','h265':'video/h265'}[extension]
        binary = recorder.binary("ffmpeg")
        if not binary:
            abort(503, description="FFmpeg не установлен")
        from wvw.encoding import check_resource_budget
        check_resource_budget()
        if not capacity.acquire(blocking=False):
            abort(429, description="Достигнут лимит одновременных операций архива")
        work = recorder.root / ("export-" + uuid.uuid4().hex)
        key = None if download else playback_key(request.args.get("play_id"))
        process = None
        stderr = None
        lease = recorder.pinned(rows)
        cleanup_lock = threading.Lock()
        pinned = cleaned = False

        def cleanup():
            nonlocal cleaned
            with cleanup_lock:
                if cleaned:
                    return
                cleaned = True
            try:
                if process:
                    terminate(process)
                    try:
                        process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=5)
            finally:
                if process and process.stdout:
                    process.stdout.close()
                if stderr:
                    stderr.close()
                with active_lock:
                    if key is not None and active.get(key) is process:
                        active.pop(key, None)
                try:
                    if work.exists():
                        for file in work.iterdir():
                            file.unlink()
                        work.rmdir()
                finally:
                    if pinned:
                        lease.__exit__(None, None, None)
                    capacity.release()

        try:
            lease.__enter__()
            pinned = True
            work.mkdir()
            manifest = work / "clip.ffconcat"
            lines = ["ffconcat version 1.0"]
            for row in rows:
                path = recorder.path(row["path"]).as_posix().replace("'", "'\\''")
                begin = max(0, start-row["start"])
                finish = min(row["duration"], end-row["start"])
                offset=row.get('offset',0)
                lines += [f"file '{path}'", f"inpoint {begin+offset:.6f}", f"outpoint {finish+offset:.6f}"]
            manifest.write_bytes(("\n".join(lines)+"\n").encode("utf-8"))
            command = [binary, "-hide_banner", "-nostdin", "-loglevel", "error", "-copyts",
                "-segment_time_metadata", "1", "-safe", "0", "-f", "concat", "-i", str(manifest)]
            if audio:
                command += ["-vn", "-af", "aselect=concatdec_select,asetpts=PTS-STARTPTS", "-c:a", "pcm_s16le", "-f", "wav", "pipe:1"]
            elif output_format=='original':
                command += ['-map','0:v:0','-an','-c:v','copy','-f','hevc' if extension=='h265' else 'h264','pipe:1']
            else:
                command += ["-map", "0:v:0", "-vsync", "0", "-vf", "select=concatdec_select,setpts=PTS-STARTPTS"]
                if download and all(r['audio'] for r in rows):
                    command += ['-map','0:a:0','-af','aselect=concatdec_select,asetpts=PTS-STARTPTS','-c:a','pcm_s16le' if output_format=='avi' else 'aac']
                else:command += ['-an']
                if output_format=='avi':command += ['-c:v','mpeg4','-q:v','4']
                else:
                    from wvw.encoding import video_encoder
                    command += video_encoder(binary)
                command += ['-pix_fmt','yuv420p','-threads',str(settings.get('media')['threads'])]
                command += ['-t',str(end-start)]
                if output_format=='mp4':command += ['-movflags','+frag_keyframe+empty_moov+default_base_moof']
                command += ['-f','matroska' if output_format=='mkv' else output_format,'pipe:1']
            stderr = (work / "ffmpeg.log").open("wb")
            with active_lock:
                if key is not None and time.monotonic() - cancelled.get(key, -float("inf")) <= 60:
                    abort(409, description="Воспроизведение отменено")
                process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=stderr,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                if key is not None:
                    terminate(active.get(key))
                    active[key] = process
            first = process.stdout.read1(65536)
            if not first:
                process.wait(timeout=10)
                abort(502, description="Не удалось прочитать файл архива")
        except BaseException:
            cleanup()
            raise

        username, cid = user["username"], cam["id"]

        @stream_with_context
        def chunks():
            try:
                yield first
                checked = 0
                while True:
                    if time.monotonic()-checked > 1:
                        current = runtime.user_catalog().get(username)
                        if not current or not runtime.can_access_camera(current, cid) or not runtime.can_access_archive(current) or download and not runtime.can_export_archive(current):
                            if download:
                                raise RuntimeError("Доступ к фрагменту отозван")
                            return
                        checked = time.monotonic()
                    chunk = process.stdout.read1(65536)
                    if not chunk:
                        break
                    yield chunk
                if download and process.wait(timeout=10) != 0:
                    raise RuntimeError("Передача фрагмента не завершена")
            finally:
                cleanup()

        headers = {"Cache-Control": "no-store", "X-Accel-Buffering": "no"}
        if download:
            headers["Content-Disposition"] = f'attachment; filename="WVW-archive.{extension}"'
        response = Response(chunks(), mimetype="audio/wav" if audio else mime, headers=headers)
        response.call_on_close(cleanup)
        return response

    app.register_blueprint(local)
