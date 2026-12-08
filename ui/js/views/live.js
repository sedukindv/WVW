import { wallWorkspace } from "../wall-workspace.js";
import { sourceTree, bindSourceTree } from "../wall-sources.js";
import { occupiedPages, trimVacantTail } from "../wall-pages.js";
import { editLayout } from "../layout-editor.js";
/* Просмотр: видеостены, раскладки, источники, живые плитки. */

import { api, request } from "../api.js";
import { t } from "../i18n.js";
import { channelById, channels, refreshCatalog, state } from "../store.js";
import { $, $$, closeMenu, confirmDialog, debounce, esc, icon, modal, openMenu, toast } from "../ui.js";
import { iconChooser } from "./spaces.js";
import { paintWallNav } from "../main.js";
import { forgetLiveCapabilities, liveCapabilities } from "../live-capabilities.js";
import "/static/archive-core.js";

const BUILTIN = {
  1: { columns: 1, rows: 1 },
  4: { columns: 2, rows: 2 },
  8: { columns: 4, rows: 4, cells: [
    { x: 0, y: 0, w: 3, h: 3 },
    ...[[3, 0], [3, 1], [3, 2], [0, 3], [1, 3], [2, 3], [3, 3]].map(([x, y]) => ({ x, y, w: 1, h: 1 })),
  ] },
  16: { columns: 4, rows: 4 },
  32: { columns: 8, rows: 4 },
  64: { columns: 8, rows: 8 },
};

const READY_LAYOUTS = [
  { id: "two-priority", label: ["Два приоритета", "Two priorities"],
    layout: readyLayout(4, 4, [[0, 0, 2, 2], [2, 0, 2, 2], [0, 2], [1, 2], [2, 2], [3, 2], [0, 3], [1, 3], [2, 3], [3, 3]]) },
  { id: "panorama", label: ["Панорама", "Panorama"], layout: readyLayout(2, 2, [[0, 0, 2, 1], [0, 1], [1, 1]]) },
  { id: "focus-three", label: ["Главная и три обзорных", "Main and three overview tiles"],
    layout: readyLayout(3, 3, [[0, 0, 2, 3], [2, 0], [2, 1], [2, 2]]) },
  { id: "two-focus", label: ["Два акцента", "Two highlights"],
    layout: readyLayout(4, 2, [[1, 0, 1, 2], [2, 0, 1, 2], [0, 0], [0, 1], [3, 0], [3, 1]]) },
  { id: "focus", label: ["Главная и пять обзорных", "Main and five overview tiles"], layout: {
    id: "custom", columns: 3, rows: 3,
    cells: [{ x: 0, y: 0, w: 2, h: 2 }, ...[[2, 0], [2, 1], [0, 2], [1, 2], [2, 2]].map(([x, y]) => ({ x, y, w: 1, h: 1 }))],
  } },
];

function readyLayout(columns, rows, rectangles) {
  return { id: "custom", columns, rows, cells: rectangles.map(([x, y, w = 1, h = 1]) => ({ x, y, w, h })) };
}

const WALL_ICONS = ["monitor", "monitor-play", "building-2", "warehouse", "home", "store", "factory", "trees", "car", "ship", "camera", "map"];

const view = {
  root: null,
  ctx: null,
  wall: null,
  cells: [],
  presets: [],
  presetsRequest: null,
  profileInfo: new Map(),
  page: 0,
  selected: -1,
  players: new Map(),
  tiles: new Map(),
  saveTimer: 0,
  saveState: "idle",
  focus: null,
  preview: null,
  sourceMode: "spaces",
  sourceFilter: "all",
  query: "",
  destroyed: false,
  rootBound: false,
  canEdit: false,
  pendingSave: false,
  saving: null,
  mountId: 0,
};

export function render(container, ctx) {
  view.rootEvents?.abort();
  view.rootEvents = new AbortController();
  view.mountId++;
  view.root = container;
  view.ctx = ctx;
  view.destroyed = false;
  view.rootBound = false;
  view.page = 0;
  view.selected = -1;
  view.pendingSave = false;
  view.saveState = "idle";
  view.focus = null;
  view.preview = null;
  view.fitOverrides = new WeakMap();
  const savedSizing = localStorage.getItem("wvw.autoSize." + state.user.username);
  view.hasSizingPreference = savedSizing !== null;
  view.autoSize = savedSizing !== "false";
  view.wall = null;
  view.cells = [];
  container.innerHTML = `<div class="empty"><div class="glyph">${icon("loader-2")}</div><span>${esc(t("Загружаем видеостены…", "Loading walls…"))}</span></div>`;
  init();
  window.addEventListener("wvw:catalog",catalogChanged);
  return { destroy: cleanup, beforeLeave: flushSave };
}

async function init() {
  const mountingRoot = view.root;
  const mountId = view.mountId;
  try {
    if (!state.loadedCatalog) await refreshCatalog();
  } catch (error) {
    toast(error.message, "error");
  }
  if (view.destroyed || view.root !== mountingRoot || view.mountId !== mountId) return;
  const walls = state.walls;
  const camera = channelById(view.ctx.query.camera);
  const requested = view.ctx.query.wall;
  view.wall = walls.find((wall) => wall.id === requested) || walls.find((wall) => wall.is_default) || walls[0] || null;
  if (!view.wall && (camera || !state.user.scopes.walls_edit)) {
    view.wall = {id:"", name:t("Просмотр", "Live"), layout:{id:"1"}, cells:[]};
  }
  if (!view.wall) {
    view.root.innerHTML = `<div class="empty" style="height:100%">
      <div class="glyph">${icon("monitor")}</div>
      <strong>${esc(t("Нет видеостен", "No walls yet"))}</strong>
      <p>${esc(t("Создайте первую видеостену, чтобы разместить камеры.", "Create the first wall to place cameras."))}</p>
      <button class="btn btn-primary" data-act="new-wall">${icon("plus")}${esc(t("Новая видеостена", "New wall"))}</button>
    </div>`;
    $("[data-act='new-wall']", view.root).addEventListener("click", createWallDialog);
    return;
  }
  view.wall = { ...view.wall };
  if (camera) {
    view.wall = { ...view.wall, name: camera.name, layout: { id: "1" },
      cells: [{ channel_id: camera.id, profile: "main", fit: "contain" }] };
  }
  view.canEdit = !camera && Boolean(state.user.scopes.walls_edit);
  view.cells = sanitize((view.wall.cells || []).map((cell) => cell && { ...cell }), capacity(view.wall.layout));
  view.presets = [];
  paintShell();
  bindShell();
  paintSources();
  paintWall();
}

/* ---------- Разметка ---------- */

function paintShell() {
  const {wall, canEdit, autoSize, sourceMode, query} = view;
  view.root.innerHTML = wallWorkspace({wall, canEdit, autoSize, sourceMode, query, sourcesOpen:window.innerWidth > 900});
  paintLayoutPicker();
  $("[data-act='new-wall']", view.root)?.addEventListener("click", createWallDialog);
  $("[data-act='save-wall']", view.root)?.addEventListener("click", saveWall);
  $("[data-act='return-wall']", view.root)?.addEventListener("click", restoreWall);
}

function paintLayoutPicker() {
  const holder = $("[data-layouts]", view.root);
  if (!holder) return;
  holder.hidden = !view.canEdit;
  const current = view.wall.layout?.id || "4";
  const builtin = ["1", "4", "8", "16", "32", "64"].map((id) =>
    `<button class="layout-btn ${current === id ? "is-active" : ""}" aria-pressed="${current === id}" data-layout="${id}" aria-label="${id} ${t("окон", "tiles")}" title="${id} ${t("окон", "tiles")}">${layoutGlyph(id)}</button>`).join("");
  const custom = view.wall.layout?.id === "custom"
    ? `<button class="layout-btn is-active" data-layout="custom" title="${esc(t("Редактировать раскладку", "Edit layout"))}">${layoutGlyph("custom", view.wall.layout)}</button>`
    : "";
  holder.innerHTML = builtin + custom;
  const compact = $("[data-compact-layout]", view.root);
  if (compact) {
    const count = capacity(view.wall.layout);
    compact.innerHTML = icon("layout-dashboard") + esc(t("Раскладка", "Layout")) + " · " + count;
    compact.onclick = () => {
      const box = compact.getBoundingClientRect();
      const options = Object.keys(BUILTIN).map(id => ({label:t(`${id} окон`, `${id} tiles`), selected:current === id, action:() => applyLayout({id})}));
      options.push("-", {label:t("Готовые и свои раскладки", "Ready and saved layouts"), icon:"layout-dashboard", action:presetsManagerDialog});
      if (current === "custom") options.push({label:t("Редактировать раскладку","Edit layout"),icon:"pencil",action:openLayoutEditor});
      openMenu(box.left,box.bottom,options,compact);
    };
  }
}

function layoutGlyph(id, layout = null) {
  const grid = (columns, rows, cells = null) => {
    const x0 = 1.4, y0 = 1.4, area = 21.2;
    const gap = Math.max(0.45, Math.min(1.25, 7 / Math.max(columns, rows)));
    const items = cells || Array.from({ length: columns * rows }, (_, i) => ({ x: i % columns, y: Math.floor(i / columns), w: 1, h: 1 }));
    return items.map((cell) => {
      const x = x0 + (cell.x / columns) * area + gap / 2;
      const y = y0 + (cell.y / rows) * area + gap / 2;
      const w = Math.max(0.8, (cell.w / columns) * area - gap);
      const h = Math.max(0.8, (cell.h / rows) * area - gap);
      return `<rect x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${w.toFixed(2)}" height="${h.toFixed(2)}" rx="${Math.min(1.5, gap * 1.4).toFixed(2)}" />`;
    }).join("");
  };
  const spec = id === "custom" ? layout : BUILTIN[id];
  const count = spec?.cells?.length ?? Number(id);
  const svg = parts => `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="0.7" y="0.7" width="22.6" height="22.6" rx="3" fill="none" stroke="currentColor" stroke-width="0.8" opacity=".55"/>${parts}</svg>`;
  if (count > 16) return `<span class="layout-mark" aria-hidden="true">${svg('<path fill-opacity=".25" stroke="currentColor" stroke-opacity=".7" stroke-linejoin="round" d="M4.3 2.8h5.5a1.5 1.5 0 0 1 1.5 1.5v.9h1.4v-.9a1.5 1.5 0 0 1 1.5-1.5h5.5a1.5 1.5 0 0 1 1.5 1.5v5.5a1.5 1.5 0 0 1-1.5 1.5h-.9v1.4h.9a1.5 1.5 0 0 1 1.5 1.5v5.5a1.5 1.5 0 0 1-1.5 1.5h-5.5a1.5 1.5 0 0 1-1.5-1.5v-.9h-1.4v.9a1.5 1.5 0 0 1-1.5 1.5H4.3a1.5 1.5 0 0 1-1.5-1.5v-5.5a1.5 1.5 0 0 1 1.5-1.5h.9v-1.4h-.9a1.5 1.5 0 0 1-1.5-1.5V4.3a1.5 1.5 0 0 1 1.5-1.5Z"/>')}<b>${count}</b></span>`;
  return svg(spec ? grid(spec.columns, spec.rows, spec.cells) : "");
}

function bindShell() {
  const root = view.root;
  if (!view.rootBound) {
    view.rootBound = true;
    root.addEventListener("click", (event) => {
      const tab = event.target.closest("[data-mode]");
      if (tab && tab.closest("[data-source-tabs]")) {
        view.sourceMode = tab.dataset.mode;
        $$("[data-source-tabs] button", root).forEach(node => {
          node.classList.toggle("is-active", node === tab);
          node.setAttribute("aria-pressed", String(node === tab));
        });
        paintSources();
      }
    }, {signal:view.rootEvents.signal});
  }

  $("[data-act='sources']", root)?.addEventListener("click", () => {
    const hidden = $("[data-sources]", root).classList.toggle("is-collapsed");
    $("[data-act='sources']", root).setAttribute("aria-expanded", String(!hidden));
  });
  $("[data-act='auto-size']", root).addEventListener("click", event => {
    view.autoSize = !view.autoSize;
    localStorage.setItem("wvw.autoSize." + state.user.username, String(view.autoSize));
    event.currentTarget.setAttribute("aria-pressed", String(view.autoSize));
    view.hasSizingPreference = true;
    view.fitOverrides = new WeakMap();
    if (view.canEdit && !view.preview && view.cells.some(cell => cell && cell.fit && cell.fit !== "contain")) {
      for (const cell of view.cells) if (cell) cell.fit = "contain";
      scheduleSave();
    }
    for (const tile of view.tiles.values()) {
      const cell = pageCells()[Number(tile.dataset.index)];
      $(".tile-media", tile).classList.toggle("fit-width", autoSizeFor(cell));
      tile.resetZoom();
    }
  });
  $("[data-act='fullscreen']", root)?.addEventListener("click", toggleFullscreen);
  $("[data-act='presets']", root)?.addEventListener("click", () => presetsManagerDialog());
  $("[data-act='wall-menu']", root)?.addEventListener("click", (event) => wallMenu(event.currentTarget));
  $("[data-layouts]", root)?.addEventListener("click", (event) => {
    const button = event.target.closest("[data-layout]");
    if (!button) return;
    if (button.dataset.layout === "custom") {
      openLayoutEditor();
      return;
    }
    applyLayout({ id: button.dataset.layout });
  });
  const search = $("[data-search]", root);
  search?.addEventListener("input", debounce(() => {
    view.query = search.value;
    paintSources();
  }, 140));
  for (const [selector, key] of [["[data-source-picker]", "groupItems"], ["[data-status-picker]", "statusItems"]]) {
    const picker = $(selector, root);
    picker.onclick = () => {
      if (picker.getAttribute("aria-expanded") === "true") return closeMenu();
      const rect = picker.getBoundingClientRect();
      openMenu(rect.left, rect.bottom, view[key], picker);
    };
  }
  $(".wall-pager", root).onclick = event => {
    const button = event.target.closest("[data-page]");
    if (!button || button.disabled) return;
    const { pages, active } = occupiedPages(view.cells, capacity(view.wall.layout), view.page);
    const target = pages[pages.indexOf(active) + Number(button.dataset.page)];
    if (target) {
      view.page = target.number;
      view.selected = -1;
      paintWall();
      if (button.disabled) $(".wall-pager button:not(:disabled)", root)?.focus({preventScroll:true});
    }
  };

  const canvas = $("[data-canvas]", root);
  bindSourceTree($("[data-tree]", root), canvas, {
    camera: id => view.canEdit ? place(id) : openSourceSelection([id]),
    group: openSourceSelection,
  });
  canvas?.addEventListener("dragover", (event) => {
    const types = event.dataTransfer?.types || [];
    const single = types.includes("text/wvw-channel");
    if (!single && !types.includes("text/wvw-group")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    const tile = single && view.canEdit && event.target.closest(".tile");
    $$(".is-target", canvas).forEach(node => node.classList.remove("is-target"));
    (tile || $("[data-drop-wall]", canvas)).classList.add("is-target");
  });
  canvas?.addEventListener("dragleave", () => {
    $$(".is-target", canvas).forEach(node => node.classList.remove("is-target"));
  });
  canvas?.addEventListener("drop", (event) => {
    const single = event.dataTransfer?.getData("text/wvw-channel");
    const group = event.dataTransfer?.getData("text/wvw-group");
    if (!single && !group) return;
    event.preventDefault();
    canvas.classList.remove("is-source-dragging");
    $$(".is-target", canvas).forEach(node => node.classList.remove("is-target"));
    if (single) {
      const tile = event.target.closest(".tile");
      if (tile && view.canEdit) place(single, Number(tile.dataset.index));
      else openSourceSelection([single]);
      return;
    }
    let ids;
    try { ids = JSON.parse(group); } catch { return; }
    if (Array.isArray(ids)) openSourceSelection(ids);
  });
}

/* ---------- Источники ---------- */

function paintSources() {
  const tree = $("[data-tree]", view.root);
  if (!tree) return;
  const scrollTop=tree.scrollTop;
  const groups = view.sourceMode === "spaces" ? state.spaces : state.devices.filter(device => !device.hidden && device.enabled);
  if (!groups.some(item => item.id === view.sourceGroup)) view.sourceGroup = "";
  const groupOptions = [[ "", view.sourceMode === "spaces" ? t("Все пространства", "All spaces") : t("Все устройства", "All devices") ],
    ...groups.map(item => [item.id, item.name])];
  const statusOptions = [["all", t("Все камеры", "All cameras")], ["placed", t("На видеостене", "On the wall")],
    ["available", t("Вне видеостены", "Off the wall")]];
  const entries = (options, field, glyph) => options.map(([id, label]) => ({
    label, icon: glyph, selected: view[field] === id, action: () => { view[field] = id; paintSources(); },
  }));
  view.groupItems = entries(groupOptions, "sourceGroup");
  view.statusItems = entries(statusOptions, "sourceFilter");
  const picker = $("[data-source-picker]", view.root);
  const groupLabel = groupOptions.find(([id]) => id === view.sourceGroup)[1];
  const statusLabel = statusOptions.find(([id]) => id === view.sourceFilter)[1];
  picker.textContent = picker.title = groupLabel;
  picker.setAttribute("aria-label", t("Группа камер", "Camera group") + " · " + groupLabel);
  const status = $("[data-status-picker]", view.root);
  status.innerHTML = icon("list-filter") + "<span>" + esc(statusLabel) + "</span>" + icon("chevron-down", "icon icon-sm");
  status.setAttribute("aria-label", t("Размещение камер", "Camera placement") + " · " + statusLabel);
  tree.innerHTML = sourceTree({devices:state.devices, spaces:state.spaces, mode:view.sourceMode,
    group:view.sourceGroup, placement:view.sourceFilter, placed:new Set(view.cells.filter(Boolean).map(cell => cell.channel_id)),
    query:view.query, editable:view.canEdit});
  tree.scrollTop = scrollTop;
}

/* ---------- Сетка и плитки ---------- */

function capacity(layout) {
  if (!layout) return 1;
  if (BUILTIN[layout.id]) return Number(layout.id);
  return Math.max(1, (layout.cells || []).length);
}

function slots(layout) {
  if (!layout) return [{ x: 0, y: 0, w: 1, h: 1 }];
  const spec = BUILTIN[layout.id] || layout;
  if (!spec.cells) {
    const { columns, rows } = spec;
    const result = [];
    for (let row = 0; row < rows; row += 1) {
      for (let col = 0; col < columns; col += 1) result.push({ x: col / columns, y: row / rows, w: 1 / columns, h: 1 / rows });
    }
    return result;
  }
  const columns = spec.columns || 1;
  const rows = spec.rows || 1;
  return spec.cells.map((cell) => ({
    x: cell.x / columns,
    y: cell.y / rows,
    w: cell.w / columns,
    h: cell.h / rows,
  }));
}

function pageCells() {
  const size = capacity(view.wall.layout);
  const start = view.page * size;
  return view.cells.slice(start, start + size).concat(Array(size).fill(null)).slice(0, size);
}

function paintWall() {
  const grid = $("[data-grid]", view.root);
  if (!grid) return;
  const rects = slots(view.wall.layout);
  const size = rects.length;
  const navigation = occupiedPages(view.cells, size, view.page);
  view.page = navigation.active.number;
  const cells = pageCells();
  const gap = Number(state.boot.appearance.wall_gap ?? 10) / Math.max(1, Math.sqrt(size));

  for (let index = 0; index < size; index += 1) {
    const rect = rects[index];
    let tile = view.tiles.get(index);
    if (!tile) {
      tile = document.createElement("div");
      tile.className = "tile";
      tile.dataset.index = String(index);
      tile.innerHTML = `<div class="tile-media" style="position:absolute;inset:0"></div>
        <div class="tile-chrome">
          <div class="tile-top"><span class="dot-live"></span><span class="name"></span><span class="spacer"></span><button type="button" class="profile-btn" data-tile="profile" data-profile>${icon("signal")}<span data-quality-value></span></button></div>
          <div class="tile-actions">
            <button class="icon-btn" data-tile="snapshot" title="${esc(t("Снимок", "Snapshot"))}">${icon("camera")}</button>
            <button class="icon-btn" data-tile="audio" aria-pressed="false" title="${esc(t("Звук выбранной камеры", "Selected camera audio"))}">${icon("volume-x")}</button>
            <button class="icon-btn" data-tile="archive" title="${esc(t("Архив", "Archive"))}">${icon("archive")}</button>
            <button class="icon-btn" data-tile="focus" title="${esc(t("Развернуть", "Expand"))}">${icon("maximize")}</button>
            <button class="icon-btn" data-tile="close" title="${esc(t("Убрать", "Remove"))}">${icon("x")}</button>
          </div>
        </div>
        <span class="tile-label"><span class="dot-live"></span><span data-label-name></span></span>
        <div class="tile-state hidden"></div>`;
      grid.append(tile);
      view.tiles.set(index, tile);
      bindTile(tile, index);
    }
    tile.style.left = `calc(${rect.x * 100}% + ${gap}px)`;
    tile.style.top = `calc(${rect.y * 100}% + ${gap}px)`;
    tile.style.width = `calc(${rect.w * 100}% - ${gap * 2}px)`;
    tile.style.height = `calc(${rect.h * 100}% - ${gap * 2}px)`;
    tile.classList.toggle("is-selected", index === view.selected);
    tile.querySelector(".tile-label").hidden = !state.boot.appearance.wall_labels;
    updateTile(index, cells[index]);
  }

  for (const [index, tile] of view.tiles) {
    if (index >= size) {
      stopPlayer(index);
      tile.remove();
      view.tiles.delete(index);
    }
  }
  paintPager(navigation);
  paintSaveState();
  if (view.sourceFilter !== "all") paintSources();
}

function paintPager({pages, active, total}) {
  const pager = $(".wall-pager", view.root);
  pager.hidden = pages.length < 2;
  if (pager.hidden) return;
  const range = active.first === active.last ? String(active.first) : active.first + "–" + active.last;
  $("[data-page-range]", pager).textContent = t(`Камеры ${range} из ${total}`, `Cameras ${range} of ${total}`);
  $('[data-page="-1"]', pager).disabled = active === pages[0];
  $('[data-page="1"]', pager).disabled = active === pages.at(-1);
}

function autoSizeFor(cell) {
  if (!cell) return false;
  if (view.fitOverrides.has(cell)) return view.fitOverrides.get(cell);
  if (view.hasSizingPreference && (!view.canEdit || view.preview)) return view.autoSize;
  return cell.fit === "width" || (view.autoSize && cell.fit !== "whole");
}

function updateTile(index, cell) {
  const tile = view.tiles.get(index);
  if (!tile) return;
  const media = $(".tile-media", tile);
  const zoomChannel = cell?.channel_id || "";
  if (tile.dataset.zoomChannel !== zoomChannel) {
    tile.dataset.zoomChannel = zoomChannel;
    tile.resetZoom();
  }

  if (!cell) {
    tile.classList.add("is-empty");
    stopPlayer(index);
    if (!media.querySelector(".placeholder")) {
      media.innerHTML = `<div class="placeholder">${icon("plus")}<span>${esc(t("Перетащите камеру", "Drop a camera"))}</span></div>`;
    }
    return;
  }
  tile.classList.remove("is-empty");
  media.classList.toggle("fit-width", autoSizeFor(cell));
  if (media.querySelector(".placeholder")) media.innerHTML = "";

  const channel = channelById(cell.channel_id);
  const player = view.players.get(index);
  if (player && player.key === `${cell.channel_id}|${cell.profile}`) {
    updateHeader(tile, channel, cell);
    return;
  }
  startPlayer(index, cell, channel);
  updateHeader(tile, channel, cell);
}

function updateHeader(tile, channel, cell) {
  $(".name", tile).textContent = channel ? channel.name : t("Камера недоступна", "Camera unavailable");
  $("[data-label-name]", tile).textContent = channel ? channel.name : t("Камера недоступна", "Camera unavailable");
  const profileNode = $("[data-profile]", tile);
  if (profileNode) {
    const actual = view.players.get(Number(tile.dataset.index))?.profile || cell.profile;
    const quality = actual === "sub" ? "SD" : "HD";
    const next = quality === "SD" ? "HD" : "SD";
    $("[data-quality-value]", profileNode).textContent = quality;
    profileNode.dataset.current = actual;
    profileNode.classList.toggle("is-active", cell.quality_auto === true);
    profileNode.hidden = !view.canEdit;
    profileNode.title = cell.quality_auto
      ? t(`Авто · ${quality} · выбрать ${next} вручную`, `Auto · ${quality} · select ${next} manually`)
      : t(`Качество ${quality} · переключить на ${next}`, `Quality ${quality} · switch to ${next}`);
    profileNode.setAttribute("aria-label", profileNode.title);
  }
  $(".tile-label .dot-live", tile).style.background = playerLive(tile) ? "var(--ok)" : "var(--text-3)";
  $(".dot-live", tile).style.background = playerLive(tile) ? "var(--ok)" : "var(--text-3)";
}

/** Переключение SD/HD в плитке: профиль проверяется, при недоступности
    переключение честно отклоняется и поток не рвётся. */
async function toggleProfile(index) {
  if (!view.canEdit) return;
  const cell = pageCells()[index];
  if (!cell) return;
  const tile = view.tiles.get(index);
  const button = tile && $("[data-profile]", tile);
  const target = (view.players.get(index)?.profile || cell.profile) === "main" ? "sub" : "main";
  if (button) {
    $("[data-quality-value]", button).textContent = "…";
    button.disabled = true;
  }
  try {
    let info = view.profileInfo.get(cell.channel_id);
    if (!info) {
      info = await api.get(`/api/aurora/channels/${encodeURIComponent(cell.channel_id)}/profiles`);
      view.profileInfo.set(cell.channel_id, info);
    }
    const profile = info.profiles?.[target];
    if (!profile || !profile.available) {
      toast(profile?.reason
        ? t(`Поток ${target === "sub" ? "SD" : "HD"} недоступен: `, `The ${target === "sub" ? "SD" : "HD"} stream is unavailable: `) + profile.reason
        : t("Второй поток недоступен на этой камере", "The secondary stream is unavailable on this camera"), "warn");
      return;
    }
    if (pageCells()[index] !== cell || view.tiles.get(index) !== tile) return;
    cell.profile = target;
    delete cell.quality_auto;
    restartTile(index);
    updateHeader(tile, channelById(cell.channel_id), cell);
    scheduleSave();
    toast(t(`Качество переключено: ${target === "sub" ? "SD" : "HD"}`, `Quality switched: ${target === "sub" ? "SD" : "HD"}`), "ok");
  } catch (error) {
    toast(error.message, "error");
  } finally {
    if (button) {
      button.disabled = false;
      if (pageCells()[index] === cell) updateHeader(tile, channelById(cell.channel_id), cell);
    }
  }
}

function playerLive(tile) {
  const video = $("video", tile);
  return Boolean(video && !video.paused && video.readyState >= 2);
}

function bindTile(tile, index) {
  tile.addEventListener("click", (event) => {
    if (event.target.closest("[data-tile]")) return;
    view.selected = index;
    $$(".tile", view.root).forEach((node) => node.classList.toggle("is-selected", node === tile));
  });
  tile.addEventListener("dblclick", () => focusTile(index));
  let rightGesture = null;
  let lastRightRelease = -Infinity;
  tile.addEventListener("pointerdown", event => {
    if (event.button === 2) lastRightRelease = -Infinity;
  }, true);
  tile.addEventListener("contextmenu", event => {
    event.preventDefault();
    if (event.button === 2 && (rightGesture || performance.now() - lastRightRelease < 350)) return;
    showTileMenu(event);
  });
  function showTileMenu(event) {
    view.selected = index;
    $$(".tile", view.root).forEach((node) => node.classList.toggle("is-selected", node === tile));
    const rect = tile.getBoundingClientRect();
    const cell = pageCells()[index];
    openMenu(event.clientX || rect.left + 12, event.clientY || rect.top + 12, [
      { label: t("Обновить", "Reload"), icon: "refresh-cw", action: () => restartTile(index) },
      { label: t("Развернуть / вернуть", "Expand / restore"), icon: "maximize", action: () => focusTile(index), disabled: !cell },
      { label: t("Снимок", "Snapshot"), icon: "camera", action: () => snapshotTile(index), disabled: !cell },
      { label: t("Качество автоматически", "Automatic quality"), icon: "signal", disabled: !cell || !view.canEdit,
        action: () => { cell.quality_auto = true; cell.profile = pageCells().filter(Boolean).length > 1 ? "sub" : "main"; restartTile(index); scheduleSave(); } },
      { label: autoSizeFor(cell) ? t("Показать весь кадр", "Show whole frame") : t("Авторазмер", "Auto size"),
        icon: "scaling", disabled: !cell, action: () => {
          const enabled = !autoSizeFor(cell);
          if (view.canEdit && !view.preview) {
            cell.fit = enabled ? "width" : "whole";
            view.fitOverrides.delete(cell);
            scheduleSave();
          } else {
            view.fitOverrides.set(cell, enabled);
          }
          media.classList.toggle("fit-width", enabled);
          tile.resetZoom();
        } },
      { label: t("Архив этой камеры", "Archive of this camera"), icon: "archive", action: () => openArchive(index), disabled: !cell },
      "-",
      { label: t("Убрать с экрана", "Remove from wall"), icon: "x", danger: true, action: () => removeCell(index), disabled: !cell || !view.canEdit },
    ]);
  }

  $$("[data-tile]", tile).forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      const action = button.dataset.tile;
      if (action === "snapshot") snapshotTile(index);
      if (action === "audio") toggleAudio(index);
      if (action === "archive") openArchive(index);
      if (action === "focus") focusTile(index);
      if (action === "close") removeCell(index);
      if (action === "profile") toggleProfile(index);
    });
  });

  const media = $(".tile-media", tile);
  const { clamp } = window.VMSArchiveCore;
  let zoom = { scale: 1, x: 0, y: 0 };
  let drag = null;
  const pointers = new Map();
  let pinchDistance = 0;

  const frame = () => {
    const video = $("video", media);
    if (!video?.videoWidth || !media.clientWidth || !media.clientHeight) return [0, 0];
    const ratio = video.videoWidth / video.videoHeight;
    const fit = media.classList.contains("fit-width") ? Math.max : Math.min;
    const width = fit(media.clientWidth, media.clientHeight * ratio);
    return [width, width / ratio];
  };

  const apply = next => {
    const [width, height] = frame();
    const maxX = Math.max(0, (width * next.scale - media.clientWidth) / 2);
    const maxY = Math.max(0, (height * next.scale - media.clientHeight) / 2);
    zoom = { scale: next.scale, x: clamp(next.x, -maxX, maxX), y: clamp(next.y, -maxY, maxY) };
    if (height) {
      media.style.setProperty("--frame-width", `${width}px`);
      media.style.setProperty("--frame-height", `${height}px`);
    }
    media.style.setProperty("--tile-transform", `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.scale})`);
    tile.classList.toggle("is-zoomed", maxX > 0.5 || maxY > 0.5);
  };
  const zoomAt = (next, clientX, clientY) => {
    const rect = media.getBoundingClientRect();
    const scale = clamp(next, 1, 8);
    const mult = scale / zoom.scale;
    const px = clientX - rect.left - rect.width / 2;
    const py = clientY - rect.top - rect.height / 2;
    apply({ scale, x: px - (px - zoom.x) * mult, y: py - (py - zoom.y) * mult });
  };
  const release = () => {
    drag = null;
    tile.classList.remove("is-panning");
  };
  tile.resetZoom = () => { release(); apply({ scale: 1, x: 0, y: 0 }); };
  tile.sizeFrame = () => apply(zoom);
  media.addEventListener("wheel", (event) => {
    if (!frame()[0] || !event.deltaY) return;
    event.preventDefault();
    zoomAt(zoom.scale * (event.deltaY < 0 ? 1.15 : 1 / 1.15), event.clientX, event.clientY);
  }, { passive: false });
  media.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "touch" && frame()[0]) {
      pointers.set(event.pointerId, event);
      media.setPointerCapture(event.pointerId);
      if (pointers.size === 2) {
        const [a, b] = pointers.values();
        pinchDistance = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
        release();
        return;
      }
    }
    if (!tile.classList.contains("is-zoomed") || (event.button !== 0 && event.button !== 2) || drag) return;
    event.preventDefault();
    if (event.button === 2) rightGesture = {x:event.clientX, y:event.clientY, moved:false};
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, baseX: zoom.x, baseY: zoom.y };
    media.setPointerCapture(event.pointerId);
    tile.classList.add("is-panning");
  });
  media.addEventListener("pointermove", (event) => {
    if (pointers.has(event.pointerId)) {
      pointers.set(event.pointerId, event);
      if (pointers.size === 2) {
        const [a, b] = pointers.values();
        const distance = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
        if (pinchDistance > 1 && distance > 1) zoomAt(zoom.scale * distance / pinchDistance,
          (a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2);
        pinchDistance = distance;
        return;
      }
    }
    if (drag?.id !== event.pointerId) return;
    if (rightGesture && Math.hypot(event.clientX-rightGesture.x, event.clientY-rightGesture.y) >= 4) rightGesture.moved = true;
    apply({ scale: zoom.scale, x: drag.baseX + event.clientX - drag.x, y: drag.baseY + event.clientY - drag.y });
  });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
    media.addEventListener(type, event => {
      if (pointers.delete(event.pointerId)) pinchDistance = 0;
      if (event.pointerId !== drag?.id) return;
      release();
      if (rightGesture) {
        const open = type === "pointerup" && !rightGesture.moved;
        rightGesture = null;
        lastRightRelease = performance.now();
        if (open) showTileMenu(event);
      }
    });
  }
  media.addEventListener("dblclick", event => {
    if (zoom.scale <= 1) return;
    event.stopPropagation();
    tile.resetZoom();
  });
}

/* ---------- Плееры ---------- */

let hlsLoader = null;
let audioGeneration = 0;

function loadHls() {
  if (window.Hls) return Promise.resolve(window.Hls);
  if (!hlsLoader) {
    hlsLoader = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "/aurora-assets/1.0.0/vendor/hls.min.js";
      const failed = () => {
        hlsLoader = null;
        script.remove();
        reject(new Error("hls.js не загрузился"));
      };
      script.onload = () => window.Hls ? resolve(window.Hls) : failed();
      script.onerror = failed;
      document.head.append(script);
    });
  }
  return hlsLoader;
}

function startPlayer(index, cell, channel, fallback = false) {
  stopPlayer(index);
  const tile = view.tiles.get(index);
  if (state.boot.features.preview_only) {
    setTileState(tile, "loading", "");
    $(".tile-state", tile).innerHTML = "<span>Изолированный предпросмотр</span>";
    return;
  }
  const media = $(".tile-media", tile);
  const video = document.createElement("video");
  video.muted = true;
  video.autoplay = true;
  video.playsInline = true;
  video.preload = "auto";
  media.append(video);
  video.addEventListener("loadedmetadata", tile.sizeFrame);
  const resize = new ResizeObserver(tile.sizeFrame);
  resize.observe(media);
  setTileState(tile, "loading");
  const key = `${cell.channel_id}|${cell.profile}`;
  const player = { key, video, hls: null, retries: 0, index, channelId: cell.channel_id, profile: fallback ? "main" : cell.profile,
    fallback, shownFrame: false, retryTimer: null, stallTimer: null, stallRetries: 0, resize,
    abort:new AbortController(),container:"ts",plan:null,
    consumer:[...crypto.getRandomValues(new Uint8Array(16))].map(byte=>byte.toString(16).padStart(2,"0")).join("") };
  view.players.set(index, player);

  let url = `/live/${encodeURIComponent(cell.channel_id)}/${player.profile}/index.m3u8?consumer=${player.consumer}`;
  const fail = (message, sourceFailed = false) => {
    if (view.players.get(index) !== player) return;
    forgetLiveCapabilities(player.channelId, player.profile);
    const fallbacks = [...view.players.values()].filter(item => item.fallback).length;
    if (sourceFailed && !player.shownFrame && cell.quality_auto && player.profile === "sub" && fallbacks < 2) {
      startPlayer(index, cell, channel, true);
      updateHeader(tile, channel, cell);
      return;
    }
    stopPlayer(index);
    setTileState(tile, "error", message);
    $(".dot-live", tile).style.background = "var(--danger)";
  };

  video.addEventListener("playing", () => {
    if (view.players.get(index) !== player) return;
    player.shownFrame = true;
    player.stallRetries = 0;
    clearTimeout(player.stallTimer);
    player.stallTimer = null;
    setTileState(tile, "playing");
    $(".dot-live", tile).style.background = "var(--ok)";
    const labelDot = $(".tile-label .dot-live", tile);
    if (labelDot) labelDot.style.background = "var(--ok)";
    player.retries = 0;
  });
  // A frozen player does not always fire a fatal HLS error; without this
  // watchdog a stalled tile stayed in "loading" forever.
  const armStallWatch = () => {
    if (player.stallTimer || view.players.get(index) !== player) return;
    const observedTime = video.currentTime;
    player.stallTimer = setTimeout(() => {
      player.stallTimer = null;
      if (view.players.get(index) !== player) return;
      if (document.hidden) { armStallWatch(); return; }
      if (!player.shownFrame) {
        fail(t("Первый кадр не получен", "No first frame received"), true);
        return;
      }
      if (video.currentTime > observedTime + 0.25 && video.readyState >= 3) {
        player.stallRetries = 0;
        setTileState(tile, "playing");
        return;
      }
      player.stallRetries = (player.stallRetries || 0) + 1;
      if (player.stallRetries > 2) {
        fail(t("Поток остановился — нажмите «Повторить»", "The stream stopped — press Retry"));
        return;
      }
      setTileState(tile, "loading", t("Поток приостановился — переподключаемся", "Stream stalled — reconnecting"));
      try { player.hls?.startLoad(); } catch { /* ignore */ }
      try { player.video?.play?.().catch(() => {}); } catch { /* ignore */ }
      armStallWatch();
    }, player.shownFrame ? 12000 : 25000);
  };
  video.addEventListener("waiting", () => {
    if (view.players.get(index) !== player) return;
    setTileState(tile, "loading");
    if (player.shownFrame) armStallWatch();
  });
  video.addEventListener("loadedmetadata", armStallWatch);
  video.addEventListener("error", () => fail(t("Поток недоступен", "Stream unavailable"), video.error?.code === 2));

  // Reuse the stable browser capability/HEVC adapter; transport stays canonical.
  Promise.all([loadHls(),liveCapabilities(cell.channel_id, player.profile, player.abort.signal)]).then(async ([Hls,caps]) => {
    if (view.players.get(index) !== player) return;
    const plan=await window.WVWHevc.prepare(caps.live_video,caps.hevc_support === true);
    if (view.players.get(index) !== player) {plan.release();return;}
    player.plan=plan;player.container=plan.container;
    url += `&container=${encodeURIComponent(plan.container)}`;
    if (video.canPlayType("application/vnd.apple.mpegurl") && !window.MediaSource && plan.mode !== "plugin") {
      video.src=url;video.play().catch(()=>{});return;
    }
    if (!Hls || !Hls.isSupported()) {
      if (plan.mode === "plugin") throw new Error(t("Браузер не поддерживает этот режим HEVC","This browser cannot use this HEVC mode"));
      video.src = url;
      video.play().catch(() => {});
      return;
    }
    const hls = new Hls({
      ...(plan.mode === "plugin" ? {preferManagedMediaSource:false} : {}),
      // A larger forward buffer absorbs network jitter and short camera hiccups.
      // It costs a few seconds of latency but keeps tiles from freezing.
      maxBufferLength: 10,
      maxMaxBufferLength: 30,
      liveSyncDurationCount: 2,
      liveMaxLatencyDurationCount: 6,
      maxLiveSyncPlaybackRate: 1.08,
      backBufferLength: 30,
      enableWorker: true,
      lowLatencyMode: false,
      manifestLoadingTimeOut: 34000,
      manifestLoadingMaxRetry: 6,
      manifestLoadingRetryDelay: 800,
      fragLoadingMaxRetry: 8,
      fragLoadingRetryDelay: 800,
      nudgeMaxRetry: 6,
    });
    player.hls = hls;
    plan.attach(hls);
    hls.loadSource(url);
    hls.attachMedia(video);
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      if (view.players.get(index) !== player) return;
      setTileState(tile, "loading", t("Ожидаем первый кадр", "Waiting for the first frame"));
      armStallWatch();
      video.play().catch(() => {});
    });
    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (view.players.get(index) !== player) return;
      if (!data.fatal) return;
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR && ["manifestLoadError", "manifestLoadTimeOut"].includes(data.details)) {
        // The HLS loader has already exhausted its manifest retries. startLoad()
        // only starts level/fragment loading and cannot restore a missing manifest.
        const denied = [401, 403].includes(data.response?.code);
        fail(denied ? t("Нет доступа к потоку", "Stream access denied") : t("Не удалось открыть поток", "Cannot open stream"), !denied);
        return;
      }
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR && player.retries < 3) {
        player.retries += 1;
        clearTimeout(player.retryTimer);
        player.retryTimer = setTimeout(() => {
          if (view.players.get(index) === player) hls.startLoad();
        }, 900 * player.retries);
        return;
      }
      if (data.type === Hls.ErrorTypes.MEDIA_ERROR && player.retries < 3) {
        player.retries += 1;
        hls.recoverMediaError();
        return;
      }
      fail(data.type === Hls.ErrorTypes.NETWORK_ERROR
        ? t("Поток не поступил вовремя", "The stream did not arrive in time")
        : t("Не удалось воспроизвести поток", "The stream could not be played"),
      data.type === Hls.ErrorTypes.NETWORK_ERROR && ["manifestLoadError", "manifestLoadTimeOut"].includes(data.details));
    });
  }).catch((error) => { if (error.name !== "AbortError") fail(error.message, error.code === "ffprobe_timeout"); });
}

async function toggleAudio(index) {
  const generation=++audioGeneration;
  const player=view.players.get(index);if(!player)return;
  if(player.audio){stopAudio(player);return;}
  for(const other of view.players.values())stopAudio(other);
  try {
    const answer=await request(`/api/live/audio/capabilities?cam_id=${encodeURIComponent(player.channelId)}&stream=${player.profile}`,{signal:player.abort.signal});
    if(view.players.get(index)!==player || generation!==audioGeneration)return;
    if(!answer.live_audio?.supported)throw new Error(answer.live_audio?.reason || t("В этом профиле нет аудиодорожки","This profile has no audio track"));
    const audio=new Audio();player.audio=audio;audio.hidden=true;audio.preload="none";view.root.append(audio);
    const url=`/live/${encodeURIComponent(player.channelId)}/audio-${player.profile}/index.m3u8?consumer=${player.consumer}`;
    const Hls=await loadHls();
    if(view.players.get(index)!==player || player.audio!==audio || generation!==audioGeneration){stopAudio(player);return;}
    if(Hls?.isSupported()) {
      const hls=new Hls({maxBufferLength:6});player.audioHls=hls;hls.loadSource(url);hls.attachMedia(audio);
      hls.on(Hls.Events.MANIFEST_PARSED,()=>audio.play().catch(error=>{stopAudio(player);toast(error.message,"error");}));
      hls.on(Hls.Events.ERROR,(_event,data)=>{if(data.fatal){stopAudio(player);toast(t("Аудиопоток недоступен","Audio unavailable"),"error");}});
    } else {audio.src=url;await audio.play();}
    const button=view.tiles.get(index)?.querySelector('[data-tile="audio"]');
    if(button){button.innerHTML=icon("volume-2");button.setAttribute("aria-pressed","true");}
  } catch(error) {stopAudio(player);if(error.name!=="AbortError")toast(error.message,"error");}
}

function stopAudio(player) {
  if(!player.audio)return;
  player.audioHls?.destroy();player.audioHls=null;
  player.audio.pause();player.audio.removeAttribute("src");player.audio.load();player.audio.remove();player.audio=null;
  api.post("/api/aurora/live/stop",{channel_id:player.channelId,profile:"audio-"+player.profile,consumer:player.consumer}).catch(()=>{});
  const button=view.tiles.get(player.index)?.querySelector('[data-tile="audio"]');
  if(button){button.innerHTML=icon("volume-x");button.setAttribute("aria-pressed","false");}
}

function setTileState(tile, state, message = "") {
  const box = $(".tile-state", tile);
  if (!box) return;
  box.className = `tile-state ${state === "error" ? "error" : ""} ${state === "playing" ? "hidden" : ""}`;
  if (state === "playing") { box.innerHTML = ""; return; }
  if (state === "loading") {
    box.innerHTML = `<div class="spinner"></div><span class="small">${esc(message || t("Подключаемся к камере", "Connecting to camera"))}</span>`;
    return;
  }
  box.innerHTML = `${icon("triangle-alert")}<div>${esc(message || t("Поток недоступен", "Stream unavailable"))}</div>
    <button class="btn btn-sm" data-retry>${icon("refresh-cw")}${esc(t("Повторить", "Retry"))}</button>`;
  box.querySelector("[data-retry]")?.addEventListener("click", (event) => {
    event.stopPropagation();
    restartTile(Number(tile.dataset.index));
  });
}

function stopPlayer(index) {
  const player = view.players.get(index);
  if (!player) return;
  view.players.delete(index);
  player.resize?.disconnect();
  clearTimeout(player.retryTimer);
  clearTimeout(player.stallTimer);
  player.abort.abort();stopAudio(player);player.plan?.release();
  if (player.hls) {
    try { player.hls.destroy(); } catch { /* ignore */ }
  }
  const video = player.video;
  if (video) {
    try { video.pause(); } catch { /* ignore */ }
    video.removeAttribute("src");
    video.load();
    video.remove();
  }
  api.post("/api/aurora/live/stop", { channel_id: player.channelId, profile: player.profile,consumer:player.consumer,container:player.container }).catch(() => {});
}

function restartTile(index) {
  const cell = pageCells()[index];
  if (!cell) return;
  stopPlayer(index);
  const tile = view.tiles.get(index);
  const media = $(".tile-media", tile);
  if (media) media.innerHTML = "";
  startPlayer(index, cell, channelById(cell.channel_id));
}

function focusTile(index) {
  const cell = pageCells()[index];
  if (!cell) return;
  if (view.focus) {
    leaveTileFocus();
    paintLayoutPicker();
    paintWall();
    return;
  }
  view.focus = { layout: view.wall.layout, page: view.page, cells: view.cells.slice() };
  view.cells = [cell];
  view.page = 0;
  view.wall.layout = { id: "1" };
  paintLayoutPicker();
  paintWall();
}

function leaveTileFocus() {
  if (!view.focus) return;
  view.wall.layout = view.focus.layout;
  view.page = view.focus.page;
  view.cells = view.focus.cells;
  view.focus = null;
}

function snapshotTile(index) {
  const tile = view.tiles.get(index);
  const video = tile && $("video", tile);
  if (!video || !video.videoWidth) {
    toast(t("Кадр ещё не готов", "Frame is not ready"), "warn");
    return;
  }
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext("2d").drawImage(video, 0, 0);
  canvas.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    const channel = channelById(pageCells()[index]?.channel_id);
    link.href = url;
    link.download = `${(channel?.name || "wvw").replace(/[^\p{L}\p{N}._-]+/gu, "-")}-${Date.now()}.jpg`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }, "image/jpeg", 0.92);
}

function openArchive(index) {
  const cell = pageCells()[index];
  if (!cell) return;
  view.ctx.go(`archive?channel=${encodeURIComponent(cell.channel_id)}`);
}

async function toggleFullscreen() {
  const canvas = $("[data-canvas]", view.root);
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await canvas.requestFullscreen();
  } catch (error) {
    toast(error.message, "error");
  }
}

/* ---------- Операции со стеной ---------- */

function place(channelId, index = -1) {
  if (!view.canEdit) return;
  const channel = channelById(channelId);
  if (!channel) return;
  const size = capacity(view.wall.layout);
  let target = index >= 0 ? index : pageCells().findIndex((cell) => !cell);
  let page = view.page;
  if (target < 0) {
    view.cells.push(null);
    page = Math.floor((view.cells.length - 1) / size);
    target = (view.cells.length - 1) % size;
  }
  const absolute = page * size + target;
  while (view.cells.length <= absolute) view.cells.push(null);
  view.cells[absolute] = {
    channel_id: channelId,
    profile: size === 1 ? "main" : "sub",
    fit: "contain",
    quality_auto: true,
  };
  view.page = page;
  view.selected = target;
  paintWall();
  paintSaveState();
  scheduleSave();
}

function layoutForSources(count) {
  const size = Math.min(64, count);
  if (BUILTIN[size]) return { id: String(size) };
  const columns = Math.ceil(Math.sqrt(size));
  const rows = Math.ceil(size / columns);
  const cells = [];
  for (let y = 0; y < rows; y++) {
    const rowCount = Math.ceil((size - cells.length) / (rows - y));
    for (let column = 0; column < rowCount; column++) {
      const x = Math.floor(column * columns / rowCount);
      const w = Math.floor((column + 1) * columns / rowCount) - x;
      cells.push({ x, y, w, h: 1 });
    }
  }
  return { id: "custom", columns, rows, cells };
}

async function openSourceSelection(ids) {
  const mount = view.mountId;
  const catalog = new Map(channels().map(channel => [channel.id, channel]));
  const sources = [...new Set(ids)].map(id => catalog.get(id)).filter(Boolean);
  if (!sources.length) return;
  if ((view.pendingSave || view.saving) && !await flushSave()) return;
  if (view.destroyed || view.mountId !== mount) return;
  leaveTileFocus();
  view.preview ||= { layout: view.wall.layout, cells: view.cells, page: view.page, selected: view.selected };
  const previousCells = new Map(view.preview.cells.filter(Boolean).map(cell => [cell.channel_id, cell]));
  view.wall.layout = layoutForSources(sources.length);
  view.cells = sources.map(channel => ({
    channel_id: channel.id,
    profile: sources.length === 1 ? "main" : previousCells.get(channel.id)?.profile || "sub",
    fit: previousCells.get(channel.id)?.fit || "contain",
    quality_auto: previousCells.get(channel.id)?.quality_auto ?? !previousCells.has(channel.id),
  }));
  view.page = 0;
  view.selected = -1;
  paintLayoutPicker();
  paintWall();
}

function restoreWall() {
  if (!view.preview) return;
  const { layout, cells, page, selected } = view.preview;
  view.preview = null;
  view.focus = null;
  view.wall.layout = layout;
  view.cells = sanitize(cells, capacity(layout));
  view.page = page;
  view.selected = selected;
  paintLayoutPicker();
  paintWall();
}

function saveWall() {
  if (!view.canEdit) return;
  if (view.preview) {
    leaveTileFocus();
    view.preview = null;
    paintLayoutPicker();
    paintWall();
    scheduleSave();
  }
  return flushSave();
}

function removeCell(index) {
  if (!view.canEdit) return;
  const size = capacity(view.wall.layout);
  const absolute = view.page * size + index;
  if (!view.cells[absolute]) return;
  stopPlayer(index);
  view.cells[absolute] = null;
  trimVacantTail(view.cells, size);
  paintWall();
  scheduleSave();
}

function applyLayout(layout) {
  if (!view.canEdit) return;
  leaveTileFocus();
  view.wall.layout = layout;
  const size = capacity(layout);
  view.cells = trimVacantTail(view.cells.slice(), size);
  view.page = 0;
  view.selected = -1;
  paintLayoutPicker();
  paintWall();
  scheduleSave();
}

function scheduleSave() {
  if (!view.canEdit || !view.wall || view.preview) return;
  view.pendingSave = true;
  view.saveState = "pending";
  paintSaveState();
  clearTimeout(view.saveTimer);
  view.saveTimer = setTimeout(flushSave, 600);
}

function flushSave() {
  clearTimeout(view.saveTimer);
  if (view.saving) return view.saving;
  if (!view.pendingSave) return Promise.resolve(true);
  view.saving = persistWall().finally(() => { view.saving = null; });
  return view.saving;
}

async function persistWall() {
  const id = view.wall.id;
  view.saveState = "saving";
  paintSaveState();
  try {
    while (view.pendingSave) {
      view.pendingSave = false;
      const layout = view.focus?.layout || view.wall.layout;
      const cells = sanitize(view.focus?.cells || view.cells, capacity(layout));
      if (view.focus) view.focus.cells = cells;
      else view.cells = cells;
      const data = await api.put(`/api/aurora/walls/${id}`, { layout, cells });
      const index = state.walls.findIndex(wall => wall.id === id);
      if (index >= 0) state.walls[index] = data.wall;
      if (!view.pendingSave && !view.focus) view.wall = { ...data.wall };
    }
    view.saveState = "saved";
    return true;
  } catch (error) {
    view.pendingSave = true;
    view.saveState = "error";
    toast(error.message, "error");
    return false;
  } finally {
    paintSaveState();
  }
}

function paintSaveState() {
  const badge = $("[data-save-state]", view.root);
  if (!badge) return;
  $("[data-act='return-wall']", view.root).hidden = !view.preview;
  if (view.preview) { badge.textContent = t("Временный просмотр", "Temporary view"); badge.className = "badge"; }
  else if (view.saveState === "saved") { badge.textContent = t("Сохранено", "Saved"); badge.className = "badge ok"; }
  else if (view.saveState === "saving") { badge.textContent = t("Сохраняем…", "Saving…"); badge.className = "badge"; }
  else if (["pending", "error"].includes(view.saveState)) { badge.textContent = t("Не сохранено", "Not saved"); badge.className = "badge warn"; }
  else {
    const total = capacity(view.wall.layout);
    const filled = pageCells().filter(Boolean).length;
    badge.textContent = `${filled} / ${total} ${t("окон", "tiles")}`;
    badge.className = "badge";
  }
}

function wallMenu(anchor) {
  const rect = anchor.getBoundingClientRect();
  openMenu(rect.left, rect.bottom + 8, [
    ...state.walls.map((wall) => ({
      label: wall.name,
      icon: wall.id === view.wall.id ? "check" : (wall.icon || "monitor"),
      action: () => switchWall(wall),
    })),
    "-",
    { label: t("Новая видеостена", "New wall"), icon: "plus", action: createWallDialog, disabled: !state.user.scopes.walls_edit },
    { label: t("Название и значок", "Name and icon"), icon: "pencil", action: renameWall, disabled: !view.canEdit },
    { label: t("Удалить видеостену", "Delete wall"), icon: "trash-2", danger: true, action: deleteWall, disabled: !view.canEdit || view.wall.is_default },
  ], anchor);
}

/* ---------- Раскладки ---------- */

function savePresetDialog() {
  modal({
    title: t("Сохранить раскладку", "Save layout"),
    narrow: true,
    body: `<div class="field"><label for="preset-name">${esc(t("Название раскладки", "Layout name"))}</label>
      <input class="input" id="preset-name" placeholder="${esc(t("Например, 3×3", "For example, 3×3"))}" maxlength="80"></div>`,
    footer: `<span class="spacer"></span>
      <button class="btn" data-cancel>${esc(t("Отмена", "Cancel"))}</button>
      <button class="btn btn-primary" data-save>${esc(t("Сохранить", "Save"))}</button>`,
    onMount: (root, close) => {
      root.querySelector("[data-cancel]").addEventListener("click", close);
      root.querySelector("[data-save]").addEventListener("click", async () => {
        const name = root.querySelector("#preset-name").value.trim();
        if (!name) return;
        try {
          const data = await api.post("/api/aurora/walls/presets", { name, layout: view.wall.layout });
          view.presets.push(data.preset);
          close();
          toast(t("Раскладка сохранена", "Layout saved"), "ok");
        } catch (error) {
          toast(error.message, "error");
        }
      });
    },
  });
}

async function presetsManagerDialog() {
  const mountId = view.mountId;
  if (view.presetsRequest === mountId) return;
  view.presetsRequest = mountId;
  try {
    const data = await api.get("/api/aurora/walls/presets");
    if (mountId !== view.mountId || view.destroyed) return;
    view.presets = data.items || [];
  } catch (error) {
    if (mountId !== view.mountId || view.destroyed) return;
    toast(error.message, "error");
  } finally {
    if (view.presetsRequest === mountId) view.presetsRequest = null;
  }
  const dialog = modal({
    title: t("Раскладки", "Layouts"),
    wide: true,
    body: `<div class="layout-library">
      <div class="layout-library-actions">
        <button class="btn btn-primary" data-open-layout-editor>${icon("layout-dashboard")}${esc(t("Редактор раскладки", "Layout editor"))}</button>
        <button class="btn" data-save-current-preset>${icon("save")}${esc(t("Сохранить текущую раскладку", "Save current layout"))}</button>
      </div>
      <section><h3>${esc(t("Готовые раскладки", "Ready layouts"))}</h3>
        <div class="layout-library-grid">${READY_LAYOUTS.map(item => `<button type="button" class="layout-card" data-ready-layout="${item.id}">
          <span class="layout-card-preview">${layoutGlyph(item.layout.id, item.layout)}</span>
          <strong>${esc(t(...item.label))}</strong>
          <small class="dim">${item.layout.cells.length} ${esc(t("окон", "tiles"))}</small>
        </button>`).join("")}</div>
      </section>
      <section><h3>${esc(t("Сохранённые раскладки", "Saved layouts"))}</h3><div id="presets-list"></div></section>
    </div>`,
    footer: `<span class="spacer"></span><button class="btn" data-dismiss-layouts>${esc(t("Закрыть", "Close"))}</button>`,
  });
  dialog.root.querySelector("[data-open-layout-editor]").addEventListener("click", () => { dialog.close(); openLayoutEditor(); });
  dialog.root.querySelector("[data-save-current-preset]").addEventListener("click", () => { dialog.close(); savePresetDialog(); });
  dialog.root.querySelector("[data-dismiss-layouts]").addEventListener("click", dialog.close);
  dialog.root.querySelectorAll("[data-ready-layout]").forEach(button => button.onclick = () => {
    const item = READY_LAYOUTS.find(layout => layout.id === button.dataset.readyLayout);
    dialog.close();
    applyLayout(structuredClone(item.layout));
  });
  const paint = () => {
    const holder = dialog.root.querySelector("#presets-list");
    if (!view.presets.length) {
      holder.innerHTML = `<p class="small dim">${esc(t("Сохранённых раскладок пока нет", "No saved layouts yet"))}</p>`;
      return;
    }
    holder.innerHTML = view.presets.map((preset) => `
      <div class="layout-saved-row">
        <span class="device-glyph" style="width:40px;height:40px">${layoutGlyph(preset.layout.id, preset.layout)}</span>
        <div style="flex:1;min-width:0">
          <div class="strong" style="font-size:13.5px">${esc(preset.name)}</div>
          <div class="small dim">${capacity(preset.layout)} ${esc(t("окон", "tiles"))}</div>
        </div>
        <div class="layout-saved-actions"><button class="btn btn-sm" data-preset-apply="${esc(preset.id)}">${esc(t("Применить", "Apply"))}</button>
        <button class="icon-btn sm" data-preset-rename="${esc(preset.id)}" title="${esc(t("Переименовать", "Rename"))}">${icon("pencil")}</button>
        <button class="icon-btn sm" data-preset-dup="${esc(preset.id)}" title="${esc(t("Дублировать", "Duplicate"))}">${icon("copy")}</button>
        <button class="icon-btn sm" data-preset-del="${esc(preset.id)}" title="${esc(t("Удалить", "Delete"))}">${icon("trash-2")}</button></div>
      </div>`).join("");
    holder.querySelectorAll("[data-preset-apply]").forEach((button) =>
      button.addEventListener("click", () => {
        const preset = view.presets.find((item) => item.id === button.dataset.presetApply);
        if (preset) { dialog.close(); applyLayout(structuredClone(preset.layout)); }
      }));
    holder.querySelectorAll("[data-preset-rename]").forEach((button) =>
      button.addEventListener("click", () => renamePreset(button.dataset.presetRename, paint)));
    holder.querySelectorAll("[data-preset-dup]").forEach((button) =>
      button.addEventListener("click", async () => {
        try {
          const data = await api.post(`/api/aurora/walls/presets/${button.dataset.presetDup}/duplicate`);
          view.presets.push(data.preset);
          paint();
        } catch (error) { toast(error.message, "error"); }
      }));
    holder.querySelectorAll("[data-preset-del]").forEach((button) =>
      button.addEventListener("click", async () => {
        const preset = view.presets.find((item) => item.id === button.dataset.presetDel);
        const ok = await confirmDialog({
          title: t("Удалить раскладку?", "Delete layout?"),
          text: t(`Удалить сохранённую раскладку «${preset?.name || ""}»?`, `Delete the saved layout “${preset?.name || ""}”?`),
          confirm: t("Удалить", "Delete"),
          danger: true,
        });
        if (!ok) return;
        try {
          await api.del(`/api/aurora/walls/presets/${button.dataset.presetDel}`);
          view.presets = view.presets.filter((item) => item.id !== button.dataset.presetDel);
          paint();
        } catch (error) { toast(error.message, "error"); }
      }));
  };
  paint();
}

function renamePreset(presetId, repaint) {
  const preset = view.presets.find((item) => item.id === presetId);
  if (!preset) return;
  modal({
    title: t("Переименовать раскладку", "Rename layout"),
    narrow: true,
    body: `<div class="field"><label>${esc(t("Название", "Name"))}</label>
      <input class="input" id="preset-rename-input" value="${esc(preset.name)}" maxlength="80"></div>`,
    footer: `<span class="spacer"></span>
      <button class="btn" data-cancel>${esc(t("Отмена", "Cancel"))}</button>
      <button class="btn btn-primary" data-save>${esc(t("Сохранить", "Save"))}</button>`,
    onMount: (root, close) => {
      root.querySelector("[data-cancel]").addEventListener("click", close);
      root.querySelector("[data-save]").addEventListener("click", async () => {
        const name = root.querySelector("#preset-rename-input").value.trim();
        if (!name) return;
        try {
          const data = await api.put(`/api/aurora/walls/presets/${presetId}`, { name });
          preset.name = data.preset.name;
          close();
          repaint?.();
        } catch (error) { toast(error.message, "error"); }
      });
    },
  });
}

function switchWall(wall) {
  if (wall) view.ctx.go(`live?wall=${encodeURIComponent(wall.id)}`);
}

function wallIconChoices(selected) {
  return `<div class="wall-icon-options">
    <span class="device-glyph" data-wall-icon-preview>${icon(selected)}</span>
    ${WALL_ICONS.map(name => `<button type="button" class="icon-btn sm" aria-label="${esc(name)}" data-wall-icon="${name}">${icon(name)}</button>`).join("")}
    <button type="button" class="btn btn-sm" data-all-wall-icons>${icon("shapes")}${esc(t("Все значки", "All icons"))}</button>
  </div>`;
}

function bindWallIcons(root, current, onSelect) {
  const paint = () => {
    root.querySelector("[data-wall-icon-preview]").innerHTML = icon(current);
    for (const button of root.querySelectorAll("[data-wall-icon]")) {
      button.setAttribute("aria-pressed", String(button.dataset.wallIcon === current));
      button.classList.toggle("is-active", button.dataset.wallIcon === current);
    }
  };
  const select = value => {
    current = value;
    onSelect(value);
    paint();
  };
  root.querySelectorAll("[data-wall-icon]").forEach(button => button.addEventListener("click", () => select(button.dataset.wallIcon)));
  root.querySelector("[data-all-wall-icons]").addEventListener("click", () => iconChooser(current, select));
  paint();
}

async function createWallDialog() {
  if (!state.user.scopes.walls_edit) return;
  let iconValue = "monitor";
  modal({
    title: t("Новая видеостена", "New wall"),
    narrow: true,
    body: `<div class="field"><label>${esc(t("Название", "Name"))}</label>
      <input class="input" id="wall-name" placeholder="${esc(t("Например, Склад", "For example, Warehouse"))}" maxlength="80"></div>
      <div class="field" style="margin-top:14px"><label>${esc(t("Значок", "Icon"))}</label>
        ${wallIconChoices(iconValue)}</div>
      <div class="field" style="margin-top:14px"><label>${esc(t("Раскладка", "Layout"))}</label>
      <div class="layout-picker" id="wall-layout">${["1", "4", "8", "16", "32", "64"].map((id, index) =>
        `<button class="layout-btn ${index === 1 ? "is-active" : ""}" data-layout="${id}">${layoutGlyph(id)}</button>`).join("")}</div></div>`,
    footer: `<span class="spacer"></span><button class="btn" data-cancel>${esc(t("Отмена", "Cancel"))}</button>
      <button class="btn btn-primary" data-create>${esc(t("Создать", "Create"))}</button>`,
    onMount: (root, close) => {
      let layout = "4";
      root.querySelectorAll("[data-layout]").forEach((button) =>
        button.addEventListener("click", () => {
          layout = button.dataset.layout;
          root.querySelectorAll("[data-layout]").forEach((node) => node.classList.toggle("is-active", node === button));
        }));
      bindWallIcons(root, iconValue, value => { iconValue = value; });
      root.querySelector("[data-cancel]").addEventListener("click", close);
      root.querySelector("[data-create]").addEventListener("click", async () => {
        const name = root.querySelector("#wall-name").value.trim() || t("Новая видеостена", "New wall");
        try {
          const data = await api.post("/api/aurora/walls", { name, layout: { id: layout }, cells: [], icon: iconValue });
          state.walls.push(data.wall);
          close();
          switchWall(data.wall);
          paintWallNav();
          toast(t("Видеостена создана", "Wall created"), "ok");
        } catch (error) {
          toast(error.message, "error");
        }
      });
    },
  });
}

function renameWall() {
  let iconValue = view.wall.icon || "monitor";
  modal({
    title: t("Название и значок видеостены", "Wall name and icon"),
    narrow: true,
    body: `<div class="field"><label>${esc(t("Название", "Name"))}</label>
      <input class="input" id="wall-name" value="${esc(view.wall.name)}" maxlength="80"></div>
      <div class="field" style="margin-top:14px"><label>${esc(t("Значок", "Icon"))}</label>
        ${wallIconChoices(iconValue)}</div>`,
    footer: `<span class="spacer"></span><button class="btn" data-cancel>${esc(t("Отмена", "Cancel"))}</button>
      <button class="btn btn-primary" data-save>${esc(t("Сохранить", "Save"))}</button>`,
    onMount: (root, close) => {
      bindWallIcons(root, iconValue, value => { iconValue = value; });
      root.querySelector("[data-cancel]").addEventListener("click", close);
      root.querySelector("[data-save]").addEventListener("click", async () => {
        const name = root.querySelector("#wall-name").value.trim();
        if (!name) return;
        try {
          const data = await api.put(`/api/aurora/walls/${view.wall.id}`, { name, icon: iconValue });
          view.wall = data.wall;
          const index = state.walls.findIndex((wall) => wall.id === view.wall.id);
          if (index >= 0) state.walls[index] = data.wall;
          close();
          $(".wall-toolbar .title", view.root).innerHTML = `${icon(view.wall.icon || "monitor", "icon icon-sm dim")}<span class="truncate" style="max-width:260px">${esc(name)}</span>${icon("chevron-down", "icon icon-sm dim")}`;
          paintWallNav();
          toast(t("Видеостена обновлена", "Wall updated"), "ok");
        } catch (error) {
          toast(error.message, "error");
        }
      });
    },
  });
}

async function deleteWall() {
  const ok = await confirmDialog({
    title: t("Удалить видеостену?", "Delete wall?"),
    text: t(`«${view.wall.name}» будет удалена. Камеры и записи останутся.`, `“${view.wall.name}” will be deleted. Cameras and recordings stay.`),
    confirm: t("Удалить", "Delete"),
    danger: true,
  });
  if (!ok) return;
  try {
    if (!await flushSave()) return;
    await api.del(`/api/aurora/walls/${view.wall.id}`);
    state.walls = state.walls.filter((wall) => wall.id !== view.wall.id);
    const next = state.walls[0];
    if (next) switchWall(next);
    else init();
    paintWallNav();
  } catch (error) {
    toast(error.message, "error");
  }
}

/* ---------- Редактор раскладки ---------- */

function openLayoutEditor() {
  if (!view.canEdit || !view.wall) return;
  const layout = view.wall.layout || { id: "4" };
  editLayout(layout.id === "custom" ? layout : BUILTIN[layout.id] || BUILTIN[4], applyLayout);
}

/* ---------- Завершение ---------- */

function cleanup() {
  closeMenu();
  view.rootEvents?.abort();
  view.mountId++;
  window.removeEventListener("wvw:catalog",catalogChanged);
  view.destroyed = true;
  for (const index of [...view.players.keys()]) stopPlayer(index);
  view.players.clear();
  view.tiles.clear();
  view.root = null;
}

/** Скрытые и отозванные камеры остаются пустыми ячейками, не сдвигая раскладку. */
function sanitize(cells, size) {
  const visible = new Set(state.devices.filter(d=>!d.hidden && d.enabled).flatMap((device) => device.channels.filter(c=>!c.hidden && c.enabled).map((channel) => channel.id)));
  const clean = cells.map((cell) => (cell && visible.has(cell.channel_id) ? cell : null));
  return trimVacantTail(clean, size);
}

function catalogChanged() {
  if(view.destroyed || !view.wall)return;
  view.cells=sanitize(view.cells,capacity(view.wall.layout));
  paintSources();paintWall();
}
