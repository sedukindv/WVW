"""Inspect, stage and apply a complete source release with file rollback."""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import stat
import uuid
import zipfile
from pathlib import Path, PurePosixPath

MAX_PACKAGE = 64 * 1024 * 1024
MAX_EXPANDED = 160 * 1024 * 1024
VERSION_PATTERN = re.compile(r"\d+\.\d+\.\d+")
FORBIDDEN_PARTS = {"data", ".git", ".venv", "venv", "node_modules", "__pycache__"}


def version(value):
    clean = str(value).removeprefix("v")
    if not VERSION_PATTERN.fullmatch(clean):
        raise ValueError("Некорректная версия пакета")
    return tuple(map(int, clean.split(".")))


def inspect_package(path):
    path = Path(path)
    if not path.is_file() or path.stat().st_size > MAX_PACKAGE:
        raise ValueError("Пакет обновления должен быть ZIP до 64 МБ")
    files = {}
    with zipfile.ZipFile(path) as archive:
        total = 0
        prefix = None
        for entry in archive.infolist():
            if entry.is_dir():
                continue
            name = PurePosixPath(entry.filename)
            if len(name.parts) < 2 or name.is_absolute() or any(part in {"", ".", ".."} or ":" in part or "\\" in part for part in name.parts):
                raise ValueError("Некорректный путь внутри обновления")
            if prefix is None:
                prefix = name.parts[0]
            if name.parts[0] != prefix or set(name.parts[1:]) & FORBIDDEN_PARTS:
                raise ValueError("Обновление содержит посторонние каталоги")
            if stat.S_ISLNK(entry.external_attr >> 16):
                raise ValueError("Символические ссылки в обновлении запрещены")
            total += entry.file_size
            if total > MAX_EXPANDED or len(files) >= 3000:
                raise ValueError("Превышен предел размера обновления")
            relative = PurePosixPath(*name.parts[1:]).as_posix()
            if relative in files:
                raise ValueError("Повторяющийся файл обновления")
            files[relative] = archive.read(entry)
    try:
        info = json.loads(files["BUILD_INFO.json"])
        manifest = json.loads(files["SOURCE_MANIFEST.json"])
    except (ValueError, KeyError):
        raise ValueError("В пакете нет метаданных WVW и манифеста файлов") from None
    version(info.get("version"))
    required = {"app.py", "requirements.txt", "hub/core.py", "wvw/application.py", "ui/index.html"}
    if not required <= files.keys():
        raise ValueError("Пакет WVW неполный")
    if not isinstance(manifest, list):
        raise ValueError("Повреждён манифест обновления")
    declared = {}
    for entry in manifest:
        if not isinstance(entry, dict) or not isinstance(entry.get("path"), str):
            raise ValueError("Повреждён манифест обновления")
        name = entry["path"]
        if name in declared or name not in files:
            raise ValueError("Состав обновления не совпадает с манифестом")
        if hashlib.sha256(files[name]).hexdigest() != entry.get("sha256"):
            raise ValueError("Контрольная сумма файла обновления не совпала")
        declared[name] = entry["sha256"]
    if set(files) != set(declared) | {"SOURCE_MANIFEST.json"}:
        raise ValueError("Обновление содержит файлы вне манифеста")
    return {"version": info["version"], "files": len(files), "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}, files


def stage_package(package, data_dir):
    try:
        summary, files = inspect_package(package)
    except (zipfile.BadZipFile, UnicodeDecodeError, AttributeError) as error:
        raise ValueError("Не удалось прочитать пакет обновления") from error
    folder = Path(data_dir) / "updates" / uuid.uuid4().hex
    source = folder / "source"
    source.mkdir(parents=True)
    for name, raw in files.items():
        target = source / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(raw)
    (folder / "inspection.json").write_bytes(json.dumps(summary).encode())
    return folder.name, summary


def safe_destination(root, relative):
    root = Path(root).resolve()
    candidate = root / relative
    if not candidate.resolve().is_relative_to(root):
        raise ValueError("Файл обновления выходит за каталог приложения")
    return candidate


def apply_staged(root, data_dir, identifier):
    if not re.fullmatch(r"[a-f0-9]{32}", identifier):
        raise ValueError("Некорректный ID обновления")
    root = Path(root).resolve()
    folder = Path(data_dir).resolve() / "updates" / identifier
    source = folder / "source"
    if not source.is_dir():
        raise ValueError("Подготовленный пакет отсутствует")
    backup = folder / "previous"
    if backup.exists():
        raise ValueError("Пакет уже применялся")
    summary = json.loads((folder / "inspection.json").read_bytes())
    manifest = json.loads((source / "SOURCE_MANIFEST.json").read_bytes())
    declared = {entry["path"]: entry["sha256"] for entry in manifest}
    actual = {path.relative_to(source).as_posix(): path for path in source.rglob("*") if path.is_file()}
    if set(actual) != set(declared) | {"SOURCE_MANIFEST.json"}:
        raise ValueError("Состав подготовленного обновления изменился")
    for name, digest in declared.items():
        if hashlib.sha256(actual[name].read_bytes()).hexdigest() != digest:
            raise ValueError("Подготовленный файл обновления изменился")
    originals = {}
    backup.mkdir()
    entries = sorted(path for path in source.rglob("*") if path.is_file())
    try:
        for path in entries:
            relative = path.relative_to(source).as_posix()
            target = safe_destination(root, relative)
            old = target.read_bytes() if target.is_file() else None
            originals[relative] = old is not None
            if old is not None:
                saved = backup / relative
                saved.parent.mkdir(parents=True, exist_ok=True)
                saved.write_bytes(old)
        (folder / "rollback.json").write_bytes(json.dumps(originals).encode())
        for path in entries:
            relative = path.relative_to(source).as_posix()
            target = safe_destination(root, relative)
            target.parent.mkdir(parents=True, exist_ok=True)
            temp = target.with_name(target.name + ".wvw-update-" + uuid.uuid4().hex)
            try:
                shutil.copyfile(path, temp)
                os.replace(temp, target)
            finally:
                if temp.exists():
                    temp.unlink()
        return summary
    except BaseException:
        rollback(root, data_dir, identifier)
        raise


def rollback(root, data_dir, identifier):
    if not re.fullmatch(r"[a-f0-9]{32}", identifier):
        raise ValueError("Некорректный ID обновления")
    folder = Path(data_dir).resolve() / "updates" / identifier
    manifest = folder / "rollback.json"
    if not manifest.is_file():
        return
    for relative, existed in json.loads(manifest.read_bytes()).items():
        target = safe_destination(root, relative)
        if existed:
            shutil.copyfile(folder / "previous" / relative, target)
        elif target.is_file():
            target.unlink()
