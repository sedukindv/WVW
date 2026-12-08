import { pageHeader } from "../workspace.js";
import { resizeAvatar } from "../avatar.js";
/* Пользователи и права. */

import { api, request } from "../api.js";
import { grantEditorMarkup, bindGrantEditor, readGrants } from "../grants-editor.js";
import { exportCatalog, importCatalog } from "../catalog-transfer.js";
import { t } from "../i18n.js";
import { state, refreshCatalog } from "../store.js";
import { $, esc, icon, modal, confirmDialog, toast, initials } from "../ui.js";

const view = { root: null, items: [], scopes: {}, destroyed: false };

export function render(container) {
  view.root = container;
  view.destroyed = false;
  paintShell();
  load();
  return { destroy() { view.destroyed = true; view.root = null; } };
}

function paintShell() {
  view.root.innerHTML = `
    ${pageHeader(t("Пользователи и права", "Users and rights"), t("Учётные записи, разрешения и доступ к камерам.", "Accounts, permissions and camera access."), `<button class="btn btn-primary" data-act="add">${icon("user-plus")}${esc(t("Добавить пользователя", "Add user"))}</button>
        <button class="btn" data-import>${icon("upload")}${esc(t("Импорт","Import"))}</button><button class="btn" data-export>${icon("download")}${esc(t("Экспорт","Export"))}</button>`)}
    <div class="collection-tools"><label class="search">${icon("search")}<input class="input" type="search" data-user-search aria-label="${esc(t("Поиск пользователей","Find users"))}" placeholder="${esc(t("Имя или логин","Name or username"))}"></label></div>
    <ul class="account-list" id="users-body" aria-label="${esc(t("Пользователи", "Users"))}"><li class="skeleton"></li></ul>`;

  $("[data-user-search]", view.root).oninput = paintRows;
  $("[data-act='add']", view.root).addEventListener("click", () => openEditor());
  $("[data-import]",view.root).addEventListener("click",()=>importCatalog("users",load));
  $("[data-export]",view.root).addEventListener("click",()=>exportCatalog("users",view.items));
}

async function load() {
  try {
    const [users, spaces] = await Promise.all([api.get("/api/aurora/users"), refreshCatalog({ walls: false }).then(() => state.spaces)]);
    view.items = users.items;
    view.scopes = users.scopes;
    view.spaceNames = Object.fromEntries(spaces.map((space) => [space.id, space.name]));
    if (!view.destroyed) paintRows();
  } catch (error) {
    toast(error.message, "error");
  }
}

function paintRows() {
  const body = $("#users-body", view.root);
  if (!body) return;
    const resourceNames = Object.fromEntries([
      ...state.spaces.flatMap(s=>[[s.id,s.name],...s.zones.map(z=>[z.id,s.name+" / "+z.name])]),
      ...state.devices.flatMap(d=>[[d.id,d.name],...d.channels.map(c=>[c.id,c.name])])]);
  const query = $("[data-user-search]", view.root).value.trim().toLocaleLowerCase();
  const filtered = view.items.filter(user => [user.display_name, user.username].some(value => value?.toLocaleLowerCase().includes(query)));
  body.innerHTML = filtered.map((user) => {
    const scopes = Object.entries(user.scopes || {}).filter(([, value]) => value).length;
    const spaces = (user.grants || []).filter((grant) => grant.target_id !== "*");
    const spaceGrants = (user.grants || []).filter((grant) => grant.kind === "space");
    const hasAll = spaceGrants.some((grant) => grant.target_id === "*" && grant.level === "all") || (user.role === "admin" && spaceGrants.length === 0);
    const role = user.role === "admin" ? t("Администратор", "Administrator") : t("Пользователь", "User");
    const grants = spaces.map(grant => `<li>${icon(grant.level === "edit" ? "pencil" : "eye", "icon icon-sm")} ${esc(resourceNames[grant.target_id] || grant.target_id)} · <span>${esc(grant.level === "edit" ? t("Редактирование", "Edit") : t("Просмотр", "View"))}</span></li>`).join("");
    const summary = hasAll ? esc(t("Все пространства", "All spaces")) : !spaces.length ? esc(t("Нет объектов", "No resources")) :
      `<details><summary>${esc(t("Назначенные объекты", "Assigned resources"))} · ${spaces.length}</summary><ul>${grants}</ul></details>`;
    return `<li class="card account-card" data-user-row>
      <header><span class="avatar">${user.avatar ? `<img src="${esc(user.avatar)}" alt="">` : esc(initials(user.display_name))}</span>
        <div><strong>${esc(user.display_name)}</strong><small>@${esc(user.username)}</small></div>
        <span class="badge ${user.enabled ? "ok" : ""}">${esc(user.enabled ? t("Активен","Enabled") : t("Отключён","Disabled"))}</span></header>
      <dl><div><dt>${esc(t("Роль", "Role"))}</dt><dd>${esc(role)}</dd></div>
        <div><dt>${esc(t("Права", "Permissions"))}</dt><dd>${scopes} / ${Object.keys(user.scopes || {}).length}</dd></div>
        <div><dt>${esc(t("Доступ к объектам", "Resource access"))}</dt><dd>${summary}</dd></div></dl>
      <footer><button class="btn btn-sm" data-edit="${esc(user.id)}">${icon("pencil")}${esc(t("Изменить", "Edit"))}</button>
        <button class="icon-btn sm" data-clone="${esc(user.id)}" title="${esc(t("Дублировать","Duplicate"))}">${icon("copy")}</button>
        ${user.username === state.user.username ? "" : `<button class="icon-btn sm" data-delete="${esc(user.id)}" title="${esc(t("Удалить", "Delete"))}">${icon("trash-2")}</button>`}</footer>
    </li>`;
  }).join("") || `<li class="collection-empty" role="status">${esc(t("Пользователи не найдены","No matching users"))}</li>`;

  body.querySelectorAll("[data-edit]").forEach((button) =>
    button.addEventListener("click", () => openEditor(view.items.find((user) => user.id === button.dataset.edit))));
  body.querySelectorAll("[data-clone]").forEach(button=>button.addEventListener("click",()=>openEditor(view.items.find(u=>u.id===button.dataset.clone),true)));
  body.querySelectorAll("[data-delete]").forEach((button) =>
    button.addEventListener("click", () => remove(view.items.find((user) => user.id === button.dataset.delete))));
}

async function remove(user) {
  const ok = await confirmDialog({
    title: t("Удалить пользователя?", "Delete user?"),
    text: t(`Учётная запись «${user.display_name}» и её доступы будут удалены.`, `“${user.display_name}” and its access will be removed.`),
    confirm: t("Удалить", "Delete"),
    danger: true,
  });
  if (!ok) return;
  try {
    await api.del(`/api/aurora/users/${user.id}`);
    toast(t("Пользователь удалён", "User deleted"), "ok");
    load();
  } catch (error) {
    toast(error.message, "error");
  }
}

function openEditor(user = null, duplicate = false) {
  const sourceId = duplicate ? user.id : null;
  if (duplicate) user={...user,username:"",role:"user",scopes:{...user.scopes,archive_export:false},display_name:user.display_name+" · "+t("копия","copy")};
  const isNew = !user || duplicate;
  const scopes = user?.scopes || { live_view: true, walls_edit: true, archive_view: true, events_view: true };
  let grants = user?.grants || [];
  const groups = [
    [t("Мониторинг", "Monitoring"), ["live_view", "walls_edit", "archive_view", "archive_export", "manual_record", "events_view"]],
    [t("Управление", "Control"), ["edit_spaces", "create_devices", "devices_manage"]],
    [t("Система", "System"), ["users_manage", "logs_view", "settings_manage"]],
  ];
  const spaceNames = Object.fromEntries(state.spaces.map((space) => [space.id, space.name]));
  let avatarValue = user?.avatar || "";

  modal({
    title: isNew ? t("Новый пользователь", "New user") : t("Права пользователя", "User permissions"),
    wide: true,
    body: `
      <div class="form-grid">
        <div class="field"><label>${esc(t("Имя пользователя", "Username"))}</label>
          <input class="input" id="u-username" value="${esc(user?.username || "")}" ${isNew ? "" : "disabled"} spellcheck="false"></div>
        <div class="field"><label>${esc(t("Отображаемое имя", "Display name"))}</label>
          <input class="input" id="u-display" value="${esc(user?.display_name || "")}" maxlength="60"></div>
        <div class="field"><label>${esc(t("Роль", "Role"))}</label>
          <select class="select" id="u-role" ${user?.username === state.user.username ? "disabled" : ""}>
            <option value="user" ${user?.role !== "admin" ? "selected" : ""}>${esc(t("Пользователь", "User"))}</option>
            <option value="admin" ${user?.role === "admin" ? "selected" : ""}>${esc(t("Администратор", "Administrator"))}</option>
          </select></div>
        <div class="field"><label>${isNew ? esc(t("Пароль", "Password")) : esc(t("Новый пароль", "New password"))}</label>
          <input class="input" type="password" id="u-password" autocomplete="new-password" placeholder="${isNew ? "" : esc(t("оставьте пустым", "leave empty"))}"></div>
      </div>

      <div class="divider"></div>
      <div class="row" style="gap:14px">
        <span class="avatar lg" id="u-avatar-preview">${avatarValue ? `<img src="${esc(avatarValue)}" alt="">` : esc(initials(user?.display_name || "U"))}</span>
        <div style="flex:1;min-width:0">
          <div class="field-label">${esc(t("Аватар", "Avatar"))}</div>
          <p class="small dim" style="margin:4px 0 10px">${esc(t("PNG, JPEG или WebP; изображение уменьшается до 256 px и сохраняется на сервере.", "PNG, JPEG or WebP; resized to 256 px and stored on the server."))}</p>
          <div class="row" style="gap:8px">
            <label class="btn btn-sm" style="cursor:pointer">${icon("upload")}${esc(t("Загрузить", "Upload"))}
              <input type="file" id="u-avatar-file" accept="image/png,image/jpeg,image/webp" class="hidden"></label>
            ${avatarValue ? `<button class="btn btn-sm btn-ghost" id="u-avatar-remove">${icon("x")}${esc(t("Удалить", "Remove"))}</button>` : ""}
          </div>
        </div>
      </div>

      <div class="divider"></div>
      <label class="grant-row"><span>${esc(t("Вход разрешён","Sign-in enabled"))}</span><input type="checkbox" id="u-enabled" ${user?.enabled !== false ? "checked" : ""} ${user?.username === state.user.username ? "disabled" : ""}></label>
      <div class="field-label">${esc(t("Разрешения", "Permissions"))}</div>
      <div id="u-scopes" class="grid grid-3" style="margin-top:10px">
        ${groups.map(([group, keys]) => `<div>
          <div class="eyebrow" style="margin-bottom:8px">${esc(group)}</div>
          ${keys.map((key) => `<label class="switch-row" style="padding:8px 0;border:0;gap:10px">
            <span class="text"><strong style="font-size:12.5px">${esc(t(view.scopes[key]?.ru || key,view.scopes[key]?.en || key))}</strong></span>
            <input type="checkbox" data-scope="${key}" ${scopes[key] ? "checked" : ""} style="margin-left:auto;width:18px;height:18px;accent-color:var(--accent)">
          </label>`).join("")}
        </div>`).join("")}
      </div>

      <div class="divider"></div>
      ${grantEditorMarkup(grants)}`,
    footer: `<span class="spacer"></span>
      <button class="btn" data-cancel>${esc(t("Отмена", "Cancel"))}</button>
      <button class="btn btn-primary" data-save>${esc(t("Сохранить", "Save"))}</button>`,
    onMount: (root, close) => {
      bindGrantEditor(root);
      const updateRole = () => {
        const admin = root.querySelector("#u-role").value === "admin";
        root.querySelectorAll("[data-scope]").forEach(control => {
          const adminOnly = ["devices_manage", "users_manage", "settings_manage"].includes(control.dataset.scope);
          control.disabled = admin || adminOnly;
          if (admin) {
            if (control.dataset.beforeAdmin === undefined) control.dataset.beforeAdmin = String(control.checked);
            control.checked=true;
          } else {
            if (control.dataset.beforeAdmin !== undefined) {control.checked=control.dataset.beforeAdmin === "true";delete control.dataset.beforeAdmin;}
            if (adminOnly) control.checked=false;
          }
        });
        root.querySelectorAll("[data-grant-kind]").forEach(control => { control.disabled = admin; });
      };
      root.querySelector("#u-role").addEventListener("change", updateRole);
      updateRole();
      const paintAvatar = () => {
        const preview = root.querySelector("#u-avatar-preview");
        preview.innerHTML = avatarValue ? `<img src="${esc(avatarValue)}" alt="">` : esc(initials(root.querySelector("#u-display").value || "U"));
        const remove = root.querySelector("#u-avatar-remove");
        if (remove) remove.style.display = avatarValue ? "" : "none";
      };
      root.querySelector("#u-avatar-file").addEventListener("change", async (event) => {
        const file = event.target.files?.[0];
        if (!file) return;
        try {
          const dataUrl = await resizeAvatar(file, 256);
          const data = await api.post("/api/aurora/images", { data_url: dataUrl });
          avatarValue = data.url;
          paintAvatar();
        } catch (error) {
          toast(error.message, "error");
        }
      });
      root.querySelector("#u-avatar-remove")?.addEventListener("click", () => {
        avatarValue = "";
        root.querySelector("#u-avatar-file").value = "";
        paintAvatar();
      });
      root.querySelector("[data-cancel]").addEventListener("click", close);
      root.querySelector("[data-save]").addEventListener("click", async () => {
        const payload = {
          display_name: root.querySelector("#u-display").value.trim(),
          role: root.querySelector("#u-role").value,
          enabled:root.querySelector("#u-enabled").checked,
          scopes: Object.fromEntries([...root.querySelectorAll("[data-scope]")].map((input) => [input.dataset.scope, input.checked])),
          grants: readGrants(root),
          avatar: avatarValue,
        };
        const password = root.querySelector("#u-password").value;
        if (password) payload.password = password;
        try {
          if (isNew) {
            payload.username = root.querySelector("#u-username").value.trim();
            if (sourceId) await api.post(`/api/aurora/users/${encodeURIComponent(sourceId)}/clone`,payload);
            else await api.post("/api/aurora/users", payload);
            toast(t("Пользователь создан", "User created"), "ok");
          } else {
            await api.put(`/api/aurora/users/${user.id}`, payload);
            toast(t("Права обновлены", "Permissions updated"), "ok");
          }
          close();
          load();
        } catch (error) {
          toast(error.message, "error");
        }
      });
    },
  });
}

