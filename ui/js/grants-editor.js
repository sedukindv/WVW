/* Resource rights stay explicit while branches are collapsed or filtered. */
import { state } from "./store.js";
import { esc, icon } from "./ui.js";
import { t } from "./i18n.js";

export function grantEditorMarkup(grants) {
  const level=(kind,id)=>grants.find(g=>g.kind===kind && g.target_id===id)?.level || "";
  const select=(kind,id,label)=>`<select class="select input-sm" data-grant-kind="${kind}" data-grant-id="${esc(id)}" aria-label="${esc(label)}">
    <option value="">${esc(t("Не назначено","Not assigned"))}</option>
    <option value="read" ${level(kind,id)==="read" ? "selected" : ""}>${esc(t("Просмотр","Read"))}</option>
    <option value="edit" ${level(kind,id)==="edit" ? "selected" : ""}>${esc(t("Редактирование","Edit"))}</option></select>`;
  return `<div class="grant-editor">
    <div class="row" style="gap:10px;flex-wrap:wrap"><strong>${esc(t("Объекты доступа","Resource access"))}</strong><span class="spacer"></span>
      <button type="button" class="btn btn-sm" data-grants-expand>${icon("list-tree")}${esc(t("Раскрыть всё","Expand all"))}</button></div>
    <p class="small dim" style="margin:8px 0 12px">${esc(t("Права пространства распространяются на его зоны и камеры. Права устройства — на его каналы. Не назначено: только унаследованный доступ. Администратор имеет полный доступ.","Space access covers its zones and cameras; device access covers its channels. Not assigned keeps inherited access only. Administrators have full access."))}</p>
    <div class="search">${icon("search")}<input class="input" data-grants-search placeholder="${esc(t("Найти пространство, зону или устройство","Find a space, zone or device"))}"></div>
    <div class="grant-branches">
      ${state.spaces.map(space=>`<details class="grant-branch" data-grant-branch data-search="${esc([space.name,...space.zones.map(z=>z.name)].join(" ").toLowerCase())}">
        <summary>${icon("layers")}<span>${esc(space.name)}</span><span class="small dim">${space.zones.length}</span></summary>
        <div class="grant-row"><span>${esc(t("Всё пространство","Entire space"))}</span>${select("space",space.id,space.name)}</div>
        ${space.zones.map(zone=>`<div class="grant-row is-child"><span>${icon(zone.icon || "map-pin")}${esc(zone.name)}</span>${select("zone",zone.id,space.name+" / "+zone.name)}</div>`).join("")}
      </details>`).join("")}
      ${state.devices.map(device=>`<details class="grant-branch" data-grant-branch data-search="${esc([device.name,device.host,...device.channels.map(c=>c.name)].join(" ").toLowerCase())}">
        <summary>${icon(device.kind==="nvr" ? "server" : "webcam")}<span>${esc(device.name)}</span><span class="small dim">${device.channels.length}</span></summary>
        <div class="grant-row"><span>${esc(t("Всё устройство","Entire device"))}</span>${select("device",device.id,device.name)}</div>
        ${device.channels.map(channel=>`<div class="grant-row is-child"><span>${icon("video")}${esc(channel.name)}</span>${select("channel",channel.id,device.name+" / "+channel.name)}</div>`).join("")}
      </details>`).join("")}
      ${!state.spaces.length && !state.devices.length ? `<p class="dim small">${esc(t("Сначала добавьте устройства или пространства","Add devices or spaces first"))}</p>` : ""}
    </div>
  </div>`;
}

export function bindGrantEditor(root) {
  let expanded=false;
  const branches=[...root.querySelectorAll("[data-grant-branch]")];
  root.querySelector("[data-grants-expand]").onclick=event=>{
    expanded=!expanded;
    branches.forEach(branch=>branch.open=expanded);
    event.currentTarget.lastChild.textContent=t(expanded ? "Свернуть всё" : "Раскрыть всё",expanded ? "Collapse all" : "Expand all");
  };
  root.querySelector("[data-grants-search]").oninput=event=>{
    const query=event.target.value.trim().toLowerCase();
    branches.forEach(branch=>{branch.hidden=Boolean(query && !branch.dataset.search.includes(query));if(query && !branch.hidden)branch.open=true;});
  };
}

export function readGrants(root) {
  return [...root.querySelectorAll("[data-grant-kind]")].filter(select=>select.value).map(select=>({
    kind:select.dataset.grantKind,target_id:select.dataset.grantId,level:select.value}));
}
