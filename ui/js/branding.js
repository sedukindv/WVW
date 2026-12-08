import { icon } from "./icons.js";

export function brandImage(branding,kind="logo") {
  const name=branding?.[`${kind}_icon`];
  if(name) {
    const color=/^#[0-9a-f]{6}$/i.test(branding.accent) ? branding.accent : "#5b7cfa";
    const svg=icon(name).replace('stroke="currentColor"',`stroke="${color}"`);
    return "data:image/svg+xml,"+encodeURIComponent(svg);
  }
  return branding?.[kind] || (kind==="logo" ? "/aurora-assets/1.0.0/brand/wvw-logo.svg" : "/aurora-assets/1.0.0/brand/wvw-favicon.svg");
}
