import { pageHeader } from "../workspace.js";
/* Устройства: реестр регистраторов и камер. */

import { api } from "../api.js";
import { plural, t } from "../i18n.js";
import { refreshCatalog, state } from "../store.js";
import { $, $$, bindActions, confirmDialog, esc, icon, modal, openMenu, toast } from "../ui.js";
import { exportCatalog, importCatalog } from "../catalog-transfer.js";
import { discoverDevices } from "../discovery.js";
import { addDevice } from "../add-device.js";
import { editDevice } from "../edit-device.js";

const view = { root: null, ctx: null, query: "", kind: "all", busy: false, unbind: null };

export function render(container, ctx) {
  view.root = container;
  view.ctx = ctx;
  const mount = Symbol();
  view.mount = mount;
  paint();
  refreshDeviceHealth(mount);
  return { destroy() { view.unbind?.(); view.unbind = null; view.root = null; view.mount = null; } };
}

function paint() {
  if (!view.root) return;
  view.unbind?.();
  const devices = filtered();
  const scrollPositions = new Map($$("[data-device-channels]", view.root).map(list => [list.dataset.deviceChannels, list.scrollTop]));
  const totalChannels = state.devices.reduce((sum, device) => sum + device.channels.length, 0);
  view.root.innerHTML = `
    ${pageHeader(t("Устройства", "Devices"), t("Камеры, каналы и состояние подключений.", "Cameras, channels and connection status."), `${state.user.scopes.create_devices ? `<button class="btn btn-primary" data-act="add">${icon("plus")}${esc(t("Добавить устройство", "Add device"))}</button>` : ""}
        ${state.user.role === "admin" ? `<button class="btn" data-act="discover">${icon("radar")}${esc(t("Автопоиск","Discover"))}</button>` : ""}
        ${state.user.can_edit ? `<button class="btn" data-act="import">${icon("upload")}${esc(t("Импорт","Import"))}</button><button class="btn" data-act="export">${icon("download")}${esc(t("Экспорт","Export"))}</button>` : ""}`)}

    <div class="collection-tools"><div class="search">${icon("search")}
          <input class="input input-sm" type="search" aria-label="${esc(t("Поиск устройств", "Search devices"))}" id="device-search" placeholder="${esc(t("Поиск устройств", "Search devices"))}" value="${esc(view.query)}">
        </div><div class="collection-filters">
      ${[
        ["all", t("Все", "All"), state.devices.length],
        ["nvr", t("Регистраторы", "Recorders"), state.devices.filter((d) => d.kind === "nvr").length],
        ["camera", t("IP-камеры", "IP cameras"), state.devices.filter((d) => d.kind === "camera").length],
      ].map(([id, label, count]) => `<button class="chip ${view.kind === id ? "is-active" : ""}" data-kind="${id}">${esc(label)}<span class="dim">${count}</span></button>`).join("")}
      </div><span class="spacer"></span>
      <span class="badge">${icon("cctv", "icon icon-sm")} ${devices.length} ${esc(plural(devices.length, ["устройство", "устройства", "устройств"], ["device", "devices"]))} · ${totalChannels} ${esc(plural(totalChannels, ["канал", "канала", "каналов"], ["channel", "channels"]))}</span>
    </div>

    ${devices.length ? `<div class="inventory-collection">${devices.map(card).join("")}</div>` : emptyBlock()}`;

  view.unbind = bindActions(view.root, {
    add: () => addDevice({ onAdded: refreshInventory }),
    discover: () => discoverDevices(seed => addDevice({ seed, onAdded: refreshInventory })),
    check: (node) => check(node.dataset.id),
    menu: (node, event) => deviceMenu(node.dataset.id, event),
    toggle: (node) => toggleChannel(node.dataset.channel, node.dataset.field, node),
    "edit-device": (node) => editDevice(state.devices.find(device => device.id === node.dataset.id), refreshInventory),
    live: (node) => view.ctx.go(`live?camera=${encodeURIComponent(node.dataset.channel)}`),
    manage: (node) => view.ctx.go(`config?device=${encodeURIComponent(node.dataset.id)}`),
    "channel-menu": (node,event) => channelMenu(node.dataset.channel,event),
    "channel-health": node => channelHealth(node.dataset.channel),
    import:()=>importCatalog("devices",paint),
    export:()=>exportCatalog("devices",state.devices),
  });
  $$("[data-device-channels]", view.root).forEach(list => {
    list.scrollTop = scrollPositions.get(list.dataset.deviceChannels) || 0;
  });


  $("#device-search")?.addEventListener("input", (event) => {
    view.query = event.target.value;
    const focused = document.activeElement === event.target;
    const caret = [event.target.selectionStart, event.target.selectionEnd];
    paint();
    if (focused) {
      const input = $("#device-search");
      input.focus();
      input.setSelectionRange(caret[0], caret[1]);
    }
  });
  view.root.querySelectorAll("[data-kind]").forEach((node) =>
    node.addEventListener("click", () => { view.kind = node.dataset.kind; paint(); }));
}

async function refreshInventory() {
  try {
    await refreshCatalog();
    paint();
  } catch (error) {
    toast(error.message, "error");
  }
}

function filtered() {
  const query = view.query.trim().toLowerCase();
  return state.devices.filter((device) => {
    if (view.kind !== "all" && device.kind !== view.kind) return false;
    if (!query) return true;
    return (
      device.name.toLowerCase().includes(query) ||
      device.host.toLowerCase().includes(query) ||
      device.model.toLowerCase().includes(query) ||
      device.channels.some((channel) => channel.name.toLowerCase().includes(query))
    );
  });
}

function emptyBlock() {
  if (!state.devices.length) {
    return `<div class="card" style="padding:0">
      <div class="empty">
        <div class="glyph">${icon("cctv")}</div>
        <strong>${esc(t("Пока нет устройств", "No devices yet"))}</strong>
        <p>${esc(t("Добавьте регистратор или IP-камеру. WVW подключится, определит каналы и возможности.", "Add a recorder or IP camera. WVW connects, detects channels and capabilities."))}</p>
        <button class="btn btn-primary" data-act="add">${icon("plus")}${esc(t("Добавить устройство", "Add device"))}</button>
      </div></div>`;
  }
  return `<div class="empty"><div class="glyph">${icon("search")}</div><strong>${esc(t("Ничего не найдено", "Nothing found"))}</strong></div>`;
}

function healthBadge(device) {
  const health = device.health || {};
  const live = health.live?.state;
  if (live === "ok") return `<span class="badge ok"><span class="dot"></span>${esc(t("В сети", "Online"))}</span>`;
  if (live === "error") return `<span class="badge danger"><span class="dot"></span>${esc(t("Нет потока", "No stream"))}</span>`;
  if (health.network?.state === "ok") return `<span class="badge ok" title="${esc(t("Сетевой порт отвечает; службы проверяются отдельно", "The network port responds; services are checked separately"))}"><span class="dot"></span>${esc(t("Доступно", "Reachable"))}</span>`;
  if (health.network?.state === "error") return `<span class="badge danger"><span class="dot"></span>${esc(t("Не отвечает", "Unreachable"))}</span>`;
  return `<span class="badge"><span class="dot"></span>${esc(t("Не проверено", "Unverified"))}</span>`;
}

function card(device) {
  const needle=view.query.trim().toLowerCase();
  const parentMatches=!needle || [device.name,device.host,device.model].some(value=>(value || "").toLowerCase().includes(needle));
  const channels = parentMatches ? device.channels : device.channels.filter(c=>c.name.toLowerCase().includes(needle));
  const total = channels.length;
  const scrollable = total > 6;
  return `<article class="resource-card device-card">
    <div class="resource-heading">
      <span class="device-glyph">${icon(device.kind === "nvr" ? "server" : "webcam")}</span>
      <div style="min-width:0;flex:1">
        <div class="device-name truncate">${esc(device.name)}</div>
        <div class="device-sub">${esc(device.vendor || device.model || t("Модель не определена", "Model unknown"))} · ${esc(device.protocol.toUpperCase())}</div>
      </div>
      <span data-device-health="${esc(device.id)}">${healthBadge(device)}</span>
    </div>
    <div class="device-meta">
      <div class="m"><span>${esc(t("Адрес", "Address"))}</span><strong class="mono">${esc(device.host)}</strong></div>
      <div class="m"><span>${esc(t("Каналы", "Channels"))}</span><strong>${total}</strong></div>
      <div class="m"><span>${esc(t("Проверка", "Checked"))}</span><strong data-device-checked="${esc(device.id)}">${device.last_check ? new Date(device.last_check).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : "—"}</strong></div>
    </div>
    <div class="device-channels ${scrollable ? "is-scrollable" : ""}" data-device-channels="${esc(device.id)}"${scrollable ? ` tabindex="0" role="region" aria-label="${esc(t("Каналы", "Channels") + " · " + device.name)}"` : ""}>
      ${channels.map(channel => `
        <div class="channel-line">
          <span class="num">${String(channel.number).padStart(2, "0")}</span>
          <span class="name ${channel.hidden ? "dim" : ""}">${esc(channel.name)}</span>
          <button type="button" class="icon-btn sm" data-act="channel-health" data-channel="${esc(channel.id)}" title="${esc(t("Диагностика канала", "Channel diagnostics"))}">${icon("activity")}</button>
          ${channel.codec && channel.codec !== "unknown" ? `<span class="badge mono">${esc(channel.codec.toUpperCase())}</span>` : ""}
          ${state.user.scopes.live_view && !channel.hidden && channel.enabled ? `<button class="icon-btn sm" data-act="live" data-channel="${esc(channel.id)}" title="${esc(t("Открыть в просмотре", "Open in live"))}">${icon("monitor")}</button>` : ""}
          ${channel.can_manage ? `<button class="icon-btn sm" data-act="toggle" data-channel="${esc(channel.id)}" data-field="hidden" data-hidden="${channel.hidden ? "1" : "0"}" title="${esc(channel.hidden ? t("Показать", "Show") : t("Скрыть", "Hide"))}">${icon(channel.hidden ? "eye-off" : "eye")}</button>` : channel.hidden ? icon("eye-off") : ""}
          ${channel.can_edit ? `<button class="icon-btn sm" data-act="channel-menu" data-channel="${esc(channel.id)}" title="${esc(t("Действия с каналом","Channel actions"))}">${icon("ellipsis")}</button>` : ""}
        </div>`).join("")}
      ${total ? "" : `<div class="small dim" style="padding:8px">${esc(t("Каналы не добавлены", "No channels"))}</div>`}
    </div>
    <footer class="resource-actions">
      ${device.can_edit ? `<button class="btn btn-sm" data-act="edit-device" data-id="${esc(device.id)}">${icon("pencil")}${esc(t("Редактировать", "Edit"))}</button>` : ""}
      ${state.user.scopes.devices_manage && device.protocol !== "rtsp" ? `<button class="btn btn-sm" data-act="manage" data-id="${esc(device.id)}">${icon("settings")}${esc(t("Управление", "Manage"))}</button>` : ""}
      <button class="btn btn-sm btn-ghost" data-act="menu" data-id="${esc(device.id)}">${icon("ellipsis")}${esc(t("Действия", "Actions"))}</button>
    </footer>
  </article>`;
}

function deviceMenu(deviceId, event) {
  const device = state.devices.find((item) => item.id === deviceId);
  if (!device) return;
  if (!device.can_edit) {
    openMenu(event.clientX,event.clientY,[{label:t("Открыть веб-интерфейс","Open device web UI"),icon:"external-link",action:()=>window.open(device.web_url,"_blank","noopener")}]);
    return;
  }
  // меню открывается у курсора; каждое действие ровно одно, без дублей
  openMenu(event.clientX, event.clientY, [
    { label: t("Проверить подключение", "Check connection"), icon: "cable", action: () => check(device.id) },
    device.events_enabled
      ? { label: t("Отключить события устройства", "Disable device events"), icon: "bell-off", action: () => toggleEvents(device.id) }
      : { label: t("Включить события устройства", "Enable device events"), icon: "bell", action: () => toggleEvents(device.id) },
    device.hidden
      ? { label: t("Показать устройство", "Show device"), icon: "eye", action: () => toggleHidden(device) }
      : { label: t("Скрыть устройство", "Hide device"), icon: "eye-off", action: () => toggleHidden(device) },
    { label: t("Открыть веб-интерфейс", "Open device web UI"), icon: "external-link", action: () => window.open(device.web_url || `http://${device.host}/`, "_blank", "noopener") },
    "-",
    { label: t("Удалить", "Delete"), icon: "trash-2", danger: true, action: () => removeDevice(device) },
  ]);
}

async function channelHealth(id) {
  try {
    const data = await api.get(`/api/aurora/channels/${encodeURIComponent(id)}/health`);
    const names = {main:t("Live · основной", "Live · main"), sub:t("Live · дополнительный", "Live · sub"), archive:t("Архив регистратора", "Recorder archive")};
    const states = {unknown:t("Проверка не выполнялась", "Not checked"),error:t("Ошибка", "Error"),warning:t("Ожидание / повтор", "Waiting / retry"),cancelled:t("Отменено", "Cancelled"),ok:t("Успешно", "Successful")};
    modal({ title:t("Диагностика канала", "Channel diagnostics"), body:`<p class="small dim">${esc(t("Последние зарегистрированные результаты. Открытие карточки не запускает поток или опрос устройства.", "Latest recorded results. Opening this card does not start streams or poll equipment."))}</p>
      <div class="col channel-health-list">${Object.entries(names).filter(([key])=>data.services[key]).map(([key,name])=>{
        const item=data.services[key];
        const text=item.records===0 ? t("Записей в периоде нет", "No recordings in the period") : item.stage==="playlist_ready" ? t("Плейлист готов", "Playlist ready") : item.event==="live.profile_probe" && item.state==="ok" ? t("Профиль определён", "Profile identified") : item.stage==="first_frame" ? t("Первый кадр получен", "First frame received") : states[item.state];
        return `<div class="channel-health-row"><strong>${esc(name)}</strong><span class="badge ${item.state==='error'?'danger':item.state==='ok'?'ok':''}">${esc(text)}</span><small class="dim">${item.at ? esc(new Date(item.at).toLocaleString()) : '—'}${item.reason_code ? ' · '+esc(item.reason_code) : ''}</small></div>`;
      }).join("")}
      ${data.services.recording ? `<div class="channel-health-row"><strong>${esc(t("Запись WVW", "WVW recording"))}</strong><span class="badge">${esc(data.services.recording.active?t("Идёт запись", "Recording"):data.services.recording.error?t("Ошибка записи", "Recording error"):t("Остановлена", "Stopped"))}</span><small class="dim">${esc(t("Сегментов", "Segments"))} · ${data.services.recording.segments}</small></div>`:''}</div>`,
      footer:`<span class="spacer"></span><button type="button" class="btn" data-health-close>${esc(t("Закрыть", "Close"))}</button>`, onMount:(root,close)=>{root.querySelector('[data-health-close]').onclick=close;} });
  } catch(error) {toast(error.message,"error");}
}

function channelMenu(id,event) {
  const channel=state.devices.flatMap(d=>d.channels).find(c=>c.id===id);
  if(!channel?.can_edit)return;
  const items=[{label:t("Переименовать канал","Rename channel"),icon:"pencil",action:()=>{
    modal({title:t("Название канала","Channel name"),body:`<div class="field"><label>${esc(t("Название","Name"))}</label><input class="input" maxlength="150" value="${esc(channel.name)}"></div>`,
      footer:`<span class="spacer"></span><button class="btn" data-cancel>${esc(t("Отмена","Cancel"))}</button><button class="btn btn-primary" data-save>${esc(t("Сохранить","Save"))}</button>`,
      onMount:(root,close)=>{root.querySelector("[data-cancel]").onclick=close;root.querySelector("[data-save]").onclick=async()=>{
        try {await api.put(`/api/aurora/channels/${encodeURIComponent(id)}`,{name:root.querySelector("input").value.trim()});close();await refreshCatalog({walls:false});paint();}
        catch(error){toast(error.message,"error");}
      };}});
  }}];
  if(channel.can_manage)items.push({label:t("Удалить канал","Delete channel"),icon:"trash-2",danger:true,action:async()=>{
    if(!await confirmDialog({title:t("Удалить канал?","Delete channel?"),text:t("Канал будет удалён из устройств, пространств и сохранённых видов. Записи на регистраторе останутся.","The channel is removed from devices, spaces and saved views. Recorder files are kept."),danger:true,confirm:t("Удалить","Delete")}))return;
    try{await api.del(`/api/aurora/channels/${encodeURIComponent(id)}`);await refreshCatalog();paint();}catch(error){toast(error.message,"error");}
  }});
  openMenu(event.clientX,event.clientY,items);
}

async function toggleEvents(deviceId) {
  const device = state.devices.find((item) => item.id === deviceId);
  if (!device) return;
  try {
    await api.put(`/api/aurora/devices/${deviceId}`, { events_enabled: !device.events_enabled });
    await refreshCatalog({ spaces: false, walls: false });
    toast(device.events_enabled ? t("События устройства отключены", "Device events disabled") : t("События устройства включены", "Device events enabled"), "ok");
    paint();
  } catch (error) {
    toast(error.message, "error");
  }
}

const pendingChecks = new Map();

function probeDevice(deviceId) {
  if (pendingChecks.has(deviceId)) return pendingChecks.get(deviceId);
  const promise = api.post(`/api/aurora/devices/${encodeURIComponent(deviceId)}/check`).then(result => {
    const device = state.devices.find(item => item.id === deviceId);
    if (device) {
      device.health = result.health;
      device.last_check = result.checked_at;
      const badge = view.root?.querySelector(`[data-device-health="${CSS.escape(deviceId)}"]`);
      const checked = view.root?.querySelector(`[data-device-checked="${CSS.escape(deviceId)}"]`);
      if (badge) badge.innerHTML = healthBadge(device);
      if (checked && device.last_check) checked.textContent = new Date(device.last_check).toLocaleTimeString();
    }
    return result;
  }).finally(() => pendingChecks.delete(deviceId));
  pendingChecks.set(deviceId, promise);
  return promise;
}

async function refreshDeviceHealth(mount) {
  const queue = state.devices.filter(device => device.enabled && device.can_edit &&
    !(Date.now() - Date.parse(device.last_check) < 30000));
  async function worker() {
    while (queue.length && view.mount === mount) {
      const device = queue.shift();
      try { await probeDevice(device.id); }
      catch { /* Keep the last confirmed result if WVW itself is unreachable. */ }
    }
  }
  await Promise.all([worker(), worker()]);
}

async function check(deviceId) {
  const un = toast(t("Проверяем устройство…", "Checking device…"), "info");
  try {
    const result = await probeDevice(deviceId);
    toast(result.reason || t("Проверка завершена","Check completed"), result.ok ? "ok" : "warn");
  } catch (error) { toast(error.message, "error"); }
  finally { un(); }
}

async function toggleChannel(channelId, field, node) {
  try {
    await api.put(`/api/aurora/channels/${channelId}`, { [field]: node.dataset.hidden !== "1" });
    await refreshCatalog({ spaces: false, walls: false });
    paint();
  } catch (error) {
    toast(error.message, "error");
  }
}

async function toggleHidden(device) {
  try {
    await api.put(`/api/aurora/devices/${device.id}`, { hidden: !device.hidden });
    await refreshCatalog({ spaces: false, walls: false });
    paint();
  } catch (error) {
    toast(error.message, "error");
  }
}

async function removeDevice(device) {
  const ok = await confirmDialog({
    title: t("Удалить устройство?", "Delete device?"),
    text: t(`«${device.name}» и его каналы будут удалены из WVW. Записи на регистраторе не затрагиваются.`, `“${device.name}” and its channels will be removed from WVW. Recorder recordings are untouched.`),
    confirm: t("Удалить", "Delete"),
    danger: true,
  });
  if (!ok) return;
  try {
    await api.del(`/api/aurora/devices/${device.id}`);
    await refreshCatalog({ spaces: false, walls: false });
    paint();
    toast(t("Устройство удалено", "Device deleted"), "ok");
  } catch (error) {
    toast(error.message, "error");
  }
}
