import { ICONS } from "./icons-data.js";
import { EXTRA_ICONS } from "./icons-extra.js";

const library = Object.fromEntries(Object.entries(window.lucide?.icons || {}).map(([name, definition]) => [
  name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/([A-Z])([A-Z][a-z])/g, '$1-$2').replace(/(\d)([a-z])/g, '$1-$2').toLowerCase(), definition,
]));
const CATALOG = { ...library, ...ICONS, ...EXTRA_ICONS };

const ATTRS = {
  xmlns: "http://www.w3.org/2000/svg",
  width: 24,
  height: 24,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  "stroke-width": 2,
  "stroke-linecap": "round",
  "stroke-linejoin": "round",
};

function node(def) {
  const [tag, attrs, children] = def;
  const parts = Object.entries(attrs || {})
    .map(([key, value]) => `${key}="${String(value).replace(/"/g, "&quot;")}"`)
    .join(" ");
  const inner = Array.isArray(children) ? children.map(node).join("") : "";
  return `<${tag}${parts ? " " + parts : ""}>${inner}</${tag}>`;
}

export function icon(name, className = "icon") {
  const def = CATALOG[name] || CATALOG.layers;
  if (!def) return `<svg class="${className}" viewBox="0 0 24 24" aria-hidden="true"></svg>`;
  const attrs = Object.entries(ATTRS)
    .map(([key, value]) => `${key}="${value}"`)
    .join(" ");
  return `<svg class="${className}" ${attrs} aria-hidden="true">${def.map(node).join("")}</svg>`;
}

export const iconNames = Object.keys(CATALOG);
