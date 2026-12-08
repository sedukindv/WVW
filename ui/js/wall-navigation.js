import { t } from "./i18n.js";
import { esc, icon } from "./ui.js";

function preferencesKey(user) {
  return `wvw.099.${user.id}.walls`;
}

export function wallPreferences(user) {
  try {
    const saved = JSON.parse(localStorage.getItem(preferencesKey(user)) || "{}");
    return { id: typeof saved?.id === "string" ? saved.id : "", open: saved?.open !== false };
  } catch {
    return { id: "", open: true };
  }
}

export function saveWallPreferences(user, patch) {
  try {
    localStorage.setItem(preferencesKey(user), JSON.stringify({ ...wallPreferences(user), ...patch }));
  } catch {
    // The active route still identifies the wall when browser storage is unavailable.
  }
}

export function defaultWall(walls, user) {
  const personal = walls.filter(wall => wall.owner_id === user.id);
  const remembered = wallPreferences(user).id;
  return personal.find(wall => wall.id === remembered) ||
    personal.find(wall => wall.is_default) || personal[0] || null;
}

export function renderWallLinks(holder, { walls, user, activeId, viewing }) {
  const personal = walls.filter(wall => wall.owner_id === user.id);
  holder.innerHTML = personal.map(wall => {
    const active = viewing && wall.id === activeId;
    const url = `#/live?wall=${encodeURIComponent(wall.id)}`;
    return `<a class="wall-link${active ? " is-current" : ""}" href="${url}" title="${esc(wall.name)}" ${active ? 'aria-current="page"' : ""}>
      ${icon(wall.icon || "monitor")}<span>${esc(wall.name)}</span></a>`;
  }).join("") || `<span class="wall-list-empty">${esc(t("Видеостен пока нет", "No walls yet"))}</span>`;
}
