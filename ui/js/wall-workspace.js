import { esc, icon } from "./ui.js";
import { t } from "./i18n.js";

function tool(action, glyph, label, extra = "") {
  return `<button type="button" class="icon-btn" data-act="${action}" aria-label="${esc(label)}" title="${esc(label)}" ${extra}>${icon(glyph)}</button>`;
}

function command(action, glyph, label, extra = "") {
  return `<button type="button" class="btn btn-sm ${action === "save-wall" ? "btn-primary" : ""}" data-act="${action}" ${extra}>${icon(glyph)}${esc(label)}</button>`;
}

export function wallWorkspace({wall,canEdit,autoSize,sourceMode,query,sourcesOpen}) {
  const sourceTabs = [["spaces",t("Пространства","Spaces")],["devices",t("Устройства","Devices")]]
    .map(([key,label]) => `<button type="button" data-mode="${key}" class="${key === sourceMode ? "is-active" : ""}" aria-pressed="${key === sourceMode}">${esc(label)}</button>`).join("");
  return `<section class="wall-page" aria-label="${esc(t("Видеостена","Video wall"))}">
    <header class="wall-toolbar">
      <div class="wall-identity">
        ${tool("sources","panel-left",t("Источники","Sources"),`aria-controls="wall-sources" aria-expanded="${sourcesOpen}"`)}
        <button type="button" class="title" data-act="wall-menu" aria-haspopup="menu" aria-expanded="false" title="${esc(t("Выбрать видеостену","Choose a video wall"))}">
          ${icon(wall.icon || "monitor","icon icon-sm")}<span class="truncate">${esc(wall.name)}</span>${icon("chevron-down","icon icon-sm")}
        </button>
        <span class="badge" data-save-state role="status"></span>
      </div>
      <div class="wall-commands">
        ${command("return-wall","rotate-ccw",t("Вернуть стену","Restore wall"),"hidden")}
        ${canEdit ? command("new-wall","plus",t("Новая","New")) : ""}
        <div class="layout-picker" data-layouts role="group" aria-label="${esc(t("Количество окон","Tile count"))}"></div>
        ${canEdit ? `<button type="button" class="btn btn-sm compact-layout" data-compact-layout aria-haspopup="menu" aria-expanded="false"></button>
          ${command("presets","layout-dashboard",t("Раскладки","Layouts"))}
          ${command("save-wall","check",t("Сохранить","Save"))}` : ""}
        ${tool("auto-size","scaling",t("Авторазмер","Auto size"),`aria-pressed="${autoSize}"`)}
        ${tool("fullscreen","maximize",t("Во весь экран","Fullscreen"))}
      </div>
    </header>
    <div class="wall-body">
      <aside class="sources ${sourcesOpen ? "" : "is-collapsed"}" data-sources id="wall-sources" aria-label="${esc(t("Источники","Sources"))}">
        <div class="sources-head"><div class="segmented" data-source-tabs>${sourceTabs}</div>
          <label class="search">${icon("search")}<input type="search" class="input input-sm" data-search value="${esc(query)}" aria-label="${esc(t("Поиск камер","Search cameras"))}" placeholder="${esc(t("Поиск камер","Search cameras"))}"></label>
          <button type="button" class="select aurora-select wall-source-filter" data-source-picker aria-haspopup="menu" aria-expanded="false"></button>
          <button type="button" class="wall-status-filter" data-status-picker aria-haspopup="menu" aria-expanded="false"></button>
        </div>
        <div class="sources-body" data-tree></div>
        <p class="sources-foot">${esc(t("Перетащите камеру в окно или выберите группу для просмотра.","Drop a camera into a tile or choose a group to view it."))}</p>
      </aside>
      <div class="wall-canvas" data-canvas>
        <div class="wall-drop-zone" data-drop-wall>${icon("layout-grid")}${esc(t("Открыть отдельно на видеостене","Open separately on the wall"))}</div>
        <div class="wall-grid" data-grid></div>
        <nav class="wall-pager" aria-label="${esc(t("Камеры видеостены","Wall cameras"))}" hidden>
          <button type="button" class="icon-btn sm" data-page="-1" aria-label="${esc(t("Предыдущие камеры","Previous cameras"))}">${icon("chevron-left")}</button>
          <span data-page-range role="status"></span>
          <button type="button" class="icon-btn sm" data-page="1" aria-label="${esc(t("Следующие камеры","Next cameras"))}">${icon("chevron-right")}</button>
        </nav>
      </div>
    </div></section>`;
}
