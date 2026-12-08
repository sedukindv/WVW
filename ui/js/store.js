/* Состояние приложения, тема и оформление. */

import { api, setCsrf } from "./api.js";
import { setLang, t } from "./i18n.js";
import { brandImage } from "./branding.js";
import { icon } from "./ui.js";

export const state = {
  boot: null,
  user: null,
  devices: [],
  spaces: [],
  walls: [],
  loadedCatalog: false,
};

const media = window.matchMedia("(prefers-color-scheme: dark)");
const DEFAULT_ACCENT = "#5b7cfa";
const DEFAULT_ICON_COLOR = "#8794ab";

export function themeColors(mode, overrides, branding, keys) {
  const sample = document.createElement("div");
  sample.className = "theme-colors";
  sample.dataset.theme = mode;
  sample.hidden = true;
  document.body.append(sample);
  const defaults = getComputedStyle(sample);
  const brand = { accent: branding.accent || DEFAULT_ACCENT, "icon-color": branding.icon_color || DEFAULT_ICON_COLOR };
  const colors = Object.fromEntries(keys.map(key => [key, overrides?.[key] || brand[key] || defaults.getPropertyValue(`--${key}`).trim()]));
  sample.remove();
  return colors;
}

function accentFill(accent) {
  if (!/^#[0-9a-f]{6}$/i.test(accent)) return accent;
  const rgb = [1, 3, 5].map(index => parseInt(accent.slice(index, index + 2), 16));
  const luminance = channels => channels.reduce((sum, byte, index) => {
    const value = byte / 255;
    return sum + [0.2126, 0.7152, 0.0722][index] * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  }, 0);
  let fill = rgb;
  for (let percent = 99; luminance(fill) > 1.05 / 4.5 - 0.05; percent--) {
    fill = rgb.map(value => Math.floor(value * percent / 100));
  }
  return "#" + fill.map(value => value.toString(16).padStart(2, "0")).join("");
}

function hoverText(color) {
  const full = color.length === 4 ? '#' + [...color.slice(1)].map(char => char + char).join('') : color;
  const linear = [1,3,5].map(index => parseInt(full.slice(index,index+2),16)/255)
    .map(value => value <= .04045 ? value/12.92 : ((value+.055)/1.055)**2.4);
  const luminance = linear[0]*.2126 + linear[1]*.7152 + linear[2]*.0722;
  return luminance > .179 ? '#000000' : '#ffffff';
}

export async function loadBootstrap() {
  const data = await api.get("/api/aurora/bootstrap");
  state.boot = data;
  state.user = data.user;
  setCsrf(data.csrf || "");
  setLang(data.user?.language || data.general?.language || "ru");
  try { await window.WVWI18n?.load(data.user?.language || data.general?.language || "ru"); } catch (error) { console.warn("Local dictionaries unavailable",error.message); }
  applyAppearance();
  return data;
}

export function applyAppearance(themeOverride = null, preview = null) {
  const boot = state.boot;
  if (!boot) return;
  const appearance = { ...boot.appearance, ...preview?.appearance };
  const branding = { ...boot.branding, ...preview?.branding };
  const root = document.documentElement;

  const mode = typeof themeOverride === "string" ? themeOverride : state.user?.theme || appearance.theme || "dark";
  const resolved = mode === "auto" ? (media.matches ? "dark" : "light") : mode;
  root.dataset.theme = resolved;
  root.dataset.nav = appearance.nav_position || "left";
  root.dataset.density = appearance.density || "comfortable";
  root.dataset.motion = appearance.motion === false ? "off" : "on";
  root.dataset.transparency = appearance.transparency === false ? "off" : "on";

  const storedCollapse = localStorage.getItem("wvw.nav.collapsed");
  const collapsed = storedCollapse === null ? Boolean(appearance.nav_collapsed) : storedCollapse === "1";
  const automaticCollapse=storedCollapse===null && appearance.nav_auto_collapse!==false && window.innerWidth<1100;
  root.dataset.collapsed = String((collapsed || automaticCollapse) && (appearance.nav_position === "left" || appearance.nav_position === "right"));

  const previousKeys = (root.dataset.customTokens || "").split(",").filter(Boolean);
  for (const key of previousKeys) {
    root.style.removeProperty(`--${key}`);
  }
  root.style.setProperty("--accent", branding.accent || DEFAULT_ACCENT);
  root.style.setProperty("--icon-color", branding.icon_color || DEFAULT_ICON_COLOR);
  root.style.setProperty("--radius-lg", `${Number(appearance.radius) || 22}px`);
  root.style.setProperty("--wall-gap", `${Number.isFinite(Number(appearance.wall_gap)) ? Number(appearance.wall_gap) : 10}px`);
  root.dataset.showClock = String(appearance.show_clock !== false);
  root.style.setProperty("--accent-soft", "color-mix(in srgb, var(--accent) 14%, transparent)");
  const appliedKeys = [];
  for (const [key, value] of Object.entries(appearance[resolved] || {})) {
    if (typeof value === "string" && value) {
      root.style.setProperty(`--${key}`, value);
      appliedKeys.push(key);
    }
  }
  root.dataset.customTokens = appliedKeys.join(",");
  const customHover = appearance[resolved]?.["surface-hover"];
  if (!appearance[resolved]?.["on-hover"]) {
    if (customHover) root.style.setProperty("--on-hover", hoverText(customHover));
    else root.style.removeProperty("--on-hover");
  }
  const accent = appearance[resolved]?.accent || branding.accent || DEFAULT_ACCENT;
  root.style.setProperty("--accent-fill", appearance[resolved]?.["on-accent"] ? accent : accentFill(accent));

  document.title = `${branding.name || "WVW"} — ${branding.subtitle || "Web Video Workspace"}`;
  const shell = document.querySelector(".app");
  if (shell) {
    shell.dataset.nav = root.dataset.nav;
    shell.dataset.collapsed = root.dataset.collapsed;
    const themeButton = shell.querySelector('[data-shell="theme"]');
    if (themeButton) {
      const label = resolved === "dark" ? t("Включить светлую тему", "Use light theme") : t("Включить тёмную тему", "Use dark theme");
      themeButton.innerHTML = icon(resolved === "dark" ? "sun" : "moon");
      themeButton.title = label;
      themeButton.setAttribute("aria-label", label);
    }
    const collapse = shell.querySelector('[data-shell="collapse"]');
    if (collapse) {
      collapse.title = root.dataset.collapsed === "true" ? t("Развернуть меню", "Expand menu") : t("Свернуть меню", "Collapse menu");
      collapse.setAttribute("aria-label", collapse.title);
      collapse.setAttribute("aria-expanded", String(root.dataset.collapsed !== "true"));
    }
    const mark=shell.querySelector(".nav .brand-mark img");
    if(mark) mark.src=brandImage(branding);
    const name=shell.querySelector(".nav .brand-name");
    if(name) name.textContent=branding.name || "WVW";
    const subtitle=shell.querySelector(".nav .brand-sub");
    if(subtitle) subtitle.textContent=branding.subtitle || "Web Video Workspace";
  }
  const favicon = brandImage(branding,"favicon");
  let link = document.querySelector("link[rel='icon']");
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    document.head.append(link);
  }
  // собственный favicon хранится как изображение; параметр обходит кэш браузера
  // и меняется только при смене самого значка, а не при каждом обновлении темы
  if (link.dataset.faviconSrc !== favicon) {
    link.href = favicon.startsWith("/images/") ? `${favicon}?v=${encodeURIComponent(Date.now())}` : favicon;
    link.dataset.faviconSrc = favicon;
  }
}

export function setTheme(mode) {
  const root = document.documentElement;
  const resolved = mode === "auto" ? (media.matches ? "dark" : "light") : mode;
  root.dataset.theme = resolved;
  if (state.boot?.appearance) state.boot.appearance.theme = mode;
  if (state.user) state.user.theme = mode;
  localStorage.setItem("wvw.theme", resolved);
}

export function toggleTheme() {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  setTheme(next);
  applyAppearance();
  return next;
}

export function toggleNav() {
  const next = document.documentElement.dataset.collapsed !== "true";
  document.documentElement.dataset.collapsed = String(next);
  localStorage.setItem("wvw.nav.collapsed", next ? "1" : "0");
}

export async function refreshCatalog({ devices = true, spaces = true, walls = true } = {}) {
  const jobs = [];
  if (devices) jobs.push(api.get("/api/aurora/devices").then((data) => { state.devices = data.items || []; }));
  if (spaces) jobs.push(api.get("/api/aurora/spaces").then((data) => { state.spaces = data.items || []; }));
  if (walls) jobs.push(api.get("/api/aurora/walls").then((data) => { state.walls = data.items || []; }));
  await Promise.all(jobs);
  state.loadedCatalog = true;
  return state;
}

export function channels() {
  return state.devices.filter(device=>!device.hidden && device.enabled).flatMap((device) =>
    device.channels.filter(channel=>!channel.hidden && channel.enabled).map((channel) => ({
      ...channel,
      device_name: device.name,
      protocol: device.protocol,
    })),
  );
}

export function channelById(id) {
  return channels().find((channel) => channel.id === id) || null;
}

media.addEventListener("change", () => {
  if ((state.user?.theme || state.boot?.appearance?.theme) === "auto") applyAppearance();
});
window.matchMedia("(max-width:1099px)").addEventListener("change",()=>applyAppearance());
