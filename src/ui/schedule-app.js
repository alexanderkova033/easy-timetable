import {
  HOUR_HEIGHT,
  MINUTE_STEP,
  createTaskId,
  clamp,
} from "../shared/constants.js";
import { toTime, formatDuration } from "../shared/time.js";
import { totalGapMinutes } from "../shared/aggregates.js";
import { normalizeGaps } from "../gaps/gap-rules.js";
import { normalizeTaskDeadline } from "../tasks/task-deadlines.js";
import {
  planDayISOForWeekdayIndex,
  formatShortPlanDay,
  normalizePlanWeekMondayISO,
  mondayISOFOrCurrentWeek,
  toISODateOnlyLocal,
  addCalendarDaysToISO,
} from "../week-plan/plan-week.js";
import { paintSwatchScene } from "./swatch-art.js";
import { computeWeekSurprises } from "../surprise/week-surprises.js";
import { ACTIVITY_CATALOGUE, ACTIVITY_TAGS } from "../surprise/activity-catalogue.js";
import {
  suggestIdeas,
  addIdeasToPool,
  normalizePoolItem,
  normalizeTags,
  POOL_MIN_MINUTES,
  POOL_MAX_MINUTES,
} from "../surprise/activity-pool.js";
import { setDayTheme, setWeekTheme, themeForDay } from "../surprise/themes.js";
import { rerollSurprise, dismissSurprise, restoreSurprise, freeSegmentsAfterPlan } from "../surprise/surprise.js";
import { summarizeWeekSurprises, recentThemes, tagChoices } from "../surprise/surprise-summary.js";
import { computeWeekPreviews, orderedWeekdayIndices } from "../week-plan/week-plan.js";
import { buildICSWeekCalendar, formatWeekPlanPlainText } from "../export/week-export.js";
import { computeWeekFitDiagnostics } from "../week-plan/fit-diagnostics.js";
import { allocateWeek, describeAmount, WHEN } from "../tasks/weekly-tasks.js";
import {
  loadAppState,
  persistAppState,
  getActiveProfile,
  addProfile,
  removeProfile,
  migrateToAppState,
  BACKGROUND_OPTIONS,
  BACKGROUND_GROUPS,
  FONT_SCALES,
  resolveBackgroundId,
} from "../app-state.js";
import { escapeHtml } from "../platform/dom-escape.js";
import { createTaskUi } from "./task-ui.js";
import { createGoogleUi } from "./google-ui.js";
import { reorderArrowsHtml, reorderRowAttrs, bindReorderDrag } from "./reorder.js";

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
const PLAN_SOURCE = "__source";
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
  // Task ids are numbers in older saves and may be strings in imported ones; data attributes are strings.
  const taskIdFrom = raw => profile().tasks.find(t => String(t.id) === String(raw))?.id;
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
  const shownBackgroundId = () => resolveBackgroundId(app.backgroundId);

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
    const metaBg = opt?.scheme === "auto" && !darkQuery?.matches ? opt.lightBg : opt?.bg;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", metaBg ?? "#ede6d4");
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

  /**
   * The week as the app plans it: allocateWeek() picks each weekly-amount task's days and sessions,
   * then the preview places those sessions in the gaps. Every view of the week goes through here
   * (the preview, the week check, the status, exports, surprises, "next up").
   */
  let googleUi = null;
  /** The plan as the planner sees it: drawn gaps, or free time read from Google (and its pins). */
  const planView = (p = profile(), monday = normalizePlanWeekMondayISO(app.planWeekMonday) ?? mondayISOFOrCurrentWeek()) =>
    googleUi ? googleUi.planProfile(p, monday) : p;
  const planGapsOf = (p = profile()) => planView(p).gapsByDay;

  const planWeek = (p0 = profile(), planMonday = normalizePlanWeekMondayISO(app.planWeekMonday) ?? mondayISOFOrCurrentWeek()) => {
    const p = planView(p0, planMonday);
    const allocation = allocateWeek({ gapsByDay: p.gapsByDay, tasks: p.tasks, keepBuffer: p.keepBuffer, planMondayISO: planMonday, fixed: p.fixed ?? [] });
    const week = computeWeekPreviews({
      gapsByDay: p.gapsByDay,
      tasks: p.tasks,
      generationStyle: p.generationStyle,
      keepBuffer: p.keepBuffer,
      planWeekMondayISO: planMonday,
      weekStartsOn: app.weekStartsOn,
      tasksByDay: allocation.tasksByDay,
    });
    return { ...week, planMonday, allocation };
  };

  const weekDiagnostics = () => {
    const p = planView();
    const { allocation } = planWeek(p);
    return {
      ...computeWeekFitDiagnostics({
        gapsByDay: p.gapsByDay,
        tasks: p.tasks,
        keepBuffer: p.keepBuffer,
        planWeekMondayISO: app.planWeekMonday,
        generationStyle: p.generationStyle,
        tasksByDay: allocation.tasksByDay,
      }),
      unallocated: allocation.unallocated,
    };
  };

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
    taskTokens: document.getElementById("taskTokens"),
    tokPop: document.getElementById("tokPop"),
    taskModelNote: document.getElementById("taskModelNote"),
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
    prevWeekBtn: document.getElementById("prevWeekBtn"),
    nextWeekBtn: document.getElementById("nextWeekBtn"),
    thisWeekBtn: document.getElementById("thisWeekBtn"),
    weekSettingsBtn: document.getElementById("weekSettingsBtn"),
    weekSettingsDialog: document.getElementById("weekSettingsDialog"),
    weekSettingsClose: document.getElementById("weekSettingsClose"),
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
    tasksTab: document.getElementById("tasksTab"),
    ideasTab: document.getElementById("ideasTab"),
    ideaCount: document.getElementById("ideaCount"),
    ideaForm: document.getElementById("ideaForm"),
    ideaName: document.getElementById("ideaName"),
    ideaMin: document.getElementById("ideaMin"),
    ideaMax: document.getElementById("ideaMax"),
    ideaTags: document.getElementById("ideaTags"),
    ideaMessage: document.getElementById("ideaMessage"),
    ideaList: document.getElementById("ideaList"),
    ideaListMeta: document.getElementById("ideaListMeta"),
    surpriseToggle: document.getElementById("surpriseToggle"),
    surpriseBody: document.getElementById("surpriseBody"),
    legendSurprise: document.getElementById("legendSurprise"),
    themePop: document.getElementById("themePop"),
    themePopTitle: document.getElementById("themePopTitle"),
    themePopClose: document.getElementById("themePopClose"),
    themeName: document.getElementById("themeName"),
    themeTags: document.getElementById("themeTags"),
    themeSave: document.getElementById("themeSave"),
    themeClear: document.getElementById("themeClear"),
    blockSheetTitle: document.getElementById("blockSheetTitle"),
    blockSheetWhen: document.getElementById("blockSheetWhen"),
    blockSheetNote: document.getElementById("blockSheetNote"),
    blockSheetActions: document.getElementById("blockSheetActions"),
    blockSheetClose: document.getElementById("blockSheetClose"),
  };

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

  /**
   * @param {string} text
   * @param {{ undo?: boolean, action?: { label: string, run: () => void }, link?: { label: string, href: string },
   *   sticky?: boolean, danger?: boolean }} [opts]  undo: the app's Undo; action: any other button; sticky: stays until closed
   */
  const showToast = (text, { undo = false, action = null, link = null, sticky = false, danger = false } = {}) => {
    if (!els.appToast || !els.appToastText) return;
    els.appToastText.textContent = text;
    els.appToast.hidden = false;
    els.appToast.classList.toggle("is-danger", danger);
    els.appToast.querySelector(".toast-link")?.remove();
    if (link) {
      const a = document.createElement("a");
      a.className = "toast-link";
      a.href = link.href;
      a.target = "_blank";
      a.rel = "noopener";
      a.textContent = link.label;
      els.appToastText.after(a);
    }
    if (els.appToastAction) {
      const act = undo ? { label: "Undo", run: performUndo } : action;
      els.appToastAction.hidden = !act;
      if (act) {
        els.appToastAction.textContent = act.label;
        els.appToastAction.onclick = () => {
          hideToast();
          act.run();
        };
      }
    }
    clearTimeout(toastHideTimer);
    toastHideTimer = setTimeout(hideToast, sticky ? 30000 : 6500);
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
    const hasGaps = planGapsOf(p).some(d => d.length);
    if (els.continueStep12) els.continueStep12.hidden = !(step === 1 && hasGaps);
    if (els.continueStep23) els.continueStep23.hidden = !(step === 2 && p.tasks.length > 0);
  };

  const getPlanHealthKey = () => {
    const p = profile();
    const hasGaps = planGapsOf(p).some(d => d.length);
    const taskCount = p.tasks.length;
    const info = weekDiagnostics();
    if (!hasGaps && !taskCount) return "waiting";
    if (!hasGaps) return "need-gaps";
    if (!taskCount) return "need-tasks";
    // A session that finds no day (allocateWeek's unallocated) also means the plan won't fit.
    if (info.impossible.length || info.minNeed > info.usable || info.unplaced.length || info.unallocated.length) return "error";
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
    const pct = `${Math.round(calendarZoom * 100)}%`;
    if (els.calendarZoomLabel) els.calendarZoomLabel.textContent = pct;
    document.querySelectorAll("[data-zoom-mirror]").forEach(el => (el.textContent = pct));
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
      <div class="row priority-item" ${reorderRowAttrs(task.id, escapeAttr)}>
        <span class="rank">${index + 1}</span>
        <span class="row-main">${escapeHtml(task.name)}<small>${escapeHtml(taskUi.priorityCaption(task))}</small></span>
        <span class="row-actions">${reorderArrowsHtml(index, tasks.length, task.name, escapeAttr)}</span>
      </div>`,
      )
      .join("");
  };

  // The fit cards only: the one-line banner above them is gone, because the status pill and the
  // cards already say it (Design review item 8, 6c fix A).
  const renderFitBanner = () => {
    const p = profile();
    const gapCount = planGapsOf(p).some(d => d.length) ? 1 : 0;
    const taskCount = p.tasks.length;
    const info = weekDiagnostics();
    let issues = buildFitIssues(info, { gapCount, taskCount });
    // Sessions allocateWeek found no day for: one card per task, and no "Looks workable" beside them,
    // so the cards agree with the status pill and the Not placed list.
    if (info.unallocated.length) {
      issues = [
        ...info.unallocated.map(u => ({
          severity: "error",
          message: unallocatedMessage(u),
          fixStep: 1,
          fixLabel: "Edit free time",
        })),
        ...issues.filter(i => i.severity !== "success"),
      ];
    }
    renderFitIssuesList(issues);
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

  /**
   * Why a task's sessions found no day. When every day with room in its window already has one of its sessions
   * (one a day), Design's copy says so: "Spanish practice: 1 session of 45m didn't fit. Every evening with room
   * already has one." A day task names the days it's missing.
   */
  const WINDOW_WORD = { any: "day", morning: "morning", afternoon: "afternoon", evening: "evening" };
  const unallocatedMessage = u => {
    const task = profile().tasks.find(t => String(t.id) === String(u.taskId));
    const sessions = `${u.missing} session${u.missing === 1 ? "" : "s"} of ${formatDuration(u.size)}`;
    const word = WINDOW_WORD[task?.when ?? "any"] ?? "day";
    const { allocation } = planWeek();
    const placedDays = new Set();
    allocation.tasksByDay.forEach((list, d) => {
      if (list.some(x => String(x.sessionOf) === String(u.taskId))) placedDays.add(d);
    });
    if (task?.per === "day") {
      const days = (allocation.info.get(task.id)?.days ?? []).filter(d => !placedDays.has(d)).map(d => DAY_SHORT[d]);
      return `${u.name}: ${sessions} didn't fit. No ${word} with room on ${days.join(", ") || "some days"}.`;
    }
    const window = WHEN[task?.when] ?? null;
    const gaps = planGapsOf();
    const daysWithRoom = gaps
      .map((day, d) => (day.some(g => (window ? Math.min(g.endMinutes, window.end) - Math.max(g.startMinutes, window.start) : g.endMinutes - g.startMinutes) >= 5) ? d : null))
      .filter(d => d != null);
    if (daysWithRoom.length && daysWithRoom.every(d => placedDays.has(d))) {
      return `${u.name}: ${sessions} didn't fit. Every ${word} with room already has one.`;
    }
    return `${u.name}: ${sessions} found no ${word} with room this week. Raise its priority, change its split or time of day, or add free time.`;
  };

  const renderStats = () => {
    if (!els.statFree || !els.statTasks || !els.statStatus) return;
    const p = profile();
    // Signed out with no free time: "Not connected", and no pill until there's free time (Design 10b).
    const override = googleUi?.headerOverride();
    const meta = els.statFree.closest(".meta");
    if (meta) {
      meta.querySelector(".meta-override")?.remove();
      meta.classList.toggle("is-override", !!override);
      if (override) meta.insertAdjacentHTML("afterbegin", `<span class="meta-override">${escapeHtml(override)}</span>`);
    }
    if (els.heroStatStatus) els.heroStatStatus.hidden = !!override;
    const freeAll = planGapsOf(p).reduce((s, g) => s + totalGapMinutes(g), 0);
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

  const getCalendarRangeWeek = (order, previewsByDay, gapsByDay = profile().gapsByDay) => {
    const values = [];
    order.forEach(dayIdx => {
      const gaps = gapsByDay[dayIdx];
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

  // The last planned week, for the task rows' split labels and meters.
  let lastAllocation = null;
  let lastPreviews = null;

  // Phone: the preview shows one day at a time (a-build.md, step 3). null = not picked yet.
  let previewDay = null;
  const defaultPreviewDay = planMonday => {
    if (planMonday && planMonday === mondayISOFOrCurrentWeek()) {
      const dow = new Date().getDay();
      return dow === 0 ? 6 : dow - 1;
    }
    return 0;
  };

  const renderPreviewDayStrip = (order, picked, surpriseDays = new Set()) => {
    if (!els.previewDayStrip) return;
    els.previewDayStrip.innerHTML = order
      .map(dayIdx => {
        const on = dayIdx === picked;
        const has = planGapsOf()[dayIdx].length > 0;
        const sur = surpriseDays.has(dayIdx);
        return `<button type="button" role="tab" class="chip${on ? " active" : ""}${sur ? " has-sur" : has ? " has-gaps" : ""}" aria-selected="${on}" data-preview-day="${dayIdx}"${sur ? ` aria-label="${DAY_SHORT[dayIdx]}, has a surprise"` : ""}>${DAY_SHORT[dayIdx]}</button>`;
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

  const SURPRISE_MIN_DRAW_PX = 34;
  /**
   * Where a surprise is drawn (Design ruling 2). It keeps its true size when that's 34 px or more.
   * Otherwise it is drawn 34 px tall, growing down, and up as far as down is blocked by a task or the
   * edge of its free block; with no room either way it stays at its true size. Only the drawing changes:
   * the tooltip, sheet and exports keep the real time.
   */
  const surpriseDrawBox = (sur, gaps, scheduled, startHour, hh) => {
    const y = m => topForMinutes(m, startHour);
    const top = y(sur.startMinutes) + 1;
    const height = Math.max(4, ((sur.endMinutes - sur.startMinutes) / 60) * hh - 2);
    if (height >= SURPRISE_MIN_DRAW_PX) return { top, height };
    const gap = gaps.find(g => g.startMinutes <= sur.startMinutes && g.endMinutes >= sur.endMinutes);
    if (!gap) return { top, height };
    const below = scheduled.filter(t => t.startMinutes >= sur.endMinutes).map(t => t.startMinutes);
    const above = scheduled.filter(t => t.endMinutes <= sur.startMinutes).map(t => t.endMinutes);
    // task blocks are drawn from y(start) + 1 to y(end) - 1, so these limits leave a 1 px seam
    const limitDown = Math.min(y(gap.endMinutes) - 1, ...below.map(y));
    const limitUp = Math.max(y(gap.startMinutes) + 1, ...above.map(y));
    if (limitDown - limitUp < SURPRISE_MIN_DRAW_PX - 1) return { top, height }; // no room either way (1 px of the seam may go)
    // grow down as far as it can, then up for the rest
    return { top: Math.max(limitUp, Math.min(top, limitDown - SURPRISE_MIN_DRAW_PX)), height: SURPRISE_MIN_DRAW_PX };
  };

  const renderCalendarPreview = () => {
    const p = profile();
    const order = orderedDayIndices();
    const planMonday =
      normalizePlanWeekMondayISO(app.planWeekMonday) ?? mondayISOFOrCurrentWeek();
    const { previewsByDay, allocation } = planWeek(p, planMonday);
    lastAllocation = allocation;
    lastPreviews = previewsByDay;

    closeBlockSheet();
    closeThemePop();
    previewBlocks = [];
    if (els.weekTitle) {
      els.weekTitle.textContent = planMonday ? `Week of ${formatShortPlanDay(planMonday)}` : "Week";
    }
    if (els.thisWeekBtn) els.thisWeekBtn.hidden = planMonday === mondayISOFOrCurrentWeek();
    if (previewDay == null) previewDay = defaultPreviewDay(planMonday);
    renderPreviewDayStrip(order, previewDay);

    const pv = planView(p, planMonday);
    if (!pv.gapsByDay.some(d => d.length)) {
      els.calendarGrid.innerHTML = googleUi?.isGoogle(p)
        ? '<div class="empty"><p>No free time from your calendar this week. Check the hours in step 1.</p></div>'
        : '<div class="empty"><p>Add free time on at least one day to see the week.</p></div>';
      googleUi?.renderNotes(null);
      els.calendarGrid.style.minHeight = "";
      els.previewSummary.innerHTML = "";
      els.unscheduledList.innerHTML = "";
      return;
    }

    // A Google week shows the hours it plans between; a drawn week, the hours its gaps and tasks use.
    const gw = googleUi?.isGoogle(p) ? p.calendar.settings : null;
    const { startHour, endHour } = gw
      ? {
          startHour: Math.floor(Math.min(gw.window.start, gw.weekendOwnWindow ? gw.weekendWindow.start : gw.window.start) / 60),
          endHour: Math.ceil(Math.max(gw.window.end, gw.weekendOwnWindow ? gw.weekendWindow.end : gw.window.end) / 60),
        }
      : getCalendarRangeWeek(order, previewsByDay, pv.gapsByDay);
    const hh = getHourHeight();
    const totalHeight = (endHour - startHour) * hh;
    const todayISO = toISODateOnlyLocal(new Date());
    // Surprises: the engine draws (and we save) any new picks; past days are never filled.
    const surprisesOn = p.surpriseOn === true;
    const surprises = weekSurprisesFor(p, order, previewsByDay, planMonday);
    const surpriseDays = new Set(order.filter(d => surprises.get(d)?.block));
    renderPreviewDayStrip(order, previewDay, surpriseDays);
    // Google: busy time, pinned and deleted events, renames and clashes (calendar.md §6)
    const gx = googleUi?.previewExtras(p, planMonday, order, previewsByDay, surprises) ?? null;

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
        const gaps = pv.gapsByDay[dayIdx];
        const scheduled = (previewsByDay.get(dayIdx)?.scheduled ?? []).filter(t => !gx?.hidden.has(gx.idFor(t)));
        const dayISO = planMonday != null ? planDayISOForWeekdayIndex(planMonday, dayIdx) : null;
        const busyBlocks = (gx?.busyByDay.get(dayIdx) ?? [])
          .map(b => ({ start: Math.max(b.start, startHour * 60), end: Math.min(b.end, endHour * 60) }))
          .filter(b => b.end > b.start)
          .map(b => {
            const height = ((b.end - b.start) / 60) * hh;
            return `<div class="blk busy" style="top:${topForMinutes(b.start, startHour)}px;height:${height}px" title="Busy ${toTime(b.start)}–${toTime(b.end)}">${height >= 16 ? "<span>Busy</span>" : ""}</div>`;
          })
          .join("");
        const pinBlocks = (gx?.pinsByDay.get(dayIdx) ?? [])
          .map(pin => {
            const top = topForMinutes(pin.startMinutes, startHour) + 1;
            const height = Math.max(4, ((pin.endMinutes - pin.startMinutes) / 60) * hh - 2);
            const time = `${toTime(pin.startMinutes)}–${toTime(pin.endMinutes)}`;
            const name = pin.summary ?? "";
            const tip = escapeAttr(`${name} · ${time} · moved by you in Google`);
            const i = addBlock({ kind: pin.kind === "surprise" ? "surprise" : "task", dayIdx, dayISO, name: name.replace(/^✦ /, ""), start: toTime(pin.startMinutes), end: toTime(pin.endMinutes), startMinutes: pin.startMinutes, endMinutes: pin.endMinutes, note: "📌 Moved by you in Google. Re-planning leaves it here." });
            return `<div class="blk ${pin.kind === "surprise" ? "sur" : "task"} pinned${blockSizeClass(height)}" data-block="${i}" tabindex="0" role="button" aria-label="${tip}" style="top:${top}px;height:${height}px" title="${tip}">${weekBlockLabel(height, `📌 ${name}`, "Moved by you")}</div>`;
          })
          .join("");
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
            const eid = gx?.idFor(task);
            const shownName = (eid && gx.renamed.get(eid)) || task.taskName;
            const renamedNote = eid && gx.renamed.has(eid) ? "renamed in Google" : "";
            const clash = !!(eid && gx.clashIds.has(eid));
            const pinned = !!(eid && gx.pinnedIds.has(eid));
            // A block under 34 px keeps only the red edge; the summary line says it (Design 10b).
            const label = weekBlockLabel(height, pinned ? `📌 ${shownName}` : shownName, pinned ? "Moved by you" : `${task.start}–${task.end}`) + (clash && height >= 34 ? '<span class="clash-tag">Clash</span>' : "");
            const note = [due, renamedNote, clash ? "Clashes with your calendar" : "", pinned ? "📌 Moved by you in Google. Re-planning leaves it here." : ""].filter(Boolean).join(" · ");
            const i = addBlock({ kind: "task", dayIdx, dayISO, name: shownName, start: task.start, end: task.end, startMinutes: task.startMinutes, endMinutes: task.endMinutes, note });
            return `<div class="blk task${clash ? " clash" : ""}${pinned ? " pinned" : ""}${blockSizeClass(height)}" data-block="${i}" tabindex="0" role="button" aria-label="${tip}${clash ? " · Clash" : ""}" style="top:${top}px;height:${height}px" title="${tip}${renamedNote ? ` · ${renamedNote}` : ""}">${label}</div>`;
          })
          .join("");

        const sur0 = surprises.get(dayIdx)?.block;
        const sur = sur0 && !gx?.hidden.has(gx.idFor(sur0)) ? sur0 : null;
        let surpriseBlock = "";
        if (sur) {
          const { top, height } = surpriseDrawBox(sur, gaps, scheduled, startHour, hh);
          const time = `${sur.start}–${sur.end}`;
          const tip = escapeAttr(`Surprise: ${sur.name} · ${time}${sur.theme ? ` · ${sur.theme}` : ""}`);
          const i = addBlock({ kind: "surprise", dayIdx, dayISO, name: sur.name, start: sur.start, end: sur.end, startMinutes: sur.startMinutes, endMinutes: sur.endMinutes, note: `A suggestion from your ideas${sur.theme ? ` · ${sur.theme}` : ""}` });
          surpriseBlock = `<div class="blk sur${blockSizeClass(height)}" data-block="${i}" data-sur-day="${dayISO}" tabindex="0" role="button" aria-label="${tip}" style="top:${top}px;height:${height}px" title="${tip}">${weekBlockLabel(height, `✦ ${sur.name}`, time)}<span class="acts"><button type="button" class="act" data-sur-reroll="${dayISO}" title="Reroll" aria-label="Reroll ${escapeAttr(sur.name)}">↻</button><button type="button" class="act" data-sur-remove="${dayISO}" title="Remove" aria-label="Remove ${escapeAttr(sur.name)}">✕</button></span></div>`;
        }
        const empty = gaps.length ? "" : '<div class="empty-day">No free time</div>';
        return `
          <div class="week-col${dayIdx === previewDay ? " is-picked" : ""}" data-day="${dayIdx}" aria-label="${DAY_LONG[dayIdx]}">
            <div class="week-col-track" style="height:${totalHeight}px">${busyBlocks}${gapBlocks}${taskBlocks}${pinBlocks}${surpriseBlock}${empty}</div>
          </div>`;
      })
      .join("");

    const heads = order
      .map(dayIdx => {
        const iso = planMonday != null ? planDayISOForWeekdayIndex(planMonday, dayIdx) : null;
        const isToday = iso != null && iso === todayISO;
        const dayNum = iso ? ` ${Number(iso.slice(8, 10))}` : "";
        const cls = `dh${isToday ? " today" : ""}${dayIdx === previewDay ? " is-picked" : ""}`;
        const inner = `<b>${DAY_SHORT[dayIdx]}${dayNum}</b>${isToday ? "<span>Today</span>" : ""}`;
        if (!surprisesOn || !iso) return `<div class="${cls}" data-day="${dayIdx}">${inner}</div>`;
        // While surprises are on, a day header names the day's theme (a day theme beats the week's).
        const theme = themeForDay(p.themes, iso, planMonday);
        const th = theme ? `<span class="th">✦ ${escapeHtml(theme.name)}</span>` : "";
        return `<div class="${cls}" data-day="${dayIdx}"><button type="button" class="dh-btn" data-theme-day="${dayIdx}" title="Name this day" aria-label="${DAY_LONG[dayIdx]}${theme ? `, theme ${escapeAttr(theme.name)}` : ""}: name this day">${inner}${th}</button></div>`;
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

    const summary = summarizeWeekSurprises({
      enabled: surprisesOn,
      poolSize: p.activityPool.length,
      todayISO,
      days: order.map(dayIdx => {
        const dayISO = planMonday != null ? planDayISOForWeekdayIndex(planMonday, dayIdx) : null;
        const gaps = p.gapsByDay[dayIdx];
        const left = gaps.length
          ? freeSegmentsAfterPlan(gaps, previewsByDay.get(dayIdx)?.scheduled ?? [], p.keepBuffer).reduce((m, seg) => m + seg.end - seg.start, 0)
          : 0;
        return {
          dayIdx,
          dayLabel: DAY_SHORT[dayIdx],
          dayISO,
          result: surprises.get(dayIdx),
          freeMinutesLeft: left,
          themeName: dayISO ? themeForDay(p.themes, dayISO, planMonday)?.name ?? null : null,
        };
      }),
    });
    const surpriseLine = surpriseSummaryHtml(summary);

    googleUi?.renderNotes(gx);

    const firstPlan = order.map(d => previewsByDay.get(d)).find(Boolean);
    if (!firstPlan || !p.tasks.length) {
      els.previewSummary.innerHTML = surpriseLine || '<p class="muted">Add tasks to see them placed into your free time.</p>';
      els.unscheduledList.innerHTML = "";
      return;
    }
    els.previewSummary.innerHTML = surpriseLine;

    const notPlaced = order.flatMap(dayIdx =>
      (previewsByDay.get(dayIdx)?.unscheduled ?? []).map(task => ({ day: DAY_SHORT[dayIdx], dayIdx, task })),
    );
    // Sessions allocateWeek found no day for: "Spanish · 1 session of 45m doesn't fit".
    const unallocated = allocation.unallocated;
    const unallocatedRows = unallocated.map(
      u => `
          <div class="row">
            <span class="row-main">${escapeHtml(u.name)} · ${u.missing} session${u.missing === 1 ? "" : "s"} of ${formatDuration(u.size)} ${u.missing === 1 ? "doesn't" : "don't"} fit</span>
            <span class="row-actions">
              <button type="button" class="btn btn-sm" data-raise-priority="${escapeAttr(u.taskId)}">Raise priority</button>
              <button type="button" class="btn btn-sm" data-edit-gaps-day="${activeEditDay}">Edit free time</button>
            </span>
          </div>`,
    );
    if (!notPlaced.length && !unallocated.length) {
      els.unscheduledList.innerHTML = "";
      return;
    }

    // "Not placed (N)" (Design 6c fix B).
    els.unscheduledList.innerHTML =
      `<h4 class="list-title">Not placed (${notPlaced.length + unallocated.length})</h4>` +
      unallocatedRows.join("") +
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
    if (!planGapsOf(p).some(d => d.length) || !p.tasks.length) {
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
    const { previewsByDay } = planWeek(p, todayMonday);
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

  // ===== Ideas (step 2) and surprises (step 3): design/surprise.md =====
  // The rules live in src/surprise/; this only shows them and records the owner's choices.
  let taskTab = "tasks";
  let editingIdeaId = null;
  const newIdeaIds = new Set(); // rows added this visit carry a "New" tag
  const extraTags = []; // tags made with "+ tag" this visit
  let composerTags = new Set();
  let editTags = new Set();
  let themeTarget = null; // { scope: "day", dayISO, dayIdx } | { scope: "week", mondayISO }
  let themeTags = new Set();

  const clonePool = pool => pool.map(a => ({ ...a, tags: [...a.tags] }));
  const allTags = () => tagChoices(ACTIVITY_TAGS, profile().activityPool, extraTags);
  const planMondayISO = () =>
    normalizePlanWeekMondayISO(app.planWeekMonday) ?? mondayISOFOrCurrentWeek();

  const tagChipsHtml = (selected, attr) =>
    allTags()
      .map(
        t =>
          `<button type="button" class="chip chip-sm${selected.has(t) ? " active" : ""}" ${attr}="${escapeAttr(t)}" aria-pressed="${selected.has(t)}">${escapeHtml(t)}</button>`,
      )
      .join("") + `<button type="button" class="chip chip-sm chip-add" ${attr}-new>+ tag</button>`;

  const addIdeasMenuHtml = () =>
    `<details class="pop add-ideas"><summary class="btn">Add 3 ideas ▾</summary><div class="pop-panel menu" role="menu" aria-label="Add 3 ideas"><button type="button" role="menuitem" class="menu-item" data-add-ideas="random">Random</button><button type="button" role="menuitem" class="menu-item" data-add-ideas="similar">Like mine</button></div></details>`;

  /**
   * "+ tag" turns into a text field inside the chip. Enter (or leaving the field with text in it)
   * adds the tag, normalised the way the engine does, and selects it; Esc, or leaving it empty, cancels.
   */
  const startInlineTag = (newBtn, attr, set, rerender) => {
    const wrap = document.createElement("span");
    wrap.className = "chip chip-sm chip-add chip-editing";
    const input = document.createElement("input");
    input.type = "text";
    input.className = "tag-input";
    input.maxLength = 24;
    input.placeholder = "new tag";
    input.setAttribute("aria-label", "New tag: type it, then Enter");
    input.setAttribute("data-tag-input", attr);
    wrap.appendChild(input);
    newBtn.replaceWith(wrap);
    input.focus();
    let done = false;
    const finish = add => {
      if (done) return;
      done = true;
      const tag = add ? normalizeTags([input.value])[0] : null;
      if (tag) {
        if (!allTags().includes(tag)) extraTags.push(tag);
        set.add(tag);
      }
      rerender();
      const sel = tag ? `[${attr}="${CSS.escape(tag)}"]` : `[${attr}-new]`;
      document.querySelector(sel)?.focus();
    };
    input.addEventListener("keydown", event => {
      if (event.key === "Enter") {
        event.preventDefault(); // don't submit the idea form
        event.stopPropagation(); // nor save the theme popover
        finish(true);
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation(); // Esc closes the field, not the popover around it
        finish(false);
      }
    });
    input.addEventListener("blur", () => finish(input.value.trim() !== ""));
  };

  const minutesFrom = (minEl, maxEl, fallbackMin, fallbackMax) => {
    let min = Number(minEl?.value);
    let max = Number(maxEl?.value);
    if (!Number.isFinite(min)) min = fallbackMin;
    if (!Number.isFinite(max)) max = fallbackMax;
    min = clamp(Math.round(min / 5) * 5, POOL_MIN_MINUTES, POOL_MAX_MINUTES);
    max = clamp(Math.round(max / 5) * 5, POOL_MIN_MINUTES, POOL_MAX_MINUTES);
    return min > max ? [max, min] : [min, max];
  };

  const setTaskTab = tab => {
    taskTab = tab === "ideas" ? "ideas" : "tasks";
    renderIdeasTab();
  };

  const renderIdeasTab = () => {
    const pool = profile().activityPool;
    if (els.ideaCount) els.ideaCount.textContent = `(${pool.length})`;
    const ideas = taskTab === "ideas";
    if (els.tasksTab) els.tasksTab.hidden = ideas;
    if (els.ideasTab) els.ideasTab.hidden = !ideas;
    document.querySelectorAll("[data-task-tab]").forEach(b => {
      const on = b.dataset.taskTab === taskTab;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
      b.tabIndex = on ? 0 : -1;
    });
    if (els.ideaTags) els.ideaTags.innerHTML = tagChipsHtml(composerTags, "data-idea-tag");
    const slot = document.querySelector("[data-add-ideas-menu]");
    if (slot) slot.innerHTML = pool.length ? addIdeasMenuHtml() : "";
    if (els.ideaListMeta) els.ideaListMeta.textContent = pool.length ? String(pool.length) : "";
    if (!els.ideaList) return;
    if (!pool.length) {
      els.ideaList.innerHTML = `<div class="empty dashed"><p>No ideas yet. Write your own, or let the app suggest some.</p>${addIdeasMenuHtml()}</div>`;
      return;
    }
    els.ideaList.innerHTML = pool
      .map(item => {
        if (item.id === editingIdeaId) {
          return `
      <div class="row idea-edit" data-idea-editing="${escapeAttr(item.id)}">
        <div class="form-row">
          <div class="field field-grow"><label for="ideaEditName">Idea</label><input id="ideaEditName" class="input" type="text" maxlength="120" value="${escapeAttr(item.name)}"></div>
          <div class="field field-num"><label for="ideaEditMin">Min minutes</label><input id="ideaEditMin" class="input" type="number" min="5" max="240" step="5" value="${item.min}"></div>
          <div class="field field-num"><label for="ideaEditMax">Max minutes</label><input id="ideaEditMax" class="input" type="number" min="5" max="240" step="5" value="${item.max}"></div>
          <div class="form-actions"><button type="button" class="btn" data-idea-cancel>Cancel</button><button type="button" class="btn primary" data-idea-save>Save</button></div>
        </div>
        <div class="chips">${tagChipsHtml(editTags, "data-idea-edit-tag")}</div>
      </div>`;
        }
        const tags = item.tags.map(t => `<span class="tag">${escapeHtml(t)}</span>`).join("");
        return `
      <div class="row idea-row">
        <span class="row-main">${escapeHtml(item.name)}${newIdeaIds.has(item.id) ? ' <span class="tag tag-new">New</span>' : ""}<small>${item.min}–${item.max} min</small>${tags ? `<span class="tag-list">${tags}</span>` : ""}</span>
        <span class="row-actions">
          <button type="button" class="btn btn-sm" data-idea-edit="${escapeAttr(item.id)}">Edit</button>
          <button type="button" class="btn btn-sm danger" data-idea-delete="${escapeAttr(item.id)}">Delete</button>
        </span>
      </div>`;
      })
      .join("");
  };

  const addIdeaFromComposer = () => {
    const p = profile();
    const name = els.ideaName.value.trim();
    if (!name) {
      setMessage(els.ideaMessage, "Give the idea a name.", "error");
      return;
    }
    if (p.activityPool.some(a => a.name.trim().toLowerCase() === name.toLowerCase())) {
      setMessage(els.ideaMessage, "You already have that idea.", "error");
      return;
    }
    const [min, max] = minutesFrom(els.ideaMin, els.ideaMax, 20, 45);
    const item = normalizePoolItem({ name, min, max, tags: [...composerTags] });
    if (!item) return;
    pushUndo({ kind: "pool", pool: clonePool(p.activityPool) });
    p.activityPool = [...p.activityPool, item];
    newIdeaIds.add(item.id);
    els.ideaName.value = "";
    composerTags = new Set();
    clearMessage(els.ideaMessage);
    refreshEverything();
    els.ideaName.focus();
  };

  const addSuggestedIdeas = mode => {
    const p = profile();
    const { ideas, fellBack } = suggestIdeas(p.activityPool, ACTIVITY_CATALOGUE, { mode, count: 3 });
    if (!ideas.length) {
      showToast("You have every idea from the built-in list.");
      return;
    }
    pushUndo({ kind: "pool", pool: clonePool(p.activityPool) });
    const before = new Set(p.activityPool.map(a => a.id));
    p.activityPool = addIdeasToPool(p.activityPool, ideas);
    p.activityPool.forEach(a => {
      if (!before.has(a.id)) newIdeaIds.add(a.id);
    });
    const added = p.activityPool.length - before.size;
    refreshEverything();
    showToast(
      fellBack
        ? "No tags to match yet, so these are random"
        : `Added ${added} idea${added === 1 ? "" : "s"}`,
      { undo: true },
    );
  };

  const deleteIdea = id => {
    const p = profile();
    const item = p.activityPool.find(a => a.id === id);
    if (!item) return;
    pushUndo({ kind: "pool", pool: clonePool(p.activityPool) });
    p.activityPool = p.activityPool.filter(a => a.id !== id);
    if (editingIdeaId === id) editingIdeaId = null;
    refreshEverything();
    showToast(`Deleted “${item.name}”`, { undo: true });
  };

  const saveIdeaEdit = () => {
    const p = profile();
    const item = p.activityPool.find(a => a.id === editingIdeaId);
    if (!item) {
      editingIdeaId = null;
      renderIdeasTab();
      return;
    }
    const nameEl = document.getElementById("ideaEditName");
    const name = nameEl?.value.trim();
    if (!name) {
      nameEl?.focus();
      return;
    }
    const [min, max] = minutesFrom(document.getElementById("ideaEditMin"), document.getElementById("ideaEditMax"), item.min, item.max);
    const next = normalizePoolItem({ ...item, name, min, max, tags: [...editTags] });
    pushUndo({ kind: "pool", pool: clonePool(p.activityPool) });
    p.activityPool = p.activityPool.map(a => (a.id === item.id ? next : a));
    editingIdeaId = null;
    refreshEverything();
    els.ideaList?.querySelector(`[data-idea-edit="${CSS.escape(item.id)}"]`)?.focus();
  };

  const openIdeasTab = ({ tags = null } = {}) => {
    if (tags) composerTags = new Set(tags);
    taskTab = "ideas";
    setActiveStep(2);
    renderIdeasTab();
    els.ideasTab?.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
    els.ideaName?.focus({ preventScroll: true });
  };

  const renderSurpriseCard = () => {
    const p = profile();
    if (els.surpriseToggle) els.surpriseToggle.checked = p.surpriseOn;
    if (els.legendSurprise) els.legendSurprise.hidden = !p.surpriseOn;
    if (!els.surpriseBody) return;
    if (!p.surpriseOn) {
      els.surpriseBody.innerHTML =
        '<p class="muted">Turn on and the app puts one idea a day into your free time. You can reroll or remove it.</p>';
      return;
    }
    if (!p.activityPool.length) {
      els.surpriseBody.innerHTML = `<p>No ideas yet.</p>${addIdeasMenuHtml()}`;
      return;
    }
    const monday = planMondayISO();
    const current = p.themes.weeks[monday] ?? null;
    const recent = recentThemes(p.themes);
    const currentIdx = current ? recent.findIndex(t => t.name.toLowerCase() === current.name.toLowerCase()) : -1;
    const options = [
      `<option value="">none</option>`,
      ...recent.map((t, i) => `<option value="r:${i}"${i === currentIdx ? " selected" : ""}>${escapeHtml(t.name)}</option>`),
      `<option value="__new">New theme…</option>`,
    ].join("");
    els.surpriseBody.innerHTML = `
      <label class="theme-row" for="weekThemeSelect"><span>Theme this week</span>
        <select id="weekThemeSelect" class="input input-sm">${options}</select></label>
      <p class="muted">From ${p.activityPool.length} idea${p.activityPool.length === 1 ? "" : "s"} · <button type="button" class="link-btn" data-edit-ideas>Edit ideas</button></p>`;
    const sel = document.getElementById("weekThemeSelect");
    if (sel && currentIdx < 0) sel.value = "";
  };

  // ---- Theme popover: "Name this day" from a day header, or a new week theme ----
  const closeThemePop = ({ restoreFocus = false } = {}) => {
    if (!els.themePop || els.themePop.hidden) return;
    els.themePop.hidden = true;
    const target = themeTarget;
    themeTarget = null;
    if (restoreFocus && target?.scope === "day") {
      els.calendarGrid.querySelector(`[data-theme-day="${target.dayIdx}"]`)?.focus();
    }
  };

  const openThemePop = (target, anchorEl) => {
    const p = profile();
    themeTarget = target;
    const existing =
      target.scope === "day" ? p.themes.days[target.dayISO] ?? null : p.themes.weeks[target.mondayISO] ?? null;
    themeTags = new Set(existing?.tags ?? []);
    els.themePopTitle.textContent =
      target.scope === "day"
        ? `Name this day · ${DAY_SHORT[target.dayIdx]} ${formatShortPlanDay(target.dayISO)}`
        : "Theme this week";
    els.themeName.value = existing?.name ?? "";
    els.themeTags.innerHTML = tagChipsHtml(themeTags, "data-theme-tag");
    els.themeClear.hidden = !existing;
    closeBlockSheet();
    els.themePop.hidden = false;
    if (anchorEl && els.calendarGrid.contains(anchorEl)) {
      const sheet = els.themePop;
      const card = sheet.offsetParent ?? sheet.parentElement;
      if (phoneQuery?.matches) {
        sheet.style.top = "";
        sheet.style.left = "";
      } else {
        const c = card.getBoundingClientRect();
        const r = anchorEl.getBoundingClientRect();
        sheet.style.left = `${Math.max(8, Math.min(r.left - c.left, c.width - sheet.offsetWidth - 8))}px`;
        sheet.style.top = `${r.bottom - c.top + 6}px`;
      }
    } else if (!phoneQuery?.matches) {
      els.themePop.style.left = "8px";
      els.themePop.style.top = "48px";
    } else {
      els.themePop.style.top = "";
      els.themePop.style.left = "";
    }
    els.themeName.focus({ preventScroll: true });
  };

  const saveTheme = clear => {
    const p = profile();
    const t = themeTarget;
    if (!t) return;
    const theme = clear ? null : { name: els.themeName.value, tags: [...themeTags] };
    p.themes =
      t.scope === "day" ? setDayTheme(p.themes, t.dayISO, theme) : setWeekTheme(p.themes, t.mondayISO, theme);
    closeThemePop();
    refreshEverything();
    if (t.scope === "day") els.calendarGrid.querySelector(`[data-theme-day="${t.dayIdx}"]`)?.focus();
  };

  // ---- Surprise actions (block buttons, the block sheet and the summary line) ----
  const focusSurprise = (dayISO, { openSheet = false } = {}) => {
    const i = previewBlocks.findIndex(b => b.kind === "surprise" && b.dayISO === dayISO);
    const el = i >= 0 ? els.calendarGrid.querySelector(`[data-block="${i}"]`) : null;
    if (!el) return;
    if (openSheet) openBlockSheet(i, el);
    else el.focus();
  };

  const surpriseAction = (kind, dayISO, { fromSheet = false } = {}) => {
    const p = profile();
    if (kind === "reroll") {
      p.surprisesByDay = rerollSurprise(p.surprisesByDay, dayISO);
      refreshEverything();
      focusSurprise(dayISO, { openSheet: fromSheet });
    } else if (kind === "remove") {
      pushUndo({ kind: "surprises", record: { ...p.surprisesByDay } });
      p.surprisesByDay = dismissSurprise(p.surprisesByDay, dayISO);
      refreshEverything();
      els.previewSummary?.querySelector(`[data-sur-restore="${dayISO}"]`)?.focus();
    } else if (kind === "restore") {
      p.surprisesByDay = restoreSurprise(p.surprisesByDay, dayISO);
      refreshEverything();
      focusSurprise(dayISO);
    }
  };

  blockSheetActions.surprise = b =>
    `<button type="button" class="btn btn-sm" data-sur-reroll="${b.dayISO}" data-from-sheet>↻ Reroll</button><button type="button" class="btn btn-sm" data-sur-remove="${b.dayISO}" data-from-sheet>✕ Remove</button>`;

  /** The summary line under the preview (surprise.md, "States"). */
  const surpriseSummaryHtml = sum => {
    if (!sum) return "";
    const notes = sum.notes.map(n => {
      if (n.kind === "removed")
        return `${n.dayLabel}: removed (<button type="button" class="link-btn" data-sur-restore="${n.dayISO}">Restore</button>)`;
      if (n.kind === "no-match")
        return `${n.dayLabel}: no ideas match “${escapeHtml(n.theme)}” · <button type="button" class="link-btn" data-add-theme-idea="${n.dayISO}">Add one</button>`;
      if (n.kind === "nothing-fits") return `${n.dayLabel}: nothing fits`;
      return `${n.dayLabel}: no free time left`;
    });
    return `<p class="muted surprise-line">Surprises on <span class="s">${sum.withSurprise} of ${sum.of} day${sum.of === 1 ? "" : "s"}</span>${notes.length ? ` · ${notes.join(" · ")}` : ""}</p>`;
  };

  const bindIdeaEvents = () => {
    els.ideaForm?.addEventListener("submit", event => {
      event.preventDefault();
      addIdeaFromComposer();
    });
    els.surpriseToggle?.addEventListener("change", () => {
      profile().surpriseOn = els.surpriseToggle.checked;
      refreshEverything();
    });
    document.addEventListener("change", event => {
      if (event.target.id !== "weekThemeSelect") return;
      const p = profile();
      const v = event.target.value;
      const monday = planMondayISO();
      if (v === "__new") {
        openThemePop({ scope: "week", mondayISO: monday }, null);
        event.target.value = "";
        return;
      }
      const recent = recentThemes(p.themes);
      p.themes = setWeekTheme(p.themes, monday, v.startsWith("r:") ? recent[Number(v.slice(2))] : null);
      refreshEverything();
      document.getElementById("weekThemeSelect")?.focus();
    });
    els.themeSave?.addEventListener("click", () => saveTheme(false));
    els.themeClear?.addEventListener("click", () => saveTheme(true));
    els.themePopClose?.addEventListener("click", () => closeThemePop({ restoreFocus: true }));
    els.themeName?.addEventListener("keydown", event => {
      if (event.key === "Enter") {
        event.preventDefault();
        saveTheme(false);
      }
    });
    document.addEventListener("keydown", event => {
      if (event.key === "Escape" && els.themePop && !els.themePop.hidden) closeThemePop({ restoreFocus: true });
    });
    document.addEventListener("pointerdown", event => {
      if (!els.themePop || els.themePop.hidden) return;
      const path = event.composedPath();
      if (path.includes(els.themePop) || path.some(n => n instanceof Element && n.matches("[data-theme-day], #weekThemeSelect"))) return;
      closeThemePop();
    });
    // Arrow keys move between the two tabs.
    document.querySelector(".tabs")?.addEventListener("keydown", event => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      setTaskTab(taskTab === "tasks" ? "ideas" : "tasks");
      document.querySelector(`[data-task-tab="${taskTab}"]`)?.focus();
    });
  };

  /** Clicks for ideas and surprises; returns true when handled. Runs before the block-sheet click. */
  const onIdeaClick = event => {
    const t = event.target;
    const tab = t.closest("[data-task-tab]");
    if (tab) {
      setTaskTab(tab.dataset.taskTab);
      return true;
    }
    const add = t.closest("[data-add-ideas]");
    if (add) {
      add.closest("details")?.removeAttribute("open");
      addSuggestedIdeas(add.dataset.addIdeas);
      return true;
    }
    const reroll = t.closest("[data-sur-reroll]");
    if (reroll) {
      surpriseAction("reroll", reroll.dataset.surReroll, { fromSheet: reroll.hasAttribute("data-from-sheet") });
      return true;
    }
    const remove = t.closest("[data-sur-remove]");
    if (remove) {
      surpriseAction("remove", remove.dataset.surRemove);
      return true;
    }
    const restore = t.closest("[data-sur-restore]");
    if (restore) {
      surpriseAction("restore", restore.dataset.surRestore);
      return true;
    }
    const themeDay = t.closest("[data-theme-day]");
    if (themeDay) {
      const dayIdx = Number(themeDay.dataset.themeDay);
      openThemePop({ scope: "day", dayIdx, dayISO: planDayISOForWeekdayIndex(planMondayISO(), dayIdx) }, themeDay);
      return true;
    }
    if (t.closest("[data-edit-ideas]")) {
      openIdeasTab();
      return true;
    }
    const addThemeIdea = t.closest("[data-add-theme-idea]");
    if (addThemeIdea) {
      const theme = themeForDay(profile().themes, addThemeIdea.dataset.addThemeIdea, planMondayISO());
      openIdeasTab({ tags: theme?.tags ?? [] });
      return true;
    }
    const ideaEdit = t.closest("[data-idea-edit]");
    if (ideaEdit) {
      const item = profile().activityPool.find(a => a.id === ideaEdit.dataset.ideaEdit);
      if (item) {
        editingIdeaId = item.id;
        editTags = new Set(item.tags);
        renderIdeasTab();
        document.getElementById("ideaEditName")?.focus();
      }
      return true;
    }
    const ideaDelete = t.closest("[data-idea-delete]");
    if (ideaDelete) {
      deleteIdea(ideaDelete.dataset.ideaDelete);
      return true;
    }
    if (t.closest("[data-idea-save]")) {
      saveIdeaEdit();
      return true;
    }
    if (t.closest("[data-idea-cancel]")) {
      const id = editingIdeaId;
      editingIdeaId = null;
      renderIdeasTab();
      if (id) els.ideaList?.querySelector(`[data-idea-edit="${CSS.escape(id)}"]`)?.focus();
      return true;
    }
    if (t.closest("[data-tag-input]")) return true;
    // Tag chips: the composer, the row being edited, and the theme popover each keep their own set.
    const chipSets = [
      ["data-idea-tag", () => composerTags, () => (els.ideaTags.innerHTML = tagChipsHtml(composerTags, "data-idea-tag")), els.ideaTags],
      ["data-idea-edit-tag", () => editTags, () => {
        const box = els.ideaList?.querySelector(".idea-edit .chips");
        if (box) box.innerHTML = tagChipsHtml(editTags, "data-idea-edit-tag");
      }, null],
      ["data-theme-tag", () => themeTags, () => (els.themeTags.innerHTML = tagChipsHtml(themeTags, "data-theme-tag")), els.themeTags],
    ];
    for (const [attr, getSet, rerender] of chipSets) {
      const newBtn = t.closest(`[${attr}-new]`);
      const chip = newBtn ? null : t.closest(`[${attr}]`);
      if (!newBtn && !chip) continue;
      const set = getSet();
      if (newBtn) {
        startInlineTag(newBtn, attr, set, rerender);
        return true;
      }
      const tag = chip.getAttribute(attr);
      if (set.has(tag)) set.delete(tag);
      else set.add(tag);
      rerender();
      document.querySelector(`[${attr}="${CSS.escape(tag)}"]`)?.focus();
      return true;
    }
    return false;
  };

  const taskUi = createTaskUi({
    els,
    profile,
    onTaskEdited: taskId => googleUi?.onTaskEdited(taskId),
    pinnedMinutes: taskId => googleUi?.pinnedMinutesFor(taskId) ?? 0,
    planGaps: () => planGapsOf(),
    planWeek: p => planWeek(p),
    refresh: () => refreshEverything(),
    pushUndo,
    setActiveStep,
    showTasksTab: () => setTaskTab("tasks"),
    setMessage,
    clearMessage,
    escapeHtml,
    escapeAttr,
    scrollBehavior,
  });

  googleUi = createGoogleUi({
    els,
    profile,
    refresh: () => refreshEverything(),
    saveApp,
    showToast,
    setActiveStep,
    escapeHtml,
    escapeAttr,
    scrollBehavior,
    planMonday: () => normalizePlanWeekMondayISO(app.planWeekMonday) ?? mondayISOFOrCurrentWeek(),
    orderedDayIndices,
    todayISO: () => toISODateOnlyLocal(new Date()),
    previewWeek: () => planWeek(),
    surprisesFor: (p, order, previewsByDay, monday) => weekSurprisesFor(p, order, previewsByDay, monday),
    describeAmountFor: taskId => {
      const t = profile().tasks.find(x => String(x.id) === String(taskId));
      return t ? describeAmount(t) : "";
    },
  });

  // "Tasks now use a weekly amount. Check yours →", once, after old tasks were migrated (length.md).
  const renderTaskModelNote = () => {
    if (els.taskModelNote) els.taskModelNote.hidden = !profile().taskModelNote;
  };
  const dismissTaskModelNote = () => {
    profile().taskModelNote = false;
    renderTaskModelNote();
    saveApp();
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
    taskUi.renderComposer();
    taskUi.renderTasks();
    renderTaskModelNote();
    googleUi.render();
    renderPriorityList();
    renderIdeasTab();
    renderSurpriseCard();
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
    const schemeWord = { dark: "dark", light: "light", auto: "dark or light, like your device" };
    // Each swatch is a small scene of the real backdrop (swatch-art.js); until that paints, its flat colour.
    // Studio, which follows the device, shows its dark and light halves split on the diagonal.
    const chipStyle = b => `background-color:${b.scheme === "auto" && !darkQuery?.matches ? b.lightBg : b.bg}`;
    els.backgroundSwatches.innerHTML = BACKGROUND_GROUPS.map(g => {
      const items = BACKGROUND_OPTIONS.filter(b => b.group === g.id)
        .map(b => {
          const on = b.id === shown;
          const tip = `${b.label} (${schemeWord[b.scheme]})${b.blurb ? `. ${b.blurb}` : ""}`;
          return `<button type="button" role="radio" class="swatch${on ? " active" : ""}" aria-checked="${on}" data-bg="${b.id}" title="${escapeAttr(tip)}" aria-label="${escapeAttr(`${b.label}, ${schemeWord[b.scheme]}`)}"><span class="swatch-chip" style="${chipStyle(b)}"><span class="swatch-scene" data-scene="${b.id}"></span>${b.scheme === "auto" ? `<span class="swatch-scene swatch-scene-light" data-scene="${b.id}@light"></span>` : ""}</span><span class="swatch-name">${escapeHtml(b.label)}</span></button>`;
        })
        .join("");
      return `<div class="swatch-group" role="group" aria-label="${escapeAttr(g.label)}"><span class="swatch-title">${escapeHtml(g.label)}</span><div class="swatch-row">${items}</div></div>`;
    }).join("");
    els.backgroundSwatches.querySelectorAll("[data-scene]").forEach(el => paintSwatchScene(el, el.dataset.scene));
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
      els.profileSelect.innerHTML = `${plans}<option disabled>──────────</option><option value="${PLAN_NEW}">New plan…</option><option value="${PLAN_RENAME}">Rename…</option><option value="${PLAN_DELETE}"${canDelete ? "" : " disabled"}>Delete this plan…</option><option value="${PLAN_SOURCE}"${googleUi?.isGoogle() || googleUi?.available() ? "" : " disabled"}>${googleUi?.isGoogle() ? "Switch to drawing by hand…" : "Switch to Google Calendar…"}</option>`;
      els.profileSelect.value = app.activeProfileId;
    }
    renderBackgroundSwatches();
    if (els.weekStartSelect) {
      els.weekStartSelect.value = String(app.weekStartsOn);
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
    if (u.kind === "pool") profile().activityPool = u.pool;
    if (u.kind === "surprises") profile().surprisesByDay = u.record;
    hideToast();
    refreshEverything();
  };

  const currentPlanMondayOrDefault = () =>
    normalizePlanWeekMondayISO(app.planWeekMonday) ??
    mondayISOFOrCurrentWeek();

  /** The week's surprises (draws and saves any new picks). Map dayIdx → { block, reason }. */
  const weekSurprisesFor = (p, order, previewsByDay, planMonday) => {
    const r = computeWeekSurprises({
      profile: planView(p, planMonday),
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
    if (!planGapsOf(p).some(d => d.length)) {
      window.alert("Add free time on at least one day before exporting.");
      return;
    }
    const planMonday = currentPlanMondayOrDefault();
    const { orderedDayIndices: order, previewsByDay } = planWeek(p, planMonday);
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
    const { orderedDayIndices: order, previewsByDay } = planWeek(p, planMonday);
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

      if (onIdeaClick(event)) return;

      // Phone: the Export menu stands in for the week card's .ics, Copy text and zoom buttons.
      const menuClick = event.target.closest("[data-menu-click]");
      if (menuClick) {
        document.getElementById(menuClick.dataset.menuClick)?.click();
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
        taskUi.removeTask(taskIdFrom(taskDelete.dataset.taskDelete));
        return;
      }

      const taskEditBtn = event.target.closest("[data-task-edit]");
      if (taskEditBtn) {
        taskUi.editTask(taskIdFrom(taskEditBtn.dataset.taskEdit));
        return;
      }

      const raisePri = event.target.closest("[data-raise-priority]");
      if (raisePri) {
        const id = taskIdFrom(raisePri.dataset.raisePriority);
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
    taskUi.bind();
    googleUi.bind();
    els.taskModelNote?.addEventListener("click", event => {
      if (event.target.closest("[data-note-dismiss]")) {
        dismissTaskModelNote();
        return;
      }
      if (event.target.closest("[data-note-go]")) {
        dismissTaskModelNote();
        setTaskTab("tasks");
        setActiveStep(2);
        els.taskList?.scrollIntoView({ behavior: scrollBehavior(), block: "center" });
      }
    });
    bindIdeaEvents();

    els.taskForm.addEventListener("submit", event => {
      event.preventDefault();
      taskUi.submit();
    });

    els.keepBuffer.addEventListener("change", () => {
      profile().keepBuffer = els.keepBuffer.checked;
      refreshEverything();
    });

    // Drag to reorder, in step 3's Priority card and in step 2's task rows (Design 10a)
    const reorderApi = {
      idFrom: taskIdFrom,
      indexOf: id => profile().tasks.findIndex(task => task.id === id),
      move: (from, to) => moveTask(from, to),
    };
    bindReorderDrag(els.priorityList, reorderApi);
    bindReorderDrag(els.taskList, reorderApi);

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
        if (value === PLAN_SOURCE) {
          const toGoogle = !googleUi.isGoogle();
          if (toGoogle || window.confirm("Draw this plan's free time by hand instead of reading it from Google? Your drawn free time comes back as it was.")) {
            googleUi.useSource(toGoogle ? "google" : "manual");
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

    // Popovers (Look, ⋯, Add 3 ideas): one open at a time; close on outside click, Escape, or a menu pick.
    // Found at event time, because "Add 3 ideas" menus are rendered into the page.
    const openPopovers = () => [...document.querySelectorAll("details.pop[open]")];
    const closePopovers = except => {
      openPopovers().forEach(d => {
        if (d !== except) d.open = false;
      });
    };
    document.addEventListener(
      "toggle",
      event => {
        if (event.target instanceof HTMLDetailsElement && event.target.matches(".pop") && event.target.open) closePopovers(event.target);
      },
      true,
    );
    document.addEventListener("click", event => {
      // Clicks the app makes itself (the Export menu clicking the week card's hidden buttons) aren't outside clicks.
      if (!event.isTrusted) return;
      // composedPath, not target.closest: a click that re-renders (the swatches) detaches its target.
      const path = event.composedPath();
      const pop = path.find(n => n instanceof Element && n.matches("details.pop"));
      if (!pop) closePopovers(null);
      else if (path.some(n => n instanceof Element && n.matches(".menu-item"))) pop.open = false;
    });
    document.addEventListener("keydown", event => {
      if (event.key !== "Escape") return;
      const open = openPopovers()[0];
      if (open) {
        open.open = false;
        open.querySelector("summary")?.focus();
      }
    });

    // Block sheet: Enter or Space on a block opens it; the close button, Escape or a click outside closes it.
    els.calendarGrid?.addEventListener("keydown", event => {
      const blockEl = event.target.closest("[data-block]");
      if (!blockEl || event.target.closest("button") || (event.key !== "Enter" && event.key !== " ")) return;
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

    // Plan week: ‹ › on "Week of …" in step 3 (Design 7b), plus "This week" when away from it.
    const setPlanWeek = monday => {
      const n = normalizePlanWeekMondayISO(monday);
      if (!n || n === app.planWeekMonday) return;
      app.planWeekMonday = n;
      previewDay = null; // the phone view reopens on today, or Monday
      refreshEverything();
      googleUi.onWeekChange();
    };
    const currentPlanMonday = () => normalizePlanWeekMondayISO(app.planWeekMonday) ?? mondayISOFOrCurrentWeek();
    els.prevWeekBtn?.addEventListener("click", () => setPlanWeek(addCalendarDaysToISO(currentPlanMonday(), -7)));
    els.nextWeekBtn?.addEventListener("click", () => setPlanWeek(addCalendarDaysToISO(currentPlanMonday(), 7)));
    els.thisWeekBtn?.addEventListener("click", () => {
      setPlanWeek(mondayISOFOrCurrentWeek());
      els.nextWeekBtn?.focus();
    });

    // Week starts lives in ⋯ → Week settings (Design 7b).
    if (els.weekSettingsBtn && els.weekSettingsDialog) {
      els.weekSettingsBtn.addEventListener("click", () => {
        try {
          els.weekSettingsDialog.showModal();
        } catch (_) {}
      });
      els.weekSettingsClose?.addEventListener("click", () => els.weekSettingsDialog.close());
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
    void googleUi.init();
    if (navigator.storage?.persist) void navigator.storage.persist().catch(() => {});
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => void init());
  } else {
    void init();
  }
}
