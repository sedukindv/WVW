/* Explicit operator action; discovery never runs when opening the page. */
import { request } from "./api.js";
import { esc, icon, modal, toast } from "./ui.js";
import { t } from "./i18n.js";

export function discoverDevices(onSelect) {
  let results=[];
  modal({title:t("Автопоиск устройств","Discover devices"),wide:true,
    body:`<p class="small dim">${esc(t("Поиск ONVIF в локальной сети. Для XM/XMEye укажите локальную IPv4-подсеть не больше /24.","Discover ONVIF devices on the LAN. To find XM/XMEye devices, enter a private IPv4 subnet of /24 or smaller."))}</p>
      <div class="form-grid" style="margin-top:16px"><div class="field"><label>${esc(t("Подсеть DVRIP (необязательно)","DVRIP subnet (optional)"))}</label><input class="input" data-subnet placeholder="192.168.1.0/24" spellcheck="false"></div>
      <div class="field"><label>${esc(t("Время поиска, с","Search timeout, s"))}</label><input class="input" data-timeout type="number" min="1" max="8" value="3"></div></div>
      <div data-results role="status" style="margin-top:16px"></div>`,
    footer:`<span class="spacer"></span><button class="btn" data-close>${esc(t("Закрыть","Close"))}</button><button class="btn btn-primary" data-search>${icon("search")}${esc(t("Найти","Search"))}</button>`,
    onMount:(root,close)=>{
      root.querySelector("[data-close]").onclick=close;
      const button=root.querySelector("[data-search]"),holder=root.querySelector("[data-results]");
      holder.addEventListener("click",event=>{
        const chosen=event.target.closest("[data-found]");if(!chosen)return;
        const value=results[Number(chosen.dataset.found)];close();
        onSelect({name:value.name,kind:value.protocol==="dvrip"?"nvr":"camera",protocol:value.protocol,
          host:value.ip,port:value.port,rtsp_port:value.rtsp_port || 554,username:"",model:"",vendor:""});
      });
      button.onclick=async()=>{
        button.disabled=true;holder.textContent=t("Идёт поиск…","Searching…");
        try {
          const data=await request("/api/discovery",{method:"POST",body:{subnet:root.querySelector("[data-subnet]").value.trim(),timeout:Number(root.querySelector("[data-timeout]").value)}});
          if(!root.isConnected)return;results=data.devices || [];
          holder.innerHTML=(data.warnings || []).map(w=>`<div class="banner warn">${esc(w)}</div>`).join("")+
            (results.length ? results.map((device,index)=>`<div class="grant-row"><span><strong>${esc(device.name)}</strong> <small class="mono dim">${esc(device.ip)}:${device.port} · ${esc(device.protocol.toUpperCase())}</small></span><button class="btn btn-sm" data-found="${index}">${icon("plus")}${esc(t("Добавить","Add"))}</button></div>`).join("") : `<p class="small dim">${esc(t("Устройства не найдены","No devices found"))}</p>`);
        } catch(error) {if(root.isConnected){holder.textContent=error.message;toast(error.message,"error");}}
        finally {if(root.isConnected)button.disabled=false;}
      };
    }});
}
