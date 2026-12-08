import { api } from "../api.js";
import { brandImage } from "../branding.js";
import { t } from "../i18n.js";
import { applyAppearance, state } from "../store.js";
import { esc, icon } from "../ui.js";

const LOGIN_THEME_KEY = "wvw.login.theme";

function rememberedTheme() {
  try {
    const value = localStorage.getItem(LOGIN_THEME_KEY);
    return value === "dark" || value === "light" ? value : null;
  } catch {
    return null;
  }
}

export function render(container) {
  const branding = state.boot?.branding || {};
  const name = branding.name || "WVW";
  const subtitle = branding.subtitle || "Web Video Workspace";
  const version = state.boot?.version || "1.0.0";
  const theme = rememberedTheme();
  if (theme) applyAppearance(theme);

  container.innerHTML = `
    <main class="login-screen">
      <section class="login-scene" aria-label="${esc(name)}">
        <a class="login-identity" href="/" aria-label="${esc(name)}">
          <span class="login-identity-mark"><img src="${esc(brandImage(branding))}" alt=""></span>
          <span class="login-identity-copy"><strong>${esc(name)}</strong><small>${esc(subtitle)}</small></span>
        </a>
        <div class="login-art" aria-hidden="true">
          <div class="login-art-glow"></div>
          <div class="login-art-grid"><i></i><i></i><i></i><i></i></div>
          <div class="login-art-ring"></div>
          <span class="login-art-point"></span>
        </div>
        <span class="login-scene-foot">${esc(t("Рабочее пространство видеонаблюдения", "Video workspace"))}</span>
      </section>

      <section class="login-access" aria-label="${esc(t("Вход", "Sign in"))}">
        <button class="login-theme" type="button" data-login-theme
          aria-label="${esc(t("Сменить тему", "Toggle theme"))}"
          title="${esc(t("Сменить тему", "Toggle theme"))}">${icon(document.documentElement.dataset.theme === "dark" ? "sun" : "moon")}</button>

        <div class="login-card">
          <div class="login-card-head">
            <span class="login-mobile-identity"><img src="${esc(brandImage(branding))}" alt=""><strong>${esc(name)}</strong></span>
            <span class="login-card-kicker">${esc(t("ДОСТУП К СИСТЕМЕ", "SYSTEM ACCESS"))}</span>
            <h1>${esc(t("Вход", "Sign in"))}</h1>
          </div>

          <form id="login-form" class="login-form" autocomplete="on" novalidate>
            <div class="login-field">
              <label for="login-user">${esc(t("Логин", "Username"))}</label>
              <div class="login-input">
                ${icon("user-round")}
                <input id="login-user" name="username" type="text" autocomplete="username" maxlength="64" required>
              </div>
            </div>
            <div class="login-field">
              <label for="login-password">${esc(t("Пароль", "Password"))}</label>
              <div class="login-input login-password">
                ${icon("lock-keyhole")}
                <input id="login-password" name="password" type="password" autocomplete="current-password" required>
                <button type="button" class="login-reveal" data-login-reveal
                  aria-label="${esc(t("Показать пароль", "Show password"))}"
                  title="${esc(t("Показать пароль", "Show password"))}"
                  aria-pressed="false">${icon("eye")}</button>
              </div>
              <span class="login-caps" id="login-caps" hidden>${esc(t("Включён Caps Lock", "Caps Lock is on"))}</span>
            </div>
            <p class="login-error" id="login-error" role="alert" hidden></p>
            <button id="login-submit" class="login-submit" type="submit">
              <span class="login-submit-label">${esc(t("Войти", "Sign in"))}</span>
              <span class="login-submit-spinner" aria-hidden="true" hidden></span>
              ${icon("arrow-right")}
            </button>
          </form>
        </div>
        <span class="login-version">WVW · v${esc(version)}</span>
      </section>
    </main>`;

  const form = container.querySelector("#login-form");
  const username = container.querySelector("#login-user");
  const password = container.querySelector("#login-password");
  const error = container.querySelector("#login-error");
  const submit = container.querySelector("#login-submit");
  const reveal = container.querySelector("[data-login-reveal]");
  const caps = container.querySelector("#login-caps");
  const themeButton = container.querySelector("[data-login-theme]");

  themeButton.addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    try { localStorage.setItem(LOGIN_THEME_KEY, next); } catch {}
    applyAppearance(next);
    themeButton.innerHTML = icon(next === "dark" ? "sun" : "moon");
  });

  reveal.addEventListener("click", () => {
    const visible = password.type === "password";
    password.type = visible ? "text" : "password";
    const label = t(visible ? "Скрыть пароль" : "Показать пароль", visible ? "Hide password" : "Show password");
    reveal.setAttribute("aria-pressed", String(visible));
    reveal.setAttribute("aria-label", label);
    reveal.title = label;
    reveal.innerHTML = icon(visible ? "eye-off" : "eye");
    password.focus();
  });

  const updateCaps = event => { caps.hidden = !event.getModifierState?.("CapsLock"); };
  password.addEventListener("keydown", updateCaps);
  password.addEventListener("keyup", updateCaps);
  password.addEventListener("blur", () => { caps.hidden = true; });
  form.addEventListener("input", () => { error.hidden = true; });

  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const login = username.value.trim();
    if (!login || !password.value) {
      error.textContent = t("Укажите логин и пароль", "Enter username and password");
      error.hidden = false;
      (login ? password : username).focus();
      return;
    }
    error.hidden = true;
    submit.disabled = true;
    submit.setAttribute("aria-busy", "true");
    submit.querySelector(".login-submit-spinner").hidden = false;
    try {
      await api.post("/api/aurora/auth/login", { username: login, password: password.value });
      location.reload();
    } catch (cause) {
      submit.disabled = false;
      submit.removeAttribute("aria-busy");
      submit.querySelector(".login-submit-spinner").hidden = true;
      error.textContent = cause.message || t("Не удалось войти", "Unable to sign in");
      error.hidden = false;
      password.focus();
      password.select();
    }
  });
}
