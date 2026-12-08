import { t } from "./i18n.js";
import { esc, icon, modal, openMenu, toast } from "./ui.js";

function monthRange(date, offset = 0) {
  const d = new Date(date);
  const start = new Date(d.getFullYear(), d.getMonth() + offset, 1);
  return { start, end: new Date(start.getFullYear(), start.getMonth() + 1, 1) };
}

export function bindArchiveControls(container, controls, options) {
  const lifetime = new AbortController();
  const C = window.VMSArchiveCore;
  const bar = container.querySelector(".arc-extra-controls");
  const input = bar.querySelector("[data-seek-time]");
  const interval = bar.querySelector("[data-seek-step]");
  input.value = C.local(controls.currentTime());
  interval.value = String(options.timelineStep || 30);
  const report = error => { if (error.name !== "AbortError") toast(error.message, "error"); };
  const jump = value => controls.jump(value).catch(report);
  bar.addEventListener("click", event => {
    const action = event.target.closest("[data-archive-action]")?.dataset.archiveAction;
    if (action === "jump") {
      const time = C.time(input.value);
      if (Number.isFinite(time)) jump(time);
      else toast(t("Укажите дату и время", "Enter the date and time"), "warn");
    }
    if (action === "calendar") showCalendar(controls, options.language, lifetime.signal);
    if (action === "live") options.onLive(controls.cameraId());
    if (action === "back" || action === "forward") {
      const offset = Number(interval.value) * 1000 * (action === "back" ? -1 : 1);
      jump(controls.currentTime() + offset);
    }
  }, { signal: lifetime.signal });
  input.addEventListener("keydown", event => {
    if (event.key === "Enter") {
      event.preventDefault();
      bar.querySelector('[data-archive-action="jump"]').click();
    }
  }, { signal: lifetime.signal });
  container.querySelector(".arc-viewer")?.addEventListener("contextmenu", event => {
    event.preventDefault();
    openMenu(event.clientX, event.clientY, [
      { label: t("Обновить", "Refresh"), icon: "refresh-cw", action: controls.reload },
      { label: t("Развернуть", "Fullscreen"), icon: "maximize", action: controls.fullscreen },
      { label: t("Снимок", "Snapshot"), icon: "camera", action: controls.snapshot },
      { label: t("Просмотр этой камеры", "View this camera"), icon: "monitor", action: () => options.onLive(controls.cameraId()) },
      { label: t("Убрать запись из плеера", "Clear the player"), icon: "x", action: controls.clear },
    ]);
  }, { signal: lifetime.signal });
  return () => lifetime.abort();
}

function showCalendar(controls, language, signal) {
  const C = window.VMSArchiveCore;
  let month = monthRange(controls.currentTime());
  let lookup;
  const dateLabel = new Intl.DateTimeFormat(language, { year: "numeric", month: "long" });
  const weekday = new Intl.DateTimeFormat(language, { weekday: "short" });
  modal({
    title: t("Календарь записей", "Recording calendar"),
    body: `<div class="row"><button class="icon-btn" data-month="-1" aria-label="${esc(t("Предыдущий месяц", "Previous month"))}">${icon("chevron-left")}</button>
      <strong data-month-name></strong><span class="spacer"></span><button class="icon-btn" data-month="1" aria-label="${esc(t("Следующий месяц", "Next month"))}">${icon("chevron-right")}</button></div>
      <p class="small muted" data-calendar-status role="status"></p><div class="archive-month"></div>`,
    onClose: () => lookup?.abort(),
    onMount(panel, close) {
      signal.addEventListener("abort", close, { once: true });
      const grid = panel.querySelector(".archive-month");
      const status = panel.querySelector("[data-calendar-status]");
      const paint = async () => {
        lookup?.abort();
        const controller = new AbortController();
        lookup = controller;
        const range = month;
        panel.querySelector("[data-month-name]").textContent = dateLabel.format(range.start);
        status.textContent = t("Проверяем записи…", "Checking recordings…");
        const cells = [];
        for (let i = 0; i < 7; i++) cells.push(`<span class="day-heading">${esc(weekday.format(new Date(2026, 0, 5 + i)))}</span>`);
        const offset = (range.start.getDay() + 6) % 7;
        for (let i = 0; i < offset; i++) cells.push("<span></span>");
        for (let day = 1; day < 32; day++) {
          const date = new Date(range.start.getFullYear(), range.start.getMonth(), day);
          if (date >= range.end) break;
          cells.push(`<button class="btn" data-day="${C.local(+date).slice(0, 10)}">${day}</button>`);
        }
        grid.innerHTML = cells.join("");
        try {
          const intervals = await controls.month(+range.start, +range.end, controller.signal);
          if (controller.signal.aborted) return;
          let days = 0;
          for (const button of grid.querySelectorAll("[data-day]")) {
            const day = C.dayRange(button.dataset.day);
            const found = intervals.some(record => record.start < day.end && record.end > day.start);
            button.classList.toggle("has-records", found);
            button.setAttribute("aria-label", button.dataset.day + " · " + (found ? t("есть запись", "recordings available") : t("нет записи", "no recordings")));
            if (found) days++;
          }
          status.textContent = days ? t(`Дней с записью: ${days}`, `Days with recordings: ${days}`) : t("За этот месяц записей нет", "No recordings this month");
        } catch (error) {
          if (!controller.signal.aborted) status.textContent = error.message;
        }
      };
      panel.querySelectorAll("[data-month]").forEach(button => button.onclick = () => {
        month = monthRange(+month.start, Number(button.dataset.month));
        paint();
      });
      grid.onclick = event => {
        const day = event.target.closest("[data-day]")?.dataset.day;
        if (!day) return;
        close();
        controls.day(day);
      };
      paint();
    },
  });
}
