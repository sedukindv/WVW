/* Мелкие UI-примитивы: тосты, модальные окна, меню, разметка. */

import { icon } from "./icons.js";

import { closeMenu, openMenu, installSelectMenus } from "./menu.js";

export { icon, closeMenu, openMenu };
installSelectMenus();

export const $ = (selector, root = document) => (root ? root.querySelector(selector) : null);
export const $$ = (selector, root = document) => (root ? [...root.querySelectorAll(selector)] : []);

let fieldNumber = 0;
function associateLabels(root) {
  const labels = [...(root.matches?.("label") ? [root] : []), ...root.querySelectorAll("label")];
  for (const label of labels) {
    if (label.control || label.htmlFor) continue;
    const control = label.parentElement?.querySelector("input:not([type=hidden]),select,textarea");
    if (!control) continue;
    control.id ||= "wvw-input-" + (++fieldNumber);
    label.htmlFor = control.id;
  }
}
associateLabels(document);
new MutationObserver(records => {
  for (const record of records) {
    for (const node of record.addedNodes) if (node.nodeType === 1) associateLabels(node);
  }
}).observe(document.body, { childList: true, subtree: true });

export function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function cls(...values) {
  return values.filter(Boolean).join(" ");
}

export function initials(name) {
  return String(name || "?")
    .split(/[\s._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0].toUpperCase())
    .join("");
}

/* ---------- Тосты ---------- */

function toastRoot() {
  let root = $("#toasts");
  if (!root) {
    root = document.createElement("div");
    root.id = "toasts";
    root.className = "toasts";
    root.setAttribute("aria-live", "polite");
    document.body.append(root);
  }
  return root;
}

export function toast(message, type = "info", title = "") {
  const root = toastRoot();
  const node = document.createElement("div");
  const symbol = type === "error" ? "circle-alert" : type === "ok" ? "circle-check" : type === "warn" ? "triangle-alert" : "info";
  node.className = `toast ${type}`;
  node.innerHTML = `
    ${icon(symbol)}
    <div class="body">
      ${title ? `<div class="title">${esc(title)}</div>` : ""}
      <div class="text">${esc(message)}</div>
    </div>`;
  root.append(node);
  const remove = () => {
    node.classList.add("out");
    setTimeout(() => node.remove(), 220);
  };
  const timer = setTimeout(remove, type === "error" ? 6500 : 3800);
  node.addEventListener("click", () => {
    clearTimeout(timer);
    remove();
  });
  return remove;
}

/* ---------- Модальные окна ---------- */

const modalStack = [];

export function modal({ title = "", body = "", footer = "", wide = false, narrow = false, onMount, onClose, closeOnBackdrop = true } = {}) {
  const backdrop = document.createElement("div");
  const returnFocus = document.activeElement;
  backdrop.className = "backdrop";
  backdrop.innerHTML = `
    <section class="modal ${wide ? "wide" : ""} ${narrow ? "narrow" : ""}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <header class="modal-head">
        <h2>${esc(title)}</h2>
        <button class="icon-btn" data-close aria-label="Закрыть">${icon("x")}</button>
      </header>
      <div class="modal-body">${body}</div>
      ${footer ? `<footer class="modal-foot">${footer}</footer>` : ""}
    </section>`;
  document.body.append(backdrop);
  modalStack.push(backdrop);
  document.documentElement.style.overflow = "hidden";

  const close = (result) => {
    if (!backdrop.isConnected) return;
    const wasTop = modalStack.at(-1) === backdrop;
    closeMenu();
    backdrop.remove();
    modalStack.splice(modalStack.indexOf(backdrop), 1);
    if (!modalStack.length) document.documentElement.style.overflow = "";
    document.removeEventListener("keydown", onKey);
    onClose?.(result);
    if (wasTop && returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
  };
  const onKey = (event) => {
    if (modalStack.at(-1) !== backdrop || document.querySelector(".menu")) return;
    if (event.key === "Tab") {
      const focusable = [...backdrop.querySelectorAll('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"]')].filter(el => el.getClientRects().length);
      const first = focusable[0], last = focusable.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      close();
    }
  };
  backdrop.addEventListener("mousedown", (event) => {
    if (event.target === backdrop && closeOnBackdrop) close();
  });
  backdrop.querySelector("[data-close]")?.addEventListener("click", () => close());
  document.addEventListener("keydown", onKey);
  onMount?.(backdrop, close);
  if (!backdrop.contains(document.activeElement)) backdrop.querySelector("[data-close]")?.focus({preventScroll:true});
  return { root: backdrop, close };
}

export function confirmDialog({ title, text = "", confirm = "Подтвердить", cancel = "Отмена", danger = false }) {
  return new Promise((resolve) => {
    let settled = false;
    const dialog = modal({
      title,
      narrow: true,
      body: `<p class="muted" style="font-size:14px;line-height:1.55">${esc(text)}</p>`,
      footer: `
        <span class="spacer"></span>
        <button class="btn" data-cancel>${esc(cancel)}</button>
        <button class="btn ${danger ? "btn-danger" : "btn-primary"}" data-ok>${esc(confirm)}</button>`,
      onClose: () => { if (!settled) resolve(false); },
      onMount: (root, close) => {
        root.querySelector("[data-cancel]").addEventListener("click", () => { settled = true; resolve(false); close(); });
        root.querySelector("[data-ok]").addEventListener("click", () => { settled = true; resolve(true); close(); });
        root.querySelector("[data-ok]").focus();
      },
    });
    return dialog;
  });
}

/* ---------- Контекстное меню ---------- */

/* ---------- Разметка ---------- */

export function switchControl(name, checked, label = "") {
  return `<button type="button" class="switch" role="switch" aria-checked="${checked ? "true" : "false"}"
    data-switch="${esc(name)}" aria-label="${esc(label)}"></button>`;
}

export function switchRow({ name, title, hint = "", checked = false }) {
  return `<div class="switch-row">
    <div class="text"><strong>${esc(title)}</strong>${hint ? `<span>${esc(hint)}</span>` : ""}</div>
    ${switchControl(name, checked, title)}
  </div>`;
}

export function field(label, control, hint = "") {
  return `<div class="field">
    <label>${esc(label)}</label>
    ${control}
    ${hint ? `<span class="hint">${esc(hint)}</span>` : ""}
  </div>`;
}

export function emptyState({ glyph = "inbox", title, text = "", action = "" }) {
  return `<div class="empty">
    <div class="glyph">${icon(glyph, "icon icon-lg")}</div>
    <strong>${esc(title)}</strong>
    ${text ? `<p>${esc(text)}</p>` : ""}
    ${action}
  </div>`;
}

export function bind(root, selector, eventName, handler) {
  root.querySelectorAll(selector).forEach((node) => node.addEventListener(eventName, handler));
}

const actionBindings = new WeakMap();

export function bindActions(root, actions) {
  // Один корневой элемент — один делегированный обработчик. Повторный вызов
  // (например, при перерисовке) заменяет прежний, а не добавляет новый, иначе
  // каждое нажатие выполняло бы действие по несколько раз.
  const previous = actionBindings.get(root);
  if (previous) root.removeEventListener("click", previous);
  const handler = (event) => {
    const target = event.target.closest("[data-act]");
    if (!target || !root.contains(target)) return;
    const action = actions[target.dataset.act];
    if (action) {
      event.preventDefault();
      action(target, event);
    }
  };
  actionBindings.set(root, handler);
  root.addEventListener("click", handler);
  return () => {
    const current = actionBindings.get(root);
    if (current === handler) {
      root.removeEventListener("click", current);
      actionBindings.delete(root);
    }
  };
}

export function debounce(fn, wait = 220) {
  let timer = 0;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}

export function relative(value) {
  if (!value) return "";
  const date = new Date(value);
  const diff = (Date.now() - date.getTime()) / 1000;
  if (Number.isNaN(diff)) return "";
  if (diff < 45) return "только что";
  if (diff < 3600) return `${Math.round(diff / 60)} мин назад`;
  if (diff < 86400) return `${Math.round(diff / 3600)} ч назад`;
  return `${Math.round(diff / 86400)} дн назад`;
}

export function copyText(value) {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(value).catch(() => fallbackCopy(value));
  }
  return Promise.resolve(fallbackCopy(value));
}

function fallbackCopy(value) {
  const area = document.createElement("textarea");
  area.value = value;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  try { document.execCommand("copy"); } catch { /* ignore */ }
  area.remove();
}
