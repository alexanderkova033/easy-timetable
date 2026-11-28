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

function payload({ id, summary, description, dayISO, startMinutes, endMinutes, timeZone, transparent, colorId, kind, key, remindMinutes = null }) {
  const start = `${dayISO}T${hhmm(startMinutes)}`;
  const end = `${dayISO}T${hhmm(endMinutes)}`;
  return {
    id,
    summary,
    description,
    start: { dateTime: start, timeZone },
    end: { dateTime: end, timeZone },
    transparency: transparent ? "transparent" : "opaque",
    colorId,
    reminders: { useDefault: false, overrides: remindMinutes ? [{ method: "popup", minutes: remindMinutes }] : [] },
    // wStart / wEnd / wTitle record what we wrote, so a later read can tell whether the owner moved or
    // renamed the event in Google (calendar.md §6). They travel with the event, so this works on any device.
    extendedProperties: { private: { [MARKER]: "1", kind, key, wStart: start, wEnd: end, wTitle: summary } },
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
 * @param {(taskId) => string} [p.amountText]    "3h a week" for a task id, for session descriptions
 * @param {number | null} [p.remindMinutes]       a popup reminder this many minutes before each task (the
 *   "Remind me 10 min before tasks" setting, off by default); surprises never get one
 * @returns {Array<object>} event payloads
 */
export function eventsForWeek({ timetableId, planMondayISO, orderedDayIndices, previewsByDay, surprisesByDay = null, timeZone, fromISO = null, amountText = null, remindMinutes = null }) {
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
        // length.md: "Session 2 of 4 · 3 h a week · Easy Timetable" for weekly-amount tasks.
        description: t.sessionCount
          ? [`Session ${t.sessionIndex} of ${t.sessionCount}`, amountText?.(t.taskId), "Easy Timetable"].filter(Boolean).join(" · ")
          : "Planned by Easy Timetable.",
        startMinutes: t.startMinutes, endMinutes: t.endMinutes, transparent: false, colorId: COLOR_TASK, remindMinutes,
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

/** Popup reminders as a comparable string (Google may leave out an empty overrides list). */
const reminderKey = (e) => JSON.stringify((e.reminders?.overrides ?? []).map((o) => [o.method, o.minutes]));

const SAME_FIELDS = (a, b) =>
  reminderKey(a) === reminderKey(b) &&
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

function minutesOf(dt) {
  const m = /T(\d{2}):(\d{2})/.exec(String(dt ?? ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/**
 * What the owner changed in Google since we wrote (calendar.md §6).
 * - moved: start or end differs from what we wrote → pinned: the plan keeps the owner's time and never rewrites it.
 * - renamed: the title differs → Google's title is kept.
 * - deleted: an event we wrote (writtenIds) is gone → counts as removed, never put back.
 * @param {Array<object>} existing         our calendar's live events (listOurEvents)
 * @param {{ writtenIds?: Iterable<string> }} [opts]   ids we wrote and haven't removed ourselves (kept by the caller)
 */
export function ownerChanges(existing, { writtenIds = [] } = {}) {
  const ours = existing.filter((e) => e?.extendedProperties?.private?.[MARKER] === "1" && e.status !== "cancelled");
  const moved = [];
  const renamed = [];
  for (const e of ours) {
    const p = e.extendedProperties.private;
    const start = wallClock(e.start?.dateTime);
    const end = wallClock(e.end?.dateTime);
    if (p.wStart && p.wEnd && (start !== p.wStart || end !== p.wEnd)) {
      moved.push({ id: e.id, kind: p.kind, key: p.key, dayISO: start.slice(0, 10), startMinutes: minutesOf(start), endMinutes: minutesOf(end), summary: e.summary });
    }
    if (p.wTitle != null && e.summary !== p.wTitle) renamed.push({ id: e.id, title: e.summary });
  }
  const live = new Set(ours.map((e) => e.id));
  const deleted = [...writtenIds].filter((id) => !live.has(id));
  return { moved, renamed, deleted };
}

/**
 * What to send so the calendar matches the plan, for the days being written.
 * Only events carrying our marker are ever updated or deleted; the owner's own events are never touched,
 * even inside the "Easy Timetable" calendar. With `changes` from ownerChanges(): moved (pinned) events are
 * left exactly as they are, deleted ones aren't created again, and renamed ones keep Google's title.
 * @param {Array<object>} existing   events currently in the Easy Timetable calendar for those days
 * @param {Array<object>} desired    from eventsForWeek
 * @param {Set<string>} [days]       ISO days being written; ours on other days are left alone
 * @param {ReturnType<typeof ownerChanges>} [changes]
 * @returns {{ create: object[], update: object[], remove: object[], unchanged: number, pinned: number, skippedDeleted: number }}
 */
export function diffEvents(existing, desired, days = null, changes = null) {
  const ours = existing.filter((e) => e?.extendedProperties?.private?.[MARKER] === "1" && e.status !== "cancelled");
  const byId = new Map(ours.map((e) => [e.id, e]));
  const pinnedIds = new Set((changes?.moved ?? []).map((m) => m.id));
  const deletedIds = new Set(changes?.deleted ?? []);
  const renamedTo = new Map((changes?.renamed ?? []).map((r) => [r.id, r.title]));
  const create = [];
  const update = [];
  let unchanged = 0;
  let pinned = 0;
  let skippedDeleted = 0;
  for (const p of pinnedIds) if (byId.delete(p)) pinned += 1;
  for (const d0 of desired) {
    if (pinnedIds.has(d0.id)) continue;
    if (deletedIds.has(d0.id)) { skippedDeleted += 1; continue; }
    const d = renamedTo.has(d0.id) ? { ...d0, summary: renamedTo.get(d0.id) } : d0;
    const cur = byId.get(d.id);
    if (!cur) { create.push(d); continue; }
    byId.delete(d.id);
    const curNorm = { ...cur, start: { dateTime: wallClock(cur.start?.dateTime) }, end: { dateTime: wallClock(cur.end?.dateTime) } };
    if (SAME_FIELDS(curNorm, d)) unchanged += 1;
    else update.push(d);
  }
  const remove = [...byId.values()].filter((e) => !days || days.has(wallClock(e.start?.dateTime).slice(0, 10) || e.start?.date));
  return { create, update, remove, unchanged, pinned, skippedDeleted };
}
