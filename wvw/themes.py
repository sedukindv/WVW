"""Named appearance presets backed by the same configuration backup."""
import copy
import uuid

from flask import abort, jsonify, request

from hub import aurora_settings as settings
from hub.aurora_api import require, rt
from hub.core import body, text


def validate_theme(item):
    if not isinstance(item, dict):
        raise ValueError("Некорректная тема")
    identifier = text(item.get("id"), "ID темы", 80, True)
    name = text(item.get("name"), "Название темы", 60, True)
    appearance = item.get("appearance", {})
    if not isinstance(appearance, dict) or set(appearance) - {"light", "dark"}:
        raise ValueError("Некорректные цвета темы")
    appearance = settings._validate("appearance", {**copy.deepcopy(settings.DEFAULTS["appearance"]), **appearance})
    brand = item.get("branding", {})
    if not isinstance(brand, dict) or set(brand) - {"accent", "icon_color"}:
        raise ValueError("Некорректные цвета темы")
    branding = settings._validate("branding", {**settings.DEFAULTS["branding"], **brand})
    return {"id": identifier, "name": name, "appearance": {key: appearance[key] for key in ("light", "dark")},
            "branding": {key: branding[key] for key in ("accent", "icon_color")}}


def register_themes(bp):
    @bp.route("/themes", methods=["GET", "POST"])
    @bp.route("/themes/<identifier>", methods=["DELETE"])
    def themes(identifier=None):
        require("settings_manage")
        runtime = rt()
        with runtime.store.lock:
            stored = runtime.settings()
            library = stored.setdefault("aurora_state", {}).setdefault("themes", [])
            if request.method == "GET":
                return jsonify(items=library)
            if request.method == "DELETE":
                old = next((item for item in library if item["id"] == identifier), None)
                if not old:
                    abort(404)
                library.remove(old)
            else:
                if len(library) >= 50:
                    raise ValueError("Можно сохранить до 50 тем")
                item = body()
                item["id"] = "theme_" + uuid.uuid4().hex
                library.append(validate_theme(item))
            runtime.store.save_settings(stored)
        runtime.audit("theme.saved", {"id": identifier or item["id"]})
        return jsonify(items=library)

    @bp.post("/themes/<identifier>/apply")
    def apply_theme(identifier):
        require("settings_manage")
        runtime = rt()
        with runtime.store.lock:
            item = next((item for item in runtime.settings().get("aurora_state", {}).get("themes", []) if item["id"] == identifier), None)
            if item is None:
                abort(404)
            theme = validate_theme(item)
            settings.save("appearance", theme["appearance"])
            settings.save("branding", theme["branding"])
        return jsonify(ok=True)
