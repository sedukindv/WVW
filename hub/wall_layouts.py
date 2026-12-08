"""Pure Aurora layout validation; independent of playback and storage."""

BUILTIN_LAYOUTS=("1","4","8","16","32","64")

def _validate_layout(layout) -> dict:
    if not isinstance(layout, dict):
        raise ValueError("Некорректная раскладка")
    layout_id = str(layout.get("id") or "4")
    if layout_id in BUILTIN_LAYOUTS:
        return {"id": layout_id}
    if layout_id != "custom":
        layout_id = "custom"
    columns = int(layout.get("columns") or 4)
    rows = int(layout.get("rows") or 4)
    if not (1 <= columns <= 16 and 1 <= rows <= 16):
        raise ValueError("Сетка: от 1 до 16 строк и столбцов")
    cells = layout.get("cells")
    if not isinstance(cells, list) or not cells:
        cells = [
            {"x": x, "y": y, "w": 1, "h": 1}
            for y in range(rows) for x in range(columns)
        ]
    if len(cells) > 64:
        raise ValueError("В раскладке не больше 64 ячеек")
    clean = []
    for cell in cells:
        try:
            x, y = int(cell.get("x", 0)), int(cell.get("y", 0))
            w, h = int(cell.get("w", 1)), int(cell.get("h", 1))
        except (TypeError, ValueError):
            raise ValueError("Некорректная ячейка раскладки") from None
        if w < 1 or h < 1 or x < 0 or y < 0 or x + w > columns or y + h > rows:
            raise ValueError("Ячейка выходит за границы сетки")
        clean.append({"x": x, "y": y, "w": w, "h": h})
    grid = [[0] * columns for _ in range(rows)]
    for cell in clean:
        for row in range(cell["y"], cell["y"] + cell["h"]):
            for column in range(cell["x"], cell["x"] + cell["w"]):
                if grid[row][column]:
                    raise ValueError("Ячейки раскладки пересекаются")
                grid[row][column] = 1
    if any(not value for line in grid for value in line):
        raise ValueError("Раскладка должна полностью покрывать сетку без пропусков")
    return {"id": "custom", "columns": columns, "rows": rows, "cells": clean}

def layout_capacity(layout: dict) -> int:
    if not layout:
        return 1
    if layout.get("id") in BUILTIN_LAYOUTS:
        return int(layout["id"])
    cells = layout.get("cells") or []
    return max(1, len(cells))

def _validate_cells(cells, layout: dict) -> list:
    if not isinstance(cells, list):
        raise ValueError("Некорректный список ячеек")
    capacity = layout_capacity(layout)
    if len(cells) > 4096:
        raise ValueError("Слишком много ячеек")
    clean = []
    for cell in cells[:4096]:
        if cell is None:
            clean.append(None)
            continue
        if not isinstance(cell, dict):
            clean.append(None)
            continue
        channel_id = str(cell.get("channel_id") or "")
        if not channel_id:
            clean.append(None)
            continue
        clean.append({
            "channel_id": channel_id,
            "profile": "sub" if cell.get("profile") == "sub" else "main",
            "fit": cell.get("fit") if cell.get("fit") in ("contain", "width", "whole") else "contain",
            **({"quality_auto": True} if cell.get("quality_auto") is True else {}),
        })
    while len(clean) < capacity:
        clean.append(None)
    return clean
