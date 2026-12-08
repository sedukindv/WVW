"""Space editor and persistent wall definitions for the Aurora shell."""
from __future__ import annotations
import copy
from datetime import datetime, timezone

from flask import abort, jsonify, request

from . import access
from .aurora_api import rt, require, scopes, legacy
from .core import body, text
from .workspace import commit_catalog, icon_name, spaces_public, uid
from .wall_layouts import _validate_layout, _validate_cells


def stamp():
    return datetime.now(timezone.utc).isoformat()


def _space_save(data, identifier=None):
    user = require()
    runtime = rt()
    with runtime.store.lock:
        values = runtime.store.get_groups()
        old = next((s for s in values if s["id"] == identifier), None) if identifier else None
        if identifier and old is None:
            abort(404)
        root_editor=not old or access.level(user,"spaces",identifier)==2
        editable_zones={z['id'] for z in (old or {}).get('zones',[]) if access.zone_level(user,old,z['id'])==2}
        if old and not root_editor and not editable_zones:abort(403)
        if not old and not access.features(user)["edit_spaces"]:
            abort(403)
        if len(values) >= 1000 and not old:
            raise ValueError("Достигнут предел пространств")
        target = copy.deepcopy(old) if old else {"id": uid("space"), "zones": [], "members": []}
        target["name"] = text(data.get("name", target.get("name")), "Название пространства", 100, True)
        target["icon"] = icon_name(data.get("icon", target.get("icon")))
        if not root_editor and (target['name']!=old['name'] or target['icon']!=old.get('icon','folder')):abort(403)
        raw_zones = data.get("zones", target.get("zones", []))
        if not isinstance(raw_zones, list) or len(raw_zones) > 1000:
            raise ValueError("Некорректные зоны")
        old_ids = {z["id"] for z in target["zones"]}
        zones, zone_map = [], {}
        for z in raw_zones:
            if not isinstance(z, dict):
                raise ValueError("Некорректная зона")
            zid = z.get("id")
            if zid and zid not in old_ids and not str(zid).startswith("new_"):
                raise ValueError("Неизвестная зона")
            actual = zid if zid in old_ids else uid("zone")
            if not root_editor and zid not in old_ids:abort(403)
            if zid:
                if zid in zone_map:
                    raise ValueError("Зона выбрана повторно")
                zone_map[zid] = actual
            zones.append({"id": actual, "name": text(z.get("name"), "Название зоны", 100, True),
                          "icon": icon_name(z.get("icon"), "map-pin")})
            if not root_editor and actual not in editable_zones:
                prior_zone=next(z for z in old['zones'] if z['id']==actual)
                if zones[-1]['name']!=prior_zone['name'] or zones[-1]['icon']!=prior_zone.get('icon','map-pin'):abort(403)
        if not root_editor:
            reported={z['id'] for z in zones}
            zones.extend(copy.deepcopy(z) for z in old['zones'] if z['id'] not in editable_zones and z['id'] not in reported)
        target["zones"] = zones
        raw_members = data.get("members", target.get("members", []))
        if not isinstance(raw_members, list) or len(raw_members) > 4096:
            raise ValueError("Некорректные камеры пространства")
        cameras = {c["id"]: c for c in runtime.store.get_devices()}
        prior = {m.get("channel_id"): m for m in (old or {}).get("members", []) if m.get("channel_id")}
        zone_ids = {z["id"] for z in zones}
        members, seen, seen_refs = [], set(), set()
        for member in raw_members:
            if not isinstance(member, dict):
                raise ValueError("Некорректная камера пространства")
            cid = member.get("channel_id")
            # Unresolved imported references are kept until explicitly reconciled.
            if not cid:
                previous = next((m for m in (old or {}).get("members", [])
                    if not m.get("channel_id") and m.get("id") == member.get("id")), None)
                if previous and previous["id"] not in seen_refs:
                    # Reference fields are immutable here; resolving them uses
                    # the canonical import/reconciliation flow and its ACL.
                    members.append(copy.deepcopy(previous))
                    seen_refs.add(previous["id"])
                continue
            if cid not in cameras or cid in seen:
                raise ValueError("Неизвестная или повторяющаяся камера")
            if cid not in prior and not runtime.can_access_camera(user, cid):
                abort(403)
            zone = zone_map.get(member.get("zone_id"), member.get("zone_id")) or None
            if zone and zone not in zone_ids:
                raise ValueError("Неизвестная зона камеры")
            previous=prior.get(cid)
            if not root_editor:
                if previous and previous.get('zone_id') not in editable_zones:
                    if zone!=previous.get('zone_id'):abort(403)
                elif zone not in editable_zones and not (previous and previous.get('zone_id') not in zone_ids and zone is None):
                    abort(403)
            seen.add(cid)
            members.append({**prior.get(cid, {"id": uid("member"), "source_id": cid}), "channel_id": cid, "zone_id": zone})
        if not root_editor:
            members.extend(copy.deepcopy(m) for m in old.get('members',[]) if m.get('channel_id') not in seen and m.get('id') not in seen_refs and m.get('zone_id') not in editable_zones)
            seen.update(m['channel_id'] for m in members if m.get('channel_id'))
        for previous in (old or {}).get("members", []):
            cid = previous.get("channel_id")
            if cid and cid in cameras and cid not in seen and not runtime.can_access_camera(user, cid):
                kept = copy.deepcopy(previous)
                if kept.get("zone_id") not in zone_ids:
                    kept["zone_id"] = None
                members.append(kept)
                seen.add(cid)
        target.update(members=members, camera_ids=list(seen))
        users = runtime.store.get_users()
        if old:
            values[values.index(old)] = target
        else:
            values.append(target)
            if user["role"] != "admin":
                next(u for u in users if u["username"] == user["username"])["grants"]["spaces"][target["id"]] = "edit"
        commit_catalog(runtime, list(cameras.values()), runtime.store.get_recorders(), values, users)
    runtime.audit("space.saved", {"id": target["id"]})
    return target


def state_read():
    return copy.deepcopy(rt().settings().get("aurora_state", {"walls": [], "presets": []}))


def state_write(value):
    stored = rt().settings()
    stored["aurora_state"] = value
    rt().store.save_settings(stored)


def wall_public(wall, user):
    wall = copy.deepcopy(wall)
    wall["cells"] = [cell if cell and rt().can_access_camera(user, cell["channel_id"]) else None for cell in wall.get("cells", [])]
    return wall


def prune_walls():
    """Hidden, disabled and revoked sources become unassigned permanently."""
    runtime=rt()
    with runtime.store.lock:
        state=state_read()
        changed=False
        users=runtime.user_catalog()
        for wall in state.get('walls',[]):
            owner=users.get(wall.get('owner_id'))
            cells=wall.get('cells',[])
            clean=[cell if cell and owner and runtime.can_access_camera(owner,cell['channel_id']) else None for cell in cells]
            if clean!=cells:
                wall['cells']=clean;wall['updated_at']=stamp();changed=True
        if changed:state_write(state)


def register_catalog_ui(bp):
    @bp.route("/spaces", methods=["GET", "POST"])
    @bp.route("/spaces/<identifier>", methods=["PUT", "DELETE"])
    def spaces(identifier=None):
        user = require()
        if request.method == "GET":
            values = spaces_public(rt(), user)
            for space in values:
                space["can_edit_zones"] = any(z.get("can_edit") for z in space["zones"])
            return jsonify(items=values)
        if request.method == "DELETE":
            legacy("/api/spaces/" + identifier, "DELETE", {"confirm": True})
            return jsonify(ok=True)
        target = _space_save(body(), identifier)
        return jsonify(space=target), 200 if identifier else 201

    @bp.route("/walls", methods=["GET", "POST"])
    @bp.route("/walls/<identifier>", methods=["PUT", "DELETE"])
    def walls(identifier=None):
        user = require(None if request.method == "GET" else "walls_edit")
        with rt().store.lock:
            state = state_read()
            values = state.setdefault("walls", [])
            # Default walls are personal; users never edit each other's layouts.
            if not any(w["owner_id"] == user["username"] for w in values):
                values.append({"id": uid("wall"), "owner_id": user["username"], "name": "Общий мониторинг", "icon": "monitor",
                    "layout": {"id": "4"}, "cells": [None]*4, "is_default": True, "created_at": stamp(), "updated_at": stamp()})
                state_write(state)
            if request.method == "GET":
                return jsonify(items=[wall_public(w, user) for w in values if w["owner_id"] == user["username"] or user["role"] == "admin"])
            target = next((w for w in values if w["id"] == identifier), None) if identifier else None
            if identifier and not target:
                abort(404)
            if target and target["owner_id"] != user["username"] and user["role"] != "admin":
                abort(403)
            if request.method == "DELETE":
                if target.get("is_default"):
                    raise ValueError("Основную видеостену удалить нельзя")
                values.remove(target)
                state_write(state)
                return jsonify(ok=True)
            data = body()
            if target is None:
                if len(values) >= 1000:
                    raise ValueError("Достигнут предел видеостен")
                target = {"id": uid("wall"), "owner_id": user["username"], "is_default": False, "created_at": stamp()}
                values.append(target)
            layout = _validate_layout(data.get("layout", target.get("layout", {"id": "4"})))
            cells = _validate_cells(data.get("cells", target.get("cells", [])), layout)
            if any(c and not rt().can_access_camera(user, c["channel_id"]) for c in cells):
                raise ValueError("Камера скрыта или недоступна")
            target.update(name=text(data.get("name", target.get("name")), "Название видеостены", 80, True),
                icon=icon_name(data.get("icon", target.get("icon")), "monitor"), layout=layout, cells=cells, updated_at=stamp())
            state_write(state)
        rt().audit("wall.saved", {"id": target["id"]})
        return jsonify(wall=wall_public(target, user))

    @bp.route("/walls/presets", methods=["GET", "POST"])
    @bp.route("/walls/presets/<identifier>", methods=["PUT", "DELETE"])
    @bp.post("/walls/presets/<identifier>/duplicate")
    def presets(identifier=None):
        user = require(None if request.method == "GET" else "walls_edit")
        with rt().store.lock:
            state = state_read()
            values = state.setdefault("presets", [])
            if request.method == "GET":
                return jsonify(items=[p for p in values if p["owner_id"] == user["username"] or user["role"] == "admin"])
            target = next((p for p in values if p["id"] == identifier), None) if identifier else None
            if identifier and not target:
                abort(404)
            if target and target["owner_id"] != user["username"] and user["role"] != "admin":
                abort(403)
            if request.method == "DELETE":
                values.remove(target)
                state_write(state)
                return jsonify(ok=True)
            data = body()
            if request.path.endswith("/duplicate"):
                data = {"name": target["name"] + " — копия", "layout": target["layout"]}
                target = None
            if target is None:
                if len(values) >= 1000:
                    raise ValueError("Достигнут предел шаблонов")
                target = {"id": uid("preset"), "owner_id": user["username"], "created_at": stamp()}
                values.append(target)
            target.update(name=text(data.get("name", target.get("name")), "Название шаблона", 80, True),
                layout=_validate_layout(data.get("layout", target.get("layout", {"id": "4"}))), updated_at=stamp())
            state_write(state)
        return jsonify(preset=target)
