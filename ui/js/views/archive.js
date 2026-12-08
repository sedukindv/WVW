import { timezoneFormat } from "../timezones.js";
/* Stable DVR archive workspace, integrated into the Aurora shell. */
import { request } from "../api.js";
import { state } from "../store.js";
import { closeMenu, esc, icon, toast } from "../ui.js";
import { t } from "../i18n.js";
import { installCompatIcons } from "../compat-icons.js";
import { bindArchiveControls } from "../archive-controls.js";

await import("/static/archive-core.js");
await import("/static/archive-workspace.js");

export function render(container, ctx) {
  installCompatIcons();
  let source = ["recorder", "local"].includes(ctx.query.source) ? ctx.query.source : sessionStorage.getItem("wvw.archive.source") || "recorder";
  let dispose = null;
  let unbindControls;
  let selectedId = ctx.query.channel || "";
  let archiveOptions=null;
  const cameraList=()=>state.devices.filter(d=>!d.hidden && d.enabled).flatMap(d=>d.channels.filter(c=>!c.hidden && c.enabled)
    .map(c=>({...c,protocol:source==="local" ? "dvrip" : d.protocol,channel:c.number-1,ip:d.host,recorder_id:d.id,is_hidden:false})));
  const filterGroups = () => [...state.spaces, ...state.devices.filter(device => !device.hidden && device.enabled).map(device => ({
    id: "device_" + device.id, name: device.name, camera_ids: device.channels.filter(channel => !channel.hidden && channel.enabled).map(channel => channel.id),
  }))];
  container.innerHTML = `<section class="aurora-archive">
    <div class="archive-source-bar">
      <div class="segmented" role="group" aria-label="${esc(t("Источник архива", "Archive source"))}">
        <button type="button" data-source="recorder">${icon("server")}${esc(t("Регистратор", "Recorder"))}</button>
        <button type="button" data-source="local">${icon("hard-drive")}${esc(t("Запись WVW", "WVW recording"))}</button>
      </div>
    </div>
    <details class="arc-seek"><summary class="btn btn-sm">${icon("clock")}${esc(t("Переход по времени", "Jump to time"))}</summary>
    <div class="arc-extra-controls">
      <button type="button" class="btn btn-sm" data-archive-action="calendar">${icon("calendar")}${esc(t("Календарь", "Calendar"))}</button>
      <input class="input input-sm" type="datetime-local" step="1" data-seek-time aria-label="${esc(t("Время перехода", "Jump time"))}">
      <button type="button" class="btn btn-sm" data-archive-action="jump">${esc(t("Перейти", "Jump"))}</button>
      <button type="button" class="icon-btn sm" data-archive-action="back" aria-label="${esc(t("Назад на интервал", "Step back"))}">${icon("chevron-left")}</button>
      <select class="select" style="width:auto" data-seek-step aria-label="${esc(t("Интервал перемотки", "Seek interval"))}">
        ${[1, 5, 10, 30, 60, 300, 900, 3600].map(seconds => `<option value="${seconds}">${seconds < 60 ? seconds + " s" : seconds < 3600 ? seconds / 60 + " min" : "1 h"}</option>`).join("")}
      </select>
      <button type="button" class="icon-btn sm" data-archive-action="forward" aria-label="${esc(t("Вперёд на интервал", "Step forward"))}">${icon("chevron-right")}</button>
      ${state.user.scopes.live_view ? `<button type="button" class="icon-btn sm" data-archive-action="live" title="${esc(t("Просмотр этой камеры", "View this camera"))}">${icon("monitor")}</button>` : ""}
    </div>
    </details>
    <div class="archive-workspace-host"></div>
  </section>`;
  const holder = container.querySelector(".archive-workspace-host");
  const sourceBar = container.querySelector(".archive-source-bar");
  const seek = container.querySelector(".arc-seek");
  const mount = () => {
    closeMenu();
    unbindControls?.();
    dispose?.();
    sessionStorage.setItem("wvw.archive.source", source);
    sourceBar.querySelectorAll("[data-source]").forEach(button => {
      const active = button.dataset.source === source;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", String(active));
    });
    archiveOptions={ root: holder, api: request, cameras:cameraList(),
      groups: filterGroups(), filterLabel: t("Пространство / устройство", "Space / device"), selectedId, language: state.user.language,
      user: { role: state.user.role, permissions: { archive_export: state.user.scopes.archive_export } },
      source, snapshotFormat:state.boot.general.snapshot_format,
      trackDownloads: true,
      initialTime: archiveTime(ctx.query.at, source),
      timelineStep: state.boot.general.timeline_step,
      endpointBase: source === "local" ? "/api/local-archive/" : "/api/",
      onSelect: id => { selectedId = id; },
      onPosition: time => {
        seek.querySelector("[data-seek-time]").value = window.VMSArchiveCore.local(time);
      },
      onError: message => toast(message, "error"), onSuccess: message => toast(message, "ok") };
    dispose = window.VMSArchive.mount(archiveOptions);
    holder.querySelector("#arc-camera-search").hidden = true;
    holder.querySelector("#arc-camera").dataset.menuSearch = t("Найти камеру","Find camera");
    holder.querySelector(".arc-toolbar-main").prepend(sourceBar);
    holder.querySelector(".arc-transport > div").append(seek);
    unbindControls = bindArchiveControls(container, dispose, {
      language: state.user.language,
      timelineStep: state.boot.general.timeline_step,
      onLive: id => { if (id && state.user.scopes.live_view) ctx.go("live?" + new URLSearchParams({ camera: id })); },
    });
  };
  container.querySelectorAll("[data-source]").forEach(button => button.addEventListener("click", () => {
    if (source !== button.dataset.source) { source = button.dataset.source; mount(); }
  }));
  mount();
  const catalogChanged=()=>{
    archiveOptions.cameras.splice(0,archiveOptions.cameras.length,...cameraList());
    archiveOptions.groups.splice(0,archiveOptions.groups.length,...filterGroups());
    window.dispatchEvent(new Event("vwshub:catalog"));
  };
  window.addEventListener("wvw:catalog",catalogChanged);
  return { destroy() { closeMenu(); window.removeEventListener("wvw:catalog",catalogChanged);unbindControls?.();dispose?.();dispose = null; } };
}

function archiveTime(value, source) {
  if (!value) return undefined;
  const instant = new Date(value);
  if (!Number.isFinite(+instant)) return undefined;
  if (source !== "recorder" || !/Z$|[+-]\d{2}:\d{2}$/.test(value)) return +instant;
  // DVR queries take the recorder's wall-clock time. The platform time zone
  // describes this clock, while WVW recordings are indexed in UTC.
  const format = timezoneFormat("en-CA", state.boot.general.timezone, {
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  const parts = Object.fromEntries(format.formatToParts(instant).map(part => [part.type, part.value]));
  return window.VMSArchiveCore.time(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`);
}
