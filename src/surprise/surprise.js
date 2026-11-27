/**
 * Surprises: one activity from the pool, placed by the app into free time left after real tasks.
 *
 * Rules (HQ status.md): drawn once per day and stored, so editing the week doesn't reshuffle it; never
 * displaces a task or eats the end-of-day buffer; at most one per day; reroll and dismiss per day.
 * The stored record only says WHICH activity a day has; WHERE it sits is recomputed from current free time.
 * A stored pick is replaced only when it stops being valid: deleted from the pool, off the day's theme,
 * or no longer fitting anywhere.
 *
 * Record shape, per timetable: surprisesByDay[dayISO] = { itemId: string | null, roll: number, dismissed?: true, prevId?: string }
 */
import { applyReserve } from "../week-plan/preview-plan.js";
import { toTime } from "../shared/time.js";
import { poolForTheme, themeForDay } from "./themes.js";

const MIN_SEGMENT = 5;
const STEP = 5;
const KEEP_PAST_DAYS = 28;
const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** Free time left in a day: gaps (minus the end-of-day buffer when it's on) minus placed tasks. */
export function freeSegmentsAfterPlan(gaps, scheduled, keepBuffer) {
  let free = applyReserve(gaps, keepBuffer).segments.map((s) => ({ start: s.start, end: s.end }));
  for (const t of scheduled ?? []) {
    const next = [];
    for (const s of free) {
      if (t.endMinutes <= s.start || t.startMinutes >= s.end) { next.push(s); continue; }
      if (t.startMinutes - s.start >= MIN_SEGMENT) next.push({ start: s.start, end: t.startMinutes });
      if (s.end - t.endMinutes >= MIN_SEGMENT) next.push({ start: t.endMinutes, end: s.end });
    }
    free = next;
  }
  return free.filter((s) => s.end - s.start >= MIN_SEGMENT).sort((a, b) => a.start - b.start);
}

/** Deterministic RNG from a string key (FNV-1a hash into mulberry32), so a day's pick is stable. */
export function seededRng(key) {
  let h = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Where an activity goes: the longest free segment it fits in, centred on the 5-minute grid,
 * at its middle length (shortened down to its minimum if the segment is tight).
 * @returns {null | { startMinutes: number, endMinutes: number, start: string, end: string, duration: number }}
 */
export function placeActivity(item, freeSegments) {
  const fits = freeSegments.filter((s) => s.end - s.start >= item.min);
  if (!fits.length) return null;
  const seg = fits.reduce((best, s) => (s.end - s.start > best.end - best.start ? s : best));
  const len = seg.end - seg.start;
  const preferred = Math.round((item.min + item.max) / 2 / STEP) * STEP;
  const duration = Math.max(item.min, Math.min(preferred, item.max, Math.floor(len / STEP) * STEP));
  const startMinutes = seg.start + Math.floor((len - duration) / 2 / STEP) * STEP;
  const endMinutes = startMinutes + duration;
  return { startMinutes, endMinutes, start: toTime(startMinutes), end: toTime(endMinutes), duration };
}

/** Picks one candidate that fits, avoiding excludeId when anything else fits. */
export function drawSurprise({ candidates, freeSegments, seedKey, excludeId = null }) {
  const fitting = candidates.filter((c) => placeActivity(c, freeSegments));
  const pool = fitting.length > 1 && excludeId ? fitting.filter((c) => c.id !== excludeId) : fitting;
  if (!pool.length) return null;
  const sorted = [...pool].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)); // order-independent
  return sorted[Math.floor(seededRng(seedKey)() * sorted.length)];
}

function isoOK(s) {
  return typeof s === "string" && ISO.test(s);
}

export function normalizeSurpriseRecord(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [day, v] of Object.entries(raw)) {
    if (!isoOK(day) || !v || typeof v !== "object") continue;
    const e = { itemId: typeof v.itemId === "string" && v.itemId ? v.itemId : null, roll: Number.isInteger(v.roll) && v.roll >= 0 ? v.roll : 0 };
    if (v.dismissed === true) e.dismissed = true;
    if (typeof v.prevId === "string" && v.prevId) e.prevId = v.prevId;
    out[day] = e;
  }
  return out;
}

function addDaysISO(iso, n) {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(y, m - 1, d + n);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

/** Drops entries more than four weeks old so the saved record doesn't grow forever. */
export function pruneSurpriseRecord(record, todayISO) {
  const cutoff = addDaysISO(todayISO, -KEEP_PAST_DAYS);
  const out = {};
  for (const [day, e] of Object.entries(record)) if (day >= cutoff) out[day] = e;
  return out;
}

/**
 * Makes sure every day from today on has a valid surprise (or a stored "nothing fits").
 * Past days and dismissed days are left alone.
 * @param {object} p
 * @param {Record<string, object>} p.record       surprisesByDay
 * @param {Array<{ dayISO: string, freeSegments: Array }>} p.days
 * @param {Array} p.pool
 * @param {{ days: object, weeks: object }} p.themes
 * @param {string} p.weekMondayISO
 * @param {string} p.todayISO
 * @param {string} p.seed                      per timetable (e.g. its id), so two timetables differ
 * @returns {{ record: Record<string, object>, changed: boolean }}
 */
export function ensureSurprises({ record, days, pool, themes, weekMondayISO, todayISO, seed }) {
  const next = { ...record };
  let changed = false;
  for (const { dayISO, freeSegments } of days) {
    if (!isoOK(dayISO) || dayISO < todayISO) continue;
    const entry = next[dayISO] ?? { itemId: null, roll: 0 };
    if (entry.dismissed) continue;
    const candidates = poolForTheme(pool, themeForDay(themes, dayISO, weekMondayISO));
    const current = entry.itemId ? candidates.find((c) => c.id === entry.itemId) : null;
    if (current && placeActivity(current, freeSegments)) continue;
    const pick = drawSurprise({ candidates, freeSegments, seedKey: `${seed}|${dayISO}|${entry.roll}`, excludeId: entry.prevId ?? null });
    const updated = { itemId: pick ? pick.id : null, roll: entry.roll };
    if (entry.prevId) updated.prevId = entry.prevId;
    const before = next[dayISO];
    if (!before || before.itemId !== updated.itemId) {
      next[dayISO] = updated;
      changed = true;
    }
  }
  return { record: next, changed };
}

/** Reroll: forget the day's pick and draw again with a new seed, avoiding the one just shown. */
export function rerollSurprise(record, dayISO) {
  const e = record[dayISO] ?? { itemId: null, roll: 0 };
  const next = { itemId: null, roll: e.roll + 1 };
  if (e.itemId) next.prevId = e.itemId;
  return { ...record, [dayISO]: next };
}

/** Dismiss: no surprise on this day until it's brought back. */
export function dismissSurprise(record, dayISO) {
  const e = record[dayISO] ?? { itemId: null, roll: 0 };
  return { ...record, [dayISO]: { itemId: null, roll: e.roll, dismissed: true } };
}

/** Undo a dismiss: the day draws again on the next ensure. */
export function restoreSurprise(record, dayISO) {
  const e = record[dayISO];
  if (!e?.dismissed) return record;
  return { ...record, [dayISO]: { itemId: null, roll: e.roll + 1 } };
}

/**
 * What to draw in a day's column. Returns the block, or why there isn't one.
 * @returns {{ block: null | object, reason: "off" | "dismissed" | "empty-pool" | "no-match" | "no-room" | null }}
 */
export function surpriseForDay({ enabled, record, dayISO, pool, themes, weekMondayISO, freeSegments }) {
  if (!enabled) return { block: null, reason: "off" };
  const entry = record[dayISO];
  if (entry?.dismissed) return { block: null, reason: "dismissed" };
  if (!pool.length) return { block: null, reason: "empty-pool" };
  const theme = themeForDay(themes, dayISO, weekMondayISO);
  const candidates = poolForTheme(pool, theme);
  if (!candidates.length) return { block: null, reason: "no-match" };
  const item = entry?.itemId ? candidates.find((c) => c.id === entry.itemId) : null;
  const at = item ? placeActivity(item, freeSegments) : null;
  if (!item || !at) return { block: null, reason: "no-room" };
  return {
    block: { itemId: item.id, name: item.name, tags: item.tags, theme: theme?.name ?? null, ...at },
    reason: null,
  };
}
