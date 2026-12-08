import { t } from "./i18n.js";
import { icon } from "./icons.js";

let current;
let serial = 0;

export function closeMenu() {
  if (!current) return;
  const { root, anchor, events } = current;
  current = null;
  events.abort();
  anchor?.setAttribute("aria-expanded", "false");
  anchor?.removeAttribute("aria-controls");
  root.remove();
}

// The same popup serves dropdowns, context actions and searchable catalogs.
export function openMenu(x, y, items, anchor = null, options = {}) {
  closeMenu();
  const events = new AbortController();
  const listen = (node, type, handler, capture = false) =>
    node.addEventListener(type, handler, { signal: events.signal, capture });
  const root = document.createElement("div");
  root.className = "menu";
  const list = document.createElement("div");
  list.className = "menu-list";
  list.id = "wvw-menu-" + ++serial;
  const selectPopup = anchor instanceof HTMLSelectElement;
  if (anchor) {
    list.setAttribute("role", selectPopup ? "listbox" : "menu");
    anchor.setAttribute("aria-controls", list.id);
    anchor.setAttribute("aria-expanded", "true");
    list.setAttribute("aria-label", anchor.getAttribute("aria-label") || anchor.labels?.[0]?.textContent.trim() || anchor.title || (selectPopup ? anchor.selectedOptions[0]?.label || "" : anchor.textContent.trim()));
  }
  const entries = [];
  for (const item of items) {
    if (item === "-") {
      const line = document.createElement("div");
      line.className = "sep";
      line.setAttribute("role","separator");
      list.append(line);
      continue;
    }
    const button = document.createElement("button");
    button.type = "button";
    if (anchor) button.setAttribute("role", selectPopup ? "option" : "selected" in item ? "menuitemradio" : "menuitem");
    if ("selected" in item) {
      button.setAttribute(selectPopup ? "aria-selected" : "aria-checked", String(Boolean(item.selected)));
      button.setAttribute("aria-label", item.label);
    }
    if (item.danger) button.className = "danger";
    button.disabled = Boolean(item.disabled);
    if (item.icon) button.innerHTML = icon(item.icon);
    const label = document.createElement("span");
    label.textContent = item.label;
    button.append(label);
    entries.push({button, label: item.label.toLocaleLowerCase()});
    list.append(button);
    button.onclick = () => {
      closeMenu();
      anchor?.focus({preventScroll:true});
      item.action?.();
    };
  }
  const visible = () => entries.map(item => item.button).filter(el => !el.hidden && !el.disabled);
  let search;
  if (options.search || (anchor && entries.length > 9)) {
    search = document.createElement("input");
    search.type = "search";
    search.className = "input menu-search";
    search.placeholder = options.search || t("Найти в списке","Find in list");
    search.setAttribute("aria-label",search.placeholder);
    root.append(search);
    const empty = document.createElement("div");
    empty.className = "menu-no-results";
    empty.textContent = t("Ничего не найдено","No matches");
    empty.hidden = true;
    list.append(empty);
    search.oninput = () => {
      const term = search.value.trim().toLocaleLowerCase();
      for (const entry of entries) entry.button.hidden = !entry.label.includes(term);
      for (const line of list.querySelectorAll(".sep")) line.hidden = Boolean(term);
      empty.hidden = entries.some(entry => !entry.button.hidden);
      list.scrollTop = 0;
    };
  }
  root.append(list);
  (document.fullscreenElement || document.body).append(root);
  current = {root, anchor, events};
  const position = () => {
    if (!root.isConnected || (anchor && (!anchor.isConnected || !anchor.getClientRects().length))) return closeMenu();
    const inset = 8, width = document.documentElement.clientWidth, height = window.innerHeight;
    const rect = anchor?.getBoundingClientRect();
    if (rect) root.style.width = Math.min(width - inset * 2, Math.max(options.width || 0, rect.width, 190)) + "px";
    const roomBelow = height - (rect ? rect.bottom + 4 : y) - inset;
    const above = rect && roomBelow < Math.min(240, list.scrollHeight + (search ? 52 : 12)) && rect.top > roomBelow;
    const room = rect ? (above ? rect.top - inset - 4 : roomBelow) : height - inset * 2;
    root.style.maxHeight = Math.max(0,Math.min(410,room)) + "px";
    const left = rect ? rect.left : x;
    const top = rect ? (above ? rect.top - 4 - root.offsetHeight : rect.bottom + 4) : y;
    root.style.left = Math.max(inset, Math.min(left,width - root.offsetWidth - inset)) + "px";
    root.style.top = Math.max(inset, Math.min(top,height - root.offsetHeight - inset)) + "px";
  };
  position();
  listen(window, "resize", position);
  listen(document, "scroll", e => { if (!root.contains(e.target)) position(); }, true);
  listen(document, "pointerdown", e => {
    if (!root.contains(e.target) && !anchor?.contains(e.target)) closeMenu();
  }, true);
  listen(root, "keydown", event => {
    const key = event.key;
    if (key === "Escape" || key === "Tab") {
      if (key === "Escape") { event.preventDefault(); event.stopPropagation(); }
      closeMenu();
      anchor?.focus({preventScroll:true});
      return;
    }
    const results = visible();
    if (event.target === search && key === "Enter") {
      event.preventDefault(); results[0]?.click(); return;
    }
    if (event.target === search && !["ArrowDown","ArrowUp"].includes(key)) return;
    if (!results.length || !["ArrowDown","ArrowUp","Home","End"].includes(key)) return;
    const index = results.indexOf(document.activeElement);
    let next = key === "Home" ? 0 : key === "End" ? results.length - 1 : index + (key === "ArrowDown" ? 1 : -1);
    if (index < 0 && key === "ArrowUp") next = results.length - 1;
    event.preventDefault();
    results[(next + results.length) % results.length].focus();
  });
  const selected = list.querySelector(':is([aria-selected="true"],[aria-checked="true"]):not(:disabled)') || visible()[0];
  (search || selected)?.focus({preventScroll:true});
  if (!search && selected) list.scrollTop = Math.max(0, selected.offsetTop - list.clientHeight / 2);
  return root;
}

export function selectMenu(select, anchor = select) {
  if (anchor.getAttribute("aria-expanded") === "true") return closeMenu();
  const items = [...select.options].filter(o => !o.hidden && !o.closest("optgroup[hidden]")).map(option => ({
    label: option.label, selected: option.selected, disabled: option.disabled || Boolean(option.closest("optgroup:disabled")),
    action: () => {
      if (select.disabled || option.selected) return;
      select.selectedIndex = option.index;
      select.dispatchEvent(new Event("input", {bubbles:true}));
      select.dispatchEvent(new Event("change", {bubbles:true}));
    }
  }));
  const rect = anchor.getBoundingClientRect();
  return openMenu(rect.left, rect.bottom, items, anchor, {search: select.dataset.menuSearch});
}

// Keep the real form field for submission, validation and assistive technology.
// Delegation also covers virtualized lists, freshly inserted channel rows and legacy device forms.
export function installSelectMenus() {
  const eligible = el => el instanceof HTMLSelectElement && !el.disabled && !el.multiple && el.size <= 1 && !el.hidden;
  document.addEventListener("mousedown", event => {
    if (event.button !== 0 || !eligible(event.target)) return;
    event.preventDefault();
    event.target.focus({preventScroll:true});
    selectMenu(event.target);
  });
  document.addEventListener("keydown", event => {
    if (!eligible(event.target) || !["Enter"," ","F4","ArrowDown","ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    selectMenu(event.target);
  });
  document.addEventListener("click", event => {
    if (event.detail === 0 && eligible(event.target)) { event.preventDefault(); selectMenu(event.target); }
  });
}
