"""Select a verified FFmpeg encoder, preserving software fallback."""

import shutil
import subprocess
import threading
import time

from flask import current_app

_cache = {}
_lock = threading.RLock()


def available_encoders(binary):
    if not binary:
        return ["cpu"]
    with _lock:
        cached = _cache.get(binary)
        if cached and time.monotonic() - cached[0] < 300:
            return cached[1]
    available = ["cpu"]
    for name, encoder in (("nvenc", "h264_nvenc"), ("qsv", "h264_qsv")):
        try:
            result = subprocess.run(
                [binary, "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
                 "color=size=128x128:rate=1", "-frames:v", "1", "-an", "-c:v", encoder, "-f", "null", "-"],
                capture_output=True, timeout=5, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            if result.returncode == 0:
                available.append(name)
        except (OSError, subprocess.TimeoutExpired):
            pass
    with _lock:
        _cache[binary] = (time.monotonic(), available)
    return available


def video_encoder(binary=None):
    from hub.aurora_settings import get

    preference = get("media").get("accelerator", "cpu")
    if preference == "cpu":
        return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-bf", "0"]
    binary = binary or current_app.config.get("FFMPEG") or shutil.which("ffmpeg")
    supported = available_encoders(binary)
    if preference == "auto":
        preference = next((name for name in ("nvenc", "qsv") if name in supported), "cpu")
    if preference == "nvenc" and preference in supported:
        return ["-c:v", "h264_nvenc", "-preset", "p4", "-cq", "23", "-bf", "0"]
    if preference == "qsv" and preference in supported:
        return ["-c:v", "h264_qsv", "-preset", "veryfast", "-global_quality", "23", "-bf", "0"]
    return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-bf", "0"]


def check_resource_budget():
    from hub.aurora_settings import get
    import psutil

    media = get("media")
    if media["ram_limit"] and psutil.virtual_memory().percent >= media["ram_limit"]:
        raise ValueError("Достигнут заданный предел использования RAM")
    if media["cpu_limit"] and psutil.cpu_percent() >= media["cpu_limit"]:
        raise ValueError("Достигнут заданный предел загрузки CPU")
