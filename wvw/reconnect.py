"""Reconnect confirmed static-address changes without overwriting concurrent edits."""
import copy
import ipaddress
import threading
import time
from urllib.parse import urlsplit, urlunsplit

from hub.workspace import commit_catalog

_slots = threading.BoundedSemaphore(2)


def moved_connection(connection, old_host, new_host, port=None):
    updated = copy.deepcopy(connection)
    updated["ip"] = new_host
    if port is not None:
        updated["port"] = port
    if updated.get("rtsp_host") == old_host:
        updated["rtsp_host"] = new_host
    for key in ("rtsp_path", "rtsp_sub_path"):
        value = updated.get(key, "")
        if not isinstance(value, str) or not value.startswith("rtsp://"):
            continue
        parsed = urlsplit(value)
        if parsed.hostname == old_host:
            userinfo, separator, address = parsed.netloc.rpartition("@")
            if not separator:
                address = parsed.netloc
            suffix = address[len(old_host):]
            authority = (userinfo + "@" if separator else "") + new_host + suffix
            updated[key] = urlunsplit(parsed._replace(netloc=authority))
    return updated


def commit_address(runtime, original, host, port=None):
    parent_id = original.get("recorder_id") or original["id"]
    with runtime.store.lock:
        devices = runtime.store.get_recorders()
        parent = next((item for item in devices if item["id"] == parent_id), None)
        previous = parent.get("connection", {}) if parent else {}
        keys = ("ip", "port", "username", "password")
        if not parent or any(previous.get(key) != original.get(key) for key in keys):
            return False
        parent["connection"] = moved_connection(previous, original["ip"], host, port)
        parent["connection_key"] = runtime.store.connection_key(parent["connection"])
        cameras = runtime.store.get_devices()
        changed = []
        for index, camera in enumerate(cameras):
            if camera.get("recorder_id") == parent_id:
                cameras[index] = moved_connection(camera, original["ip"], host, port)
                changed.append(camera["id"])
        commit_catalog(runtime, cameras, devices, runtime.store.get_groups())
    return changed


def schedule(app, runtime, original, host, probe, port=None):
    if not hasattr(runtime, "store"):
        return False
    host = str(ipaddress.IPv4Address(host))
    if ipaddress.IPv4Address(host).is_unspecified or ipaddress.IPv4Address(host).is_multicast or host == "255.255.255.255":
        return False
    if host == original["ip"] and (port is None or port == original.get("port")):
        return False
    if not _slots.acquire(blocking=False):
        return False
    original = copy.deepcopy(original)
    candidate = moved_connection(original, original["ip"], host, port)
    def reconnect():
        try:
            with app.app_context():
                for delay in (1, 2, 4, 8, 15):
                    time.sleep(delay)
                    try:
                        probe(candidate)
                    except Exception:
                        continue
                    changed = commit_address(runtime, original, host, port)
                    if changed is False:
                        runtime.hardware.record("device.reconnect.cancelled", original, cancelled=True)
                        return
                    invalidate = app.extensions.get("vwshub_invalidate_camera")
                    if invalidate:
                        for identifier in changed:
                            invalidate(identifier)
                    runtime.hardware.record("device.reconnect.completed", candidate)
                    return
                runtime.hardware.record("device.reconnect.failed", original, level="error", new_host=host)
        finally:
            _slots.release()
    threading.Thread(target=reconnect, daemon=True, name="wvw-device-reconnect").start()
    return True
