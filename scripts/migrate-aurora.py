#!/usr/bin/env python3
"""Inspect first; --apply creates a new destination without touching Aurora."""
import argparse
import json
import sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from hub.aurora_migration import inspect_source,migrate

parser=argparse.ArgumentParser(description='Перенос конфигурации Aurora в новый каталог данных WVW 0.9.8')
parser.add_argument('--source',required=True,help='Каталог data Aurora с wvw.sqlite3 и .secret')
parser.add_argument('--target',help='Новый, не существующий каталог data для 0.9.8')
parser.add_argument('--apply',action='store_true',help='Выполнить перенос; без этого ключа только сводка')
parser.add_argument('--copy-recordings',action='store_true',help='Скопировать готовые MP4 и построить новый индекс FFprobe')
parser.add_argument('--source-timezone',help='IANA-пояс старых записей, если отличается от настроек Aurora')
args=parser.parse_args()
try:
    if args.apply:
        if not args.target:parser.error('--apply требует --target')
        result=migrate(args.source,args.target,copy_recordings=args.copy_recordings,source_timezone=args.source_timezone)
    else:result=inspect_source(args.source)
    print(json.dumps(result,ensure_ascii=False,indent=2))
except (ValueError,OSError) as exc:
    print(str(exc),file=sys.stderr);sys.exit(1)
