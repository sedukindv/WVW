/* Stable, previewed catalog transfers in Aurora dialogs. */
import { request } from "./api.js";
import { state, refreshCatalog } from "./store.js";
import { esc, icon, modal, toast } from "./ui.js";
import { t } from "./i18n.js";

const title=kind=>({devices:t("Устройства","Devices"),spaces:t("Пространства","Spaces"),users:t("Пользователи","Users")})[kind];
function download(payload,name) {
  const url=URL.createObjectURL(new Blob([JSON.stringify(payload,null,2)],{type:"application/json"}));
  const link=document.createElement("a");link.href=url;link.download=name;link.click();
  setTimeout(()=>URL.revokeObjectURL(url),2000);
}

export function exportCatalog(kind,items) {
  const protect=kind==="devices" && state.user.role==="admin";
  modal({title:`${t("Экспорт","Export")} · ${title(kind)}`,wide:true,
    body:`<p class="small dim">${esc(t("Выберите объекты для переноса. Пароли входа пользователей в экспорт не включаются.","Select resources to transfer. User sign-in passwords are excluded."))}</p>
      <label class="grant-row"><span>${esc(t("Выбрать все","Select all"))}</span><input type="checkbox" data-export-all checked></label>
      <div>${items.map(item=>`<label class="grant-row"><span>${esc(item.name || item.display_name || item.username)}</span><input type="checkbox" data-export-id="${esc(item.id || item.username)}" checked></label>`).join("")}</div>
      ${protect ? `<div class="divider"></div><label class="grant-row"><span>${esc(t("Защищённый файл с учётными данными устройств","Encrypted file including device credentials"))}</span><input type="checkbox" data-protected></label>
        <div class="field"><label>${esc(t("Пароль шифрования файла","File encryption password"))}</label><input class="input" type="password" data-passphrase autocomplete="new-password" disabled></div>` : ""}`,
    footer:`<span class="spacer"></span><button class="btn" data-cancel>${esc(t("Отмена","Cancel"))}</button><button class="btn btn-primary" data-export>${icon("download")}${esc(t("Экспорт","Export"))}</button>`,
    onMount:(root,close)=>{
      root.querySelector("[data-cancel]").onclick=close;
      root.querySelector("[data-export-all]").onchange=event=>root.querySelectorAll("[data-export-id]").forEach(input=>input.checked=event.target.checked);
      root.querySelector("[data-protected]")?.addEventListener("change",event=>{root.querySelector("[data-passphrase]").disabled=!event.target.checked;});
      root.querySelector("[data-export]").onclick=async event=>{
        const ids=[...root.querySelectorAll("[data-export-id]:checked")].map(input=>input.dataset.exportId);
        if(!ids.length){toast(t("Выберите объекты","Select resources"),"warn");return;}
        event.currentTarget.disabled=true;
        try{
          const payload=await request(`/api/transfers/${kind}/export`,{method:"POST",body:{ids,
            protected:root.querySelector("[data-protected]")?.checked || false,passphrase:root.querySelector("[data-passphrase]")?.value || ""}});
          download(payload,`WVW-${kind}-${new Date().toISOString().slice(0,10)}.json`);close();
        }catch(error){toast(error.message,"error");if(root.isConnected)root.querySelector("[data-export]").disabled=false;}
      };
    }});
}

export function importCatalog(kind,onChanged) {
  let payload=null,plan=null,sequence=0;
  modal({title:`${t("Импорт","Import")} · ${title(kind)}`,wide:true,
    body:`<div class="banner">${icon("info")}<div>${esc(t("Сначала проверьте список изменений. Импорт применяется только после предпросмотра; текущие объекты не удаляются.","Review the changes first. Import is applied after preview; existing resources are kept."))}</div></div>
      <div class="form-grid" style="margin-top:16px"><div class="field"><label>${esc(t("Файл JSON","JSON file"))}</label><input class="input" type="file" accept=".json,application/json" data-import-file></div>
      <div class="field"><label>${esc(t("Режим","Mode"))}</label><select class="select" data-mode><option value="add">${esc(t("Добавить новые","Add new"))}</option><option value="merge">${esc(t("Добавить и обновить","Add and update"))}</option><option value="update">${esc(t("Только обновить совпадения","Only update matching resources"))}</option></select></div>
      <div class="field full" data-secret-field hidden><label>${esc(t("Пароль защищённого файла","Encrypted file password"))}</label><input class="input" type="password" data-passphrase autocomplete="off"></div></div>
      <div data-import-feedback class="small dim" role="status" style="margin-top:14px"></div><div data-preview style="margin-top:12px"></div>`,
    footer:`<button class="btn" data-cancel>${esc(t("Отмена","Cancel"))}</button><span class="spacer"></span><button class="btn" data-check disabled>${icon("scan-line")}${esc(t("Предпросмотр","Preview"))}</button><button class="btn btn-primary" data-apply disabled>${esc(t("Применить импорт","Apply import"))}</button>`,
    onMount:(root,close)=>{
      const feedback=root.querySelector("[data-import-feedback]");
      const invalidate=()=>{sequence++;plan=null;root.querySelector("[data-apply]").disabled=true;root.querySelector("[data-preview]").replaceChildren();};
      root.querySelector("[data-cancel]").onclick=close;
      root.querySelector("[data-mode]").onchange=invalidate;
      root.querySelector("[data-passphrase]").oninput=invalidate;
      root.querySelector("[data-import-file]").onchange=async event=>{
        invalidate();payload=null;root.querySelector("[data-check]").disabled=true;
        const file=event.target.files?.[0];if(!file)return;
        try{
          if(file.size>16*1024*1024)throw new Error(t("Файл не больше 16 МБ","File size must not exceed 16 MB"));
          payload=JSON.parse(await file.text());
          if(!payload || typeof payload!=="object" || Array.isArray(payload))throw new Error(t("Неверный JSON","Invalid JSON"));
          feedback.textContent=file.name;
          root.querySelector("[data-secret-field]").hidden=payload.format!=="vwshub.devices.protected";
          root.querySelector("[data-check]").disabled=false;
        }catch(error){feedback.textContent=error.message;}
      };
      root.querySelector("[data-check]").onclick=async event=>{
        if(!payload)return;
        const generation=++sequence;event.currentTarget.disabled=true;
        try{
          const result=await request(`/api/transfers/${kind}/preview`,{method:"POST",body:{payload,mode:root.querySelector("[data-mode]").value,passphrase:root.querySelector("[data-passphrase]").value}});
          if(!root.isConnected || sequence!==generation)return;
          plan=result;
          feedback.textContent=`${t("Добавить","Add")}: ${result.counts.add} · ${t("Обновить","Update")}: ${result.counts.update} · ${t("Пропустить","Skip")}: ${result.counts.skip}`;
          root.querySelector("[data-preview]").innerHTML=`<div class="table-wrap"><table class="table"><thead><tr><th>${esc(t("Объект","Resource"))}</th><th>${esc(t("Изменение","Change"))}</th><th>${esc(t("Примечание","Note"))}</th></tr></thead><tbody>${result.rows.map(row=>`<tr><td>${esc(row.name)}</td><td>${esc(({add:t("Добавить","Add"),update:t("Обновить","Update"),skip:t("Пропустить","Skip")})[row.action] || row.action)}</td><td class="small dim">${esc(row.inactive ? t("Неактивен до назначения пароля","Inactive until a password is assigned") : row.needs_credentials ? t("Потребуются учётные данные","Credentials required") : row.pending ? t("Есть неразрешённые ссылки","Unresolved references") : row.reason || "")}</td></tr>`).join("")}</tbody></table></div>`;
          root.querySelector("[data-apply]").disabled=!(result.counts.add+result.counts.update);
        }catch(error){feedback.textContent=error.message;}
        finally{if(root.isConnected)root.querySelector("[data-check]").disabled=false;}
      };
      root.querySelector("[data-apply]").onclick=async event=>{
        if(!plan)return;event.currentTarget.disabled=true;
        try{await request(`/api/transfers/${kind}/apply`,{method:"POST",body:{token:plan.token}});await refreshCatalog();await onChanged?.();close();toast(t("Импорт завершён","Import completed"),"ok");}
        catch(error){plan=null;feedback.textContent=error.message;}
      };
    }});
}
