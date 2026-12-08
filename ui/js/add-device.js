import { api } from "./api.js";
import { t } from "./i18n.js";
import { esc, icon, modal, toast } from "./ui.js";

import { PORTS, connectionFields, connectionPayload } from "./device-connection.js";

export function addDevice({ seed = {}, onAdded }) {
  const firstProtocol = seed.protocol || "onvif";
  modal({
    title: t("Добавить устройство", "Add device"),
    wide: true,
    closeOnBackdrop: false,
    body: `
      <form id="device-add-form" class="device-add-form">
        <p class="device-add-step small" data-step></p>
        <fieldset data-connection class="device-add-fields">
          ${connectionFields(seed)}
        </fieldset>
        <section data-channels hidden></section>
      </form>`,
    footer: `
      <p class="device-add-status" data-feedback role="status" hidden></p>
      <button type="button" class="btn" data-back hidden>${icon("arrow-left")}${esc(t("К подключению", "Back to connection"))}</button>
      <span class="spacer"></span>
      <button type="button" class="btn" data-cancel>${esc(t("Отмена", "Cancel"))}</button>
      <button type="submit" class="btn btn-primary" data-submit form="device-add-form"></button>`,
    onMount(root, close) {
      const find = selector => root.querySelector(selector);
      const form = find("form");
      const fields = form.elements;
      const connection = find("[data-connection]");
      const channels = find("[data-channels]");
      const feedback = find("[data-feedback]");
      const back = find("[data-back]");
      const submit = find("[data-submit]");
      const ports = { ...PORTS, [firstProtocol]: Number(fields.port.value) };
      let protocol = firstProtocol;
      let discovery = null;
      let pending = false;

      const announce = (text = "", error = false) => {
        feedback.hidden = !text;
        feedback.textContent = text;
        feedback.classList.toggle("is-error", error);
      };
      const isRecorder = () => fields.kind.value === "nvr";
      const selected = () => Array.from(channels.querySelectorAll("[data-channel]:checked"));
      const paintActions = () => {
        const choosing = discovery !== null;
        const recorder = isRecorder();
        find("[data-step]").textContent = recorder
          ? choosing ? t("2 из 2 · Каналы регистратора", "2 of 2 · Recorder channels") : t("1 из 2 · Подключение", "1 of 2 · Connection")
          : t("Подключение камеры", "Camera connection");
        const label = pending
          ? recorder && !choosing ? t("Читаем каналы…", "Reading channels…") : t("Добавляем…", "Adding…")
          : recorder && !choosing ? t("Найти каналы", "Find channels") : t("Добавить устройство", "Add device");
        submit.innerHTML = icon(recorder && !choosing ? "search" : "plus") + esc(label);
        submit.disabled = pending || (choosing && !selected().length);
        connection.disabled = pending || choosing;
        connection.hidden = choosing;
        channels.hidden = !choosing;
        back.hidden = !choosing;
        back.disabled = pending;
        const list = find("[data-channel-fields]");
        if (list) list.disabled = pending;
      };

      function syncProtocol() {
        fields.protocol.querySelector('option[value="rtsp"]').disabled = isRecorder();
        if (isRecorder() && fields.protocol.value === "rtsp") fields.protocol.value = "onvif";
        if (protocol !== fields.protocol.value) {
          ports[protocol] = Number(fields.port.value) || PORTS[protocol];
          protocol = fields.protocol.value;
          fields.port.value = ports[protocol];
        }
        const rtsp = protocol === "rtsp";
        fields.port.closest("label").hidden = fields.port.disabled = rtsp;
        fields.events_enabled.closest("label").hidden = fields.events_enabled.disabled = rtsp;
        fields.main_path.closest("label").hidden = fields.main_path.disabled = isRecorder();
        if (rtsp) fields.main_path.closest("details").open = true;
        paintActions();
      }

      const payload = () => ({ ...connectionPayload(fields), kind: fields.kind.value });

      function updateChannelSelection() {
        const count = selected().length;
        const all = find("[data-select-all]");
        all.checked = count === discovery.channels.length;
        all.indeterminate = count > 0 && !all.checked;
        find("[data-count]").textContent = `${count} / ${discovery.channels.length}`;
        paintActions();
      }

      function showChannels() {
        channels.innerHTML = `<fieldset class="device-add-fields" data-channel-fields>
          <legend class="field-label">${esc(t("Каналы для добавления", "Channels to add"))}</legend>
          <label class="device-add-check device-add-all"><input type="checkbox" data-select-all>
            <strong>${esc(t("Выбрать все", "Select all"))}</strong><span class="badge" data-count></span>
          </label>
          <div class="device-add-channel-list">${discovery.channels.map((channel, index) => `<label class="device-add-check">
            <input type="checkbox" data-channel="${index}" checked>${icon("video")}<span>${esc(channel.name)}</span>
          </label>`).join("")}</div>
        </fieldset>`;
        channels.onchange = event => {
          if (event.target.matches("[data-select-all]")) {
            channels.querySelectorAll("[data-channel]").forEach(input => { input.checked = event.target.checked; });
          }
          updateChannelSelection();
        };
        updateChannelSelection();
      }

      fields.kind.forEach(input => input.onchange = syncProtocol);
      fields.protocol.onchange = syncProtocol;
      back.onclick = () => {
        discovery = null;
        channels.innerHTML = "";
        announce();
        paintActions();
        fields.host.focus();
      };
      find("[data-cancel]").onclick = close;
      connection.addEventListener("invalid", event => {
        const details = event.target.closest("details");
        if (details) details.open = true;
      }, true);
      form.onsubmit = async event => {
        event.preventDefault();
        if (pending) return;
        const data = payload();
        if (!data.name || !data.host) {
          announce(t("Укажите название и адрес устройства.", "Enter a name and device address."), true);
          return;
        }
        if (discovery) {
          data.probe_token = discovery.probe_token;
          data.selected = selected().map(input => {
            const channel = discovery.channels[Number(input.dataset.channel)];
            return { source_key: channel.source_key, name: channel.name };
          });
          if (!data.selected.length) return;
        } else if (!isRecorder()) {
          data.channels = [{ number: 1, name: data.name, main_path: fields.main_path.value.trim() }];
        }
        pending = true;
        paintActions();
        announce();
        try {
          if (data.kind === "nvr" && !discovery) {
            const answer = await api.post("/api/aurora/devices/probe", data);
            if (!root.isConnected) return;
            if (!answer.channels?.length) {
              announce(t("Устройство не вернуло каналы. Проверьте параметры подключения.", "The device returned no channels. Check the connection settings."), true);
              return;
            }
            discovery = answer;
            showChannels();
            return;
          }
          const result = await api.post("/api/aurora/devices", data);
          let reachability;
          if (result.device?.id) {
            announce(t("Устройство добавлено. Проверяем доступность…", "Device added. Checking reachability…"));
            try {
              reachability = await api.post(`/api/aurora/devices/${encodeURIComponent(result.device.id)}/check`, {});
            } catch (error) {
              reachability = { ok: false, reason: error.message };
            }
          }
          close();
          const count = result.device?.channels?.length;
          if (reachability) {
            toast(reachability.ok
              ? t("Устройство добавлено · сетевой порт отвечает", "Device added · network port reachable")
              : t("Устройство добавлено · ", "Device added · ") + reachability.reason, reachability.ok ? "ok" : "warn");
          } else {
            toast(count ? t(`Устройство добавлено · каналов: ${count}`, `Device added · channels: ${count}`) : t("Устройство добавлено", "Device added"), "ok");
          }
          await onAdded?.();
        } catch (error) {
          if (root.isConnected) announce(error.message, true);
          else toast(error.message, "error");
        } finally {
          if (root.isConnected) {
            pending = false;
            paintActions();
            if (discovery) find("[data-select-all]").focus();
          }
        }
      };
      syncProtocol();
      fields.name.focus();
    },
  });
}
