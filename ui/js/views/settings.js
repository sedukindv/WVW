import { pageHeader } from "../workspace.js";
import { bindTimezonePicker, timezonePicker, timezoneFormat } from "../timezones.js";
/* Настройки: общее, внешний вид, медиа, сеть, архив, резервирование, обновление, диагностика. */

import { renderUpdates } from "../update-panel.js";
import { api } from "../api.js";
import { formatBytes, formatUptime, t, languageOptions } from "../i18n.js";
import { applyAppearance, loadBootstrap, state, themeColors } from "../store.js";
import { $, $$, confirmDialog, esc, icon, toast } from "../ui.js";
import { brandImage } from "../branding.js";
import { iconChooser } from "./spaces.js";

const SECTIONS = [
  { id: "general", label: () => t("Общее", "General"), icon: "settings-2" },
  { id: "appearance", label: () => t("Внешний вид", "Appearance"), icon: "palette" },
  { id: "media", label: () => t("Медиасистема", "Media"), icon: "cpu" },
  { id: "network", label: () => t("Сеть", "Network"), icon: "globe" },
  { id: "archive", label: () => t("Архив", "Archive"), icon: "archive" },
  { id: "backup", label: () => t("Резервирование", "Backup"), icon: "database-backup" },
  { id: "update", label: () => t("Обновление", "Update"), icon: "refresh-cw" },
  { id: "diagnostics", label: () => t("Диагностика", "Diagnostics"), icon: "activity" },
];

const ACCENTS = ["#5b7cfa", "#8f6bff", "#0ea5a4", "#e0644a", "#d8a13a", "#3fbf7f", "#e0529c", "#3f8ef0"];

const view = { root: null, section: "general", settings: {}, system: null, tokenMode: "dark", destroyed: false };

export function render(container, ctx) {
  view.root = container;
  view.ctx = ctx;
  view.destroyed = false;
  const requested = ctx.query.section;
  view.section = SECTIONS.some((item) => item.id === requested) ? requested : "general";
  paintShell();
  loadAll();
  return { destroy() { restoreOperatorTheme(); view.destroyed = true; view.root = null; } };
}

function paintShell() {
  view.root.innerHTML = `
    ${pageHeader(t("Настройки", "Settings"), t("Оформление, сеть и обслуживание сервера.", "Appearance, network and server maintenance."))}
    <div class="settings-page">
      <aside class="settings-rail">
        <div class="search">${icon("search")}
          <input class="input input-sm" id="settings-search" placeholder="${esc(t("Поиск настроек", "Search settings"))}">
        </div>
        <select class="select settings-mobile-select" aria-label="${esc(t("Раздел настроек", "Settings section"))}">
          ${SECTIONS.map(item => `<option value="${item.id}" ${view.section === item.id ? "selected" : ""}>${esc(item.label())}</option>`).join("")}
        </select>
        ${SECTIONS.map((item) => `<button data-section="${item.id}" class="${view.section === item.id ? "is-active" : ""}">
          ${icon(item.icon)}<span>${esc(item.label())}</span></button>`).join("")}
      </aside>
      <section class="settings-content" id="settings-content">
        <div class="skeleton" style="height:120px"></div>
        <div class="skeleton" style="height:240px"></div>
      </section>
    </div>`;

  const picker = $(".settings-mobile-select", view.root);
  const selectSection = section => {
    view.section = section;
    picker.value = section;
    view.root.querySelectorAll("[data-section]").forEach(node => node.classList.toggle("is-active", node.dataset.section === section));
    history.replaceState(null, "", `#/settings?section=${section}`);
    paintSection();
  };
  view.root.querySelectorAll("[data-section]").forEach(button => button.addEventListener("click", () => selectSection(button.dataset.section)));
  picker.addEventListener("change", () => selectSection(picker.value));

  $("#settings-search", view.root)?.addEventListener("input", (event) => {
    const query = event.target.value.trim().toLowerCase();
    view.root.querySelectorAll("[data-section]").forEach((node) => {
      node.style.display = !query || node.textContent.toLowerCase().includes(query) ? "" : "none";
    });
    for (const option of picker.options) option.hidden = !option.selected && !option.textContent.toLowerCase().includes(query);
  });
}

async function loadAll() {
  try {
    const [settings, system] = await Promise.all([
      api.get("/api/aurora/settings"),
      api.get("/api/aurora/system").catch(() => null),
    ]);
    view.settings = settings.sections || {};
    view.system = system;
  } catch (error) {
    toast(error.message, "error");
  }
  if (!view.destroyed) paintSection();
}

function restoreOperatorTheme() {
  if (!view.previewActive) return;
  view.previewActive = false;
  applyAppearance();
}

function paintSection() {
  if (!view.root) return;
  restoreOperatorTheme();
  const holder = $("#settings-content", view.root);
  if (!holder) return;
  const builders = {
    general: sectionGeneral,
    appearance: sectionAppearance,
    media: sectionMedia,
    network: sectionNetwork,
    archive: sectionArchive,
    backup: sectionBackup,
    update: sectionUpdate,
    diagnostics: sectionDiagnostics,
  };
  holder.innerHTML = "";
  builders[view.section]?.(holder);
}

function head(title, text) {
  return `<div class="settings-section-head"><h2>${esc(title)}</h2><p>${esc(text)}</p></div>`;
}

async function save(section, payload, { rerender = true } = {}) {
  try {
    const data = await api.post(`/api/aurora/settings/${section}`, payload);
    view.settings[section] = data.settings;
    toast(t("Настройки сохранены", "Settings saved"), "ok");
    if (section === "branding" || section === "appearance" || section === "general") {
      await loadBootstrap();
      applyAppearance();
    }
    if (rerender) paintSection();
    return data.settings;
  } catch (error) {
    toast(error.message, "error");
    return null;
  }
}

/* ---------- Общее ---------- */

function sectionGeneral(holder) {
  const general = view.settings.general || {};
  const branding = state.boot?.branding || {};
  const system = view.system;
  holder.innerHTML = `
    ${head(t("Общее", "General"), t("Имя системы, версия, язык и состояние сервера.", "System name, version, language and server health."))}
    <div class="card">
      <div class="row" style="gap:16px;flex-wrap:wrap">
        <span class="brand-mark" style="width:52px;height:52px;border-radius:16px"><img src="${esc(branding.logo || "/aurora-assets/1.0.0/brand/wvw-logo.svg")}" alt=""></span>
        <div style="min-width:200px">
          <div class="card-title">${esc(branding.name || "WVW")}</div>
          <div class="small dim">${esc(branding.subtitle || "Web Video Workspace")}</div>
        </div>
        <span class="spacer"></span>
        <span class="badge mono">v${esc(state.boot?.version || "")}</span>
        <a class="badge" href="https://github.com/sedukindv" target="_blank" rel="noopener noreferrer">SedukinDV</a>
        <a class="btn btn-sm" href="https://github.com/sedukindv/WVW" target="_blank" rel="noopener noreferrer">${esc(t("Инструкция", "Documentation"))}</a>
      </div>
    </div>

    <div class="stat-grid">
      ${statCard(t("Процессор", "CPU"), `${system?.cpu ?? 0}%`, `${system?.cores ?? 0} ${t("ядер", "cores")}`, system?.cpu)}
      ${statCard(t("Память", "Memory"), `${system?.memory?.percent ?? 0}%`, `${formatBytes(system?.memory?.used || 0)} / ${formatBytes(system?.memory?.total || 0)}`, system?.memory?.percent)}
      ${statCard(t("Диск", "Disk"), `${system?.disk?.percent ?? 0}%`, `${formatBytes(system?.disk?.free || 0)} ${t("свободно", "free")}`, system?.disk?.percent)}
      ${statCard(t("Работает", "Uptime"), formatUptime(system?.uptime || 0), system?.platform || "")}
    </div>

    <div class="grid grid-2">
      <div class="card">
        <div class="card-head"><h3>${esc(t("Локаль и время", "Locale and time"))}</h3></div>
        <div class="form-grid">
          <div class="field"><label>${esc(t("Язык интерфейса", "Interface language"))}</label>
            <select class="select" id="g-language">
              ${languageOptions(general.language)}
            </select></div>
          <div class="field full">${timezonePicker("g-timezone", general.timezone)}
            <span class="hint" id="g-timezone-hint"></span></div>
          <div class="field"><label>${esc(t("Формат снимка", "Snapshot format"))}</label>
            <select class="select" id="g-snapshot">
              <option value="jpeg" ${general.snapshot_format !== "png" ? "selected" : ""}>JPEG</option>
              <option value="png" ${general.snapshot_format === "png" ? "selected" : ""}>PNG</option>
            </select></div>
          <div class="field"><label>${esc(t("Сеанс, часов", "Session, hours"))}</label>
            <input class="input" id="g-session" type="number" min="1" max="720" value="${general.session_hours || 168}"></div>
        </div>
        <div class="row" style="margin-top:16px"><span class="spacer"></span>
          <button class="btn btn-primary" data-save-general>${esc(t("Сохранить", "Save"))}</button></div>
      </div>

      <div class="card">
        <div class="card-head"><h3>${esc(t("Состояние служб", "Service health"))}</h3></div>
        <div class="list">
          ${serviceRow("FFmpeg", Boolean(state.boot?.features?.ffmpeg), t("Обработка потоков", "Stream processing"))}
          ${serviceRow("FFprobe", Boolean(state.boot?.features?.ffprobe), t("Проверка кодеков", "Codec checks"))}
          ${serviceRow(t("Индекс записи", "Recording index"), system?.database_ok === true, "SQLite · quick_check")}
          ${serviceRow(t("Медиа-воркеры", "Media workers"), system?.media?.available === true, `${system?.media?.running ?? 0} / ${system?.media?.limit ?? 0}`)}
        </div>
        ${state.user.role === "admin" ? `<div class="service-restart"><button type="button" class="btn" data-general-restart ${system?.bind?.restart_available ? "" : "disabled"}>${icon("rotate-ccw")}${esc(t("Перезапустить WVW", "Restart WVW"))}</button>
          ${system?.bind?.restart_available ? "" : `<small class="dim">${esc(t("Доступно при запуске WVW через менеджер службы.", "Available when WVW runs under a service manager."))}</small>`}</div>` : ""}
      </div>
    </div>`;

  $("[data-general-restart]", holder)?.addEventListener("click", async event => {
    const button = event.currentTarget;
    if (!await confirmDialog({title:t("Перезапустить WVW?", "Restart WVW?"),
      text:t("Служба временно прервёт воспроизведение и серверную запись.", "Playback and server recording will pause while the service restarts."),
      confirm:t("Перезапустить", "Restart")})) return;
    button.disabled = true;
    try {
      await api.post("/api/aurora/system/restart", {confirm:true});
      toast(t("Служба перезапускается…", "Service is restarting…"), "ok");
    } catch (error) { button.disabled = false; toast(error.message, "error"); }
  });
  const tzSelect = $("#g-timezone", holder);
  bindTimezonePicker(holder);
  const paintClock = () => {
    $("#g-timezone-hint", holder).textContent = timezoneFormat(state.user.language, tzSelect.value, { hour: "2-digit", minute: "2-digit" }).format(new Date());
  };
  tzSelect.addEventListener("change", paintClock);
  paintClock();
  $("[data-save-general]", holder).addEventListener("click", () => save("general", {
    language: $("#g-language", holder).value,
    timezone: tzSelect.value || "UTC",
    snapshot_format: $("#g-snapshot", holder).value,
    session_hours: Number($("#g-session", holder).value) || 168,
  }));
}

function statCard(title, value, detail = "", percent = null) {
  const tone = percent >= 90 ? "danger" : percent >= 70 ? "warn" : "";
  return `<div class="stat-card">
    <div class="k small dim">${esc(title)}</div>
    <div class="v" style="font-size:24px;font-weight:680;letter-spacing:-.03em">${esc(value)}</div>
    <div class="small dim" style="margin-top:2px">${esc(detail)}</div>
    ${percent === null ? "" : `<div class="meter ${tone}"><i style="width:${Math.min(100, percent)}%"></i></div>`}
  </div>`;
}

function serviceRow(name, ok, detail) {
  return `<div class="list-item">
    <span class="badge ${ok ? "ok" : "danger"}"><span class="dot"></span>${ok ? t("Работает", "Running") : t("Недоступно", "Unavailable")}</span>
    <div style="flex:1;min-width:0"><div class="strong" style="font-size:13.5px">${esc(name)}</div>
      <div class="small dim">${esc(detail)}</div></div>
  </div>`;
}

/* ---------- Внешний вид ---------- */

function sectionAppearance(holder) {
  const appearance = { ...(view.settings.appearance || {}) };
  const branding = state.boot?.branding || {};
  const mode = appearance.theme || "dark";
  holder.innerHTML = `
    ${head(t("Внешний вид", "Appearance"), t("Меню, тема, прозрачность и движение. Изменения видны сразу и сохраняются отдельно.", "Menu, theme, transparency and motion. Changes preview instantly and save separately."))}

    <div class="grid grid-2">
      <div class="card">
        <div class="card-head"><h3>${esc(t("Предпросмотр", "Preview"))}</h3></div>
        <div class="preview-frame" id="preview">
          <div class="mini">
            <div class="mini-nav"><b>WVW</b><i class="on">${esc(t("Просмотр", "Live"))}</i><i>${esc(t("Архив", "Archive"))}</i><i>${esc(t("Устройства", "Devices"))}</i><i>${esc(t("Настройки", "Settings"))}</i><small>${esc(t("Свернуть меню", "Collapse menu"))}</small></div>
            <div class="mini-work"><div class="mini-top"><strong>${esc(t("Рабочая область", "Workspace"))}</strong>${icon("sun")}</div><div class="mini-body"><div class="mini-tile">${icon("cctv")}<span>${esc(t("Главный вход", "Main entrance"))}</span></div><div class="mini-tile">${icon("camera")}<span>${esc(t("Офис", "Office"))}</span></div></div><div class="mini-stats"><button class="btn btn-primary btn-sm" type="button" data-preview-save>${esc(t("Сохранить", "Save"))}</button><span class="badge ok">${esc(t("Готово", "Ready"))}</span></div></div>
          </div>
        </div>
        <p class="small dim" style="margin-top:10px">${esc(t("Положение меню и тема применяются и к рабочему интерфейсу.", "Menu position and theme apply to the workspace too."))}</p>
      </div>

      <div class="card">
        <div class="card-head"><h3>${esc(t("Тема", "Theme"))}</h3></div>
        <div class="segmented" id="a-theme" style="width:100%">
          ${[["dark", t("Тёмная", "Dark")], ["light", t("Светлая", "Light")], ["auto", t("Авто", "Auto")]].map(([value, label]) =>
            `<button data-mode="${value}" class="${mode === value ? "is-active" : ""}" style="flex:1">${esc(label)}</button>`).join("")}
        </div>
        <div class="divider"></div>
        <div class="field-label" style="margin-bottom:8px">${esc(t("Положение меню", "Menu position"))}</div>
        <div class="nav-position-picker" id="a-nav">
          ${[["left", "panel-left"], ["top", "panel-top"], ["right", "panel-right"], ["bottom", "panel-bottom"]].map(([value, label]) =>
            `<button data-nav="${value}" class="${appearance.nav_position === value ? "is-active" : ""}">
              ${navPreview(value)}
              <small>${esc(labelText(value))}</small>
            </button>`).join("")}
        </div>
        <div class="divider"></div>
        ${switchRowHtml("a-collapsed", t("Свёрнутое меню", "Collapsed menu"), t("Оставить только значки", "Icons only"), appearance.nav_collapsed)}
        ${switchRowHtml("a-motion", t("Анимации", "Animations"), t("Плавные переходы и появление", "Smooth transitions"), appearance.motion !== false)}
        ${switchRowHtml("a-transparency", t("Прозрачность", "Transparency"), t("Стеклянные панели и размытие", "Glass panels and blur"), appearance.transparency !== false)}
      </div>
    </div>

    <div class="grid grid-2">
      <div class="card">
        <div class="card-head"><h3>${esc(t("Форма", "Shape"))}</h3></div>
        <div class="form-grid">
          <div class="field"><label>${esc(t("Плотность", "Density"))}</label>
            <div class="segmented" id="a-density" style="width:100%">
              <button data-density="comfortable" class="${appearance.density !== "compact" ? "is-active" : ""}" style="flex:1">${esc(t("Комфортная", "Comfortable"))}</button>
              <button data-density="compact" class="${appearance.density === "compact" ? "is-active" : ""}" style="flex:1">${esc(t("Компактная", "Compact"))}</button>
            </div></div>
          <div class="field"><label>${esc(t("Радиус, px", "Radius, px"))}</label>
            <input class="input" id="a-radius" type="number" min="8" max="32" value="${appearance.radius ?? 22}"></div>
          <div class="field full"><label>${esc(t("Зазор видеостены, px", "Wall gap, px"))}</label>
            <input class="input" id="a-gap" type="number" min="0" max="24" value="${appearance.wall_gap ?? 10}"></div>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h3>${esc(t("Бренд", "Brand"))}</h3></div>
        <div class="form-grid">
          <div class="field"><label>${esc(t("Название", "Name"))}</label>
            <input class="input" id="a-name" value="${esc(branding.name || "WVW")}" maxlength="40"></div>
          <div class="field"><label>${esc(t("Подпись", "Subtitle"))}</label>
            <input class="input" id="a-subtitle" value="${esc(branding.subtitle || "")}" maxlength="80"></div>
          <div class="field full"><label>${esc(t("Акцентный цвет", "Accent color"))}</label>
            <div class="swatches" id="a-accents">
              ${ACCENTS.map((color) => `<button data-accent="${color}" class="${branding.accent === color ? "is-active" : ""}" style="background:${color};color:${color}" aria-label="${esc(t("Акцент", "Accent"))} ${color}"></button>`).join("")}
              <label class="color-swatch" style="--swatch:${esc(branding.accent || "#5b7cfa")}"><input type="color" aria-label="${esc(t("Произвольный акцентный цвет", "Custom accent color"))}" id="a-accent" value="${esc(branding.accent || "#5b7cfa")}"></label>
            </div></div>
          <div class="field full"><label>${esc(t("Логотип", "Logo"))}</label>
            <div class="row brand-controls">
              <span class="avatar" style="width:44px;height:44px;border-radius:12px"><img src="${esc(branding.logo || "/aurora-assets/1.0.0/brand/wvw-logo.svg")}" alt="" id="a-logo-preview"></span>
              <label class="btn btn-sm" style="cursor:pointer">${icon("upload")}${esc(t("Загрузить", "Upload"))}
                <input type="file" id="a-logo" accept="image/png,image/jpeg,image/webp" class="hidden"></label>
              <button class="btn btn-sm" data-brand-icon="logo">${icon("shapes")}${esc(t("Из библиотеки","From library"))}</button>
              <button class="btn btn-sm btn-ghost" data-logo-reset>${esc(t("Сбросить", "Reset"))}</button>
            </div></div>
          <div class="field full"><label>${esc(t("Значок вкладки (favicon)", "Tab icon (favicon)"))}</label>
            <div class="row brand-controls">
              <span class="avatar" style="width:36px;height:36px;border-radius:9px"><img src="${esc(branding.favicon || "/aurora-assets/1.0.0/brand/wvw-favicon.svg")}" alt="" id="a-favicon-preview"></span>
              <label class="btn btn-sm" style="cursor:pointer">${icon("upload")}${esc(t("Загрузить", "Upload"))}
                <input type="file" id="a-favicon" accept="image/png,image/jpeg,image/webp" class="hidden"></label>
              <button class="btn btn-sm" data-brand-icon="favicon">${icon("shapes")}${esc(t("Из библиотеки","From library"))}</button>
              <button class="btn btn-sm btn-ghost" data-favicon-reset>${esc(t("Сбросить", "Reset"))}</button>
            </div></div>
        </div>
      </div>
    </div>

    <details class="card disclosure">
      <summary style="cursor:pointer;font-weight:600;font-size:14.5px">${esc(t("Расширенная кастомизация", "Advanced customization"))}</summary>
      <p class="small dim" style="margin:8px 0 14px">${esc(t("Изменяйте цвета отдельно для светлой и тёмной темы. Крестик возвращает цвет по умолчанию.", "Adjust colors for each theme. Use the reset button to restore a default."))}</p>
      <div class="segmented" id="token-mode" style="margin-bottom:14px">
        <button data-token-mode="dark" class="${view.tokenMode === "dark" ? "is-active" : ""}">${esc(t("Тёмная", "Dark"))}</button>
        <button data-token-mode="light" class="${view.tokenMode === "light" ? "is-active" : ""}">${esc(t("Светлая", "Light"))}</button>
      </div>
      <div class="token-grid" id="token-grid"></div>
      <div class="row" style="margin-top:12px">
        <span class="spacer"></span>
        <button class="btn btn-sm btn-ghost" data-tokens-reset>${icon("rotate-ccw")}${esc(t("Сбросить тему", "Reset theme"))}</button>
      </div>
    </details>

    <div class="row" style="justify-content:flex-end;gap:10px">
      <button class="btn" data-reset-appearance>${icon("rotate-ccw")}${esc(t("Сбросить оформление", "Reset appearance"))}</button>
      <button class="btn btn-primary" data-save-appearance>${esc(t("Сохранить оформление", "Save appearance"))}</button>
    </div>`;

  let draft = {
    theme: mode,
    nav_position: appearance.nav_position || "left",
    nav_collapsed: Boolean(appearance.nav_collapsed),
    motion: appearance.motion !== false,
    transparency: appearance.transparency !== false,
    density: appearance.density || "comfortable",
    radius: appearance.radius ?? 22,
    wall_gap: appearance.wall_gap ?? 10,
    nav_auto_collapse: appearance.nav_auto_collapse !== false,
    light: { ...(appearance.light || {}) },
    dark: { ...(appearance.dark || {}) },
  };
  let brandDraft = { name: branding.name || "WVW", subtitle: branding.subtitle || "", accent: branding.accent || "#5b7cfa", icon_color: branding.icon_color || "#8794ab", logo: branding.logo || "",favicon:branding.favicon || "",logo_icon:branding.logo_icon || "",favicon_icon:branding.favicon_icon || "" };

  const applyPreview = (previewMode = draft.theme) => {
    view.previewActive = true;
    applyAppearance(previewMode, {appearance:draft, branding:brandDraft});
    const mini = holder.querySelector(".mini");
    if (mini) {
      const nav = draft.nav_position;
      mini.style.gridTemplateColumns = nav === "left" ? "92px 1fr" : nav === "right" ? "1fr 92px" : "1fr";
      mini.style.gridTemplateRows = nav === "top" || nav === "bottom" ? "auto 1fr" : "1fr";
      const navEl = mini.querySelector(".mini-nav");
      navEl.style.order = nav === "right" || nav === "bottom" ? "2" : "0";
      navEl.style.borderRight = nav === "left" ? "1px solid var(--border)" : "0";
      navEl.style.borderLeft = nav === "right" ? "1px solid var(--border)" : "0";
      navEl.style.borderBottom = nav === "top" ? "1px solid var(--border)" : "0";
      navEl.style.borderTop = nav === "bottom" ? "1px solid var(--border)" : "0";
      navEl.style.flexDirection = nav === "top" || nav === "bottom" ? "row" : "column";
      navEl.style.padding = nav === "top" || nav === "bottom" ? "2px 4px" : "8px 6px";
      navEl.style.height = "auto";
      navEl.style.minHeight = nav === "top" || nav === "bottom" ? "30px" : "0";
    }
  };

  holder.querySelectorAll("[data-mode]").forEach((button) =>
    button.addEventListener("click", () => {
      draft.theme = button.dataset.mode;
      holder.querySelectorAll("[data-mode]").forEach((node) => node.classList.toggle("is-active", node === button));
      document.documentElement.dataset.theme = draft.theme === "auto" ? (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") : draft.theme;
      applyPreview();
    }));
  holder.querySelectorAll("[data-nav]").forEach((button) =>
    button.addEventListener("click", () => {
      draft.nav_position = button.dataset.nav;
      holder.querySelectorAll("[data-nav]").forEach((node) => node.classList.toggle("is-active", node === button));
      applyPreview();
    }));
  holder.querySelectorAll("[data-density]").forEach((button) =>
    button.addEventListener("click", () => {
      draft.density = button.dataset.density;
      holder.querySelectorAll("[data-density]").forEach((node) => node.classList.toggle("is-active", node === button));
      applyPreview();
    }));
  holder.querySelectorAll("[data-switch]").forEach((button) =>
    button.addEventListener("click", () => {
      const next = button.getAttribute("aria-checked") !== "true";
      button.setAttribute("aria-checked", String(next));
      const key = button.dataset.switch.replace("a-", "");
      if (key === "collapsed") draft.nav_collapsed = next;
      if (key === "motion") draft.motion = next;
      if (key === "transparency") draft.transparency = next;
      applyPreview();
    }));
  holder.querySelector("#a-radius").addEventListener("input", (event) => {
    draft.radius = Number(event.target.value) || 22;
    document.documentElement.style.setProperty("--radius-lg", `${draft.radius}px`);
  });
  holder.querySelector("#a-gap").addEventListener("input", (event) => {
    draft.wall_gap = Number(event.target.value) || 0;
    document.documentElement.style.setProperty("--wall-gap", `${draft.wall_gap}px`);
  });
  const customAccent = holder.querySelector("#a-accent");
  const changeAccent = color => {
    brandDraft.accent = customAccent.value = color;
    customAccent.parentElement.style.setProperty("--swatch", color);
    holder.querySelectorAll("[data-accent]").forEach(node => node.classList.toggle("is-active", node.dataset.accent === color));
    applyPreview();
    paintTokens();
  };
  holder.querySelectorAll("[data-accent]").forEach(button => button.onclick = () => changeAccent(button.dataset.accent));
  customAccent.oninput = () => changeAccent(customAccent.value);
  ["a-name", "a-subtitle"].forEach((id) =>
    holder.querySelector(`#${id}`).addEventListener("input", (event) => {
      brandDraft[id === "a-name" ? "name" : "subtitle"] = event.target.value;
      applyPreview();
    }));
  holder.querySelector("#a-logo").addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const dataUrl = await resize(file, 256);
      const data = await api.post("/api/aurora/images", { data_url: dataUrl });
      brandDraft.logo = data.url;
      brandDraft.logo_icon = "";
      holder.querySelector("#a-logo-preview").src = data.url;
      applyPreview();
    } catch (error) {
      toast(error.message, "error");
    }
  });
  holder.querySelector("[data-logo-reset]")?.addEventListener("click", () => {
    brandDraft.logo = "";
    brandDraft.logo_icon = "";
    holder.querySelector("#a-logo-preview").src = "/aurora-assets/1.0.0/brand/wvw-logo.svg";
    applyPreview();
  });
  holder.querySelector("#a-favicon").addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const dataUrl = await resize(file, 64);
      const data = await api.post("/api/aurora/images", { data_url: dataUrl });
      brandDraft.favicon = data.url;
      brandDraft.favicon_icon = "";
      holder.querySelector("#a-favicon-preview").src = data.url;
      applyPreview();
    } catch (error) {
      toast(error.message, "error");
    }
  });
  holder.querySelector("[data-favicon-reset]")?.addEventListener("click", () => {
    brandDraft.favicon = "";
    brandDraft.favicon_icon = "";
    holder.querySelector("#a-favicon-preview").src = "/aurora-assets/1.0.0/brand/wvw-favicon.svg";
    applyPreview();
  });

  holder.querySelectorAll("[data-brand-icon]").forEach(button=>button.onclick=()=>{
    const kind=button.dataset.brandIcon;
    iconChooser(brandDraft[`${kind}_icon`] || "camera",picked=>{
      brandDraft[`${kind}_icon`]=picked;brandDraft[kind]="";
      holder.querySelector(`#a-${kind}-preview`).src=brandImage(brandDraft,kind);
      applyPreview();
    });
  });
  holder.querySelector("#a-logo-preview").src=brandImage(brandDraft,"logo");
  holder.querySelector("#a-favicon-preview").src=brandImage(brandDraft,"favicon");

  const tokens = [
    ["bg", t("Фон", "Background")],
    ["bg-2", t("Фон панелей", "Panel background")],
    ["surface", t("Поверхности", "Surfaces")],
    ["surface-2", t("Поверхности (активные)", "Surfaces (active)")],
    ["surface-hover", t("Наведение", "Hover")],
    ["text", t("Текст", "Text")],
    ["text-2", t("Вторичный текст", "Secondary text")],
    ["text-3", t("Приглушённый текст", "Muted text")],
    ["border", t("Границы", "Borders")],
    ["border-strong", t("Границы полей", "Field borders")],
    ["scrollbar-thumb", t("Ползунок прокрутки", "Scrollbar thumb")],
    ["accent", t("Акцент", "Accent")],
    ["on-accent", t("Текст на акценте", "Text on accent")],
    ["icon-color", t("Значки", "Icons")],
    ["ok", t("Успех", "Success")],
    ["warn", t("Внимание", "Warning")],
    ["danger", t("Опасность", "Danger")],
    ["info", t("Информация", "Info")],
    ["wall-bg", t("Фон видеостены", "Wall background")],
  ];
  const paintTokens = () => {
    const grid = holder.querySelector("#token-grid");
    const theme = view.tokenMode;
    const colors = themeColors(theme, draft[theme], brandDraft, tokens.map(([key]) => key));
    grid.innerHTML = tokens.map(([key, label]) => {
      const value = colors[key];
      return `<div class="token-row">
        <span class="color-swatch" style="--swatch:${esc(value)}">
          <input type="color" aria-label="${esc(label)}" data-token="${key}" value="${esc(value)}">
        </span>
        <span class="label">${esc(label)}<small data-token-value>${esc(value.toUpperCase())}</small></span>
        <button class="icon-btn sm" data-token-clear="${key}" title="${esc(t("Сбросить", "Reset") + " · " + label)}" ${draft[theme]?.[key] ? "" : "disabled"}>${icon("x")}</button>
      </div>`;
    }).join("");
    grid.querySelectorAll("[data-token]").forEach((input) =>
      input.addEventListener("input", () => {
        draft[view.tokenMode] = { ...(draft[view.tokenMode] || {}), [input.dataset.token]: input.value };
        input.parentElement.style.setProperty("--swatch", input.value);
        const row = input.closest(".token-row");
        row.querySelector("[data-token-value]").textContent = input.value.toUpperCase();
        row.querySelector("[data-token-clear]").disabled = false;
        applyPreview(view.tokenMode);
      }));
    grid.querySelectorAll("[data-token-clear]").forEach((button) =>
      button.addEventListener("click", () => {
        const next = { ...(draft[view.tokenMode] || {}) };
        delete next[button.dataset.tokenClear];
        draft[view.tokenMode] = next;
        applyPreview(view.tokenMode);
        paintTokens();
      }));
  };
  paintTokens();
  holder.querySelectorAll("[data-token-mode]").forEach((button) =>
    button.addEventListener("click", () => {
      view.tokenMode = button.dataset.tokenMode;
      holder.querySelectorAll("[data-token-mode]").forEach((node) => node.classList.toggle("is-active", node === button));
      paintTokens();
      applyPreview(view.tokenMode);
    }));
  holder.querySelector("[data-tokens-reset]").addEventListener("click", () => {
    draft[view.tokenMode] = {};
    applyPreview(view.tokenMode);
    paintTokens();
    toast(t("Тема сброшена к стандартной", "Theme reset to defaults"), "ok");
  });

  // проверка контраста: текст не должен сливаться с фоном
  const contrast = (a, b) => {
    const lum = (hex) => {
      const value = hex.replace("#", "");
      const full = value.length === 3 ? value.split("").map((ch) => ch + ch).join("") : value;
      const [r, g, bl] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255);
      const channel = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(bl);
    };
    const l1 = lum(a);
    const l2 = lum(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  const checkContrast = (mode) => {
    const values = draft[mode] || {};
    if (values.text && values.bg && contrast(values.text, values.bg) < 2.2) {
      return t("Текст почти неразличим на фоне — проверьте пару «Текст»/«Фон»", "Text is nearly invisible against the background — check the Text/Background pair");
    }
    if (values.text && values["surface-2"] && contrast(values.text, values["surface-2"]) < 2.2) {
      return t("Текст почти неразличим на поверхностях", "Text is nearly invisible on surfaces");
    }
    return "";
  };

  holder.querySelector("[data-save-appearance]").addEventListener("click", async () => {
    const warning = checkContrast("dark") || checkContrast("light");
    if (warning) {
      toast(warning, "warn");
    }
    if (!await save("appearance", draft, { rerender: false })) return;
    if (!await save("branding", { ...brandDraft }, { rerender: false })) return;
    await loadBootstrap();
    applyAppearance();
    toast(t("Оформление сохранено", "Appearance saved"), "ok");
  });
  holder.querySelector("[data-reset-appearance]").addEventListener("click", async () => {
    const ok = await confirmDialog({
      title: t("Сбросить оформление?", "Reset appearance?"),
      text: t("Вернутся стандартные цвета, меню слева и комфортная плотность.", "Default colors, left menu and comfortable density return."),
      confirm: t("Сбросить", "Reset"),
      danger: true,
    });
    if (!ok) return;
    await save("appearance", {
      theme: "dark", nav_position: "left", nav_collapsed: false, motion: true, transparency: true,
      density: "comfortable", radius: 22, wall_gap: 10, light: {}, dark: {},
    });
  });
  holder.querySelector("[data-preview-save]").onclick = () => holder.querySelector("[data-save-appearance]").click();
  bindThemeLibrary(holder, draft, brandDraft);
  applyPreview(state.user?.theme || draft.theme);
}

function labelText(value) {
  return { left: t("Слева", "Left"), right: t("Справа", "Right"), top: t("Сверху", "Top"), bottom: t("Снизу", "Bottom") }[value] || value;
}

function navPreview(position) {
  const map = {
    left: `<span style="position:absolute;left:2px;top:2px;bottom:2px;width:9px;border-radius:2px;background:var(--accent)"></span><span style="position:absolute;left:14px;top:2px;right:2px;bottom:2px;border-radius:2px;background:var(--surface-2)"></span>`,
    right: `<span style="position:absolute;right:2px;top:2px;bottom:2px;width:9px;border-radius:2px;background:var(--accent)"></span><span style="position:absolute;left:2px;top:2px;right:14px;bottom:2px;border-radius:2px;background:var(--surface-2)"></span>`,
    top: `<span style="position:absolute;left:2px;top:2px;right:2px;height:9px;border-radius:2px;background:var(--accent)"></span><span style="position:absolute;left:2px;top:14px;right:2px;bottom:2px;border-radius:2px;background:var(--surface-2)"></span>`,
    bottom: `<span style="position:absolute;left:2px;bottom:2px;right:2px;height:9px;border-radius:2px;background:var(--accent)"></span><span style="position:absolute;left:2px;top:2px;right:2px;bottom:14px;border-radius:2px;background:var(--surface-2)"></span>`,
  };
  return `<span class="mini-layout" style="position:relative;padding:0">${map[position]}</span>`;
}

function switchRowHtml(name, title, hint, checked) {
  return `<div class="switch-row">
    <div class="text"><strong>${esc(title)}</strong><span>${esc(hint)}</span></div>
    <button type="button" class="switch" role="switch" aria-label="${esc(title)}" aria-checked="${checked ? "true" : "false"}" data-switch="${name}"></button>
  </div>`;
}

function resize(file, size) {
  return new Promise((resolve, reject) => {
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) {
      reject(new Error(t("Поддерживаются PNG, JPEG и WebP", "PNG, JPEG and WebP are supported")));
      return;
    }
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      const context = canvas.getContext("2d");
      const scale = Math.max(size / image.width, size / image.height);
      context.drawImage(image, (size - image.width * scale) / 2, (size - image.height * scale) / 2, image.width * scale, image.height * scale);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL("image/png"));
    };
    image.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Не удалось прочитать изображение")); };
    image.src = url;
  });
}

/* ---------- Медиасистема ---------- */

function sectionMedia(holder) {
  const media = { ...(view.settings.media || {}) };
  const profiles = [
    ["eco", t("Экономичный", "Economy"), "4 / 1", "1"],
    ["balanced", t("Сбалансированный", "Balanced"), "16 / 4", "2"],
    ["performance", t("Производительный", "Performance"), "64 / 8", "8"],
    ["custom", t("Свой", "Custom"), "—", "—"],
  ];
  holder.innerHTML = `
    ${head(t("Медиасистема", "Media"), t("Профиль нагрузки определяет число потоков, потоки FFmpeg и буферизацию. Изменения применяются к новым воркерам; лимит локального архива — после перезапуска.", "The load profile sets stream limits, FFmpeg threads and buffering. Changes apply to new workers; restart to apply the local archive limit."))}
    <div class="media-profiles">
      ${profiles.map(([id, label, limits, threads]) => `
        <button class="choice ${media.profile === id ? "is-active" : ""}" data-profile="${id}" style="flex-direction:column;align-items:flex-start">
          <span class="glyph">${icon(id === "eco" ? "leaf" : id === "performance" ? "zap" : id === "custom" ? "sliders-horizontal" : "gauge")}</span>
          <strong>${esc(label)}</strong>
          <span>${esc(t("Live / запись", "Live / recording"))}: ${esc(limits)} · ${esc(t("потоки", "threads"))}: ${esc(threads)}</span>
        </button>`).join("")}
    </div>
    <div class="grid grid-2">
      <div class="card">
        <div class="card-head"><h3>${esc(t("Параметры", "Parameters"))}</h3></div>
        <div class="form-grid">
          <div class="field"><label>${esc(t("Одновременных Live", "Concurrent Live"))}</label>
            <input class="input" id="m-live" type="number" min="1" max="128" value="${media.max_live ?? 16}"></div>
          <div class="field"><label>${esc(t("Потоков записи", "Recording streams"))}</label>
            <input class="input" id="m-record" type="number" min="0" max="64" value="${media.max_record ?? 8}"></div>
          <div class="field"><label>${esc(t("Потоки FFmpeg", "FFmpeg threads"))}</label>
            <input class="input" id="m-threads" type="number" min="0" max="32" value="${media.threads ?? 2}"></div>
          <div class="field"><label>${esc(t("Сеансов архива", "Archive sessions"))}</label>
            <input class="input" id="m-archive" type="number" min="1" max="16" value="${media.max_archive ?? 4}"></div>
          <div class="field"><label>${esc(t("Буфер, МБ", "Buffer, MB"))}</label>
            <input class="input" id="m-buffer" type="number" min="2" max="128" value="${media.buffer_mb ?? 16}"></div>
          <div class="field"><label>${esc(t("Аппаратное кодирование", "Hardware encoding"))}</label>
            <select class="select" id="m-accelerator">${[["cpu","CPU"],["auto",t("Авто", "Auto")],["nvenc","NVIDIA NVENC"],["qsv","Intel QSV"]].map(([value,label])=>`<option value="${value}" ${media.accelerator===value ? "selected" : ""}>${esc(label)}</option>`).join("")}</select>
            <span class="hint" data-encoders>${esc(t("Проверяем кодировщики…", "Checking encoders…"))}</span></div>
          <div class="field"><label>${esc(t("Предел CPU, % (0 — без ограничения)", "CPU limit, % (0 disables)"))}</label><input class="input" id="m-cpu" type="number" min="0" max="100" value="${media.cpu_limit || 0}"></div>
          <div class="field"><label>${esc(t("Предел RAM, % (0 — без ограничения)", "RAM limit, % (0 disables)"))}</label><input class="input" id="m-ram" type="number" min="0" max="100" value="${media.ram_limit || 0}"></div>
          <div class="field"><label>${esc(t("HEVC", "HEVC"))}</label>
            <select class="select" id="m-hevc">
              ${[["auto", t("Авто", "Auto")], ["off", t("Выключено", "Off")]]
                .map(([value, label]) => `<option value="${value}" ${media.hevc === value ? "selected" : ""}>${esc(label)}</option>`).join("")}
            </select></div>
        </div>
        <div class="row" style="margin-top:16px"><span class="spacer"></span>
          <button class="btn btn-primary" data-save-media>${esc(t("Применить", "Apply"))}</button></div>
      </div>

      <div class="card">
        <div class="card-head"><h3>${esc(t("Кодеки", "Codecs"))}</h3></div>
        <div class="list">
          <div class="list-item"><div style="flex:1"><div class="strong" style="font-size:13.5px">H.264</div>
            <div class="small dim">${esc(t("Копирование потока без перекодирования, MPEG-TS/HLS.", "Stream copy without transcoding, MPEG-TS/HLS."))}</div></div>
            <span class="badge ok">${esc(t("основной", "primary"))}</span></div>
          <div class="list-item"><div style="flex:1"><div class="strong" style="font-size:13.5px">HEVC / H.265</div>
            <div class="small dim">${esc(t("Автоматическое определение возможностей браузера; без принудительного режима декодирования.", "Automatic browser capability detection; no forced decoding mode."))}</div></div>
            <span class="badge warn">${esc(t("по профилю", "profile"))}</span></div>
          <div class="list-item"><div style="flex:1"><div class="strong" style="font-size:13.5px">MJPEG</div>
            <div class="small dim">${esc(t("Снимки и предпросмотр без видео.", "Snapshots and previews without video."))}</div></div>
            <span class="badge">${esc(t("снимок", "snapshot"))}</span></div>
        </div>
        <div class="banner" style="margin-top:14px">${icon("info")}<div>${esc(t(
          "Кодек не ограничивает добавление камеры. Если браузер не декодирует поток, WVW сообщит причину, но камера останется в системе.",
          "Codec never blocks adding a camera. If the browser cannot decode the stream, WVW explains why, but the camera stays.",
        ))}</div></div>
      </div>
    </div>`;

  holder.querySelectorAll("[data-profile]").forEach((button) =>
    button.addEventListener("click", () => {
      const value = button.dataset.profile;
      const presets = {
        eco: { max_live: 4, max_record: 1, threads: 1, buffer_mb: 8 },
        balanced: { max_live: 16, max_record: 4, threads: 2, buffer_mb: 16 },
        performance: { max_live: 64, max_record: 8, threads: 8, buffer_mb: 64 },
        custom: {},
      }[value];
      view.settings.media = { ...(view.settings.media || {}), profile: value, ...presets };
      paintSection();
    }));

  // ручное изменение любого параметра переводит профиль в «Свой»
  const markCustom = () => {
    if (view.settings.media?.profile !== "custom") {
      view.settings.media = { ...(view.settings.media || {}), profile: "custom" };
      holder.querySelectorAll("[data-profile]").forEach((node) => node.classList.toggle("is-active", node.dataset.profile === "custom"));
    }
  };
  ["m-live", "m-record", "m-threads", "m-archive", "m-buffer", "m-cpu", "m-ram"].forEach((id) =>
    holder.querySelector(`#${id}`).addEventListener("input", markCustom));
  holder.querySelector("#m-hevc").addEventListener("change", markCustom);
  holder.querySelector("#m-accelerator").addEventListener("change", markCustom);
  api.get("/api/aurora/system/encoders").then(data=>{
    if(!holder.isConnected)return;
    holder.querySelector("[data-encoders]").textContent=t("Подтверждены", "Verified")+" · "+data.encoders.join(", ");
  }).catch(error=>{if(holder.isConnected)holder.querySelector("[data-encoders]").textContent=error.message;});

  $("[data-save-media]", holder).addEventListener("click", () => save("media", {
    profile: view.settings.media?.profile || "balanced",
    max_live: Number($("#m-live", holder).value) || 16,
    max_record: Number($("#m-record", holder).value),
    threads: Number($("#m-threads", holder).value),
    max_archive: Number($("#m-archive", holder).value) || 4,
    buffer_mb: Number($("#m-buffer", holder).value) || 16,
    hevc: $("#m-hevc", holder).value,
    accelerator: $("#m-accelerator", holder).value,
    cpu_limit: Number($("#m-cpu", holder).value),
    ram_limit: Number($("#m-ram", holder).value),
  }));
}

/* ---------- Сеть ---------- */

function bindThemeLibrary(holder, draft, branding) {
  holder.querySelector(".settings-section-head").insertAdjacentHTML("afterend", `<div class="card"><div class="card-head"><h3>${esc(t("Мои темы", "Saved themes"))}</h3></div>
    <div class="row" style="flex-wrap:wrap"><input class="input" style="flex:1;min-width:140px" maxlength="60" data-theme-name placeholder="${esc(t("Название темы", "Theme name"))}">
      <button class="btn" data-store-theme>${icon("plus")}${esc(t("Сохранить тему", "Save theme"))}</button></div><div data-theme-library style="margin-top:12px"></div></div>`);
  const library = holder.querySelector("[data-theme-library]");
  const render = async () => {
    try {
      const data = await api.get("/api/aurora/themes");
      if (!holder.isConnected) return;
      library.innerHTML = data.items.map(item => `<div class="grant-row"><span>${esc(item.name)}</span>
        <button class="btn btn-sm" data-apply-theme="${esc(item.id)}">${esc(t("Применить", "Apply"))}</button>
        <button class="icon-btn sm" title="${esc(t("Удалить тему", "Delete theme"))}" data-delete-theme="${esc(item.id)}">${icon("trash-2")}</button></div>`).join("");
    } catch (error) { if (holder.isConnected) library.textContent = error.message; }
  };
  holder.querySelector("[data-store-theme]").onclick = async event => {
    const name = holder.querySelector("[data-theme-name]").value.trim();
    if (!name) { toast(t("Назовите тему", "Enter a theme name"), "warn"); return; }
    event.currentTarget.disabled = true;
    try {
      await api.post("/api/aurora/themes", { name,
        appearance: { light: draft.light, dark: draft.dark },
        branding: { accent: branding.accent, icon_color: branding.icon_color },
      });
      holder.querySelector("[data-theme-name]").value = "";
      await render();
    } catch (error) { toast(error.message, "error"); }
    finally { if (holder.isConnected) holder.querySelector("[data-store-theme]").disabled = false; }
  };
  library.onclick = async event => {
    const apply = event.target.closest("[data-apply-theme]");
    const remove = event.target.closest("[data-delete-theme]");
    try {
      if (apply) {
        await api.post("/api/aurora/themes/" + apply.dataset.applyTheme + "/apply");
        await loadBootstrap();
        applyAppearance();
        await loadAll();
      }
      if (remove) {
        const confirmed = await confirmDialog({
          title: t("Удалить сохранённую тему?", "Delete saved theme?"),
          text: t("Текущая палитра останется применённой.", "The current palette remains applied."),
          danger: true,
        });
        if (confirmed) { await api.del("/api/aurora/themes/" + remove.dataset.deleteTheme); await render(); }
      }
    } catch (error) { toast(error.message, "error"); }
  };
  render();
}

function sectionNetwork(holder) {
  const network = view.settings.network || {};
  const currentBind = view.system?.bind || {};
  const bindMode = ["127.0.0.1", "localhost"].includes(network.bind) ? "private" : "public";
  holder.innerHTML = `
    ${head(t("Сеть", "Network"), t("Выберите тип доступа к WVW и порт веб-интерфейса. Сетевые параметры самой ОС здесь не изменяются.", "Choose the WVW access mode and web port. Operating-system network settings are not changed here."))}
    <div class="card">
      <div class="card-head"><h3>${esc(t("Доступ к серверу WVW", "WVW server access"))}</h3>
        <span class="badge mono">${esc(t("Сейчас", "Current"))} ${esc(currentBind.host || "—")}:${esc(currentBind.port || "—")}</span></div>
      <div class="form-grid">
        <div class="field full"><label>${esc(t("Тип сервера", "Server visibility"))}</label>
          <div class="segmented" id="n-bind-mode" style="width:100%">
            <button data-bind="private" class="${bindMode === "private" ? "is-active" : ""}" style="flex:1">${icon("shield")}${esc(t("Приватный", "Private"))}</button>
            <button data-bind="public" class="${bindMode === "public" ? "is-active" : ""}" style="flex:1">${icon("network")}${esc(t("Публичный в LAN", "Public on LAN"))}</button>
          </div>
          <span class="hint">${esc(t("Приватный — доступ только с самого сервера (127.0.0.1). Публичный — доступ с устройств локальной сети (0.0.0.0). Это не открывает сервер в Интернет автоматически.", "Private binds to this server only (127.0.0.1). Public binds on all interfaces (0.0.0.0) for LAN clients. This does not expose the server to the Internet by itself."))}</span>
        </div>
        <div class="field"><label for="n-port">${esc(t("Порт веб-интерфейса", "Web interface port"))}</label>
          <input class="input" id="n-port" type="number" min="1" max="65535" step="1" value="${Number(network.port) || Number(currentBind.port) || 5000}">
          <span class="hint">${esc(t("Новый порт применяется после перезапуска WVW.", "Restart WVW to apply the new port."))}</span>
        </div>
        <div class="field"><label>${esc(t("Адрес после перезапуска", "Address after restart"))}</label><a class="mono" id="n-next-address"></a></div>
        <div class="field"><label for="n-mtx-api">MediaMTX Control API</label>
          <input class="input" id="n-mtx-api" type="number" min="1" max="65535" value="${Number(network.mtx_api_port) || 19997}"></div>
        <div class="field"><label for="n-mtx-rtsp">MediaMTX RTSP</label>
          <input class="input" id="n-mtx-rtsp" type="number" min="1" max="65535" value="${Number(network.mtx_rtsp_port) || 18554}"></div>
      </div>
      <div class="row" style="margin-top:16px;gap:10px">
        <span class="spacer"></span>
        <button class="btn btn-primary" data-save-network>${esc(t("Сохранить", "Save"))}</button>
        <button class="btn" data-restart-service ${currentBind.restart_available ? "" : "hidden"}>${icon("refresh-cw")}${esc(t("Применить и перезапустить", "Apply and restart"))}</button>
      </div>
      <div class="banner warn" style="margin-top:14px">${icon("triangle-alert")}<div>${esc(t("Изменение порта или типа доступа требует перезапуска службы. Публичный режим предназначен для локальной сети; для публикации в Интернете необходима отдельная защищённая настройка reverse proxy и HTTPS.", "Changing port or visibility requires a service restart. Public mode is for LAN access; Internet publishing requires a separately secured reverse proxy and HTTPS."))}</div></div>
    </div>
    <div class="card" style="margin-top:18px">
      <div class="card-head"><h3>${esc(t("Сеть операционной системы", "Operating system network"))}</h3>
        <span class="badge" id="os-net-mechanism" hidden></span></div>
      <div id="os-net-body"><div class="skeleton" style="height:110px"></div></div>
    </div>`;
  if (!currentBind.managed) {
    holder.querySelectorAll("#n-bind-mode button,#n-port,[data-restart-service]").forEach(control=>control.disabled=true);
    holder.insertAdjacentHTML("afterbegin",`<div class="banner" style="margin-bottom:16px">${icon("info")}<div>${esc(t("Адрес и порт задаёт внешняя служба или переменные HOST/PORT. Измените её конфигурацию. Управление через сайт доступно при запуске python app.py без этих переменных.","An external service or HOST/PORT variables control the listener. Change that configuration. Website controls are available when running python app.py without these variables."))}</div></div>`);
  }
  let selectedMode = bindMode;
  const portInput = $("#n-port", holder);
  const addressLink = $("#n-next-address", holder);
  const nextAddress = () => {
    const url = new URL(location.href);
    url.protocol = "http:";
    if (selectedMode === "private") url.hostname = "127.0.0.1";
    const port = Number(portInput.value);
    if (Number.isInteger(port) && port > 0 && port <= 65535) url.port = String(port);
    url.pathname = "/";
    url.search = "";
    return url.href;
  };
  const updateAddress = () => {
    addressLink.href = nextAddress();
    addressLink.textContent = new URL(addressLink.href).origin;
  };
  portInput.addEventListener("input", updateAddress);
  updateAddress();
  holder.querySelectorAll("[data-bind]").forEach((button) => button.addEventListener("click", () => {
    selectedMode = button.dataset.bind;
    holder.querySelectorAll("[data-bind]").forEach((node) => node.classList.toggle("is-active", node === button));
    updateAddress();
  }));
  const makeConfig = () => {
    const port = Number($("#n-port", holder).value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(t("Порт должен быть целым числом от 1 до 65535", "Port must be an integer from 1 to 65535"));
    return {
      ...(currentBind.managed ? { bind: selectedMode === "private" ? "127.0.0.1" : "0.0.0.0", port } : {}),
      mtx_api_port: Number($("#n-mtx-api", holder).value),
      mtx_rtsp_port: Number($("#n-mtx-rtsp", holder).value),
    };
  };
  $$("[data-save-network]", holder).forEach((button) => button.addEventListener("click", () => {
    try { save("network", makeConfig()); } catch (error) { toast(error.message, "error"); }
  }));
  $("[data-restart-service]", holder).addEventListener("click", async (event) => {
    const button = event.currentTarget;
    let config;
    try { config = makeConfig(); } catch (error) { toast(error.message, "error"); return; }
    const ok = await confirmDialog({
      title: t("Применить сетевые настройки?", "Apply network settings?"),
      text: t(`WVW сохранит ${config.bind}:${config.port} и перезапустит службу. Проверьте доступность нового адреса заранее.`, `WVW will save ${config.bind}:${config.port} and restart the service. Verify the new address is reachable first.`),
      confirm: t("Применить и перезапустить", "Apply and restart"), danger: true,
    });
    if (!ok) return;
    button.disabled = true;
    try {
      await api.post("/api/aurora/settings/network", config);
      await api.post("/api/aurora/system/restart", { confirm: true });
      toast(t("Служба перезапускается…", "Service is restarting…"), "ok");
      const target = nextAddress();
      if (new URL(target).origin === location.origin) setTimeout(() => location.reload(), 3500);
      else toast(t("После запуска откройте ссылку «Адрес после перезапуска».", "After startup, open the address shown above."), "ok");
    } catch (error) { toast(error.message, "error"); button.disabled = false; }
  });
  api.get("/api/aurora/system/network").then((data) => {
    const badge = $("#os-net-mechanism", holder);
    if (badge) {
      badge.textContent = ({ netplan: "netplan", container: t("Контейнер", "Container"), unknown: t("Только чтение", "Read-only") }[data.mechanism] || data.mechanism || t("Только чтение", "Read-only"));
      badge.className = `badge ${data.managed ? "ok" : "warn"}`;
      badge.hidden = false;
    }
    const body = $("#os-net-body", holder);
    const rows = (data.interfaces || []).map((item) => `<div class="list-item">
      <span class="device-glyph" style="width:38px;height:38px">${icon(item.operstate === "up" ? "network" : "network")}</span>
      <div style="flex:1;min-width:0"><div class="strong mono" style="font-size:13px">${esc(item.name)}</div>
        <div class="small dim">${esc(item.mac || "—")} · ${esc(item.operstate)} · MTU ${esc(item.mtu)}</div>
        ${item.addresses?.length ? `<div class="small dim">${item.addresses.map((address) => esc(address.address)).join(", ")}</div>` : ""}</div></div>`).join("");
    body.innerHTML = `<div class="banner" style="margin-bottom:14px">${icon("info")}<div>${esc(data.message || "")}</div></div><div class="list">${rows || `<span class="small dim">${esc(t("Интерфейсы не обнаружены", "No interfaces found"))}</span>`}</div>
      ${data.gateway || data.dns?.length ? `<dl class="kv" style="margin-top:14px">${data.gateway ? `<dt>${esc(t("Шлюз", "Gateway"))}</dt><dd class="mono">${esc(data.gateway)}</dd>` : ""}${data.dns?.length ? `<dt>DNS</dt><dd class="mono">${esc(data.dns.join(", "))}</dd>` : ""}</dl>` : ""}`;
  }).catch((error) => { const body = $("#os-net-body", holder); if (body) body.innerHTML = `<div class="small dim">${esc(error.message)}</div>`; });
}

/* ---------- Архив ---------- */

function sectionArchive(holder) {
  const general = view.settings.general || {};
  holder.innerHTML = `
    ${head(t("Архив", "Archive"), t("Формат скачивания и поведение шкалы. Запись WVW настраивается в разделе «Запись».", "Download format and timeline behavior. WVW recording is configured in Recording."))}
    <div class="grid grid-2">
      <div class="card">
        <div class="card-head"><h3>${esc(t("Экспорт", "Export"))}</h3></div>
        <div class="form-grid">
          <div class="field"><label>${esc(t("Формат фрагмента", "Fragment format"))}</label>
            <select class="select" id="ar-format">
              ${[["mp4", "MP4"], ["mkv", "MKV"], ["avi", "AVI"], ["original", t("Оригинальный поток H.264/H.265","Original H.264/H.265 stream")]].map(([value, label]) => `<option value="${value}" ${general.archive_format === value ? "selected" : ""}>${esc(label)}</option>`).join("")}
            </select>
            <span class="hint">${esc(t("AVI: если кодек записи несовместим с контейнером (например, HEVC), WVW перекодирует видео в MPEG-4.", "AVI: if the recorded codec is incompatible with the container (e.g. HEVC), WVW transcodes to MPEG-4."))}</span></div>
          <div class="field"><label>${esc(t("Шаг перемотки по умолчанию", "Default seek interval"))}</label><select class="select" id="ar-step">${[1,5,10,30,60,300,900,3600].map(seconds=>`<option value="${seconds}" ${seconds===general.timeline_step ? "selected" : ""}>${seconds} s</option>`).join("")}</select></div>
          <div class="field"><label>${esc(t("Формат снимка", "Snapshot format"))}</label>
            <select class="select" id="ar-snapshot">
              <option value="jpeg" ${general.snapshot_format !== "png" ? "selected" : ""}>JPEG</option>
              <option value="png" ${general.snapshot_format === "png" ? "selected" : ""}>PNG</option>
            </select></div>
        </div>
        <div class="row" style="margin-top:16px"><span class="spacer"></span>
          <button class="btn btn-primary" data-save-archive>${esc(t("Сохранить", "Save"))}</button></div>
      </div>
      <div class="card">
        <div class="card-head"><h3>${esc(t("Источники", "Sources"))}</h3></div>
        <div class="list">
          <div class="list-item"><span class="badge accent">WVW</span>
            <div style="flex:1"><div class="strong" style="font-size:13.5px">${esc(t("Собственная запись", "WVW recording"))}</div>
            <div class="small dim">${esc(t("Каталог entry, сегменты MP4, индекс в базе.", "entry folder, MP4 segments, database index."))}</div></div></div>
          <div class="list-item"><span class="badge">NVR</span>
            <div style="flex:1"><div class="strong" style="font-size:13.5px">${esc(t("Архив регистратора", "Recorder archive"))}</div>
            <div class="small dim">${esc(t("Подключается отдельным адаптером; интерфейс не смешивает источники.", "Connected by a separate adapter; sources are never mixed."))}</div></div></div>
        </div>
      </div>
    </div>`;
  $("[data-save-archive]", holder).addEventListener("click", () => save("general", {
    archive_format: $("#ar-format", holder).value,
    timeline_step: Number($("#ar-step", holder).value),
    snapshot_format: $("#ar-snapshot", holder).value,
  }));
}

/* ---------- Резервирование ---------- */

function sectionBackup(holder) {
  holder.innerHTML = `
    ${head(t("Резервирование", "Backup"), t("Полная копия конфигурации: пользователи, права, камеры, пространства, видеостены и настройки. Записи в копию не входят.", "Full configuration backup: users, rights, cameras, spaces, walls and settings. Recordings are not included."))}
    <div class="grid grid-2">
      <div class="card">
        <div class="card-head"><h3>${esc(t("Создать копию", "Create backup"))}</h3></div>
        <p class="small muted">${esc(t("Копия собирается на сервере и складывается в data/backups. Хранятся последние 12 файлов.", "The backup is built on the server into data/backups. The last 12 files are kept."))}</p>
        <div class="row" style="margin-top:14px"><button class="btn btn-primary" data-create-backup>${icon("database-backup")}${esc(t("Создать копию", "Create backup"))}</button></div>
      </div>
      <div class="card">
        <div class="card-head"><h3>${esc(t("Восстановить", "Restore"))}</h3></div>
        <p class="small muted">${esc(t("Текущая конфигурация будет заменена. Перед восстановлением WVW сохраняет автоматическую копию.", "Current configuration is replaced. WVW keeps an automatic copy before restoring."))}</p>
        <label class="btn btn-danger" style="margin-top:14px;cursor:pointer">${icon("upload")}${esc(t("Выбрать ZIP", "Choose ZIP"))}
          <input type="file" id="restore-file" accept=".zip" class="hidden"></label>
      </div>
    </div>
    <div class="card" style="margin-top:18px">
      <div class="card-head"><h3>${esc(t("Копии на сервере", "Backups on server"))}</h3></div>
      <div id="backup-list"><div class="skeleton" style="height:60px"></div></div>
    </div>`;

  const list = $("#backup-list", holder);
  const load = async () => {
    try {
      const data = await api.get("/api/aurora/backups");
      list.innerHTML = data.items.length
        ? `<div class="list">${data.items.map((item) => `
            <div class="list-item">
              <span class="device-glyph" style="width:36px;height:36px">${icon("database")}</span>
              <div style="flex:1;min-width:0"><div class="strong mono" style="font-size:12.5px">${esc(item.name)}</div>
                <div class="small dim">${esc(new Date(item.created_at).toLocaleString())} · ${formatBytes(item.size)}</div></div>
              <a class="btn btn-sm" href="/api/aurora/backup/download?name=${encodeURIComponent(item.name)}">${icon("download")}${esc(t("Скачать", "Download"))}</a>
            </div>`).join("")}</div>`
        : `<div class="empty" style="padding:28px"><span>${esc(t("Копий пока нет", "No backups yet"))}</span></div>`;
    } catch (error) {
      list.innerHTML = `<div class="small dim">${esc(error.message)}</div>`;
    }
  };
  load();

  $("[data-create-backup]", holder).addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const data = await api.post("/api/aurora/backup");
      toast(t("Копия создана", "Backup created"), "ok");
      button.disabled = false;
      load();
      const link = document.createElement("a");
      link.href = `/api/aurora/backup/download?name=${encodeURIComponent(data.name)}`;
      link.click();
    } catch (error) {
      toast(error.message, "error");
      button.disabled = false;
    }
  });

  $("#restore-file", holder).addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    let inspection;
    try { inspection = await api.upload("/api/aurora/backup/inspect", file); }
    catch (error) { toast(error.message, "error"); return; }
    const ok = await confirmDialog({
      title: t("Восстановить конфигурацию?", "Restore configuration?"),
      text: t(`Камер: ${inspection.cameras}. Устройств: ${inspection.recorders}. Пользователей: ${inspection.users}. Видеостен: ${inspection.walls}. Текущая конфигурация будет заменена.`,
        `Cameras: ${inspection.cameras}. Devices: ${inspection.recorders}. Users: ${inspection.users}. Walls: ${inspection.walls}. The current configuration will be replaced.`),
      confirm: t("Восстановить", "Restore"),
      danger: true,
    });
    if (!ok) return;
    try {
      const response = await fetch("/api/aurora/backup/restore", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/zip", "X-CSRF-Token": (await import("../api.js")).getCsrf(), "X-Backup-Sha256": inspection.sha256 },
        body: file,
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Не удалось восстановить копию");
      toast(t("Копия восстановлена. Войдите заново.", "Backup restored. Sign in again."), "ok");
      setTimeout(() => location.reload(), 900);
    } catch (error) {
      toast(error.message, "error");
    }
  });
}

/* ---------- Обновление ---------- */

function sectionUpdate(holder) {
  renderUpdates(holder);
}

/* ---------- Диагностика ---------- */

async function sectionDiagnostics(holder) {
  holder.innerHTML = `${head(t("Диагностика", "Diagnostics"), t("Службы, пути, база и последние ошибки. Отчёт можно скачать одним файлом.", "Services, paths, database and recent errors. Download the report as one file."))}
    <div class="card"><div class="skeleton" style="height:140px"></div></div>`;
  try {
    const data = await api.get("/api/aurora/system/diagnostics");
    if (view.destroyed) return;
    holder.innerHTML = `
      ${head(t("Диагностика", "Diagnostics"), t("Службы, пути, база и последние ошибки. Отчёт можно скачать одним файлом.", "Services, paths, database and recent errors. Download the report as one file."))}
      <div class="card" style="margin-bottom:16px"><div class="row"><strong>MediaMTX</strong><span class="spacer"></span><button class="btn" data-check-mediamtx>${esc(t("Проверить доступность", "Check availability"))}</button></div><p class="hint" data-mediamtx-result role="status"></p></div>
      <div class="grid grid-2">
        <div class="card">
          <div class="card-head"><h3>${esc(t("Проверки", "Checks"))}</h3><span class="spacer"></span>
            <button class="btn btn-sm" data-download-report>${icon("download")}${esc(t("Отчёт", "Report"))}</button></div>
          <div class="list">
            ${data.checks.map((check) => `<div class="list-item">
              <span class="badge ${check.state === "ok" ? "ok" : check.state === "error" ? "danger" : check.state === "disabled" ? "" : "warn"}"><span class="dot"></span>${esc(check.state)}</span>
              <div style="flex:1;min-width:0"><div class="strong" style="font-size:13px">${esc(check.name)}</div>
                <div class="small dim truncate">${esc(check.detail)}</div></div>
            </div>`).join("")}
          </div>
        </div>
        <div class="card">
          <div class="card-head"><h3>${esc(t("Последние ошибки", "Recent errors"))}</h3></div>
          ${data.errors.length ? `<div class="list">${data.errors.map((error) => `<div class="list-item">
            <span class="small mono dim">${esc(new Date(error.at).toLocaleTimeString())}</span>
            <div style="flex:1;min-width:0"><div class="strong" style="font-size:12.5px">${esc(error.action)}</div>
              <div class="small dim truncate">${esc(error.target || "")}</div></div>
          </div>`).join("")}</div>` : `<div class="empty" style="padding:28px"><span>${esc(t("Ошибок нет", "No errors"))}</span></div>`}
        </div>
      </div>`;
    $("[data-check-mediamtx]", holder).addEventListener("click", async event => {
      event.currentTarget.disabled = true;
      try {
        const response = await api.post("/api/aurora/system/mediamtx/check");
        if (holder.isConnected) $("[data-mediamtx-result]", holder).textContent = response.message;
      } catch (error) { if (holder.isConnected) $("[data-mediamtx-result]", holder).textContent = error.message; }
      finally { if (holder.isConnected) $("[data-check-mediamtx]", holder).disabled = false; }
    });
    $("[data-download-report]", holder).addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `wvw-diagnostics-${Date.now()}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    });
  } catch (error) {
    holder.innerHTML = `<div class="banner danger">${icon("triangle-alert")}<div>${esc(error.message)}</div></div>`;
  }
}
