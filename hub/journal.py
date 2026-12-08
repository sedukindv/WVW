"""Operator log aggregation and explicitly anonymized diagnostic export."""
import json
import re
from datetime import datetime


def group_repetitions(items):
    result = []
    technical = {'live.profile_probe', 'archive.list', 'device.check'}
    for item in items:
        detail = json.loads(item['detail']) if item.get('detail') else {}
        if not isinstance(detail,dict):detail={}
        key = (item['action'], item['target'], item['actor'], item['result'],
               *(detail.get(field) for field in ('stream', 'reason_code', 'error_code', 'codec', 'records')))
        previous = result[-1] if result else None
        try:
            nearby = previous and 0 <= (datetime.fromisoformat(previous['first_at']) - datetime.fromisoformat(item['at'])).total_seconds() <= 60
        except (ValueError, TypeError):
            nearby = False
        if item['action'] in technical and previous and previous['_key'] == key and nearby:
            previous['count'] += 1
            previous['first_at'] = item['at']
        else:
            result.append({**item, 'count': 1, 'first_at': item['at'], '_key': key})
    for item in result:
        del item['_key']
    return result


def anonymized(items):
    identities = {}
    def identifier(value, kind='source'):
        if not value: return ''
        key = (kind, str(value))
        if key not in identities: identities[key] = kind + '-' + str(1 + sum(k[0] == kind for k in identities))
        return identities[key]
    # Exclude free descriptions, addresses, paths, names, URLs and nested packets.
    tokens = {'stage', 'last_stage', 'close_reason', 'reason_code', 'error_code', 'error_type',
              'result', 'stream', 'source_codec', 'output_codec', 'codec'}
    times = {'started_at', 'requested_start', 'file_start', 'actual_start', 'start', 'end'}
    hashes = {'trace', 'file_ref'}
    numbers = {'duration_ms', 'frames', 'bytes_out', 'fps', 'records', 'channel_number',
               'packet_id', 'packet_bytes', 'empty_packets', 'ffmpeg_returncode', 'ret', 'audio', 'download'}
    result=[]
    for row in items:
        detail = json.loads(row['detail']) if row.get('detail') else {}
        clean={}
        for key, value in detail.items() if isinstance(detail, dict) else []:
            if key in numbers and isinstance(value,(int,float,bool,type(None))):clean[key]=value
            elif key in tokens and isinstance(value,str) and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_-]{0,79}',value):clean[key]=value
            elif key in hashes and isinstance(value,str) and re.fullmatch(r'[a-fA-F0-9-]{8,64}',value):clean[key]=value
            elif key in times and isinstance(value,str):
                try:datetime.fromisoformat(value)
                except ValueError:continue
                clean[key]=value
            elif key in {'channel_id','device_id','id'}:clean[key]=identifier(value)
        result.append({**row, 'actor': 'system' if row['actor']=='system' else identifier(row['actor'],'operator'),
                       'target':identifier(row['target']), 'detail':json.dumps(clean,ensure_ascii=False) if clean else ''})
    return result
