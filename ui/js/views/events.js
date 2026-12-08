import { pageHeader } from "../workspace.js";
/* События и тревоги: приём, состояния, переход к камере и архиву. */

import { api } from "../api.js";
import { plural, t } from "../i18n.js";
import { refreshCatalog, state } from "../store.js";
import { $, $$, confirmDialog, esc, icon, toast } from "../ui.js";

const view = { root: null, ctx: null, state: "", severity: "", channel: "", items: [], counts: {}, timer: 0, request: 0, destroyed: false };

export function render(container, ctx) {
  view.root = container;
  view.ctx = ctx;
  view.destroyed = false;
  view.state = ctx.query.state || "";
  paintShell();
  paintSources();
  load();
  view.timer = setInterval(() => { if (!document.hidden && !view.destroyed) load(true); }, 20000);
  return {
    destroy() { view.destroyed = true; clearInterval(view.timer); view.root = null; },
  };
}

function paintShell() {
  view.root.innerHTML = `
    ${pageHeader(t("События и тревоги", "Events"), t("Тревоги оборудования и действия оператора.", "Device alarms and operator responses."), `<button class="btn" data-act="refresh">${icon("refresh-cw")}${esc(t("Обновить", "Refresh"))}</button>
        ${state.user.role === "admin" ? `<button class="btn btn-danger" data-act="clear">${icon("trash-2")}${esc(t("Очистить", "Clear"))}</button>` : ""}`)}

    <div class="row" style="gap:8px;margin-bottom:16px;flex-wrap:wrap" id="event-stats"></div>

    <div class="collection-tools event-filters">
        <div class="segmented" id="state-filter">
          ${[["", t("Все", "All")], ["new", t("Новые", "New")], ["ack", t("В работе", "Acknowledged")], ["closed", t("Закрытые", "Closed")]]
            .map(([value, label]) => `<button data-state="${value}" class="${view.state === value ? "is-active" : ""}">${esc(label)}</button>`).join("")}
        </div>
        <select class="select" id="severity-filter" aria-label="${esc(t("Важность события","Event severity"))}" style="width:180px">
          <option value="">${esc(t("Любая важность", "Any severity"))}</option>
          <option value="critical">${esc(t("Критично", "Critical"))}</option>
          <option value="warning">${esc(t("Предупреждение", "Warning"))}</option>
          <option value="info">${esc(t("Информация", "Info"))}</option>
        </select>
        <select class="select" id="channel-filter" aria-label="${esc(t("Камера","Camera"))}" style="width:240px">
          <option value="">${esc(t("Все камеры", "All cameras"))}</option>
        </select>
        <span class="spacer"></span>
        <span class="small dim" id="event-total"></span>
    </div>

    <details class="card" style="margin-bottom:16px"><summary>${esc(t("Источники событий", "Event sources"))}</summary><div data-event-sources></div></details>
    <div class="card" style="padding:0" id="event-list">
      <div class="skeleton" style="height:120px;margin:16px"></div>
    </div>`;

  bind();
}

function bind() {
  view.root.querySelectorAll("[data-state]").forEach((button) =>
    button.addEventListener("click", () => {
      view.state = button.dataset.state;
      view.root.querySelectorAll("[data-state]").forEach((node) => node.classList.toggle("is-active", node === button));
      load();
    }));
  $("#severity-filter", view.root).addEventListener("change", (event) => { view.severity = event.target.value; load(); });
  $("#channel-filter", view.root).addEventListener("change", (event) => { view.channel = event.target.value; load(); });
  view.root.querySelector("[data-act='refresh']").addEventListener("click", () => load());
  const clear = $("[data-act='clear']", view.root);
  if (clear) clear.onclick = async () => {
    const confirmed = await confirmDialog({
      title: t("Очистить события и тревоги?", "Clear events and alarms?"),
      text: t("Будет удалена вся история событий WVW.", "The full WVW event history will be deleted."),
      confirm: t("Очистить", "Clear"), danger: true,
    });
    if (!confirmed) return;
    clear.disabled = true;
    try {
      const result = await api.post("/api/aurora/events/clear");
      toast(t(`Удалено событий: ${result.removed}`, `Events removed: ${result.removed}`), "ok");
      await load();
    } catch (error) {
      toast(error.message, "error");
    } finally { clear.disabled = false; }
  };
}

async function load(silent = false) {
  const request = ++view.request;
  try {
    if (!state.loadedCatalog) await refreshCatalog({ walls: false });
    fillChannels();
    const query = new URLSearchParams();
    if (view.state) query.set("state", view.state);
    if (view.severity) query.set("severity", view.severity);
    if (view.channel) query.set("channel_id", view.channel);
    query.set("limit", "100");
    const data = await api.get(`/api/aurora/events?${query}`);
    if (request !== view.request || view.destroyed) return;
    view.items = data.items || [];
    view.counts = view.items.reduce((acc, item) => {
      acc[item.state] = (acc[item.state] || 0) + 1;
      return acc;
    }, {});
    if (!view.destroyed) {
      paintStats();
      paintList(data.total);
    }
  } catch (error) {
    if (!silent) toast(error.message, "error");
  }
}

function fillChannels() {
  const select = $("#channel-filter", view.root);
  if (!select || select.options.length > 1) return;
  const channels = state.devices.flatMap((device) => device.channels.map((channel) => ({ ...channel, device: device.name })));
  select.innerHTML += channels.map((channel) => `<option value="${esc(channel.id)}">${esc(channel.name)} · ${esc(channel.device)}</option>`).join("");
}

function paintStats() {
  const holder = $("#event-stats", view.root);
  const counts = { new: 0, ack: 0, closed: 0 };
  for (const item of view.items) counts[item.state] = (counts[item.state] || 0) + 1;
  holder.innerHTML = `
    <span class="chip is-active"><span class="dot" style="background:var(--danger)"></span>${esc(t("Новые", "New"))}<strong>${counts.new}</strong></span>
    <span class="chip"><span class="dot" style="background:var(--warn)"></span>${esc(t("В работе", "Acknowledged"))}<strong>${counts.ack}</strong></span>
    <span class="chip"><span class="dot" style="background:var(--ok)"></span>${esc(t("Закрытые", "Closed"))}<strong>${counts.closed}</strong></span>`;
}

function severityBadge(severity) {
  if (severity === "critical") return `<span class="badge danger"><span class="dot"></span>${esc(t("Критично", "Critical"))}</span>`;
  if (severity === "warning") return `<span class="badge warn"><span class="dot"></span>${esc(t("Внимание", "Warning"))}</span>`;
  return `<span class="badge info"><span class="dot"></span>${esc(t("Инфо", "Info"))}</span>`;
}

function stateBadge(value) {
  if (value === "new") return `<span class="badge danger">${esc(t("Новое", "New"))}</span>`;
  if (value === "ack") return `<span class="badge warn">${esc(t("В работе", "Ack"))}</span>`;
  return `<span class="badge ok">${esc(t("Закрыто", "Closed"))}</span>`;
}

function paintList(total) {
  const holder = $("#event-list", view.root);
  const totalNode = $("#event-total", view.root);
  if (totalNode) totalNode.textContent = `${total} ${plural(total, ["событие", "события", "событий"], ["event", "events"])}`;
  if (!view.items.length) {
    holder.innerHTML = `<div class="empty">
      <div class="glyph">${icon("bell")}</div>
      <strong>${esc(t("Событий нет", "No events"))}</strong>
      <p>${esc(t("Когда камера или регистратор передаст тревогу, она появится здесь.", "When a camera or recorder reports an alarm, it appears here."))}</p>
    </div>`;
    return;
  }
  holder.innerHTML = `<div class="list" style="padding:4px 16px">
    ${view.items.map((item) => `
      <div class="list-item" data-event="${esc(item.id)}">
        <div style="width:70px" class="mono small dim">${esc(new Date(item.at).toLocaleTimeString())}</div>
        ${severityBadge(item.severity)}
        <div style="flex:1;min-width:0">
          <div class="strong" style="font-size:13.5px">${esc(item.message || item.kind)}</div>
          <div class="small dim">${esc(item.device_name || "")}${item.device_name && item.channel_name ? " · " : ""}${esc(item.channel_name || "")} · ${esc(item.kind)}</div>
        </div>
        ${stateBadge(item.state)}
        <div class="row" style="gap:2px">
          ${item.channel_id ? `<button class="icon-btn sm" data-live="${esc(item.channel_id)}" title="${esc(t("Открыть Live", "Open Live"))}">${icon("monitor")}</button>` : ""}
          ${item.channel_id && state.user.scopes.archive_view ? `<button class="icon-btn sm" data-archive="${esc(item.channel_id)}" data-at="${esc(item.at)}" title="${esc(t("Архив на момент события", "Archive at event"))}">${icon("archive")}</button>` : ""}
          ${item.state !== "closed" ? `<button class="icon-btn sm" data-ack="${esc(item.id)}" title="${esc(t("Взять в работу", "Acknowledge"))}">${icon("check")}</button>` : ""}
          ${item.state !== "closed" ? `<button class="icon-btn sm" data-close="${esc(item.id)}" title="${esc(t("Закрыть", "Close"))}">${icon("x")}</button>` : ""}
        </div>
      </div>`).join("")}
  </div>`;

  holder.querySelectorAll("[data-live]").forEach((button) =>
    button.addEventListener("click", () => view.ctx.go(`live?camera=${encodeURIComponent(button.dataset.live)}`)));
  holder.querySelectorAll("[data-archive]").forEach((button) =>
    button.addEventListener("click", () => view.ctx.go("archive?" + new URLSearchParams({
      channel: button.dataset.archive, at: button.dataset.at, source: "recorder",
    }))));
  holder.querySelectorAll("[data-ack]").forEach((button) =>
    button.addEventListener("click", () => setState(button.dataset.ack, "ack")));
  holder.querySelectorAll("[data-close]").forEach((button) =>
    button.addEventListener("click", () => setState(button.dataset.close, "closed")));
}

async function setState(id, state) {
  try {
    await api.post(`/api/aurora/events/${id}/state`, { state });
    await load(true);
  } catch (error) {
    toast(error.message, "error");
  }
}

async function paintSources() {
  const root = view.root;
  try {
    const data = await api.get("/api/aurora/events/sources");
    if (view.destroyed || root !== view.root) return;
    const holder = root.querySelector("[data-event-sources]");
    holder.innerHTML = data.items.map(device => `<div class="grant-branch">
      <label class="grant-row"><span><strong>${esc(device.name)}</strong> · ${esc(device.protocol.toUpperCase())}</span>
        <input type="checkbox" data-event-device="${esc(device.id)}" ${device.events_enabled ? "checked" : ""} ${!device.can_edit || !["dvrip","onvif"].includes(device.protocol) ? "disabled" : ""}></label>
      <p class="hint">${esc(({listening:t("Подписка активна", "Subscription active"),connecting:t("Подключение…", "Connecting…"),error:t("Подписка не установлена. Подробности в диагностике оборудования.", "Subscription failed. See hardware diagnostics."),idle:t("Подписка не запущена", "Subscription idle")})[device.events_state] || "")}</p>
      ${!["dvrip","onvif"].includes(device.protocol) ? `<p class="hint">${esc(t("Подписка этого протокола не поддерживается", "Event subscription is unavailable for this protocol"))}</p>` :
        device.channels.filter(channel => !channel.hidden && channel.enabled).map(channel => `<label class="grant-row is-child"><span>${esc(channel.name)}</span><input type="checkbox" data-event-channel="${esc(channel.id)}" ${channel.events_enabled ? "checked" : ""} ${channel.can_manage ? "" : "disabled"}></label>`).join("")}
      </div>`).join("") || `<p class="muted">${esc(t("Доступных источников нет", "No available sources"))}</p>`;
    holder.onchange = async event => {
      const control = event.target;
      const device = control.dataset.eventDevice;
      const channel = control.dataset.eventChannel;
      if (!device && !channel) return;
      control.disabled = true;
      try {
        await api.put("/api/aurora/" + (device ? "devices/" + device : "channels/" + channel), { events_enabled: control.checked });
        await refreshCatalog({ walls: false });
      } catch (error) { control.checked = !control.checked; toast(error.message, "error"); }
      finally { control.disabled = false; }
    };
  } catch (error) {
    if (root === view.root) {
      root.querySelector("[data-event-sources]").textContent = error.message;
    }
  }
}
