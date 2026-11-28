/**
 * Google Calendar in the app (design/calendar.md): connect and disconnect, step 1's free time read from
 * Google, the "Add to / Update Google Calendar" button, and §6's states (pinned, renamed, deleted, clash,
 * the calendar deleted in Google, free time grew) and §7's (signed out, empty, errors, permissions).
 *
 * The token lives in memory only. The rules are in src/calendar/*; this file runs them and shows them.
 * Tests swap Google for an in-memory fake by setting window.__ET_GOOGLE_FAKE before the app loads.
 */
import { GOOGLE_CLIENT_ID } from "../calendar/config.js";
import { createAuth, createCalendarApi, loadGis, CalendarApiError, APP_CALENDAR_NAME } from "../calendar/google-api.js";
import { ownerChanges, eventsForWeek, diffEvents } from "../calendar/plan-to-events.js";
import { busyMinutesForDay, mergeIntervals, MIN_GAP_CHOICES, ROOM_CHOICES } from "../calendar/free-from-busy.js";
import {
  googleWeekGaps,
  intersectGaps,
  freeTimeGrew,
  sessionEventId,
  surpriseEventId,
  pinsFrom,
  busyWithPins,
  tasksAfterPins,
  clashes,
  changeSummary,
} from "../calendar/week-sync.js";
import { planDayISOForWeekdayIndex, formatShortPlanDay } from "../week-plan/plan-week.js";
import { formatDuration, toTime } from "../shared/time.js";

const DAY_SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const DAY_LONG = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const REFRESH_ON_FOCUS_MS = 5 * 60_000;
const WEEK_HOUR_PX = 40;
const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const hhmm = d => d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const byId = id => document.getElementById(id);

/** What createAuth()'s rejection means for the person (§7). */
function connectMessage(err) {
  const msg = String(err?.message ?? "");
  if (err?.missing?.length) {
    const names = err.missing.map(s => (s.endsWith("calendarlist.readonly") ? "see your list of calendars" : s.endsWith("freebusy") ? "see when you're busy" : "manage calendars it creates"));
    return { kind: "error", text: `Easy Timetable needs every permission on Google's screen. Missing: ${names.join(", ")}. Connect again and leave them ticked.` };
  }
  if (msg.includes("popup_failed_to_open")) return { kind: "error", text: "The Google window was blocked. Allow pop-ups for this site, then try again." };
  if (msg.includes("popup_closed")) return { kind: "muted", text: "Not connected. Nothing was shared." };
  if (msg.includes("access_denied")) return { kind: "error", text: "Easy Timetable is still in testing, and only invited Google accounts can connect. Ask the owner to add yours." };
  return { kind: "error", text: `Google sign-in didn't work: ${msg || "unknown error"}.` };
}

export function createGoogleUi(ctx) {
  const { profile, escapeHtml, escapeAttr } = ctx;
  const fakeConfig = typeof window !== "undefined" ? window.__ET_GOOGLE_FAKE ?? null : null;
  const g = {
    auth: null,
    api: null,
    ready: null, // a promise while the clients are being set up
    status: "signed-out", // "signed-out" | "connecting" | "connected" | "expired"
    connectMsg: null,
    calendars: null,
    busy: null,
    busyMonday: null,
    existing: null, // our events in the plan week, as last read
    existingMonday: null,
    changes: null,
    appMissing: false,
    updatedAt: null,
    syncing: false,
    writing: false,
    lastWrite: null,
    lastFocusSync: 0,
    pickDay: null,
  };

  const isGoogle = (p = profile()) => p.calendar?.source === "google";
  const available = () => !!fakeConfig || !!GOOGLE_CLIENT_ID;
  const cal = () => profile().calendar;

  /* ---------- clients ---------- */
  const setupClients = () => {
    if (g.auth) return Promise.resolve();
    if (g.ready) return g.ready;
    g.ready = (async () => {
      if (fakeConfig) {
        const { createFakeGoogle } = await import("../calendar/fake-google.js");
        const fake = createFakeGoogle({ seed: fakeConfig.seed ?? {}, persistKey: "__etFakeGoogle" });
        window.__etFake = fake.control;
        g.auth = createAuth({ clientId: "fake-client", oauth2: fake.oauth2 });
        g.api = createCalendarApi({ getToken: () => g.auth.getToken(), fetchImpl: fake.fetch });
        return;
      }
      if (!GOOGLE_CLIENT_ID) return;
      await loadGis();
      g.auth = createAuth({ clientId: GOOGLE_CLIENT_ID, oauth2: globalThis.google.accounts.oauth2 });
      g.api = createCalendarApi({ getToken: () => g.auth.getToken() });
    })().catch(e => {
      g.ready = null;
      throw e;
    });
    return g.ready;
  };

  /* ---------- what the planner uses ---------- */
  const busyFor = (p, monday) => {
    if (g.busy && g.busyMonday === monday) return g.busy;
    if (p.calendar.lastRead?.mondayISO === monday) return p.calendar.lastRead.busy;
    return null;
  };
  const isoOf = (monday, d) => planDayISOForWeekdayIndex(monday, d);
  const dayIdxOf = (monday, iso) => [0, 1, 2, 3, 4, 5, 6].find(d => isoOf(monday, d) === iso);
  const unpinnedIds = (p, monday) => new Set(p.calendar.unpinned.filter(u => u.mondayISO === monday).map(u => u.id));
  /** Events the owner moved in Google, minus the pins dropped because their task was edited (§6). */
  const pinsFor = (p, monday) => {
    if (!g.changes || g.existingMonday !== monday) return [];
    const drop = unpinnedIds(p, monday);
    return pinsFrom(g.changes, p.id).filter(x => !drop.has(x.id));
  };
  /**
   * A task moved within its own day keeps its event id, so the planner keeps it as a fixed session there.
   * Anything moved to another day (and moved surprises) is drawn on its own and counts as busy time.
   */
  const splitPins = (p, monday) => {
    const same = [];
    const cross = [];
    for (const pin of pinsFor(p, monday)) {
      if (pin.kind === "task" && pin.taskId != null && sessionEventId(p.id, pin.dayISO, pin.taskId, 1) === pin.id && dayIdxOf(monday, pin.dayISO) != null) same.push(pin);
      else cross.push(pin);
    }
    return { same, cross };
  };
  const skippedKeys = (p, monday) => new Set(p.calendar.skipped.filter(x => x.dayISO >= monday && x.dayISO <= isoOf(monday, 6)).map(x => `${x.dayISO}|${x.startMinutes}`));
  const withoutSkipped = (gaps, p, monday) => {
    const skip = skippedKeys(p, monday);
    if (!skip.size) return gaps;
    return gaps.map((day, d) => day.filter(x => !skip.has(`${isoOf(monday, d)}|${x.startMinutes}`)));
  };
  /** Google's free time for the week now (events moved to another day count as busy). */
  const currentGaps = (p, monday, { keepSkipped = false } = {}) => {
    const busy = busyFor(p, monday);
    if (!busy) return Array.from({ length: 7 }, () => []);
    const gaps = googleWeekGaps({ busy: busyWithPins(busy, splitPins(p, monday).cross), mondayISO: monday, settings: p.calendar.settings });
    return keepSkipped ? gaps : withoutSkipped(gaps, p, monday);
  };
  /** The free time new sessions go into: what the week was written with, else Google's current free time. */
  const planGaps = (p, monday) => {
    const frozen = p.calendar.frozen;
    if (!frozen || frozen.mondayISO !== monday) return currentGaps(p, monday);
    const { cross } = splitPins(p, monday);
    let gaps = frozen.gapsByDay;
    if (cross.length) {
      const pinGaps = googleWeekGaps({ busy: busyWithPins([], cross), mondayISO: monday, settings: { ...p.calendar.settings, window: { start: 0, end: 1440 }, weekendOwnWindow: false } });
      gaps = intersectGaps(gaps, pinGaps, monday);
    }
    return withoutSkipped(gaps, p, monday);
  };
  /**
   * Sessions that stay exactly where they are: tasks the owner moved within their day (pins), and every
   * session a write put in Google (frozen.sessions), so the app never reshuffles a written week by itself.
   */
  const fixedFor = (p, monday) => {
    const pins = splitPins(p, monday).same.map(x => ({ taskId: x.taskId, dayIdx: dayIdxOf(monday, x.dayISO), startMinutes: x.startMinutes, endMinutes: x.endMinutes, pinned: true }));
    const taken = new Set(pins.map(x => `${x.taskId}|${x.dayIdx}`));
    const frozen = p.calendar.frozen?.mondayISO === monday ? p.calendar.frozen.sessions : [];
    return [...pins, ...frozen.filter(x => !taken.has(`${x.taskId}|${x.dayIdx}`))];
  };
  /** A profile as the planner sees it: drawn gaps, or Google's free time with its fixed sessions and pins. */
  const planProfile = (p = profile(), monday = ctx.planMonday()) => {
    if (!isGoogle(p)) return p;
    const { cross } = splitPins(p, monday);
    return { ...p, gapsByDay: planGaps(p, monday), tasks: tasksAfterPins(p.tasks, cross), fixed: fixedFor(p, monday) };
  };
  /** Minutes of a task the owner moved in Google this week, for the meter ("incl. 45m moved by you"). */
  const pinnedMinutesFor = taskId => {
    const p = profile();
    if (!isGoogle(p)) return 0;
    return pinsFor(p, ctx.planMonday()).filter(x => x.kind === "task" && String(x.taskId) === String(taskId)).reduce((m, x) => m + (x.endMinutes - x.startMinutes), 0);
  };
  /** Changes the owner made in Google, as the writer should see them: dropped pins count as not moved. */
  const effectiveChanges = (changes, p, monday) => {
    if (!changes) return changes;
    const drop = unpinnedIds(p, monday);
    return drop.size ? { ...changes, moved: changes.moved.filter(m => !drop.has(m.id)) } : changes;
  };

  /* ---------- reading Google ---------- */
  const weekBounds = monday => {
    const [y, m, d] = monday.split("-").map(Number);
    return { timeMin: new Date(y, m - 1, d).getTime(), timeMax: new Date(y, m - 1, d + 7).getTime(), timeZone: timeZone() };
  };

  const handleApiError = (e, retry) => {
    if (e instanceof CalendarApiError && e.status === 401) {
      g.status = "expired";
    } else if (!navigator.onLine) {
      // the offline line says it
    } else {
      ctx.showToast("Google didn't answer. Try again", { action: { label: "Try again", run: retry }, sticky: true });
    }
    render();
  };

  const sync = async ({ quiet = false } = {}) => {
    const p = profile();
    if (!isGoogle(p) || g.status !== "connected" || g.syncing) return;
    const monday = ctx.planMonday();
    g.syncing = true;
    try {
      const bounds = weekBounds(monday);
      const ids = p.calendar.busyCalendarIds.filter(id => id !== p.calendar.appCalendarId);
      const { busy } = ids.length ? await g.api.busyTimes({ calendarIds: ids, ...bounds }) : { busy: [] };
      let existing = [];
      g.appMissing = false;
      if (p.calendar.appCalendarId && g.auth.canWrite()) {
        try {
          existing = await g.api.listOurEvents({ calendarId: p.calendar.appCalendarId, ...bounds });
        } catch (e) {
          if (e instanceof CalendarApiError && (e.status === 404 || e.status === 410)) g.appMissing = true;
          else throw e;
        }
      }
      g.busy = busy;
      g.busyMonday = monday;
      g.existing = existing;
      g.existingMonday = monday;
      g.changes = ownerChanges(existing, { writtenIds: p.calendar.writtenIds });
      g.updatedAt = new Date();
      p.calendar.lastRead = { mondayISO: monday, at: g.updatedAt.toISOString(), busy: busy.map(b => ({ startMs: b.startMs, endMs: b.endMs })) };
      ctx.saveApp();
      ctx.refresh();
    } catch (e) {
      if (!quiet) handleApiError(e, () => void sync());
      else render();
    } finally {
      g.syncing = false;
    }
  };

  /* ---------- connecting ---------- */
  const afterSignIn = async () => {
    const p = profile();
    g.status = "connected";
    g.calendars = await g.api.listCalendars();
    const primary = g.calendars.find(c => c.primary);
    p.calendar.source = "google";
    p.calendar.account = primary?.id ?? p.calendar.account;
    const known = new Set(g.calendars.map(c => c.id));
    p.calendar.busyCalendarIds = p.calendar.busyCalendarIds.filter(id => known.has(id));
    if (!p.calendar.busyCalendarIds.length && primary) p.calendar.busyCalendarIds = [primary.id];
    ctx.saveApp();
    await sync();
  };

  const connect = async () => {
    if (!available()) return;
    g.connectMsg = null;
    try {
      await setupClients();
    } catch (e) {
      g.connectMsg = { kind: "error", text: e.message };
      render();
      return;
    }
    g.status = "connecting";
    render();
    try {
      await g.auth.getToken({ interactive: true });
    } catch (e) {
      g.status = "signed-out";
      g.connectMsg = connectMessage(e);
      render();
      return;
    }
    try {
      await afterSignIn();
      ctx.setActiveStep(1);
    } catch (e) {
      g.status = "signed-out";
      g.connectMsg = { kind: "error", text: "Google didn't answer. Try again." };
      render();
    }
  };

  /** On load: a Google plan tries a silent sign-in; if Google wants a click, the line offers Reconnect. */
  const init = async () => {
    window.addEventListener("online", render);
    window.addEventListener("offline", render);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible" || Date.now() - g.lastFocusSync < REFRESH_ON_FOCUS_MS) return;
      g.lastFocusSync = Date.now();
      void sync({ quiet: true });
    });
    if (!available()) {
      render();
      return;
    }
    try {
      await setupClients();
    } catch {
      render();
      return;
    }
    if (!isGoogle()) {
      render();
      return;
    }
    try {
      await g.auth.getToken({ interactive: false });
      g.lastFocusSync = Date.now();
      await afterSignIn();
    } catch {
      g.status = "expired";
      render();
    }
  };

  const disconnect = async ({ deleteCalendar = false } = {}) => {
    const p = profile();
    if (deleteCalendar && p.calendar.appCalendarId && g.status === "connected" && g.auth?.canWrite()) {
      try {
        await g.api.deleteAppCalendar({ calendarId: p.calendar.appCalendarId });
        p.calendar.appCalendarId = null;
        p.calendar.writtenIds = [];
        p.calendar.frozen = null;
        p.calendar.unpinned = [];
        ctx.saveApp();
      } catch {
        ctx.showToast("Google didn't delete the Easy Timetable calendar. You can delete it in Google Calendar's settings.");
      }
    }
    try {
      g.auth?.signOut();
    } catch {
      /* already gone */
    }
    g.status = "signed-out";
    g.busy = null;
    g.existing = null;
    g.changes = null;
    g.calendars = null;
    g.connectMsg = null;
    ctx.refresh();
  };

  /** Switch a plan between drawn by hand and read from Google (the plan select's menu). */
  const useSource = source => {
    const p = profile();
    p.calendar.source = source === "google" ? "google" : "manual";
    if (source === "manual") p.calendar.manualChosen = true;
    ctx.saveApp();
    ctx.setActiveStep(1);
    ctx.refresh();
    if (source === "google" && g.status !== "connected" && g.auth?.hasToken()) void afterSignIn();
  };

  /* ---------- writing ---------- */
  const writeDays = monday => {
    const today = ctx.todayISO();
    const days = new Set();
    for (let d = 0; d < 7; d += 1) {
      const iso = planDayISOForWeekdayIndex(monday, d);
      if (iso >= today) days.add(iso);
    }
    return days;
  };

  const desiredEvents = (p, monday) => {
    const week = ctx.previewWeek();
    return eventsForWeek({
      timetableId: p.id,
      planMondayISO: monday,
      orderedDayIndices: week.orderedDayIndices,
      previewsByDay: week.previewsByDay,
      surprisesByDay: ctx.surprisesFor(p, week.orderedDayIndices, week.previewsByDay, monday),
      timeZone: timeZone(),
      fromISO: ctx.todayISO(),
      amountText: taskId => ctx.describeAmountFor(taskId),
      remindMinutes: p.calendar.remind ? 10 : null,
    });
  };

  /** The sessions a write puts in Google for days from today, which then stay where they are. */
  const writtenSessions = (p, monday, hiddenIds) => {
    const week = ctx.previewWeek();
    const today = ctx.todayISO();
    const out = [];
    for (const d of week.orderedDayIndices) {
      const iso = isoOf(monday, d);
      if (iso < today) continue;
      const seen = new Map();
      for (const t of week.previewsByDay.get(d)?.scheduled ?? []) {
        const n = (seen.get(t.taskId) ?? 0) + 1;
        seen.set(t.taskId, n);
        if (hiddenIds.has(sessionEventId(p.id, iso, t.taskId, n))) continue;
        out.push({ taskId: String(t.taskId), dayIdx: d, startMinutes: t.startMinutes, endMinutes: t.endMinutes });
      }
    }
    return out;
  };

  /** The change count for the button, from what we last read of our calendar. */
  const pendingDiff = (p, monday) => {
    if (g.existingMonday !== monday && p.calendar.appCalendarId) return null;
    const days = writeDays(monday);
    if (!days.size) return null;
    const existing = (g.existing ?? []).filter(e => days.has(String(e.start?.dateTime ?? "").slice(0, 10)));
    return diffEvents(existing, desiredEvents(p, monday), days, effectiveChanges(g.changes, p, monday));
  };

  const write = async () => {
    const p = profile();
    const monday = ctx.planMonday();
    if (g.writing || g.status !== "connected" || !g.auth.canWrite()) return;
    g.writing = true;
    render();
    try {
      const calendarId = await g.api.ensureAppCalendar({ knownId: g.appMissing ? null : p.calendar.appCalendarId, timeZone: timeZone() });
      if (calendarId !== p.calendar.appCalendarId) p.calendar.writtenIds = [];
      p.calendar.appCalendarId = calendarId;
      g.appMissing = false;
      const bounds = weekBounds(monday);
      const days = writeDays(monday);
      const allExisting = await g.api.listOurEvents({ calendarId, ...bounds });
      const existing = allExisting.filter(e => days.has(String(e.start?.dateTime ?? "").slice(0, 10)));
      const changes = effectiveChanges(ownerChanges(allExisting, { writtenIds: p.calendar.writtenIds }), p, monday);
      const desired = desiredEvents(p, monday);
      const pinIds = new Set(changes.moved.map(m => m.id));
      const hiddenIds = new Set([...pinIds, ...changes.deleted]);
      const sessions = writtenSessions(p, monday, hiddenIds);
      const gapsBefore = planGaps(p, monday);
      const before = existing.map(e => JSON.parse(JSON.stringify(e)));
      const result = await g.api.writeWeek({ calendarId, desired, existing, days, changes, writtenIds: p.calendar.writtenIds });
      p.calendar.writtenIds = result.writtenIds;
      // The written sessions stay where they are, and new ones go into the free time the week was written
      // with: a change in Google never reshuffles the week by itself (§6).
      p.calendar.frozen = { mondayISO: monday, gapsByDay: gapsBefore, sessions };
      // Dropped pins were just written back into the plan, so they're ordinary events again.
      p.calendar.unpinned = p.calendar.unpinned.filter(u => u.mondayISO !== monday);
      g.lastWrite = { calendarId, days, before, monday };
      ctx.saveApp();
      if (result.failed.length) {
        const done = result.created + result.updated + result.removed;
        ctx.showToast(`Added ${done} of ${done + result.failed.length} changes. Try again to add the rest.`, { action: { label: "Try again", run: () => void write() }, sticky: true, danger: true });
      } else if (result.created + result.updated + result.removed === 0) {
        ctx.showToast("Calendar is up to date ✓");
      } else {
        const verb = result.created && !result.updated && !result.removed ? `Added ${result.created} event${result.created === 1 ? "" : "s"}` : `Updated ${result.created + result.updated + result.removed} event${result.created + result.updated + result.removed === 1 ? "" : "s"}`;
        ctx.showToast(`${verb} to “${APP_CALENDAR_NAME}”`, { action: { label: "Undo", run: () => void undoWrite() }, link: { label: "Open calendar", href: "https://calendar.google.com/calendar/r/week" } });
      }
      g.writing = false;
      await sync({ quiet: true });
    } catch (e) {
      g.writing = false;
      handleApiError(e, () => void write());
    }
    g.writing = false;
    render();
  };

  /** Undo: put back exactly what the last write changed (§4), by writing the events as they were. */
  const undoWrite = async () => {
    const w = g.lastWrite;
    const p = profile();
    if (!w || g.status !== "connected") return;
    g.lastWrite = null;
    try {
      const existing = (await g.api.listOurEvents({ calendarId: w.calendarId, ...weekBounds(w.monday) })).filter(e => w.days.has(String(e.start?.dateTime ?? "").slice(0, 10)));
      const result = await g.api.writeWeek({ calendarId: w.calendarId, desired: w.before, existing, days: w.days, changes: null, writtenIds: p.calendar.writtenIds });
      p.calendar.writtenIds = result.writtenIds;
      if (!w.before.length && p.calendar.frozen?.mondayISO === w.monday) p.calendar.frozen = null;
      ctx.saveApp();
      ctx.showToast(result.failed.length ? "Some changes couldn't be undone. Try again." : "Undone in Google Calendar.");
      await sync({ quiet: true });
    } catch (e) {
      handleApiError(e, () => void undoWrite());
    }
  };

  /* ---------- the preview's view of Google (§6) ---------- */
  /**
   * What the step 3 preview draws on top of the plan for a Google week.
   * @returns {null | { busyByDay: Map<number, Array<{start,end}>>, pinsByDay: Map<number, Array>, hidden: Set<string>,
   *   renamed: Map<string,string>, clashIds: Set<string>, idFor: (dayIdx, item) => string, notes: object }}
   */
  const previewExtras = (p, monday, order, previewsByDay, surprisesByDay) => {
    if (!isGoogle(p)) return null;
    const busy = busyFor(p, monday);
    const busyByDay = new Map();
    const dayISO = d => planDayISOForWeekdayIndex(monday, d);
    for (const d of order) busyByDay.set(d, busy ? mergeIntervals(busyMinutesForDay(busy, dayISO(d))) : []);
    const pins = pinsFor(p, monday);
    const { same, cross } = splitPins(p, monday);
    const pinsByDay = new Map();
    for (const pin of cross) {
      const d = order.find(x => dayISO(x) === pin.dayISO);
      if (d != null) pinsByDay.set(d, [...(pinsByDay.get(d) ?? []), pin]);
    }
    const pinnedIds = new Set(same.map(x => x.id));
    const changes = g.existingMonday === monday ? g.changes : null;
    const deleted = new Set(changes?.deleted ?? []);
    const hidden = new Set([...cross.map(x => x.id), ...deleted]);
    const renamed = new Map((changes?.renamed ?? []).map(r => [r.id, r.title]));
    // event ids, the same way eventsForWeek numbers a task's sessions on a day
    const ids = new Map();
    const items = [];
    for (const d of order) {
      const seen = new Map();
      for (const t of previewsByDay.get(d)?.scheduled ?? []) {
        const n = (seen.get(t.taskId) ?? 0) + 1;
        seen.set(t.taskId, n);
        const id = sessionEventId(p.id, dayISO(d), t.taskId, n);
        ids.set(t, id);
        items.push({ id, dayIdx: d, dayISO: dayISO(d), startMinutes: t.startMinutes, endMinutes: t.endMinutes, name: t.taskName });
      }
      const s = surprisesByDay?.get(d)?.block;
      if (s) {
        const id = surpriseEventId(p.id, dayISO(d));
        ids.set(s, id);
        items.push({ id, dayIdx: d, dayISO: dayISO(d), startMinutes: s.startMinutes, endMinutes: s.endMinutes, name: `✦ ${s.name}` });
      }
    }
    const today = ctx.todayISO();
    // The owner put pinned events where they are, so they never count as clashes.
    const clashItems = busy ? clashes(items.filter(i => !hidden.has(i.id) && !pinnedIds.has(i.id) && i.dayISO >= today), busy) : [];
    const todayIdx = order.findIndex(d => dayISO(d) >= today);
    const grew = p.calendar.frozen?.mondayISO === monday ? freeTimeGrew({ current: currentGaps(p, monday), frozen: p.calendar.frozen, fromDayIdx: todayIdx < 0 ? 7 : order[todayIdx] }) : [];
    const deletedNames = (p.calendar.writtenIds ?? []).length ? [...deleted] : [];
    return {
      busyByDay,
      pinsByDay,
      hidden,
      pinnedIds,
      renamed,
      clashIds: new Set(clashItems.map(i => i.id)),
      idFor: item => ids.get(item),
      notes: { clashCount: clashItems.length, pins, deleted: deletedNames, grew, appMissing: g.appMissing },
    };
  };

  const moveClashing = () => {
    const p = profile();
    const monday = ctx.planMonday();
    const frozen = p.calendar.frozen;
    if (!frozen || frozen.mondayISO !== monday) return;
    // Only the clashing sessions move: they leave the fixed list, and the free time loses what's busy now.
    const busy = busyFor(p, monday) ?? [];
    const clashing = new Set(
      clashes(frozen.sessions.map(x => ({ ...x, dayISO: isoOf(monday, x.dayIdx) })), busy).map(x => `${x.taskId}|${x.dayIdx}`),
    );
    p.calendar.frozen = {
      mondayISO: monday,
      gapsByDay: intersectGaps(frozen.gapsByDay, currentGaps(p, monday), monday),
      sessions: frozen.sessions.filter(x => !clashing.has(`${x.taskId}|${x.dayIdx}`)),
    };
    ctx.saveApp();
    ctx.refresh();
    ctx.showToast(`Moved ${clashing.size} clashing item${clashing.size === 1 ? "" : "s"}. Update Google Calendar to write ${clashing.size === 1 ? "it" : "them"}.`);
  };
  /** "Use it": the written sessions stay; only what wasn't placed goes into the free time that grew. */
  const useMoreTime = () => {
    const p = profile();
    const monday = ctx.planMonday();
    if (p.calendar.frozen?.mondayISO === monday) p.calendar.frozen = { ...p.calendar.frozen, gapsByDay: currentGaps(p, monday) };
    ctx.saveApp();
    ctx.refresh();
  };

  /** Editing a task drops its pins for the week: the next write moves it back into the plan (§6). */
  const onTaskEdited = taskId => {
    const p = profile();
    if (!isGoogle(p)) return;
    const monday = ctx.planMonday();
    const before = { unpinned: [...p.calendar.unpinned], frozen: p.calendar.frozen ? { ...p.calendar.frozen, sessions: [...p.calendar.frozen.sessions] } : null };
    const pins = pinsFor(p, monday).filter(x => x.kind === "task" && String(x.taskId) === String(taskId));
    p.calendar.unpinned = [...p.calendar.unpinned, ...pins.map(x => ({ id: x.id, mondayISO: monday }))];
    if (p.calendar.frozen?.mondayISO === monday) p.calendar.frozen = { ...p.calendar.frozen, sessions: p.calendar.frozen.sessions.filter(x => x.taskId !== String(taskId)) };
    ctx.saveApp();
    if (pins.length) {
      const name = p.tasks.find(t => String(t.id) === String(taskId))?.name ?? "The task";
      ctx.showToast(`${name} will move back into the plan`, {
        action: {
          label: "Undo",
          run: () => {
            p.calendar.unpinned = before.unpinned;
            p.calendar.frozen = before.frozen;
            ctx.saveApp();
            ctx.refresh();
          },
        },
      });
    }
  };

  /** "Don't plan here" on a free block, for this week only (§2), and its Undo. */
  const toggleSkip = (dayISO, startMinutes) => {
    const p = profile();
    const has = p.calendar.skipped.some(x => x.dayISO === dayISO && x.startMinutes === startMinutes);
    p.calendar.skipped = has ? p.calendar.skipped.filter(x => !(x.dayISO === dayISO && x.startMinutes === startMinutes)) : [...p.calendar.skipped, { dayISO, startMinutes }];
    ctx.saveApp();
    ctx.refresh();
  };

  /** Read-only sign-in: ask Google again for "calendars it creates" (§1). */
  const allowWrite = async () => {
    try {
      await g.auth.getToken({ interactive: true, askAgain: true });
      render();
      if (g.auth.canWrite()) void sync();
      else ctx.showToast("Still read-only. To add events, tick “See, edit and delete calendars it creates” on Google's screen.");
    } catch (e) {
      ctx.showToast(connectMessage(e).text);
    }
  };
  const restoreDeleted = () => {
    const p = profile();
    const del = new Set(g.changes?.deleted ?? []);
    p.calendar.writtenIds = p.calendar.writtenIds.filter(id => !del.has(id));
    g.changes = { ...(g.changes ?? {}), deleted: [] };
    ctx.saveApp();
    ctx.refresh();
  };

  /* ---------- rendering ---------- */
  const renderHeader = () => {
    const p = profile();
    const chip = byId("accountPop");
    if (chip) chip.hidden = !(isGoogle(p) && g.status === "connected");
    const name = byId("accountName");
    if (name) {
      const acc = p.calendar.account ?? "Google";
      name.textContent = acc.length > 14 ? `${acc.slice(0, Math.max(4, acc.indexOf("@") > 0 ? Math.min(acc.indexOf("@") + 1, 10) : 10))}…` : acc;
      byId("accountPop").title = `Google Calendar: ${acc}`;
      const initial = byId("accountInitial");
      if (initial) initial.textContent = acc.trim().charAt(0).toUpperCase();
    }
    // Step 1's tab: "Free time · from your calendar" while Google is connected (Design 10b)
    const tab = document.querySelector('[data-step="1"] span');
    if (tab) tab.innerHTML = isGoogle(p) && g.status === "connected" ? "<b>Free time</b> <small>· from your calendar</small>" : "<b>Time</b> <small>· your free time</small>";
    const remindRow = byId("remindRow");
    if (remindRow) remindRow.hidden = !isGoogle(p);
    const remind = byId("remindToggle");
    if (remind) remind.checked = p.calendar.remind;
    const line = byId("gLine");
    if (!line) return;
    let html = "";
    if (isGoogle(p) && !navigator.onLine) {
      const at = p.calendar.lastRead?.at ? hhmm(new Date(p.calendar.lastRead.at)) : null;
      html = `<span>You're offline.${at ? ` Showing free time from ${at}.` : ""}</span>`;
    } else if (isGoogle(p) && g.status === "expired") {
      html = `<span>Google sign-in ran out</span> <span aria-hidden="true">·</span> <button type="button" class="link-btn" data-g-reconnect>Reconnect</button>`;
    }
    line.innerHTML = html;
    line.hidden = !html;
  };

  const renderConnectCard = () => {
    const btn = byId("connectGoogleBtn");
    const state = byId("connectState");
    if (!btn || !state) return;
    btn.disabled = !available() || g.status === "connecting";
    btn.textContent = g.status === "connecting" ? "Connecting…" : "Connect Google Calendar";
    let msg = g.connectMsg;
    if (!available()) msg = { kind: "muted", text: "The Google connection isn't set up yet. You can draw your free time by hand in the meantime." };
    state.hidden = !msg;
    state.className = `connect-state${msg?.kind === "error" ? " is-error" : ""}`;
    state.textContent = msg?.text ?? "";
    // After disconnecting a Google plan: the last free time, greyed, "From 27 Nov, not updated".
    const stale = byId("staleWeek");
    const p = profile();
    const lr = p.calendar.lastRead;
    if (stale) {
      const show = isGoogle(p) && lr && g.status !== "connected";
      stale.hidden = !show;
      if (show) {
        const gaps = googleWeekGaps({ busy: lr.busy, mondayISO: lr.mondayISO, settings: p.calendar.settings });
        const free = gaps.flat().reduce((s, x) => s + x.duration, 0);
        stale.innerHTML = `<p class="muted">From ${escapeHtml(formatShortPlanDay((lr.at ?? "").slice(0, 10) || lr.mondayISO))}, not updated · ${formatDuration(free)} free that week</p>`;
      }
    }
  };

  const timeOptions = (selected, from = 0, to = 1440) => {
    const out = [];
    for (let m = from; m <= to; m += 30) out.push(`<option value="${m}"${m === selected ? " selected" : ""}>${m === 1440 ? "24:00" : toTime(m)}</option>`);
    return out.join("");
  };

  const renderSettings = () => {
    const box = byId("gSettings");
    if (!box) return;
    const p = profile();
    const s = p.calendar.settings;
    const ticked = new Set(p.calendar.busyCalendarIds);
    const cals = (g.calendars ?? []).filter(c => c.id !== p.calendar.appCalendarId && c.name !== APP_CALENDAR_NAME);
    const calRows = cals.length
      ? cals
          .map(c => `<label class="check-row gcal-row"><input type="checkbox" data-g-busy="${escapeAttr(c.id)}"${ticked.has(c.id) ? " checked" : ""}><span class="gdot" style="background:${escapeAttr(c.color ?? "#999")}"></span><span>${escapeHtml(c.name ?? c.id)}${c.primary ? " (main)" : ""}</span></label>`)
          .join("")
      : `<p class="muted">Connect to see your calendars.</p>`;
    const chips = (list, value, attr, unit = "") =>
      list.map(v => `<button type="button" class="chip${v === value ? " active" : ""}" ${attr}="${v}" aria-pressed="${v === value}">${v}${unit}</button>`).join("");
    const updated = g.updatedAt ? `Updated ${hhmm(g.updatedAt)}` : p.calendar.lastRead?.at ? `Read ${hhmm(new Date(p.calendar.lastRead.at))}` : "";
    box.innerHTML = `
      <h3>From your calendar <small>${updated}${g.status === "connected" ? ` · <button type="button" class="link-btn" data-g-refresh>${g.syncing ? "Refreshing…" : "Refresh"}</button>` : ""}</small></h3>
      <div class="gset">
        <span class="label">Count as busy</span>
        ${calRows}
        ${cals.length && !ticked.size ? `<p class="g-warn">Tick at least one calendar, or every hour counts as free.</p>` : ""}
      </div>
      <div class="gset">
        <span class="label" id="gWindowLabel">Plan between</span>
        <span class="gwindow" role="group" aria-labelledby="gWindowLabel">
          <select class="input input-sm" data-g-window="start" aria-label="From">${timeOptions(s.window.start, 0, 1410)}</select> –
          <select class="input input-sm" data-g-window="end" aria-label="To">${timeOptions(s.window.end, 30, 1440)}</select>
        </span>
        <label class="switch-row"><input type="checkbox" role="switch" class="switch" data-g-weekend${s.weekendOwnWindow ? " checked" : ""}><span>Different on weekends</span></label>
        ${s.weekendOwnWindow ? `<span class="gwindow" role="group" aria-label="Saturday and Sunday"><span class="muted">Sat, Sun</span>
          <select class="input input-sm" data-g-wwindow="start" aria-label="Weekends from">${timeOptions(s.weekendWindow.start, 0, 1410)}</select> –
          <select class="input input-sm" data-g-wwindow="end" aria-label="Weekends to">${timeOptions(s.weekendWindow.end, 30, 1440)}</select></span>` : ""}
      </div>
      <div class="gset">
        <span class="label">Shortest free time to use</span>
        <span class="chips">${chips(MIN_GAP_CHOICES, s.minGap, "data-g-mingap", "")} <span class="muted">min</span></span>
      </div>
      <div class="gset">
        <span class="label">Room around events</span>
        <span class="chips">${chips(ROOM_CHOICES, s.room, "data-g-room", "")} <span class="muted">min</span></span>
      </div>
      <p class="muted">Events marked Free in Google don't count.</p>`;
  };

  const renderGoogleWeek = () => {
    const p = profile();
    const monday = ctx.planMonday();
    const order = ctx.orderedDayIndices();
    const grid = byId("gWeekGrid");
    const title = byId("gWeekTitle");
    const summary = byId("gWeekSummary");
    if (!grid) return;
    if (title) title.textContent = `Week of ${formatShortPlanDay(monday)}`;
    const busy = busyFor(p, monday);
    if (!busy) {
      grid.innerHTML = `<div class="empty"><p>${g.status === "connected" ? "Reading your calendar…" : "Connect to read this week from Google."}</p></div>`;
      if (summary) summary.textContent = "";
      return;
    }
    const gaps = currentGaps(p, monday);
    const allGaps = currentGaps(p, monday, { keepSkipped: true });
    const skip = skippedKeys(p, monday);
    const s = p.calendar.settings;
    const free = gaps.flat().reduce((t, x) => t + x.duration, 0);
    const count = gaps.flat().length;
    const win = `${toTime(s.window.start)} and ${s.window.end === 1440 ? "24:00" : toTime(s.window.end)}`;
    if (summary) {
      summary.textContent = !busy.length
        ? `Nothing in your calendar this week, so all of ${win.replace(" and ", "–")} is free.`
        : !free
          ? `No free time between ${win} this week.`
          : `${formatDuration(free)} free this week · ${count} gap${count === 1 ? "" : "s"}`;
    }
    const starts = [s.window.start, s.weekendOwnWindow ? s.weekendWindow.start : s.window.start];
    const ends = [s.window.end, s.weekendOwnWindow ? s.weekendWindow.end : s.window.end];
    const startHour = Math.floor(Math.min(...starts) / 60);
    const endHour = Math.ceil(Math.max(...ends) / 60);
    const hh = WEEK_HOUR_PX;
    const top = m => ((m - startHour * 60) / 60) * hh;
    const total = (endHour - startHour) * hh;
    if (g.pickDay == null) g.pickDay = order[0];
    const labels = [];
    const lines = [];
    for (let h = startHour; h <= endHour; h += 1) {
      if (h < endHour) labels.push(`<div class="time-label" style="top:${top(h * 60)}px">${String(h).padStart(2, "0")}:00</div>`);
      lines.push(`<div class="hour-line" style="top:${top(h * 60)}px"></div>`);
    }
    const cols = order
      .map(d => {
        const iso = planDayISOForWeekdayIndex(monday, d);
        const dayBusy = mergeIntervals(busyMinutesForDay(busy, iso)).map(b => ({ start: Math.max(b.start, startHour * 60), end: Math.min(b.end, endHour * 60) })).filter(b => b.end > b.start);
        const busyHtml = dayBusy.map(b => `<div class="blk busy" style="top:${top(b.start)}px;height:${((b.end - b.start) / 60) * hh}px" title="Busy ${toTime(b.start)}–${toTime(b.end)}">${(b.end - b.start) / 60 * hh >= 16 ? "<span>Busy</span>" : ""}</div>`).join("");
        const freeHtml = allGaps[d]
          .map(x => {
            const h = ((x.endMinutes - x.startMinutes) / 60) * hh;
            const skipped = skip.has(`${iso}|${x.startMinutes}`);
            const label = skipped ? "Skipped" : `${x.start}–${x.end} · ${formatDuration(x.duration)}`;
            const tip = skipped ? `Skipped this week: ${x.start}–${x.end}` : `Free ${x.start}–${x.end} (${formatDuration(x.duration)}). Click to skip it this week.`;
            return `<div class="blk free${skipped ? " skipped" : ""}" data-g-gap="${iso}|${x.startMinutes}|${x.endMinutes}" tabindex="0" role="button" style="top:${top(x.startMinutes)}px;height:${h}px" title="${escapeAttr(tip)}" aria-label="${escapeAttr(tip)}">${h >= 14 ? `<span class="fl">${label}</span>` : ""}</div>`;
          })
          .join("");
        return `<div class="week-col${d === g.pickDay ? " is-picked" : ""}" data-day="${d}" aria-label="${DAY_LONG[d]}"><div class="week-col-track" style="height:${total}px">${busyHtml}${freeHtml}</div></div>`;
      })
      .join("");
    const heads = order
      .map(d => {
        const iso = planDayISOForWeekdayIndex(monday, d);
        const isToday = iso === ctx.todayISO();
        return `<div class="dh${isToday ? " today" : ""}${d === g.pickDay ? " is-picked" : ""}" data-day="${d}"><b>${DAY_SHORT[d]} ${Number(iso.slice(8, 10))}</b>${isToday ? "<span>Today</span>" : ""}</div>`;
      })
      .join("");
    grid.innerHTML = `
      <div class="calendar-week-head"><div class="week-corner" aria-hidden="true"></div>${heads}</div>
      <div class="calendar-week-grid">
        <div class="time-rail" style="height:${total}px">${labels.join("")}</div>
        <div class="week-columns-wrap" style="height:${total}px"><div class="week-hour-lines">${lines.join("")}</div><div class="week-columns">${cols}</div></div>
      </div>`;
    const strip = byId("gDayStrip");
    if (strip) {
      strip.innerHTML = order.map(d => `<button type="button" role="tab" class="chip${d === g.pickDay ? " active" : ""}${gaps[d].length ? " has-gaps" : ""}" aria-selected="${d === g.pickDay}" data-g-day="${d}">${DAY_SHORT[d]}</button>`).join("");
    }
  };

  let gapSheetFrom = null;
  const openGapSheet = el => {
    const sheet = byId("gGapSheet");
    if (!sheet) return;
    const [iso, start, end] = el.dataset.gGap.split("|");
    const s0 = Number(start);
    const e0 = Number(end);
    const skipped = el.classList.contains("skipped");
    sheet.dataset.gap = `${iso}|${s0}`;
    byId("gGapTitle").textContent = `${toTime(s0)}–${toTime(e0)} · ${formatDuration(e0 - s0)}`;
    byId("gGapNote").textContent = skipped ? "Skipped this week" : `${DAY_LONG[dayIdxOf(ctx.planMonday(), iso)] ?? ""}, free in your calendar`;
    byId("gGapAction").textContent = skipped ? "Undo" : "Don't plan here";
    sheet.hidden = false;
    gapSheetFrom = el.dataset.gGap;
    const card = sheet.offsetParent ?? sheet.parentElement;
    if (!window.matchMedia("(max-width: 640px)").matches && card) {
      const c = card.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      sheet.style.left = `${Math.max(8, Math.min(r.left - c.left, c.width - sheet.offsetWidth - 8))}px`;
      sheet.style.top = `${Math.min(r.top - c.top + 20, c.height - sheet.offsetHeight - 8)}px`;
    } else {
      sheet.style.left = "";
      sheet.style.top = "";
    }
    byId("gGapAction").focus();
  };
  const closeGapSheet = (restoreFocus = false) => {
    const sheet = byId("gGapSheet");
    if (!sheet || sheet.hidden) return;
    sheet.hidden = true;
    if (restoreFocus && gapSheetFrom) document.querySelector(`[data-g-gap="${gapSheetFrom}"]`)?.focus();
  };

  /** Signed out with no free time: the header says "Not connected" instead of "0m free" (Design 10b). */
  const headerOverride = () => {
    const p = profile();
    const connectShown = (isGoogle(p) && g.status !== "connected") || (!isGoogle(p) && !p.calendar.manualChosen && !p.gapsByDay.some(d => d.length));
    if (!connectShown) return null;
    const free = planProfile(p).gapsByDay.some(d => d.length);
    return free ? null : "Not connected";
  };

  const renderWriteBar = () => {
    const bar = byId("gWriteBar");
    if (!bar) return;
    const p = profile();
    const show = isGoogle(p);
    bar.hidden = !show;
    const legend = byId("legendBusy");
    if (legend) legend.hidden = !show;
    if (!show) return;
    const monday = ctx.planMonday();
    const days = writeDays(monday);
    const written = p.calendar.writtenIds.length > 0 && !!p.calendar.appCalendarId;
    if (g.status === "connected" && !g.auth.canWrite()) {
      // §1: without "calendars it creates", planning still works and the button asks for it again.
      bar.innerHTML = `<span class="gwrite-count muted" id="gWriteCount">To add these to your calendar, connect again and allow ‘calendars it creates’.</span><button type="button" class="btn primary" id="gAllowWriteBtn">Allow adding to Google Calendar</button>`;
      return;
    }
    const label = written ? "Update Google Calendar" : "Add to Google Calendar";
    let reason = "";
    let disabled = false;
    let count = "";
    if (!navigator.onLine) [disabled, reason] = [true, "You're offline."];
    else if (g.status !== "connected") [disabled, reason] = [true, g.status === "expired" ? "Reconnect to Google to write." : "Connect Google Calendar to write."];
    else if (!days.size) [disabled, reason] = [true, "This week is over. Past events are never written."];
    else if (g.writing) [disabled, reason] = [true, "Writing…"];
    else {
      const diff = pendingDiff(p, monday);
      if (diff) {
        const sum = changeSummary(diff);
        if (!sum.total && written) [disabled, count] = [true, "Calendar is up to date ✓"];
        else if (!written && sum.total && sum.total === diff.create.length) count = `${sum.total} new event${sum.total === 1 ? "" : "s"}`;
        else count = sum.text;
      }
    }
    bar.innerHTML = `<span class="gwrite-count muted" id="gWriteCount">${escapeHtml(reason || count)}</span><button type="button" class="btn primary" id="gWriteBtn"${disabled ? " disabled" : ""}>${g.writing ? "Writing…" : label}</button>`;
  };

  /** §6 notes under the preview; called by the preview with its extras. */
  const renderNotes = extras => {
    const box = byId("gNotes");
    if (!box) return;
    if (!extras) {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    const n = extras.notes;
    const rows = [];
    if (n.appMissing) rows.push(`<p class="g-danger">Your Easy Timetable calendar was deleted in Google. <button type="button" class="btn btn-sm" data-g-add-again>Add again</button></p>`);
    if (n.clashCount) rows.push(`<p><span class="g-danger">${n.clashCount} planned item${n.clashCount === 1 ? "" : "s"} clash${n.clashCount === 1 ? "es" : ""} with your calendar</span> <button type="button" class="btn btn-sm" data-g-move-clashing${profile().calendar.frozen ? "" : " disabled"}>Move clashing items</button></p>`);
    for (const pin of n.pins) {
      const d = DAY_SHORT[(new Date(`${pin.dayISO}T12:00:00`).getDay() + 6) % 7];
      rows.push(`<p class="muted">${d}: ${escapeHtml(pin.summary ?? "")} <span aria-hidden="true">📌</span> moved by you in Google</p>`);
    }
    if (n.deleted.length) rows.push(`<p class="muted">${n.deleted.length} item${n.deleted.length === 1 ? "" : "s"} deleted in Google, so ${n.deleted.length === 1 ? "it isn't" : "they aren't"} put back · <button type="button" class="link-btn" data-g-restore>Restore</button></p>`);
    for (const gr of n.grew) rows.push(`<p class="muted">${formatDuration(gr.minutes)} more free time on ${DAY_SHORT[gr.dayIdx]} · <button type="button" class="link-btn" data-g-use-it>Use it</button></p>`);
    box.innerHTML = rows.join("");
    box.hidden = !rows.length;
  };

  /** Step 1: the connect card, the Google view, or the drawing tool. */
  const renderStep1 = () => {
    const p = profile();
    const google = isGoogle(p);
    const connected = g.status === "connected";
    const showConnect = (google && !connected) || (!google && !p.calendar.manualChosen && !p.gapsByDay.some(d => d.length));
    const card = byId("connectCard");
    const gview = byId("googleStep1");
    const manual = byId("manualStep1");
    if (card) card.hidden = !showConnect;
    if (gview) gview.hidden = !(google && connected);
    if (manual) manual.hidden = showConnect || google;
    if (showConnect) renderConnectCard();
    if (google && connected) {
      renderSettings();
      renderGoogleWeek();
    }
  };

  const render = () => {
    renderHeader();
    renderStep1();
    renderWriteBar();
  };

  /* ---------- events ---------- */
  const updateSettings = fn => {
    const p = profile();
    const next = { ...p.calendar.settings };
    fn(next);
    if (next.window.end - next.window.start < 30 || (next.weekendOwnWindow && next.weekendWindow.end - next.weekendWindow.start < 30)) {
      ctx.showToast("The end has to be at least 30 minutes after the start.");
      renderSettings();
      return;
    }
    p.calendar.settings = next;
    ctx.saveApp();
    ctx.refresh();
  };

  const bind = () => {
    byId("connectGoogleBtn")?.addEventListener("click", () => void connect());
    byId("drawByHandBtn")?.addEventListener("click", () => useSource("manual"));
    byId("gRefreshBtn")?.addEventListener("click", () => void sync());
    byId("gSettingsBtn")?.addEventListener("click", () => {
      ctx.setActiveStep(1);
      byId("gSettings")?.scrollIntoView({ behavior: ctx.scrollBehavior(), block: "start" });
    });
    const dlg = byId("disconnectDialog");
    byId("gDisconnectBtn")?.addEventListener("click", () => {
      try {
        dlg.showModal();
      } catch {
        /* no dialog support */
      }
    });
    byId("disconnectCancel")?.addEventListener("click", () => dlg.close());
    byId("disconnectConfirm")?.addEventListener("click", () => {
      const deleteCalendar = !!byId("disconnectDelete")?.checked;
      dlg.close();
      void disconnect({ deleteCalendar });
    });
    byId("remindToggle")?.addEventListener("change", e => {
      profile().calendar.remind = e.target.checked;
      ctx.saveApp();
      ctx.refresh();
    });
    byId("gWeekGrid")?.addEventListener("keydown", e => {
      const gapEl = e.target.closest("[data-g-gap]");
      if (gapEl && (e.key === "Enter" || e.key === " ")) {
        e.preventDefault();
        openGapSheet(gapEl);
      }
    });
    document.addEventListener("keydown", e => {
      if (e.key === "Escape" && !byId("gGapSheet")?.hidden) closeGapSheet(true);
    });
    document.addEventListener("click", event => {
      const t = event.target;
      if (t.closest("#gWriteBtn")) return void write();
      if (t.closest("#gAllowWriteBtn")) return void allowWrite();
      const gapEl = t.closest("[data-g-gap]");
      if (gapEl) return openGapSheet(gapEl);
      if (t.closest("#gGapClose")) return closeGapSheet();
      if (t.closest("#gGapAction")) {
        const [iso, start] = (byId("gGapSheet").dataset.gap ?? "").split("|");
        closeGapSheet();
        return toggleSkip(iso, Number(start));
      }
      if (t.closest("[data-g-refresh]")) return void sync();
      if (t.closest("[data-g-reconnect]")) return void reconnect();
      if (t.closest("[data-g-add-again]")) return void write();
      if (t.closest("[data-g-move-clashing]")) return moveClashing();
      if (t.closest("[data-g-restore]")) return restoreDeleted();
      if (t.closest("[data-g-use-it]")) return useMoreTime();
      const day = t.closest("[data-g-day]");
      if (day) {
        g.pickDay = Number(day.dataset.gDay);
        renderGoogleWeek();
        byId("gDayStrip")?.querySelector(".chip.active")?.focus();
        return;
      }
      const mg = t.closest("[data-g-mingap]");
      if (mg) return updateSettings(s => (s.minGap = Number(mg.dataset.gMingap)));
      const rm = t.closest("[data-g-room]");
      if (rm) return updateSettings(s => (s.room = Number(rm.dataset.gRoom)));
    });
    document.addEventListener("change", event => {
      const t = event.target;
      if (t.matches("[data-g-busy]")) {
        const p = profile();
        const set = new Set(p.calendar.busyCalendarIds);
        if (t.checked) set.add(t.dataset.gBusy);
        else set.delete(t.dataset.gBusy);
        p.calendar.busyCalendarIds = [...set];
        ctx.saveApp();
        void sync();
        renderSettings();
        return;
      }
      if (t.matches("[data-g-window]")) return updateSettings(s => (s.window = { ...s.window, [t.dataset.gWindow]: Number(t.value) }));
      if (t.matches("[data-g-wwindow]")) return updateSettings(s => (s.weekendWindow = { ...s.weekendWindow, [t.dataset.gWwindow]: Number(t.value) }));
      if (t.matches("[data-g-weekend]")) return updateSettings(s => (s.weekendOwnWindow = t.checked));
    });
  };

  const reconnect = async () => {
    g.connectMsg = null;
    try {
      await setupClients();
      await g.auth.getToken({ interactive: true });
      await afterSignIn();
    } catch (e) {
      g.status = isGoogle() ? "expired" : "signed-out";
      g.connectMsg = connectMessage(e);
      ctx.showToast(connectMessage(e).text);
      render();
    }
  };

  const onWeekChange = () => {
    g.pickDay = null;
    if (g.status === "connected") void sync({ quiet: true });
  };

  return {
    isGoogle,
    onTaskEdited,
    pinnedMinutesFor,
    headerOverride,
    available,
    planProfile,
    previewExtras,
    renderNotes,
    render,
    init,
    bind,
    useSource,
    onWeekChange,
    sync,
    status: () => g.status,
  };
}
