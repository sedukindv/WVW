import { pageHeader } from "../workspace.js";
/* Запись WVW: каталог entry, квота, ретеншн, ручной запуск. */

import { api } from "../api.js";
import { formatBytes, formatDuration, t } from "../i18n.js";
import { refreshCatalog, state } from "../store.js";
import { $, esc, icon, toast } from "../ui.js";

const view = { root: null, data: null, selected: null, query: "", epoch: 0, destroyed: false,dirty:false,timer:null };

export function render(container) {
  view.root = container;
  view.destroyed = false;
  view.dirty=false;view.selected=null;view.query="";
  const mount = ++view.epoch;
  view.events = new AbortController();
  paintShell();
  load();
  view.timer = setInterval(() => {
    if (!view.dirty && !document.hidden && !editing()) load(true);
  }, 5000);
  return { destroy() { if (mount !== view.epoch) return; view.epoch++; view.events.abort(); clearInterval(view.timer);view.destroyed = true; view.root = null; } };
}

function paintShell() {
  view.root.innerHTML = `
    ${pageHeader(t("Запись", "Recording"), t("Автозапись, каналы и файлы на сервере WVW.", "Channels, automatic recording and files on the WVW server."), `<button class="btn" data-act="stop">${icon("square")}${esc(state.user.role === "admin" ? t("Остановить всё", "Stop all") : t("Остановить мою запись", "Stop my recording"))}</button>
        <button class="btn btn-primary" data-act="start">${icon("circle-dot")}${esc(t("Записать выбранные", "Record selected"))}</button>`)}
    <div id="record-body"><div class="skeleton" style="height:240px"></div></div>`;

  $("[data-act='start']", view.root).addEventListener("click", () => control("start"));
  $("[data-act='stop']", view.root).addEventListener("click", () => control("stop"));
  view.root.addEventListener("input", event => { if (!event.target.matches("[data-record-search]")) view.dirty = true; }, {signal:view.events.signal});
}

function editing() {
  return Boolean(view.root?.querySelector("#record-body :is(input,button,select):focus") || document.querySelector(".menu"));
}

async function load(background = false) {
  const epoch = view.epoch;
  const request = view.request = (view.request || 0) + 1;
  try {
    if (!state.loadedCatalog) await refreshCatalog({ walls: false });
    const data = await api.get("/api/aurora/record/status");
    if (view.epoch !== epoch || view.request !== request || view.destroyed || (background && (editing() || view.dirty))) return;
    view.data = data;
    if (!view.destroyed) paint();
  } catch (error) {
    toast(error.message, "error");
  }
}

function paint() {
  const { settings, usage, active, database } = view.data;
  const activeIds = new Set(active.filter((item) => item.recording).map((item) => item.channel_id));
  const channels = state.devices.filter(d=>!d.hidden && d.enabled).flatMap((device) => device.channels.filter(c=>!c.hidden && c.enabled).map((channel) => ({ ...channel, device: device.name })));
  const selected = view.selected || new Set(settings.channels || []);
  view.selected=selected;
  const activeSearch = $("[data-record-search]", view.root);
  const caret = document.activeElement === activeSearch ? [activeSearch.selectionStart, activeSearch.selectionEnd] : null;

  $("#record-body", view.root).innerHTML = `
    <div class="grid grid-3" style="margin-bottom:18px">
      <div class="stat-card">
        <div class="small dim">${esc(t("Занято", "Used"))}</div>
        <div style="font-size:26px;font-weight:680;letter-spacing:-.03em">${formatBytes(usage.used)}</div>
        <div class="small dim">${esc(t("из", "of"))} ${formatBytes(usage.quota)} · ${usage.count} ${esc(t("файлов", "files"))}</div>
        <div class="meter ${usage.percent > 90 ? "danger" : usage.percent > 70 ? "warn" : ""}"><i style="width:${Math.min(100, usage.percent)}%"></i></div>
      </div>
      <div class="stat-card">
        <div class="small dim">${esc(t("Свободно на диске", "Disk free"))}</div>
        <div style="font-size:26px;font-weight:680;letter-spacing:-.03em">${formatBytes(usage.free)}</div>
        <div class="small dim">${esc(t("Каталог entry принадлежит WVW", "The entry folder belongs to WVW"))}</div>
      </div>
      <div class="stat-card">
        <div class="small dim">${esc(t("Активных записей", "Active recorders"))}</div>
        <div style="font-size:26px;font-weight:680;letter-spacing:-.03em">${active.filter((item) => item.recording).length}</div>
        <div class="small dim">${settings.enabled ? esc(t("Автозапись включена", "Auto recording on")) : esc(t("Автозапись выключена", "Auto recording off"))}</div>
      </div>
    </div>

    ${Object.entries(view.data.errors || {}).length ? `<div class="banner warn" role="status" style="margin-bottom:18px">${icon("triangle-alert")}<div>${Object.entries(view.data.errors).map(([cid,error])=>`<div><strong>${esc(channels.find(c=>c.id===cid)?.name || cid)}</strong>: ${esc(error)}</div>`).join("")}</div></div>` : ""}
    <div class="grid grid-2">
      <div class="card" data-record-config>
        <div class="card-head"><h3>${esc(t("Параметры", "Settings"))}</h3>
          <span class="spacer"></span>
          ${settings.enabled ? `<span class="badge ok"><span class="dot"></span>${esc(t("включена", "on"))}</span>` : `<span class="badge">${esc(t("выключена", "off"))}</span>`}
        </div>
        <div class="switch-row">
          <div class="text"><strong>${esc(t("Запись включена", "Recording enabled"))}</strong>
            <span>${esc(t("Автоматически записывать выбранные каналы", "Record selected channels automatically"))}</span></div>
          <button class="switch" role="switch" aria-checked="${settings.enabled ? "true" : "false"}" id="r-enabled"></button>
        </div>
        <div class="form-grid" style="margin-top:14px">
          <div class="field"><label for="r-segment">${esc(t("Длина сегмента, с", "Segment length, s"))}</label>
            <input class="input" id="r-segment" type="number" min="10" max="3600" value="${settings.segment_seconds}"></div>
        </div>
        <div class="divider"></div>
        <div class="card-head"><h3>${esc(t("Хранилище", "Storage"))}</h3></div>
        <div class="form-grid">
          <div class="field"><label for="r-quota">${esc(t("Лимит хранилища, ГБ", "Storage limit, GB"))}</label>
            <input class="input" id="r-quota" type="number" min="1" max="20000" value="${settings.quota_gb}"></div>
          <div class="field"><label for="r-days">${esc(t("Хранить, дней", "Keep, days"))}</label>
            <input class="input" id="r-days" type="number" min="0" max="3650" value="${settings.keep_days}"></div>
          <div class="field full"><label for="r-recycle">${esc(t("При заполнении носителя", "When the disk fills"))}</label>
            <select class="select" id="r-recycle">
              <option value="1" ${settings.recycle ? "selected" : ""}>${esc(t("Удалять старые и продолжать", "Delete oldest and continue"))}</option>
              <option value="0" ${!settings.recycle ? "selected" : ""}>${esc(t("Останавливать запись", "Stop recording"))}</option>
            </select></div>
        </div>
        <div class="row" style="margin-top:16px"><span class="spacer"></span>
          <button class="btn btn-primary" data-save-record>${esc(t("Сохранить", "Save"))}</button></div>
      </div>

      <div class="card">
        <div class="card-head"><h3>${esc(t("Каналы записи", "Recording channels"))}</h3>
          <span class="spacer"></span><span class="badge" data-record-count role="status">${channels.length}</span></div>
        <div class="search record-channel-search">${icon("search")}<input class="input" type="search" data-record-search aria-label="${esc(t("Поиск каналов записи", "Find recording channels"))}" placeholder="${esc(t("Камера, устройство или номер", "Camera, device or number"))}" value="${esc(view.query)}"></div>
        <div class="col record-channel-list" data-record-channel-list>
          ${channels.map((channel) => `<label class="channel-line">
            <input type="checkbox" data-record-channel="${esc(channel.id)}" ${selected.has(channel.id) ? "checked" : ""}>
            <span class="record-channel-label"><span class="name">${esc(channel.name)}</span><span class="small dim">${esc(channel.device)} · ${esc(t("Канал", "Channel"))} ${channel.number}</span></span>
            ${activeIds.has(channel.id) ? `<span class="badge danger"><span class="dot"></span>REC</span>` : ""}
          </label>`).join("")}
          <p class="dim record-channel-empty" data-record-empty hidden>${esc(channels.length ? t("Каналы не найдены", "No channels found") : t("Камер пока нет", "No cameras yet"))}</p>
        </div>
      </div>
    </div>

    <section class="record-history" aria-labelledby="recent-title">
      <h2 id="recent-title">${esc(t("Последние записи", "Recent recordings"))}</h2>
      ${database?.length ? `<div class="table-wrap"><table class="table responsive-table">
          <thead><tr><th>${esc(t("Камера", "Camera"))}</th><th>${esc(t("Начало", "Start"))}</th>
            <th>${esc(t("Длительность", "Duration"))}</th><th>${esc(t("Размер", "Size"))}</th><th class="actions">${esc(t("Действия","Actions"))}</th></tr></thead>
          <tbody>
            ${(database || []).slice(0, 12).map((row) => `<tr>
              <td data-mobile-span data-label="${esc(t("Камера", "Camera"))}">${esc(row.channel_name || row.channel_id)}</td>
              <td class="mono small" data-label="${esc(t("Начало", "Start"))}">${esc(new Date(row.start_at).toLocaleString(document.documentElement.lang))}</td>
              <td class="small" data-label="${esc(t("Длительность", "Duration"))}">${formatDuration(row.duration)}</td>
              <td class="small" data-label="${esc(t("Размер", "Size"))}">${formatBytes(row.size)}</td>
              <td class="actions">${state.user.scopes.archive_export ? `<a class="btn btn-sm btn-ghost" title="${esc(t("Скачать запись","Download recording"))}" href="/api/aurora/recordings/${esc(row.id)}/file?download=1">${icon("download")}</a>` : ""}</td>
            </tr>`).join("")}
          </tbody></table></div>` : `<div class="history-empty">
        ${icon("hard-drive")}<div><strong>${esc(t("На сервере ещё нет записей", "No server recordings yet"))}</strong>
        <p>${esc(activeIds.size ? t("Идёт запись. Первый фрагмент появится после завершения сегмента.", "Recording is in progress. The first file appears when the segment finishes.") :
          t("Выберите каналы и нажмите «Записать выбранные».", "Select channels and choose Record selected."))}</p></div>
        ${state.user.scopes.archive_view ? `<a class="btn btn-sm" href="#/archive?source=recorder">${icon("archive")}${esc(t("Архив регистратора", "Recorder archive"))}</a>` : ""}
      </div>`}
    </section>`;

  const search = $("[data-record-search]", view.root);
  const list = $("[data-record-channel-list]", view.root);
  const rows = [...list.querySelectorAll(".channel-line")];
  const filterChannels = () => {
    const query = view.query.trim().toLowerCase();
    const terms = query.split(/\s+/);
    let matches = 0;
    rows.forEach((row, index) => {
      const channel = channels[index];
      const names = [channel.name, channel.device].map(name => name.toLowerCase());
      const label = names.join(" ") + " " + t("Канал", "Channel").toLowerCase();
      const matchesNumber = term => /^#?\d+$/.test(term) ? Number(term.replace(/^#/, "")) === channel.number : label.includes(term);
      row.hidden = !names.some(name => name.includes(query)) && !terms.every(matchesNumber);
      if (!row.hidden) matches++;
    });
    $("[data-record-count]", view.root).textContent = query ? `${matches} / ${channels.length}` : String(channels.length);
    $("[data-record-empty]", view.root).hidden = matches > 0;
  };
  search.addEventListener("input", () => { view.query = search.value; list.scrollTop = 0; filterChannels(); });
  filterChannels();
  if (caret) { search.focus({ preventScroll: true }); search.setSelectionRange(...caret); }

  $("#r-enabled", view.root).addEventListener("click", (event) => {
    view.dirty=true;
    const next = event.currentTarget.getAttribute("aria-checked") !== "true";
    event.currentTarget.setAttribute("aria-checked", String(next));
  });
  $("[data-save-record]", view.root).addEventListener("click", async () => {
    const channels = [...view.root.querySelectorAll("[data-record-channel]")].filter((input) => input.checked).map((input) => input.dataset.recordChannel);
    try {
      await api.post("/api/aurora/record/settings", {
        enabled: $("#r-enabled", view.root).getAttribute("aria-checked") === "true",
        quota_gb: Number($("#r-quota", view.root).value) || 50,
        keep_days: Number($("#r-days", view.root).value) || 0,
        segment_seconds: Number($("#r-segment", view.root).value) || 60,
        recycle: $("#r-recycle", view.root).value === "1",
        channels,
      });
      toast(t("Настройки записи сохранены", "Recording settings saved"), "ok");
      view.dirty=false;
      load();
    } catch (error) {
      toast(error.message, "error");
    }
  });
  view.root.querySelectorAll("[data-record-channel]").forEach(input=>input.addEventListener("change",()=>{
    if(input.checked)view.selected.add(input.dataset.recordChannel);else view.selected.delete(input.dataset.recordChannel);
  }));
  if(!view.data.can_configure)view.root.querySelectorAll("[data-record-config] input,[data-record-config] button,[data-record-config] select").forEach(control=>{control.disabled=true;});
}

async function control(action) {
  const channels = [...view.root.querySelectorAll("[data-record-channel]")].filter((input) => input.checked).map((input) => input.dataset.recordChannel);
  try {
    const data = await api.post(`/api/aurora/record/${action}`, action === "start" ? { channel_ids: channels } : {});
    if (action === "start") {
      toast(`${t("Запущено", "Started")}: ${data.started.length}${data.failed.length ? `, ${t("ошибок", "failed")}: ${data.failed.length}` : ""}`, data.failed.length ? "warn" : "ok");
    } else {
      toast(t("Запись остановлена", "Recording stopped"), "ok");
    }
    load();
  } catch (error) {
    toast(error.message, "error");
  }
}
