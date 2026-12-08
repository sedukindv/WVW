import { pageHeader } from "../workspace.js";
import { request } from "../api.js";
import { state } from "../store.js";
import { esc, icon, toast } from "../ui.js";
import { t } from "../i18n.js";
import { installCompatIcons } from "../compat-icons.js";

await import("/static/devices.js");

export function render(container, ctx) {
  const requested = ctx.query.device;
  const device = state.devices.find(item => item.id === requested || item.channels.some(channel => channel.id === requested));
  const heading = device?.name || t("Управление устройствами", "Device management");
  const description = device
    ? `${device.host} · ${device.protocol.toUpperCase()} · ${t("Параметры подключения, видео и обслуживания", "Connection, video and maintenance settings")}`
    : t("Настраивайте камеры и регистраторы через DVRIP и ONVIF.", "Configure cameras and recorders over DVRIP and ONVIF.");
  container.innerHTML = pageHeader(heading, description, `<a class="btn" href="${device ? '#/config' : '#/devices'}">${icon(device ? 'arrow-left' : 'list-tree')}${esc(device ? t("Все устройства", "All devices") : t("Реестр устройств", "Device inventory"))}</a>`);
  if (!device) {
    container.insertAdjacentHTML('beforeend', `<div class="search catalog-search">${icon('search')}<input class="input" aria-label="${esc(t('Поиск устройств', 'Find devices'))}" placeholder="${esc(t('Название или IP', 'Name or IP'))}"></div><div class="hardware-catalog"></div>`);
    const list = container.querySelector('.hardware-catalog');
    const search = container.querySelector('input');
    const paint = () => {
      const query = search.value.trim().toLowerCase();
      list.innerHTML = state.devices.filter(item => `${item.name} ${item.host}`.toLowerCase().includes(query)).map(item => `<article class="hardware-entry">
        <span class="device-glyph">${icon(item.kind === 'nvr' ? 'server' : 'camera')}</span>
        <div><h2>${esc(item.name)}</h2><p class="small dim device-address">${esc(item.host)} · ${esc(item.protocol.toUpperCase())}</p></div>
        <a class="btn" href="#/config?device=${encodeURIComponent(item.id)}">${icon('settings')}${esc(t('Настроить', 'Configure'))}</a>
      </article>`).join('') || `<div class="empty">${esc(t('Устройства не найдены', 'No devices found'))}</div>`;
    };
    search.oninput = paint;
    paint();
    return;
  }
  if (device.protocol === 'rtsp') {
    container.insertAdjacentHTML('beforeend', `<div class="card"><h2>RTSP</h2><p>${esc(t('Этот источник предоставляет видеопоток. Подключите устройство через ONVIF или DVRIP для управления его настройками.', 'This source provides video. Use ONVIF or DVRIP to manage device settings.'))}</p></div>`);
    return;
  }
  const member = device.channels.find(channel => channel.id === requested) || device.channels[0];
  const cam = { id: member?.id || device.id, name: member?.name || device.name, recorder_id: device.id, recorder_name: device.name,
    protocol: device.protocol, ip: device.host, port: device.port, rtsp_port: device.rtsp_port, channel: (member?.number || 1) - 1,
    rtsp_path: member?.main_path || '', profile_token: member?.profile_token || '', device_kind: device.kind === 'nvr' ? 'recorder' : 'camera' };
  const holder = document.createElement('div');
  container.append(holder);
  installCompatIcons();
  const dispose = window.VWSDevices.mount({ root: holder, cameras: [cam], selectedId: cam.id, inline: true,
    isAdmin: state.user.role === 'admin', language: state.user.language, api: request,
    onError: message => toast(message, 'error'), onSuccess: message => toast(message, 'ok') });
  return { destroy: dispose };
}
