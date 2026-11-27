/**
 * The week plan → Google Calendar events for the separate "Easy Timetable" calendar, and the diff
 * against what's already there. Pure: the API wrapper sends the result.
 *
 * Every event gets a deterministic id from (timetable, day, kind, what), so writing the same week again
 * updates events instead of duplicating them, and a rerolled surprise replaces the day's old one.
 * Tasks are busy time; surprises are marked free (transparency: transparent), since they're suggestions.
 * Times are written as local wall-clock time plus the browser's time zone, so no offset maths is needed.
 */
import { planDayISOForWeekdayIndex } from "../week-plan/plan-week.js";

export const MARKER = "easyTimetable";
/** Google Calendar event colour ids: 9 = Blueberry (tasks), 5 = Banana (surprises). */
export const COLOR_TASK = "9";
export const COLOR_SURPRISE = "5";

const BASE32HEX = "0123456789abcdefghijklmnopqrstuv";

/** A Google-valid event id (base32hex, 5–1024 chars) from any string: two FNV-1a passes → 26 chars. */
export function eventIdFor(key) {
  let out = "et";
  for (const seed of [2166136261, 3735928559]) {
    let h = seed >>> 0;
    for (let i = 0; i < key.length; i += 1) {
      h ^= key.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    for (let i = 0; i < 12; i += 1) {
      out += BASE32HEX[h & 31];
      h = (Math.imul(h, 2654435761) >>> 0) ^ (h >>> 5);
    }
  }
  return out;
}

function hhmm(minutes) {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}:00`;
}

function payload({ id, summary, description, dayISO, startMinutes, endMinutes, timeZone, transparent, colorId, kind, key }) {
  return {
    id,
    summary,
    description,
    start: { dateTime: `${dayISO}T${hhmm(startMinutes)}`, timeZone },
    end: { dateTime: `${dayISO}T${hhmm(endMinutes)}`, timeZone },
    transparency: transparent ? "transparent" : "opaque",
    colorId,
    reminders: { useDefault: false, overrides: [] },
    extendedProperties: { private: { [MARKER]: "1", kind, key } },
  };
}

/**
 * @param {object} p
 * @param {string} p.timetableId                 the profile id (keeps two timetables' events apart)
 * @param {string} p.planMondayISO
 * @param {number[]} p.orderedDayIndices
 * @param {Map<number, object|null>} p.previewsByDay   from computeWeekPreviews
 * @param {Map<number, { block: object|null }>} [p.surprisesByDay]   from computeWeekSurprises
 * @param {string} p.timeZone                    e.g. Intl.DateTimeFormat().resolvedOptions().timeZone
 * @param {string} [p.fromISO]                   skip days before this (don't rewrite the past)
 * @returns {Array<object>} event payloads
 */
export function eventsForWeek({ timetableId, planMondayISO, orderedDayIndices, previewsByDay, surprisesByDay = null, timeZone, fromISO = null }) {
  const events = [];
  for (const dayIdx of orderedDayIndices) {
    const dayISO = planDayISOForWeekdayIndex(planMondayISO, dayIdx);
    if (fromISO && dayISO < fromISO) continue;
    const seen = new Map();
    for (const t of previewsByDay.get(dayIdx)?.scheduled ?? []) {
      const n = (seen.get(t.taskId) ?? 0) + 1;
      seen.set(t.taskId, n);
      const key = `${timetableId}|${dayISO}|task|${t.taskId}|${n}`;
      events.push(payload({
        id: eventIdFor(key), key, kind: "task", dayISO, timeZone,
        summary: t.taskName,
        description: "Planned by Easy Timetable.",
        startMinutes: t.startMinutes, endMinutes: t.endMinutes, transparent: false, colorId: COLOR_TASK,
      }));
    }
    const s = surprisesByDay?.get(dayIdx)?.block;
    if (s) {
      const key = `${timetableId}|${dayISO}|surprise`;
      events.push(payload({
        id: eventIdFor(key), key, kind: "surprise", dayISO, timeZone,
        summary: `✦ ${s.name}`,
        description: `A suggestion from your ideas${s.theme ? ` · ${s.theme}` : ""}. Skip it if you like.`,
        startMinutes: s.startMinutes, endMinutes: s.endMinutes, transparent: true, colorId: COLOR_SURPRISE,
      }));
    }
  }
  return events;
}

const SAME_FIELDS = (a, b) =>
  a.summary === b.summary &&
  a.description === b.description &&
  a.start?.dateTime === b.start?.dateTime &&
  a.end?.dateTime === b.end?.dateTime &&
  a.transparency === b.transparency &&
  a.colorId === b.colorId;

/** Same wall-clock time? Google returns dateTime with an offset ("…T09:00:00+01:00"); we write it without. */
function wallClock(dt) {
  return String(dt ?? "").slice(0, 19);
}

/**
 * What to send so the calendar matches the plan, for the days being written.
 * Only events carrying our marker are ever updated or deleted; the owner's own events are never touched,
 * even inside the "Easy Timetable" calendar.
 * @param {Array<object>} existing   events currently in the Easy Timetable calendar for those days
 * @param {Array<object>} desired    from eventsForWeek
 * @param {Set<string>} [days]       ISO days being written; ours on other days are left alone
 * @returns {{ create: object[], update: object[], remove: object[], unchanged: number }}
 */
export function diffEvents(existing, desired, days = null) {
  const ours = existing.filter((e) => e?.extendedProperties?.private?.[MARKER] === "1" && e.status !== "cancelled");
  const byId = new Map(ours.map((e) => [e.id, e]));
  const create = [];
  const update = [];
  let unchanged = 0;
  for (const d of desired) {
    const cur = byId.get(d.id);
    if (!cur) { create.push(d); continue; }
    byId.delete(d.id);
    const curNorm = { ...cur, start: { dateTime: wallClock(cur.start?.dateTime) }, end: { dateTime: wallClock(cur.end?.dateTime) } };
    if (SAME_FIELDS(curNorm, d)) unchanged += 1;
    else update.push(d);
  }
  const remove = [...byId.values()].filter((e) => !days || days.has(wallClock(e.start?.dateTime).slice(0, 10) || e.start?.date));
  return { create, update, remove, unchanged };
}
