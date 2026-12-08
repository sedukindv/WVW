"""Validate 1.0.0 extensions without discarding legacy catalog guarantees."""
import copy
import re

from .aurora_settings import DEFAULTS, _validate
from .core import text
from .schema import identifier, icon
from .wall_layouts import _validate_layout, _validate_cells


def settings_extensions(raw, users, cameras):
    result={}
    extra=raw.get('aurora',{})
    if not isinstance(extra,dict) or set(extra)-set(DEFAULTS):raise ValueError('Неверные настройки Aurora')
    sections={}
    for key,patch in extra.items():
        if not isinstance(patch,dict) or set(patch)-set(DEFAULTS[key]):raise ValueError('Неверный раздел Aurora')
        sections[key]=_validate(key,{**copy.deepcopy(DEFAULTS[key]),**patch})
    result['aurora']=sections
    state=raw.get('aurora_state',{})
    if not isinstance(state,dict) or set(state)-{'walls','presets','themes'}:raise ValueError('Неверные видеостены')
    names={u['username'] for u in users}
    channels={c['id'] for c in cameras}
    clean={}
    for key in ('walls','presets'):
        values=state.get(key,[])
        if not isinstance(values,list) or len(values)>1000:raise ValueError('Слишком много видеостен/шаблонов')
        seen=set();clean[key]=[]
        for item in values:
            if not isinstance(item,dict):raise ValueError('Неверная видеостена')
            ident=identifier(item.get('id'))
            if ident in seen:raise ValueError('Повторяется видеостена')
            seen.add(ident)
            owner=item.get('owner_id')
            if owner not in names:continue
            value={'id':ident,'owner_id':owner,'name':text(item.get('name'),'Название',80,True),
                'layout':_validate_layout(item.get('layout')),
                'created_at':str(item.get('created_at',''))[:80],'updated_at':str(item.get('updated_at',''))[:80]}
            if key=='walls':
                value.update(icon=icon(item.get('icon'),'monitor'),is_default=item.get('is_default') is True,
                    cells=[c if c and c['channel_id'] in channels else None for c in _validate_cells(item.get('cells',[]),value['layout'])])
            clean[key].append(value)
    from wvw.themes import validate_theme
    themes = state.get("themes", [])
    if not isinstance(themes, list) or len(themes) > 50:
        raise ValueError("Некорректная библиотека тем")
    clean["themes"] = [validate_theme(item) for item in themes]
    if len({item["id"] for item in clean["themes"]}) != len(clean["themes"]):
        raise ValueError("Повторяющиеся темы")
    result['aurora_state']=clean
    return result


def device_meta(value):
    if not isinstance(value,dict):raise ValueError('Неверные параметры устройства Aurora')
    result={}
    for key in ('hidden','enabled','events_enabled'):
        if key in value:
            if type(value[key]) is not bool:raise ValueError('Неверная видимость/активность устройства')
            result[key]=value[key]
    for key in ('model','vendor'):
        if key in value:result[key]=text(value[key],key,100)
    return result


def user_scopes(value):
    if not isinstance(value,dict) or set(value)-{'walls_edit','manual_record','events_view','logs_view'} or any(type(v) is not bool for v in value.values()):
        raise ValueError('Неверные дополнительные права')
    return dict(value)
