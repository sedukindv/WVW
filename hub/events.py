"""Device alarm inbox with channel-scoped access and opt-in DVRIP collection."""
from __future__ import annotations
import atexit
import json
import socket
import sqlite3
import struct
import threading
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone

from flask import abort, jsonify, request
from . import access
from .aurora_api import require, rt
from .core import body
from .diagnostics import scrub

KINDS={
    'MotionDetect':('motion','critical','Движение'),'Motion Detect':('motion','critical','Движение'),
    'VideoMotion':('motion','critical','Движение'),'HumanDetect':('motion','critical','Обнаружен человек'),
    'VehicleDetect':('motion','warning','Обнаружен автомобиль'),'VideoLoss':('video_loss','critical','Потеря видеосигнала'),
    'BlindDetect':('video_loss','critical','Затемнение кадра'),'AlarmLocal':('alarm','warning','Тревожный вход'),
    'HDDLost':('hdd','critical','Неисправность диска'),'HDDError':('hdd','critical','Ошибка диска'),
    'HDDFull':('hdd','warning','Диск заполнен'),'DiskFull':('hdd','warning','Диск заполнен'),
    'NetDisconnected':('network','warning','Сеть устройства отключена'),'IPConflict':('network','warning','Конфликт IP-адресов'),
    'LoginFailure':('auth','warning','Неудачный вход на устройство'),'BootUp':('boot','info','Устройство включено'),
    'Reboot':('boot','info','Перезагрузка устройства')}
HEADER=struct.Struct('BB2xII2xHI')


class AlarmFrames:
    """Incremental DVRIP decoder: socket timeouts do not discard partial frames."""
    def __init__(self):self.buffer=bytearray()
    def feed(self,chunk):
        self.buffer.extend(chunk)
        packets=[]
        while len(self.buffer)>=HEADER.size:
            head,version,session,sequence,message,length=HEADER.unpack_from(self.buffer)
            if head!=255 or length>1024*1024:raise ValueError('Неверный пакет тревог DVRIP')
            if len(self.buffer)<HEADER.size+length:break
            payload=bytes(self.buffer[HEADER.size:HEADER.size+length]);del self.buffer[:HEADER.size+length]
            if message==1504:
                try:data=json.loads(payload.rstrip(b'\x00\r\n '))
                except (ValueError,UnicodeError):continue
                packets.append((session,data))
        return packets


class EventService:
    def __init__(self,app,runtime):
        self.app,self.runtime=app,runtime
        self.path=runtime.store.base_dir/'events.sqlite3'
        self.lock=threading.RLock();self.stop_event=threading.Event();self.sessions={};self.source_states={}
        with self.connect() as con:
            con.execute('PRAGMA journal_mode=WAL')
            con.execute('CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY,device_id TEXT,channel_id TEXT,kind TEXT,severity TEXT,message TEXT,at REAL,last_at REAL,state TEXT,detail TEXT,acked_by TEXT,count INTEGER)')
            con.execute('CREATE INDEX IF NOT EXISTS events_time ON events(at)')

    @contextmanager
    def connect(self):
        con=sqlite3.connect(self.path,timeout=15);con.row_factory=sqlite3.Row
        try:
            with con:yield con
        finally:con.close()

    def ingest(self,device_id,channel_id,kind,severity,message,detail=None):
        if severity not in ('info','warning','critical'):raise ValueError('Неизвестная важность')
        now=time.time();detail=json.dumps(scrub(detail or {}),ensure_ascii=False)
        if len(detail)>10000:detail=json.dumps({'summary':'Слишком большой пакет тревоги; дополнительные поля пропущены'},ensure_ascii=False)
        with self.lock,self.connect() as con:
            duplicate=con.execute("SELECT id FROM events WHERE device_id=? AND channel_id IS ? AND kind=? AND state='new' AND last_at>? ORDER BY last_at DESC LIMIT 1",
                (device_id,channel_id,kind,now-30)).fetchone()
            identifier=duplicate['id'] if duplicate else 'evt_'+uuid.uuid4().hex
            if duplicate:
                con.execute('UPDATE events SET last_at=?,count=count+1,detail=? WHERE id=?',(now,detail,identifier))
            else:
                con.execute('INSERT INTO events VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',(identifier,device_id,channel_id,str(kind)[:40],severity,str(message)[:300],now,now,'new',detail,None,1))
            con.execute('DELETE FROM events WHERE at<?',(now-90*86400,))
        return identifier

    def accept_alarm(self,device,items):
        children={int(c.get('channel',0)):c for c in self.runtime.store.get_devices() if c.get('recorder_id')==device['id']}
        for item in items if isinstance(items,list) else [items]:
            if not isinstance(item,dict) or item.get('Status') in ('Stop','End'):continue
            event=str(item.get('Event') or item.get('Name') or 'Alarm')
            kind,severity,label=KINDS.get(event,('alarm','warning',event))
            channel=None
            if item.get('Channel') is not None:
                try:channel=children.get(int(item['Channel']))
                except (ValueError,TypeError):continue
                if channel is None and kind in ('motion','video_loss','alarm'):continue
            if channel and (not channel.get("events_enabled", True) or channel.get("is_hidden") or not channel.get("enabled", True)):
                continue
            self.ingest(device['id'],channel['id'] if channel else None,kind,severity,label,item)

    def visible(self,user):
        catalog=self.runtime.catalog_index();levels=self.runtime.policy_index(user)['levels']
        allowed_devices={c.get('recorder_id') for cid,c in catalog['cameras'].items() if levels.get(cid)}
        with self.connect() as con:
            rows=[dict(r) for r in con.execute('SELECT * FROM events ORDER BY at DESC LIMIT 10000')]
        result=[]
        for row in rows:
            parent = catalog["parents"].get(row["device_id"])
            if not parent or parent.get("aurora", {}).get("hidden") or not parent.get("aurora", {}).get("enabled", True):
                continue
            if row['channel_id']:
                if not self.runtime.can_access_camera(user,row['channel_id']):continue
            elif row['device_id'] not in allowed_devices and user['role']!='admin':continue
            row['channel_name']=catalog['cameras'].get(row['channel_id'],{}).get('name','')
            row['device_name']=catalog['parents'].get(row['device_id'],{}).get('name','')
            row['at']=datetime.fromtimestamp(row['at'],timezone.utc).isoformat()
            row['last_at']=datetime.fromtimestamp(row['last_at'],timezone.utc).isoformat()
            row['detail']=json.loads(row['detail']);result.append(row)
        return result

    def _listen(self,device,entry):
        from .media import open_dvr_connection
        client=None
        try:
            self.source_states[device['id']] = 'connecting'
            if device['connection'].get('protocol') == 'onvif':
                from wvw.onvif_events import listen
                listen(self, device, entry)
                return
            cam={**device['connection'],'id':device['id'],'name':device['name']}
            client=open_dvr_connection(cam,self.runtime.dec_pwd(cam.get('password','')))
            entry['client']=client
            if getattr(client,'alive',None):client.alive.cancel()
            reply=client.get_command('',1500)
            if not isinstance(reply,dict) or reply.get('Ret') not in (100,150):raise ConnectionError('Alarm subscription rejected')
            self.source_states[device['id']] = 'listening'
            client.socket.settimeout(1)
            parser=AlarmFrames();heartbeat=time.monotonic()
            while not self.stop_event.is_set() and not entry['stop'].is_set():
                if time.monotonic()-heartbeat>max(5,min(20,float(getattr(client,'alive_time',20))/2)):
                    client.send(1006,{'Name':'KeepAlive','SessionID':'0x%08X'%client.session},wait_response=False)
                    heartbeat=time.monotonic()
                try:chunk=client.socket.recv(65536)
                except socket.timeout:continue
                if not chunk:raise ConnectionError('Alarm socket closed')
                for session,data in parser.feed(chunk):
                    if session!=client.session:continue
                    items=data.get(data.get('Name',''),data) if isinstance(data,dict) else data
                    self.accept_alarm(device,items)
        except Exception as exc:
            self.source_states[device['id']] = 'error'
            self.runtime.hardware.record('events.subscription_failed',camera={'id':device['id'],'ip':device['connection'].get('ip')},level='warning',error_type=type(exc).__name__)
        finally:
            if client:client.close()
            entry['client']=None;entry['retry_at']=time.monotonic()+30

    def loop(self):
        while not self.stop_event.wait(5):
            if getattr(self.runtime,'maintenance',False):continue
            if not self.app.extensions['wvw_recording']._leader:continue
            devices={d['id']:d for d in self.runtime.store.get_recorders() if d.get('connection',{}).get('protocol') in {'dvrip','onvif'}
                and d.get('aurora',{}).get('events_enabled',False) and d.get('aurora',{}).get('enabled',True)
                and not d.get('aurora',{}).get('hidden')}
            for ident,entry in list(self.sessions.items()):
                if ident not in devices or devices[ident].get('connection')!=entry.get('connection'):
                    entry['stop'].set()
                    if entry.get('client'):entry['client'].close()
                    self.sessions.pop(ident,None)
                    self.source_states.pop(ident,None)
            for ident,device in devices.items():
                previous=self.sessions.get(ident)
                if previous and (previous['thread'].is_alive() or previous.get('retry_at',0)>time.monotonic()):continue
                entry={'stop':threading.Event(),'client':None,'connection':device['connection']}
                entry['thread']=threading.Thread(target=self._listen,args=(device,entry),daemon=True,name='wvw-alarm')
                self.sessions[ident]=entry;entry['thread'].start()

    def close(self):
        self.stop_event.set()
        for entry in list(self.sessions.values()):
            entry['stop'].set()
            if entry.get('client'):entry['client'].close()


def register_events_ui(app,runtime,bp):
    service=EventService(app,runtime);app.extensions['wvw_events']=service
    if app.config.get('EVENTS_BACKGROUND',not app.testing):
        threading.Thread(target=service.loop,daemon=True,name='wvw-alarm-service').start();atexit.register(service.close)

    @bp.get('/events')
    @bp.get('/events/counts')
    def events():
        user=require('events_view');items=service.visible(user)
        if request.path.endswith('/counts'):
            return jsonify({key:sum(r['state']==key for r in items) for key in ('new','ack','closed')})
        total=len(items)
        for key in ('state','severity','channel_id'):
            if request.args.get(key):items=[r for r in items if r[key]==request.args[key]]
        try:limit=max(1,min(500,int(request.args.get('limit',100))));offset=max(0,int(request.args.get('offset',0)))
        except ValueError:raise ValueError('Некорректный диапазон событий') from None
        return jsonify(items=items[offset:offset+limit],total=len(items),limit=limit,offset=offset)

    @bp.post('/events/<identifier>/state')
    def event_state(identifier):
        user=require('events_view')
        if not any(r['id']==identifier for r in service.visible(user)):abort(404)
        state=body().get('state')
        if state not in ('new','ack','closed'):raise ValueError('Неизвестное состояние тревоги')
        with service.connect() as con:
            con.execute('UPDATE events SET state=?,acked_by=? WHERE id=?',(state,user['username'],identifier))
        runtime.audit('event.'+state,{'id':identifier})
        return jsonify(ok=True)

    @bp.post('/events/clear')
    def clear_events():
        user = require('events_view')
        if user['role'] != 'admin':
            abort(403)
        with service.lock, service.connect() as con:
            removed = con.execute('DELETE FROM events').rowcount
        runtime.audit('events.cleared', {'removed': removed})
        return jsonify(removed=removed)

    @bp.get("/events/sources")
    def sources():
        require("events_view")
        from .aurora_api import catalog
        return jsonify(items=[{**device, "events_state": service.source_states.get(device["id"], "idle")} for device in catalog() if not device["hidden"] and device["enabled"]])
