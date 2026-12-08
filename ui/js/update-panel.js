import { api } from "./api.js";
import { state } from "./store.js";
import { confirmDialog, esc, icon, toast } from "./ui.js";
import { t } from "./i18n.js";

export function renderUpdates(holder) {
  holder.innerHTML = `<div class="settings-section-head"><h2>${esc(t("Обновление WVW", "Update WVW"))}</h2></div>
    <div class="card"><div class="card-head"><h3>${esc(t("Установленная версия", "Installed version"))}</h3><span class="badge mono">${esc(state.boot.version)}</span></div>
    <div class="row" style="flex-wrap:wrap"><button class="btn" data-check-release>${icon("refresh-cw")}${esc(t("Проверить обновление", "Check for updates"))}</button>
      <label class="btn">${icon("upload")}${esc(t("Выбрать пакет ZIP", "Choose package ZIP"))}<input type="file" accept=".zip" data-release-file hidden></label></div>
    <p class="small muted" data-release-result role="status" style="margin-top:12px"></p><pre class="small muted" data-release-notes style="white-space:pre-wrap"></pre>
    <button class="btn" data-download-release hidden>${esc(t("Подготовить обновление", "Prepare update"))}</button></div>
    <div class="card" data-package hidden></div>`;
  const result = holder.querySelector("[data-release-result]");
  const notes = holder.querySelector("[data-release-notes]");
  const download = holder.querySelector("[data-download-release]");
  const packageHolder = holder.querySelector("[data-package]");
  const showPackage = summary => {
    if (!holder.isConnected) return;
    packageHolder.hidden = false;
    packageHolder.innerHTML = `<h3>${esc(t("Пакет проверен", "Package verified"))}</h3><dl class="kv">
      <dt>${esc(t("Версия", "Version"))}</dt><dd>${esc(summary.version)}</dd><dt>${esc(t("Файлов", "Files"))}</dt><dd>${summary.files}</dd>
      <dt>SHA-256</dt><dd class="small mono">${esc(summary.sha256)}</dd></dl>
      <p class="small muted">${esc(t("Перед заменой WVW сохранит конфигурацию. Если новая версия не пройдёт проверку запуска, программа восстановит предыдущие файлы и конфигурацию.", "WVW saves the configuration before replacement. If startup verification fails, it restores the previous files and configuration."))}</p>
      <button class="btn btn-primary" data-install style="margin-top:12px" ${summary.apply_available ? "" : "disabled"}>${esc(t("Установить и перезапустить", "Install and restart"))}</button>
      ${summary.apply_available ? "" : `<p class="hint">${esc(t("Для установки запустите WVW через python app.py.", "Start WVW through python app.py to install packages."))}</p>`}`;
    packageHolder.querySelector("[data-install]").onclick = async event => {
      const button = event.currentTarget;
      const confirmed = await confirmDialog({
        title: t(`Установить WVW ${summary.version}?`, `Install WVW ${summary.version}?`),
        text: t("Служба завершит текущие медиасеансы, установит проверенный пакет и перезапустится.", "The service will finish current media sessions, install the verified package and restart."),
        confirm: t("Установить", "Install"),
      });
      if (!confirmed) return;
      button.disabled = true;
      try {
        await api.post("/api/aurora/updates/" + summary.id + "/apply", { confirm: true, sha256: summary.sha256 });
        packageHolder.insertAdjacentHTML("beforeend", `<p role="status">${esc(t("Обновление выполняется. После запуска новой версии обновите страницу.", "Update is running. Reload this page after the new version starts."))}</p>
          <button class="btn" data-reload>${esc(t("Открыть WVW", "Open WVW"))}</button>`);
        packageHolder.querySelector("[data-reload]").onclick = () => location.reload();
      } catch (error) { toast(error.message, "error"); button.disabled = false; }
    };
  };
  holder.querySelector("[data-check-release]").onclick = async event => {
    event.currentTarget.disabled = true;
    result.textContent = t("Проверяем выпуски GitHub…", "Checking GitHub releases…");
    download.hidden = true;
    try {
      const response = await api.post("/api/aurora/system/update/check");
      if (!holder.isConnected) return;
      result.textContent = response.message || "";
      notes.textContent = response.notes || "";
      download.hidden = !response.installable;
    } catch (error) { if (holder.isConnected) result.textContent = error.data?.message || error.message; }
    finally { if (holder.isConnected) holder.querySelector("[data-check-release]").disabled = false; }
  };
  holder.querySelector("[data-release-file]").onchange = async event => {
    const file = event.target.files[0];
    if (!file) return;
    packageHolder.hidden = true;
    try {
      if (file.size > 64 * 1024 * 1024) throw new Error(t("ZIP должен быть до 64 МБ", "ZIP limit is 64 MB"));
      result.textContent = t("Проверяем пакет…", "Verifying package…");
      showPackage(await api.upload("/api/aurora/updates/inspect", file));
      result.textContent = "";
    } catch (error) { result.textContent = error.message; }
    finally { event.target.value = ""; }
  };
  download.onclick = async () => {
    download.disabled = true;
    try {
      result.textContent = t("Скачиваем и проверяем пакет…", "Downloading and verifying package…");
      showPackage(await api.post("/api/aurora/updates/download"));
      result.textContent = "";
    } catch (error) { result.textContent = error.message; }
    finally { download.disabled = false; }
  };
}
