import {
  HOUR_HEIGHT,
  MINUTE_STEP,
  createTaskId,
  clamp,
} from "../shared/constants.js";
import { toTime, formatDuration } from "../shared/time.js";
import { totalGapMinutes, totalTaskMin, totalTaskMax } from "../shared/aggregates.js";
import { normalizeGaps } from "../gaps/gap-rules.js";
import { normalizeTaskDeadline } from "../tasks/task-deadlines.js";
import {
  planDayISOForWeekdayIndex,
  formatShortPlanDay,
  normalizePlanWeekMondayISO,
  mondayISOFOrCurrentWeek,
  toISODateOnlyLocal,
} from "../week-plan/plan-week.js";
import { computeWeekSurprises } from "../surprise/week-surprises.js";
import { computeWeekPreviews, orderedWeekdayIndices } from "../week-plan/week-plan.js";
import { buildICSWeekCalendar, formatWeekPlanPlainText } from "../export/week-export.js";
import { computeWeekFitDiagnostics } from "../week-plan/fit-diagnostics.js";
import {
  loadAppState,
  persistAppState,
  getActiveProfile,
  addProfile,
  removeProfile,
  migrateToAppState,
  BACKGROUND_OPTIONS,
  FONT_SCALES,
  resolveBackgroundId,
} from "../app-state.js";
import { escapeHtml } from "../platform/dom-escape.js";

const escapeAttr = s =>
  String(s)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/\r?\n/g, " ")
    .trim();
import { buildFitIssues } from "../week-plan/fit-issues.js";
import { SCHEDULE_TEMPLATES } from "../gaps/schedule-templates.js";
import {
  supportsLinkedJsonFile,
  getLinkedJsonFileHandle,
  clearLinkedJsonFileHandle,
  pickJsonSaveFile,
  writeTextToLinkedJsonFile,
} from "../platform/linked-json-file.js";
import {
  encodeAppStatePayload,
  decodeAppStatePayload,
  SHARE_HASH_PREFIX,
  MAX_SHARE_URL_CHARS,
} from "../platform/share-link.js";
import { normalizeRepeatWeekdays } from "../tasks/task-deadlines.js";

const DAY_SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const DAY_LONG = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
// Week preview hour height (Design review item 6: 34 → 46 px); Compact keeps the old 34.
// The phone shows one day, so it has room for 60 px (Design 6c).
const CALENDAR_HOUR_PX = 46;
const CALENDAR_PHONE_HOUR_PX = 60;
const CALENDAR_COMPACT_HOUR_PX = 34;
// Plan select actions that sit after the plans.
const PLAN_NEW = "__new";
const PLAN_RENAME = "__rename";
const PLAN_DELETE = "__delete";
let calendarZoom = 1;
const CAL_ZOOM_MIN = 0.7;
const CAL_ZOOM_MAX = 1.35;
const CAL_ZOOM_STEP = 0.15;
const ONBOARDING_STORAGE_KEY = "easy-timetable-onboarding-v1";

export function bootstrapTimetableApp() {
  let app = loadAppState();
  let activeEditDay = 0;
  const undoStack = [];

  const profile = () => getActiveProfile(app);
  const editingGaps = () => profile().gapsByDay[activeEditDay];

  const cloneGaps = gaps => gaps.map(g => ({ ...g }));
  const cloneTasks = tasks => tasks.map(t => ({ ...t }));

  const pushUndo = entry => {
    undoStack.push(entry);
    if (undoStack.length > 40) undoStack.shift();
  };

  const orderedDayIndices = () => orderedWeekdayIndices(app.weekStartsOn);

  const media = q => (typeof window.matchMedia === "function" ? window.matchMedia(q) : null);
  const darkQuery = media("(prefers-color-scheme: dark)");
  const reducedMotionQuery = media("(prefers-reduced-motion: reduce)");
  const phoneQuery = media("(max-width: 640px)");

  /** The backdrop being shown: the saved choice, or Dark/Linen by the device setting. */
  const shownBackgroundId = () => resolveBackgroundId(app.backgroundId, !!darkQuery?.matches);

  const applyChrome = () => {
    const root = document.documentElement;
    const bg = shownBackgroundId();
    root.dataset.workshopBg = bg;
    root.dataset.fontScale = app.fontScale;
    root.dataset.reduceMotion = app.reduceMotion ? "1" : "0";
    // Calm motion or the OS setting stops the backdrop's drift (a-build.md, rule 5).
    root.dataset.backdropMotion = app.reduceMotion || reducedMotionQuery?.matches ? "off" : "on";
    root.dataset.calendarCompact = app.calendarCompact ? "1" : "0";
    const opt = BACKGROUND_OPTIONS.find(b => b.id === bg);
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", opt?.bg ?? "#ede6d4");
  };

  const getHourHeight = () =>
    app.calendarCompact
      ? CALENDAR_COMPACT_HOUR_PX
      : phoneQuery?.matches
        ? CALENDAR_PHONE_HOUR_PX
        : CALENDAR_HOUR_PX;

  const prefersReducedMotion = () =>
    document.documentElement.dataset.reduceMotion === "1" || !!reducedMotionQuery?.matches;
  const scrollBehavior = () => (prefersReducedMotion() ? "auto" : "smooth");

  const weekDiagnostics = () =>
    computeWeekFitDiagnostics({
      gapsByDay: profile().gapsByDay,
      tasks: profile().tasks,
      keepBuffer: profile().keepBuffer,
      planWeekMondayISO: app.planWeekMonday,
      generationStyle: profile().generationStyle,
    });

  const els = {
    stepButtons: [...document.querySelectorAll(".step-btn")],
    stepPanels: [...document.querySelectorAll("[data-step-panel]")],
    dayTimeline: document.getElementById("dayTimeline"),
    dayTimelineRail: document.getElementById("dayTimelineRail"),
    dayTimelineLines: document.getElementById("dayTimelineLines"),
    dayTimelineTrack: document.getElementById("dayTimelineTrack"),
    dayTimelineDayLabel: document.getElementById("dayTimelineDayLabel"),
    dayTimelineShell: document.getElementById("dayTimelineShell"),
    weekTimeline: document.getElementById("weekTimeline"),
    gapList: document.getElementById("gapList"),
    taskForm: document.getElementById("taskForm"),
    taskName: document.getElementById("taskName"),
    taskMin: document.getElementById("taskMin"),
    taskMax: document.getElementById("taskMax"),
    taskMessage: document.getElementById("taskMessage"),
    taskList: document.getElementById("taskList"),
    taskCountMeta: document.getElementById("taskCountMeta"),
    priorityList: document.getElementById("priorityList"),
    stylePicker: document.getElementById("stylePicker"),
    keepBuffer: document.getElementById("keepBuffer"),
    fitIssues: document.getElementById("fitIssues"),
    calendarGrid: document.getElementById("calendarGrid"),
    previewSummary: document.getElementById("previewSummary"),
    unscheduledList: document.getElementById("unscheduledList"),
    statFree: document.getElementById("statFree"),
    statTasks: document.getElementById("statTasks"),
    statStatus: document.getElementById("statStatus"),
    profileSelect: document.getElementById("profileSelect"),
    exportBtn: document.getElementById("exportBtn"),
    importBtn: document.getElementById("importBtn"),
    importFile: document.getElementById("importFile"),
    undoBtn: document.getElementById("undoBtn"),
    backgroundSwatches: document.getElementById("backgroundSwatches"),
    weekStartSelect: document.getElementById("weekStartSelect"),
    planWeekMondayInput: document.getElementById("planWeekMondayInput"),
    reduceMotionToggle: document.getElementById("reduceMotionToggle"),
    fontScaleSelect: document.getElementById("fontScaleSelect"),
    copyDaySource: document.getElementById("copyDaySource"),
    copyDayBtn: document.getElementById("copyDayBtn"),
    templateRow: document.getElementById("templateRow"),
    heroStatStatus: document.getElementById("heroStatStatus"),
    continueStep12: document.getElementById("continueStep12"),
    continueStep23: document.getElementById("continueStep23"),
    weekStrip: document.getElementById("weekStrip"),
    taskSubmitBtn: document.getElementById("taskSubmitBtn"),
    cancelTaskEditBtn: document.getElementById("cancelTaskEditBtn"),
    taskDeadline: document.getElementById("taskDeadline"),
    taskDeadlineClear: document.getElementById("taskDeadlineClear"),
    calendarShell: document.getElementById("calendarShell"),
    calendarScrollHint: document.getElementById("calendarScrollHint"),
    calendarCompactToggle: document.getElementById("calendarCompactToggle"),
    calendarZoomIn: document.getElementById("calendarZoomIn"),
    calendarZoomOut: document.getElementById("calendarZoomOut"),
    calendarZoomLabel: document.getElementById("calendarZoomLabel"),
    appToast: document.getElementById("appToast"),
    appToastText: document.getElementById("appToastText"),
    appToastAction: document.getElementById("appToastAction"),
    unlinkSaveBtn: document.getElementById("unlinkSaveBtn"),
    linkSaveBtn: document.getElementById("linkSaveBtn"),
    bulkApplySourceLabel: document.getElementById("bulkApplySourceLabel"),
    bulkDayChecks: document.getElementById("bulkDayChecks"),
    bulkApplyGapsBtn: document.getElementById("bulkApplyGapsBtn"),
    bulkSelectWeekdays: document.getElementById("bulkSelectWeekdays"),
    bulkSelectAllOther: document.getElementById("bulkSelectAllOther"),
    exportIcsBtn: document.getElementById("exportIcsBtn"),
    copyWeekTextBtn: document.getElementById("copyWeekTextBtn"),
    onboardingDialog: document.getElementById("onboardingDialog"),
    onboardingDismiss: document.getElementById("onboardingDismiss"),
    onboardingStartStep1: document.getElementById("onboardingStartStep1"),
    onboardingDontShow: document.getElementById("onboardingDontShow"),
    stepNavAnchor: document.getElementById("stepNavAnchor"),
    taskRepeatChips: document.getElementById("taskRepeatChips"),
    taskRepeatAllBtn: document.getElementById("taskRepeatAllBtn"),
    nextUpCard: document.getElementById("nextUpCard"),
    nextUpText: document.getElementById("nextUpText"),
    notifyNextBtn: document.getElementById("notifyNextBtn"),
    shareLinkBtn: document.getElementById("shareLinkBtn"),
    shortcutsBtn: document.getElementById("shortcutsBtn"),
    shortcutsDialog: document.getElementById("shortcutsDialog"),
    shortcutsClose: document.getElementById("shortcutsClose"),
    gapListTitle: document.getElementById("gapListTitle"),
    weekTitle: document.getElementById("weekTitle"),
    previewDayStrip: document.getElementById("previewDayStrip"),
    blockSheet: document.getElementById("blockSheet"),
    blockSheetTitle: document.getElementById("blockSheetTitle"),
    blockSheetWhen: document.getElementById("blockSheetWhen"),
    blockSheetNote: document.getElementById("blockSheetNote"),
    blockSheetActions: document.getElementById("blockSheetActions"),
    blockSheetClose: document.getElementById("blockSheetClose"),
    popovers: [...document.querySelectorAll("details.pop")],
  };

  let draggedTaskId = null;
  let dayTimelineDrag = null;

  const setMessage = (el, text, type = "") => {
    el.textContent = text;
    el.className = `inline-message ${type}`.trim();
  };

  const clearMessage = el => {
    el.textContent = "";
    el.className = "inline-message";
  };

  let linkedFileDebounce = null;

  const saveApp = () => {
    persistAppState(app);
    clearTimeout(linkedFileDebounce);
    linkedFileDebounce = setTimeout(() => void flushLinkedBackup(), 650);
  };

  const updateLinkedSaveRow = async () => {
    if (!supportsLinkedJsonFile()) {
      if (els.linkSaveBtn) els.linkSaveBtn.hidden = true;
      if (els.unlinkSaveBtn) els.unlinkSaveBtn.hidden = true;
      return;
    }
    if (els.linkSaveBtn) els.linkSaveBtn.hidden = false;
    const h = await getLinkedJsonFileHandle();
    if (els.linkSaveBtn) els.linkSaveBtn.textContent = h ? "Change backup file…" : "Link backup file…";
    if (els.unlinkSaveBtn) els.unlinkSaveBtn.hidden = !h;
  };

  let toastHideTimer = null;
  const hideToast = () => {
    if (els.appToast) els.appToast.hidden = true;
    if (els.appToastAction) {
      els.appToastAction.hidden = true;
      els.appToastAction.onclick = null;
    }
  };

  const showToast = (text, { undo = false } = {}) => {
    if (!els.appToast || !els.appToastText) return;
    els.appToastText.textContent = text;
    els.appToast.hidden = false;
    if (els.appToastAction) {
      els.appToastAction.hidden = !undo;
      if (undo)
        els.appToastAction.onclick = () => {
          performUndo();
          hideToast();
        };
    }
    clearTimeout(toastHideTimer);
    toastHideTimer = setTimeout(hideToast, 6500);
  };

  const flushLinkedBackup = async () => {
    const json = `${JSON.stringify(app, null, 2)}\n`;
    const r = await writeTextToLinkedJsonFile(json);
    if (!r.ok && r.reason === "permission") {
      showToast("Could not write linked backup — grant file access or unlink and link again.");
    }
  };

  const renderHeroForStep = step => {
    if (typeof document === "undefined") return;
    const base = "Easy Timetable";
    if (step === 1) document.title = `${base} · Time`;
    else if (step === 2) document.title = `${base} · Tasks`;
    else document.title = `${base} · Plan`;
  };

  const renderContinueRow = () => {
    const p = profile();
    const step = p.activeStep || 1;
    const hasGaps = p.gapsByDay.some(d => d.length);
    if (els.continueStep12) els.continueStep12.hidden = !(step === 1 && hasGaps);
    if (els.continueStep23) els.continueStep23.hidden = !(step === 2 && p.tasks.length > 0);
  };

  const getPlanHealthKey = () => {
    const p = profile();
    const hasGaps = p.gapsByDay.some(d => d.length);
    const taskCount = p.tasks.length;
    const info = weekDiagnostics();
    if (!hasGaps && !taskCount) return "waiting";
    if (!hasGaps) return "need-gaps";
    if (!taskCount) return "need-tasks";
    if (info.impossible.length || info.minNeed > info.usable || info.unplaced.length) return "error";
    if (info.maxNeed > info.usable) return "warning";
    return "success";
  };

  const healthKeyToPalette = key =>
    key === "waiting" || key === "need-tasks" ? "info" : key === "need-gaps" ? "warning" : key;

  const applyHeroHealthUi = () => {
    if (els.heroStatStatus) els.heroStatStatus.dataset.health = healthKeyToPalette(getPlanHealthKey());
  };

  const applyCalendarZoomStyle = () => {
    if (!els.calendarShell) return;
    // zoom (not transform) so the zoomed grid takes real space and scrolls inside its card.
    const grid = els.calendarGrid;
    if (grid) grid.style.zoom = calendarZoom === 1 ? "" : String(calendarZoom);
    if (els.calendarZoomLabel)
      els.calendarZoomLabel.textContent = `${Math.round(calendarZoom * 100)}%`;
  };

  const setActiveStep = step => {
    profile().activeStep = step;
    els.stepButtons.forEach(btn => {
      const isActive = Number(btn.dataset.step) === step;
      btn.classList.toggle("active", isActive);
      if (isActive) btn.setAttribute("aria-current", "step");
      else btn.removeAttribute("aria-current");
    });
    els.stepPanels.forEach(panel => {
      const show = Number(panel.dataset.stepPanel) === step;
      panel.classList.toggle("active", show);
      panel.hidden = !show;
    });
    renderHeroForStep(step);
    renderContinueRow();
    saveApp();
  };

  const state = {
    editingTaskId: null,
  };

  const renderTaskRepeatChips = () => {
    if (!els.taskRepeatChips) return;
    els.taskRepeatChips.innerHTML = DAY_SHORT.map(
      (label, idx) =>
        `<button type="button" class="chip active" data-repeat-dow="${idx}" aria-pressed="true">${label}</button>`,
    ).join("");
  };

  const readRepeatWeekdaysFromUi = () => {
    const chips = els.taskRepeatChips?.querySelectorAll("[data-repeat-dow]");
    if (!chips?.length) return null;
    const on = [...chips]
      .filter(c => c.classList.contains("active"))
      .map(c => Number(c.dataset.repeatDow))
      .sort((a, b) => a - b);
    if (on.length === 7) return null;
    return on;
  };

  const setRepeatWeekdaysAll = () => {
    els.taskRepeatChips?.querySelectorAll("[data-repeat-dow]").forEach(c => {
      c.classList.add("active");
      c.setAttribute("aria-pressed", "true");
    });
  };

  const setRepeatWeekdaysFromTask = task => {
    const rw = normalizeRepeatWeekdays(task?.repeatWeekdays);
    els.taskRepeatChips?.querySelectorAll("[data-repeat-dow]").forEach(c => {
      const idx = Number(c.dataset.repeatDow);
      const on = rw == null || rw.includes(idx);
      c.classList.toggle("active", on);
      c.setAttribute("aria-pressed", on ? "true" : "false");
    });
  };

  const resetTaskComposer = () => {
    state.editingTaskId = null;
    if (els.cancelTaskEditBtn) els.cancelTaskEditBtn.hidden = true;
    if (els.taskSubmitBtn) els.taskSubmitBtn.textContent = "Add task";
    if (els.taskDeadline) els.taskDeadline.value = "";
    setRepeatWeekdaysAll();
  };

  const taskDueCaption = task => {
    const iso = normalizeTaskDeadline(task?.deadline);
    if (!iso) return "";
    return `Due ${formatShortPlanDay(iso)}`;
  };

  const taskRepeatCaption = task => {
    const rw = normalizeRepeatWeekdays(task?.repeatWeekdays);
    if (!rw) return "";
    return ` · ${rw.map(i => DAY_SHORT[i]).join(", ")}`;
  };

  const DAY_TIMELINE_TOTAL_HEIGHT = 24 * HOUR_HEIGHT;
  const DEFAULT_GAP_DURATION = 30;
  let timelineMode = "day";

  const gapsForDay = dayIdx => profile().gapsByDay[dayIdx];

  const dayTimelineMinutesFromClientY = (clientY, trackEl) => {
    const rect = trackEl.getBoundingClientRect();
    const raw = ((clientY - rect.top) / HOUR_HEIGHT) * 60;
    return clamp(Math.round(raw / MINUTE_STEP) * MINUTE_STEP, 0, 24 * 60);
  };

  const dayTimelineBlockHtml = gap => {
    const top = (gap.startMinutes / 60) * HOUR_HEIGHT;
    const height = Math.max(20, ((gap.endMinutes - gap.startMinutes) / 60) * HOUR_HEIGHT);
    return `
      <div class="calendar-block gap day-timeline-block" data-gap-id="${gap.id}" style="top:${top}px;height:${height}px;">
        <div class="day-timeline-handle day-timeline-handle-top" data-handle="start" aria-hidden="true"></div>
        <div class="day-timeline-block-body">
          <span class="day-timeline-block-time">${gap.start}–${gap.end} · ${formatDuration(gap.duration)}</span>
        </div>
        <button type="button" class="day-timeline-block-remove" data-gap-delete="${gap.id}" title="Remove" aria-label="Remove gap">×</button>
        <div class="day-timeline-handle day-timeline-handle-bottom" data-handle="end" aria-hidden="true"></div>
      </div>`;
  };

  const bindDayTimelineTrack = track => {
    track.addEventListener("pointerdown", onDayTimelinePointerDown);
  };

  const renderDayTimeline = () => {
    if (!els.dayTimeline || !els.dayTimelineTrack) return;
    els.dayTimeline.style.height = `${DAY_TIMELINE_TOTAL_HEIGHT}px`;

    const labels = [];
    const lines = [];
    for (let hour = 0; hour <= 24; hour += 1) {
      const top = hour * HOUR_HEIGHT;
      if (hour < 24) {
        labels.push(`<div class="time-label" style="top:${top}px">${String(hour).padStart(2, "0")}:00</div>`);
      }
      lines.push(`<div class="hour-line" style="top:${top}px"></div>`);
    }
    if (els.dayTimelineRail) els.dayTimelineRail.innerHTML = labels.join("");
    if (els.dayTimelineLines) els.dayTimelineLines.innerHTML = lines.join("");

    els.dayTimelineTrack.dataset.dayIdx = String(activeEditDay);
    els.dayTimelineTrack.innerHTML = gapsForDay(activeEditDay).map(dayTimelineBlockHtml).join("");
  };

  const renderWeekTimeline = () => {
    if (!els.weekTimeline) return;
    const order = orderedDayIndices();
    const heads = order.map(dayIdx => `<div class="week-col-head-static">${DAY_SHORT[dayIdx]}</div>`).join("");

    const labels = [];
    const lines = [];
    for (let hour = 0; hour <= 24; hour += 1) {
      const top = hour * HOUR_HEIGHT;
      if (hour < 24) {
        labels.push(`<div class="time-label" style="top:${top}px">${String(hour).padStart(2, "0")}:00</div>`);
      }
      lines.push(`<div class="hour-line week-hour-line" style="top:${top}px"></div>`);
    }

    const columns = order
      .map(
        dayIdx => `
        <div class="week-col">
          <div class="week-col-track day-timeline-track" data-day-idx="${dayIdx}" style="height:${DAY_TIMELINE_TOTAL_HEIGHT}px">
            ${gapsForDay(dayIdx).map(dayTimelineBlockHtml).join("")}
          </div>
        </div>`,
      )
      .join("");

    els.weekTimeline.innerHTML = `
      <div class="calendar-week-head">
        <div class="week-corner" aria-hidden="true"></div>
        ${heads}
      </div>
      <div class="calendar-week-grid" style="min-height:${DAY_TIMELINE_TOTAL_HEIGHT}px">
        <div class="time-rail">${labels.join("")}</div>
        <div class="week-columns-wrap" style="height:${DAY_TIMELINE_TOTAL_HEIGHT}px">
          <div class="week-hour-lines">${lines.join("")}</div>
          <div class="week-columns">${columns}</div>
        </div>
      </div>
    `;
    els.weekTimeline.querySelectorAll(".day-timeline-track").forEach(bindDayTimelineTrack);
  };

  const updateTimelineModeButtons = () => {
    document.querySelectorAll("[data-timeline-mode]").forEach(button => {
      const on = button.dataset.timelineMode === timelineMode;
      button.classList.toggle("active", on);
      button.setAttribute("aria-pressed", on ? "true" : "false");
    });
  };

  const renderTimeline = () => {
    const isWeek = timelineMode === "week";
    if (els.dayTimeline) els.dayTimeline.hidden = isWeek;
    if (els.weekTimeline) els.weekTimeline.hidden = !isWeek;
    if (els.dayTimelineDayLabel) {
      els.dayTimelineDayLabel.textContent = isWeek ? "Whole week" : DAY_LONG[activeEditDay];
    }
    if (isWeek) renderWeekTimeline();
    else renderDayTimeline();
    updateTimelineModeButtons();
  };

  const setTimelineMode = mode => {
    if (mode === timelineMode) return;
    timelineMode = mode;
    renderTimeline();
  };

  const scrollTimelineToDefaultHour = (hour = 7) => {
    if (els.dayTimelineShell) els.dayTimelineShell.scrollTop = hour * HOUR_HEIGHT - 24;
  };

  const positionDayTimelineBlock = (trackEl, gapId, start, end) => {
    const el = trackEl.querySelector(`.day-timeline-block[data-gap-id="${gapId}"]`);
    if (!el) return;
    const top = (start / 60) * HOUR_HEIGHT;
    const height = Math.max(20, ((end - start) / 60) * HOUR_HEIGHT);
    el.style.top = `${top}px`;
    el.style.height = `${height}px`;
    const timeEl = el.querySelector(".day-timeline-block-time");
    if (timeEl) timeEl.textContent = `${toTime(start)}–${toTime(end)} · ${formatDuration(end - start)}`;
  };

  const updateTimelineGhost = (ghostEl, start, end) => {
    const top = (start / 60) * HOUR_HEIGHT;
    const height = Math.max(20, ((end - start) / 60) * HOUR_HEIGHT);
    ghostEl.style.top = `${top}px`;
    ghostEl.style.height = `${height}px`;
    ghostEl.textContent = `${toTime(start)}–${toTime(end)} · ${formatDuration(end - start)}`;
  };

  const commitGap = (dayIdx, gapId, start, end) => {
    if (end <= start) return;
    const gaps = profile().gapsByDay[dayIdx];
    const base = gaps.filter(gap => gap.id !== gapId);
    base.push({
      id: gapId || createTaskId(),
      startMinutes: start,
      endMinutes: end,
      start: toTime(start),
      end: toTime(end),
      duration: end - start,
    });
    profile().gapsByDay[dayIdx] = normalizeGaps(base);
    refreshEverything();
  };

  const onDayTimelinePointerMove = event => {
    if (!dayTimelineDrag) return;

    if (dayTimelineDrag.mode === "move") {
      const overTrack =
        document.elementFromPoint(event.clientX, event.clientY)?.closest(".day-timeline-track") ||
        dayTimelineDrag.trackEl;
      const overDayIdx = Number(overTrack.dataset.dayIdx);
      if (overTrack !== dayTimelineDrag.trackEl && !Number.isNaN(overDayIdx)) {
        const blockEl = dayTimelineDrag.trackEl.querySelector(
          `.day-timeline-block[data-gap-id="${dayTimelineDrag.gapId}"]`,
        );
        if (blockEl) overTrack.appendChild(blockEl);
        dayTimelineDrag.trackEl = overTrack;
        dayTimelineDrag.targetDayIdx = overDayIdx;
        dayTimelineDrag.moved = true;
      }
      const isCopy = event.altKey;
      if (isCopy !== dayTimelineDrag.copy) {
        dayTimelineDrag.copy = isCopy;
        const blockEl = dayTimelineDrag.trackEl.querySelector(
          `.day-timeline-block[data-gap-id="${dayTimelineDrag.gapId}"]`,
        );
        blockEl?.classList.toggle("copying", isCopy);
      }
    }

    const minutes = dayTimelineMinutesFromClientY(event.clientY, dayTimelineDrag.trackEl);

    if (dayTimelineDrag.mode === "create") {
      const start = Math.min(dayTimelineDrag.anchorMinutes, minutes);
      const end = Math.max(dayTimelineDrag.anchorMinutes, minutes, start + MINUTE_STEP);
      dayTimelineDrag.previewStart = start;
      dayTimelineDrag.previewEnd = end;
      if (Math.abs(minutes - dayTimelineDrag.anchorMinutes) >= MINUTE_STEP) dayTimelineDrag.moved = true;
      updateTimelineGhost(dayTimelineDrag.ghostEl, start, end);
      return;
    }

    const duration = dayTimelineDrag.original.end - dayTimelineDrag.original.start;
    let newStart = dayTimelineDrag.original.start;
    let newEnd = dayTimelineDrag.original.end;

    if (dayTimelineDrag.mode === "move") {
      const delta = minutes - dayTimelineDrag.pointerStartMinutes;
      if (delta !== 0) dayTimelineDrag.moved = true;
      newStart = clamp(dayTimelineDrag.original.start + delta, 0, 24 * 60 - duration);
      newEnd = newStart + duration;
    } else if (dayTimelineDrag.mode === "resize-start") {
      newStart = clamp(minutes, 0, dayTimelineDrag.original.end - MINUTE_STEP);
      newEnd = dayTimelineDrag.original.end;
      dayTimelineDrag.moved = true;
    } else if (dayTimelineDrag.mode === "resize-end") {
      newStart = dayTimelineDrag.original.start;
      newEnd = clamp(minutes, dayTimelineDrag.original.start + MINUTE_STEP, 24 * 60);
      dayTimelineDrag.moved = true;
    }

    dayTimelineDrag.previewStart = newStart;
    dayTimelineDrag.previewEnd = newEnd;
    positionDayTimelineBlock(dayTimelineDrag.trackEl, dayTimelineDrag.gapId, newStart, newEnd);
  };

  const onDayTimelinePointerUp = () => {
    window.removeEventListener("pointermove", onDayTimelinePointerMove);
    const drag = dayTimelineDrag;
    dayTimelineDrag = null;
    if (!drag) return;

    drag.trackEl.classList.remove("is-dragging");

    if (drag.mode === "create") {
      drag.ghostEl?.remove();
      let start = drag.previewStart;
      let end = drag.previewEnd;
      if (!drag.moved) {
        start = drag.anchorMinutes;
        end = clamp(start + DEFAULT_GAP_DURATION, start + MINUTE_STEP, 24 * 60);
      }
      commitGap(drag.dayIdx, null, start, end);
      return;
    }

    const el = drag.trackEl.querySelector(`.day-timeline-block[data-gap-id="${drag.gapId}"]`);
    el?.classList.remove("dragging", "copying");

    if (!drag.moved) return;

    if (drag.mode === "move" && drag.copy) {
      commitGap(drag.targetDayIdx, null, drag.previewStart, drag.previewEnd);
      return;
    }

    if (drag.mode === "move" && drag.targetDayIdx !== drag.dayIdx) {
      profile().gapsByDay[drag.dayIdx] = profile().gapsByDay[drag.dayIdx].filter(gap => gap.id !== drag.gapId);
      commitGap(drag.targetDayIdx, drag.gapId, drag.previewStart, drag.previewEnd);
      return;
    }

    commitGap(drag.dayIdx, drag.gapId, drag.previewStart, drag.previewEnd);
  };

  const onDayTimelinePointerDown = event => {
    if (event.button !== undefined && event.button !== 0) return;
    const track = event.currentTarget;
    if (event.target.closest(".day-timeline-block-remove")) return;

    const dayIdx = Number(track.dataset.dayIdx);
    const gaps = gapsForDay(dayIdx);
    const blockEl = event.target.closest(".day-timeline-block");
    const handleEl = event.target.closest(".day-timeline-handle");
    const pointerMinutes = dayTimelineMinutesFromClientY(event.clientY, track);

    if (blockEl && handleEl) {
      const gapId = Number(blockEl.dataset.gapId);
      const gap = gaps.find(g => g.id === gapId);
      if (!gap) return;
      dayTimelineDrag = {
        mode: handleEl.dataset.handle === "start" ? "resize-start" : "resize-end",
        dayIdx,
        trackEl: track,
        gapId,
        original: { start: gap.startMinutes, end: gap.endMinutes },
        moved: false,
      };
      blockEl.classList.add("dragging");
    } else if (blockEl) {
      const gapId = Number(blockEl.dataset.gapId);
      const gap = gaps.find(g => g.id === gapId);
      if (!gap) return;
      dayTimelineDrag = {
        mode: "move",
        dayIdx,
        targetDayIdx: dayIdx,
        trackEl: track,
        gapId,
        original: { start: gap.startMinutes, end: gap.endMinutes },
        pointerStartMinutes: pointerMinutes,
        copy: false,
        moved: false,
      };
      blockEl.classList.add("dragging");
    } else {
      const ghost = document.createElement("div");
      ghost.className = "day-timeline-ghost";
      track.appendChild(ghost);
      dayTimelineDrag = {
        mode: "create",
        dayIdx,
        trackEl: track,
        ghostEl: ghost,
        anchorMinutes: pointerMinutes,
        moved: false,
      };
      track.classList.add("is-dragging");
      updateTimelineGhost(ghost, pointerMinutes, pointerMinutes + MINUTE_STEP);
    }

    event.preventDefault();
    window.addEventListener("pointermove", onDayTimelinePointerMove);
    window.addEventListener("pointerup", onDayTimelinePointerUp, { once: true });
  };

  const removeGap = id => {
    const dayIdx = profile().gapsByDay.findIndex(dayGaps => dayGaps.some(gap => gap.id === id));
    if (dayIdx === -1) return;
    pushUndo({ kind: "gapsDay", day: dayIdx, gaps: cloneGaps(profile().gapsByDay[dayIdx]) });
    profile().gapsByDay[dayIdx] = profile().gapsByDay[dayIdx].filter(gap => gap.id !== id);
    refreshEverything();
  };

  const duplicateGap = id => {
    const gaps = editingGaps();
    const g = gaps.find(x => x.id === id);
    if (!g) return;
    pushUndo({ kind: "gapsDay", day: activeEditDay, gaps: cloneGaps(gaps) });
    const span = g.endMinutes - g.startMinutes;
    let ns = g.endMinutes;
    let ne = ns + span;
    if (ne > 24 * 60 - MINUTE_STEP) {
      ne = g.startMinutes;
      ns = Math.max(0, ne - span);
    }
    const endM = Math.min(ne, 24 * 60 - MINUTE_STEP);
    const copy = {
      id: createTaskId(),
      startMinutes: ns,
      endMinutes: endM,
      start: toTime(ns),
      end: toTime(endM),
      duration: endM - ns,
    };
    profile().gapsByDay[activeEditDay] = normalizeGaps([...gaps, copy]);
    refreshEverything();
  };

  const DEFAULT_DAY_START = 9 * 60;
  const DEFAULT_DAY_END = 17 * 60;

  const addDefaultDayGap = () => {
    pushUndo({ kind: "gapsDay", day: activeEditDay, gaps: cloneGaps(editingGaps()) });
    commitGap(activeEditDay, null, DEFAULT_DAY_START, DEFAULT_DAY_END);
  };

  const renderGaps = () => {
    const gaps = editingGaps();
    if (els.gapListTitle) els.gapListTitle.textContent = `Free time on ${DAY_LONG[activeEditDay]}`;
    if (!gaps.length) {
      els.gapList.innerHTML = `<div class="empty"><p>No free time on ${DAY_LONG[activeEditDay]} yet.</p><button type="button" class="btn" data-add-default-gap>Add ${toTime(DEFAULT_DAY_START)}–${toTime(DEFAULT_DAY_END)}</button></div>`;
      return;
    }

    els.gapList.innerHTML = gaps
      .map(
        gap => `
      <div class="row">
        <span class="row-main">${gap.start}–${gap.end}<small>${formatDuration(gap.duration)}</small></span>
        <span class="row-actions">
          <button type="button" class="btn btn-sm" data-gap-dup="${gap.id}">Duplicate</button>
          <button type="button" class="btn btn-sm danger" data-gap-delete="${gap.id}">Remove</button>
        </span>
      </div>`,
      )
      .join("");
  };

  const addTask = () => {
    const name = els.taskName.value.trim();
    let min = Number(els.taskMin.value);
    let max = Number(els.taskMax.value);

    if (!name) {
      setMessage(els.taskMessage, "Give the task a name.", "error");
      return;
    }
    if (Number.isNaN(min) || Number.isNaN(max)) {
      setMessage(els.taskMessage, "Enter valid time values.", "error");
      return;
    }

    min = clamp(Math.round(min / 5) * 5, 5, 360);
    max = clamp(Math.round(max / 5) * 5, 5, 360);
    if (min > max) [min, max] = [max, min];

    const deadlineRaw = els.taskDeadline?.value?.trim() ?? "";
    const deadline = normalizeTaskDeadline(deadlineRaw);
    const repeatSel = readRepeatWeekdaysFromUi();
    if (repeatSel && repeatSel.length === 0) {
      setMessage(els.taskMessage, "Pick at least one weekday, or tap All days.", "error");
      return;
    }

    if (state.editingTaskId != null) {
      const task = profile().tasks.find(t => t.id === state.editingTaskId);
      if (!task) {
        resetTaskComposer();
        return;
      }
      pushUndo({ kind: "tasks", tasks: cloneTasks(profile().tasks) });
      task.name = name;
      task.min = min;
      task.max = max;
      task.average = Math.round((min + max) / 2);
      if (deadline) task.deadline = deadline;
      else delete task.deadline;
      if (repeatSel?.length) task.repeatWeekdays = repeatSel;
      else delete task.repeatWeekdays;
      els.taskName.value = "";
      clearMessage(els.taskMessage);
      resetTaskComposer();
      refreshEverything();
      return;
    }

    const newTask = {
      id: createTaskId(),
      name,
      min,
      max,
      average: Math.round((min + max) / 2),
    };
    if (deadline) newTask.deadline = deadline;
    if (repeatSel?.length) newTask.repeatWeekdays = repeatSel;
    profile().tasks.push(newTask);

    els.taskName.value = "";
    clearMessage(els.taskMessage);
    refreshEverything();
  };

  const editTask = id => {
    const task = profile().tasks.find(t => t.id === id);
    if (!task) return;
    state.editingTaskId = id;
    els.taskName.value = task.name;
    els.taskMin.value = String(task.min);
    els.taskMax.value = String(task.max);
    if (els.taskDeadline) els.taskDeadline.value = task.deadline ?? "";
    setRepeatWeekdaysFromTask(task);
    if (els.cancelTaskEditBtn) els.cancelTaskEditBtn.hidden = false;
    if (els.taskSubmitBtn) els.taskSubmitBtn.textContent = "Save task";
    setActiveStep(2);
    window.scrollTo({ top: 0, behavior: scrollBehavior() });
    els.taskName.focus();
  };

  const removeTask = id => {
    pushUndo({ kind: "tasks", tasks: cloneTasks(profile().tasks) });
    profile().tasks = profile().tasks.filter(task => task.id !== id);
    if (state.editingTaskId === id) resetTaskComposer();
    refreshEverything();
  };

  const moveTask = (fromIndex, toIndex) => {
    if (
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= profile().tasks.length ||
      toIndex >= profile().tasks.length ||
      fromIndex === toIndex
    ) {
      return;
    }
    const copy = [...profile().tasks];
    const [task] = copy.splice(fromIndex, 1);
    copy.splice(toIndex, 0, task);
    profile().tasks = copy;
    refreshEverything();
  };

  const renderTaskMeta = () => {
    if (els.taskCountMeta) els.taskCountMeta.textContent = profile().tasks.length ? String(profile().tasks.length) : "";
  };

  const renderTasks = () => {
    if (!profile().tasks.length) {
      els.taskList.innerHTML = '<div class="empty"><p>No tasks yet. Add one above.</p></div>';
      return;
    }

    els.taskList.innerHTML = profile().tasks
      .map(
        task => `
      <div class="row">
        <span class="row-main">${escapeHtml(task.name)}<small>${formatDuration(task.min)}–${formatDuration(
          task.max,
        )} per session${task.deadline ? ` · ${escapeHtml(taskDueCaption(task))}` : ""}${escapeHtml(
          taskRepeatCaption(task),
        )}</small></span>
        <span class="row-actions">
          <button type="button" class="btn btn-sm" data-task-edit="${task.id}">Edit</button>
          <button type="button" class="btn btn-sm danger" data-task-delete="${task.id}">Delete</button>
        </span>
      </div>`,
      )
      .join("");
  };

  const renderPriorityList = () => {
    const tasks = profile().tasks;
    if (!tasks.length) {
      els.priorityList.innerHTML =
        '<div class="empty"><p>No tasks yet. Add tasks first, then reorder them here.</p></div>';
      return;
    }

    els.priorityList.innerHTML = tasks
      .map(
        (task, index) => `
      <div class="row priority-item" draggable="true" data-priority-id="${task.id}">
        <span class="rank">${index + 1}</span>
        <span class="row-main">${escapeHtml(task.name)}<small>${formatDuration(task.min)}–${formatDuration(task.max)}${
          task.deadline ? ` · ${escapeHtml(taskDueCaption(task))}` : ""
        }</small></span>
        <span class="row-actions">
          <button type="button" class="arw" data-priority-up="${index}" ${
            index === 0 ? "disabled" : ""
          } aria-label="Move ${escapeAttr(task.name)} up">↑</button>
          <button type="button" class="arw" data-priority-down="${index}" ${
            index === tasks.length - 1 ? "disabled" : ""
          } aria-label="Move ${escapeAttr(task.name)} down">↓</button>
        </span>
      </div>`,
      )
      .join("");
  };

  // The fit cards only: the one-line banner above them is gone, because the status pill and the
  // cards already say it (Design review item 8, 6c fix A).
  const renderFitBanner = () => {
    const p = profile();
    const gapCount = p.gapsByDay.some(d => d.length) ? 1 : 0;
    const taskCount = p.tasks.length;
    renderFitIssuesList(buildFitIssues(weekDiagnostics(), { gapCount, taskCount }));
  };

  // At most 3 issues before "Show N more", so the week preview stays near the top (Design review item 7).
  const FIT_ISSUES_SHOWN = 3;
  let fitIssuesExpanded = false;
  const renderFitIssuesList = issues => {
    if (!els.fitIssues) return;
    const hidden = fitIssuesExpanded ? 0 : Math.max(0, issues.length - FIT_ISSUES_SHOWN);
    const shown = hidden ? issues.slice(0, FIT_ISSUES_SHOWN) : issues;
    els.fitIssues.innerHTML =
      shown
        .map(issue => {
          const btn =
            issue.fixStep != null
              ? `<button type="button" class="btn btn-sm" data-fix-step="${issue.fixStep}">${escapeHtml(
                  issue.fixLabel || "Open",
                )}</button>`
              : "";
          return `<div class="fit-issue fit-issue-${issue.severity}"><p>${escapeHtml(issue.message)}</p>${btn}</div>`;
        })
        .join("") +
      (hidden
        ? `<button type="button" class="btn btn-sm fit-issues-more" data-fit-more>Show ${hidden} more</button>`
        : "");
    const more = els.fitIssues.querySelector("[data-fit-more]");
    if (more) {
      more.addEventListener("click", () => {
        fitIssuesExpanded = true;
        renderFitIssuesList(issues);
        els.fitIssues.querySelectorAll(".fit-issue")[FIT_ISSUES_SHOWN]?.querySelector("button, p")?.focus?.();
      });
    }
  };

  const renderStats = () => {
    if (!els.statFree || !els.statTasks || !els.statStatus) return;
    const p = profile();
    const freeAll = p.gapsByDay.reduce((s, g) => s + totalGapMinutes(g), 0);
    els.statFree.textContent = formatDuration(freeAll);
    els.statTasks.textContent = String(p.tasks.length);
    const key = getPlanHealthKey();
    const statusLabel = {
      waiting: "Waiting",
      "need-gaps": "Need gaps",
      "need-tasks": "Need tasks",
      error: "Won’t fit",
      warning: "Tight",
      success: "Fits",
    };
    els.statStatus.textContent = statusLabel[key];
  };

  const getCalendarRangeWeek = (order, previewsByDay) => {
    const values = [];
    order.forEach(dayIdx => {
      const gaps = profile().gapsByDay[dayIdx];
      gaps.forEach(g => values.push(g.startMinutes, g.endMinutes));
      const plan = previewsByDay.get(dayIdx);
      if (plan) plan.scheduled.forEach(t => values.push(t.startMinutes, t.endMinutes));
    });
    if (!values.length) return { startHour: 8, endHour: 22 };
    const min = Math.min(...values);
    const max = Math.max(...values);
    return {
      startHour: clamp(Math.floor(min / 60) - 1, 0, 22),
      endHour: clamp(Math.ceil(max / 60) + 1, 2, 24),
    };
  };

  const topForMinutes = (minutes, startHour) =>
    ((minutes - startHour * 60) / 60) * getHourHeight();

  // Phone: the preview shows one day at a time (a-build.md, step 3). null = not picked yet.
  let previewDay = null;
  const defaultPreviewDay = planMonday => {
    if (planMonday && planMonday === mondayISOFOrCurrentWeek()) {
      const dow = new Date().getDay();
      return dow === 0 ? 6 : dow - 1;
    }
    return 0;
  };

  const renderPreviewDayStrip = (order, picked) => {
    if (!els.previewDayStrip) return;
    els.previewDayStrip.innerHTML = order
      .map(dayIdx => {
        const on = dayIdx === picked;
        const has = profile().gapsByDay[dayIdx].length > 0;
        return `<button type="button" role="tab" class="chip${on ? " active" : ""}${has ? " has-gaps" : ""}" aria-selected="${on}" data-preview-day="${dayIdx}">${DAY_SHORT[dayIdx]}</button>`;
      })
      .join("");
  };

  /**
   * Text inside a week block (Design 6c, replacing review item 6's rule): none under 12 px;
   * 12–33 px the name on one small line; 34 px and up the name on 2 lines, plus the time above 54 px.
   */
  const weekBlockLabel = (height, name, time) => {
    if (height < 12) return "";
    if (height < 34) return `<b class="one">${escapeHtml(name)}</b>`;
    return `<b>${escapeHtml(name)}</b>${height > 54 ? `<small>${time}</small>` : ""}`;
  };
  const blockSizeClass = height => (height < 12 ? " tiny" : height < 34 ? " thin" : "");

  // ---- Block sheet: tap or click any week block for its name, day and time (Design 6c ruling 3). ----
  // previewBlocks holds what each rendered block stands for; blockSheetActions(block) returns extra
  // buttons for a kind of block (surprises add Reroll and Remove).
  let previewBlocks = [];
  let openBlockKey = null;
  const blockKey = b => `${b.kind}|${b.dayIdx}|${b.startMinutes}`;
  const blockSheetActions = {};

  const closeBlockSheet = ({ restoreFocus = false } = {}) => {
    if (!els.blockSheet || els.blockSheet.hidden) return;
    els.blockSheet.hidden = true;
    const key = openBlockKey;
    openBlockKey = null;
    if (restoreFocus && key) {
      const i = previewBlocks.findIndex(b => blockKey(b) === key);
      els.calendarGrid.querySelector(`[data-block="${i}"]`)?.focus();
    }
  };

  const positionBlockSheet = blockEl => {
    const sheet = els.blockSheet;
    if (phoneQuery?.matches) {
      sheet.style.top = "";
      sheet.style.left = "";
      return;
    }
    const card = sheet.offsetParent ?? sheet.parentElement;
    const cardRect = card.getBoundingClientRect();
    const r = blockEl.getBoundingClientRect();
    const w = sheet.offsetWidth;
    const h = sheet.offsetHeight;
    let left = r.left - cardRect.left;
    left = Math.max(8, Math.min(left, cardRect.width - w - 8));
    let top = r.bottom - cardRect.top + 6;
    if (top + h > cardRect.height - 8 && r.top - cardRect.top - h - 6 > 8) top = r.top - cardRect.top - h - 6;
    sheet.style.left = `${left}px`;
    sheet.style.top = `${top}px`;
  };

  const openBlockSheet = (index, blockEl) => {
    const b = previewBlocks[index];
    if (!b || !els.blockSheet) return;
    const when = [
      b.dayISO ? `${DAY_LONG[b.dayIdx]} ${formatShortPlanDay(b.dayISO)}` : DAY_LONG[b.dayIdx],
      `${b.start}–${b.end}`,
      formatDuration(b.endMinutes - b.startMinutes),
    ].join(" · ");
    els.blockSheet.dataset.kind = b.kind;
    els.blockSheetTitle.textContent = b.kind === "surprise" ? `✦ ${b.name}` : b.name;
    els.blockSheetWhen.textContent = when;
    els.blockSheetNote.textContent = b.note ?? "";
    els.blockSheetNote.hidden = !b.note;
    els.blockSheetActions.innerHTML = blockSheetActions[b.kind]?.(b) ?? "";
    els.blockSheetActions.hidden = !els.blockSheetActions.innerHTML;
    els.blockSheet.hidden = false;
    openBlockKey = blockKey(b);
    positionBlockSheet(blockEl);
    (els.blockSheetActions.querySelector("button") ?? els.blockSheetClose)?.focus({ preventScroll: true });
  };

  const renderCalendarPreview = () => {
    const p = profile();
    const order = orderedDayIndices();
    const planMonday =
      normalizePlanWeekMondayISO(app.planWeekMonday) ?? normalizePlanWeekMondayISO(els.planWeekMondayInput?.value);
    const { previewsByDay } = computeWeekPreviews({
      gapsByDay: p.gapsByDay,
      tasks: p.tasks,
      generationStyle: p.generationStyle,
      keepBuffer: p.keepBuffer,
      planWeekMondayISO: planMonday,
      weekStartsOn: app.weekStartsOn,
    });

    closeBlockSheet();
    previewBlocks = [];
    if (els.weekTitle) {
      els.weekTitle.textContent = planMonday ? `Week of ${formatShortPlanDay(planMonday)}` : "Week";
    }
    if (previewDay == null) previewDay = defaultPreviewDay(planMonday);
    renderPreviewDayStrip(order, previewDay);

    if (!p.gapsByDay.some(d => d.length)) {
      els.calendarGrid.innerHTML =
        '<div class="empty"><p>Add free time on at least one day to see the week.</p></div>';
      els.calendarGrid.style.minHeight = "";
      els.previewSummary.innerHTML = "";
      els.unscheduledList.innerHTML = "";
      return;
    }

    const { startHour, endHour } = getCalendarRangeWeek(order, previewsByDay);
    const hh = getHourHeight();
    const totalHeight = (endHour - startHour) * hh;
    const todayISO = toISODateOnlyLocal(new Date());

    const labels = [];
    const hourLines = [];
    for (let hour = startHour; hour <= endHour; hour += 1) {
      const top = (hour - startHour) * hh;
      if (hour < endHour) {
        labels.push(`<div class="time-label" style="top:${top}px">${String(hour).padStart(2, "0")}:00</div>`);
      }
      hourLines.push(`<div class="hour-line" style="top:${top}px"></div>`);
    }

    const addBlock = b => {
      previewBlocks.push(b);
      return previewBlocks.length - 1;
    };

    const columns = order
      .map(dayIdx => {
        const gaps = p.gapsByDay[dayIdx];
        const scheduled = previewsByDay.get(dayIdx)?.scheduled ?? [];
        const dayISO = planMonday != null ? planDayISOForWeekdayIndex(planMonday, dayIdx) : null;
        const gapBlocks = gaps
          .map(gap => {
            const top = topForMinutes(gap.startMinutes, startHour);
            const height = ((gap.endMinutes - gap.startMinutes) / 60) * hh;
            const gapTitle = escapeAttr(`Free time · ${gap.start}–${gap.end} (${formatDuration(gap.duration)})`);
            // A free block that holds tasks shows no label, so nothing shows through them (item 6).
            const holdsTasks = scheduled.some(
              t => t.startMinutes < gap.endMinutes && t.endMinutes > gap.startMinutes,
            );
            const label = holdsTasks || height < 12 ? "" : `<span class="fl">${gap.start}–${gap.end}</span>`;
            const i = addBlock({ kind: "free", dayIdx, dayISO, name: "Free time", start: gap.start, end: gap.end, startMinutes: gap.startMinutes, endMinutes: gap.endMinutes });
            return `<div class="blk free" data-block="${i}" style="top:${top}px;height:${height}px" title="${gapTitle}">${label}</div>`;
          })
          .join("");

        const taskBlocks = scheduled
          .map(task => {
            const top = topForMinutes(task.startMinutes, startHour) + 1;
            const height = Math.max(4, ((task.endMinutes - task.startMinutes) / 60) * hh - 2);
            const dur = formatDuration(task.endMinutes - task.startMinutes);
            const dl = normalizeTaskDeadline(task.deadline);
            const due = dl ? `Due ${formatShortPlanDay(dl)}` : "";
            const tip = escapeAttr(`${task.taskName} · ${task.start}–${task.end} (${dur})${due ? ` · ${due}` : ""}`);
            const label = weekBlockLabel(height, task.taskName, `${task.start}–${task.end}`);
            const i = addBlock({ kind: "task", dayIdx, dayISO, name: task.taskName, start: task.start, end: task.end, startMinutes: task.startMinutes, endMinutes: task.endMinutes, note: due });
            return `<div class="blk task${blockSizeClass(height)}" data-block="${i}" tabindex="0" role="button" aria-label="${tip}" style="top:${top}px;height:${height}px" title="${tip}">${label}</div>`;
          })
          .join("");

        const empty = gaps.length ? "" : '<div class="empty-day">No free time</div>';
        return `
          <div class="week-col${dayIdx === previewDay ? " is-picked" : ""}" data-day="${dayIdx}" aria-label="${DAY_LONG[dayIdx]}">
            <div class="week-col-track" style="height:${totalHeight}px">${gapBlocks}${taskBlocks}${empty}</div>
          </div>`;
      })
      .join("");

    const heads = order
      .map(dayIdx => {
        const iso = planMonday != null ? planDayISOForWeekdayIndex(planMonday, dayIdx) : null;
        const isToday = iso != null && iso === todayISO;
        const dayNum = iso ? ` ${Number(iso.slice(8, 10))}` : "";
        const cls = `dh${isToday ? " today" : ""}${dayIdx === previewDay ? " is-picked" : ""}`;
        return `<div class="${cls}" data-day="${dayIdx}"><b>${DAY_SHORT[dayIdx]}${dayNum}</b>${isToday ? "<span>Today</span>" : ""}</div>`;
      })
      .join("");

    els.calendarGrid.style.minHeight = `${totalHeight + 52}px`;
    els.calendarGrid.innerHTML = `
      <div class="calendar-week-head">
        <div class="week-corner" aria-hidden="true"></div>
        ${heads}
      </div>
      <div class="calendar-week-grid">
        <div class="time-rail" style="height:${totalHeight}px">${labels.join("")}</div>
        <div class="week-columns-wrap" style="height:${totalHeight}px">
          <div class="week-hour-lines">${hourLines.join("")}</div>
          <div class="week-columns">${columns}</div>
        </div>
      </div>
    `;

    const firstPlan = order.map(d => previewsByDay.get(d)).find(Boolean);
    if (!firstPlan || !p.tasks.length) {
      els.previewSummary.innerHTML = '<p class="muted">Add tasks to see them placed into your free time.</p>';
      els.unscheduledList.innerHTML = "";
      return;
    }
    els.previewSummary.innerHTML = "";

    const notPlaced = order.flatMap(dayIdx =>
      (previewsByDay.get(dayIdx)?.unscheduled ?? []).map(task => ({ day: DAY_SHORT[dayIdx], dayIdx, task })),
    );
    if (!notPlaced.length) {
      els.unscheduledList.innerHTML = "";
      return;
    }

    // "Not placed (N)" (Design 6c fix B).
    els.unscheduledList.innerHTML =
      `<h4 class="list-title">Not placed (${notPlaced.length})</h4>` +
      notPlaced
        .map(
          ({ day, dayIdx, task }) => `
          <div class="row">
            <span class="row-main"><span class="day-tag">${day}</span> ${escapeHtml(task.taskName)} · ${formatDuration(task.duration)}</span>
            <span class="row-actions">
              <button type="button" class="btn btn-sm" data-raise-priority="${task.taskId}">Raise priority</button>
              <button type="button" class="btn btn-sm" data-edit-gaps-day="${dayIdx}">Edit free time</button>
            </span>
          </div>`,
        )
        .join("");
  };

  let calendarScrollHintListenersBound = false;
  const updateCalendarScrollHint = () => {
    const shell = els.calendarShell;
    const hint = els.calendarScrollHint;
    if (!shell || !hint) return;
    const canScroll = shell.scrollWidth > shell.clientWidth + 2;
    const atEnd = shell.scrollLeft + shell.clientWidth >= shell.scrollWidth - 2;
    const show = canScroll && !atEnd;
    hint.hidden = !show;
    hint.setAttribute("aria-hidden", show ? "false" : "true");
  };

  const bindCalendarScrollHint = () => {
    const shell = els.calendarShell;
    if (!shell || calendarScrollHintListenersBound) return;
    calendarScrollHintListenersBound = true;
    shell.addEventListener("scroll", updateCalendarScrollHint, { passive: true });
    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(() => updateCalendarScrollHint()).observe(shell);
    }
    window.addEventListener("resize", updateCalendarScrollHint, { passive: true });
  };

  const renderBulkApplyBar = () => {
    if (!els.bulkDayChecks || !els.bulkApplySourceLabel) return;
    els.bulkApplySourceLabel.textContent = DAY_SHORT[activeEditDay];
    const order = orderedDayIndices();
    els.bulkDayChecks.innerHTML = order
      .filter(dayIdx => dayIdx !== activeEditDay)
      .map(
        dayIdx =>
          `<label class="chip check-chip"><input type="checkbox" class="bulk-day-cb" value="${dayIdx}" /> <span>${DAY_SHORT[dayIdx]}</span></label>`,
      )
      .join("");
  };

  const renderNextUp = () => {
    const card = els.nextUpCard;
    const textEl = els.nextUpText;
    const btn = els.notifyNextBtn;
    if (!card || !textEl) return;
    const p = profile();
    if (!p.gapsByDay.some(d => d.length) || !p.tasks.length) {
      card.hidden = true;
      if (btn) {
        delete btn.dataset.notifyAt;
        delete btn.dataset.notifyName;
      }
      return;
    }
    const todayMonday = mondayISOFOrCurrentWeek();
    const now = new Date();
    const dow = now.getDay();
    const weekdayIndex = dow === 0 ? 6 : dow - 1;
    const { previewsByDay } = computeWeekPreviews({
      gapsByDay: p.gapsByDay,
      tasks: p.tasks,
      generationStyle: p.generationStyle,
      keepBuffer: p.keepBuffer,
      planWeekMondayISO: todayMonday,
      weekStartsOn: app.weekStartsOn,
    });
    const preview = previewsByDay.get(weekdayIndex);
    if (!preview?.scheduled?.length) {
      card.hidden = true;
      if (btn) {
        delete btn.dataset.notifyAt;
        delete btn.dataset.notifyName;
      }
      return;
    }
    const minsNow = now.getHours() * 60 + now.getMinutes();
    const upcoming = [...preview.scheduled]
      .filter(s => s.startMinutes >= minsNow)
      .sort((a, b) => a.startMinutes - b.startMinutes)[0];
    if (!upcoming) {
      card.hidden = true;
      if (btn) {
        delete btn.dataset.notifyAt;
        delete btn.dataset.notifyName;
      }
      return;
    }
    const at = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      Math.floor(upcoming.startMinutes / 60),
      upcoming.startMinutes % 60,
      0,
      0,
    );
    textEl.textContent = `Next: ${upcoming.taskName} at ${upcoming.start}`;
    card.hidden = false;
    if (btn) {
      btn.dataset.notifyAt = String(at.getTime());
      btn.dataset.notifyName = upcoming.taskName;
    }
  };

  const setupOnboarding = () => {
    const d = els.onboardingDialog;
    if (!d) return;
    const persistOnboardingHide = () => {
      if (!els.onboardingDontShow?.checked) return;
      try {
        localStorage.setItem(ONBOARDING_STORAGE_KEY, "1");
      } catch (_) {}
    };
    const goToStep1FromOnboarding = () => {
      persistOnboardingHide();
      d.close();
      setActiveStep(1);
      const nav = els.stepNavAnchor;
      if (nav) {
        nav.scrollIntoView({
          behavior: prefersReducedMotion() ? "auto" : "smooth",
          block: "start",
        });
      }
      requestAnimationFrame(() => {
        document.querySelector("#weekStrip .chip.active")?.focus();
      });
    };
    const open = () => {
      try {
        d.showModal();
      } catch (_) {}
    };
    els.onboardingDismiss?.addEventListener("click", () => {
      persistOnboardingHide();
      d.close();
    });
    els.onboardingStartStep1?.addEventListener("click", goToStep1FromOnboarding);
    d.addEventListener("cancel", e => {
      e.preventDefault();
      d.close();
    });
    try {
      if (!localStorage.getItem(ONBOARDING_STORAGE_KEY)) open();
    } catch (_) {}
  };

  const refreshEverything = () => {
    renderHeroForStep(profile().activeStep || 1);
    renderContinueRow();
    renderStats();
    applyHeroHealthUi();
    renderWeekStrip();
    renderToolbar();
    renderGaps();
    renderTimeline();
    renderBulkApplyBar();
    renderTasks();
    renderTaskMeta();
    renderPriorityList();
    renderFitBanner();
    renderCalendarPreview();
    applyCalendarZoomStyle();
    requestAnimationFrame(() => updateCalendarScrollHint());
    renderNextUp();
    void updateLinkedSaveRow();
    saveApp();
  };

  const renderWeekStrip = () => {
    if (!els.weekStrip) return;
    const order = orderedDayIndices();
    els.weekStrip.innerHTML = order
      .map(dayIdx => {
        const has = profile().gapsByDay[dayIdx].length > 0;
        const active = dayIdx === activeEditDay;
        return `<button type="button" role="tab" aria-selected="${active}" class="chip${
          active ? " active" : ""
        }${has ? " has-gaps" : ""}" data-edit-day="${dayIdx}" title="${DAY_LONG[dayIdx]}${
          has ? " · has free time" : ""
        }">${DAY_SHORT[dayIdx]}</button>`;
      })
      .join("");
  };

  const renderBackgroundSwatches = () => {
    if (!els.backgroundSwatches) return;
    const shown = shownBackgroundId();
    const group = (scheme, title) => {
      const items = BACKGROUND_OPTIONS.filter(b => b.scheme === scheme)
        .map(b => {
          const on = b.id === shown;
          return `<button type="button" role="radio" class="swatch${on ? " active" : ""}" aria-checked="${on}" data-bg="${b.id}" title="${escapeAttr(b.blurb)}"><span class="swatch-chip" style="--sw-bg:${b.bg};--sw-surface:${b.surface}"></span><span class="swatch-name">${escapeHtml(b.label)}</span></button>`;
        })
        .join("");
      return `<div class="swatch-group"><span class="swatch-title">${title}</span><div class="swatch-row">${items}</div></div>`;
    };
    els.backgroundSwatches.innerHTML = group("dark", "Dark") + group("light", "Light");
  };

  const renderToolbar = () => {
    if (els.profileSelect) {
      const plans = app.profiles
        .map(
          pr =>
            `<option value="${escapeHtml(pr.id)}" ${
              pr.id === app.activeProfileId ? "selected" : ""
            }>${escapeHtml(pr.name)}</option>`,
        )
        .join("");
      const canDelete = app.profiles.length > 1;
      els.profileSelect.innerHTML = `${plans}<option disabled>──────────</option><option value="${PLAN_NEW}">New plan…</option><option value="${PLAN_RENAME}">Rename…</option><option value="${PLAN_DELETE}"${canDelete ? "" : " disabled"}>Delete this plan…</option>`;
      els.profileSelect.value = app.activeProfileId;
    }
    renderBackgroundSwatches();
    if (els.weekStartSelect) {
      els.weekStartSelect.value = String(app.weekStartsOn);
    }
    if (els.planWeekMondayInput) {
      els.planWeekMondayInput.value = app.planWeekMonday || "";
    }
    if (els.fontScaleSelect) {
      els.fontScaleSelect.innerHTML = FONT_SCALES.map(
        f =>
          `<option value="${f.id}" ${f.id === app.fontScale ? "selected" : ""}>${f.label}</option>`,
      ).join("");
    }
    if (els.reduceMotionToggle) els.reduceMotionToggle.checked = app.reduceMotion;
    if (els.copyDaySource) {
      const order = orderedDayIndices();
      els.copyDaySource.innerHTML = order
        .map(
          dayIdx =>
            `<option value="${dayIdx}">${DAY_SHORT[dayIdx]}${
              dayIdx === activeEditDay ? " (editing)" : ""
            }</option>`,
        )
        .join("");
    }
    // The undo button shows only while there is something to undo (a-build.md, header).
    if (els.undoBtn) els.undoBtn.hidden = undoStack.length === 0;
  };

  const performUndo = () => {
    const u = undoStack.pop();
    if (!u) return;
    if (u.kind === "gapsDay") profile().gapsByDay[u.day] = u.gaps;
    if (u.kind === "gapsAll")
      profile().gapsByDay = u.gapsByDay.map(day => normalizeGaps(cloneGaps(Array.isArray(day) ? day : [])));
    if (u.kind === "tasks") profile().tasks = u.tasks;
    hideToast();
    refreshEverything();
  };

  const currentPlanMondayOrDefault = () =>
    normalizePlanWeekMondayISO(app.planWeekMonday) ??
    normalizePlanWeekMondayISO(els.planWeekMondayInput?.value) ??
    mondayISOFOrCurrentWeek();

  /** The week's surprises (draws and saves any new picks). Map dayIdx → { block, reason }. */
  const weekSurprisesFor = (p, order, previewsByDay, planMonday) => {
    const r = computeWeekSurprises({
      profile: p,
      orderedDayIndices: order,
      previewsByDay,
      planMondayISO: planMonday,
      todayISO: toISODateOnlyLocal(new Date()),
    });
    if (r.changed) {
      p.surprisesByDay = r.record;
      saveApp();
    }
    return r.byDay;
  };

  const exportWeekICSFile = () => {
    const p = profile();
    if (!p.gapsByDay.some(d => d.length)) {
      window.alert("Add gaps on at least one day before exporting.");
      return;
    }
    const planMonday = currentPlanMondayOrDefault();
    const { orderedDayIndices: order, previewsByDay } = computeWeekPreviews({
      gapsByDay: p.gapsByDay,
      tasks: p.tasks,
      generationStyle: p.generationStyle,
      keepBuffer: p.keepBuffer,
      planWeekMondayISO: planMonday,
      weekStartsOn: app.weekStartsOn,
    });
    const surprisesByDay = weekSurprisesFor(p, order, previewsByDay, planMonday);
    let count = 0;
    for (const dayIdx of order) {
      count += previewsByDay.get(dayIdx)?.scheduled?.length ?? 0;
      if (surprisesByDay.get(dayIdx)?.block) count += 1;
    }
    if (!count) {
      window.alert("Add tasks so the preview shows placed blocks — nothing to put on a calendar yet.");
      return;
    }
    const ics = buildICSWeekCalendar({
      planMondayISO: planMonday,
      orderedDayIndices: order,
      previewsByDay,
      calendarName: `${p.name} · Easy Timetable`,
      surprisesByDay,
    });
    const blob = new Blob([ics], { type: "text/calendar;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `easy-timetable-week-${planMonday}.ics`;
    a.click();
    URL.revokeObjectURL(a.href);
    showToast("Downloaded .ics — open it in your calendar app.");
  };

  const copyWeekPlanText = async () => {
    const p = profile();
    const planMonday = currentPlanMondayOrDefault();
    const { orderedDayIndices: order, previewsByDay } = computeWeekPreviews({
      gapsByDay: p.gapsByDay,
      tasks: p.tasks,
      generationStyle: p.generationStyle,
      keepBuffer: p.keepBuffer,
      planWeekMondayISO: planMonday,
      weekStartsOn: app.weekStartsOn,
    });
    const text = formatWeekPlanPlainText({
      planMondayISO: planMonday,
      orderedDayIndices: order,
      previewsByDay,
      profileName: p.name,
      surprisesByDay: weekSurprisesFor(p, order, previewsByDay, planMonday),
    });
    try {
      await navigator.clipboard.writeText(text);
      showToast("Week plan copied as plain text.");
    } catch {
      window.prompt("Copy this text:", text);
    }
  };

  const exportData = () => {
    const blob = new Blob([JSON.stringify(app, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `easy-timetable-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const importData = file => {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const raw = JSON.parse(String(reader.result));
        const next = migrateToAppState(raw);
        if (!next || !next.profiles?.length) {
          window.alert("That file does not look like a saved timetable.");
          return;
        }
        if (!window.confirm("Replace all timetables in this browser with the file contents?")) return;
        app = next;
        activeEditDay = 0;
        applyChrome();
        setActiveStep(profile().activeStep || 1);
        refreshEverything();
        const activeName = getActiveProfile(app).name;
        showToast(`Imported ${next.profiles.length} timetable(s). Active: “${activeName}”.`);
      } catch (e) {
        console.error(e);
        window.alert("Could not read that JSON file.");
      }
    };
    reader.readAsText(file, "utf-8");
  };

  const tryImportShareFromHash = async () => {
    const raw = window.location.hash?.replace(/^#/, "") ?? "";
    if (!raw.startsWith(SHARE_HASH_PREFIX)) return false;
    const payload = raw.slice(SHARE_HASH_PREFIX.length);
    try {
      const json = await decodeAppStatePayload(payload);
      const next = migrateToAppState(JSON.parse(json));
      if (!next?.profiles?.length) {
        window.alert("This link does not contain valid timetable data.");
        history.replaceState(null, "", window.location.pathname + window.location.search);
        return false;
      }
      if (!window.confirm("Load timetable from this link? This replaces data in this browser.")) {
        history.replaceState(null, "", window.location.pathname + window.location.search);
        return false;
      }
      app = next;
      activeEditDay = 0;
      history.replaceState(null, "", window.location.pathname + window.location.search);
      return true;
    } catch (e) {
      console.error(e);
      window.alert("Could not read this share link.");
      history.replaceState(null, "", window.location.pathname + window.location.search);
      return false;
    }
  };

  const copyShareLinkUrl = async () => {
    let payload;
    try {
      payload = await encodeAppStatePayload(JSON.stringify(app));
    } catch (e) {
      console.error(e);
      window.alert("Could not build a share link.");
      return;
    }
    const url = `${window.location.origin}${window.location.pathname}${window.location.search}#${SHARE_HASH_PREFIX}${payload}`;
    if (url.length > MAX_SHARE_URL_CHARS) {
      window.alert(
        "Your data is too large for a share link. Use Export JSON, a linked backup file, or remove old timetables.",
      );
      return;
    }
    try {
      await navigator.clipboard.writeText(url);
      showToast("Share link copied — open it on another device.");
    } catch {
      window.prompt("Copy this link:", url);
    }
  };

  const tryApplyTemplate = templateId => {
    const t = SCHEDULE_TEMPLATES.find(x => x.id === templateId);
    if (!t) return;
    pushUndo({ kind: "gapsDay", day: activeEditDay, gaps: cloneGaps(editingGaps()) });
    profile().gapsByDay[activeEditDay] = normalizeGaps(t.apply());
    refreshEverything();
    showToast(
      `Applied “${t.label}” to ${DAY_SHORT[activeEditDay]}. Undo with Ctrl+Z.`,
      { undo: true },
    );
  };

  const bindEvents = () => {
    els.stepButtons.forEach(button => {
      button.addEventListener("click", () => setActiveStep(Number(button.dataset.step)));
    });

    document.addEventListener("click", event => {
      if (event.target.closest("[data-add-default-gap]")) {
        addDefaultDayGap();
        return;
      }

      const blockEl = event.target.closest("#calendarGrid [data-block]");
      if (blockEl) {
        openBlockSheet(Number(blockEl.dataset.block), blockEl);
        return;
      }

      const previewDayBtn = event.target.closest("[data-preview-day]");
      if (previewDayBtn) {
        previewDay = Number(previewDayBtn.dataset.previewDay);
        renderCalendarPreview();
        els.previewDayStrip?.querySelector(".chip.active")?.focus();
        return;
      }

      const modeButton = event.target.closest("[data-timeline-mode]");
      if (modeButton) {
        setTimelineMode(modeButton.dataset.timelineMode);
        return;
      }

      const styleButton = event.target.closest("[data-style]");
      if (styleButton) {
        profile().generationStyle = styleButton.dataset.style;
        document.querySelectorAll("[data-style]").forEach(btn => {
          btn.classList.toggle("active", btn.dataset.style === profile().generationStyle);
        });
        refreshEverything();
        return;
      }

      const gapDup = event.target.closest("[data-gap-dup]");
      if (gapDup) {
        duplicateGap(Number(gapDup.dataset.gapDup));
        return;
      }

      const gapDelete = event.target.closest("[data-gap-delete]");
      if (gapDelete) {
        removeGap(Number(gapDelete.dataset.gapDelete));
        return;
      }

      const taskDelete = event.target.closest("[data-task-delete]");
      if (taskDelete) {
        removeTask(Number(taskDelete.dataset.taskDelete));
        return;
      }

      const taskEditBtn = event.target.closest("[data-task-edit]");
      if (taskEditBtn) {
        editTask(Number(taskEditBtn.dataset.taskEdit));
        return;
      }

      const raisePri = event.target.closest("[data-raise-priority]");
      if (raisePri) {
        const id = Number(raisePri.dataset.raisePriority);
        const idx = profile().tasks.findIndex(t => t.id === id);
        if (idx > 0) moveTask(idx, 0);
        return;
      }

      const editGapsDay = event.target.closest("[data-edit-gaps-day]");
      if (editGapsDay) {
        activeEditDay = Number(editGapsDay.dataset.editGapsDay);
        setActiveStep(1);
        refreshEverything();
        window.scrollTo({ top: 0, behavior: scrollBehavior() });
        return;
      }

      const upButton = event.target.closest("[data-priority-up]");
      if (upButton) {
        const index = Number(upButton.dataset.priorityUp);
        moveTask(index, index - 1);
        return;
      }

      const downButton = event.target.closest("[data-priority-down]");
      if (downButton) {
        const index = Number(downButton.dataset.priorityDown);
        moveTask(index, index + 1);
        return;
      }

      const dayTab = event.target.closest("[data-edit-day]");
      if (dayTab && dayTab.closest("#weekStrip")) {
        activeEditDay = Number(dayTab.dataset.editDay);
        renderWeekStrip();
        renderToolbar();
        renderGaps();
        renderTimeline();
        saveApp();
        return;
      }

      const fixStep = event.target.closest("[data-fix-step]");
      if (fixStep) {
        setActiveStep(Number(fixStep.dataset.fixStep));
        const panel = document.querySelector(`[data-step-panel="${fixStep.dataset.fixStep}"]`);
        panel?.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
        return;
      }

      const tpl = event.target.closest("[data-template]");
      if (tpl && tpl.closest("#templateRow")) {
        tryApplyTemplate(tpl.dataset.template);
      }
    });

    if (els.dayTimelineTrack) bindDayTimelineTrack(els.dayTimelineTrack);

    els.taskForm.addEventListener("submit", event => {
      event.preventDefault();
      addTask();
    });

    els.keepBuffer.addEventListener("change", () => {
      profile().keepBuffer = els.keepBuffer.checked;
      refreshEverything();
    });

    els.priorityList.addEventListener("dragstart", event => {
      const item = event.target.closest("[data-priority-id]");
      if (!item) return;
      draggedTaskId = Number(item.dataset.priorityId);
      item.classList.add("dragging");
      event.dataTransfer.effectAllowed = "move";
    });

    els.priorityList.addEventListener("dragend", event => {
      const item = event.target.closest("[data-priority-id]");
      if (item) item.classList.remove("dragging");
      draggedTaskId = null;
    });

    els.priorityList.addEventListener("dragover", event => {
      if (event.target.closest("[data-priority-id]")) event.preventDefault();
    });

    els.priorityList.addEventListener("drop", event => {
      event.preventDefault();
      const target = event.target.closest("[data-priority-id]");
      if (!target || draggedTaskId === null) return;
      const targetId = Number(target.dataset.priorityId);
      if (draggedTaskId === targetId) return;
      const fromIndex = profile().tasks.findIndex(task => task.id === draggedTaskId);
      const toIndex = profile().tasks.findIndex(task => task.id === targetId);
      moveTask(fromIndex, toIndex);
    });

    const switchToActiveProfile = () => {
      activeEditDay = 0;
      setActiveStep(profile().activeStep || 1);
      els.keepBuffer.checked = profile().keepBuffer;
      document.querySelectorAll("[data-style]").forEach(btn => {
        btn.classList.toggle("active", btn.dataset.style === profile().generationStyle);
      });
      refreshEverything();
    };

    // The plan select holds the plans, then New / Rename / Delete (a-build.md, header).
    if (els.profileSelect) {
      els.profileSelect.addEventListener("change", () => {
        const value = els.profileSelect.value;
        if (value === PLAN_NEW) {
          const name = window.prompt("Name for the new plan:", `Schedule ${app.profiles.length + 1}`);
          if (name !== null) {
            addProfile(app, name.trim() || undefined);
            switchToActiveProfile();
          } else renderToolbar();
          return;
        }
        if (value === PLAN_RENAME) {
          const prof = profile();
          const name = window.prompt("Rename this plan:", prof.name);
          if (name !== null && name.trim()) {
            prof.name = name.trim().slice(0, 80);
            refreshEverything();
          } else renderToolbar();
          return;
        }
        if (value === PLAN_DELETE) {
          const prof = profile();
          if (
            app.profiles.length > 1 &&
            window.confirm(
              `Delete the plan “${prof.name}”? Export it first (↓ in the header) if you need a backup. This cannot be undone.`,
            )
          ) {
            removeProfile(app, app.activeProfileId);
            switchToActiveProfile();
          } else renderToolbar();
          return;
        }
        app.activeProfileId = value;
        switchToActiveProfile();
      });
    }

    if (els.exportBtn) els.exportBtn.addEventListener("click", exportData);

    if (els.importBtn && els.importFile) {
      els.importBtn.addEventListener("click", () => els.importFile.click());
      els.importFile.addEventListener("change", () => {
        const f = els.importFile.files?.[0];
        if (f) importData(f);
        els.importFile.value = "";
      });
    }

    if (els.exportIcsBtn) els.exportIcsBtn.addEventListener("click", exportWeekICSFile);
    if (els.copyWeekTextBtn) els.copyWeekTextBtn.addEventListener("click", () => void copyWeekPlanText());

    if (els.bulkApplyGapsBtn && els.bulkDayChecks) {
      els.bulkApplyGapsBtn.addEventListener("click", () => {
        const boxes = els.bulkDayChecks.querySelectorAll(".bulk-day-cb:checked");
        if (!boxes.length) {
          window.alert("Select at least one day to update.");
          return;
        }
        const source = editingGaps();
        if (!source.length) {
          window.alert(`Add gaps on ${DAY_SHORT[activeEditDay]} first.`);
          return;
        }
        pushUndo({ kind: "gapsAll", gapsByDay: profile().gapsByDay.map(cloneGaps) });
        boxes.forEach(cb => {
          const dayIdx = Number(cb.value);
          profile().gapsByDay[dayIdx] = normalizeGaps(
            source.map(g => ({
              id: createTaskId(),
              startMinutes: g.startMinutes,
              endMinutes: g.endMinutes,
              start: g.start,
              end: g.end,
              duration: g.duration,
            })),
          );
        });
        refreshEverything();
        showToast(`Copied ${DAY_SHORT[activeEditDay]}’s gaps to ${boxes.length} day(s).`, { undo: true });
      });
    }

    if (els.bulkSelectWeekdays && els.bulkDayChecks) {
      els.bulkSelectWeekdays.addEventListener("click", () => {
        els.bulkDayChecks.querySelectorAll(".bulk-day-cb").forEach(cb => {
          const v = Number(cb.value);
          cb.checked = v >= 0 && v <= 4 && v !== activeEditDay;
        });
      });
    }
    if (els.bulkSelectAllOther && els.bulkDayChecks) {
      els.bulkSelectAllOther.addEventListener("click", () => {
        els.bulkDayChecks.querySelectorAll(".bulk-day-cb").forEach(cb => {
          cb.checked = true;
        });
      });
    }

    if (els.linkSaveBtn) {
      els.linkSaveBtn.addEventListener("click", async () => {
        if (!supportsLinkedJsonFile()) {
          window.alert("Linking a backup file needs a Chromium-based browser (Chrome, Edge, Brave).");
          return;
        }
        const had = await getLinkedJsonFileHandle();
        if (had) {
          if (!window.confirm("Pick a new backup file? The current link will be replaced.")) return;
          await clearLinkedJsonFileHandle();
        }
        try {
          await pickJsonSaveFile(`easy-timetable-backup-${new Date().toISOString().slice(0, 10)}.json`);
          await flushLinkedBackup();
          await updateLinkedSaveRow();
          showToast("Backup file linked — edits sync automatically.");
        } catch (e) {
          if (e && e.name !== "AbortError") console.error(e);
          await updateLinkedSaveRow();
        }
      });
    }

    if (els.unlinkSaveBtn) {
      els.unlinkSaveBtn.addEventListener("click", async () => {
        if (!window.confirm("Stop mirroring saves to the linked file?")) return;
        await clearLinkedJsonFileHandle();
        await updateLinkedSaveRow();
        showToast("Backup file unlinked.");
      });
    }

    if (els.shareLinkBtn) els.shareLinkBtn.addEventListener("click", () => void copyShareLinkUrl());

    if (els.taskRepeatChips) {
      els.taskRepeatChips.addEventListener("click", e => {
        const btn = e.target.closest("[data-repeat-dow]");
        if (!btn) return;
        btn.classList.toggle("active");
        btn.setAttribute("aria-pressed", btn.classList.contains("active") ? "true" : "false");
      });
    }
    if (els.taskRepeatAllBtn) els.taskRepeatAllBtn.addEventListener("click", () => setRepeatWeekdaysAll());

    if (els.notifyNextBtn) {
      els.notifyNextBtn.addEventListener("click", async () => {
        const startMs = Number(els.notifyNextBtn.dataset.notifyAt);
        const name = els.notifyNextBtn.dataset.notifyName || "Task";
        if (!startMs || !Number.isFinite(startMs)) return;
        const remindAt = startMs - 10 * 60 * 1000;
        const delay = remindAt - Date.now();
        if (delay < 0) {
          showToast("That block is already within 10 minutes.");
          return;
        }
        if (!("Notification" in window)) {
          window.alert("Notifications are not supported in this browser.");
          return;
        }
        if (Notification.permission === "default") await Notification.requestPermission();
        if (Notification.permission !== "granted") {
          showToast("Notifications are blocked for this site.");
          return;
        }
        setTimeout(() => {
          try {
            new Notification("Easy Timetable", { body: `${name} starts in about 10 minutes.` });
          } catch (_) {}
        }, delay);
        showToast(
          `Reminder set for ${new Date(remindAt).toLocaleTimeString([], {
            hour: "numeric",
            minute: "2-digit",
          })}. Leave this tab open.`,
        );
      });
    }

    if (els.undoBtn) els.undoBtn.addEventListener("click", performUndo);

    if (els.backgroundSwatches) {
      els.backgroundSwatches.addEventListener("click", event => {
        const sw = event.target.closest("[data-bg]");
        if (!sw) return;
        app.backgroundId = sw.dataset.bg;
        applyChrome();
        renderBackgroundSwatches();
        els.backgroundSwatches.querySelector(`[data-bg="${sw.dataset.bg}"]`)?.focus();
        saveApp();
      });
    }

    // With no saved choice the backdrop follows the device; the OS motion setting stops its drift.
    const onMediaChange = () => {
      applyChrome();
      renderBackgroundSwatches();
    };
    darkQuery?.addEventListener?.("change", onMediaChange);
    reducedMotionQuery?.addEventListener?.("change", onMediaChange);

    // Header popovers (Look, ⋯): one open at a time; close on outside click, Escape, or a menu pick.
    const closePopovers = except => {
      els.popovers.forEach(d => {
        if (d !== except) d.open = false;
      });
    };
    els.popovers.forEach(d => {
      d.addEventListener("toggle", () => {
        if (d.open) closePopovers(d);
      });
      d.querySelectorAll(".menu-item").forEach(item => item.addEventListener("click", () => (d.open = false)));
    });
    document.addEventListener("click", event => {
      // composedPath, not target.closest: a click that re-renders (the swatches) detaches its target.
      const inside = event.composedPath().some(n => n instanceof Element && n.matches("details.pop"));
      if (!inside) closePopovers(null);
    });
    document.addEventListener("keydown", event => {
      if (event.key !== "Escape") return;
      const open = els.popovers.find(d => d.open);
      if (open) {
        open.open = false;
        open.querySelector("summary")?.focus();
      }
    });

    // Block sheet: Enter or Space on a block opens it; the close button, Escape or a click outside closes it.
    els.calendarGrid?.addEventListener("keydown", event => {
      const blockEl = event.target.closest("[data-block]");
      if (!blockEl || (event.key !== "Enter" && event.key !== " ")) return;
      event.preventDefault();
      openBlockSheet(Number(blockEl.dataset.block), blockEl);
    });
    els.blockSheetClose?.addEventListener("click", () => closeBlockSheet({ restoreFocus: true }));
    document.addEventListener("keydown", event => {
      if (event.key === "Escape" && els.blockSheet && !els.blockSheet.hidden) closeBlockSheet({ restoreFocus: true });
    });
    document.addEventListener("pointerdown", event => {
      if (!els.blockSheet || els.blockSheet.hidden) return;
      const path = event.composedPath();
      if (path.includes(els.blockSheet) || path.some(n => n instanceof Element && n.matches("[data-block]"))) return;
      closeBlockSheet();
    });
    phoneQuery?.addEventListener?.("change", () => renderCalendarPreview());

    if (els.shortcutsBtn && els.shortcutsDialog) {
      els.shortcutsBtn.addEventListener("click", () => {
        try {
          els.shortcutsDialog.showModal();
        } catch (_) {}
      });
      els.shortcutsClose?.addEventListener("click", () => els.shortcutsDialog.close());
    }

    if (els.weekStartSelect) {
      els.weekStartSelect.addEventListener("change", () => {
        app.weekStartsOn = Number(els.weekStartSelect.value) === 0 ? 0 : 1;
        refreshEverything();
      });
    }

    if (els.planWeekMondayInput) {
      els.planWeekMondayInput.addEventListener("change", () => {
        const n = normalizePlanWeekMondayISO(els.planWeekMondayInput.value);
        if (n) {
          app.planWeekMonday = n;
          els.planWeekMondayInput.value = n;
        }
        refreshEverything();
      });
    }

    if (els.taskDeadlineClear && els.taskDeadline) {
      els.taskDeadlineClear.addEventListener("click", () => {
        els.taskDeadline.value = "";
      });
    }

    if (els.fontScaleSelect) {
      els.fontScaleSelect.addEventListener("change", () => {
        app.fontScale = els.fontScaleSelect.value;
        applyChrome();
        saveApp();
      });
    }

    if (els.reduceMotionToggle) {
      els.reduceMotionToggle.addEventListener("change", () => {
        app.reduceMotion = els.reduceMotionToggle.checked;
        applyChrome();
        saveApp();
      });
    }

    if (els.copyDayBtn && els.copyDaySource) {
      els.copyDayBtn.addEventListener("click", () => {
        const src = Number(els.copyDaySource.value);
        if (Number.isNaN(src)) return;
        if (src === activeEditDay) {
          window.alert("Pick a different source day than the one you are editing.");
          return;
        }
        const srcGaps = profile().gapsByDay[src];
        if (!srcGaps.length) {
          window.alert("That day has no gaps to copy.");
          return;
        }
        pushUndo({ kind: "gapsDay", day: activeEditDay, gaps: cloneGaps(editingGaps()) });
        const cloned = srcGaps.map(g => ({
          ...g,
          id: createTaskId(),
          startMinutes: g.startMinutes,
          endMinutes: g.endMinutes,
        }));
        profile().gapsByDay[activeEditDay] = normalizeGaps(cloned);
        refreshEverything();
        showToast(`Copied gaps from ${DAY_SHORT[src]} to ${DAY_SHORT[activeEditDay]}. Undo with Ctrl+Z.`, {
          undo: true,
        });
      });
    }

    if (els.continueStep12) {
      els.continueStep12.addEventListener("click", () => {
        setActiveStep(2);
        document.getElementById("step2Panel")?.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
      });
    }
    if (els.continueStep23) {
      els.continueStep23.addEventListener("click", () => {
        setActiveStep(3);
        document.getElementById("step3Panel")?.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
      });
    }

    if (els.cancelTaskEditBtn) {
      els.cancelTaskEditBtn.addEventListener("click", () => {
        resetTaskComposer();
        els.taskName.value = "";
        els.taskMin.value = "20";
        els.taskMax.value = "40";
            clearMessage(els.taskMessage);
      });
    }


    if (els.calendarCompactToggle) {
      els.calendarCompactToggle.checked = !!app.calendarCompact;
      els.calendarCompactToggle.addEventListener("change", () => {
        app.calendarCompact = els.calendarCompactToggle.checked;
        applyChrome();
        refreshEverything();
      });
    }

    if (els.calendarZoomIn) {
      els.calendarZoomIn.addEventListener("click", () => {
        calendarZoom = clamp(calendarZoom + CAL_ZOOM_STEP, CAL_ZOOM_MIN, CAL_ZOOM_MAX);
        applyCalendarZoomStyle();
        requestAnimationFrame(() => updateCalendarScrollHint());
      });
    }
    if (els.calendarZoomOut) {
      els.calendarZoomOut.addEventListener("click", () => {
        calendarZoom = clamp(calendarZoom - CAL_ZOOM_STEP, CAL_ZOOM_MIN, CAL_ZOOM_MAX);
        applyCalendarZoomStyle();
        requestAnimationFrame(() => updateCalendarScrollHint());
      });
    }

    document.addEventListener("keydown", e => {
      const tag = e.target?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || e.target?.isContentEditable) {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && tag !== "INPUT") {
          /* allow undo when not in text field... actually skip */
        }
        return;
      }
      if (e.altKey && ["1", "2", "3"].includes(e.key)) {
        e.preventDefault();
        setActiveStep(Number(e.key));
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "e") {
        e.preventDefault();
        exportData();
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "i") {
        e.preventDefault();
        els.importFile?.click();
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.shiftKey) {
        e.preventDefault();
        performUndo();
      }
    });
  };

  const init = async () => {
    const shareImported = await tryImportShareFromHash();
    if (shareImported) activeEditDay = 0;
    applyChrome();
    renderTaskRepeatChips();
    bindEvents();

    if (els.templateRow) {
      els.templateRow.innerHTML = SCHEDULE_TEMPLATES.map(
        tpl =>
          `<button type="button" class="chip" data-template="${tpl.id}">${escapeHtml(
            tpl.label,
          )}</button>`,
      ).join("");
    }

    els.keepBuffer.checked = profile().keepBuffer;
    document.querySelectorAll("[data-style]").forEach(btn => {
      btn.classList.toggle("active", btn.dataset.style === profile().generationStyle);
    });
    bindCalendarScrollHint();
    setActiveStep(profile().activeStep || 1);
    refreshEverything();
    scrollTimelineToDefaultHour();
    setupOnboarding();
    if (navigator.storage?.persist) void navigator.storage.persist().catch(() => {});
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => void init());
  } else {
    void init();
  }
}
