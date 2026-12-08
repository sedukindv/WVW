import { brandImage } from "./branding.js";
import { t } from "./i18n.js";
import { esc, icon, initials } from "./ui.js";

export function pageHeader(title, description, actions = "") {
  return `<header class="page-head">
    <div class="titles"><h1>${esc(title)}</h1><p class="sub">${esc(description)}</p></div>
    ${actions ? `<div class="actions">${actions}</div>` : ""}
  </header>`;
}

function tool(action, symbol, label, attributes = "") {
  return `<button type="button" class="icon-btn" data-shell="${action}" aria-label="${esc(label)}" title="${esc(label)}" ${attributes}>${icon(symbol)}</button>`;
}

function destination([id, ru, en, glyph]) {
  const title = esc(t(ru, en));
  const count = id === "events" ? '<small class="nav-count" data-event-count hidden></small>' : "";
  const link = `<a class="nav-link" data-nav-link="${id}" href="#/${id}" aria-label="${title}" title="${title}">${icon(glyph)}<span>${title}</span>${count}</a>`;
  if (id !== "live") return link;
  return `<div class="wall-nav"><div class="wall-nav-heading">${link}
    ${tool("walls", "chevron-down", t("Мои видеостены", "My video walls"), 'aria-controls="wall-links"')}
  </div><div class="wall-links" id="wall-links"></div></div>`;
}

export function workspace({ sections, user, brand, version }) {
  const groups = sections.map(({ label, pages }) => {
    const links = pages.filter(page => !page[4] || user.scopes?.[page[4]]).map(destination);
    if (!links.length) return "";
    const name = esc(t(...label));
    return `<section class="nav-section" aria-label="${name}"><div class="nav-caption">${name}</div>${links.join("")}</section>`;
  }).join("");
  const name = esc(brand.name || "WVW");
  const profile = esc(user.display_name);
  return `<div class="app">
    <aside class="nav" id="primary-navigation">
      <a class="brand" href="#/live" aria-label="${name}">
        <span class="brand-mark"><img src="${esc(brandImage(brand))}" alt=""></span>
        <span class="brand-copy"><strong class="brand-name">${name}</strong><small class="brand-sub">${esc(brand.subtitle || "Web Video Workspace")}</small></span>
      </a>
      <nav class="nav-scroll" aria-label="${esc(t("Разделы WVW", "WVW navigation"))}">${groups}</nav>
      <footer class="nav-foot">${tool("mobile-close", "x", t("Закрыть меню","Close menu"))}${tool("collapse", "panel-left", t("Свернуть меню", "Collapse menu"))}<span class="version">v${esc(version)}</span></footer>
    </aside>
    <button type="button" class="mobile-nav-shade" data-shell="mobile-close" tabindex="-1" aria-label="${esc(t("Закрыть меню", "Close menu"))}"></button>
    <div class="main">
      <header class="topbar">
        <div class="topbar-leading">
          <button type="button" class="icon-btn mobile-menu-trigger" data-shell="mobile-menu" aria-controls="primary-navigation" aria-expanded="false" aria-label="${esc(t("Меню", "Menu"))}">${icon("menu")}</button>
          <div class="route-context" id="route-context"></div><div class="route-title" id="route-title"></div>
        </div>
        <div class="topbar-actions">
          <div class="server-clock"><span class="system-dot" id="system-dot" role="status"></span><time class="clock" id="clock"></time></div>
          ${tool("commands","search",t("Поиск и команды","Search and commands"),'aria-keyshortcuts="Control+k Meta+k"')}
          ${tool("theme","sun",t("Сменить тему","Toggle theme"))}
          <button type="button" class="account-button" data-shell="account" aria-label="${esc(t("Профиль","Profile"))}">
            <span class="avatar">${user.avatar ? `<img src="${esc(user.avatar)}" alt="">` : esc(initials(user.display_name))}</span><span>${profile}</span>
          </button>
        </div>
      </header>
      <main class="view" id="view" tabindex="-1"></main>
    </div>
  </div>`;
}
