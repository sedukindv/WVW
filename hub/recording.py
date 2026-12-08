"""WVW-owned recording, finalized segment index and bounded retention.

Only FFmpeg's completed-segment manifest is indexed while a writer is running.
File duration is measured with FFprobe. Incomplete segments remain .part files;
after an unclean stop, recovery validates each file before exposing it.
"""
from __future__ import annotations

import atexit
import csv
import hashlib
import json
import math
import os
import re
import shutil
import sqlite3
import subprocess
import threading
import time
import uuid
from collections import deque
from contextlib import contextmanager
from pathlib import Path

from . import aurora_settings


class RecordingError(RuntimeError):
    pass


class RecordingService:
    def __init__(self, app, runtime):
        self.app, self.runtime = app, runtime
        self.root = (runtime.store.base_dir / "media" / "entry").resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.index = self.root / "index.sqlite3"
        self.lock = threading.RLock()
        self.workers = {}
        self.pins = {}
        self.errors = {}
        self.retry_after = {}
        self.closed = threading.Event()
        self.suspended = threading.Event()
        self._leader = None
        with self.database() as con:
            con.execute("PRAGMA journal_mode=WAL")
            con.execute("CREATE TABLE IF NOT EXISTS recordings (id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, path TEXT UNIQUE NOT NULL, start REAL NOT NULL, duration REAL NOT NULL, size INTEGER NOT NULL, codec TEXT, audio INTEGER NOT NULL)")
            con.execute("CREATE INDEX IF NOT EXISTS recording_time ON recordings(channel_id,start)")
            if 'offset' not in {row['name'] for row in con.execute('PRAGMA table_info(recordings)')}:
                con.execute('ALTER TABLE recordings ADD COLUMN offset REAL NOT NULL DEFAULT 0')

    @contextmanager
    def database(self):
        con = sqlite3.connect(self.index, timeout=20)
        con.row_factory = sqlite3.Row
        try:
            with con:
                yield con
        finally:
            con.close()

    def config(self):
        with self.app.app_context():
            return {**aurora_settings.get("recording"), "max_record": aurora_settings.get("media")["max_record"]}

    def binary(self, name):
        return self.app.config.get(name.upper()) or shutil.which(name)

    def path(self, relative):
        path = (self.root / relative).resolve()
        if not path.is_relative_to(self.root) or path == self.root:
            raise RecordingError("Небезопасный путь записи")
        return path

    def _claim(self):
        """One writer service per data directory, including multi-process servers."""
        with self.lock:
            if self._leader is not None:
                return
            handle = (self.root / ".writer.lock").open("a+b")
            if handle.tell() == 0:
                handle.write(b"0")
                handle.flush()
            handle.seek(0)
            try:
                if os.name == "nt":
                    import msvcrt
                    msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                handle.close()
                raise RecordingError("Запись обслуживается другим процессом WVW. Используйте один процесс сервера с потоками.") from None
            self._leader = handle

    def probe(self, path):
        binary = self.binary("ffprobe")
        if not binary:
            raise RecordingError("Для записи необходим FFprobe")
        result = subprocess.run([binary, "-v", "error", "-show_format", "-show_streams", "-show_packets",
            "-show_entries","packet=stream_index,pts_time,duration_time", "-of", "json", str(path)],
            capture_output=True, timeout=20, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if result.returncode:
            raise RecordingError("Сегмент не завершён или повреждён")
        try:
            data = json.loads(result.stdout)
            streams = data.get("streams", [])
            video = next(s for s in streams if s.get("codec_type") == "video")
            packets=[p for p in data.get('packets',[]) if p.get('stream_index')==video.get('index') and p.get('pts_time') is not None]
            if not packets:raise ValueError()
            offset=min(float(p['pts_time']) for p in packets)
            packet_duration=max(float(p['pts_time'])+float(p.get('duration_time') or 0) for p in packets)-offset
            # Some FFprobe builds omit duration_time on the final packet of
            # every segment. The packet span then loses one frame per file.
            stream_duration=float(video.get('duration') or 0)
            duration=max(packet_duration,stream_duration) if math.isfinite(stream_duration) else packet_duration
            if not math.isfinite(duration) or duration <= 0 or not video.get("width"):
                raise ValueError()
        except (ValueError, StopIteration, KeyError):
            raise RecordingError("В сегменте нет завершённого видео") from None
        return {"duration": duration, "offset":offset, "codec": video.get("codec_name", ""),
                "audio": any(s.get("codec_type") == "audio" for s in streams)}

    def index_file(self, path, channel_id, started):
        relative = str(path.resolve().relative_to(self.root))
        self.path(relative)
        info = self.probe(path)
        if path.name.endswith(".part"):
            complete = path.with_suffix("")
            if complete.exists():
                raise RecordingError("Файл завершённого сегмента уже существует")
            path.rename(complete)
            path = complete
            relative = str(path.relative_to(self.root))
        identifier = hashlib.sha256(relative.encode("utf-8")).hexdigest()[:32]
        with self.database() as con:
            con.execute("INSERT INTO recordings(id,channel_id,path,start,duration,size,codec,audio,offset) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET duration=excluded.duration,size=excluded.size,codec=excluded.codec,audio=excluded.audio,offset=excluded.offset",
                (identifier, channel_id, relative, float(started), info["duration"], path.stat().st_size, info["codec"], int(info["audio"]),info['offset']))
        return identifier

    def _index_completed(self, worker, final=False):
        try:
            rows = list(csv.reader(worker["manifest"].read_text(encoding="utf-8").splitlines()))
        except (OSError, UnicodeError, csv.Error):
            rows = []
        completed = {}
        for row in rows:
            if len(row) != 3:
                continue
            try:
                path = Path(row[0])
                if not path.is_absolute():
                    path = worker["folder"] / path
                path = path.resolve()
                if path.parent != worker["folder"] or not re.fullmatch(r"segment-\d{6}\.mp4\.part", path.name):
                    continue
                offset = float(row[1])
                if math.isfinite(offset) and offset >= 0:
                    completed[path] = worker["started"] + offset
            except (ValueError, OSError):
                continue
        if final:
            # A crash can omit the last CSV row. Its start follows completed
            # segments; FFprobe still has to validate the fragmented MP4.
            next_start = worker["started"]
            for path in sorted(worker["folder"].glob("segment-*.mp4*")):
                if path.name.endswith(".part"):
                    completed.setdefault(path, next_start)
                try:
                    listed_start = completed.get(path, completed.get(Path(str(path) + ".part"), next_start))
                    next_start = listed_start + self.probe(path)["duration"]
                except (RecordingError, OSError, subprocess.TimeoutExpired):
                    pass
        for path, started in sorted(completed.items()):
            if path.name in worker["indexed"] or not path.is_file():
                continue
            try:
                self.index_file(path, worker["channel_id"], started)
                worker["indexed"].add(path.name)
            except (RecordingError, OSError, subprocess.TimeoutExpired):
                # Retain the file for diagnostics/recovery; never advertise it
                # as a successful recording based on mtime alone.
                if final:
                    self.errors[worker["channel_id"]] = "Незавершённый сегмент сохранён для восстановления"

    def recover(self):
        self._claim()
        for metadata in self.root.glob("*/*/run.json"):
            try:
                data = json.loads(metadata.read_text(encoding="utf-8"))
                if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", data["channel_id"]):
                    continue
                folder = metadata.parent.resolve()
                self.path(str(folder.relative_to(self.root)))
                worker = {"folder": folder, "manifest": folder / "segments.csv", "started": float(data["started"]),
                          "channel_id": data["channel_id"], "indexed": set()}
                self._index_completed(worker, final=True)
                for path in folder.glob("*.mp4"):
                    relative = str(path.relative_to(self.root))
                    with self.database() as con:
                        known = con.execute("SELECT id FROM recordings WHERE path=?", (relative,)).fetchone()
                    if not known:
                        self.index_file(path, data["channel_id"], data["started"])
            except (ValueError, KeyError, OSError, RecordingError, subprocess.TimeoutExpired):
                continue

    def start(self, camera, owner, *, input_args=None, segment_seconds=None):
        from wvw.encoding import check_resource_budget
        with self.app.app_context():
            try:
                check_resource_budget()
            except ValueError as error:
                raise RecordingError(str(error)) from None
        channel_id = str(camera["id"])
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", channel_id):
            raise RecordingError("Некорректный канал")
        self._claim()
        cfg = self.config()
        self.enforce_retention(cfg)
        with self.lock:
            if self.closed.is_set() or self.suspended.is_set():
                raise RecordingError("Сервис записи остановлен")
            existing = self.workers.get(channel_id)
            if existing and existing["process"].poll() is None:
                return existing
            if sum(w["process"].poll() is None for w in self.workers.values()) >= cfg["max_record"]:
                raise RecordingError("Достигнут лимит одновременно записываемых каналов")
            binary = self.binary("ffmpeg")
            if not binary or not self.binary("ffprobe"):
                raise RecordingError("Для записи необходимы FFmpeg и FFprobe")
            usage = self.usage(cfg)
            if usage["used"] >= usage["quota"] or usage["free"] < 64 * 1024**2:
                raise RecordingError("Недостаточно места для записи")
            folder = self.root / channel_id / uuid.uuid4().hex
            folder.mkdir(parents=True)
            started = time.time()
            (folder / "run.json").write_bytes(json.dumps({"channel_id": channel_id, "started": started}).encode())
            manifest = folder / "segments.csv"
            command = [binary, "-hide_banner", "-loglevel", "warning", "-y"]
            if input_args is not None:
                if not self.app.config.get("RECORDING_TEST_INPUTS", False):
                    raise RecordingError("Тестовый источник отключён")
                command += list(input_args)
            else:
                from .media import build_rtsp_live_url
                url = build_rtsp_live_url(camera, self.runtime.dec_pwd(camera.get("password", "")), "main")
                command += ["-rtsp_transport", "tcp", "-rw_timeout", "10000000", "-i", url]
            command += ["-map", "0:v:0", "-map", "0:a?", "-c:v", "copy", "-c:a", "aac", "-f", "segment",
                "-segment_time", str(segment_seconds or cfg["segment_seconds"]), "-reset_timestamps", "1", "-segment_format", "mp4",
                "-segment_format_options", "movflags=+frag_keyframe+empty_moov+default_base_moof",
                "-segment_list", str(manifest), "-segment_list_type", "csv", str(folder / "segment-%06d.mp4.part")]
            try:
                process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            except OSError:
                raise RecordingError("Не удалось запустить FFmpeg") from None
            worker = {"channel_id": channel_id, "owner": owner, "folder": folder, "manifest": manifest, "started": started,
                "process": process, "indexed": set(), "tail": deque(maxlen=12), "stop_lock": threading.Lock()}
            self.workers[channel_id] = worker
            thread = threading.Thread(target=self._watch, args=(worker,), daemon=True, name="wvw-record-index")
            worker["thread"] = thread
            thread.start()
            threading.Thread(target=self._drain, args=(worker,), daemon=True, name="wvw-record-errors").start()
            self.errors.pop(channel_id, None)
            return worker

    def _drain(self, worker):
        try:
            for raw in iter(worker["process"].stderr.readline, b""):
                line = re.sub(r"(\w+://)[^\s/@]+(?::[^\s/@]*)?@", r"\1[redacted]@", raw.decode("utf-8", "replace"))
                worker["tail"].append(line[:500].strip())
        finally:
            worker["process"].stderr.close()

    def _watch(self, worker):
        process = worker["process"]
        while process.poll() is None:
            self._index_completed(worker)
            time.sleep(.5)
        self._index_completed(worker, final=True)
        if process.stdin:
            process.stdin.close()
        with self.lock:
            if self.workers.get(worker["channel_id"]) is worker:
                self.workers.pop(worker["channel_id"], None)
            if process.returncode:
                self.errors[worker["channel_id"]] = "FFmpeg завершился с ошибкой; проверьте диагностику оборудования"
                self.runtime.store.audit("system", "recording.failed", {"channel_id": worker["channel_id"], "exit": process.returncode, "details": list(worker["tail"])})

    def stop(self, channel_id):
        with self.lock:
            worker = self.workers.get(channel_id)
        if not worker:
            return
        with worker["stop_lock"]:
            process = worker["process"]
            if process.poll() is None:
                try:
                    process.stdin.write(b"q\n")
                    process.stdin.flush()
                    process.wait(timeout=8)
                except (OSError, ValueError, subprocess.TimeoutExpired):
                    process.terminate()
                    try:
                        process.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=3)
            worker["thread"].join(timeout=25)

    def rows(self, channel_id=None, start=None, end=None, limit=10000):
        query, args = "SELECT * FROM recordings WHERE 1=1", []
        if channel_id:
            query += " AND channel_id=?"
            args.append(channel_id)
        if start is not None:
            query += " AND start+duration>?"
            args.append(start)
        if end is not None:
            query += " AND start<?"
            args.append(end)
        with self.database() as con:
            return [dict(row) for row in con.execute(query + " ORDER BY start LIMIT ?", (*args, min(10000, max(1, limit))))]

    def get(self, identifier):
        with self.database() as con:
            row = con.execute("SELECT * FROM recordings WHERE id=?", (identifier,)).fetchone()
        return dict(row) if row else None

    @contextmanager
    def pinned(self, rows):
        with self.lock:
            for row in rows:
                self.pins[row["path"]] = self.pins.get(row["path"], 0) + 1
        try:
            yield
        finally:
            with self.lock:
                for row in rows:
                    self.pins[row["path"]] -= 1
                    if not self.pins[row["path"]]:
                        self.pins.pop(row["path"])

    def usage(self, cfg=None):
        cfg = cfg or self.config()
        used, count = 0, 0
        for path in self.root.glob("*/*/segment-*.mp4*"):
            try:
                if path.resolve().is_relative_to(self.root):
                    used += path.stat().st_size
                    count += 1
            except OSError:
                pass
        quota = int(cfg["quota_gb"]) * 1024**3
        return {"used": used, "count": count, "quota": quota, "percent": round(100*used/quota, 1),
                "free": shutil.disk_usage(self.root).free}

    def enforce_retention(self, cfg=None):
        cfg = cfg or self.config()
        cutoff = time.time() - cfg["keep_days"] * 86400 if cfg["keep_days"] else 0
        used = self.usage(cfg)["used"]
        quota = cfg["quota_gb"] * 1024**3
        with self.lock:
            for row in self.rows():
                expired = bool(cutoff and row["start"] + row["duration"] < cutoff)
                overflow = cfg["recycle"] and used >= quota * .98
                if not (expired or overflow) or row["path"] in self.pins:
                    continue
                try:
                    path = self.path(row["path"])
                    if path.exists():
                        path.unlink()
                    with self.database() as con:
                        con.execute("DELETE FROM recordings WHERE id=?", (row["id"],))
                    used -= row["size"]
                except (OSError, RecordingError):
                    continue
        if used >= quota or shutil.disk_usage(self.root).free < 32 * 1024**2:
            for identifier in list(self.workers):
                self.stop(identifier)

    def status(self):
        with self.lock:
            return [{"channel_id": key, "recording": w["process"].poll() is None, "started": w["started"]}
                    for key, w in self.workers.items()]

    def tick(self):
        if self.suspended.is_set() or getattr(self.runtime,"maintenance",False):
            return
        cfg = self.config()
        self.enforce_retention(cfg)
        users = self.runtime.user_catalog()
        from .aurora_api import scopes
        for identifier, worker in list(self.workers.items()):
            camera = self.runtime.get_camera(identifier)
            parent = self.runtime.catalog_index()["parents"].get((camera or {}).get("recorder_id"), {}).get("aurora", {})
            if not camera or not camera.get("enabled", True) or not parent.get("enabled", True):
                self.stop(identifier)
                continue
            if worker["owner"] == "system" and (not cfg["enabled"] or identifier not in cfg["channels"]):
                self.stop(identifier)
                continue
            owner = users.get(worker["owner"])
            if worker["owner"] != "system" and (not owner or not scopes(owner)["manual_record"] or not self.runtime.can_access_camera(owner, identifier)):
                self.stop(identifier)
        if cfg["enabled"]:
            for identifier in cfg["channels"]:
                if identifier in self.workers or self.retry_after.get(identifier, 0) > time.monotonic():
                    continue
                camera = self.runtime.get_camera(identifier)
                parent = self.runtime.catalog_index()["parents"].get((camera or {}).get("recorder_id"), {}).get("aurora", {})
                if not camera or not camera.get("enabled", True) or not parent.get("enabled", True):
                    continue
                try:
                    self.start(camera, "system")
                except RecordingError as exc:
                    self.errors[identifier] = str(exc)
                self.retry_after[identifier] = time.monotonic() + 30

    def run(self):
        try:
            self.recover()
        except RecordingError:
            return
        while not self.closed.is_set():
            try:
                self.tick()
            except Exception as exc:
                self.runtime.store.audit("system", "recording.service_error", {"error_type": type(exc).__name__})
            self.closed.wait(5)

    def close(self):
        self.closed.set()
        for identifier in list(self.workers):
            self.stop(identifier)
        with self.lock:
            if self._leader:
                self._leader.close()
                self._leader = None


def register_recording(app, runtime):
    service = RecordingService(app, runtime)
    app.extensions["wvw_recording"] = service
    if app.config.get("RECORDING_BACKGROUND", not app.testing):
        threading.Thread(target=service.run, daemon=True, name="wvw-record-service").start()
        atexit.register(service.close)
    return service
