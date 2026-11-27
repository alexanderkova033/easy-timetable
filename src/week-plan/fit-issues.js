import { formatDuration } from "../shared/time.js";

const DAY_FULL = { Mon: "Monday", Tue: "Tuesday", Wed: "Wednesday", Thu: "Thursday", Fri: "Friday", Sat: "Saturday", Sun: "Sunday" };
const SEVERITY_ORDER = { error: 0, warning: 1, success: 2, info: 3 };

/** "Mon", "Mon and Tue", "Mon, Tue and Wed" */
export function joinDays(labels) {
  if (labels.length <= 1) return labels.join("");
  return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}

/**
 * Human-readable issues + fix hints for the fit banner / detail panel, grouped by cause:
 * one issue per task that's too long (naming every day it doesn't fit), one line for all days with no
 * free time, and the over-budget checks named by their worst day. Most severe first.
 * @param {ReturnType<import('./fit-diagnostics.js').computeWeekFitDiagnostics>} diag
 */
export function buildFitIssues(diag, { gapCount, taskCount }) {
  const issues = [];

  if (!gapCount && !taskCount) {
    issues.push({
      severity: "info",
      message: "Add at least one gap and one task to see feasibility checks.",
      fixStep: null,
      fixLabel: null,
    });
    return issues;
  }

  if (!gapCount) {
    issues.push({
      severity: "warning",
      message: "You need free-time gaps before tasks can be placed.",
      fixStep: 1,
      fixLabel: "Go to gaps",
    });
    return issues;
  }

  if (!taskCount) {
    issues.push({
      severity: "info",
      message: "Gaps are set. Add tasks to check whether everything can fit.",
      fixStep: 2,
      fixLabel: "Go to tasks",
    });
    return issues;
  }

  // One issue per task, however many days it doesn't fit on.
  const byTask = new Map();
  for (const t of diag.impossible) {
    const key = t.id ?? t.name;
    if (!byTask.has(key)) byTask.set(key, { task: t, days: [] });
    byTask.get(key).days.push({ label: t.dayLabel, wide: t.largestGapThatDay ?? diag.largestGap });
  }
  for (const { task, days } of byTask.values()) {
    const widths = new Set(days.map((d) => d.wide));
    const where = days[0].label
      ? widths.size === 1
        ? ` on ${joinDays(days.map((d) => d.label))}, where the widest gap is ${formatDuration(days[0].wide)}`
        : ` on ${days.map((d) => `${d.label} (widest gap ${formatDuration(d.wide)})`).join(", ")}`
      : `; the widest gap is ${formatDuration(days[0].wide)}`;
    issues.push({
      severity: "error",
      message: `“${task.name}” needs at least ${formatDuration(task.min)}${where}.`,
      fixStep: 2,
      fixLabel: "Shorten minimum or split task",
    });
  }

  const on = diag.worstDayLabel ? ` on ${DAY_FULL[diag.worstDayLabel] ?? diag.worstDayLabel}` : "";
  if (diag.impossible.length === 0 && diag.minNeed > diag.usable) {
    issues.push({
      severity: "error",
      message: `If every task uses its minimum time, you need ${formatDuration(
        diag.minNeed,
      )}${on}, but only ${formatDuration(diag.usable)} is usable after buffer. Add free time, or remove tasks or lower their minimums.`,
      fixStep: 1,
      fixLabel: "Add or widen gaps",
    });
  }

  // Totals fit, yet the preview couldn't place something: the time left is in pieces too short for it.
  // (When the minimum doesn't fit at all, the issue above already explains the missing tasks.)
  const unplaced = diag.unplaced ?? [];
  if (diag.impossible.length === 0 && diag.minNeed <= diag.usable && unplaced.length) {
    const byTask = new Map();
    for (const u of unplaced) {
      const key = u.taskId ?? u.name;
      if (!byTask.has(key)) byTask.set(key, { u, days: [] });
      byTask.get(key).days.push(u.dayLabel);
    }
    for (const { u, days } of byTask.values()) {
      issues.push({
        severity: "error",
        message: `“${u.name}” (${formatDuration(u.duration)}) wasn't placed on ${joinDays(days)}: the free time left is in pieces too short for it. Raise its priority, try another plan style, or add free time.`,
        fixStep: 1,
        fixLabel: "Edit free time",
      });
    }
  }

  if (diag.impossible.length === 0 && diag.minNeed <= diag.usable && diag.maxNeed > diag.usable) {
    issues.push({
      severity: "warning",
      message: `Maximum durations total ${formatDuration(
        diag.maxNeed,
      )}${on}, more than the ${formatDuration(diag.usable)} usable. The plan works only if several tasks end short.`,
      fixStep: 2,
      fixLabel: "Tighten max durations",
    });
  }

  if (diag.impossible.length === 0 && diag.minNeed <= diag.usable && diag.maxNeed <= diag.usable && !unplaced.length) {
    issues.push({
      severity: "success",
      message: `Looks workable: usable time ${formatDuration(diag.usable)} covers your minimum needs.`,
      fixStep: 3,
      fixLabel: "See preview",
    });
  }

  // Days without free time aren't an error: nothing is planned there. Say it once.
  const empty = diag.emptyDays ?? [];
  if (empty.length) {
    const names = joinDays(empty.map((d) => DAY_FULL[d.dayLabel] ?? d.dayLabel));
    issues.push({
      severity: "info",
      message:
        empty.length === 1
          ? `${names} has no free time, so nothing is planned that day.`
          : `${names} have no free time, so nothing is planned on them.`,
      fixStep: 1,
      fixLabel: "Add free time",
    });
  }

  return issues.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
}
