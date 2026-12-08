"""Live and XMEye archive transport. No default credentials, no recording duplication.

The single authenticated DVRIP/DownloadStart flow preserves XM channel routing.
Only recorder-confirmed files are exposed; all media routes apply group + archive ACL.
"""
from __future__ import annotations
import atexit
import json
import hashlib
import logging
import math
import os
import queue
import re
import shutil
import socket
import struct
import subprocess
import threading
import time
import uuid
from datetime import datetime, timedelta
from pathlib import Path, PurePosixPath
from urllib.parse import quote, urlencode, urlsplit
from types import MethodType

from flask import Blueprint, Response, current_app, jsonify, request, send_from_directory, session, stream_with_context
from .structure import recorder_channel_index
from .access import features
from .failures import failure_details
from .live_mtx import LiveSourceManager, LiveMediaError
from werkzeug.utils import secure_filename
try:
    from dvrip import DVRIPCam as _DVRIPDriver

    class DVRIPCam(_DVRIPDriver):
        def list_local_files(self, startTime, endTime, filetype, channel=0):
            return query_dvrip_pages(self, startTime, endTime, filetype, channel)
except ImportError:
    DVRIPCam = None

log=logging.getLogger('vwshub.media')
OK_CODES={100,150,515}
DVRIP_HEADER=struct.Struct('BB2xII2xHI')
def runtime(): return current_app.extensions['vwshub']
def get_camera(cam_id): return runtime().get_camera(cam_id)
def dec_pwd(value): return runtime().dec_pwd(value)
def resources():
    settings=runtime().settings()
    configured=settings.get('resources',{})
    return {'max_live_streams':int(configured.get('max_live_streams',16)),
            'max_archive_streams':int(configured.get('max_archive_streams',4)),
            'archive_buffer_mb':int(configured.get('archive_buffer_mb',16)),
            'archive_idle_seconds':int(configured.get('archive_idle_seconds',180)),
            'ffmpeg_threads':int(configured.get('ffmpeg_threads',2))}

def live_failure_details(item):
    try:
        with (item["directory"]/"ffmpeg.log").open("rb") as stream:
            stream.seek(0,2); size=stream.tell(); stream.seek(max(0,size-4096))
            return failure_details(output=stream.read(4096).decode(errors="replace"))
    except OSError:
        return failure_details()


def wait_for_live_playlist(item, playlist, timeout=20):
    """Wait for a new playlist while tolerating watchdog process replacement."""
    deadline = time.monotonic() + timeout
    while not playlist.exists() and time.monotonic() < deadline:
        process = item.get('process')
        if process is None or process.poll() is not None:
            break
        time.sleep(.1)
    process = item.get('process')
    return playlist.exists(), process.poll() if process is not None else None

def remember_media_health(rt,cam,**evidence):
    from .store import DataStore
    health=vars(rt).setdefault("device_health",{})
    target=health.setdefault(DataStore.connection_key(cam),{})
    for key,value in evidence.items():
        if key in {"live_audio_sources","archive_sources"}:target.setdefault(key,{}).update(value)
        else:target[key]=value

def hardware_event(rt,event,camera,**details):
    journal=getattr(rt,'hardware',None)
    if journal:journal.record(event,camera,**details)

def build_rtsp_live_url(cam, stream_type="main"):
    stream_type=stream_type.removeprefix("audio-")
    proto = cam.get("protocol", "dvrip")
    ip = cam["ip"]
    user = cam.get("username", "")
    pwd = dec_pwd(cam.get("password", ""))
    user_enc = quote(user, safe="")
    pass_enc = quote(pwd, safe="")
    rtsp_port = int(cam.get("rtsp_port", 554))

    if proto == "dvrip":
        channel = int(cam.get("channel", 0))
        s = 0 if stream_type == "main" else 1
        # Escape query values as well as URL userinfo. Recorder passwords can
        # contain '&', '#', or '%' and must remain one RTSP query parameter.
        return (f"rtsp://{user_enc}:{pass_enc}@{ip}:{rtsp_port}/"
                f"user={quote(user, safe='')}&password={quote(pwd, safe='')}"
                f"&channel={channel + 1}&stream={s}.sdp?real_stream")
    path = (cam.get("rtsp_sub_path") if stream_type == "sub" else None) or cam.get("rtsp_path", "")
    path=path.strip()
    if path and not path.startswith("/"): path = "/" + path
    host=cam.get('rtsp_host') or ip
    if ':' in host:host='['+host+']'
    return f"rtsp://{user_enc}:{pass_enc}@{host}:{rtsp_port}{path}"

def _dvr_send_unlocked(dvr, msg, data=None, wait_response=True):
    """Send one DVRIP command while ``dvr.busy`` is already held.

    python-dvr releases its Condition only on the happy path. A closed peer,
    malformed header, socket exception or wait_response=False therefore leaves
    the Condition locked forever. This implementation keeps the wire format
    but makes every exit path explicit.
    """
    if getattr(dvr, 'socket', None) is None:
        return {'Ret': 101}
    if data is None:
        data = {}
    if isinstance(data, (dict, list, tuple)):
        payload = json.dumps(data, ensure_ascii=False).encode('utf-8')
    elif isinstance(data, str):
        payload = data.encode('utf-8')
    else:
        payload = bytes(data)
    packet = (DVRIP_HEADER.pack(255, 0, int(getattr(dvr, 'session', 0)),
                                int(getattr(dvr, 'packet_count', 0)), int(msg),
                                len(payload) + 2) + payload + b'\x0a\x00')
    dvr.socket_send(packet)
    if not wait_response:
        return None
    header = dvr.socket_recv(20)
    if header is None or len(header) != 20:
        return None
    magic, version, session_id, sequence, message_id, length = DVRIP_HEADER.unpack(header)
    if magic != 255 or length > 64 * 1024 * 1024:
        raise ConnectionError('Некорректный заголовок ответа DVRIP')
    dvr.session = session_id
    raw = dvr.socket_recv(length) if length else b''
    if raw is None or len(raw) != length:
        return None
    dvr.packet_count = int(getattr(dvr, 'packet_count', 0)) + 1
    if not raw:
        return {}
    try:
        return json.loads(raw.rstrip(b'\x00\x0a').decode('utf-8'))
    except (ValueError, UnicodeDecodeError):
        return raw


def _dvr_safe_send(dvr, msg, data=None, wait_response=True):
    if getattr(dvr, '_wvw_closing', None) is not None and dvr._wvw_closing.is_set():
        return {'Ret': 101}
    if getattr(dvr, 'socket', None) is None:
        return {'Ret': 101}
    dvr.busy.acquire()
    try:
        if getattr(dvr, '_wvw_closing', None) is not None and dvr._wvw_closing.is_set():
            return {'Ret': 101}
        try:
            return _dvr_send_unlocked(dvr, msg, data, wait_response)
        except (OSError, ConnectionError, TimeoutError):
            # Let the normal caller handle a missing reply as a failed DVRIP
            # command; importantly, the lock is still released below.
            return None
    finally:
        dvr.busy.release()


def _dvr_schedule_keepalive(dvr):
    lock = getattr(dvr, '_wvw_timer_lock', None)
    if lock is None:
        return
    with lock:
        if dvr._wvw_closing.is_set() or getattr(dvr, 'socket', None) is None:
            return
        old = getattr(dvr, 'alive', None)
        if old is not None and old.is_alive():
            old.cancel()
        delay = max(0.01, min(120.0, float(getattr(dvr, 'alive_time', 20) or 20)))
        timer = threading.Timer(delay, dvr.keep_alive)
        timer.daemon = True
        dvr.alive = timer
        timer.start()


def _dvr_safe_keep_alive(dvr):
    """Send keepalive without waiting behind an active archive transfer."""
    if dvr._wvw_closing.is_set() or getattr(dvr, 'socket', None) is None:
        return
    # Archive streaming intentionally owns this lock for the duration of a
    # DownloadStart response. Keepalive must skip (not block) and retry later.
    if not dvr.busy.acquire(blocking=False):
        _dvr_schedule_keepalive(dvr)
        return
    failed = False
    try:
        if not dvr._wvw_closing.is_set() and getattr(dvr, 'socket', None) is not None:
            reply = _dvr_send_unlocked(
                dvr, getattr(dvr, 'QCODES', {}).get('KeepAlive', 1006),
                {'Name': 'KeepAlive', 'SessionID': '0x%08X' % int(dvr.session)}, True)
            failed = reply is None
    except (OSError, ConnectionError, TimeoutError):
        failed = True
    finally:
        dvr.busy.release()
    if failed:
        _dvr_safe_close(dvr)
    else:
        _dvr_schedule_keepalive(dvr)


def _dvr_safe_close(dvr):
    """Stop and join the keepalive callback before closing its socket."""
    closing = getattr(dvr, '_wvw_closing', None)
    if closing is None:
        closing = threading.Event()
        dvr._wvw_closing = closing
    if closing.is_set():
        return
    closing.set()
    lock = getattr(dvr, '_wvw_timer_lock', None)
    timer = None
    if lock is not None:
        with lock:
            timer = getattr(dvr, 'alive', None)
            if timer is not None:
                try:
                    timer.cancel()
                except Exception:
                    pass
    if timer is not None and timer is not threading.current_thread() and getattr(timer, 'ident', None) is not None:
        # The callback may already have passed Timer.cancel(). Give its bounded
        # socket read (the DVR socket timeout is 10s) time to finish before the
        # descriptor is closed from another thread.
        try:
            timer.join(timeout=max(1.0, min(12.0, float(getattr(dvr, 'timeout', 10) or 10) + 1.0)))
        except RuntimeError:
            pass
    sock = getattr(dvr, 'socket', None)
    if sock is not None:
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            sock.close()
        except OSError:
            pass
    try:
        dvr.socket = None
    except Exception:
        pass
    try:
        dvr.alive = None
    except Exception:
        pass


def _install_dvr_safety(dvr):
    dvr._wvw_closing = threading.Event()
    dvr._wvw_timer_lock = threading.RLock()
    # Instance binding also covers test doubles and every production caller.
    dvr.send = MethodType(_dvr_safe_send, dvr)
    dvr.keep_alive = MethodType(_dvr_safe_keep_alive, dvr)
    dvr.close = MethodType(_dvr_safe_close, dvr)
    return dvr


def open_dvr_connection(cam,password,on_open=None):
    if DVRIPCam is None: raise RuntimeError('Установите DVRIP-зависимость из requirements.txt')
    dvr=_install_dvr_safety(DVRIPCam(cam['ip'],user=cam.get('username',''),password=password,port=int(cam.get('port',34567))))
    sock=None
    try:
        # python-dvr sets its timeout after connect(). Establish the identical TCP
        # transport with a timeout first so an offline host cannot pin a worker.
        if dvr.socket is None:
            sock=socket.socket(socket.AF_INET,socket.SOCK_STREAM);sock.settimeout(10)
            dvr.socket = sock
            dvr.socket_send = sock.sendall
            # TCP can split even a 20-byte login, claim or query response header.
            dvr.socket_recv = lambda size: recv_exact(sock, size, max_idle_timeouts=1)
            dvr.timeout = 10
        if on_open is not None and on_open(dvr) is False:raise ConnectionAbortedError('Сеанс отменён')
        if sock is not None:sock.connect((cam['ip'],int(cam.get('port',34567))))
        if not dvr.login():raise ConnectionError('Регистратор отклонил авторизацию')
        dvr.timeout=10
        try:dvr.socket.settimeout(10)
        except Exception:pass
        return dvr
    except Exception:
        try:dvr.close()
        except Exception:pass
        if sock is not None:
            try:sock.close()
            except Exception:pass
        raise

def dvr_connect(cam):return open_dvr_connection(cam,dec_pwd(cam.get('password','')))

class LiveManager:
    """Shared HLS outputs backed by one private MediaMTX camera ingest.

    Browser consumers own independent leases. FFmpeg processes are shared by
    camera/profile/container and are restarted when HLS output stops advancing,
    even if the FFmpeg PID remains alive.
    """

    LEASE_IDLE_SECONDS = 30
    WATCH_INTERVAL = 5
    STARTUP_GRACE = 20
    OFFLINE_GRACE = 10
    STALL_SECONDS = 25
    MAX_RESTART_DELAY = 60

    def __init__(self, root: Path, source_manager=None):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.streams = {}
        self.stop_event = threading.Event()
        # Production MediaService always supplies the private MediaMTX manager.
        # A None manager is retained only for isolated legacy unit fixtures.
        self.source_manager = source_manager

    def input_url(self, cam, stream="main", namespace="live"):
        profile = stream.removeprefix("audio-")
        source_url = build_rtsp_live_url(cam, profile)
        if self.source_manager is not None:
            return self.source_manager.input_url(cam, profile, source_url, namespace=namespace)
        return source_url

    @staticmethod
    def _terminate(item):
        proc = item.get("process")
        if proc and proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                try: proc.wait(timeout=2)
                except subprocess.TimeoutExpired: pass
        item["process"] = None

    @staticmethod
    def _clear_hls(directory):
        for pattern in ("index.m3u8", "init.mp4", "seg_*.ts", "seg_*.m4s"):
            for path in directory.glob(pattern):
                try: path.unlink()
                except OSError: pass

    @staticmethod
    def _progress_signature(item):
        directory = item["directory"]
        candidates = [directory / "index.m3u8"]
        candidates.extend(directory.glob("seg_*.ts"))
        candidates.extend(directory.glob("seg_*.m4s"))
        newest = 0
        total_size = 0
        for path in candidates:
            try:
                stat = path.stat()
                newest = max(newest, stat.st_mtime_ns)
                total_size += stat.st_size
            except OSError:
                continue
        return (newest, total_size) if newest else None

    def _progressing(self, item, now):
        signature = self._progress_signature(item)
        if signature and signature != item.get("progress_signature"):
            item["progress_signature"] = signature
            item["last_progress"] = now
            item["offline_since"] = None
            item["attempts"] = 0
            item["restart_at"] = 0.0
            item["last_error"] = ""
            return True
        last = item.get("last_progress", item.get("started", now))
        return now - last <= self.STALL_SECONDS

    def _command(self, item):
        cmd = [item["ffmpeg"], "-hide_banner", "-nostdin", "-loglevel", "warning",
               "-threads", str(item["threads"]), "-rtsp_transport", "tcp",
               # -stimeout bounds socket IO so a silently dead RTSP connection
               # exits FFmpeg instead of hanging it until the watchdog fires.
               "-stimeout", "10000000",
               # Recorders may restart their RTSP PTS at GOP boundaries; genpts
               # keeps HLS timestamps monotonic and avoids player stalls.
               "-fflags", "+genpts",
               "-i", item["input_url"]]
        if item["stream"].startswith("audio-"):
            cmd += ["-map", "0:a:0", "-vn", "-c:a", "aac", "-b:a", "96k",
                    "-threads", str(item["threads"])]
        elif item.get("transcode_video"):
            # Compatibility path: HEVC (and H.264 with B-frames) is converted
            # server-side to broadly supported H.264. This is the WVW 0.2.0
            # behavior; it works over plain HTTP and needs no browser HEVC API.
            cmd += ["-map", "0:v:0", "-an", "-c:v", "libx264",
                    "-preset", "veryfast", "-tune", "zerolatency",
                    "-profile:v", "baseline", "-pix_fmt", "yuv420p",
                    "-g", "50", "-keyint_min", "25", "-sc_threshold", "0",
                    "-threads", str(item["threads"])]
        else:
            cmd += ["-map", "0:v:0", "-an", "-c:v", "copy"]
        cmd += ["-f", "hls", "-hls_time", "2", "-hls_list_size", "8",
                "-hls_delete_threshold", "3",
                "-hls_flags", "delete_segments+append_list+omit_endlist+independent_segments"]
        if item["container"] == "fmp4":
            cmd += ["-tag:v", "hvc1", "-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "init.mp4",
                    "-hls_segment_filename", (item["directory"] / "seg_%06d.m4s").as_posix()]
        else:
            cmd += ["-hls_segment_filename", (item["directory"] / "seg_%06d.ts").as_posix()]
        cmd += [(item["directory"] / "index.m3u8").as_posix()]
        return cmd

    def _spawn(self, item, clear=False):
        # MediaMTX can restart (VWSHub update, host reboot) and lose paths that
        # were added through its API. Re-registering the source before every
        # FFmpeg start lets Live recover on its own instead of staying dark
        # until someone reopens the page.
        cam = item.get("cam")
        if cam is not None and self.source_manager is not None:
            try:
                profile = item["stream"].removeprefix("audio-")
                item["input_url"] = self.input_url(cam, profile)
            except Exception as exc:  # noqa: BLE001 - the old path may still work
                item["last_error"] = f"Live-маршрутизатор недоступен ({type(exc).__name__})"
        if clear:
            self._clear_hls(item["directory"])
        cmd = self._command(item)
        try:
            proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                   stderr=item["log_file"], close_fds=True)
        except OSError as exc:
            item["last_error"] = f"Не удалось запустить FFmpeg ({type(exc).__name__})"
            raise RuntimeError(item["last_error"]) from None
        now = time.monotonic()
        item.update(process=proc, started=now, last_progress=now,
                    progress_signature=None, offline_since=None)
        return proc

    def _stop_locked(self, key):
        item = self.streams.pop(key, None)
        if not item: return
        self._terminate(item)
        try: item["log_file"].close()
        except Exception: pass
        shutil.rmtree(item["directory"], ignore_errors=True)

    def stop(self, cam_id, stream, container=None):
        with self.lock:
            for key in list(self.streams):
                if key[:2] == (cam_id, stream) and (container is None or key[2] == container):
                    self._stop_locked(key)

    def release(self, cam_id, stream, consumer, container="ts"):
        """Release only this browser lease; other consumers keep the shared HLS."""
        with self.lock:
            key = (cam_id, stream, container)
            item = self.streams.get(key)
            if not item: return
            item.setdefault("leases", {}).pop(consumer, None)
            cutoff = time.monotonic() - self.LEASE_IDLE_SECONDS
            if not any(seen > cutoff for seen in item.get("leases", {}).values()):
                self._stop_locked(key)

    def _restart_locked(self, item, now, reason):
        self._terminate(item)
        attempts = int(item.get("attempts", 0)) + 1
        delay = min(self.MAX_RESTART_DELAY, 2 ** min(attempts, 6))
        item.update(attempts=attempts, restart_at=now + delay,
                    offline_since=None, last_error=reason)

    def _watch_once(self, now=None):
        now = time.monotonic() if now is None else now
        with self.lock:
            for key, item in list(self.streams.items()):
                cutoff = now - self.LEASE_IDLE_SECONDS
                leases = item.setdefault("leases", {})
                for consumer, seen in list(leases.items()):
                    if seen <= cutoff: leases.pop(consumer, None)
                if not leases:
                    self._stop_locked(key)
                    continue

                process = item.get("process")
                running = bool(process and process.poll() is None)
                if not running:
                    if now < float(item.get("restart_at", 0)):
                        continue
                    try:
                        self._spawn(item, clear=True)
                        attempts = int(item.get("attempts", 0)) + 1
                        item["attempts"] = attempts
                        item["restart_at"] = now + min(self.MAX_RESTART_DELAY, 2 ** min(attempts, 6))
                    except RuntimeError:
                        item["restart_at"] = now + min(self.MAX_RESTART_DELAY, 2 ** min(int(item.get("attempts", 1)), 6))
                    continue

                if now - float(item.get("started", now)) < self.STARTUP_GRACE:
                    continue
                if self._progressing(item, now):
                    item["offline_since"] = None
                    continue
                if item.get("offline_since") is None:
                    item["offline_since"] = now
                    item["last_error"] = "FFmpeg работает, но HLS-плейлист/сегменты перестали обновляться"
                    continue
                if now - float(item["offline_since"]) < self.OFFLINE_GRACE or now < float(item.get("restart_at", 0)):
                    continue
                self._restart_locked(item, now, "HLS Live завис; запланирован перезапуск FFmpeg")

    def reap(self):
        """Expire abandoned viewers and restart dead/stalled FFmpeg workers."""
        while not self.stop_event.wait(self.WATCH_INTERVAL):
            try: self._watch_once()
            except Exception:
                # One faulty process/API interaction must not kill the watchdog.
                continue

    def stop_all(self):
        # This method is also used during camera catalog updates and backup
        # restores. It must stop current workers without killing the watchdog;
        # only MediaService.stop_all() (process shutdown) sets stop_event.
        with self.lock:
            for key in list(self.streams): self._stop_locked(key)

    def ensure(self, cam_id, stream, consumer="legacy", container="ts", transcode_video=False):
        if stream not in ("main", "sub", "audio-main", "audio-sub"):
            raise ValueError("Неизвестный профиль Live")
        if container not in ("ts", "fmp4") or (stream.startswith("audio-") and container != "ts"):
            raise ValueError("Формат Live: ts или fmp4; звук поддерживает ts")
        if stream.startswith("audio-") and transcode_video:
            raise ValueError("Нельзя включить видеотранскодирование для аудиопотока")
        if container == "fmp4" and transcode_video:
            raise ValueError("HEVC fMP4 должен передаваться без серверного H.264-транскодирования")
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", str(cam_id)):
            raise ValueError("Некорректный идентификатор камеры")
        cam = get_camera(cam_id)
        if not cam: raise ValueError("Камера не найдена")
        ffmpeg = shutil.which("ffmpeg")
        if not ffmpeg: raise RuntimeError("FFmpeg не установлен")
        limits = resources()
        profile = stream.removeprefix("audio-")
        # MediaMTX owns the upstream camera connection. This URL contains no
        # recorder username/password and is safe to pass to FFmpeg.
        input_url = self.input_url(cam, profile)
        key = (cam_id, stream, container)
        now = time.monotonic()
        with self.lock:
            for expired, item in list(self.streams.items()):
                if item.get("process") and item["process"].poll() is not None and not item.get("leases"):
                    self._stop_locked(expired)
            ex = self.streams.get(key)
            if ex:
                ex.setdefault("leases", {})[consumer] = now
                # Keep the first selected processing mode while this shared
                # HLS key has viewers. A codec/config change takes effect after
                # the old viewer leases expire and the worker is recreated.
                transcode_video = bool(ex.get("transcode_video", transcode_video))
                proc = ex.get("process")
                running = bool(proc and proc.poll() is None)
                starting = running and now - float(ex.get("started", now)) < self.STARTUP_GRACE
                if running and (starting or self._progressing(ex, now)):
                    return ex
                # Recover on demand instead of reusing a PID whose HLS output froze.
                self._terminate(ex)
                self._clear_hls(ex["directory"])
                ex.update(input_url=input_url, ffmpeg=ffmpeg, threads=limits["ffmpeg_threads"],
                          transcode_video=transcode_video, attempts=0, restart_at=0.0, last_error="",
                          cam=cam)
                self._spawn(ex, clear=False)
                return ex

            audio_only = stream.startswith("audio-")
            count = sum(key[1].startswith("audio-") == audio_only for key in self.streams)
            limit = min(4, limits["max_live_streams"]) if audio_only else limits["max_live_streams"]
            if count >= limit:
                raise RuntimeError("Достигнут лимит одновременных потоков сервера")
            directory = self.root / f"{cam_id}_{stream}_{container}"
            shutil.rmtree(directory, ignore_errors=True)
            directory.mkdir(parents=True, exist_ok=True)
            log_file = open(directory / "ffmpeg.log", "ab", buffering=0)
            item = {
                "process": None, "directory": directory, "log_file": log_file,
                "leases": {consumer: now}, "input_url": input_url, "ffmpeg": ffmpeg,
                "threads": limits["ffmpeg_threads"], "stream": stream, "container": container,
                "transcode_video": bool(transcode_video), "cam": cam,
                "started": now, "last_progress": now, "attempts": 0, "restart_at": 0.0,
                "offline_since": None, "last_error": "", "progress_signature": None,
            }
            try:
                self._spawn(item)
            except Exception:
                try: log_file.close()
                except Exception: pass
                shutil.rmtree(directory, ignore_errors=True)
                raise
            self.streams[key] = item
            return item

def normalize_time(v: str) -> str:
    v = (v or "").strip().replace("T", " ")
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%d"):
        try: return datetime.strptime(v, fmt).strftime("%Y-%m-%d %H:%M:%S")
        except ValueError: continue
    raise ValueError("Время: ГГГГ-ММ-ДД ЧЧ:ММ[:СС]")

def parse_times_from_path(path: str):
    base = re.split(r"[\\/]", path)[-1]
    date_match = re.search(r"(20\d{2})[-_/]?(\d{2})[-_/]?(\d{2})", path)
    tm = re.search(r"(?P<h1>\d{2})[._:-](?P<m1>\d{2})[._:-](?P<s1>\d{2})-(?P<h2>\d{2})[._:-](?P<m2>\d{2})[._:-](?P<s2>\d{2})", base)
    if not date_match or not tm: return None, None
    try:
        y, mo, d = (int(date_match.group(i)) for i in (1, 2, 3))
        v = {k: int(x) for k, x in tm.groupdict().items()}
        st = datetime(y, mo, d, v["h1"], v["m1"], v["s1"])
        en = datetime(y, mo, d, v["h2"], v["m2"], v["s2"])
    except ValueError: return None, None
    if en < st: en += timedelta(days=1)
    return st.strftime("%Y-%m-%d %H:%M:%S"), en.strftime("%Y-%m-%d %H:%M:%S")

def dvrip_channel_from_path(path: str):
    """Infer the zero-based DVR channel from standard /YYYY-MM-DD/00N/ paths."""
    normalized = str(path or "").replace("\\", "/")
    match = re.search(r"(?:^|/)(?:20\d{2}[-_/]?\d{2}[-_/]?\d{2})/(\d{3})(?:/|$)", normalized)
    if not match:
        return None
    try:
        folder_channel = int(match.group(1))
    except (ValueError, TypeError):
        return None
    return folder_channel - 1 if folder_channel >= 1 else None


def query_dvrip_pages(dvr, start, end, filetype, channel):
    cursor = start
    records = []
    for _ in range(512):
        query = {"BeginTime": cursor, "EndTime": end, "Channel": channel, "Type": filetype,
                 "DriverTypeMask": "0x0000FFFF", "Event": "*", "StreamType": "0x00000000"}
        reply = dvr.send(1440, {"Name": "OPFileQuery", "OPFileQuery": query})
        code = reply.get("Ret") if isinstance(reply, dict) else None
        if code in (109, 119):
            return records
        if code not in (100, 110, 111):
            raise ArchiveTransferError("query_rejected", "Регистратор отклонил запрос списка записей", code)
        page = reply.get("OPFileQuery")
        if not isinstance(page, list):
            raise ValueError("Некорректный ответ на запрос списка записей")
        records.extend(page)
        if code == 110 or (code == 100 and len(page) < 64):
            return records
        times = [normalize_time(r["BeginTime"]) for r in page if isinstance(r, dict) and r.get("BeginTime")]
        if not times:
            raise ValueError("Регистратор не передал время продолжения списка")
        last = max(times)
        if last < cursor:
            raise ValueError("Регистратор повторяет устаревшую страницу архива")
        if last == cursor:
            last = (datetime.strptime(cursor, "%Y-%m-%d %H:%M:%S") + timedelta(seconds=1)).strftime("%Y-%m-%d %H:%M:%S")
        if last >= end:
            return records
        cursor = last
    raise ValueError("Слишком большой список записей. Уменьшите период поиска.")


def archive_source(camera, parent):
    connection = (parent or {}).get("connection") or {}
    if (parent or {}).get("kind") != "recorder" or connection.get("protocol") != "dvrip":
        return camera
    source = dict(camera)
    for key in ("protocol", "ip", "port", "username", "password"):
        if key in connection:
            source[key] = connection[key]
    source["channel"] = recorder_channel_index(camera)
    if type(source.get("channel")) is not int or not 0 <= source["channel"] <= 255:
        raise ValueError("Не указан канал регистратора для выбранной камеры")
    return source


def archive_file_key(camera, path):
    return (str(camera["id"]), camera.get("recorder_id"), camera.get("ip"), camera.get("port"),
            camera.get("username"), int(camera.get("channel", 0)), path)


def normalize_recordings(records, channel=0):
    """Validate, sort and deduplicate recorder file ranges without filling gaps."""
    normalized, seen = [], set()
    for record in records:
        if not isinstance(record, dict):
            continue
        path = record.get("FilePath") or record.get("FileName") or record.get("Path") or record.get("Name")
        if not isinstance(path, str) or not path.strip() or len(path) > 2048 or "\x00" in path:
            continue
        fallback = None
        times = []
        for key, index in (("BeginTime", 0), ("EndTime", 1)):
            try:
                value = normalize_time(record.get(key))
            except (ValueError, TypeError, AttributeError):
                if fallback is None:
                    fallback = parse_times_from_path(path)
                value = fallback[index]
            times.append(value)
        start, end = times
        if not start or not end or start >= end:
            continue
        identity = (path, start, end)
        if identity in seen:
            continue
        # Keep complete ranges, including files crossing query boundaries;
        # callers can clip these to their displayed search window.
        path_channel = dvrip_channel_from_path(path)
        # A path channel is authoritative when its directory encodes /001/,
        # /002/, ... . If it does not, use the channel used for this OPFileQuery.
        # Some XM-derived firmwares return a stale/default Channel=0 field in
        # each file item even after a channel-specific query; trusting that field
        # marks every file as CH1 and makes the archive UI select the first camera.
        reported = str(record.get("Channel", ""))
        if path_channel is None and reported.isdecimal() and int(reported) not in (0, channel):
            continue
        actual_channel = path_channel if path_channel is not None else channel
        seen.add(identity)
        normalized.append({"FileName": path, "FilePath": path,
                           "BeginTime": start, "EndTime": end,
                           "Channel": actual_channel})
    return sorted(normalized, key=lambda row: (row["BeginTime"], row["EndTime"], row["FilePath"]))


def _group_recordings(records, gap_seconds=300):
    if not records: return []
    parsed = []
    for r in records:
        try:
            bt = datetime.strptime(r["BeginTime"], "%Y-%m-%d %H:%M:%S")
            et = datetime.strptime(r["EndTime"], "%Y-%m-%d %H:%M:%S")
        except Exception: continue
        if et <= bt: continue
        parsed.append((bt, et, r))
    if not parsed: return []

    parsed.sort(key=lambda x: x[0])
    groups = []
    cur_bt, cur_et, items = parsed[0][0], parsed[0][1], [parsed[0][2]]
    for bt, et, r in parsed[1:]:
        if (bt - cur_et).total_seconds() <= gap_seconds:
            if et > cur_et: cur_et = et
            items.append(r)
        else:
            groups.append((cur_bt, cur_et, items))
            cur_bt, cur_et, items = bt, et, [r]
    groups.append((cur_bt, cur_et, items))

    result = []
    for bt, et, items in groups:
        result.append({
            "BeginTime": bt.strftime("%Y-%m-%d %H:%M:%S"),
            "EndTime":   et.strftime("%Y-%m-%d %H:%M:%S"),
            "Files":     len(items),
            # A group can span short recording gaps. Keep its actual intervals
            # so the timeline does not paint unavailable footage as recorded.
            "Intervals": [{"BeginTime": r["BeginTime"], "EndTime": r["EndTime"]} for r in items],
            "FileName": items[0].get("FileName"),
            "FilePath": items[0].get("FileName"),
            "Channel":  items[0].get("Channel", 0),
        })
    return result

def recv_exact(sock, size: int, cancel=None, max_idle_timeouts: int = 18) -> bytes:
    """Read an exact DVRIP payload without losing partial data on socket timeouts."""
    data = bytearray()
    idle_timeouts = 0
    while len(data) < size:
        if cancel is not None and cancel.is_set():
            raise ConnectionAbortedError("Чтение архива отменено")
        try:
            part = sock.recv(size - len(data))
        except socket.timeout:
            idle_timeouts += 1
            # DVRIP archive data is bursty; preserve any partial header/payload and
            # allow several idle windows before reporting a real stalled connection.
            if idle_timeouts >= max_idle_timeouts:
                error = TimeoutError("Регистратор слишком долго не передавал данные архива")
                error.partial_bytes = len(data)
                raise error
            continue
        if not part:
            raise ConnectionError("Регистратор закрыл соединение во время чтения архива")
        data.extend(part)
        idle_timeouts = 0
    return bytes(data)


def _dvrip_read_packet(sock, cancel=None, max_idle_timeouts=18):
    header = recv_exact(sock, 20, cancel=cancel, max_idle_timeouts=max_idle_timeouts)
    magic, version, session_id, sequence, msg_id, data_len = DVRIP_HEADER.unpack(header)
    if magic != 255:
        raise ConnectionError("Некорректный заголовок DVRIP при чтении архива")
    if data_len < 0 or data_len > 64 * 1024 * 1024:
        raise ConnectionError(f"Некорректная длина DVRIP-пакета: {data_len}")
    try:
        payload = recv_exact(sock, data_len, cancel=cancel, max_idle_timeouts=max_idle_timeouts) if data_len else b""
    except TimeoutError as error:
        # A complete header followed by a missing payload is a truncated packet,
        # not a clean end of the file.
        error.packet_incomplete = True
        raise
    return msg_id, payload


def _dvrip_json_reply(payload: bytes):
    if not payload:
        return None
    try:
        return json.loads(payload.rstrip(b"\x00\x0a").decode("utf-8", errors="strict"))
    except (ValueError, UnicodeDecodeError):
        return None


def send_dvrip_command(cam, msg_id, payload):
    """Write one command while the caller owns the DVRIP session lock."""
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\x0a\x00"
    packet = DVRIP_HEADER.pack(255, 0, int(cam.session), int(cam.packet_count), msg_id, len(body)) + body
    cam.socket_send(packet)
    cam.packet_count += 1


def dvrip_stream_chunks(cam, msg_id: int, payload: dict, cancel=None, observe=None, startup_timeouts=None, near_end=None):
    """Compatibility reader for firmwares that stream on the control socket.

    A DVRIP frame's message ID matters: media is 1422/1426 and EOF is 1423.
    Do not terminate merely because an unrelated response happens to have an
    empty payload, which caused playback to stop on some recorders.
    """
    if cancel is not None and cancel.is_set():
        raise ConnectionAbortedError("Чтение архива отменено")
    while not cam.busy.acquire(timeout=0.1):
        if cancel is not None and cancel.is_set():
            raise ConnectionAbortedError("Ожидание DVRIP-соединения отменено")
    try:
        if cancel is not None and cancel.is_set():
            raise ConnectionAbortedError("Чтение архива отменено")
        send_dvrip_command(cam, msg_id, payload)
        if observe:
            observe('download_sent')
        received_media = False
        last_media = None
        while cancel is None or not cancel.is_set():
            at_end = bool(received_media and near_end and near_end())
            if at_end and last_media is not None and time.monotonic() - last_media >= 12:
                if observe:
                    observe('inferred_eof', reason='media_idle_near_index_end', idle_seconds=round(time.monotonic() - last_media, 2))
                return
            if at_end:
                # Some DVRIP firmwares send the last media packet but never PLAY_EOF.
                # Only shorten the read after decoded frames reach the indexed end.
                cam.socket.settimeout(2)
            timeout_count = 6 if at_end else startup_timeouts if not received_media and startup_timeouts else getattr(cam, 'archive_idle_timeouts', 18)
            try:
                reply_id, chunk = _dvrip_read_packet(cam.socket, cancel=cancel, max_idle_timeouts=timeout_count)
            except TimeoutError as error:
                if at_end and not getattr(error, 'partial_bytes', 0) and not getattr(error, 'packet_incomplete', False):
                    if observe:
                        observe('inferred_eof', reason='packet_timeout_near_index_end', idle_seconds=12)
                    return
                raise
            if reply_id == 1423:  # PLAY_EOF
                return
            if reply_id in (1422, 1426):  # PLAY_DATA / DOWNLOAD_DATA
                if not chunk:
                    if observe:
                        observe('empty_packet', packet_id=reply_id)
                    continue
                if not received_media and observe:
                    observe('first_packet', packet_id=reply_id, packet_bytes=len(chunk))
                received_media = True
                last_media = time.monotonic()
                yield chunk
                continue
            reply = _dvrip_json_reply(chunk)
            if isinstance(reply, dict) and reply.get("Ret") not in (None, *OK_CODES):
                if observe and type(reply.get('Ret')) is int:
                    observe('download_rejected', recorder_code=reply['Ret'])
                raise ArchiveTransferError('download_rejected', 'Регистратор отклонил передачу записи')
            # Skip claim/start acknowledgements and other control packets.
    finally:
        cam.busy.release()


class ArchiveTransferError(RuntimeError):
    def __init__(self, code, message, recorder_code=None):
        super().__init__(message)
        self.code = code
        self.recorder_code = recorder_code if type(recorder_code) is int else None


def dvrip_playback_chunks(cam, file_path: str, start: str, end: str, mode="files", channel=0, cancel=None, observe=None, startup_timeouts=None, near_end=None):
    """Read archive through the recorder's established single-socket DVRIP flow.

    WebVMS_Frigate_ArchiveTimeline used DownloadStart on the authenticated
    control socket. The dual-socket Start flow introduced in a later revision
    could be accepted by some XM firmware while delivering channel-1 data or
    stopping shortly after playback began. Keep the proven transport, but parse
    DVRIP message IDs so control acknowledgements are never sent to FFmpeg.

    Channel selection is made explicit in both ways supported by the firmware:
    the exact OPFileQuery path (ByName) and the zero-based Channel parameter.
    If the path encodes a channel, it must agree with the selected camera.
    """
    if not file_path:
        raise ValueError("Для воспроизведения архива требуется точный путь файла записи")
    try:
        selected_channel = int(channel)
    except (TypeError, ValueError):
        raise ValueError("Некорректный номер канала архива") from None
    file_channel = dvrip_channel_from_path(file_path)
    if file_channel is not None and file_channel != selected_channel:
        raise ValueError(
            f"Файл архива принадлежит каналу {file_channel + 1}, "
            f"а выбрана камера канала {selected_channel + 1}"
        )

    params = {
        "PlayMode": "ByName",
        "FileName": file_path,
        "StreamType": 0,
        "Value": 0,
        "TransMode": "TCP",
        "Channel": selected_channel,
    }
    times = {"StartTime": start, "EndTime": end}
    # Keep the payload envelope identical to python-dvr / the previously
    # working ArchiveTimeline implementation. The authenticated session ID is
    # already in the 20-byte DVRIP header; duplicating it as a JSON field is not
    # part of the legacy protocol and can trigger OEM firmware quirks.
    claim_payload = {
        "Name": "OPPlayBack",
        "OPPlayBack": {"Action": "Claim", "Parameter": params, **times},
    }
    start_payload = {
        "Name": "OPPlayBack",
        "OPPlayBack": {"Action": "DownloadStart", "Parameter": params, **times},
    }
    stop_payload = {
        "Name": "OPPlayBack",
        "OPPlayBack": {"Action": "DownloadStop", "Parameter": params, **times},
    }

    # Claim and transfer must use the same authenticated DVRIP connection for
    # the known-working firmware family. This avoids the short-lived stream
    # observed when a second, unauthenticated TCP connection was used for data.
    claim_reply = cam.send(1424, claim_payload)
    recorder_code = claim_reply.get('Ret') if isinstance(claim_reply, dict) else None
    if observe:
        observe('claim', recorder_code=recorder_code if type(recorder_code) is int else None)
    if recorder_code not in OK_CODES:
        raise ArchiveTransferError('claim_rejected', 'Регистратор не разрешил открыть запись')
    try:
        yield from dvrip_stream_chunks(cam, 1420, start_payload, cancel=cancel, observe=observe, startup_timeouts=startup_timeouts, near_end=near_end)
    finally:
        if cancel is None or not cancel.is_set():
            try:
                # The caller closes this session after each file. Waiting for
                # a Stop acknowledgement can consume the entire retry budget.
                if cam.busy.acquire(blocking=False):
                    try:
                        send_dvrip_command(cam, 1420, stop_payload)
                    finally:
                        cam.busy.release()
            except Exception:
                pass

def _valid_annexb_nal(payload: bytes, codec: str) -> bool:
    """Reject malformed H.264/H.265 NAL headers before they reach FFmpeg.

    A number of XM-derived recorders inject a 127-byte service block into the
    H.265 archive every ~2 seconds, wrapped as an ordinary delta frame. Its
    first HEVC NAL claims layer_id=32 in a single-layer stream. Some decoders
    treat that as fatal and stop exactly when the block arrives.
    """
    if payload.startswith(b"\x00\x00\x00\x01"):
        offset = 4
    elif payload.startswith(b"\x00\x01"):
        # Not a legal three-byte Annex-B start code; don't accept accidental data.
        return False
    elif payload.startswith(b"\x00\x00\x01"):
        offset = 3
    else:
        return False
    if codec == "h264":
        if len(payload) <= offset:
            return False
        header = payload[offset]
        nal_type = header & 0x1F
        return not (header & 0x80) and 1 <= nal_type <= 23
    if codec == "m4v":
        return len(payload) > offset and (payload[offset] <= 0x2f or 0xb0 <= payload[offset] <= 0xb6)
    if codec in ("hevc", "h265"):
        if len(payload) <= offset + 1:
            return False
        first, second = payload[offset], payload[offset + 1]
        layer_id = ((first & 0x01) << 5) | (second >> 3)
        temporal_id_plus1 = second & 0x07
        nal_type = (first >> 1) & 0x3F
        return not (first & 0x80) and layer_id == 0 and temporal_id_plus1 >= 1 and nal_type <= 40
    return False


def h264_reorders_frames(first_frame, ffprobe):
    # Elementary DVRIP video has no presentation timestamps. Stream copying
    # reordered H.264 into fMP4 assigns decode order as display order.
    sps = re.search(rb"\x00\x00\x01[\x07\x27\x47\x67](.)", first_frame[:65536], re.DOTALL)
    if not sps or sps[1] == b"\x42":  # Baseline cannot contain B slices.
        return False
    if ffprobe:
        try:
            result = subprocess.run([ffprobe, "-v", "error", "-f", "h264", "-show_entries",
                "stream=has_b_frames", "-of", "csv=p=0", "pipe:0"], input=first_frame[:1048576],
                capture_output=True, timeout=3, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            value = result.stdout.strip()
            if result.returncode == 0 and value.isdigit():
                return int(value) > 0
        except (OSError, subprocess.TimeoutExpired):
            pass
    return True


def _sniff_annexb_codec(payload: bytes):
    """Detect H.264/H.265 from an Annex-B payload without trusting the wrapper.

    Several XM-derived firmware revisions mark archive keyframes with
    media_code=0 even though the payload is a plain Annex-B H.264 or H.265
    frame. The parser used to treat media_code=0 as "unknown codec" and drop
    every frame, so the archive of such a channel never opened (the recorder
    delivered megabytes of data, FFmpeg received nothing). The NAL header is
    authoritative: inspect the first Annex-B unit instead of guessing.
    """
    if payload.startswith(b"\x00\x00\x00\x01"):
        offset = 4
    elif payload.startswith(b"\x00\x00\x01"):
        offset = 3
    else:
        return None
    if len(payload) <= offset + 1:
        return None
    first, second = payload[offset], payload[offset + 1]
    if first & 0x80:
        return None
    hevc_type = (first >> 1) & 0x3F
    # XM HEVC NAL headers are `TT 01` for layer 0 / temporal id 1 (VPS 32,
    # SPS 33, PPS 34, TRAIL 0-1, IDR 19-21). Requiring the second byte avoids
    # misreading an H.264 P-slice (0x41) as an HEVC VPS.
    if second == 0x01 and hevc_type in (0, 1, 19, 20, 21, 32, 33, 34):
        return "hevc"
    h264_type = first & 0x1F
    if 1 <= h264_type <= 23:
        return "h264"
    return None


def iter_dvr_video_frames(chunks, metadata=None):
    buffer = bytearray()
    codec_format = None
    waiting_for_keyframe = True
    max_frame_size = 64 * 1024 * 1024
    for chunk in chunks:
        if chunk: buffer.extend(chunk)
        while True:
            marker = buffer.find(b"\x00\x00\x01")
            if marker < 0:
                if len(buffer) > 3: del buffer[:-3]
                break
            if marker > 0: del buffer[:marker]
            if len(buffer) < 4: break
            frame_type = buffer[3]
            if frame_type in (0xFC, 0xFE):
                header_size = 16
                if len(buffer) < header_size: break
                payload_size = struct.unpack_from("<I", buffer, 12)[0]
                frame_fps = buffer[5]
                frame_datetime = struct.unpack_from("<I", buffer, 8)[0]
                media_code = buffer[4] & 0x0F
                if media_code == 2: discovered_format = "h264"
                elif media_code == 3: discovered_format = "hevc"
                elif media_code == 1: discovered_format = "m4v"
                else: discovered_format = None
            elif frame_type == 0xFD:
                header_size = 8
                if len(buffer) < header_size: break
                payload_size = struct.unpack_from("<I", buffer, 4)[0]
                discovered_format = codec_format
            elif frame_type in (0xFA, 0xF9):
                header_size = 8
                if len(buffer) < header_size: break
                payload_size = struct.unpack_from("<H", buffer, 6)[0]
                discovered_format = None
            else:
                del buffer[0]; continue
            if payload_size < 0 or payload_size > max_frame_size:
                del buffer[0]; continue
            total = header_size + payload_size
            if len(buffer) < total: break
            payload = bytes(buffer[header_size:total])
            del buffer[:total]
            if frame_type in (0xFC, 0xFE) and discovered_format is None:
                # media_code=0: определяем кодек по NAL-заголовку полезной
                # нагрузки, иначе поток такого канала отбрасывался целиком.
                discovered_format = _sniff_annexb_codec(payload)
            if frame_type in (0xFC, 0xFE) and discovered_format == "h264":
                # Some firmware uses 0x12 for HEVC, while the upper bits can
                # also extend dimensions. Trust a HEVC VPS, not that byte alone.
                if re.match(rb"\x00\x00\x00?\x01\x40\x01", payload):
                    discovered_format = "hevc"
            if discovered_format and not _valid_annexb_nal(payload, discovered_format):
                continue
            if frame_type in (0xFC, 0xFE) and discovered_format:
                codec_format = discovered_format
                waiting_for_keyframe = False
                if metadata is not None and not metadata:
                    # OpenIPC/python-dvr: keyframe wrapper is BBBBII after
                    # the marker: media,FPS,width/8,height/8,datetime,length.
                    if 1 <= frame_fps <= 120:
                        metadata["fps"] = frame_fps
                    packed = frame_datetime
                    try:
                        stamp = datetime(2000 + ((packed >> 26) & 0x3F),
                                         (packed >> 22) & 0x0F, (packed >> 17) & 0x1F,
                                         (packed >> 12) & 0x1F, (packed >> 6) & 0x3F,
                                         packed & 0x3F)
                        metadata["start_time"] = stamp.strftime("%Y-%m-%d %H:%M:%S")
                    except ValueError:
                        pass
            if frame_type == 0xFD and codec_format:
                discovered_format = codec_format
            if not payload or discovered_format is None: continue
            # Every valid DVRIP video payload is an Annex-B NAL. Filter corrupt
            # wrappers/service blocks here so one bad frame cannot stop the MP4
            # decoder in the browser a couple seconds after playback starts.
            if waiting_for_keyframe: continue
            yield discovered_format, payload


def iter_dvr_audio_frames(chunks, metadata=None):
    """Extract only verified G.711 A-law NETIP audio payloads.

    The format follows python-dvr.reassemble_bin_payload (0x1FA, media0x0E).
    No audio is extracted or transcoded unless the caller explicitly requests it.
    """
    data=bytearray()
    for chunk in chunks:
        data.extend(chunk or b'')
        while True:
            marker=data.find(b'\x00\x00\x01')
            if marker<0:
                if len(data)>3:del data[:-3]
                break
            if marker:del data[:marker]
            if len(data)<8:break
            kind=data[3]
            if kind in (0xFC,0xFE):
                if len(data)<16:break
                header,size=16,struct.unpack_from('<I',data,12)[0]
                if metadata is not None and not metadata:
                    packed=struct.unpack_from('<I',data,8)[0]
                    try:metadata['start_time']=datetime(2000+((packed>>26)&63),(packed>>22)&15,(packed>>17)&31,(packed>>12)&31,(packed>>6)&63,packed&63).strftime('%Y-%m-%d %H:%M:%S')
                    except ValueError:pass
            elif kind==0xFD:header,size=8,struct.unpack_from('<I',data,4)[0]
            elif kind in (0xFA,0xF9):header,size=8,struct.unpack_from('<H',data,6)[0]
            else:del data[0];continue
            if size>64*1024*1024:del data[0];continue
            if len(data)<header+size:break
            codec,rate=data[4],data[5]
            payload=bytes(data[header:header+size]);del data[:header+size]
            if kind!=0xFA or not payload:continue
            if codec!=0x0E or rate not in (0,8):
                raise ValueError('Формат архивного звука не поддерживается (доступен G.711 A-law 8 кГц)')
            yield 'alaw',payload


def hevc_codec_string(extradata):
    """RFC 6381 from the actual hvcC or Annex-B SPS profile_tier_level bytes."""
    try:
        chunks=[]
        for line in str(extradata).splitlines():
            if ':' in line:
                value=line.split(':',1)[1].strip().split('  ',1)[0].replace(' ','')
                if re.fullmatch(r'[0-9a-fA-F]+',value):chunks.append(bytes.fromhex(value))
        data=b''.join(chunks)
        if len(data)>=13 and data[0]==1:
            profile=data[1];compat=data[2:6];constraints=data[6:12];level=data[12]
        else:
            sps=next((nal for nal in re.split(b'\x00\x00(?:\x00)?\x01',data) if len(nal)>=15 and (nal[0]>>1)&63==33),None)
            if not sps:return None
            rbsp=sps[:2]+sps[2:].replace(b'\x00\x00\x03',b'\x00\x00')
            profile=rbsp[3];compat=rbsp[4:8];constraints=rbsp[8:14];level=rbsp[14]
        compatibility=int(f'{int.from_bytes(compat,"big"):032b}'[::-1],2)
        constraint='.'.join(f'{byte:02X}' for byte in constraints.rstrip(b'\x00'))
        return f'hvc1.{["","A","B","C"][profile>>6]}{profile&31}.{compatibility:X}.{"H" if profile&32 else "L"}{level}'+('.'+constraint if constraint else '')
    except (ValueError,IndexError,TypeError):return None


class MediaService:
    def __init__(self, app, rt):
        self.runtime=rt
        self.lock=threading.RLock()
        self.active_archives=0
        self.files={}
        self.audio_cache={}
        self.live_audio_cache={}
        self.live_probe_cache={}
        self.live_probe_pending={}
        self.live_endpoint_cache={}
        # A bounded pool of 16 metadata probes. Dead endpoints are rejected
        # before a slot is acquired and timeout results are negatively cached.
        self.live_audio_probe_slots=threading.BoundedSemaphore(16)
        self.audio_start_lock=threading.RLock()
        self.operations={}
        self.cancelled={}
        self.reconcile_lock=threading.Lock()
        network = rt.settings().get("aurora", {}).get("network", {})
        self.live_sources=LiveSourceManager(
            api_url=app.config.get('VWSHUB_LIVE_MEDIAMTX_API', os.getenv('VWSHUB_LIVE_MEDIAMTX_API',f"http://127.0.0.1:{network.get('mtx_api_port', 19997)}")),
            rtsp_url=app.config.get('VWSHUB_LIVE_MEDIAMTX_RTSP', os.getenv('VWSHUB_LIVE_MEDIAMTX_RTSP',f"rtsp://127.0.0.1:{network.get('mtx_rtsp_port', 18554)}")),
        )
        self.live=LiveManager(Path(app.config.get('LIVE_ROOT',rt.store.base_dir/'live')), self.live_sources)
        threading.Thread(target=self.live.reap,name='vwshub-live-reaper',daemon=True).start()
        atexit.register(self.stop_all)

    def stop_all(self):
        self.live.stop_event.set();self.live.stop_all()
        with self.lock:operations=list(self.operations.values())
        for operation in operations:operation['cancel']()

    def stats(self):
        with self.live.lock:
            video=sum(not key[1].startswith('audio-') for key in self.live.streams)
            audio=sum(key[1].startswith('audio-') for key in self.live.streams)
        with self.lock:return {'live_streams':video,'live_audio_streams':audio,'archive_streams':self.active_archives}

    def reconcile_permissions(self):
        """Drop revoked consumers while retaining streams used by other accounts."""
        with self.reconcile_lock:
            with self.live.lock:
                leases=[(key,list(item.get('leases',{}))) for key,item in self.live.streams.items()]
            with self.lock:operations=list(self.operations.values())
            users={u['username']:u for u in self.runtime.store.get_users()}
            epoch=self.runtime.settings().get('auth_epoch')
            removals=[];cancellations=[]
            for key,owners in leases:
                for owner in owners:
                    user=users.get(owner.rpartition(':')[0])
                    allowed=bool(user and user.get('active') is not False and features(user)['live'] and self.runtime.can_access_camera(user,key[0]))
                    if not allowed:removals.append((key,owner))
            for operation in operations:
                user=users.get(operation.get('username'))
                allowed=bool(user and user.get('active') is not False and self.runtime.can_access_camera(user,operation['camera']) and
                             self.runtime.can_access_archive(user) and (not operation.get('attachment') or self.runtime.can_export_archive(user)) and
                             operation.get('auth_epoch')==epoch)
                if not allowed:cancellations.append(operation)
            # No catalog reads occur while holding a live/process lock.
            with self.live.lock:
                for key,owner in removals:
                    item=self.live.streams.get(key)
                    if item:item.get('leases',{}).pop(owner,None)
                for key,_ in leases:
                    item=self.live.streams.get(key)
                    if item and not item.get('leases'):self.live._stop_locked(key)
            for operation in cancellations:operation['cancel']('access_revoked')

    def reserve(self, limit):
        with self.lock:
            if self.active_archives>=limit:return False
            self.active_archives+=1
            return True

    def release(self):
        with self.lock:self.active_archives=max(0,self.active_archives-1)

    def cancel_operation(self, owner, play_id, cam_id):
        key=(owner,play_id)
        with self.lock:
            self.cancelled[key]=time.monotonic()
            operation=self.operations.get(key)
            if len(self.cancelled)>4096:self.cancelled={k:t for k,t in self.cancelled.items() if t>time.monotonic()-300}
        if operation and operation['camera']==str(cam_id):operation['cancel']('operator')

    def remember(self,cam,records):
        with self.lock:
            now=time.monotonic()
            for record in records:self.files[archive_file_key(cam,record['FilePath'])]=(now,record)
            if len(self.files)>20000:self.files={key:value for key,value in self.files.items() if value[0]>now-300}

    def query_files(self,cam,start,end):
        began=time.monotonic();dvr=None
        try:
            dvr=dvr_connect(cam)
            raw=dvr.list_local_files(start,end,'h264',channel=int(cam.get('channel',0)))
            if not isinstance(raw,(list,tuple)):raise RuntimeError('Регистратор вернул некорректный список записей')
            channel=int(cam.get('channel',0))
            records=[r for r in normalize_recordings(raw,channel) if r['Channel']==channel]
            self.remember(cam,records)
            hardware_event(self.runtime,'archive.list',cam,records=len(records),start=start,end=end,duration_ms=round((time.monotonic()-began)*1000))
            return records
        except Exception as exc:
            details = {'error_type':type(exc).__name__}
            if isinstance(exc, ArchiveTransferError):
                details.update(error_code=exc.code, recorder_code=exc.recorder_code)
            hardware_event(self.runtime,'archive.list_failed',cam,level='error',
                           duration_ms=round((time.monotonic()-began)*1000), **details)
            raise
        finally:
            if dvr is not None:dvr.close()

    def resolve(self,cam,start,end,path=''):
        """Bind every file to the selected camera; a viewer cannot inject CH1 paths."""
        channel=int(cam.get('channel',0))
        if path:
            encoded=dvrip_channel_from_path(path)
            if encoded is not None and encoded!=channel:raise ValueError('Файл принадлежит другому каналу регистратора')
            with self.lock:cached=self.files.get(archive_file_key(cam,path))
            if cached and cached[0]>time.monotonic()-300:
                records=[cached[1]]
            else:
                records=[r for r in self.query_files(cam,start,end) if r['FilePath']==path]
        else:records=self.query_files(cam,start,end)
        matches=[r for r in records if r['BeginTime']<end and r['EndTime']>start]
        if not matches:raise ValueError('Нет файла выбранного канала в этом диапазоне. Обновите архив.')
        return sorted(matches,key=lambda r:(r['BeginTime'],r['FilePath']))

    def _check_rtsp_endpoint(self, address):
        """Fast TCP preflight shared by all channels on the same recorder host."""
        try:
            parsed = urlsplit(str(address))
            host = parsed.hostname
            port = int(parsed.port or 554)
            if not host or not 1 <= port <= 65535:
                return False, 'rtsp_unreachable'
        except (TypeError, ValueError):
            return False, 'rtsp_unreachable'
        key = (host.lower(), port)
        now = time.monotonic()
        with self.lock:
            cached = self.live_endpoint_cache.get(key)
            if cached and cached[0] > now:
                return cached[1], cached[2]
            self.live_endpoint_cache.pop(key, None)
        try:
            connection = socket.create_connection((host, port), timeout=1.0)
            connection.close()
            result = (True, '')
            ttl = 4.0
        except OSError:
            result = (False, 'rtsp_unreachable')
            ttl = 12.0
        with self.lock:
            if len(self.live_endpoint_cache) >= 512:
                self.live_endpoint_cache.clear()
            self.live_endpoint_cache[key] = (time.monotonic() + ttl, result[0], result[1])
        return result

    def live_stream_probe(self,cam,stream="main",refresh=False):
        """One bounded RTSP metadata connection per profile with dead-host fast-fail."""
        if stream not in {"main","sub"}:
            raise ValueError("Поток: main или sub")
        source_address = build_rtsp_live_url(cam, stream)
        signature = hashlib.sha256(source_address.encode()).hexdigest()
        key = (str(cam['id']), stream, signature)
        busy_reason = 'Проверка Live занята. Повторите позже'
        now = time.monotonic()
        with self.lock:
            cached = self.live_probe_cache.get(key)
            if cached and not refresh:
                code = cached[1].get('reason_code', '')
                ttl = (12 if code == 'rtsp_unreachable' else 15 if code == 'ffprobe_timeout'
                       else 5 if code == 'ffprobe_error' else 120 if cached[1].get('streams') else 0)
                if ttl and cached[0] > now - ttl:
                    return dict(cached[1])
                self.live_probe_cache.pop(key, None)
            pending = self.live_probe_pending.get(key)
            owner = pending is None
            if owner:
                pending = threading.Event()
                self.live_probe_pending[key] = pending
        if not owner:
            pending.wait(10)
            with self.lock:
                cached = self.live_probe_cache.get(key)
            if cached:
                return dict(cached[1])
            pending_result = getattr(pending, 'result', None)
            return (dict(pending_result) if isinstance(pending_result, dict) else
                    {'streams': [], 'reason': busy_reason, 'reason_code': 'ffprobe_busy'})

        began = time.monotonic()
        result = {'streams': []}
        acquired = False
        ffprobe = shutil.which('ffprobe')
        try:
            if not ffprobe:
                result.update(reason='FFprobe не установлен: кодек не подтверждён. Доступен обычный режим просмотра.',
                              reason_code='ffprobe_unavailable')
            else:
                # Probe the physical recorder RTSP listener before creating an
                # on-demand MediaMTX source and before reserving an ffprobe slot.
                reachable, endpoint_reason = self._check_rtsp_endpoint(source_address)
                if not reachable:
                    result.update(reason='RTSP-узел регистратора недоступен',
                                  reason_code=endpoint_reason or 'rtsp_unreachable')
                elif not self.live_audio_probe_slots.acquire(blocking=False):
                    result.update(reason=busy_reason, reason_code='ffprobe_busy')
                else:
                    acquired = True
                    try:
                        address = self.live.input_url(cam, stream)
                    except LiveMediaError:
                        result.update(reason='Локальный медиасервис Live недоступен',
                                      reason_code='live_router_unavailable')
                        address = None
                    if address:
                        probe = None
                        streams = []
                        try:
                            probe = subprocess.run(
                                [ffprobe, '-v', 'error', '-rtsp_transport', 'tcp', '-stimeout', '6000000',
                                 '-analyzeduration', '3000000', '-probesize', '1048576',
                                 '-i', address, '-show_entries',
                                 'stream=codec_name,codec_type,width,height,avg_frame_rate,r_frame_rate,profile,level,bit_rate,has_b_frames,extradata',
                                 '-show_data', '-of', 'json'],
                                capture_output=True, timeout=8)
                            if probe.returncode == 0:
                                try:
                                    data = json.loads(probe.stdout)
                                except ValueError:
                                    data = {}
                                streams = [entry for entry in data.get('streams', []) if isinstance(entry, dict)]
                            result['streams'] = streams
                            if not streams:
                                result.update(reason='Не удалось подтвердить метаданные этого Live-профиля',
                                              reason_code='ffprobe_error')
                        except subprocess.TimeoutExpired:
                            result.update(reason='Истекло время проверки профиля Live',
                                          reason_code='ffprobe_timeout')
                        except (OSError, ValueError, TypeError, AttributeError):
                            result.update(reason='Не удалось проверить профиль Live',
                                          reason_code='ffprobe_error')
        except (OSError, ValueError, TypeError, AttributeError):
            result.update(reason='Не удалось проверить профиль Live', reason_code='ffprobe_error')
        finally:
            if acquired:
                self.live_audio_probe_slots.release()
            with self.lock:
                code = result.get('reason_code', '')
                cacheable = bool(result.get('streams')) or code in {
                    'rtsp_unreachable', 'ffprobe_timeout', 'ffprobe_error', 'live_router_unavailable'
                }
                # Capacity exhaustion is not cached: the next request can retry
                # as soon as a probe slot becomes available.
                if cacheable and code != 'ffprobe_busy':
                    if len(self.live_probe_cache) >= 512:
                        self.live_probe_cache.clear()
                    self.live_probe_cache[key] = (time.monotonic(), dict(result))
                event = self.live_probe_pending.pop(key, None)
                if event:
                    event.result = dict(result)
                    event.set()
        reason_code = result.get('reason_code', '')
        hardware_event(self.runtime, 'live.profile_probe', cam, stream=stream,
                       level='warning' if reason_code in {'ffprobe_busy', 'ffprobe_timeout', 'rtsp_unreachable'}
                       else 'error' if reason_code else 'info',
                       duration_ms=round((time.monotonic() - began) * 1000),
                       outcome=('ok' if result['streams'] else 'failed' if reason_code else 'unknown'),
                       reason_code=reason_code,
                       codecs=[str(entry.get('codec_name', 'unknown'))[:30] for entry in result['streams']])
        return result

    def live_video_capabilities(self,cam,stream='main',refresh=False):
        probe=self.live_stream_probe(cam,stream,refresh)
        video=next((entry for entry in probe['streams'] if entry.get('codec_type')=='video'),{})
        codec={'h264':'h264','hevc':'hevc','h265':'hevc'}.get(str(video.get('codec_name','')).lower(),'unknown')
        fps=0
        for rate in ('avg_frame_rate','r_frame_rate'):
            try:
                numerator,denominator=str(video.get(rate,'0/1')).split('/')
                fps=float(numerator)/float(denominator)
            except (ValueError,ZeroDivisionError):continue
            if 0<fps<=240:break
        return {'stream':stream,'codec':codec,'container':'fmp4' if codec=='hevc' else 'mpegts',
                'codec_string':hevc_codec_string(video.get('extradata','')) if codec=='hevc' else None,
                'width':int(video.get('width') or 0),'height':int(video.get('height') or 0),
                'framerate':fps if 0<fps<=240 else 0,'bitrate':int(video.get('bit_rate') or 0),'has_b_frames':int(video.get('has_b_frames') or 0),
                'reason':probe.get('reason','') if codec!='unknown' else probe.get('reason','Кодек этого Live-профиля не определён'),
                'reason_code':probe.get('reason_code',''),
                'legacy_ts_allowed':codec=='unknown' and probe.get('reason_code')=='ffprobe_unavailable'}

    def live_audio_capabilities(self,cam,stream="main",refresh=False):
        probe=self.live_stream_probe(cam,stream,refresh)
        audio=next((entry for entry in probe['streams'] if entry.get('codec_type')=='audio' and entry.get('codec_name')),None)
        ffmpeg_available=bool(shutil.which('ffmpeg'))
        result={'supported':bool(audio) and ffmpeg_available,'kind':'live_audio','stream':stream,'codec':audio.get('codec_name') if audio else None,
                'reason':('FFmpeg не установлен: воспроизведение звука Live недоступно' if audio and not ffmpeg_available else probe.get('reason')) or
                         ('Аудиодорожка этого Live-профиля подтверждена' if audio else 'В этом Live-профиле аудиодорожка отсутствует')}
        # An unconfirmed metadata probe is not evidence that the recorder lacks an audio track.
        if not probe.get('reason_code'):
            remember_media_health(self.runtime,cam,live_audio_sources={str(cam["id"])+"|"+stream:{"checked":time.monotonic(),"supported":result["supported"]}})
            with self.lock:
                if len(self.live_audio_cache)>=512:self.live_audio_cache.clear()
                self.live_audio_cache[(str(cam['id']),stream)]=(time.monotonic(),dict(result))
        return result

    def audio_capabilities(self,cam,refresh=False):
        key=str(cam['id'])
        with self.lock:cached=self.audio_cache.get(key)
        if not refresh and cached and cached[0]>time.monotonic()-30:return cached[1]
        dvr=dvr_connect(cam)
        try:
            config=dvr.get_encode_info()
            if isinstance(config,dict):config=config.get('Simplify.Encode',config)
            channel=int(cam.get('channel',0))
            item=config[channel] if isinstance(config,list) and 0<=channel<len(config) else config if isinstance(config,dict) and channel==0 else {}
            main=item.get('MainFormat',{}) if isinstance(item,dict) else {}
            enabled=main.get('AudioEnable') is True or main.get('AudioEnable')==1
            audio=main.get('Audio',{})
            codec=str(audio.get('Compression',audio.get('EncodeType',''))).lower().replace('.','').replace('_','').replace('-','') if isinstance(audio,dict) else ''
            # Simplify.Encode omits the codec on some XM firmware. A confirmed
            # AudioEnable permits an explicit attempt; the NETIP audio header is
            # still checked before any byte is played. An explicitly unsupported
            # codec stays disabled rather than silently mis-decoding it.
            supported=enabled and codec in {'','g711a','g711alaw','alaw','g711'}
            result={'enabled':enabled,'supported':supported,'codec':'g711a' if codec else None,
                    'reason':'Звук выключен на устройстве' if not enabled else 'Микрофон включён; формат архивного звука проверяется при запуске' if supported else 'Формат архивного звука не поддерживается'}
        except Exception:
            result={'enabled':False,'supported':False,'codec':None,'reason':'Устройство не подтвердило включённый микрофон'}
        finally:dvr.close()
        with self.lock:self.audio_cache[key]=(time.monotonic(),result)
        return result


def _write_all(stream, payload, cancel=None):
    """FileIO on an unbuffered pipe may accept only part of a large frame."""
    pending=memoryview(payload)
    while pending:
        if cancel is not None and cancel.is_set():return False
        written=stream.write(pending)
        if not written:raise BrokenPipeError('Archive input pipe closed')
        pending=pending[written:]
    return True


def validated_archive_start_time(metadata, record):
    """Return a trustworthy DVRIP first-frame time, or None when it is stale.

    Some XM/XMEye DVRIP firmwares report a stale 2007 timestamp while the
    OPFileQuery file index is current (2026). Passing that value to FFmpeg's
    output-side -ss creates a seek many years beyond the stream. FFmpeg then
    emits only the MP4 init segment and the browser waits indefinitely.

    When the wrapper timestamp is outside this file's indexed interval, do not
    invent a replacement: DownloadStart already received the requested
    StartTime/EndTime. Trust the recorder's range request and disable local
    seeking. An explicit retry from file start sets start_time to BeginTime and
    remains eligible for a bounded local seek.
    """
    begin = datetime.strptime(record['BeginTime'], '%Y-%m-%d %H:%M:%S')
    end = datetime.strptime(record['EndTime'], '%Y-%m-%d %H:%M:%S')
    raw = metadata.get('start_time') if isinstance(metadata, dict) else None
    candidate = None
    if raw:
        try:
            candidate = datetime.strptime(str(raw), '%Y-%m-%d %H:%M:%S')
        except (TypeError, ValueError):
            candidate = None
    lower = begin - timedelta(seconds=120)
    upper = end + timedelta(seconds=120)
    if candidate is None or candidate < lower or candidate > upper:
        if isinstance(metadata, dict):
            metadata['reported_start_time'] = str(raw)[:32] if raw else None
            metadata['start_time'] = None
            metadata['start_time_source'] = 'ignored_untrusted'
        return None
    if isinstance(metadata, dict) and metadata.get('start_time_source') != 'file_index':
        metadata['start_time_source'] = 'dvrip'
    return candidate


def archive_near_index_end(metadata, frames, record, requested_end):
    """Recognize an exhausted DVRIP file without mistaking a mid-file stall for EOF.

    XM recorders can omit PLAY_EOF after the final packet. The first keyframe's
    timestamp and wrapper FPS let us estimate how far the decoded frames got.
    Use this only when that timestamp agrees with the file index and the frame
    count reaches the requested or indexed end within a short tolerance. Some
    DVRIP files contain fewer frames than their indexed duration; returning
    here only ends an idle transfer. The player still reports the missing tail.
    """
    try:
        fps = int(metadata.get('fps') or 0)
        count = int(frames)
        if not 1 <= fps <= 120 or count < fps * 4:
            return False
        actual = validated_archive_start_time(metadata, record)
        if actual is None:
            return False
        file_end = datetime.strptime(record['EndTime'], '%Y-%m-%d %H:%M:%S')
        target_end = min(file_end, datetime.strptime(requested_end, '%Y-%m-%d %H:%M:%S'))
        estimated_end = actual + timedelta(seconds=count / fps)
        return target_end - timedelta(seconds=15) <= estimated_end <= file_end + timedelta(seconds=5)
    except (KeyError, TypeError, ValueError, OverflowError):
        return False


def create_archive_response(cam_info, records, start, end, as_attachment=False, audio=False, export_format=None):
    """Stream sequential recorder files through one bounded FFmpeg pipeline.

    DownloadStart asks the recorder for its fastest file transfer (no realtime
    throttling). Browser playback converts HEVC to AVC; H.264 and MP4 exports
    use stream copy. One-second fragments keep delivery independent of long GOPs.
    """
    app=current_app._get_current_object()
    ffmpeg=app.config.get('FFMPEG') or shutil.which('ffmpeg')
    if not ffmpeg:return jsonify(error='FFmpeg не установлен'),503
    service=current_app.extensions['vwshub_media'];limits=resources()
    export_format=(export_format or service.runtime.settings().get('archive_format','mp4')) if as_attachment else 'mp4'
    if export_format not in {'mp4','mkv','avi','original'}:return jsonify(error='Формат архива: mp4, mkv, avi или original'),400
    policy_user=service.runtime.current_user()
    policy_name=policy_user.get('username') if policy_user else None
    policy_epoch=service.runtime.settings().get('auth_epoch')
    policy_revision=[-1,False]
    def policy_allowed():
        store=service.runtime.store
        if policy_revision[0]!=store.revision:
            user=next((u for u in store.get_users() if u.get('username')==policy_name),None)
            allowed=bool(user and user.get('active') is not False and service.runtime.can_access_camera(user,cam_info['id'])
                         and service.runtime.can_access_archive(user) and (not as_attachment or service.runtime.can_export_archive(user))
                         and service.runtime.settings().get('auth_epoch')==policy_epoch)
            policy_revision[:]=[store.revision,allowed]
        return policy_revision[1]
    plain_camera=dict(cam_info);plain_camera['password']=dec_pwd(cam_info.get('password',''))
    play_id=request.args.get('play_id','')
    owner=session.get('archive_consumer')
    operation_key=(owner,play_id) if owner and re.fullmatch(r'[A-Za-z0-9_-]{8,100}',play_id) else None
    with service.lock:
        if operation_key and operation_key in service.cancelled:return jsonify(error='Запрос архива отменён'),409
    if not service.reserve(limits['max_archive_streams']):return jsonify(error='Достигнут лимит архивных сеансов сервера'),429
    idle=max(30,min(600,limits['archive_idle_seconds']))
    # Archive HTTP streams must not retain a recorder/FFmpeg slot indefinitely
    # when a client keeps its connection open but no new media is arriving.
    # A normal network jitter is tolerated; 60 seconds without output is stale.
    stream_idle=min(idle,60)
    startup_timeout=min(60,idle)
    chunks=queue.Queue(maxsize=max(8,min(4096,int(limits['archive_buffer_mb'])*32)))
    cancelled=threading.Event();lock=threading.Lock()
    state={'cam':None,'proc':None,'worker':None,'cleaned':False,'error':None,'metadata':{},'frames':0,'bytes_out':0,'extension':'mp4','mime':'video/mp4','error_status':502}
    began=time.monotonic()
    trace = uuid.uuid4().hex
    def report(event, **details):
        hardware_event(service.runtime, 'archive.' + event, cam_info, trace=trace,
                       channel_id=str(cam_info['id']), channel_number=int(cam_info.get('channel', 0)) + 1,
                       duration_ms=round((time.monotonic()-began)*1000), **details)
    report('open', start=start, end=end, files=len(records), audio=audio, download=as_attachment)
    def close_cam():
        with lock:cam=state.pop('cam',None)
        if cam is not None:
            # open_dvr_connection owns keepalive cancellation and socket close.
            # Do not shutdown the descriptor before its timer callback has exited.
            try:cam.close()
            except Exception:pass
    def cleanup(reason='client_closed'):
        with lock:
            if state['cleaned']:return
            state['cleaned']=True
            state['close_reason'] = reason
        cancelled.set();close_cam()
        proc=state.get('proc')
        if proc and proc.poll() is None:
            try:proc.terminate();proc.wait(timeout=2)
            except Exception:
                try:proc.kill()
                except Exception:pass
        worker=state.get('worker')
        if worker and worker is not threading.current_thread():worker.join(timeout=2)
        if operation_key:
            with service.lock:
                if service.operations.get(operation_key,{}).get('cancel') is cleanup:service.operations.pop(operation_key,None)
        service.release()
    def put(value):
        blocked_since=time.monotonic()
        while not cancelled.is_set():
            try:chunks.put(value,timeout=.25);return True
            except queue.Full:
                # A paused/slow client keeps a bounded queue, not an ever-growing
                # buffer. Stop only after the configured interval with no room
                # for another chunk; ordinary short buffering must drain fully.
                if time.monotonic()-blocked_since>stream_idle:
                    cleanup('client_stalled');return False
        return False
    # Decode credentials once inside the request context, never in background
    # Flask-less threads. This copy is local and never logged or returned.
    def connect_worker():
        def register(cam):
            with lock:
                if cancelled.is_set():return False
                state['cam']=cam
            return True
        cam=open_dvr_connection(plain_camera,plain_camera['password'],register)
        cam.timeout=10
        cam.archive_idle_timeouts=max(2,math.ceil(stream_idle/10))
        try:cam.socket.settimeout(min(10,stream_idle/3))
        except Exception:pass
        with lock:
            if cancelled.is_set():cam.close();return None
            state['cam']=cam
        return cam
    def source(from_file_start=False, startup_timeouts=None):
        for index, record in enumerate(records):
            if cancelled.is_set():return
            frame_base = state['frames']
            state['transfer_stage'] = 'connect'
            cam=connect_worker()
            if cam is None:return
            try:
                left=max(start,record['BeginTime']);right=min(end,record['EndTime'])
                if from_file_start and index == 0:
                    left = record['BeginTime']
                file_ref = hashlib.sha256(record['FilePath'].encode()).hexdigest()[:12]
                report('file_selected', file_ref=file_ref, requested_start=left, file_start=record['BeginTime'])
                state['transfer_stage'] = 'claim'
                def observe(stage, **details):
                    if stage == 'empty_packet':
                        state['empty_packets'] = state.get('empty_packets', 0) + 1
                        return
                    state['transfer_stage'] = stage
                    report(stage, file_ref=file_ref, **details)
                def near_end():
                    return index == 0 and not audio and archive_near_index_end(
                        state['metadata'], state['frames'] - frame_base, record, right)
                yield from dvrip_playback_chunks(cam,record['FilePath'],left,right,mode='files',
                                                channel=int(cam_info.get('channel',0)),cancel=cancelled,
                                                observe=observe,startup_timeouts=startup_timeouts if index == 0 else None,
                                                near_end=near_end)
            finally:close_cam()
    def worker():
        proc=None;frames=None;reader=None
        try:
            metadata=state['metadata']
            parser = iter_dvr_audio_frames if audio else iter_dvr_video_frames
            can_retry = not (as_attachment or audio) and len(records) == 1
            rewind = can_retry and records[0]['BeginTime'] < start
            frames = parser(source(startup_timeouts=2 if can_retry else None), metadata)
            try:
                first = next(frames, None)
            except (TimeoutError, ConnectionError):
                if not can_retry or cancelled.is_set() or state.get('transfer_stage') not in ('download_sent', 'first_packet'):
                    raise
                first = None
            if first is None and can_retry and not cancelled.is_set() and (rewind or state.get('transfer_stage') == 'download_sent'):
                frames.close()
                metadata.clear()
                report('retry_from_file_start' if rewind else 'retry_same_file', previous_stage=state.get('transfer_stage'))
                frames = parser(source(from_file_start=rewind), metadata)
                first = next(frames, None)
                if first is not None and rewind:
                    metadata.setdefault('start_time', records[0]['BeginTime'])
                    state['retried_from_start'] = True
            if cancelled.is_set():
                return
            if first is None:
                code = 'no_decodable_media' if state.get('transfer_stage') == 'first_packet' else 'no_media_packets'
                raise ArchiveTransferError(code, 'Запись найдена, но регистратор не передал кадры' if not audio else 'Запись найдена, но звук недоступен')
            state['frames'] = 1
            fmt,data=first
            state['transfer_stage'] = 'first_frame'
            report('first_frame', source_codec=fmt)
            reordered = fmt == 'h264' and export_format in ('mp4','mkv') and h264_reorders_frames(
                data, app.config.get('FFPROBE') or shutil.which('ffprobe'))
            compatible = reordered or (not (as_attachment or audio) and (fmt in ('hevc','m4v') or state.get('retried_from_start', False)))
            if compatible:
                from wvw.encoding import check_resource_budget, video_encoder
                with app.app_context():
                    try:
                        check_resource_budget()
                    except ValueError as exc:
                        state.update(error=str(exc), error_status=429)
                        raise
                    video_options = video_encoder(ffmpeg) + ['-pix_fmt', 'yuv420p']
                    if reordered and metadata.get('fps'):
                        video_options += ['-vf', f"setpts=N/({metadata['fps']}*TB)"]
            else:
                video_options = ['-c:v', 'copy']
            state['source_codec'] = fmt
            state['output_codec'] = 'aac' if audio else 'mpeg4' if as_attachment and export_format == 'avi' else 'h264' if compatible else fmt
            if as_attachment and export_format=='original':
                if fmt not in {'h264','hevc'}:
                    state['error_status']=415
                    state['error']='Оригинальный экспорт доступен только для подтверждённого H.264/H.265'
                    raise ValueError(state['error'])
                state.update(extension='h264' if fmt=='h264' else 'h265',mime='video/h264' if fmt=='h264' else 'video/h265')
            elif as_attachment and export_format=='avi':state.update(extension='avi',mime='video/x-msvideo')
            elif as_attachment and export_format=='mkv':state.update(extension='mkv',mime='video/x-matroska')
            cmd=[ffmpeg,'-hide_banner','-loglevel','error','-fflags','+genpts+discardcorrupt','-err_detect','ignore_err','-probesize','32768','-analyzeduration','0','-f',fmt]
            if audio:cmd+=['-ar','8000','-ac','1']
            elif 1<=metadata.get('fps',0)<=120:
                # h264/hevc/m4v share FFmpeg's raw demuxer, whose default is
                # 25fps. Wrapper FPS supplies its fallback when SPS/VUI timing
                # is absent; do not force an output rate or duplicate frames.
                cmd+=['-framerate',str(metadata['fps'])]
            cmd+=['-threads',str(limits['ffmpeg_threads']),'-i','pipe:0','-threads',str(limits['ffmpeg_threads'])]
            # Prefer the DVRIP keyframe timestamp only when it is consistent
            # with the OPFileQuery time range. A stale device clock (e.g. 2007
            # for a 2026 file) must never become a multi-year FFmpeg seek.
            actual_dt = validated_archive_start_time(metadata, records[0])
            if metadata.get('start_time_source') == 'ignored_untrusted':
                report('timestamp_ignored', reported_start=metadata.get('reported_start_time'),
                       file_start=records[0]['BeginTime'], file_end=records[0]['EndTime'],
                       reason='DVRIP timestamp outside OPFileQuery file interval; using recorder StartTime')
            requested_dt = datetime.strptime(start, '%Y-%m-%d %H:%M:%S')
            file_begin = datetime.strptime(records[0]['BeginTime'], '%Y-%m-%d %H:%M:%S')
            file_end = datetime.strptime(records[0]['EndTime'], '%Y-%m-%d %H:%M:%S')
            offset = (requested_dt - actual_dt).total_seconds() if actual_dt else 0.0
            file_duration = max(0.0, (file_end - file_begin).total_seconds())
            use_local_seek = bool(actual_dt and (offset > 1 or (offset > 0 and state.get('retried_from_start'))))
            if use_local_seek and (offset < 0 or offset > file_duration + 120):
                report('seek_ignored', seek_seconds=round(offset, 3), file_duration=round(file_duration, 3))
                use_local_seek = False
            if use_local_seek:
                cmd += ['-ss', f'{offset:.3f}']
            output_start = requested_dt if use_local_seek else (actual_dt or requested_dt)
            state['output_start'] = output_start.strftime('%Y-%m-%d %H:%M:%S')
            if operation_key:
                with service.lock:
                    operation = service.operations.get(operation_key)
                    if operation and operation.get('cancel') is cleanup:
                        operation['output_start'] = state['output_start']
            requested_duration = max(0.0, (datetime.strptime(end,'%Y-%m-%d %H:%M:%S') - requested_dt).total_seconds())
            if as_attachment or state.get('retried_from_start') or use_local_seek:
                cmd += ['-t', f'{requested_duration:.3f}']
            if audio:cmd+=['-vn','-c:a','aac','-b:a','64k','-f','adts','pipe:1']
            elif as_attachment and export_format=='original':cmd+=['-map','0:v:0','-c:v','copy','-an','-f',fmt,'pipe:1']
            elif as_attachment and export_format=='avi':cmd+=['-map','0:v:0','-c:v','mpeg4','-q:v','4','-pix_fmt','yuv420p','-an','-f','avi','pipe:1']
            elif as_attachment and export_format=='mkv':cmd+=['-map','0:v:0',*video_options,'-an','-f','matroska','pipe:1']
            else:cmd+=['-map','0:v:0',*video_options,'-an','-movflags','frag_keyframe+empty_moov+default_base_moof','-frag_duration','1000000','-flush_packets','1','-f','mp4','pipe:1']
            proc=subprocess.Popen(cmd,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,bufsize=0)
            with lock:state['proc']=proc
            if cancelled.is_set():return
            def errors():
                try:
                    for line in iter(proc.stderr.readline,b''):
                        if line:log.debug('Archive remux: %s',line.decode(errors='replace').strip()[:350])
                except Exception:pass
            def output():
                try:
                    while not cancelled.is_set():
                        part=proc.stdout.read(32768)
                        if not part or not put(part):break
                        state['bytes_out']+=len(part)
                except Exception:pass
            threading.Thread(target=errors,daemon=True,name='archive-stderr').start()
            reader=threading.Thread(target=output,daemon=True,name='archive-output');reader.start()
            if not _write_all(proc.stdin,data,cancelled):return
            for next_fmt,data in frames:
                if next_fmt!=fmt:raise RuntimeError('Кодек записи изменился внутри выбранного фрагмента')
                state['frames']+=1
                if cancelled.is_set() or proc.poll() is not None:break
                if not _write_all(proc.stdin,data,cancelled):break
            try:proc.stdin.close()
            except Exception:pass
            # stdout can legitimately block on browser/network backpressure.
            # Keep the last fragments until fully drained or explicitly stopped;
            # fixed 20s/3s deadlines truncated slow downloads after stdin EOF.
            while not cancelled.is_set():
                try:proc.wait(timeout=.25);break
                except subprocess.TimeoutExpired:continue
            if not cancelled.is_set() and isinstance(proc.poll(),int) and proc.poll()!=0:
                raise RuntimeError("FFmpeg завершился с ошибкой")
            while reader and reader.is_alive() and not cancelled.is_set():
                reader.join(timeout=.25)
        except Exception as exc:
            if not cancelled.is_set():
                details = failure_details(exc)
                if isinstance(exc, ArchiveTransferError):
                    details.update(error_code=exc.code, description=str(exc))
                report('failed', level='error', stage=state.get('transfer_stage', 'connect'), **details)
                state['error']=state['error'] or details['description']
                log.warning('Archive transfer failed for device %s: %s',cam_info.get('id'),type(exc).__name__)
        finally:
            if frames:
                try:frames.close()
                except Exception:pass
            close_cam()
            if proc:
                if proc.poll() is None:
                    try:proc.terminate()
                    except Exception:pass
                for stream in (proc.stdin,proc.stdout,proc.stderr):
                    try:stream.close()
                    except Exception:pass
            reason = state.get('close_reason') or ('failed' if state['error'] else 'completed')
            report('closed',frames=state['frames'],bytes_out=state['bytes_out'],
                           fps=state['metadata'].get('fps'),actual_start=state['metadata'].get('start_time'),audio=audio,cancelled=cancelled.is_set(),
                           source_codec=state.get('source_codec'),output_codec=state.get('output_codec'),
                           ffmpeg_returncode=proc.poll() if proc else None,close_reason=reason,
                           empty_packets=state.get('empty_packets', 0), last_stage=state.get('transfer_stage'),
                           result='failed' if reason in {'startup_timeout', 'failed'} else 'cancelled' if cancelled.is_set() else 'completed')
            put(None)
    if operation_key:
        with service.lock:
            if operation_key in service.cancelled or operation_key in service.operations:
                cleanup();return jsonify(error='Запрос архива отменён или уже запущен'),409
            service.operations[operation_key]={'camera':str(cam_info['id']),'cancel':cleanup,'username':policy_name,'attachment':as_attachment,'auth_epoch':policy_epoch}
    worker_thread=threading.Thread(target=worker,daemon=True,name='archive-transfer');state['worker']=worker_thread;worker_thread.start()
    try:first=chunks.get(timeout=startup_timeout)
    except queue.Empty:
        cleanup('startup_timeout')
        return jsonify(error='Запись найдена, но видео не поступило вовремя.', trace=trace),504
    if first is None:
        message=state['error'] or 'В записи нет поддерживаемого медиа';cleanup('failed');return jsonify(error=message, trace=trace),state['error_status']
    remember_media_health(service.runtime,cam_info,archive_sources={str(cam_info["id"]):time.monotonic()})
    def generate():
        try:
            if not policy_allowed():
                if as_attachment:raise RuntimeError('Доступ к фрагменту отозван')
                return
            yield first
            last=time.monotonic()
            complete=False
            while not cancelled.is_set():
                try:part=chunks.get(timeout=1)
                except queue.Empty:
                    if not worker_thread.is_alive():
                        break
                    if time.monotonic()-last>stream_idle:
                        report('stream_idle_timeout', level='warning', idle_seconds=stream_idle,
                               frames=state['frames'], bytes_out=state['bytes_out'],
                               last_stage=state.get('transfer_stage'))
                        cleanup('stream_idle_timeout')
                        break
                    continue
                if part is None:
                    complete=not state['error']
                    break
                if not policy_allowed():break
                last=time.monotonic();yield part
            if as_attachment and not complete:raise RuntimeError('Передача фрагмента не завершена')
        finally:cleanup()
    headers={'Cache-Control':'no-store','X-Accel-Buffering':'no','Accept-Ranges':'none','X-VWSHub-Archive-Camera':str(cam_info['id']),'X-VWSHub-Archive-Channel':str(cam_info.get('channel',0))}
    if state['metadata'].get('fps'):headers['X-VWSHub-Archive-Frame-Rate']=str(state['metadata']['fps'])
    if state['metadata'].get('start_time'):headers['X-VWSHub-Archive-Actual-Start']=state['metadata']['start_time']
    if state.get('output_start'):headers['X-VWSHub-Archive-Output-Start']=state['output_start']
    if as_attachment:
        name=secure_filename(str(cam_info.get('name') or cam_info['id'])) or 'camera'
        stamp=lambda t:datetime.strptime(t,'%Y-%m-%d %H:%M:%S').strftime('%Y%m%d_%H%M%S')
        extension=state['extension']
        headers['Content-Disposition']=f'attachment; filename="{name}_{stamp(start)}-{stamp(end)}.{extension}"'
    response=Response(stream_with_context(generate()),mimetype='audio/aac' if audio else state['mime'],headers=headers)
    response.call_on_close(cleanup)
    return response


def register_media(app, rt):
    service=MediaService(app,rt);app.extensions['vwshub_media']=service
    bp=Blueprint('media',__name__)
    def authorized(cam_id,archive=False):
        user=rt.current_user()
        if not user:return None,(jsonify(error='Требуется авторизация'),401)
        cam=rt.get_camera(str(cam_id or ''))
        if not cam:return None,(jsonify(error='Камера не найдена'),404)
        if request.endpoint=='media.stop_live':return cam,None
        if not rt.can_access_camera(user,str(cam['id'])):return None,(jsonify(error='Камера не предоставлена пользователю'),403)
        if archive and not rt.can_access_archive(user):return None,(jsonify(error='Доступ к архиву запрещён'),403)
        if not archive and request.endpoint not in {'media.stop_live'} and not features(user)['live']:
            return None,(jsonify(error='Просмотр Live запрещён'),403)
        if archive and cam.get('recorder_id'):
            parent = rt.catalog_index()['parents'].get(cam['recorder_id'])
            try:
                cam = archive_source(cam, parent)
            except ValueError as exc:
                return None, (jsonify(error=str(exc)), 400)
        if archive and cam.get('protocol','dvrip')!='dvrip':return None,(jsonify(error='Архив XMEye доступен для DVRIP-каналов'),400)
        if archive and not session.get('archive_consumer'):session['archive_consumer']=uuid.uuid4().hex
        return cam,None
    def range_args():
        start=normalize_time(request.args.get('start'));end=normalize_time(request.args.get('end'))
        if start>=end:raise ValueError('Начало периода должно быть раньше конца')
        return start,end
    def live_consumer(value=None):
        if value is not None:
            if not isinstance(value,str) or not re.fullmatch(r'[a-f0-9]{32}',value):raise ValueError('Некорректный идентификатор зрителя Live')
            return rt.current_user()['username']+':'+value
        if 'live_consumer' not in session:session['live_consumer']=uuid.uuid4().hex
        return rt.current_user()['username']+':'+session['live_consumer']
    @bp.get('/api/live/audio/capabilities')
    def live_audio_capabilities():
        cam,err=authorized(request.args.get('cam_id'))
        if err:return err
        try:return jsonify(live_audio=service.live_audio_capabilities(cam,request.args.get('stream','main'),request.args.get('refresh')=='1'))
        except ValueError as exc:return jsonify(error=str(exc)),400
    @bp.get('/api/live/capabilities')
    def live_video_capabilities():
        cam,err=authorized(request.args.get('cam_id'))
        if err:return err
        try:return jsonify(live_video=service.live_video_capabilities(cam,request.args.get('stream','main')),
                           hevc_support=rt.settings().get('hevc_support') is True)
        except ValueError as exc:return jsonify(error=str(exc)),400
    @bp.post('/api/live/stop')
    def stop_live():
        body=request.get_json(silent=True)
        if not isinstance(body,dict):return jsonify(error='Ожидается JSON-объект'),400
        cam,err=authorized(body.get('cam_id'))
        if err:return err
        stream=body.get('stream','main')
        if not isinstance(stream,str) or stream not in {'main','sub','audio-main','audio-sub'}:
            return jsonify(error='Неизвестный профиль Live'),400
        container=body.get('container','ts')
        if not isinstance(container,str) or container not in {'ts','fmp4'} or (stream.startswith('audio-') and container!='ts'):
            return jsonify(error='Неверный формат Live'),400
        try:owner=live_consumer(body.get('consumer'))
        except ValueError as exc:return jsonify(error=str(exc)),400
        service.live.release(cam['id'],stream,owner,container)
        return jsonify(success=True)
    @bp.get('/live/<cam_id>/<stream>/index.m3u8')
    def live_playlist(cam_id,stream):
        cam,err=authorized(cam_id)
        if err:return err
        if stream not in {'main','sub','audio-main','audio-sub'}:return jsonify(error='Неизвестный профиль Live'),400
        container=request.args.get('container','ts')
        if container not in {'ts','fmp4'} or (stream.startswith('audio-') and container!='ts'):return jsonify(error='Неверный формат Live'),400
        consumer=request.args.get('consumer')
        try:lease=live_consumer(consumer)
        except ValueError as exc:return jsonify(error=str(exc)),400
        try:
            began=time.monotonic()
            transcode_video = False
            if not stream.startswith('audio-'):
                video_caps = service.live_video_capabilities(cam, stream)
                actual_codec = video_caps.get('codec')
                if container == 'fmp4' and actual_codec != 'hevc':
                    return jsonify(error='HEVC этого Live-профиля не подтверждён'),409
                # Use the H.264 TS path for HEVC and H.264 streams with B-frames.
                # The browser may be HTTP-only or may not expose the HEVC WebCodecs
                # stack; it must still receive a decodable stream.
                transcode_video = container == 'ts' and (
                    actual_codec == 'hevc' or
                    (actual_codec == 'h264' and int(video_caps.get('has_b_frames') or 0) > 0)
                )
            if stream.startswith('audio-'):
                if not service.live_audio_capabilities(cam,stream.removeprefix('audio-'))['supported']:
                    return jsonify(error='Аудиодорожка этого Live-профиля не подтверждена'),409
                # Serialize ownership changes after the potentially slow probe:
                # concurrent requests from one wall must not retain two sounds.
                with service.audio_start_lock:
                    with service.live.lock:
                        for key,item in list(service.live.streams.items()):
                            if key!=(cam_id,stream,container) and key[1].startswith('audio-') and lease in item.get('leases',{}):service.live.release(key[0],key[1],lease,key[2])
                    item=service.live.ensure(cam_id,stream,lease,container,transcode_video=False)
            else:item=service.live.ensure(cam_id,stream,lease,container,transcode_video=transcode_video)
            playlist=item['directory']/'index.m3u8'
            playlist_ready, process_code = wait_for_live_playlist(item, playlist)
            if not playlist_ready:
                if not item.get('reported_failure'):
                    item['reported_failure'] = True
                    details = live_failure_details(item)
                    if process_code is None and details['error_code'] == 'device_operation':
                        details.update(error_code='playlist_pending', description='Первый сегмент потока ещё не готов')
                    hardware_event(rt,'live.audio_failed' if stream.startswith('audio-') else 'live.failed',cam,
                                   level='warning' if process_code is None else 'error',
                                   channel_id=str(cam['id']), stream=stream, ffmpeg_returncode=process_code,
                                   stage='playlist_wait' if process_code is None else 'ffmpeg_exit',
                                   duration_ms=round((time.monotonic()-began)*1000), **details)
                return jsonify(error='Подготовка потока продолжается' if process_code is None else 'Источник завершил передачу',
                               reason_code='playlist_pending' if process_code is None else 'ffmpeg_exit'),503
            if not item.get('reported_ready'):
                item['reported_ready']=True;hardware_event(rt,'live.audio_ready' if stream.startswith('audio-') else 'live.ready',cam,channel_id=str(cam['id']),stream=stream,stage='playlist_ready',duration_ms=round((time.monotonic()-began)*1000))
            if consumer or container=='fmp4':
                query='?'+urlencode({**({'consumer':consumer} if consumer else {}),'container':container})
                lines=[]
                for line in playlist.read_text(encoding='utf-8').splitlines():
                    if line.startswith('#EXT-X-MAP:'):line=re.sub(r'URI="init\.mp4"',f'URI="init.mp4{query}"',line)
                    elif re.fullmatch(r'seg_\d+\.(?:ts|m4s)',line):line+=query
                    lines.append(line)
                return Response('\n'.join(lines)+'\n',mimetype='application/vnd.apple.mpegurl',headers={'Cache-Control':'no-store'})
            return send_from_directory(item['directory'],'index.m3u8',mimetype='application/vnd.apple.mpegurl',max_age=0)
        except (ValueError,RuntimeError) as exc:return jsonify(error=str(exc)),503
        except OSError:return jsonify(error='Поток остановлен или переключён'),503
    @bp.get('/live/<cam_id>/<stream>/<path:filename>')
    def live_segment(cam_id,stream,filename):
        cam,err=authorized(cam_id)
        if err:return err
        container=request.args.get('container','ts')
        if stream not in ('main','sub','audio-main','audio-sub') or container not in {'ts','fmp4'} or (stream.startswith('audio-') and container!='ts'):return jsonify(error='Сегмент не найден'),404
        if container=='ts' and re.fullmatch(r'seg_\d+\.ts',filename):mimetype='video/mp2t'
        elif container=='fmp4' and filename=='init.mp4':mimetype='video/mp4'
        elif container=='fmp4' and re.fullmatch(r'seg_\d+\.m4s',filename):mimetype='video/iso.segment'
        else:return jsonify(error='Сегмент не найден'),404
        try:owner=live_consumer(request.args.get('consumer'))
        except ValueError as exc:return jsonify(error=str(exc)),400
        with service.live.lock:
            item=service.live.streams.get((cam_id,stream,container))
            if not item:return jsonify(error='Поток не запущен'),404
            item.setdefault('leases',{})[owner]=time.monotonic()
            directory=item['directory']
        return send_from_directory(directory,filename,mimetype=mimetype,max_age=0)
    @bp.get('/api/recordings')
    def recordings():
        cam,err=authorized(request.args.get('cam_id'),True)
        if err:return err
        try:
            start,end=range_args();mode=request.args.get('mode','files')
            if mode not in ('files','time'):raise ValueError('Неизвестный режим архива')
            records=service.query_files(cam,start,end)
            return jsonify(records if mode=='files' else _group_recordings(records))
        except (ValueError,TypeError,AttributeError) as exc:return jsonify(error=str(exc)),400
        except ArchiveTransferError as exc:return jsonify(error=str(exc),error_code=exc.code),502
        except Exception:return jsonify(error='Не удалось получить записи выбранного канала'),502
    def archive_response(attachment=False,audio=False):
        cam,err=authorized(request.args.get('cam_id'),True)
        if err:return err
        if attachment and not rt.can_export_archive():return jsonify(error='Скачивание архива не разрешено администратором'),403
        try:
            if attachment and request.args.get('format',rt.settings().get('archive_format','mp4')) not in {'mp4','mkv','avi','original'}:
                return jsonify(error='Формат архива: mp4, mkv, avi или original; H265X не поддерживается'),400
            start,end=range_args();path=(request.args.get('path') or '').strip()
            if len(path)>2048 or '\x00' in path:raise ValueError('Некорректный путь записи')
            if request.args.get('mode','files') not in ('files','time'):raise ValueError('Неизвестный режим архива')
            if audio and not service.audio_capabilities(cam,refresh=True)['supported']:return jsonify(error='Устройство не подтвердило поддерживаемый включённый микрофон'),409
            records=service.resolve(cam,start,end,path)
            # A single playback file is never replaced by a ByTime/channel-0 request.
            if not attachment and not path:raise ValueError('Для просмотра выберите точный файл архива')
            rt.audit('archive.download' if attachment else 'archive.audio' if audio else 'archive.playback',{'device_id':cam['id'],'start':start,'end':end,'files':len(records)})
            return create_archive_response(cam,records,start,end,attachment,audio,request.args.get('format'))
        except (ValueError,TypeError,AttributeError) as exc:return jsonify(error=str(exc)),400
        except Exception:return jsonify(error='Не удалось открыть архив выбранного канала'),502
    @bp.get('/api/playback')
    def playback():return archive_response()
    @bp.get('/api/download')
    def download():return archive_response(True)
    @bp.get('/api/archive/audio')
    def archive_audio():return archive_response(audio=True)
    @bp.post('/api/archive/stop')
    def stop_archive():
        value=request.get_json(silent=True) or {};cam,err=authorized(value.get('cam_id'),True)
        if err:return err
        play_id=value.get('play_id','')
        if not isinstance(play_id,str) or not re.fullmatch(r'[A-Za-z0-9_-]{8,100}',play_id):return jsonify(error='Некорректный идентификатор архивного сеанса'),400
        service.cancel_operation(session.get('archive_consumer'),play_id,cam['id'])
        return jsonify(success=True)
    @bp.get('/api/archive/session')
    def archive_session():
        cam,err=authorized(request.args.get('cam_id'),True)
        if err:return err
        play_id=request.args.get('play_id','')
        if not re.fullmatch(r'[A-Za-z0-9_-]{8,100}',play_id):
            return jsonify(error='Некорректный идентификатор архивного сеанса'),400
        with service.lock:
            operation=service.operations.get((session.get('archive_consumer'),play_id))
            if not operation or operation.get('camera')!=str(cam['id']) or operation.get('username')!=rt.current_user()['username']:
                return jsonify(error='Архивный сеанс не найден'),404
            output_start=operation.get('output_start')
        return jsonify(output_start=output_start)
    @bp.get('/api/archive/capabilities')
    def archive_capabilities():
        cam,err=authorized(request.args.get('cam_id'),True)
        if err:return err
        try:return jsonify(export_formats=['mp4','avi','original'],audio=service.audio_capabilities(cam,refresh=request.args.get('refresh')=='1'),streaming={'download_mode':'ByName','buffer_mb':resources()['archive_buffer_mb'],'idle_seconds':resources()['archive_idle_seconds'],'fragment_seconds':1})
        except Exception:return jsonify(audio={'enabled':False,'supported':False,'reason':'Не удалось прочитать состояние микрофона'})
    @bp.get('/api/cameras/<cam_id>/snapshot')
    def camera_snapshot(cam_id):
        cam,err=authorized(cam_id)
        if err:return err
        ffmpeg=shutil.which('ffmpeg')
        if not ffmpeg:return jsonify(error='FFmpeg не установлен'),503
        fmt=request.args.get('format',rt.settings().get('snapshot_format','jpeg')).lower()
        codecs={'jpeg':('mjpeg','image/jpeg','jpg'),'png':('png','image/png','png'),'webp':('libwebp','image/webp','webp')}
        if fmt not in codecs:return jsonify(error='Формат снимка: jpeg, png или webp'),400
        codec,mime,extension=codecs[fmt]
        try:
            result=subprocess.run([ffmpeg,'-hide_banner','-loglevel','error','-rtsp_transport','tcp','-i',service.live.input_url(cam,'main'),'-frames:v','1','-threads',str(resources()['ffmpeg_threads']),'-an','-c:v',codec,'-f','image2pipe','pipe:1'],capture_output=True,timeout=15)
            if result.returncode or not result.stdout:return jsonify(error='Не удалось получить снимок камеры'),502
            current=rt.current_user()
            persisted=next((u for u in rt.store.get_users() if u.get('username')==(current or {}).get('username')),None)
            if not persisted or persisted.get('active') is False or not features(persisted)['live'] or not rt.can_access_camera(persisted,cam_id):
                return jsonify(error='Доступ к камере отозван'),403
            return Response(result.stdout,mimetype=mime,headers={'Cache-Control':'no-store','Content-Disposition':f'attachment; filename="camera_{cam_id}_{int(time.time())}.{extension}"'})
        except subprocess.TimeoutExpired:return jsonify(error='Камера не ответила на запрос снимка'),504
        except LiveMediaError:return jsonify(error='Локальный медиасервис Live недоступен'),503
    @bp.post('/api/cameras/test')
    def test_camera():
        me=rt.current_user()
        if not me or me.get('role')!='admin':return jsonify(error='Требуются права администратора'),403
        body=request.get_json(silent=True) or {}
        existing=rt.get_camera(str(body.get('id',''))) or {}
        draft={**existing,**{k:v for k,v in body.items() if k in {'ip','protocol','username','port','rtsp_port','rtsp_host','rtsp_path','rtsp_sub_path','channel'}}}
        password=body.get('password')
        draft['password']=rt.enc_pwd(password) if password else existing.get('password','')
        try:
            if not isinstance(draft.get('ip'),str) or not draft['ip'].strip() or re.search(r'[\s/@?#\\]',draft['ip']):raise ValueError('Укажите IP-адрес или имя узла')
            if draft.get('rtsp_host') and (not isinstance(draft['rtsp_host'],str) or not re.fullmatch(r'[A-Za-z0-9_.:-]+',draft['rtsp_host']) or '..' in draft['rtsp_host']):raise ValueError('Некорректный узел RTSP')
            if draft.get('protocol') not in ('dvrip','onvif'):raise ValueError('Укажите протокол устройства')
            for key,default in [('port',34567 if draft['protocol']=='dvrip' else 80),('rtsp_port',554)]:
                draft[key]=int(draft.get(key) or default)
                if not 1<=draft[key]<=65535:raise ValueError('Порт должен быть от 1 до 65535')
            if draft['protocol']=='dvrip':
                connection=dvr_connect(draft)
                try:return jsonify(ok=True,message='Регистратор подтвердил авторизацию')
                finally:connection.close()
            ffmpeg=shutil.which('ffmpeg')
            if not ffmpeg:return jsonify(ok=False,error='FFmpeg не установлен'),503
            namespace="probe-"+uuid.uuid4().hex[:12]
            local_input=service.live.input_url(draft,'main',namespace=namespace)
            try:
                result=subprocess.run([ffmpeg,'-hide_banner','-loglevel','error','-rtsp_transport','tcp','-i',local_input,'-frames:v','1','-an','-f','null','-'],capture_output=True,timeout=15)
            finally:
                source_manager=service.live.source_manager
                if source_manager is not None and hasattr(source_manager,'remove_source'):
                    source_manager.remove_source(draft,'main',namespace=namespace)
            return jsonify(ok=result.returncode==0,**({'error':'Камера не передала видеокадр'} if result.returncode else {'message':'Видеопоток получен'}))
        except ValueError as exc:return jsonify(error=str(exc)),400
        except subprocess.TimeoutExpired:return jsonify(ok=False,error='Устройство не ответило за отведённое время'),504
        except Exception:return jsonify(ok=False,error='Проверьте адрес, протокол и учётные данные устройства'),502
    app.register_blueprint(bp)
    return service

