/** Named days and weeks ("Outdoors day", "Make-something week"). A theme is a name plus tags. Pure. */
import { normalizeTags } from "./activity-pool.js";

const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** @returns {null | { name: string, tags: string[] }} */
export function normalizeTheme(raw) {
  if (!raw || typeof raw !== "object") return null;
  const name = String(raw.name ?? "").trim().slice(0, 60);
  const tags = normalizeTags(raw.tags);
  if (!name && !tags.length) return null;
  return { name: name || tags.join(" + "), tags };
}

function normalizeThemeMap(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw)) {
    if (!ISO.test(k)) continue;
    const t = normalizeTheme(v);
    if (t) out[k] = t;
  }
  return out;
}

/** Stored per timetable: day themes keyed by date, week themes keyed by that week's Monday. */
export function normalizeThemes(raw) {
  return { days: normalizeThemeMap(raw?.days), weeks: normalizeThemeMap(raw?.weeks) };
}

/** A day's theme beats its week's theme. */
export function themeForDay(themes, dayISO, weekMondayISO) {
  return themes?.days?.[dayISO] ?? (weekMondayISO ? themes?.weeks?.[weekMondayISO] : null) ?? null;
}

/**
 * Pool items a surprise may come from under this theme.
 * No theme, or a theme with only a name → the whole pool. A theme with tags → only items sharing a tag;
 * if none do, nothing (an off-theme surprise would break the point of naming the day).
 */
export function poolForTheme(pool, theme) {
  if (!theme || !theme.tags?.length) return pool;
  const want = new Set(theme.tags);
  return pool.filter((p) => p.tags.some((t) => want.has(t)));
}

export function setDayTheme(themes, dayISO, theme) {
  const next = normalizeThemes(themes);
  const t = normalizeTheme(theme);
  if (t) next.days[dayISO] = t;
  else delete next.days[dayISO];
  return next;
}

export function setWeekTheme(themes, weekMondayISO, theme) {
  const next = normalizeThemes(themes);
  const t = normalizeTheme(theme);
  if (t) next.weeks[weekMondayISO] = t;
  else delete next.weeks[weekMondayISO];
  return next;
}
