import { pageHeader } from "../workspace.js";
/* Пространства и зоны. */

import { api } from "../api.js";
import { exportCatalog, importCatalog } from "../catalog-transfer.js";
import { plural, t } from "../i18n.js";
import { refreshCatalog, state } from "../store.js";
import { $, esc, icon, modal, confirmDialog, toast, openMenu } from "../ui.js";
import { iconNames } from "../icons.js";

const view = { root: null, items: [], destroyed: false };

const ICON_CATEGORIES = [
  { id: "buildings", label: "Здания и помещения", icons: ["building", "building-2", "house", "home", "warehouse", "factory", "store", "hotel", "school", "hospital", "church", "landmark", "castle", "tent", "door-open", "door-closed", "panels-top-left", "armchair", "bed-double", "sofa", "bath", "chef-hat", "utensils", "coffee", "book-open", "library", "presentation", "briefcase-business"] },
  { id: "zones", label: "Зоны и территории", icons: ["map", "map-pin", "map-pinned", "trees", "tree-pine", "flower-2", "fence", "sprout", "leaf", "sun", "moon", "cloud", "waves", "mountain", "tent-tree", "parking-circle", "footprints", "route", "signpost", "construction", "traffic-cone", "barrier", "brick-wall", "factory"] },
  { id: "transport", label: "Транспорт", icons: ["car", "car-front", "truck", "bus", "van", "ambulance", "bike", "bicycle", "train-front", "tram-front", "plane", "ship", "sailboat", "fuel", "warehouse", "forklift", "tractor", "container"] },
  { id: "security", label: "Безопасность", icons: ["camera", "cctv", "video", "video-off", "shield", "shield-alert", "shield-check", "lock", "unlock", "key", "eye", "eye-off", "scan-face", "siren", "bell", "bell-ring", "alarm-clock", "badge-alert", "fingerprint", "scan"] },
  { id: "equipment", label: "Оборудование", icons: ["server", "monitor", "monitor-play", "cpu", "hard-drive", "database", "webcam", "router", "network", "radio-tower", "wifi", "signal", "wrench", "plug", "cable", "gauge", "thermometer", "power", "battery", "battery-charging", "fan", "lightbulb", "zap", "settings", "settings-2", "sliders-horizontal"] },
  { id: "work", label: "Рабочие зоны", icons: ["users", "user", "user-round", "briefcase", "clipboard-list", "clipboard-check", "package", "boxes", "box", "archive", "file-box", "truck", "shopping-cart", "receipt", "calculator", "wallet", "badge-check", "calendar", "clock", "coffee", "printer", "printer-check", "scan-line"] },
  { id: "misc", label: "Разное", icons: ["circle-dot", "tag", "tags", "bookmark", "star", "heart", "flag", "flag-triangle-right", "info", "badge-info", "circle-help", "life-buoy", "target", "compass", "globe", "sparkles", "palette", "image", "layers", "grid-3x3", "shapes", "workflow", "activity", "chart-no-axes-combined"] },
];

export function iconChooser(current, onSelect) {
  const names = [...iconNames].sort();
  const pageSize = 96;
  let page = 0;
  return modal({
    title: t("Выбор значка", "Choose an icon"), wide: true,
    body: `<div class="search icon-search">${icon("search")}<input class="input" placeholder="${esc(t("Поиск значка", "Search icons"))}" autocomplete="off"></div><div class="icon-catalog" data-icons></div>`,
    footer: `<div class="icon-pager"><button type="button" class="btn" data-prev>${icon('chevron-left')}${esc(t('Назад', 'Back'))}</button><span class="small dim" data-range role="status"></span><button type="button" class="btn" data-next>${esc(t('Далее', 'Next'))}${icon('chevron-right')}</button></div><button type="button" class="btn" data-dismiss>${esc(t("Закрыть", "Close"))}</button>`,
    onMount(root, close) {
      const search = root.querySelector('input');
      const holder = root.querySelector('[data-icons]');
      const previous = root.querySelector('[data-prev]'), next = root.querySelector('[data-next]');
      function paint() {
        const query = search.value.trim().toLowerCase();
        const categories = ICON_CATEGORIES.filter(item => query && item.label.toLowerCase().includes(query));
        const matching = names.filter(name => name.includes(query) || categories.some(item => item.icons.includes(name)));
        const offset = page * pageSize;
        holder.innerHTML = matching.slice(offset, offset + pageSize).map(name => `<button type="button" class="btn icon-option ${name === current ? 'is-active' : ''}" data-pick="${esc(name)}" title="${esc(name)}" aria-label="${esc(name)}" aria-pressed="${name === current}">${icon(name)}</button>`).join('') || `<p class="dim">${esc(t('Ничего не найдено', 'Nothing found'))}</p>`;
        root.querySelector('[data-range]').textContent = `${matching.length ? offset + 1 : 0}–${Math.min(offset + pageSize, matching.length)} / ${matching.length}`;
        previous.disabled = page === 0;
        next.disabled = offset + pageSize >= matching.length;
      }
      search.oninput = () => { page = 0; paint(); };
      previous.onclick = () => { page--; paint(); };
      next.onclick = () => { page++; paint(); };
      holder.onclick = event => { const choice = event.target.closest('[data-pick]'); if (choice) { close(); onSelect(choice.dataset.pick); } };
      root.querySelector('[data-dismiss]').onclick = close;
      paint();
      search.focus();
    },
  });
}

export function render(container) {
  view.root = container;
  view.destroyed = false;
  view.items = state.spaces;
  paintShell();
  load();
  return { destroy() { view.destroyed = true; view.root = null; } };
}

function paintShell() {
  view.root.innerHTML = `
    ${pageHeader(t("Пространства и зоны", "Spaces and zones"), t("Объединяйте камеры в пространства и зоны.", "Organize cameras into spaces and zones."), `${state.user.scopes.edit_spaces ? `<button class="btn btn-primary" data-act="add">${icon("plus")}${esc(t("Новое пространство", "New space"))}</button>` : ""}
        ${state.user.can_edit ? `<button class="btn" data-import>${icon("upload")}${esc(t("Импорт","Import"))}</button><button class="btn" data-export>${icon("download")}${esc(t("Экспорт","Export"))}</button>` : ""}`)}
    <div class="collection-tools"><label class="search">${icon("search")}<input type="search" class="input" data-space-search aria-label="${esc(t("Поиск пространств и зон","Find spaces and zones"))}" placeholder="${esc(t("Название пространства или зоны","Space or zone name"))}"></label></div>
    <div id="spaces-grid" class="space-collection">
      <div class="skeleton" style="height:180px"></div>
      <div class="skeleton" style="height:180px"></div>
    </div>`;

  $("[data-space-search]", view.root).oninput = paint;
  $("[data-act='add']", view.root)?.addEventListener("click", () => openEditor());
  $("[data-import]",view.root)?.addEventListener("click",()=>importCatalog("spaces",load));
  $("[data-export]",view.root)?.addEventListener("click",()=>exportCatalog("spaces",state.spaces));
}

async function load() {
  try {
    await refreshCatalog({ walls: false });
    view.items = state.spaces;
    if (!view.destroyed) paint();
  } catch (error) {
    toast(error.message, "error");
  }
}

function paint() {
  const holder = $("#spaces-grid", view.root);
  if (!holder) return;
  if (!view.items.length) {
    holder.innerHTML = `<div class="card" style="padding:0;grid-column:1/-1"><div class="empty">
      <div class="glyph">${icon("layers")}</div>
      <strong>${esc(t("Пространств пока нет", "No spaces yet"))}</strong>
      <p>${esc(t("Создайте «Офис» или «Склад» и распределите камеры по зонам.", "Create Office or Warehouse and place cameras into zones."))}</p>
      ${state.user.scopes.edit_spaces ? `<button class="btn btn-primary" data-act="add">${icon("plus")}${esc(t("Новое пространство", "New space"))}</button>` : ""}
    </div></div>`;
    $("[data-act='add']", holder)?.addEventListener("click", () => openEditor());
    return;
  }
  const query = $("[data-space-search]", view.root).value.trim().toLocaleLowerCase();
  const filtered = view.items.filter(space => [space.name, ...space.zones.map(zone => zone.name)].some(name => name.toLocaleLowerCase().includes(query)));
  holder.innerHTML = filtered.map((space) => {
    const byZone = new Map();
    for (const member of space.members || []) {
      const key = member.zone_id || "";
      if (!byZone.has(key)) byZone.set(key, []);
      byZone.get(key).push(member);
    }
    return `<article class="resource-card" data-space="${esc(space.id)}">
      <div class="resource-heading">
        <span class="device-glyph">${icon(space.icon || "layers")}</span>
        <div style="flex:1;min-width:0">
          <div class="device-name truncate">${esc(space.name)}</div>
          <div class="device-sub">${space.zones.length} ${esc(plural(space.zones.length, ["зона", "зоны", "зон"], ["zone", "zones"]))} · ${space.members.length} ${esc(plural(space.members.length, ["камера", "камеры", "камер"], ["camera", "cameras"]))}</div>
        </div>
      </div>
      <div class="zone-list">
        ${space.zones.map((zone) => `<details class="zone" ${query && zone.name.toLocaleLowerCase().includes(query) ? "open" : ""}>
          <summary class="zone-head">${icon(zone.icon || "map-pin", "icon icon-sm")}<span>${esc(zone.name)}</span>
            <span class="spacer"></span><span class="small dim">${(byZone.get(zone.id) || []).length}</span></summary>
          <div class="zone-body">${(byZone.get(zone.id) || []).map((member) => `<span class="member-chip">${icon("video")}${esc(member.name)}</span>`).join("") || `<span class="small dim">${esc(t("нет камер", "no cameras"))}</span>`}</div>
        </details>`).join("")}
        ${(byZone.get("") || []).length ? `<div class="zone"><div class="zone-head">${icon("layers")}<span>${esc(t("Без зоны", "No zone"))}</span></div>
          <div class="zone-body">${byZone.get("").map((member) => `<span class="member-chip">${icon("video")}${esc(member.name)}</span>`).join("")}</div></div>` : ""}
      </div>
      <footer class="resource-actions">
        ${space.can_edit || space.can_edit_zones ? `<button class="btn btn-sm" data-edit="${esc(space.id)}">${icon("pencil")}${esc(t("Редактировать", "Edit"))}</button>` : ""}
        ${space.can_edit ? `<button class="btn btn-sm btn-danger" data-delete="${esc(space.id)}">${icon("trash-2")}${esc(t("Удалить", "Delete"))}</button>` : ""}
      </footer>
    </article>`;
  }).join("") || `<p class="collection-empty" role="status">${esc(t("Пространства и зоны не найдены", "No matching spaces or zones"))}</p>`;

  holder.querySelectorAll("[data-edit]").forEach((button) =>
    button.addEventListener("click", () => openEditor(view.items.find((space) => space.id === button.dataset.edit))));
  holder.querySelectorAll("[data-delete]").forEach((button) =>
    button.addEventListener("click", () => remove(view.items.find((space) => space.id === button.dataset.delete))));
}

async function remove(space) {
  const ok = await confirmDialog({
    title: t("Удалить пространство?", "Delete space?"),
    text: t(`«${space.name}» будет удалено. Камеры, записи и устройства останутся.`, `“${space.name}” will be deleted. Cameras, recordings and devices stay.`),
    confirm: t("Удалить", "Delete"),
    danger: true,
  });
  if (!ok) return;
  try {
    await api.del(`/api/aurora/spaces/${space.id}`);
    toast(t("Пространство удалено", "Space deleted"), "ok");
    load();
  } catch (error) {
    toast(error.message, "error");
  }
}

function openEditor(space = null) {
  const isNew = !space;
  const rootEditor=isNew || space.can_edit;
  const canEditZone=zone=>rootEditor || zone?.can_edit;
  const zones = (space?.zones || []).map((zone) => ({ ...zone }));
  const members = (space?.members || []).map((member) => ({ ...member }));
  const channels = state.devices.flatMap((device) => device.channels.map((channel) => ({ ...channel, device: device.name })));
  let iconValue = space?.icon || "layers";

  modal({
    title: isNew ? t("Новое пространство", "New space") : t("Пространство", "Space"),
    wide: true,
    body: `
      <div class="form-grid">
        <div class="field"><label>${esc(t("Название", "Name"))}</label>
          <input class="input" id="s-name" value="${esc(space?.name || "")}" placeholder="${esc(t("Офис", "Office"))}" maxlength="80" ${rootEditor ? "" : "disabled"}></div>
        <div class="field"><label>${esc(t("Значок", "Icon"))}</label>
          <div class="row" style="gap:8px">
            <button class="icon-btn" id="s-icon-button" aria-label="${esc(t("Значок пространства", "Space icon"))}" style="width:42px;height:42px;border:1px solid var(--border)" ${rootEditor ? "" : "disabled"}>${icon(iconValue)}</button>
            <span class="small dim" style="align-self:center">${esc(t("Нажмите, чтобы открыть каталог значков", "Click to open the icon catalog"))}</span>
          </div></div>
      </div>

      <div class="divider"></div>
      <div class="row"><div class="field-label">${esc(t("Зоны", "Zones"))}</div><span class="spacer"></span>
        <button class="btn btn-sm" id="add-zone" ${rootEditor ? "" : "hidden"}>${icon("plus")}${esc(t("Зона", "Zone"))}</button></div>
      <div id="zone-editor" class="col" style="gap:8px;margin-top:10px"></div>

      <div class="divider"></div>
      <div class="field-label">${esc(t("Камеры пространства", "Space cameras"))}</div>
      <div class="search" style="margin-top:10px">${icon("search")}<input class="input input-sm" id="member-search" placeholder="${esc(t("Поиск камер","Find cameras"))}"></div>
      <div id="member-editor" class="col" style="gap:4px;margin-top:10px"></div>`,
    footer: `<span class="spacer"></span>
      <button class="btn" data-cancel>${esc(t("Отмена", "Cancel"))}</button>
      <button class="btn btn-primary" data-save>${esc(t("Сохранить", "Save"))}</button>`,
    onMount: (root, close) => {
      const zoneHolder = root.querySelector("#zone-editor");
      const memberHolder = root.querySelector("#member-editor");

      const paintZones = () => {
        zoneHolder.innerHTML = zones.map((zone, index) => `
          <div class="row zone-order-row" data-zone-row="${index}" style="gap:8px">
            <button type="button" class="icon-btn sm zone-order-handle" draggable="${rootEditor}" data-zone-order="${index}" aria-label="${esc(t("Изменить порядок зоны", "Reorder zone") + ' · ' + zone.name)}" ${rootEditor ? "" : "disabled"}>${icon("grip-vertical")}</button>
            <button class="icon-btn sm" data-zone-icon="${index}" style="border:1px solid var(--border)" title="${esc(t("Значок зоны", "Zone icon"))}" ${canEditZone(zone) ? "" : "disabled"}>${icon(zone.icon || "map-pin")}</button>
            <input class="input input-sm" data-zone-name="${index}" value="${esc(zone.name)}" placeholder="${esc(t("Название зоны", "Zone name"))}" ${canEditZone(zone) ? "" : "disabled"}>
            <button class="icon-btn sm" data-zone-remove="${index}" aria-label="${esc(t("Удалить зону", "Remove zone"))}" ${canEditZone(zone) ? "" : "disabled"}>${icon("x")}</button>
          </div>`).join("") || `<span class="small dim">${esc(t("Пока нет зон — камеры можно добавить без зоны.", "No zones yet — cameras may be added without one."))}</span>`;
        const move = (from, to) => {
          if (!rootEditor || to < 0 || to >= zones.length || from === to) return;
          zones.splice(to, 0, zones.splice(from, 1)[0]);
          paintZones(); paintMembers();
          zoneHolder.querySelector(`[data-zone-order="${to}"]`)?.focus();
        };
        let dragged = null;
        zoneHolder.querySelectorAll("[data-zone-order]").forEach(button => {
          const index = Number(button.dataset.zoneOrder);
          const menu = event => {
            event.preventDefault();
            if (!rootEditor) return;
            const rect = button.getBoundingClientRect();
            openMenu(rect.left, rect.bottom, [
              {label:t("Выше", "Move up"), icon:"arrow-up", disabled:index === 0, action:() => move(index,index-1)},
              {label:t("Ниже", "Move down"), icon:"arrow-down", disabled:index === zones.length-1, action:() => move(index,index+1)},
            ], button);
          };
          button.onclick = menu;
          button.oncontextmenu = menu;
          button.onkeydown = event => {
            if (event.altKey && ["ArrowUp","ArrowDown"].includes(event.key)) {
              event.preventDefault(); move(index, index + (event.key === "ArrowUp" ? -1 : 1));
            }
          };
          button.ondragstart = event => {
            if (!rootEditor) return event.preventDefault();
            dragged = index;
            event.dataTransfer.setData("application/x-wvw-zone", String(index));
            event.dataTransfer.effectAllowed = "move";
          };
          button.ondragend = () => { dragged = null; };
        });
        zoneHolder.querySelectorAll("[data-zone-row]").forEach(row => {
          row.ondragover = event => { if (dragged !== null) event.preventDefault(); };
          row.ondrop = event => {
            if (dragged === null) return;
            event.preventDefault(); move(dragged, Number(row.dataset.zoneRow)); dragged = null;
          };
        });
        zoneHolder.querySelectorAll("[data-zone-name]").forEach((input) =>
          input.addEventListener("input", () => { zones[Number(input.dataset.zoneName)].name = input.value; paintMembers(); }));
        zoneHolder.querySelectorAll("[data-zone-icon]").forEach((button) =>
          button.addEventListener("click", () => {
            const zone = zones[Number(button.dataset.zoneIcon)];
            iconChooser(zone.icon || "map-pin", (picked) => {
              zone.icon = picked;
              button.innerHTML = icon(picked);
            });
          }));
        zoneHolder.querySelectorAll("[data-zone-remove]").forEach((button) =>
          button.addEventListener("click", () => {
            const [removed] = zones.splice(Number(button.dataset.zoneRemove), 1);
            members.forEach((member) => { if (member.zone_id === removed.id) member.zone_id = null; });
            paintZones(); paintMembers();
          }));
      };

      const paintMembers = () => {
        const query=root.querySelector("#member-search").value.trim().toLowerCase();
        memberHolder.innerHTML = channels.filter(channel=>!query || `${channel.name} ${channel.device}`.toLowerCase().includes(query)).map((channel) => {
          const member = members.find((item) => item.channel_id === channel.id);
          const editable=rootEditor || !member || zones.some(zone=>zone.id===member.zone_id && canEditZone(zone));
          return `<div class="space-member-row">
            <input type="checkbox" data-member="${esc(channel.id)}" ${member ? "checked" : ""} ${editable ? "" : "disabled"} aria-label="${esc(channel.name)}">
            <span style="flex:1;min-width:0;font-size:12.5px">${esc(channel.name)}<span class="dim"> · ${esc(channel.device)}</span></span>
            <select class="select input-sm" data-member-zone="${esc(channel.id)}" aria-label="${esc(t("Зона камеры", "Camera zone") + " · " + channel.name)}" ${member && editable ? "" : "disabled"}>
              <option value="" ${rootEditor ? "" : "disabled"}>${esc(t("Без зоны", "No zone"))}</option>
              ${zones.map((zone) => `<option value="${esc(zone.id)}" ${member?.zone_id === zone.id ? "selected" : ""} ${canEditZone(zone) ? "" : "disabled"}>${esc(zone.name)}</option>`).join("")}
            </select>
          </div>`;
        }).join("") || `<span class="small dim">${esc(t("Камер пока нет", "No cameras yet"))}</span>`;

        memberHolder.querySelectorAll("[data-member]").forEach((input) =>
          input.addEventListener("change", () => {
            const id = input.dataset.member;
            if (input.checked) members.push({ channel_id: id, zone_id: rootEditor ? null : zones.find(canEditZone)?.id });
            else {
              const index = members.findIndex((item) => item.channel_id === id);
              if (index >= 0) members.splice(index, 1);
            }
            paintMembers();
          }));
        memberHolder.querySelectorAll("[data-member-zone]").forEach((select) =>
          select.addEventListener("change", () => {
            const member = members.find((item) => item.channel_id === select.dataset.memberZone);
            if (member) member.zone_id = select.value || null;
          }));
      };

      paintZones();
      paintMembers();
      root.querySelector("#member-search").addEventListener("input",paintMembers);

      root.querySelector("#add-zone").addEventListener("click", () => {
        zones.push({ id: `new_${Date.now()}_${zones.length}`, name: `${t("Зона", "Zone")} ${zones.length + 1}`, icon: "map-pin" });
        paintZones(); paintMembers();
      });
      root.querySelector("#s-icon-button").addEventListener("click", () => {
        iconChooser(iconValue, (picked) => {
          iconValue = picked;
          root.querySelector("#s-icon-button").innerHTML = icon(picked);
        });
      });
      root.querySelector("[data-cancel]").addEventListener("click", close);
      root.querySelector("[data-save]").addEventListener("click", async () => {
        const payload = {
          name: root.querySelector("#s-name").value.trim() || t("Пространство", "Space"),
          icon: iconValue,
          zones: zones.filter((zone) => zone.name.trim()).map((zone) => ({ id: zone.id, name: zone.name.trim(), icon: zone.icon || "map-pin" })),
          members: members.map((member) => ({ ...member })),
        };
        try {
          if (isNew) await api.post("/api/aurora/spaces", payload);
          else await api.put(`/api/aurora/spaces/${space.id}`, payload);
          toast(t("Пространство сохранено", "Space saved"), "ok");
          close();
          await refreshCatalog({ walls: false });
          view.items = state.spaces;
          paint();
        } catch (error) {
          toast(error.message, "error");
        }
      });
    },
  });
}
