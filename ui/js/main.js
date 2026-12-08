import { bindTimezonePicker, timezonePicker, timezoneFormat } from "./timezones.js";
import { resizeAvatar } from "./avatar.js";
import { api, setUnauthorizedHandler } from "./api.js";
import { workspace } from "./workspace.js";
import { t, languageOptions } from "./i18n.js";
import { applyAppearance, loadBootstrap, refreshCatalog, state, toggleTheme } from "./store.js";
import { $, esc, icon, closeMenu, modal, toast } from "./ui.js";
import { defaultWall, renderWallLinks, saveWallPreferences, wallPreferences } from "./wall-navigation.js";

const root = $("#app");
document.querySelector(".skip-link")?.addEventListener("click", event => {
  event.preventDefault();
  document.querySelector("#view")?.focus();
});
const sections = [
  { label: ["Мониторинг", "Monitoring"], pages: [
    ["live", "Просмотр", "Live", "monitor", "live_view"],
    ["archive", "Архив", "Archive", "archive", "archive_view"],
    ["events", "События и тревоги", "Events", "bell", "events_view"],
  ] },
  { label: ["Управление", "Management"], pages: [
    ["devices", "Устройства", "Devices", "cctv"],
    ["config", "Управление устройствами", "Device management", "wrench", "devices_manage"],
    ["spaces", "Пространства и зоны", "Spaces and zones", "layers"],
    ["record", "Запись", "Recording", "circle-dot", "manual_record"],
  ] },
  { label: ["Система", "System"], pages: [
    ["users", "Пользователи и права", "Users and rights", "users-round", "users_manage"],
    ["logs", "Журнал", "Log", "file-text", "logs_view"],
    ["settings", "Настройки", "Settings", "settings", "settings_manage"],
  ] },
];
const load = {
  live: () => import("./views/live.js"),
  archive: () => import("./views/archive.js"),
  events: () => import("./views/events.js"),
  devices: () => import("./views/devices.js"),
  config: () => import("./views/config.js"),
  spaces: () => import("./views/spaces.js"),
  record: () => import("./views/record.js"),
  users: () => import("./views/users.js"),
  logs: () => import("./views/logs.js"),
  settings: () => import("./views/settings.js"),
};

let mounted;
let generation = 0;
let revision;
let refreshing = false;
let lastRoute;

function allowed(page) {
  return !page[4] || Boolean(state.user.scopes?.[page[4]]);
}

function routeLocation() {
  const [path, rawQuery] = location.hash.replace(/^#\/?/, "").split("?", 2);
  const query = Object.fromEntries(new URLSearchParams(rawQuery));
  const pages = sections.flatMap(section => section.pages).filter(allowed);
  const page = pages.find(entry => entry[0] === path) || pages[0];
  if (page[0] === "live" && !query.wall) query.wall = defaultWall(state.walls, state.user)?.id;
  return { page, query };
}

export function go(path) {
  const next = `#/${path.replace(/^#\/?/, "")}`;
  if (location.hash === next) renderRoute();
  else location.hash = next;
}

export function paintWallNav() {
  const links = $("#wall-links");
  if (!links || !state.user) return;
  const { page, query } = routeLocation();
  const prefs = wallPreferences(state.user);
  links.hidden = !prefs.open;
  $('[data-shell="walls"]')?.setAttribute("aria-expanded", String(prefs.open));
  renderWallLinks(links, { walls: state.walls, user: state.user, activeId: query.wall, viewing: page[0] === "live" });
}

function shell() {
  root.innerHTML = workspace({ sections, user: state.user, brand: state.boot.branding, version: state.boot.version });
  applyAppearance();
  paintWallNav();
}

function setMobileMenu(open, restoreFocus = false) {
  const shell = $(".app", root);
  const trigger = $('[data-shell="mobile-menu"]', root);
  if (!shell || !trigger) return;
  shell.dataset.mobileMenu = String(open);
  $(".main", shell).inert = open;
  trigger.setAttribute("aria-expanded", String(open));
  if (open) $(".nav-link[aria-current], .nav-link", shell)?.focus();
  else if (restoreFocus) trigger.focus();
}

async function renderRoute() {
  closeMenu();
  setMobileMenu(false);
  const ticket = ++generation;
  const { page, query } = routeLocation();
  const id = page[0];
  const previousView = $("#view");
  if (!previousView) return;
  if (mounted?.beforeLeave) {
    const saved = await mounted.beforeLeave();
    if (ticket !== generation) return;
    if (!saved) {
      history.replaceState(null, "", lastRoute);
      paintWallNav();
      return;
    }
  }
  if (ticket !== generation) return;
  mounted?.destroy?.();
  mounted = null;
  const view = previousView.cloneNode(false);
  previousView.replaceWith(view);
  lastRoute = location.hash || `#/${id}`;
  if (id === "live" && query.wall && state.walls.some(wall => wall.id === query.wall && wall.owner_id === state.user.id)) {
    saveWallPreferences(state.user, { id: query.wall });
  }
  document.body.dataset.route = id;
  const title = t(page[1], page[2]);
  $("#route-context").textContent = t(...sections.find(section => section.pages.includes(page)).label);
  $("#route-title").textContent = title;
  document.title = `${title} · ${state.boot.branding.name || "WVW"}`;
  for (const link of document.querySelectorAll("[data-nav-link]")) {
    if (link.dataset.navLink === id) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  paintWallNav();
  view.classList.toggle("is-flush", id === "live" || id === "archive");
  view.innerHTML = `<div class="launch-state" role="status"><span class="spinner" aria-hidden="true"></span><span>${esc(t("Загружаем раздел…", "Loading section…"))}</span></div>`;
  try {
    const module = await load[id]();
    if (ticket !== generation) return;
    view.innerHTML = "";
    mounted = module.render(view, { route: id, query, go, refresh: refreshCatalog, setTitle: title => { $("#route-title").textContent = title; } });
    view.focus({ preventScroll: true });
  } catch (error) {
    if (ticket !== generation) return;
    view.innerHTML = `<div class="empty" role="alert">${icon("triangle-alert")}<strong>${esc(t("Раздел не загрузился", "Section failed to load"))}</strong><p>${esc(error.message)}</p><button class="btn" data-shell="retry">${esc(t("Повторить", "Retry"))}</button></div>`;
  }
}

function showProfile() {
  const user = state.user;
  let avatar = user.avatar || "";
  modal({
    title: t("Профиль", "Profile"),
    body: `<form id="profile-form" class="form-grid">
      <label class="field"><span>${esc(t("Имя", "Name"))}</span><input class="input" name="display_name" maxlength="80" value="${esc(user.display_name)}"></label>
      <label class="field"><span>${esc(t("Язык", "Language"))}</span><select class="select" name="language">${languageOptions(user.language)}</select></label>
      <div class="field full">${timezonePicker("profile-timezone", user.timezone, t("Как на сервере", "Server default"), "timezone")}</div>
      <label class="field"><span>${esc(t("Текущий пароль", "Current password"))}</span><input class="input" type="password" name="current_password" autocomplete="current-password"></label>
      <label class="field"><span>${esc(t("Новый пароль", "New password"))}</span><input class="input" type="password" name="password" autocomplete="new-password"></label>
      <label class="field full"><span>${esc(t("Аватар", "Avatar"))}</span><input type="file" accept="image/png,image/jpeg,image/webp" name="image"></label>
      <button class="btn" type="button" data-remove-avatar>${esc(t("Убрать аватар", "Remove avatar"))}</button>
      <p class="field-error full" data-profile-error role="alert"></p>
    </form>`,
    footer: `<button type="button" class="btn" data-sign-out>${esc(t("Выйти", "Sign out"))}</button><span class="spacer"></span>
      <button class="btn btn-primary" form="profile-form">${esc(t("Сохранить", "Save"))}</button>`,
    onMount(panel) {
      const form = $("#profile-form", panel);
      bindTimezonePicker(form);
      const errors = $("[data-profile-error]", panel);
      $("[data-remove-avatar]", panel).onclick = () => { avatar = ""; form.elements.image.value = ""; };
      $("[data-sign-out]", panel).onclick = async () => {
        try { await api.post("/api/aurora/auth/logout"); location.reload(); }
        catch (error) { errors.textContent = error.message; }
      };
      form.onsubmit = async event => {
        event.preventDefault();
        const save = panel.querySelector('[form="profile-form"]');
        save.disabled = true;
        try {
          const file = form.elements.image.files[0];
          if (file) {
            if (file.size > 2 * 1024 * 1024) throw new Error(t("Размер изображения до 2 МБ", "Image size limit is 2 MB"));
            avatar = await resizeAvatar(file, 256);
          }
          const data = Object.fromEntries(new FormData(form));
          delete data.image;
          if (!data.password) { delete data.password; delete data.current_password; }
          await api.post("/api/aurora/profile", { ...data, avatar });
          location.reload();
        } catch (error) { errors.textContent = error.message; }
        finally { save.disabled = false; }
      };
    },
  });
}

function showCommands() {
  const items = sections.flatMap(section => section.pages).filter(allowed)
    .map(page => ({ name: t(page[1], page[2]), url: page[0], symbol: page[3] }));
  if (state.user.scopes.live_view) {
    for (const wall of state.walls.filter(wall => wall.owner_id === state.user.id)) {
      items.push({ name: wall.name, url: `live?wall=${encodeURIComponent(wall.id)}`, symbol: wall.icon });
    }
  }
  modal({
    title: t("Быстрый переход", "Quick navigation"),
    body: `<input class="input" type="search" aria-label="${esc(t("Поиск", "Search"))}" placeholder="${esc(t("Раздел или видеостена", "Page or video wall"))}"><div class="command-results"></div>`,
    onMount(panel, close) {
      const search = $("input", panel);
      const results = $(".command-results", panel);
      const filter = () => {
        const needle = search.value.trim().toLocaleLowerCase();
        const matches = items.filter(item => item.name.toLocaleLowerCase().includes(needle)).slice(0, 40);
        results.innerHTML = matches.map((item, index) => `<button class="btn" data-command="${index}">${icon(item.symbol)}${esc(item.name)}</button>`).join("");
        results.onclick = event => {
          const button = event.target.closest("[data-command]");
          if (button) { close(); go(matches[Number(button.dataset.command)].url); }
        };
      };
      search.oninput = filter;
      search.focus();
      filter();
    },
  });
}

async function refresh() {
  if (refreshing || document.hidden || !state.user) return;
  refreshing = true;
  try {
    const data = await api.get("/api/aurora/revision");
    const dot = $("#system-dot");
    dot.dataset.connected = "true";
    dot.title = t("Сервер доступен", "Server reachable");
    if (JSON.stringify(data.user.scopes) !== JSON.stringify(state.user.scopes) ||
        JSON.stringify(data.user.grants) !== JSON.stringify(state.user.grants)) {
      location.reload();
      return;
    }
    if (data.revision !== revision) {
      await refreshCatalog();
      revision = data.revision;
      paintWallNav();
      dispatchEvent(new Event("wvw:catalog"));
    }
    if (state.user.scopes.events_view) {
      const counts = await api.get("/api/aurora/events/counts");
      const badge = $("[data-event-count]");
      if (badge) { badge.hidden = !counts.new; badge.textContent = counts.new; }
    }
  } catch {
    const dot = $("#system-dot");
    if (dot) { dot.dataset.connected = "false"; dot.title = t("Сервер недоступен", "Server unavailable"); }
  } finally { refreshing = false; }
}

function tick() {
  const node = $("#clock");
  if (!node) return;
  const now = new Date();
  node.dateTime = now.toISOString();
  const zone = state.user.timezone || state.boot.general.timezone || "UTC";
  node.textContent = timezoneFormat(document.documentElement.lang, zone, { hour: "2-digit", minute: "2-digit" }).format(now);
}

async function start() {
  setUnauthorizedHandler(() => { if (state.user) location.reload(); });
  const data = await loadBootstrap();
  if (data.setup_required || !data.user) {
    const module = data.setup_required ? await import("./views/setup.js") : await import("./views/login.js");
    module.render(root);
    return;
  }
  await refreshCatalog();
  shell();
  root.addEventListener("click", async event => {
    const action = event.target.closest("[data-shell]")?.dataset.shell;
    if (action === "mobile-menu") setMobileMenu(event.target.closest("button").getAttribute("aria-expanded") !== "true", true);
    if (action === "mobile-close") setMobileMenu(false, true);
    if (event.target.closest(".nav-scroll a")) setMobileMenu(false);
    if (action === "walls") {
      saveWallPreferences(state.user, { open: !wallPreferences(state.user).open });
      paintWallNav();
      if (document.documentElement.dataset.collapsed === "true") {
        localStorage.setItem("wvw.nav.collapsed", "0");
        applyAppearance();
      }
    }
    if (action === "collapse") {
      const current = localStorage.getItem("wvw.nav.collapsed");
      localStorage.setItem("wvw.nav.collapsed", current === "1" || document.documentElement.dataset.collapsed === "true" ? "0" : "1");
      applyAppearance();
    }
    if (action === "theme") {
      const theme = toggleTheme();
      try { await api.post("/api/aurora/profile", { theme }); }
      catch (error) { toast(error.message, "error"); }
    }
    if (action === "commands") showCommands();
    if (action === "account") showProfile();
    if (action === "retry") renderRoute();
  });
  window.addEventListener("keydown", event => {
    if (event.key === "Escape" && $(".app", root)?.dataset.mobileMenu === "true") setMobileMenu(false, true);
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") { event.preventDefault(); showCommands(); }
  });
  const mobile = window.matchMedia("(max-width: 700px)");
  mobile.addEventListener("change", () => setMobileMenu(false));
  root.addEventListener("keydown", event => {
    if (event.key !== "Tab" || $(".app", root)?.dataset.mobileMenu !== "true") return;
    const nodes = [...$("#primary-navigation").querySelectorAll("a,button")].filter(el => el.getClientRects().length && !el.disabled);
    if (event.shiftKey && document.activeElement === nodes[0]) { event.preventDefault(); nodes.at(-1)?.focus(); }
    if (!event.shiftKey && document.activeElement === nodes.at(-1)) { event.preventDefault(); nodes[0]?.focus(); }
  });
  window.addEventListener("hashchange", renderRoute);
  tick();
  setInterval(tick, 15000);
  refresh();
  setInterval(refresh, 15000);
  await renderRoute();
}

start().catch(error => {
  root.innerHTML = `<div class="login"><div class="login-card" role="alert"><h1>WVW</h1><p>${esc(error.message)}</p><button class="btn btn-primary">${esc(t("Повторить", "Retry"))}</button></div></div>`;
  root.querySelector("button").onclick = () => location.reload();
});
