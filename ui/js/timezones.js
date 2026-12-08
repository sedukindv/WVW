import { esc, icon } from "./ui.js";
import { t } from "./i18n.js";

const pattern = /^UTC([+-])(\d{2}):(\d{2})$/;
const key = minutes => {
  if (!minutes) return 'UTC';
  const absolute = Math.abs(minutes);
  return `UTC${minutes < 0 ? '-' : '+'}${String(Math.floor(absolute / 60)).padStart(2, '0')}:${String(absolute % 60).padStart(2, '0')}`;
};

export function offsetKey(zone) {
  if (!zone || zone === 'UTC') return 'UTC';
  const fixed = pattern.exec(zone);
  if (fixed) return key((fixed[1] === '-' ? -1 : 1) * (Number(fixed[2]) * 60 + Number(fixed[3])));
  try {
    const parts = new Intl.DateTimeFormat('en', { timeZone: zone, timeZoneName: 'shortOffset' }).formatToParts(new Date());
    const offset = /GMT([+-])(\d+)(?::(\d+))?/.exec(parts.find(part => part.type === 'timeZoneName')?.value || '');
    return offset ? key((offset[1] === '-' ? -1 : 1) * (Number(offset[2]) * 60 + Number(offset[3] || 0))) : 'UTC';
  } catch { return 'UTC'; }
}

export function timezonePicker(id, zone, inherit = '', name = '') {
  const selected = !zone && inherit ? '' : offsetKey(zone);
  const offsets = Array.from({ length: 105 }, (_, index) => key(-720 + index * 15));
  if (selected && !offsets.includes(selected)) offsets.push(selected);
  const options = offsets.map(value => {
    const parts = pattern.exec(value);
    const label = parts ? `UTC${parts[1]}${Number(parts[2])}${parts[3] === '00' ? '' : ':' + parts[3]}` : 'UTC+0';
    return [value, label];
  });
  if (inherit) options.unshift(['', inherit]);
  const label = t('Часовой пояс', 'Time zone');
  return `<div class="timezone-picker" data-timezone-picker>
    <span class="field-label" id="${id}-label">${esc(label)}</span>
    <input type="hidden" id="${id}" ${name ? `name="${name}"` : ''} value="${selected}">
    <details>
      <summary class="input" aria-labelledby="${id}-label ${id}-value">${icon('clock')}<span id="${id}-value" data-zone-value>${esc(options.find(([value]) => value === selected)[1])}</span>${icon('chevron-down')}</summary>
      <div class="timezone-options" role="group" aria-labelledby="${id}-label">
        ${options.map(([value, text]) => `<button type="button" data-zone="${value}" tabindex="${value === selected ? 0 : -1}" aria-pressed="${value === selected}"><span>${esc(text)}</span>${icon('check')}</button>`).join('')}
      </div>
    </details>
  </div>`;
}

export function bindTimezonePicker(scope) {
  const picker = scope.querySelector('[data-timezone-picker]');
  if (!picker) return;
  const field = picker.querySelector('input');
  const details = picker.querySelector('details');
  const summary = picker.querySelector('summary');
  const list = picker.querySelector('.timezone-options');
  const options = Array.from(list.querySelectorAll('[data-zone]'));
  const focusOption = option => {
    options.forEach(button => { button.tabIndex = button === option ? 0 : -1; });
    option.focus({ preventScroll: true });
    if (option.offsetTop < list.scrollTop) list.scrollTop = option.offsetTop;
    else if (option.offsetTop + option.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = option.offsetTop + option.offsetHeight - list.clientHeight;
    }
  };
  const close = () => { details.open = false; summary.focus({ preventScroll: true }); };
  details.addEventListener('toggle', () => {
    if (details.open) focusOption(options.find(button => button.dataset.zone === field.value));
  });
  list.addEventListener('click', event => {
    const option = event.target.closest('[data-zone]');
    if (!option) return;
    field.value = option.dataset.zone;
    picker.querySelector('[data-zone-value]').textContent = option.querySelector('span').textContent;
    options.forEach(button => button.setAttribute('aria-pressed', String(button === option)));
    close();
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
  });
  details.addEventListener('keydown', event => {
    if (!details.open) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    const index = options.indexOf(event.target);
    const next = { ArrowDown: Math.min(options.length - 1, index + 1), ArrowUp: Math.max(0, index - 1), Home: 0, End: options.length - 1 }[event.key];
    if (index < 0 || next === undefined) return;
    event.preventDefault();
    focusOption(options[next]);
  });
}

export function timezoneFormat(locale, zone, options) {
  const offset = pattern.exec(zone);
  const minutes = offset ? (offset[1] === '-' ? -1 : 1) * (Number(offset[2]) * 60 + Number(offset[3])) : 0;
  const format = new Intl.DateTimeFormat(locale, { ...options, timeZone: offset ? 'UTC' : zone || 'UTC' });
  const shifted = date => new Date(+date + minutes * 60000);
  return { format: date => format.format(shifted(date)), formatToParts: date => format.formatToParts(shifted(date)) };
}
