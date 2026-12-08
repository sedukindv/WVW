import { t } from "./i18n.js";
import { esc, icon } from "./ui.js";

export const PORTS = { dvrip: 34567, onvif: 80, rtsp: 554 };
const protocolName = { dvrip: "XMEye / DVRIP", onvif: "ONVIF", rtsp: "RTSP" };
export const deviceField = (label, control) => `<label class="field"><span class="field-label">${esc(label)}</span>${control}</label>`;

export function connectionFields(seed, editing = false) {
  const firstProtocol = seed.protocol || "onvif";
  const firstKind = seed.kind || "camera";
  const field = deviceField;
  return `
          <legend class="field-label">${esc(t("Тип устройства", "Device type"))}</legend>
          <div class="device-type-options">${[
            ["camera", "webcam", t("IP-камера", "IP camera"), t("Один видеоканал", "One video channel")],
            ["nvr", "server", t("Регистратор", "Recorder"), t("Выбор каналов устройства", "Select device channels")],
          ].filter(([kind]) => !editing || kind === firstKind).map(([kind, glyph, title, description]) => `<${editing ? "div" : "label"} class="device-type-option${editing ? " is-current" : ""}">
            ${editing ? "" : `<input type="radio" name="kind" value="${kind}" ${firstKind === kind ? "checked" : ""}>`}
            ${icon(glyph)}<span><strong>${esc(title)}</strong><small>${esc(description)}</small></span>
          </${editing ? "div" : "label"}>`).join("")}</div>
          <div class="form-grid">
            ${field(t("Название", "Name"), `<input class="input" name="name" required maxlength="80" value="${esc(seed.name || "")}" placeholder="${esc(t("Например, Склад", "For example, Warehouse"))}">`)}
            ${field(t("Адрес устройства", "Device address"), `<input class="input" name="host" required maxlength="253" value="${esc(seed.host || "")}" placeholder="192.168.1.64" spellcheck="false">`)}
            ${field(t("Протокол", "Protocol"), `<select class="select" name="protocol">${Object.entries(protocolName).map(([id, name]) => `<option value="${id}" ${id === firstProtocol ? "selected" : ""} ${editing && (firstKind === "nvr" && id === "rtsp" || seed.channels.length && (firstProtocol === "dvrip") !== (id === "dvrip")) ? "disabled" : ""}>${name}</option>`).join("")}</select>`)}
            ${field(t("Порт управления", "Control port"), `<input class="input" name="port" type="number" min="1" max="65535" required value="${esc(seed.port || PORTS[firstProtocol])}">`)}
            ${field(t("Логин устройства", "Device login"), `<input class="input" name="username" maxlength="80" value="${esc(seed.username || "")}" autocomplete="off" spellcheck="false">`)}
            ${field(t("Пароль устройства", "Device password"), `<input class="input" name="password" type="password" autocomplete="new-password" ${editing && seed.has_password ? `placeholder="${esc(t("Пусто · сохранить текущий", "Leave blank to keep current"))}"` : ""}>`)}
          </div>
          <details class="device-add-advanced disclosure">
            <summary>${esc(t("Дополнительные параметры", "Advanced options"))}</summary>
            <div class="form-grid">
              ${field(t("Порт RTSP", "RTSP port"), `<input class="input" name="rtsp_port" type="number" min="1" max="65535" required value="${esc(seed.rtsp_port || 554)}">`)}
              ${editing ? "" : field(t("Путь видеопотока", "Stream path"), '<input class="input" name="main_path" placeholder="/Streaming/Channels/101" spellcheck="false">')}
              ${field(t("Производитель", "Vendor"), `<input class="input" name="vendor" maxlength="80" value="${esc(seed.vendor || "")}">`)}
              ${field(t("Модель", "Model"), `<input class="input" name="model" maxlength="80" value="${esc(seed.model || "")}">`)}
            </div>
            <label class="device-add-check"><input type="checkbox" name="events_enabled" ${seed.events_enabled !== false ? "checked" : ""}>${esc(t("Получать события и тревоги", "Receive events and alarms"))}</label>
          </details>
  `;
}

export function connectionPayload(fields) {
  const protocol = fields.protocol.value;
  return {
    protocol, name: fields.name.value.trim(), host: fields.host.value.trim(),
    port: protocol === "rtsp" ? Number(fields.rtsp_port.value) : Number(fields.port.value),
    rtsp_port: Number(fields.rtsp_port.value), username: fields.username.value,
    vendor: fields.vendor.value.trim(), model: fields.model.value.trim(),
    events_enabled: protocol !== "rtsp" && fields.events_enabled.checked,
    ...(fields.password.value ? { password: fields.password.value } : {}),
  };
}
