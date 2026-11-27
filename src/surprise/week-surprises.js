/** Glue between a timetable, its week previews and the surprise rules. Pure: the caller saves `record` when `changed`. */
import { planDayISOForWeekdayIndex } from "../week-plan/plan-week.js";
import { ensureSurprises, freeSegmentsAfterPlan, pruneSurpriseRecord, surpriseForDay } from "./surprise.js";

/**
 * @param {object} p
 * @param {object} p.profile               a sanitized profile (app-state.js)
 * @param {number[]} p.orderedDayIndices
 * @param {Map<number, object | null>} p.previewsByDay   from computeWeekPreviews
 * @param {string | null} p.planMondayISO
 * @param {string} p.todayISO
 * @returns {{ record: object, changed: boolean, byDay: Map<number, { block: object | null, reason: string | null }> }}
 */
export function computeWeekSurprises({ profile, orderedDayIndices, previewsByDay, planMondayISO, todayISO }) {
  const byDay = new Map();
  const enabled = profile.surpriseOn === true;
  if (!planMondayISO) {
    for (const d of orderedDayIndices) byDay.set(d, { block: null, reason: enabled ? "no-room" : "off" });
    return { record: profile.surprisesByDay, changed: false, byDay };
  }
  const days = orderedDayIndices.map((dayIdx) => {
    const gaps = profile.gapsByDay[dayIdx] ?? [];
    const scheduled = previewsByDay.get(dayIdx)?.scheduled ?? [];
    return { dayIdx, dayISO: planDayISOForWeekdayIndex(planMondayISO, dayIdx), freeSegments: gaps.length ? freeSegmentsAfterPlan(gaps, scheduled, profile.keepBuffer) : [] };
  });
  let record = profile.surprisesByDay;
  let changed = false;
  if (enabled) {
    const r = ensureSurprises({ record, days, pool: profile.activityPool, themes: profile.themes, weekMondayISO: planMondayISO, todayISO, seed: profile.id });
    const pruned = pruneSurpriseRecord(r.record, todayISO);
    changed = r.changed || Object.keys(pruned).length !== Object.keys(r.record).length;
    record = pruned;
  }
  for (const { dayIdx, dayISO, freeSegments } of days) {
    if (enabled && dayISO < todayISO && !record[dayISO]) { byDay.set(dayIdx, { block: null, reason: "past" }); continue; }
    byDay.set(dayIdx, surpriseForDay({ enabled, record, dayISO, pool: profile.activityPool, themes: profile.themes, weekMondayISO: planMondayISO, freeSegments }));
  }
  return { record, changed, byDay };
}
