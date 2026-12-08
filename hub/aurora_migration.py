"""Read-only Aurora SQLite migration into a NEW stable WVW data directory."""
from __future__ import annotations
import base64
import hashlib
import hmac
import json
import shutil
import sqlite3
import uuid
from datetime import datetime
from pathlib import Path, PurePosixPath
from zoneinfo import ZoneInfo

from . import access, aurora_settings
from .core import create_app, validate_device, LOGIN_RE, text
from .passwords import import_aurora_hash
from .schema import identifier, icon
from .structure import CONNECTION_FIELDS
from .wall_layouts import _validate_layout, _validate_cells
from .workspace import commit_catalog, uid


def _json(value, fallback):
    if value in (None,''):return fallback
    try:return json.loads(value) if isinstance(value,str) else value
    except (ValueError,TypeError):raise ValueError('Повреждён JSON в базе Aurora') from None


def unseal(value,key):
    if not value:return ''
    try:
        version,nonce,cipher,mac=value.split('$')
        if version!='v1' or len(key)!=32:raise ValueError()
        nonce=base64.b64decode(nonce,altchars=b'-_',validate=True)
        cipher=base64.b64decode(cipher,altchars=b'-_',validate=True)
        mac=base64.b64decode(mac,altchars=b'-_',validate=True)
        if len(nonce)!=16 or len(mac)!=16 or len(cipher)>2048:raise ValueError()
        expected=hmac.new(key,b'seal'+nonce+cipher,hashlib.sha256).digest()[:16]
        if not hmac.compare_digest(mac,expected):raise ValueError()
        stream=bytearray()
        for counter in range((len(cipher)+63)//64):
            stream.extend(hashlib.shake_256(key+nonce+counter.to_bytes(4,'big')).digest(64))
        return bytes(a^b for a,b in zip(cipher,stream)).decode('utf-8')
    except (ValueError,UnicodeError,AttributeError,TypeError):
        raise ValueError('Не удалось расшифровать пароль устройства Aurora. Нужен исходный data/.secret') from None


def read_source(source):
    source=Path(source).resolve()
    database=source/'wvw.sqlite3'
    if not database.is_file():raise ValueError('Не найдена база Aurora: wvw.sqlite3')
    con=sqlite3.connect(database.as_uri()+'?mode=ro',uri=True,timeout=10)
    con.row_factory=sqlite3.Row
    try:
        con.execute('BEGIN')
        tables={row['name'] for row in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        required={'users','grants','devices','channels','spaces','zones','space_members','settings','walls'}
        if required-tables:raise ValueError('Это не полная база WVW Aurora')
        result={}
        for table,limit in {'users':1000,'grants':20000,'devices':4096,'channels':4096,'spaces':1000,'zones':10000,
            'space_members':20000,'settings':20,'walls':1000,'wall_presets':1000,'recordings':100000}.items():
            if table not in tables:result[table]=[];continue
            rows=[dict(row) for row in con.execute('SELECT * FROM '+table+' LIMIT ?', (limit+1,))]
            if len(rows)>limit:raise ValueError('Превышен предел каталога: '+table)
            result[table]=rows
        con.rollback()
    finally:con.close()
    return result


def inspect_source(source):
    data=read_source(source)
    return {'users':len(data['users']),'devices':len(data['devices']),'channels':len(data['channels']),
        'spaces':len(data['spaces']),'zones':len(data['zones']),'walls':len(data['walls']),
        'recordings':sum(r.get('kind')=='wvw' and r.get('status')=='ready' for r in data['recordings']),
        'unsupported_devices':[d['id'] for d in data['devices'] if d['protocol'] not in ('rtsp','onvif','dvrip')],
        'destination_created':False,'archive_export_reset_for_non_admin':True}


def migrate(source,target,*,copy_recordings=False,source_timezone=None,ffmpeg=None,ffprobe=None):
    source,target=Path(source).resolve(),Path(target).resolve()
    if source==target or target.exists():raise ValueError('Нужен новый, ещё не существующий каталог назначения')
    if target.is_relative_to(source):raise ValueError('Каталог назначения должен находиться вне исходных данных Aurora')
    data=read_source(source)
    if any(d['protocol'] not in ('rtsp','onvif','dvrip') for d in data['devices']):
        raise ValueError('В каталоге есть demo/неподдерживаемые устройства. Удалите их из копии перед переносом')
    secret=(source/'.secret').read_bytes() if (source/'.secret').exists() else b''
    if any(d.get('password') for d in data['devices']) and len(secret)!=32:raise ValueError('Нужен исходный 32-байтный data/.secret')
    clear_passwords={d['id']:unseal(d.get('password'),secret) for d in data['devices']}
    settings={row['key']:_json(row['value'],{}) for row in data['settings']}
    from .localization import resolve_timezone
    zone=resolve_timezone(source_timezone or settings.get('general',{}).get('timezone') or 'UTC')
    usernames={}
    for user in data['users']:
        name=str(user['username'])
        if not LOGIN_RE.fullmatch(name):raise ValueError('Некорректный логин Aurora')
        if name.casefold() in {v.casefold() for v in usernames.values()}:raise ValueError('Повторяются логины Aurora')
        usernames[user['id']]=name
        import_aurora_hash(user['password_hash'])
    if not any(u['role']=='admin' and u.get('active',1) for u in data['users']):raise ValueError('В Aurora нет активного администратора')
    target.parent.mkdir(parents=True,exist_ok=True)
    draft=target.with_name(target.name+'.migrating-'+uuid.uuid4().hex)
    # Only this newly created sibling is ever moved. Existing destinations and
    # source directories are never replaced, deleted or modified.
    app=create_app(draft,{'TESTING':True,'AURORA_UI':True,'REGISTER_EXTENSIONS':False,
        'LEGACY_DATA_DIR':draft/'no-legacy','FFMPEG':ffmpeg,'FFPROBE':ffprobe})
    runtime=app.extensions['vwshub'];recorder=app.extensions['wvw_recording']
    report={'users':0,'devices':0,'channels':0,'spaces':0,'recordings_copied':0,'recordings_missing':0,
        'archive_export_reset_for_non_admin':True,'source_timezone':str(zone),'source_unchanged':True}
    try:
        with app.app_context():
            def image_ref(value):
                if not value:return ''
                if value.startswith('data:'):return runtime.store.images.persist(value)
                if not value.startswith('/images/'):raise ValueError('Неизвестный путь изображения Aurora')
                path=(source/'images'/value[len('/images/'):]).resolve()
                if path.parent!=(source/'images').resolve() or not path.is_file():raise ValueError('Не найдено изображение Aurora')
                raw=path.read_bytes()
                mime='image/png' if raw.startswith(b'\x89PNG\r\n\x1a\n') else 'image/jpeg' if raw.startswith(b'\xff\xd8\xff') else 'image/webp'
                return runtime.store.images.persist('data:'+mime+';base64,'+base64.b64encode(raw).decode())

            cameras=[];devices=[];sources={}
            for d in data['devices']:
                identifier(d['id'])
                mode=d['protocol'];protocol='dvrip' if mode=='dvrip' else 'onvif'
                raw={'id':d['id'],'name':d['name'],'protocol':protocol,'ip':d['host'],'port':d['port'],
                    'rtsp_port':d['rtsp_port'],'username':d['username'],'password':clear_passwords[d['id']]}
                connection=validate_device(raw,None,runtime)
                multiple=sum(c['device_id']==d['id'] for c in data['channels'])>1
                parent={'id':d['id'],'name':connection['name'],'kind':'recorder' if d['kind']=='nvr' or multiple else 'camera',
                    'connection_mode':mode,'connection_key':runtime.store.connection_key(connection),
                    'connection':{k:connection[k] for k in CONNECTION_FIELDS if k in connection},
                    'aurora':{'model':str(d.get('model') or '')[:100],'vendor':str(d.get('vendor') or '')[:100],
                        'hidden':bool(d.get('hidden')),'enabled':bool(d.get('enabled',1)),'events_enabled':bool(d.get('events_enabled',0))}}
                devices.append(parent)
                for c in (c for c in data['channels'] if c['device_id']==d['id']):
                    identifier(c['id']);number=int(c['number'])-1
                    camera=validate_device({**{k:v for k,v in raw.items() if k!='password'},'id':c['id'],'name':c['name'],
                        'channel':number,'rtsp_path':c['main_path'],'rtsp_sub_path':c['sub_path'],'audio_enabled':bool(c.get('has_audio'))},connection,runtime)
                    source_key=('dvrip:'+str(number)) if mode=='dvrip' else 'rtsp:'+c['id']
                    camera.update(recorder_id=d['id'],source_key=source_key,is_hidden=bool(c.get('hidden')),enabled=bool(c.get('enabled',1)),
                        visibility_revision=0,origin_id=runtime.settings()['catalog_origin'])
                    cameras.append(camera);sources[c['id']]=camera
            spaces=[]
            for s in data['spaces']:
                identifier(s['id'])
                zones=[{'id':identifier(z['id']),'name':text(z['name'],'Зона',100,True),'icon':icon(z.get('icon'),'map-pin')}
                    for z in data['zones'] if z['space_id']==s['id']]
                members=[{'id':uid('member'),'channel_id':m['channel_id'],'source_id':m['channel_id'],'zone_id':m.get('zone_id')}
                    for m in data['space_members'] if m['space_id']==s['id'] and m['channel_id'] in sources]
                spaces.append({'id':s['id'],'name':text(s['name'],'Пространство',100,True),'icon':icon(s.get('icon'),'layers'),
                    'zones':zones,'members':members,'camera_ids':[m['channel_id'] for m in members]})
            users=[]
            for u in data['users']:
                scope=_json(u['scopes'],{});grants={k:{} for k in access.KINDS}
                for grant in data['grants']:
                    if grant['user_id']!=u['id']:continue
                    kind={'space':'spaces','zone':'zones','channel':'channels','device':'devices'}.get(grant['kind'])
                    if kind and grant['target_id']!='*' and grant['level'] in ('read','edit'):grants[kind][grant['target_id']]=grant['level']
                user={'username':u['username'],'alias':u.get('display_name') or u['username'],'role':'admin' if u['role']=='admin' else 'viewer',
                    'password_hash':import_aurora_hash(u['password_hash']),'active':bool(u.get('active',1)),
                    'theme':u.get('theme') or 'auto','language':u.get('language') or 'ru','timezone':u.get('timezone') or '',
                    'avatar':image_ref(u.get('avatar','')),'grants':grants,
                    'permissions':{'live':scope.get('live_view',True),'archive_view':scope.get('archive_view',True),
                        'archive_export':u['role']=='admin','create_devices':scope.get('devices_manage',False),
                        'edit_spaces':any(v=='edit' for v in grants['spaces'].values()) or any(v=='edit' for v in grants['zones'].values())},
                    'aurora_scopes':{k:bool(scope.get(k,k=='walls_edit')) for k in ('walls_edit','manual_record','events_view')}}
                users.append(access.normalize_user(user))
            commit_catalog(runtime,cameras,devices,spaces,users)
            for key in ('branding','appearance','general','media','network','recording'):
                patch=settings.get(key)
                if not isinstance(patch,dict):continue
                patch={k:v for k,v in patch.items() if k in aurora_settings.DEFAULTS[key]}
                if key=='branding':
                    for field in ('logo','favicon'):patch[field]=image_ref(patch.get(field,''))
                aurora_settings.save(key,patch)
            state={'walls':[],'presets':[]}
            for table,key in (('walls','walls'),('wall_presets','presets')):
                for wall in data[table]:
                    owner=usernames.get(wall.get('owner_id'))
                    if owner is None:owner=next(u['username'] for u in users if u['role']=='admin')
                    layout=_validate_layout(_json(wall['layout'],{'id':'4'}))
                    value={'id':identifier(wall['id']),'owner_id':owner,'name':text(wall['name'],'Видеостена',80,True),
                        'layout':layout,'created_at':wall.get('created_at',''),'updated_at':wall.get('updated_at','')}
                    if key=='walls':value.update(icon=icon(wall.get('icon'),'monitor'),is_default=bool(wall.get('is_default')),
                        cells=[c if c and c['channel_id'] in sources else None for c in _validate_cells(_json(wall['cells'],[]),layout)])
                    state[key].append(value)
            stored=runtime.settings();stored['aurora_state']=state;runtime.store.save_settings(stored)
            from .aurora_catalog import prune_walls
            prune_walls()
            if copy_recordings:
                entry=(source/'media'/'entry').resolve()
                for row in data['recordings']:
                    if row.get('kind')!='wvw' or row.get('status')!='ready' or row['channel_id'] not in sources:continue
                    parts=PurePosixPath(str(row['path']).replace('\\','/')).parts
                    if 'entry' not in parts:report['recordings_missing']+=1;continue
                    relative=Path(*parts[parts.index('entry')+1:])
                    original=(entry/relative).resolve()
                    if not original.is_relative_to(entry) or not original.is_file():report['recordings_missing']+=1;continue
                    if original.suffix.lower()!='.mp4':report['recordings_missing']+=1;continue
                    folder=recorder.root/row['channel_id']/('import-'+uuid.uuid4().hex);folder.mkdir(parents=True)
                    destination=folder/'segment-000000.mp4'
                    shutil.copyfile(original,destination)
                    start=datetime.fromisoformat(row['start_at'])
                    if start.tzinfo is None:start=start.replace(tzinfo=zone)
                    recorder.index_file(destination,row['channel_id'],start.timestamp());report['recordings_copied']+=1
            report.update(users=len(users),devices=len(devices),channels=len(cameras),spaces=len(spaces))
            (draft/'AURORA_MIGRATION.json').write_bytes(json.dumps(report,ensure_ascii=False,indent=2).encode())
        recorder.close()
        if draft.resolve().parent!=target.parent or target.exists():raise ValueError('Каталог назначения изменился во время переноса')
        draft.rename(target)
        report['destination_created']=True
        return report
    except BaseException:
        recorder.close()
        # A failed staging directory is retained for inspection. Never delete
        # source data or overwrite a destination in an error recovery path.
        raise
