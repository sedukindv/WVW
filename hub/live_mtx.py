"""Private loopback MediaMTX ingest used by VWSHub Live.

Recorder credentials are sent only to the loopback Control API as an RTSP
source configuration. FFmpeg and FFprobe consume a credential-free RTSP URL.
The companion MediaMTX instance must bind API and RTSP listeners to loopback.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import threading
import urllib.error
import urllib.parse
import urllib.request


class LiveMediaError(RuntimeError):
    """A sanitized error raised by the private Live media router."""


class MediaMTXClient:
    def __init__(self, api_url="http://127.0.0.1:19997", timeout=3):
        self.api_url = str(api_url).rstrip("/")
        self.timeout = float(timeout)
        self.username = os.getenv("VWSHUB_LIVE_MEDIAMTX_USER", "")
        self.password = os.getenv("VWSHUB_LIVE_MEDIAMTX_PASSWORD", "")

    def request(self, method, endpoint, payload=None):
        body = None if payload is None else json.dumps(payload).encode("utf-8")
        headers = {"Content-Type": "application/json"} if body is not None else {}
        if self.username:
            credential = f"{self.username}:{self.password}".encode("utf-8")
            headers["Authorization"] = "Basic " + base64.b64encode(credential).decode("ascii")
        request = urllib.request.Request(
            self.api_url + endpoint,
            data=body,
            headers=headers,
            method=method,
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                raw = response.read()
                if not raw:
                    return {}
                try:
                    return json.loads(raw.decode("utf-8"))
                except (ValueError, UnicodeDecodeError):
                    return {}
        except urllib.error.HTTPError as exc:
            # API bodies can echo an RTSP source URL. Never forward them.
            raise LiveMediaError(f"MediaMTX Control API ответил HTTP {exc.code}") from None
        except (OSError, urllib.error.URLError, TimeoutError) as exc:
            raise LiveMediaError(
                f"Локальный MediaMTX недоступен ({type(exc).__name__})"
            ) from None

    @staticmethod
    def _path(name):
        return urllib.parse.quote(str(name), safe="")

    def get_path(self, name):
        return self.request("GET", f"/v3/config/paths/get/{self._path(name)}")

    def add_path(self, name, config):
        return self.request("POST", f"/v3/config/paths/add/{self._path(name)}", config)

    def patch_path(self, name, config):
        return self.request("PATCH", f"/v3/config/paths/patch/{self._path(name)}", config)

    def delete_path(self, name):
        try:
            return self.request("DELETE", f"/v3/config/paths/delete/{self._path(name)}")
        except LiveMediaError as exc:
            if "HTTP 404" in str(exc):
                return {}
            raise

    def health(self):
        return self.request("GET", "/v3/paths/list")


class LiveSourceManager:
    """Maps protected device RTSP URLs to stable, credential-free local paths."""

    def __init__(self, api_url="http://127.0.0.1:19997", rtsp_url="rtsp://127.0.0.1:18554"):
        self.client = MediaMTXClient(api_url)
        self.rtsp_url = str(rtsp_url).rstrip("/")
        self.lock = threading.RLock()
        # Only path names and digests are retained; never retain source URLs.
        self.sources: dict[tuple[str, str, str], dict[str, str]] = {}

    @staticmethod
    def _path_name(cam, profile, namespace="live"):
        # Camera IDs may contain punctuation and should not be exposed in router logs.
        identity = str(cam.get("id") or "anonymous")
        digest = hashlib.sha256(f"{namespace}\0{identity}\0{profile}".encode()).hexdigest()[:24]
        return f"vwshub_{namespace}_{digest}"

    @staticmethod
    def _source_config(source_url):
        return {
            "source": source_url,
            "sourceOnDemand": True,
            "sourceOnDemandStartTimeout": "15s",
            # A slightly longer grace keeps the camera session alive across a
            # short FFmpeg restart, so viewers do not wait for a full reconnect.
            "sourceOnDemandCloseAfter": "10s",
            "rtspTransport": "tcp",
            "maxReaders": 0,
        }

    def ensure_source(self, cam, profile, source_url, namespace="live"):
        if profile not in ("main", "sub"):
            raise LiveMediaError("Неизвестный профиль RTSP")
        if not isinstance(source_url, str) or not source_url.lower().startswith(("rtsp://", "rtsps://")):
            raise LiveMediaError("Некорректный RTSP-источник")
        name = self._path_name(cam, profile, namespace)
        key = (namespace, str(cam.get("id") or "anonymous"), profile)
        config = self._source_config(source_url)
        with self.lock:
            try:
                current = self.client.get_path(name)
            except LiveMediaError as exc:
                if "HTTP 404" not in str(exc):
                    raise
                current = None
            if current is None:
                self.client.add_path(name, config)
            elif any(current.get(field) != value for field, value in config.items()):
                self.client.patch_path(name, config)
            self.sources[key] = {
                "path": name,
                "fingerprint": hashlib.sha256(source_url.encode("utf-8")).hexdigest(),
            }
        return name

    def input_url(self, cam, profile="main", source_url=None, namespace="live"):
        if source_url is None:
            # Import lazily to avoid a module cycle.
            from .media import build_rtsp_live_url
            source_url = build_rtsp_live_url(cam, profile)
        name = self.ensure_source(cam, profile, source_url, namespace=namespace)
        return f"{self.rtsp_url}/{urllib.parse.quote(name, safe='')}"

    def remove_source(self, cam, profile, namespace="live"):
        identity = str(cam.get("id") or "anonymous")
        key = (namespace, identity, profile)
        with self.lock:
            item = self.sources.pop(key, None)
            if item:
                try:
                    self.client.delete_path(item["path"])
                except LiveMediaError:
                    # Removal is best-effort; the source is on-demand and local-only.
                    pass

    def remove_camera(self, cam_id):
        identity = str(cam_id)
        with self.lock:
            selected = [(key, value["path"]) for key, value in self.sources.items() if key[1] == identity]
            for key, path in selected:
                try:
                    self.client.delete_path(path)
                except LiveMediaError:
                    pass
                self.sources.pop(key, None)
