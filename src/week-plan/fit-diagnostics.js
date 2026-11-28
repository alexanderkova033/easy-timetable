import { totalGapMinutes, totalTaskMin, totalTaskMax, largestGapMinutes } from "../shared/aggregates.js";
import { filterTasksForPlanDayAndWeekday } from "../tasks/task-deadlines.js";
import { normalizePlanWeekMondayISO, planDayISOForWeekdayIndex } from "./plan-week.js";
import { buildPreviewPlan } from "./preview-plan.js";

/**
 * Feasibility summary for gaps + tasks (pure).
 */
export function computeFitDiagnostics({ gaps, tasks, keepBuffer }) {
  const free = totalGapMinutes(gaps);
  const reserve = keepBuffer ? Math.min(45, Math.max(10, Math.round(free * 0.12))) : 0;
  const usable = Math.max(0, free - reserve);
  const largest = largestGapMinutes(gaps);
  const impossible = tasks.filter((task) => task.min > largest);
  return {
    free,
    reserve,
    usable,
    largestGap: largest,
    minNeed: totalTaskMin(tasks),
    maxNeed: totalTaskMax(tasks),
    impossible,
  };
}

const DAY_SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/**
 * Feasibility across a week: gaps vary per weekday index (0=Mon), and so do tasks — each day is checked
 * only against the tasks the preview would place that day (repeat weekdays, and due dates when a plan
 * week is given), exactly like computeWeekPreviews.
 *
 * A day with no free time is not an error: nothing is placed there, by the owner's choice. Such days are
 * listed in `emptyDays` (only when some task would otherwise apply) and left out of every other check.
 *
 * `minNeed`, `maxNeed` and `usable` describe the worst day (the one whose minimum overshoots most, else
 * whose maximum does, else the one with least room to spare), so `minNeed > usable` and
 * `maxNeed > usable` still mean "some day won't fit" / "some day is tight".
 */
export function computeWeekFitDiagnostics({ gapsByDay, tasks, keepBuffer, planWeekMondayISO = null, generationStyle = null, tasksByDay: givenByDay = null }) {
  const planMonday = normalizePlanWeekMondayISO(planWeekMondayISO) ?? null;
  // Weekly-amount tasks arrive as sessions already assigned to days (allocateWeek); old-style tasks are filtered per day.
  const tasksByDay = givenByDay
    ? gapsByDay.map((_, dayIdx) => givenByDay[dayIdx] ?? [])
    : gapsByDay.map((_, dayIdx) =>
        filterTasksForPlanDayAndWeekday(tasks, planMonday ? planDayISOForWeekdayIndex(planMonday, dayIdx) : null, dayIdx),
      );
  const dayDiags = gapsByDay.map((gaps, dayIdx) => computeFitDiagnostics({ gaps, tasks: tasksByDay[dayIdx], keepBuffer }));
  const largestGap = dayDiags.length ? Math.max(...dayDiags.map((d) => d.largestGap)) : 0;

  const emptyDays = [];
  const impossible = [];
  let worst = null;
  dayDiags.forEach((d, dayIdx) => {
    if (!tasksByDay[dayIdx].length) return;
    if (!gapsByDay[dayIdx].length) {
      emptyDays.push({ dayIndex: dayIdx, dayLabel: DAY_SHORT[dayIdx], taskCount: tasksByDay[dayIdx].length });
      return;
    }
    d.impossible.forEach((t) => {
      impossible.push({ ...t, dayLabel: DAY_SHORT[dayIdx], dayIndex: dayIdx, largestGapThatDay: d.largestGap });
    });
    const key = [d.minNeed - d.usable, d.maxNeed - d.usable];
    if (!worst || key[0] > worst.key[0] || (key[0] === worst.key[0] && key[1] > worst.key[1])) worst = { key, d, dayIdx };
  });
  const minNeed = worst ? worst.d.minNeed : 0;
  const maxNeed = worst ? worst.d.maxNeed : 0;
  const usableMin = worst ? worst.d.usable : 0;

  const freeTotal = dayDiags.reduce((s, d) => s + d.free, 0);

  let tightestDayIndex = null;
  let tightestUsable = Infinity;
  gapsByDay.forEach((gaps, dayIdx) => {
    if (!gaps.length) return;
    const u = dayDiags[dayIdx].usable;
    if (u < tightestUsable) {
      tightestUsable = u;
      tightestDayIndex = dayIdx;
    }
  });
  const tightestDayLabel = tightestDayIndex !== null ? DAY_SHORT[tightestDayIndex] : null;

  // What the preview actually fails to place. Totals can fit while a task still doesn't: the free time
  // left can be in pieces too short for it. Only checked when the caller gives the plan style.
  const unplaced = [];
  if (generationStyle) {
    gapsByDay.forEach((gaps, dayIdx) => {
      if (!gaps.length || !tasksByDay[dayIdx].length) return;
      const plan = buildPreviewPlan({ gaps, tasks: tasksByDay[dayIdx], generationStyle, keepBuffer });
      for (const u of plan?.unscheduled ?? []) {
        unplaced.push({ taskId: u.taskId, name: u.taskName, duration: u.duration, dayIndex: dayIdx, dayLabel: DAY_SHORT[dayIdx] });
      }
    });
  }

  return {
    dayDiags,
    unplaced,
    free: freeTotal,
    reserve: dayDiags.reduce((s, d) => s + d.reserve, 0),
    usable: usableMin,
    largestGap,
    minNeed,
    maxNeed,
    impossible,
    emptyDays,
    worstDayLabel: worst ? DAY_SHORT[worst.dayIdx] : null,
    tightestDayIndex,
    tightestDayLabel,
    tightestUsable: tightestDayIndex !== null ? tightestUsable : null,
  };
}
