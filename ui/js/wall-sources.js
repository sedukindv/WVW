import { esc, icon } from "./ui.js";
import { t } from "./i18n.js";

export function sourceTree({devices, spaces, mode, group, placement, placed, query, editable}) {
  const needle = query.trim().toLocaleLowerCase();
  const match = value => String(value || "").toLocaleLowerCase().includes(needle);
  const allowed = new Map();
  const byDevice = new Map();
  for (const device of devices) {
    if (device.hidden || !device.enabled) continue;
    const list = [];
    for (const channel of device.channels) {
      if (channel.hidden || !channel.enabled) continue;
      if (placement !== "all" && placed.has(channel.id) !== (placement === "placed")) continue;
      const item = {id:channel.id, name:channel.name, device:device.name, codec:channel.codec};
      list.push(item);
      allowed.set(channel.id,item);
    }
    byDevice.set(device.id,list);
  }
  const matchesCamera = c => match(c.name) || match(c.device);
  const camera = c => {
    const label = editable ? t("Добавить в окно", "Add to tile") : t("Открыть камеру", "Open camera");
    return `<div class="camera-row" draggable="true" data-channel="${esc(c.id)}" title="${esc(c.name)}">
      <span class="thumb">${icon("video")}</span><span class="meta"><span class="name">${esc(c.name)}</span>
      <span class="sub">${esc(c.device)}${c.codec && c.codec !== "unknown" ? " · " + esc(c.codec.toUpperCase()) : ""}</span></span>
      <button type="button" class="icon-btn sm add" data-add="${esc(c.id)}" aria-label="${esc(label + ' · ' + c.name)}" title="${esc(label)}">${icon(editable ? "plus" : "monitor-play")}</button>
    </div>`;
  };
  function branch(label, glyph, list, children, sub = false) {
    if (!list.length) return "";
    return `<div class="${sub ? "tree-zone" : "tree-group"}">
      <button type="button" class="tree-row" draggable="true" data-group="${esc(JSON.stringify(list.map(c => c.id)))}" title="${esc(t("Открыть камеры на видеостене", "Open cameras on the wall"))}">
      ${icon(glyph)}<span class="label">${esc(label)}</span><span class="meta">${list.length}</span></button>
      <div class="tree-children">${children}</div></div>`;
  }
  let result = "";
  if (mode === "devices") {
    for (const device of devices) {
      if (group && group !== device.id) continue;
      const list = (byDevice.get(device.id) || []).filter(matchesCamera);
      result += branch(device.name, device.kind === "nvr" ? "server" : "webcam",list,list.map(camera).join(""));
    }
  } else {
    for (const space of spaces) {
      if (group && group !== space.id) continue;
      const zoneMap = new Map((space.zones || []).map(zone => [zone.id,zone]));
      const matchesSpace = match(space.name);
      const buckets = new Map();
      const body = [];
      for (const member of space.members || []) {
        const c = allowed.get(member.channel_id);
        if (!c) continue;
        const zone = zoneMap.get(member.zone_id);
        if (!matchesSpace && !matchesCamera(c) && !(zone && match(zone.name))) continue;
        const key = zone?.id || "";
        if (!buckets.has(key)) buckets.set(key,[]);
        buckets.get(key).push(c);
        body.push(c);
      }
      let children = "";
      for (const zone of zoneMap.values()) {
        const list = buckets.get(zone.id) || [];
        children += branch(zone.name, zone.icon || "map-pin",list,list.map(camera).join(""),true);
      }
      children += (buckets.get("") || []).map(camera).join("");
      result += branch(space.name,space.icon || "layers",body,children);
    }
  }
  return result || `<p class="source-empty" role="status">${esc(t("Камеры не найдены", "No matching cameras"))}</p>`;
}

export function bindSourceTree(tree, canvas, {camera, group}) {
  tree.onclick = event => {
    const channel = event.target.closest("[data-channel]");
    const branch = event.target.closest("[data-group]");
    if (channel) camera(channel.dataset.channel);
    else if (branch) group(JSON.parse(branch.dataset.group));
  };
  tree.ondragstart = event => {
    const node = event.target.closest("[data-channel],[data-group]");
    if (!node) return;
    const single = node.hasAttribute("data-channel");
    event.dataTransfer.setData(single ? "text/wvw-channel" : "text/wvw-group",single ? node.dataset.channel : node.dataset.group);
    event.dataTransfer.effectAllowed = "copy";
    node.classList.add("is-dragging");
    canvas.classList.add("is-source-dragging");
  };
  tree.ondragend = () => {
    tree.querySelector(".is-dragging")?.classList.remove("is-dragging");
    canvas.classList.remove("is-source-dragging");
  };
}
