import { icon } from "./icons.js";
const aliases={grid:"layout-grid",photo:"camera",users:"users-round",list:"logs",palette:"paintbrush",
  panel:"panel-left-close",logout:"log-out",refresh:"refresh-cw",edit:"pencil",clone:"copy",trash:"trash-2",
  close:"x",expand:"maximize",left:"chevron-left",right:"chevron-right",alert:"triangle-alert",brand:"shield-check",
  link:"external-link",loading:"loader-circle",spin:"loader-circle",volume:"volume-2"};
export function installCompatIcons() {
  window.VWSIcons={html:name=>icon(aliases[name] || name)};
}
