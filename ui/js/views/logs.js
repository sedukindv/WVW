import { pageHeader } from "../workspace.js";
/* Журнал действий и событий. */

import { api } from "../api.js";
import { t } from "../i18n.js";
import { state } from "../store.js";
import { confirmDialog, $, openMenu, closeMenu, esc, icon, toast } from "../ui.js";

const view = { root: null, filters: { category: "", actor: "", result: "", q: "", target: "", from: "", to: "" }, limit: 100, items: [], total: 0, destroyed: false };

export function render(container) {
  view.root = container;
  view.destroyed = false;
  paintShell();
  load();
  return { destroy() { closeMenu(); view.destroyed = true; view.root = null; } };
}

function paintShell() {
  const categories = ["auth", "devices", "live", "archive", "record", "events", "users", "settings", "system", "backup"];
  const labels = {
    auth: t("Вход", "Auth"), devices: t("Устройства", "Devices"), live: t("Просмотр", "Live"),
    archive: t("Архив", "Archive"), record: t("Запись", "Recording"), events: t("События", "Events"),
    users: t("Пользователи", "Users"), settings: t("Настройки", "Settings"), system: t("Система", "System"), backup: t("Копии", "Backup"),
  };
  view.root.innerHTML = `
    ${pageHeader(t("Журнал", "Log"), t("Действия пользователей и история работы оборудования.", "User activity and device history."), `<button type="button" class="btn" id="log-export" aria-haspopup="menu" aria-expanded="false">${icon("download")}${esc(t("Скачать журнал", "Download log"))}${icon("chevron-down","icon icon-sm")}</button>
        ${state.user?.role === "admin" ? `<button class="btn btn-danger" data-act="clear">${icon("trash-2")}${esc(t("Очистить", "Clear"))}</button>` : ""}`)}

    <form class="collection-tools journal-filters">
        <select class="select" id="f-category" style="width:170px;max-width:100%">
          <option value="">${esc(t("Все категории", "All categories"))}</option>
          ${categories.map((value) => `<option value="${value}">${esc(labels[value] || value)}</option>`).join("")}
        </select>
        <select class="select" id="f-result" style="width:190px;max-width:100%;text-overflow:ellipsis" title="${esc(t("Любой результат", "Any result"))}">
          <option value="">${esc(t("Любой результат", "Any result"))}</option>
          <option value="ok">OK</option>
          <option value="warning">${esc(t("Предупреждение", "Warning"))}</option>
          <option value="cancelled">${esc(t("Отменено", "Cancelled"))}</option>
          <option value="error">${esc(t("Ошибка", "Error"))}</option>
        </select>
        <input class="input" id="f-target" placeholder="${esc(t("ID устройства или камеры", "Device or camera ID"))}" style="width:185px;max-width:100%">
        <input class="input" id="f-actor" placeholder="${esc(t("Пользователь", "User"))}" style="width:160px;max-width:100%">
        <div class="search" style="width:260px;max-width:100%;flex:1;min-width:180px">${icon("search")}
          <input class="input" id="f-q" placeholder="${esc(t("Поиск по действию", "Search action"))}">
        </div>
        <input class="input" type="date" aria-label="${esc(t("С даты", "From date"))}" id="f-from" style="width:150px;max-width:100%">
        <input class="input" type="date" aria-label="${esc(t("По дату", "Through date"))}" id="f-to" style="width:150px;max-width:100%">
        <button class="btn btn-sm" data-act="apply">${esc(t("Применить", "Apply"))}</button>
        <label class="row small" style="gap:7px"><input type="checkbox" id="f-group" checked>${esc(t("Объединять повторы", "Group repeated attempts"))}</label>
    </form>

    <div class="table-wrap">
      <table class="table responsive-table" role="table">
        <thead><tr>
          <th style="width:150px">${esc(t("Время", "Time"))}</th>
          <th style="width:150px">${esc(t("Кто", "Actor"))}</th>
          <th style="width:110px">${esc(t("Категория", "Category"))}</th>
          <th>${esc(t("Действие", "Action"))}</th>
          <th>${esc(t("Объект", "Target"))}</th>
          <th style="width:90px">${esc(t("Итог", "Result"))}</th>
        </tr></thead>
        <tbody id="log-body"><tr><td colspan="6"><div class="skeleton" style="height:80px"></div></td></tr></tbody>
      </table>
    </div>
    <div class="row" style="margin-top:14px">
      <span class="small dim" id="log-total"></span>
      <span class="spacer"></span>
      <button class="btn btn-sm" data-act="more">${esc(t("Показать ещё", "Show more"))}</button>
    </div>`;

  $(".journal-filters", view.root).onsubmit = event => { event.preventDefault(); view.limit = 100; load(); };
  view.root.querySelectorAll("[data-act]").forEach((button) => {
    const action = button.dataset.act;
    button.addEventListener("click", async () => {

      if (action === "more") { view.limit += 100; load(true); }
      if (action === "clear") {
        const confirmed = await confirmDialog({title:t("Очистить журнал?", "Clear the log?"),
          text:t("Все записи журнала будут удалены.", "All log entries will be deleted."),
          confirm:t("Очистить", "Clear"), cancel:t("Отмена","Cancel"), danger:true});
        if (!confirmed) return;
        try {
          const data = await api.post("/api/aurora/logs/clear");
          toast(`${t("Удалено записей", "Removed")}: ${data.removed}`, "ok");
          view.limit = 100;
          load();
        } catch (error) { toast(error.message, "error"); }
      }
    });
  });
  const download = $("#log-export", view.root);
  download.onclick = () => {
    const box = download.getBoundingClientRect();
    const items = [
      [t("По текущим фильтрам","Current filters"), String(new URLSearchParams(view.filters))],
      [t("Весь журнал","Full log"), ""],
      [t("Для диагностики","Diagnostic export"), "anonymized=1"],
    ].map(([label, query]) => ({label, action:() => {
      const link = document.createElement("a");
      link.href = "/api/aurora/logs/export" + (query ? "?" + query : "");
      link.download = "";
      link.click();
    }}));
    openMenu(box.left,box.bottom,items,download);
  };
}

async function load(append = false) {
  const filters = {
    category: $("#f-category", view.root).value,
    target: $("#f-target", view.root).value.trim(),
    result: $("#f-result", view.root).value,
    actor: $("#f-actor", view.root).value.trim(),
    q: $("#f-q", view.root).value.trim(),
    from: $("#f-from", view.root).value ? new Date(`${$("#f-from", view.root).value}T00:00:00`).toISOString() : "",
    to: $("#f-to", view.root).value ? new Date(`${$("#f-to", view.root).value}T23:59:59.999`).toISOString() : "",
  };
  view.filters = filters;
  try {
    const query = new URLSearchParams({ ...filters, group: $("#f-group", view.root).checked ? '1' : '0', limit: String(view.limit), offset: "0" });
    const data = await api.get(`/api/aurora/logs?${query}`);
    view.items = data.items;
    view.total = data.total;
    if (!view.destroyed) paintRows(append);
  } catch (error) {
    toast(error.message, "error");
  }
}

function paintRows() {
  const body = $("#log-body", view.root);
  $("#log-total", view.root).textContent = `${view.total} ${t("записей", "records")}`;
  if (!view.items.length) {
    body.innerHTML = `<tr><td colspan="6"><div class="empty" style="padding:36px"><span>${esc(t("Записей нет", "No records"))}</span></div></td></tr>`;
    return;
  }
  body.innerHTML = view.items.map((item) => `
    <tr>
      <td class="mono small journal-time" data-label="${esc(t("Время", "Time"))}">${esc(new Date(item.at).toLocaleString())}</td>
      <td data-label="${esc(t("Кто", "Actor"))}">${esc(item.actor)}</td>
      <td data-label="${esc(t("Категория", "Category"))}"><span class="badge">${esc(item.category)}</span></td>
      <td data-label="${esc(t("Действие", "Action"))}"><div class="strong" style="font-size:13px">${esc(item.action)} ${item.count>1 ? `<span class="badge">×${item.count}</span><small class="dim"> ${esc(new Date(item.first_at).toLocaleTimeString())} — ${esc(new Date(item.at).toLocaleTimeString())}</small>`:''}</div>
        ${item.detail ? `<details class="journal-details"><summary>${esc(t("Подробности", "Details"))}</summary><div>${esc(item.detail)}</div></details>` : ""}</td>
      <td class="small" data-label="${esc(t("Объект", "Target"))}">${esc(item.target || "—")}</td>
      <td data-label="${esc(t("Итог", "Result"))}"><span class="badge ${{ok:"ok",warning:"warn",error:"danger"}[item.result] || ""}">${esc({
        ok: t("Успех", "Success"), warning: t("Предупреждение", "Warning"), error: t("Ошибка", "Error"), cancelled: t("Отменено", "Cancelled"),
      }[item.result] || item.result)}</span></td>
    </tr>`).join("");
}
