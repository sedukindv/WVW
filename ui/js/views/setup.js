import { bindTimezonePicker, timezonePicker, timezoneFormat, offsetKey } from "../timezones.js";
import { api } from "../api.js";
import { brandImage } from "../branding.js";
import { languageOptions, setLang, t } from "../i18n.js";
import { state } from "../store.js";
import { esc, icon } from "../ui.js";

const profiles = {
  eco: { max_live: 4, max_record: 1, max_archive: 2, threads: 1, buffer_mb: 8 },
  balanced: { max_live: 16, max_record: 4, max_archive: 4, threads: 2, buffer_mb: 16 },
  performance: { max_live: 64, max_record: 8, max_archive: 8, threads: 8, buffer_mb: 64 },
};

function field(label, control) {
  return `<label class="field"><span>${esc(label)}</span>${control}</label>`;
}

function input(name, value, attributes = "") {
  return `<input class="input" name="${name}" value="${esc(value)}" ${attributes}>`;
}

function readImage(file) {
  if (!file) return Promise.resolve("");
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type) || file.size > 2 * 1024 * 1024) {
    throw new Error(t("Выберите PNG, JPEG или WebP до 2 МБ", "Choose PNG, JPEG or WebP up to 2 MB"));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error(t("Изображение не прочитано", "Cannot read image")));
    reader.readAsDataURL(file);
  });
}

export function render(container) {
  const boot = state.boot;
  const draft = {
    mode: "new", language: boot.general.language, timezone: offsetKey(boot.general.timezone),
    profile: "balanced", name: boot.branding.name, subtitle: boot.branding.subtitle,
    accent: boot.branding.accent, icon_color: boot.branding.icon_color, second: "#38bdb0",
    theme: "dark", logo: "", favicon: "", username: "", display_name: "", password: "", password_confirm: "",
  };
  let step = 0;
  let backup;
  let inspection;
  let completed = false;
  let restoreCompleted = false;
  const title = [
    ["Язык", "Language"], ["Установка", "Installation"], ["Время", "Time"],
    ["Профиль нагрузки", "Load profile"], ["Оформление", "Appearance"],
    ["Администратор", "Administrator"], ["Проверка параметров", "Review"],
  ];

  function page() {
    if (completed) {
      return `<h2>${esc(restoreCompleted ? t("Копия восстановлена", "Backup restored") : t("WVW готов к работе", "WVW is ready"))}</h2>
        <a href="https://github.com/sedukindv/WVW" rel="noopener noreferrer" target="_blank">${esc(t("Инструкция на GitHub", "GitHub documentation"))}</a>`;
    }
    if (step === 0) return field(t("Язык интерфейса", "Interface language"), `<select name="language" class="select">${languageOptions(draft.language)}</select>`);
    if (step === 1) {
      return `<div class="col">
        <label class="row"><input type="radio" name="mode" value="new" ${draft.mode === "new" ? "checked" : ""}>${esc(t("Новая установка", "New installation"))}</label>
        <label class="row"><input type="radio" name="mode" value="restore" ${draft.mode === "restore" ? "checked" : ""}>${esc(t("Восстановить из копии", "Restore a backup"))}</label>
        <label class="field" data-restore ${draft.mode === "new" ? "hidden" : ""}><span>${esc(t("Копия конфигурации ZIP", "Configuration ZIP"))}</span><input type="file" accept=".zip,application/zip" name="backup"></label>
        <p class="muted" data-inspection>${esc(inspection ? backupText(inspection) : "")}</p>
      </div>`;
    }
    if (step === 2) {
      return `<div class="col">
        ${timezonePicker("setup-timezone", draft.timezone, "", "timezone")}
        <p class="lead" data-clock>${esc(timezoneFormat(draft.language, draft.timezone, { dateStyle: "short", timeStyle: "medium" }).format(new Date(boot.server_time)))}</p>
        <button type="button" class="btn" data-check-clock>${icon("clock")}${esc(t("Сверить время сервера", "Check server time"))}</button>
        <span class="hint" data-clock-check>${esc(t("WVW использует системное время сервера.", "WVW uses the server system clock."))}</span>
      </div>`;
    }
    if (step === 3) {
      const labels = { eco: t("Экономичный", "Economy"), balanced: t("Сбалансированный", "Balanced"), performance: t("Производительный", "Performance") };
      return `<div class="profile-options">${Object.entries(profiles).map(([name, profile]) =>
        `<label class="choice"><input type="radio" name="profile" value="${name}" ${draft.profile === name ? "checked" : ""}><strong>${esc(labels[name])}</strong>
        <span>${esc(t("Просмотр", "Live"))} · ${profile.max_live} / ${esc(t("Запись", "Recording"))} · ${profile.max_record}</span></label>`).join("")}</div>`;
    }
    if (step === 4) {
      return `<div class="form-grid">
        ${field(t("Название", "Name"), input("name", draft.name, "required maxlength=40"))}
        ${field(t("Подпись", "Subtitle"), input("subtitle", draft.subtitle, "maxlength=80"))}
        ${field(t("Акцент", "Accent"), input("accent", draft.accent, 'type="color"'))}
        ${field(t("Цвет значков", "Icon color"), input("icon_color", draft.icon_color, 'type="color"'))}
        ${field(t("Дополнительный цвет", "Secondary color"), input("second", draft.second, 'type="color"'))}
        ${field(t("Тема", "Theme"), `<select class="select" name="theme"><option value="dark">${esc(t("Тёмная", "Dark"))}</option><option value="light" ${draft.theme === "light" ? "selected" : ""}>${esc(t("Светлая", "Light"))}</option></select>`)}
        ${field(t("Логотип", "Logo"), '<input type="file" name="logo" accept="image/png,image/jpeg,image/webp">')}
        ${field(t("Favicon", "Favicon"), '<input type="file" name="favicon" accept="image/png,image/jpeg,image/webp">')}
      </div>`;
    }
    if (step === 5) {
      return `<div class="form-grid">
        ${field(t("Логин", "Username"), input("username", draft.username, 'autocomplete="username" required maxlength="64"'))}
        ${field(t("Имя", "Name"), input("display_name", draft.display_name, "maxlength=80"))}
        ${field(t("Пароль", "Password"), input("password", draft.password, 'type="password" autocomplete="new-password" minlength="10" required'))}
        ${field(t("Повторите пароль", "Repeat password"), input("password_confirm", draft.password_confirm, 'type="password" autocomplete="new-password" minlength="10" required'))}
      </div>`;
    }
    return `<dl class="kv"><dt>${esc(t("Система", "System"))}</dt><dd>${esc(draft.name)}</dd>
      <dt>${esc(t("Часовой пояс", "Time zone"))}</dt><dd>${esc(draft.timezone)}</dd>
      <dt>${esc(t("Администратор", "Administrator"))}</dt><dd>${esc(draft.username)}</dd>
      <dt>Live</dt><dd>${profiles[draft.profile].max_live} ${esc(t("потоков", "streams"))}</dd></dl>`;
  }

  function backupText(info) {
    return t(`Устройств: ${info.recorders}. Камер: ${info.cameras}. Пользователей: ${info.users}. Видеостен: ${info.walls}.`,
      `Devices: ${info.recorders}. Cameras: ${info.cameras}. Users: ${info.users}. Walls: ${info.walls}.`);
  }

  function paint() {
    const headline = completed ? "" : `<h2>${esc(t(...title[step]))}</h2>`;
    const nextLabel = completed ? t("Открыть WVW", "Open WVW") :
      step === 6 ? t("Создать систему", "Create system") :
      step === 1 && draft.mode === "restore" ? t("Восстановить", "Restore") : t("Продолжить", "Continue");
    container.innerHTML = `<main class="setup-shell"><form class="setup-card">
      <header class="setup-head"><span class="brand-mark"><img src="${esc(draft.logo || brandImage(boot.branding))}" alt=""></span>
      <div><h1>${esc(draft.name || "WVW")}</h1><p class="small dim">${esc(t("Первый запуск", "First launch"))} · ${esc(boot.version)}</p></div></header>
      <progress class="setup-progress" max="7" value="${completed ? 7 : step + 1}" aria-label="${esc(t("Ход настройки", "Setup progress"))}"></progress>
      <section class="setup-step-body">${headline}${page()}</section>
      <p class="field-error" role="alert"></p>
      <div class="setup-controls"><button class="btn" type="button" data-back ${step === 0 || completed ? "hidden" : ""}>${icon("chevron-left")}${esc(t("Назад", "Back"))}</button>
      <span class="spacer"></span><button class="btn btn-primary" type="submit">${esc(nextLabel)}${icon("arrow-right")}</button></div>
    </form></main>`;
    const form = container.querySelector("form");
    bindTimezonePicker(form);
    const error = form.querySelector("[role=alert]");
    form.oninput = event => {
      const { name, value, type } = event.target;
      if (name in draft && type !== "file") draft[name] = value;
      if (name === "mode") { paint(); return; }
      if (name === "language") { setLang(value); paint(); return; }
      if (name === "theme") document.documentElement.dataset.theme = value;
      if (name === "accent") document.documentElement.style.setProperty("--accent", value);
      if (name === "icon_color") document.documentElement.style.setProperty("--icon-color", value);
      if (name === "second") document.documentElement.style.setProperty("--info", value);
      if (name === "timezone") form.querySelector("[data-clock]").textContent = timezoneFormat(draft.language, value, { dateStyle: "short", timeStyle: "medium" }).format(new Date(boot.server_time));
    };
    form.onchange = async event => {
      const file = event.target.files?.[0];
      if (!file) return;
      const submit = form.querySelector("[type=submit]");
      submit.disabled = true;
      error.textContent = "";
      try {
        if (event.target.name === "backup") {
          inspection = await api.upload("/api/aurora/setup/inspect", file);
          backup = file;
          form.querySelector("[data-inspection]").textContent = backupText(inspection);
        } else {
          draft[event.target.name] = await readImage(file);
        }
      } catch (err) {
        if (event.target.name === "backup") {
          inspection = backup = null;
          form.querySelector("[data-inspection]").textContent = "";
        }
        error.textContent = err.message;
      } finally { submit.disabled = false; }
    };
    form.querySelector("[data-back]").onclick = () => { step--; paint(); };
    const clock = form.querySelector("[data-check-clock]");
    if (clock) clock.onclick = async () => {
      try {
        const before = Date.now();
        const data = await api.get("/api/aurora/bootstrap");
        const server = new Date(data.server_time);
        const delta = (server.getTime() - (before + Date.now()) / 2) / 1000;
        form.querySelector("[data-clock]").textContent = timezoneFormat(draft.language, draft.timezone, { dateStyle: "short", timeStyle: "medium" }).format(server);
        form.querySelector("[data-clock-check]").textContent = t(`Расхождение с браузером: ${delta.toFixed(1)} с.`, `Offset from browser: ${delta.toFixed(1)} s.`);
      } catch (err) { error.textContent = err.message; }
    };
    form.onsubmit = async event => {
      event.preventDefault();
      if (completed) { location.reload(); return; }
      const submit = form.querySelector("[type=submit]");
      submit.disabled = true;
      error.textContent = "";
      try {
        if (step === 1 && draft.mode === "restore") {
          if (!backup || !inspection) throw new Error(t("Сначала выберите копию", "Choose a backup first"));
          await api.upload("/api/aurora/setup/restore", backup, { "X-Backup-Sha256": inspection.sha256 });
          restoreCompleted = completed = true;
        } else if (step === 6) {
          await api.post("/api/aurora/setup", {
            username: draft.username, display_name: draft.display_name, password: draft.password,
            password_confirm: draft.password_confirm, language: draft.language, theme: draft.theme,
            general: { language: draft.language, timezone: draft.timezone },
            branding: { name: draft.name, subtitle: draft.subtitle, accent: draft.accent, icon_color: draft.icon_color, logo: draft.logo, favicon: draft.favicon },
            appearance: { theme: draft.theme, light: { info: draft.second }, dark: { info: draft.second } },
            media: { profile: draft.profile, ...profiles[draft.profile] },
          });
          draft.password = draft.password_confirm = "";
          completed = true;
        } else {
          if (step === 5 && draft.password !== draft.password_confirm) throw new Error(t("Пароли не совпадают", "Passwords do not match"));
          step++;
        }
        paint();
      } catch (err) { error.textContent = err.message; }
      finally { submit.disabled = false; }
    };
  }
  paint();
}
