/* Язык интерфейса: строки задаются парой прямо в месте использования. */

let current = "ru";

export function setLang(value) {
  current = window.WVWI18n?.canonical(value) || (value === "en" ? "en" : "ru");
  document.documentElement.lang = current;
  document.documentElement.dir = ["ar","fa"].includes(current) ? "rtl" : "ltr";
}

export function lang() {
  return current;
}

export function t(ru, en) {
  return current === "ru" ? ru : current === "en" ? en : (window.WVWI18n?.translate(ru,current,en) || en);
}

export function languageOptions(selected) {
  return window.WVWI18n?.options(selected) || `<option value="ru">Русский</option><option value="en">English</option>`;
}

const MONTHS = {
  ru: ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"],
  en: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
};
const WEEKDAYS = {
  ru: ["пн", "вт", "ср", "чт", "пт", "сб", "вс"],
  en: ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"],
};

export function monthName(index) {
  return new Intl.DateTimeFormat(current,{month:"long"}).format(new Date(2026,index,1));
}

export function weekdayShort(index) {
  return new Intl.DateTimeFormat(current,{weekday:"short"}).format(new Date(2026,0,5+index));
}

export function formatBytes(value) {
  const number = Number(value) || 0;
  if (number < 1024) return `${number} ${t("Б","B")}`;
  const units = current === "ru" ? ["КБ", "МБ", "ГБ", "ТБ"] : ["KB", "MB", "GB", "TB"];
  let size = number / 1024;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size >= 10 ? size.toFixed(0) : size.toFixed(1)} ${units[index]}`;
}

export function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const unit=(n,u)=>new Intl.NumberFormat(current,{style:"unit",unit:u,unitDisplay:"short"}).format(n);
  if (hours) return `${unit(hours,"hour")} ${unit(minutes,"minute")}`;
  if (minutes) return unit(minutes,"minute");
  return unit(total,"second");
}

export function formatUptime(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const unit=(n,u)=>new Intl.NumberFormat(current,{style:"unit",unit:u,unitDisplay:"short"}).format(n);
  if (days) return `${unit(days,"day")} ${unit(hours,"hour")}`;
  if (hours) return `${unit(hours,"hour")} ${unit(minutes,"minute")}`;
  return unit(minutes,"minute");
}

export function formatDate(value, options = {}) {
  if (!value) return "—";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString(current, {
    day: "2-digit",
    month: "short",
    year: options.year === false ? undefined : "numeric",
    hour: options.time === false ? undefined : "2-digit",
    minute: options.time === false ? undefined : "2-digit",
  });
}

export function formatTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleTimeString(current, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/** Русские/английские формы множественного числа. */
export function plural(count, ru, en) {
  const n = Math.abs(Number(count) || 0);
  if (current !== "ru") return t(ru[2],n === 1 ? en[0] : en[1]);
  const mod100 = n % 100;
  const mod10 = n % 10;
  if (mod100 > 10 && mod100 < 20) return ru[2];
  if (mod10 > 1 && mod10 < 5) return ru[1];
  if (mod10 === 1) return ru[0];
  return ru[2];
}
