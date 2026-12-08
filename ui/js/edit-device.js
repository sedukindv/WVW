import { api } from "./api.js";
import { connectionFields, connectionPayload, deviceField, PORTS } from "./device-connection.js";
import { t } from "./i18n.js";
import { esc, icon, modal } from "./ui.js";

export function editDevice(device, onUpdated) {
  if (!device) return;
  const channels = new Map(device.channels.map(channel => [channel.id, channel]));
  const changes = new Map();
  let current = device.channels[0]?.id;
  let section = "connection";
  let pending = false;
  modal({
    title: t("Подключение устройства", "Device connection"),
    wide: true,
    closeOnBackdrop: false,
    body: `<form id="device-edit-form" class="device-add-form">
      <div class="device-edit-tabs segmented" aria-label="${esc(t("Редактирование устройства", "Edit device"))}">
        <button type="button" data-edit-section="connection" aria-pressed="true" class="is-active">${icon("settings-2")}${esc(t("Подключение", "Connection"))}</button>
        <button type="button" data-edit-section="channels" aria-pressed="false">${icon("video")}${esc(t("Каналы", "Channels"))} <span class="badge">${channels.size}</span></button>
      </div>
      <fieldset data-edit-panel="connection" class="device-add-fields">${connectionFields(device, true)}</fieldset>
      <fieldset data-edit-panel="channels" class="device-add-fields" hidden disabled>
        ${device.kind === "nvr" ? `<div class="channel-discovery">
          <button type="button" class="btn" data-find-channels>${icon("search")}${esc(t("Найти новые каналы", "Find new channels"))}</button>
          <div data-found-channels></div>
        </div>` : ""}
        <div class="device-channel-editor" data-channel-editor ${channels.size ? "" : "hidden"}>
          <div class="col">
            <div class="search">${icon("search")}<input class="input input-sm" type="search" data-edit-channel-search aria-label="${esc(t("Поиск канала", "Find channel"))}" placeholder="${esc(t("Имя или номер канала", "Channel name or number"))}"></div>
            <div class="device-edit-channel-list" data-edit-channel-list aria-label="${esc(t("Каналы устройства", "Device channels"))}"></div>
          </div>
          <div class="device-edit-channel-fields" data-edit-channel-fields></div>
        </div><p class="dim" data-no-channels ${channels.size ? "hidden" : ""}>${esc(t("Каналы не добавлены", "No channels added"))}</p>
      </fieldset>
    </form>`,
    footer: `<p class="device-add-status" data-feedback role="status" hidden></p><span class="spacer"></span>
      <button type="button" class="btn" data-cancel>${esc(t("Закрыть", "Close"))}</button>
      <button type="submit" class="btn btn-primary" form="device-edit-form" data-save></button>`,
    onMount(root, close) {
      const find = selector => root.querySelector(selector);
      const form = find("form");
      const fields = form.elements;
      const submit = find("[data-save]");
      const feedback = find("[data-feedback]");
      const connection = find('[data-edit-panel="connection"]');
      const search = find("[data-edit-channel-search]");
      const list = find("[data-edit-channel-list]");
      const editor = find("[data-edit-channel-fields]");
      const discovered = find("[data-found-channels]");
      const lookupButton = find("[data-find-channels]");
      const devicePath = `/api/aurora/devices/${encodeURIComponent(device.id)}`;
      const original = channel => ({
        name: channel.name, main_path: channel.main_path || "", sub_path: channel.sub_path || "",
        hidden: channel.channel_hidden ?? channel.hidden, enabled: channel.enabled, events_enabled: channel.events_enabled,
      });
      let previousProtocol = fields.protocol.value;
      const ports = { ...PORTS, [previousProtocol]: fields.port.value };
      const announce = (message = "", error = false) => {
        feedback.textContent = message;
        feedback.hidden = !message;
        feedback.classList.toggle("is-error", error);
      };
      const syncProtocol = () => {
        const protocol = fields.protocol.value;
        if (protocol !== previousProtocol) {
          ports[previousProtocol] = fields.port.value;
          fields.port.value = ports[protocol];
          previousProtocol = protocol;
        }
        const rtsp = protocol === "rtsp";
        fields.port.closest("label").hidden = fields.port.disabled = rtsp;
        fields.events_enabled.closest("label").hidden = fields.events_enabled.disabled = rtsp;
        if (rtsp) connection.querySelector("details").open = true;
      };
      const paint = () => {
        find("[data-channel-editor]").hidden = !channels.size;
        find("[data-no-channels]").hidden = Boolean(channels.size);
        find('[data-edit-section="channels"] .badge').textContent = String(channels.size);
        root.querySelectorAll("[data-edit-panel]").forEach(panel => {
          panel.hidden = panel.dataset.editPanel !== section;
          panel.disabled = panel.hidden || pending;
        });
        root.querySelectorAll("[data-edit-section]").forEach(button => {
          const active = button.dataset.editSection === section;
          button.disabled = pending;
          button.classList.toggle("is-active", active);
          button.setAttribute("aria-pressed", String(active));
        });
        submit.disabled = pending || (section === "channels" && !changes.size);
        submit.innerHTML = icon("check") + esc(section === "connection"
          ? t("Сохранить подключение", "Save connection")
          : t("Сохранить каналы", "Save channels") + (changes.size ? ` · ${changes.size}` : ""));
      };
      const paintList = () => {
        if (!list) return;
        const query = search.value.trim().toLowerCase();
        const scroll = list.scrollTop;
        list.innerHTML = [...channels.values()].filter(channel =>
          String(channel.number).includes(query) || (changes.get(channel.id)?.name ?? channel.name).toLowerCase().includes(query)
        ).map(channel => `<button type="button" data-edit-channel="${esc(channel.id)}" aria-pressed="${channel.id === current}">
          <span class="mono small dim">${String(channel.number).padStart(2, "0")}</span>
          <span>${esc(changes.get(channel.id)?.name || channel.name)}</span>${changes.has(channel.id) ? '<span class="dot" aria-hidden="true"></span>' : ""}
        </button>`).join("") || `<p class="dim">${esc(t("Каналы не найдены", "No channels found"))}</p>`;
        list.scrollTop = scroll;
      };
      const paintChannel = () => {
        const channel = channels.get(current);
        if (!channel) return;
        const value = { ...original(channel), ...changes.get(current) };
        const checkbox = (key, label) => `<label class="device-add-check"><input type="checkbox" data-channel-field="${key}" ${value[key] ? "checked" : ""}>${esc(label)}</label>`;
        const path = key => `<input class="input" data-channel-field="${key}" value="${esc(value[key])}" placeholder="/Streaming/Channels/101" maxlength="2000" spellcheck="false">`;
        editor.innerHTML = `<h3>${esc(t("Канал", "Channel"))} ${channel.number}</h3>
          ${deviceField(t("Название канала", "Channel name"), `<input class="input" data-channel-field="name" value="${esc(value.name)}" maxlength="150" ${channel.can_edit ? "" : "disabled"}>`)}
          ${channel.can_edit && channel.can_manage ? `
            ${deviceField(t("Путь основного потока", "Main stream path"), path("main_path"))}
            ${deviceField(t("Путь дополнительного потока", "Secondary stream path"), path("sub_path"))}
            <div>${checkbox("enabled", t("Канал включён", "Channel enabled"))}${checkbox("hidden", t("Скрыть канал", "Hide channel"))}${checkbox("events_enabled", t("Получать события канала", "Receive channel events"))}</div>
          ` : `<p class="small dim">${esc(channel.can_edit ? t("Доступно редактирование названия.", "The channel name is editable.") : t("Канал доступен для просмотра.", "This channel is read-only."))}</p>`}`;
      };

      fields.protocol.onchange = syncProtocol;
      connection.addEventListener("invalid", event => {
        const details = event.target.closest("details");
        if (details) details.open = true;
      }, true);
      root.querySelectorAll("[data-edit-section]").forEach(button => button.onclick = () => {
        section = button.dataset.editSection;
        announce();
        paintList();
        paintChannel();
        paint();
      });
      if (search) search.oninput = paintList;
      if (list) list.onclick = event => {
        const button = event.target.closest("[data-edit-channel]");
        if (!button) return;
        current = button.dataset.editChannel;
        announce();
        paintList();
        paintChannel();
        list.querySelector("[aria-pressed=true]")?.focus({ preventScroll: true });
      };
      if (editor) editor.oninput = event => {
        const input = event.target;
        const key = input.dataset.channelField;
        if (!key) return;
        const draft = changes.get(current) || {};
        const value = input.type === "checkbox" ? input.checked : input.value;
        if (value === original(channels.get(current))[key]) delete draft[key];
        else draft[key] = value;
        if (Object.keys(draft).length) changes.set(current, draft);
        else changes.delete(current);
        paint();
      };
      find("[data-cancel]").onclick = close;

      if (lookupButton) lookupButton.onclick = async () => {
        pending = true;
        paint();
        announce(t("Читаем список каналов регистратора…", "Reading recorder channels…"));
        discovered.replaceChildren();
        try {
          const result = await api.post(`${devicePath}/probe-channels`, {});
          const available = result.channels.filter(channel => !channel.existing_id);
          if (!root.isConnected) return;
          if (!available.length) {
            announce(t("Все найденные каналы уже добавлены.", "All discovered channels are already added."));
            return;
          }
          announce();
          discovered.innerHTML = `<div class="device-add-channel-list">${available.map((channel, index) =>
            `<label class="device-add-check"><input type="checkbox" value="${index}" checked><span>${esc(channel.name)}</span></label>`
          ).join("")}</div>
            <button type="button" class="btn btn-primary" data-import-channels>${icon("plus")}${esc(t("Добавить выбранные", "Add selected"))}</button>`;
          const add = discovered.querySelector("[data-import-channels]");
          const checked = () => [...discovered.querySelectorAll("input:checked")];
          discovered.onchange = () => { add.disabled = !checked().length; };
          add.onclick = async () => {
            const selected = checked().map(input => {
              const channel = available[Number(input.value)];
              return { source_key: channel.source_key, name: channel.name };
            });
            if (!selected.length) return;
            pending = true;
            paint();
            try {
              const saved = await api.post(`${devicePath}/sync-channels`, { probe_token: result.probe_token, selected });
              saved.channels.forEach(channel => channels.set(channel.id, channel));
              current ||= saved.channels[0]?.id;
              discovered.replaceChildren();
              announce(t(`Добавлено каналов: ${saved.added}`, `Channels added: ${saved.added}`));
              paintList();
              paintChannel();
              await onUpdated?.();
            } catch (error) {
              announce(error.message, true);
            } finally {
              pending = false;
              if (root.isConnected) paint();
            }
          };
        } catch (error) {
          announce(error.message, true);
        } finally {
          pending = false;
          if (root.isConnected) paint();
        }
      };

      form.onsubmit = async event => {
        event.preventDefault();
        if (pending) return;
        const data = connectionPayload(fields);
        if (section === "connection" && (!data.name || !data.host)) {
          announce(t("Укажите название и адрес устройства.", "Enter a device name and address."), true);
          return;
        }
        if (section === "channels") {
          for (const [id, patch] of changes) {
            const invalid = ("name" in patch && !patch.name.trim()) ||
              ["main_path", "sub_path"].some(key => patch[key]?.trim() && !patch[key].trim().startsWith("/"));
            if (invalid) {
              current = id;
              paintList();
              paintChannel();
              announce(t(`Канал ${channels.get(id).number}: укажите название и начните пути потоков с /.`, `Channel ${channels.get(id).number}: enter a name and start stream paths with /.`), true);
              return;
            }
          }
        }
        pending = true;
        paint();
        announce();
        let saved = 0;
        try {
          if (section === "connection") {
            await api.put(devicePath, data);
            saved++;
            fields.password.value = "";
            discovered?.replaceChildren();
            announce(t("Подключение сохранено", "Connection saved"));
          } else {
            for (const [id, draft] of changes) {
              const patch = Object.fromEntries(Object.entries(draft).map(([key, value]) => [key, typeof value === "string" ? value.trim() : value]));
              const result = await api.put(`/api/aurora/channels/${encodeURIComponent(id)}`, patch);
              channels.set(id, result.channel);
              changes.delete(id);
              saved++;
            }
            announce(t(`Каналы сохранены: ${saved}`, `Channels saved: ${saved}`));
          }
        } catch (error) {
          announce(saved ? t(`Сохранено каналов: ${saved}. `, `Channels saved: ${saved}. `) + error.message : error.message, true);
        } finally {
          if (saved) await onUpdated?.();
          pending = false;
          if (root.isConnected) {
            paintList();
            paintChannel();
            paint();
          }
        }
      };
      syncProtocol();
      paint();
    },
  });
}
