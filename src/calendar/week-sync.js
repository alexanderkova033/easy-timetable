/**
 * Between Google and the planner: what the app plans with for a Google-sourced week, and what the
 * owner changed in Google since we wrote (design/calendar.md §4 and §6). Pure: no network, no DOM.
 * The rules themselves (free time from busy, the diff, ownerChanges) live in free-from-busy.js and
 * plan-to-events.js; this file only combines them.
 */
import { weekGapsFromBusy, gapOptionsFrom, busyMinutesForDay, mergeIntervals } from "./free-from-busy.js";
import { eventIdFor } from "./plan-to-events.js";
import { planDayISOForWeekdayIndex } from "../week-plan/plan-week.js";
import { toTime } from "../shared/time.js";

/** The plan week's free time from busy times, with the timetable's settings. */
export function googleWeekGaps({ busy, mondayISO, settings }) {
  return weekGapsFromBusy(busy ?? [], mondayISO, gapOptionsFrom(settings));
}

const freeMinutes = gaps => gaps.reduce((s, g) => s + (g.endMinutes - g.startMinutes), 0);

/**
 * After a write the week keeps the free time it was written with, so a change in Google never
 * reshuffles it by itself (§6: "the app never reshuffles the week by itself"). Before any write,
 * or for another week, the current free time is used.
 */
export function planningGaps({ current, frozen, mondayISO }) {
  return frozen && frozen.mondayISO === mondayISO ? frozen.gapsByDay : current;
}

/** Per day, the overlap of two gap lists (the frozen week and Google's current free time). */
export function intersectGaps(a, b, mondayISO) {
  return a.map((dayA, dayIdx) => {
    const out = [];
    for (const x of dayA) {
      for (const y of b[dayIdx] ?? []) {
        const s = Math.max(x.startMinutes, y.startMinutes);
        const e = Math.min(x.endMinutes, y.endMinutes);
        if (e - s >= 5) {
          const dayISO = mondayISO ? planDayISOForWeekdayIndex(mondayISO, dayIdx) : String(dayIdx);
          out.push({ id: `cal-${dayISO}-${s}`, startMinutes: s, endMinutes: e, start: toTime(s), end: toTime(e), duration: e - s, source: "calendar" });
        }
      }
    }
    return out;
  });
}

/**
 * Free time that grew since the week was written (an event was cancelled): per day, how many more
 * free minutes Google shows now than the frozen week has. Only days from `fromDayIdx` on, 15 min or more.
 * @returns {Array<{ dayIdx: number, minutes: number }>}
 */
export function freeTimeGrew({ current, frozen, fromDayIdx = 0 }) {
  if (!frozen) return [];
  const out = [];
  for (let d = fromDayIdx; d < 7; d += 1) {
    const more = freeMinutes(current[d] ?? []) - freeMinutes(frozen.gapsByDay[d] ?? []);
    if (more >= 15) out.push({ dayIdx: d, minutes: more });
  }
  return out;
}

/** The event id eventsForWeek() gives a task session (the n-th of that task on that day) or a day's surprise. */
export const sessionEventId = (timetableId, dayISO, taskId, n = 1) => eventIdFor(`${timetableId}|${dayISO}|task|${taskId}|${n}`);
export const surpriseEventId = (timetableId, dayISO) => eventIdFor(`${timetableId}|${dayISO}|surprise`);

/**
 * Pinned events (moved by the owner in Google) for this timetable, from ownerChanges().moved.
 * The key we wrote says which task it is: "timetable|day|task|taskId|n" or "timetable|day|surprise".
 * @returns {Array<{ id, kind, taskId: string | null, dayISO, startMinutes, endMinutes, summary }>}
 */
export function pinsFrom(changes, timetableId) {
  const out = [];
  for (const m of changes?.moved ?? []) {
    const parts = String(m.key ?? "").split("|");
    if (parts[0] !== String(timetableId)) continue;
    if (m.startMinutes == null || m.endMinutes == null) continue;
    out.push({
      id: m.id,
      kind: m.kind === "surprise" ? "surprise" : "task",
      taskId: m.kind === "surprise" ? null : parts[3] ?? null,
      dayISO: m.dayISO,
      startMinutes: m.startMinutes,
      endMinutes: m.endMinutes,
      summary: m.summary,
    });
  }
  return out;
}

/** Pinned events are fixed: they count as busy time for everything else (§6, "What pinning means"). */
export function busyWithPins(busy, pins) {
  const ms = (dayISO, minutes) => {
    const [y, m, d] = dayISO.split("-").map(Number);
    return new Date(y, m - 1, d, Math.floor(minutes / 60), minutes % 60).getTime();
  };
  return [...(busy ?? []), ...pins.map(p => ({ startMs: ms(p.dayISO, p.startMinutes), endMs: ms(p.dayISO, p.endMinutes), allDay: false }))];
}

/**
 * A pinned session already gives its task that time, so the week amount the planner still has to place
 * shrinks by it. Day tasks keep their amount: the pinned day's session id matches the pin and is skipped.
 */
export function tasksAfterPins(tasks, pins) {
  const pinnedMinutes = new Map();
  for (const p of pins) {
    if (p.kind !== "task" || p.taskId == null) continue;
    pinnedMinutes.set(p.taskId, (pinnedMinutes.get(p.taskId) ?? 0) + (p.endMinutes - p.startMinutes));
  }
  if (!pinnedMinutes.size) return tasks;
  return tasks
    .map(t => {
      const m = pinnedMinutes.get(String(t.id));
      if (!m || t.per !== "week") return t;
      const left = t.amount - m;
      return left >= 15 ? { ...t, amount: left, ...(t.session && left % t.session ? { session: null } : {}) } : null;
    })
    .filter(Boolean);
}

/**
 * Planned items that overlap busy time in Google now (§6 "Clash"). Room around events doesn't count:
 * only real overlap is a clash.
 * @param {Array<{ id, dayIdx, dayISO, startMinutes, endMinutes, name }>} items
 */
export function clashes(items, busy) {
  const byDay = new Map();
  return items.filter(it => {
    if (!byDay.has(it.dayISO)) byDay.set(it.dayISO, mergeIntervals(busyMinutesForDay(busy ?? [], it.dayISO)));
    return byDay.get(it.dayISO).some(b => b.start < it.endMinutes && b.end > it.startMinutes);
  });
}

/** "3 changes: 1 new · 2 moved · 1 removed", from diffEvents(). */
export function changeSummary(diff) {
  const parts = [];
  if (diff.create.length) parts.push(`${diff.create.length} new`);
  if (diff.update.length) parts.push(`${diff.update.length} moved`);
  if (diff.remove.length) parts.push(`${diff.remove.length} removed`);
  const total = diff.create.length + diff.update.length + diff.remove.length;
  return { total, text: total ? `${total} change${total === 1 ? "" : "s"}: ${parts.join(" · ")}` : "" };
}
