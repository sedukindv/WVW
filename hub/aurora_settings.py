"""Aurora appearance/settings projected onto the stable encrypted data store."""
from __future__ import annotations
import re
from copy import deepcopy
from flask import current_app
from .store import safe_image

VERSION = "1.0.0"

DEFAULTS: dict[str, dict] = {
    "branding": {
        "name": "WVW",
        "subtitle": "Web Video Workspace",
        "logo": "",
        "favicon": "",
        "logo_icon": "",
        "favicon_icon": "",
        "accent": "#5b7cfa",
        "icon_color": "#8794ab",
    },
    "appearance": {
        "theme": "dark",
        "nav_position": "left",
        "nav_collapsed": False,
        "nav_auto_collapse": True,
        "motion": True,
        "transparency": True,
        "density": "comfortable",
        "radius": 22,
        "wall_gap": 10,
        "wall_labels": True,
        "show_clock": True,
        "light": {},
        "dark": {},
    },
    "general": {
        "language": "ru",
        "timezone": "Asia/Omsk",
        "snapshot_format": "jpeg",
        "archive_format": "mp4",
        "timeline_step": 30,
        "session_hours": 168,
    },
    "media": {
        "profile": "balanced",
        "max_live": 16,
        "max_record": 8,
        "max_archive": 4,
        "threads": 2,
        "hls_time": 1,
        "hls_list": 6,
        "buffer_mb": 16,
        "hevc": "auto",
        "hardware": True,
        "accelerator": "cpu",
        "cpu_limit": 0,
        "ram_limit": 0,
    },
    "network": {
        "public_url": "",
        "bind": "127.0.0.1",
        "port": 5000,
        "mtx_api_port": 19997,
        "mtx_rtsp_port": 18554,
        "trust_proxy": False,
    },
    "recording": {
        "enabled": False,
        "quota_gb": 50,
        "keep_days": 14,
        "recycle": True,
        "segment_seconds": 60,
        "channels": [],
    },
    "update": {
        "channel": "stable",
        "last_check": None,
        "latest": None,
        "notes": "",
    },
    "system": {
        "installed_at": None,
        "setup_complete": False,
        "maintenance": False,
    },
}

def _clamp(value, low, high, fallback):
    try:
        number = int(value)
    except (TypeError, ValueError):
        return fallback
    return max(low, min(high, number))

def _validate(key: str, value: dict) -> dict:
    if key == "branding":
        name = str(value.get("name") or "WVW").strip()[:40] or "WVW"
        subtitle = str(value.get("subtitle") or "").strip()[:80]
        accent = str(value.get("accent") or "#5b7cfa")
        if not _is_color(accent):
            raise ValueError("Акцентный цвет должен быть в формате #RRGGBB")
        icon = str(value.get("icon_color") or "#8794ab")
        if not _is_color(icon):
            raise ValueError("Цвет значков должен быть в формате #RRGGBB")
        value.update(name=name, subtitle=subtitle, accent=accent, icon_color=icon)
        for field in ("logo", "favicon"):
            image = str(value.get(field) or "")
            if image and not (image.startswith("/images/") or image.startswith("data:image/")):
                raise ValueError("Логотип и favicon должны быть загруженным изображением")
            value[field] = image
    elif key == "appearance":
        value["theme"] = value.get("theme") if value.get("theme") in ("dark", "light", "auto") else "dark"
        value["nav_position"] = value.get("nav_position") if value.get("nav_position") in ("left", "right", "top", "bottom") else "left"
        value["density"] = value.get("density") if value.get("density") in ("comfortable", "compact") else "comfortable"
        value["radius"] = _clamp(value.get("radius"), 8, 32, 22)
        value["wall_gap"] = _clamp(value.get("wall_gap"), 0, 24, 10)
        for flag in ("nav_collapsed", "nav_auto_collapse", "motion", "transparency", "wall_labels", "show_clock"):
            value[flag] = bool(value.get(flag))
        for mode in ("light", "dark"):
            tokens = value.get(mode) or {}
            if not isinstance(tokens, dict):
                tokens = {}
            value[mode] = {str(k): _color_or_empty(v) for k, v in list(tokens.items())[:40] if _color_or_empty(v)}
    elif key == "general":
        from .localization import SUPPORTED_LOCALES
        if value.get("language") not in SUPPORTED_LOCALES:
            raise ValueError("Неизвестный язык интерфейса")
        value["timezone"] = str(value.get("timezone") or "UTC")[:64]
        value["snapshot_format"] = value.get("snapshot_format") if value.get("snapshot_format") in ("jpeg", "png") else "jpeg"
        value["archive_format"] = value.get("archive_format") if value.get("archive_format") in ("mp4", "mkv", "avi", "original") else "mp4"
        value["session_hours"] = _clamp(value.get("session_hours"), 1, 720, 168)
        if value.get("timeline_step") not in (1, 5, 10, 30, 60, 300, 900, 3600):
            raise ValueError("Недопустимый интервал перемотки")
    elif key == "media":
        value["profile"] = value.get("profile") if value.get("profile") in ("eco", "balanced", "performance", "custom") else "balanced"
        value["max_live"] = _clamp(value.get("max_live"), 1, 128, 16)
        value["max_record"] = _clamp(value.get("max_record"), 0, 64, 8)
        value["max_archive"] = _clamp(value.get("max_archive"), 1, 16, 4)
        value["threads"] = _clamp(value.get("threads"), 0, 32, 2)
        value["hls_time"] = _clamp(value.get("hls_time"), 1, 6, 1)
        value["hls_list"] = _clamp(value.get("hls_list"), 3, 20, 6)
        value["buffer_mb"] = _clamp(value.get("buffer_mb"), 2, 128, 16)
        value["hevc"] = value.get("hevc") if value.get("hevc") in ("auto", "native", "transcode", "off") else "auto"
        value["hardware"] = bool(value.get("hardware"))
        if value.get("accelerator") not in {"cpu", "auto", "nvenc", "qsv"}:
            raise ValueError("Неизвестный видеокодировщик")
        for field in ("cpu_limit", "ram_limit"):
            if type(value.get(field)) is not int or not 0 <= value[field] <= 100:
                raise ValueError("Предел CPU/RAM должен быть от 0 до 100")
    elif key == "recording":
        value["enabled"] = bool(value.get("enabled"))
        value["quota_gb"] = _clamp(value.get("quota_gb"), 1, 20000, 50)
        value["keep_days"] = _clamp(value.get("keep_days"), 0, 3650, 14)
        value["segment_seconds"] = _clamp(value.get("segment_seconds"), 10, 3600, 60)
        value["recycle"] = bool(value.get("recycle"))
        channels = value.get("channels") or []
        value["channels"] = [str(item)[:64] for item in channels][:512] if isinstance(channels, list) else []
    elif key == "network":
        value["public_url"] = str(value.get("public_url") or "")[:300]
        bind = str(value.get("bind") or "0.0.0.0").strip()
        value["bind"] = bind if bind in ("127.0.0.1", "0.0.0.0") else "127.0.0.1"
        for field in ("port", "mtx_api_port", "mtx_rtsp_port"):
            port = value.get(field)
            if type(port) is not int or not 1 <= port <= 65535:
                raise ValueError("Порты должны быть целыми числами от 1 до 65535")
        if len({value["port"], value["mtx_api_port"], value["mtx_rtsp_port"]}) != 3:
            raise ValueError("Для WVW и служб MediaMTX нужны разные порты")
        value["trust_proxy"] = bool(value.get("trust_proxy"))
    return value

def _is_color(value: str) -> bool:
    if not isinstance(value, str) or len(value) != 7 or not value.startswith("#"):
        return False
    try:
        int(value[1:], 16)
    except ValueError:
        return False
    return True

def _color_or_empty(value):
    value = str(value or "").strip()
    if _is_color(value) or re.fullmatch(r"rgba?\([0-9.,% /]+\)", value):
        return value
    return ""


def runtime():
    return current_app.extensions["vwshub"]


def get(key):
    if key not in DEFAULTS:
        raise ValueError("Неизвестный раздел настроек")
    stored = runtime().settings()
    value = deepcopy(DEFAULTS[key])
    value.update(stored.get("aurora", {}).get(key, {}))
    if key == "branding":
        value.update({k: v for k, v in stored["branding"].items() if k in value})
    elif key == "general":
        value.update({k: stored[k] for k in ("language", "timezone", "snapshot_format", "archive_format") if k in stored})
    elif key == "media":
        limits=stored.get("resources",{})
        value.update(max_live=limits.get("max_live_streams",16),max_archive=limits.get("max_archive_streams",4),
            threads=limits.get("ffmpeg_threads",2),buffer_mb=limits.get("archive_buffer_mb",16),
            hevc="auto" if stored.get("hevc_support") else "off")
    return value


def all_settings():
    return {key: get(key) for key in DEFAULTS if key != "system"}


def save(key, patch, *, actor="system"):
    if key not in DEFAULTS or key in {"system", "update"}:
        raise ValueError("Этот раздел не редактируется")
    if not isinstance(patch, dict) or set(patch) - set(DEFAULTS[key]):
        raise ValueError("Неизвестные параметры настроек")
    rt = runtime()
    with rt.store.lock:
        value = get(key)
        value.update(patch)
        value = _validate(key, value)
        stored = rt.settings()
        if key == "branding":
            from .schema import icon
            for field in ("logo_icon","favicon_icon"):
                value[field]=icon(value[field]) if value[field] else ""
            for field in ("logo", "favicon"):
                value[field] = safe_image(value.get(field))
            stored["branding"].update(value)
        elif key == "general":
            from .core import timezone_preference
            timezone_preference(value["timezone"])
            if not value["timezone"]:
                raise ValueError("Выберите часовой пояс")
            stored.update({k: value[k] for k in ("language", "timezone", "snapshot_format", "archive_format")})
        elif key == "media":
            stored["resources"].update(max_live_streams=value["max_live"],
                max_archive_streams=value["max_archive"],ffmpeg_threads=value["threads"], archive_buffer_mb=value["buffer_mb"])
            stored["hevc_support"] = value["hevc"] != "off"
        stored.setdefault("aurora", {})[key] = value
        rt.store.save_settings(stored)
        if key=="general":
            from datetime import timedelta
            current_app.config["PERMANENT_SESSION_LIFETIME"]=timedelta(hours=value["session_hours"])
    rt.audit("settings.updated", {"section": key})
    return get(key)


def public():
    import shutil
    from .core import csrf_token
    return {"version": VERSION, "branding": get("branding"), "appearance": get("appearance"),
            "general": get("general"), "media": get("media"),
            "features": {"ffmpeg": bool(shutil.which("ffmpeg") or current_app.config.get("FFMPEG")),
                         "preview_only": current_app.config.get("UI_PREVIEW_ONLY", False),
                         "ffprobe": bool(shutil.which("ffprobe") or current_app.config.get("FFPROBE"))},
            "setup_complete": not runtime().first_setup(), "csrf": csrf_token()}
