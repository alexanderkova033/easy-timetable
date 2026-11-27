/**
 * Google Calendar busy events → the app's free-time gaps. Pure: no network, no DOM.
 *
 * Rules:
 * - Only events that really block time count: not cancelled, not marked "free" (transparency: transparent),
 *   not declined by the owner.
 * - All-day events (birthdays, holidays, "working from home") don't block by default; `allDayBlocks` makes them block.
 * - Free time is the day window (e.g. 08:00–22:00) minus busy time, with edges rounded inward to 5 minutes
 *   and gaps shorter than `minGap` dropped. Events crossing midnight are clipped to each day.
 * - All times are the browser's local time, which is what the week grid shows.
 */
import { toTime } from "../shared/time.js";
import { planDayISOForWeekdayIndex } from "../week-plan/plan-week.js";

const STEP = 5;
export const DEFAULT_WINDOW = Object.freeze({ start: 8 * 60, end: 22 * 60 });
export const DEFAULT_MIN_GAP = 15;

/**
 * One Google Calendar event (API v3 shape) → { startMs, endMs, allDay } or null when it doesn't block time.
 * @param {object} ev
 */
export function normalizeGoogleEvent(ev) {
  if (!ev || ev.status === "cancelled" || ev.transparency === "transparent") return null;
  const me = Array.isArray(ev.attendees) ? ev.attendees.find((a) => a?.self) : null;
  if (me?.responseStatus === "declined") return null;
  if (ev.start?.date && ev.end?.date) {
    const startMs = localMidnightMs(ev.start.date);
    const endMs = localMidnightMs(ev.end.date); // Google's all-day end date is exclusive
    if (startMs == null || endMs == null || endMs <= startMs) return null;
    return { startMs, endMs, allDay: true };
  }
  const startMs = Date.parse(ev.start?.dateTime ?? "");
  const endMs = Date.parse(ev.end?.dateTime ?? "");
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  return { startMs, endMs, allDay: false };
}

function localMidnightMs(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso ?? ""));
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
}

/** Busy intervals of one local day, in minutes from that day's midnight, clipped to 0..1440. */
export function busyMinutesForDay(busy, dayISO, { allDayBlocks = false } = {}) {
  const dayStart = localMidnightMs(dayISO);
  if (dayStart == null) return [];
  const [y, m, d] = dayISO.split("-").map(Number);
  const dayEnd = new Date(y, m - 1, d + 1).getTime(); // DST-safe: not dayStart + 24h
  // Wall-clock minutes, so 13:00 is 780 even on a 23- or 25-hour daylight-saving day.
  const clock = (ms) => { const t = new Date(ms); return t.getHours() * 60 + t.getMinutes() + t.getSeconds() / 60; };
  const out = [];
  for (const b of busy) {
    if (!b || (b.allDay && !allDayBlocks)) continue;
    if (b.endMs <= dayStart || b.startMs >= dayEnd) continue;
    const start = b.startMs <= dayStart ? 0 : clock(b.startMs);
    const end = b.endMs >= dayEnd ? 1440 : clock(b.endMs);
    if (end > start) out.push({ start, end });
  }
  return out;
}

/** Merges overlapping or touching intervals. */
export function mergeIntervals(list) {
  const sorted = [...list].sort((a, b) => a.start - b.start);
  const out = [];
  for (const iv of sorted) {
    const last = out[out.length - 1];
    if (last && iv.start <= last.end) last.end = Math.max(last.end, iv.end);
    else out.push({ ...iv });
  }
  return out;
}

/**
 * Free gaps of one day, in the app's gap shape.
 * @returns {Array<{ id: string, startMinutes: number, endMinutes: number, start: string, end: string, duration: number, source: "calendar" }>}
 */
export function freeGapsForDay(busy, dayISO, { window = DEFAULT_WINDOW, minGap = DEFAULT_MIN_GAP, allDayBlocks = false } = {}) {
  const blocked = mergeIntervals(busyMinutesForDay(busy, dayISO, { allDayBlocks }));
  const gaps = [];
  let cursor = window.start;
  const push = (from, to) => {
    const s = Math.ceil(from / STEP) * STEP;
    const e = Math.floor(to / STEP) * STEP;
    if (e - s >= minGap) {
      gaps.push({ id: `cal-${dayISO}-${s}`, startMinutes: s, endMinutes: e, start: toTime(s), end: toTime(e), duration: e - s, source: "calendar" });
    }
  };
  for (const b of blocked) {
    if (b.end <= cursor) continue;
    if (b.start >= window.end) break;
    if (b.start > cursor) push(cursor, Math.min(b.start, window.end));
    cursor = Math.max(cursor, b.end);
  }
  if (cursor < window.end) push(cursor, window.end);
  return gaps;
}

/**
 * A whole plan week: Google events → gapsByDay (index 0 = Monday), ready for computeWeekPreviews.
 * @param {Array<object>} googleEvents   raw events from every calendar that counts as busy
 * @param {string} planMondayISO
 * @param {{ window?: {start:number,end:number}, minGap?: number, allDayBlocks?: boolean }} [opts]
 */
export function weekGapsFromEvents(googleEvents, planMondayISO, opts = {}) {
  return weekGapsFromBusy(googleEvents.map(normalizeGoogleEvent).filter(Boolean), planMondayISO, opts);
}

/**
 * Same, from busy intervals already resolved, such as the Free/Busy API's (google-api.js busyTimes()).
 * Free/Busy already leaves out "free" and declined events.
 */
export function weekGapsFromBusy(busy, planMondayISO, opts = {}) {
  return Array.from({ length: 7 }, (_, dayIdx) => freeGapsForDay(busy, planDayISOForWeekdayIndex(planMondayISO, dayIdx), opts));
}
