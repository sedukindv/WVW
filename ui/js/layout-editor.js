import { t } from "./i18n.js";
import { esc, icon, modal } from "./ui.js";

const units = (columns, rows, left = 0, top = 0) => Array.from({ length: columns * rows }, (_, index) => ({
  x: left + index % columns, y: top + Math.floor(index / columns), w: 1, h: 1,
}));
const order = (a, b) => a.y - b.y || a.x - b.x;
const contains = (outer, inner) => outer.x <= inner.x && outer.y <= inner.y && outer.x + outer.w >= inner.x + inner.w && outer.y + outer.h >= inner.y + inner.h;
const intersects = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const bounds = (a, b) => {
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
};

export function editLayout(initial, apply) {
  let columns = initial.columns, rows = initial.rows;
  let tiles = initial.cells?.map(cell => ({ ...cell })) || units(columns, rows);
  let anchor = null, selection = null, history = [];
  const sizes = n => Array.from({ length: 16 }, (_, i) => `<option ${i + 1 === n ? 'selected' : ''}>${i + 1}</option>`).join('');
  return modal({
    title: t('Редактор раскладки', 'Layout editor'), wide: true,
    body: `<div class="layout-workbench">
      <div class="layout-dimensions">
        <label class="field"><span>${esc(t('Столбцы', 'Columns'))}</span><select class="select" data-columns>${sizes(columns)}</select></label>
        <label class="field"><span>${esc(t('Строки', 'Rows'))}</span><select class="select" data-rows>${sizes(rows)}</select></label>
        <button type="button" class="btn" data-undo>${icon('undo-2')}${esc(t('Отменить шаг', 'Undo step'))}</button>
      </div>
      <p class="hint">${esc(t('Выберите два угла области или проведите по сетке мышью. Для разделения выберите объединённое окно.', 'Select two corners or drag across the grid. Select a merged tile to split it.'))}</p>
      <div class="layout-viewport"><div class="layout-grid-editor" data-grid aria-label="${esc(t('Ячейки раскладки', 'Layout tiles'))}"></div></div>
      <div class="layout-dimensions">
        <button type="button" class="btn" data-merge>${esc(t('Объединить', 'Merge'))}</button>
        <button type="button" class="btn" data-split>${esc(t('Разделить', 'Split'))}</button>
        <button type="button" class="btn btn-ghost" data-reset>${esc(t('Сбросить сетку', 'Reset grid'))}</button>
      </div><p class="small" role="status" data-status></p></div>`,
    footer: `<button type="button" class="btn" data-cancel>${esc(t('Отмена', 'Cancel'))}</button><button type="button" class="btn btn-primary" data-apply>${esc(t('Применить', 'Apply'))}</button>`,
    onMount(root, close) {
      const find = name => root.querySelector(`[data-${name}]`);
      const grid = find('grid');
      const remember = () => history.push({ columns, rows, tiles });
      const clear = () => { anchor = selection = null; };
      const paint = () => {
        const selected = selection ? tiles.filter(tile => intersects(selection, tile)) : [];
        const valid = selected.every(tile => contains(selection, tile));
        find('columns').value = columns;
        find('rows').value = rows;
        find('undo').disabled = !history.length;
        find('merge').disabled = selected.length < 2 || !valid;
        find('split').disabled = selected.length !== 1 || selected[0].w * selected[0].h === 1;
        find('apply').disabled = tiles.length > 64;
        find('status').textContent = !valid ? t('Выделение пересекает объединённое окно. Выберите его целиком.', 'Select the entire merged tile.') : `${tiles.length} / 64 ${t('окон', 'tiles')}`;
        grid.style.setProperty('--columns', columns);
        grid.style.setProperty('--rows', rows);
        const focused = document.activeElement?.dataset.tile;
        grid.innerHTML = tiles.map((tile, i) => `<button type="button" data-tile="${i}" class="layout-tile" aria-pressed="${selected.includes(tile)}" aria-label="${esc(t('Окно', 'Tile'))} ${i + 1} · ${tile.w} × ${tile.h}" style="grid-area:${tile.y + 1}/${tile.x + 1}/span ${tile.h}/span ${tile.w}">${i + 1}</button>`).join('');
        if (focused != null) grid.querySelector(`[data-tile="${focused}"]`)?.focus({ preventScroll: true });
      };
      const tileAt = (x, y) => {
        const box = grid.getBoundingClientRect();
        const point = { x: Math.floor((x - box.left) * columns / box.width), y: Math.floor((y - box.top) * rows / box.height), w: 1, h: 1 };
        return tiles.find(tile => contains(tile, point));
      };
      let down = null, suppressClick = false;
      grid.onpointerdown = event => {
        if (event.pointerType === 'mouse' && event.button === 0) down = tileAt(event.clientX, event.clientY);
      };
      const clearDrag = () => grid.querySelectorAll('.is-drag-preview').forEach(tile => tile.classList.remove('is-drag-preview'));
      grid.onpointermove = event => {
        if (!down) return;
        const end = tileAt(event.clientX, event.clientY);
        if (!end) return;
        const area = bounds(down, end);
        grid.querySelectorAll('[data-tile]').forEach(button => button.classList.toggle('is-drag-preview', intersects(area, tiles[Number(button.dataset.tile)])));
      };
      grid.onpointerup = event => {
        const end = tileAt(event.clientX, event.clientY);
        if (down && end && end !== down) {
          selection = bounds(down, end); anchor = null; suppressClick = true;
          setTimeout(() => { suppressClick = false; }, 0);
          paint();
        }
        down = null;
        clearDrag();
      };
      grid.onpointerleave = grid.onpointercancel = () => { down = null; clearDrag(); };
      grid.onclick = event => {
        const button = event.target.closest('[data-tile]');
        if (!button || suppressClick) return;
        const tile = tiles[Number(button.dataset.tile)];
        if (anchor) { selection = bounds(anchor, tile); anchor = null; }
        else { anchor = tile; selection = tile; }
        paint();
      };
      const reset = () => { tiles = units(columns, rows); clear(); paint(); };
      find('columns').onchange = () => { remember(); columns = Number(find('columns').value); reset(); };
      find('rows').onchange = () => { remember(); rows = Number(find('rows').value); reset(); };
      find('reset').onclick = () => { remember(); reset(); };
      find('undo').onclick = () => { ({ columns, rows, tiles } = history.pop()); clear(); paint(); };
      find('merge').onclick = () => {
        remember(); tiles = [...tiles.filter(tile => !contains(selection, tile)), selection].sort(order);
        clear(); paint();
      };
      find('split').onclick = () => {
        const tile = tiles.find(tile => intersects(selection, tile));
        remember(); tiles = [...tiles.filter(item => item !== tile), ...units(tile.w, tile.h, tile.x, tile.y)].sort(order);
        clear(); paint();
      };
      find('cancel').onclick = close;
      find('apply').onclick = () => { apply({ id: 'custom', columns, rows, cells: tiles }); close(); };
      paint();
    },
  });
}
