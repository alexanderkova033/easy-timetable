import { clamp } from "../shared/constants.js";
import { toTime } from "../shared/time.js";
import { totalGapMinutes } from "../shared/aggregates.js";

export function applyReserve(gaps, keepBuffer) {
  const total = totalGapMinutes(gaps);
  const reserve = keepBuffer ? Math.min(45, Math.max(10, Math.round(total * 0.12))) : 0;
  let remaining = reserve;
  const segments = gaps.map((gap) => ({ gapId: gap.id, start: gap.startMinutes, end: gap.endMinutes }));
  for (let i = segments.length - 1; i >= 0 && remaining > 0; i -= 1) {
    const removable = Math.max(0, segments[i].end - segments[i].start - 5);
    const taken = Math.min(removable, remaining);
    segments[i].end -= taken;
    remaining -= taken;
  }
  return {
    reserve: reserve - remaining,
    segments: segments.filter((segment) => segment.end - segment.start >= 5),
  };
}

export function orderTasksForStyle(tasks, style) {
  const copy = [...tasks];
  if (style === "deep") {
    return copy.sort((a, b) => b.average - a.average || a.min - b.min);
  }
  return copy;
}

export function previewDurationForTask(task) {
  return clamp(Math.round((task.min + task.max) / 2 / 5) * 5, task.min, task.max);
}

/** The part of a segment inside a task's time-of-day window (or the whole segment without one). */
export function clipToWindow(segment, window) {
  if (!window) return segment;
  return { ...segment, start: Math.max(segment.start, window.start), end: Math.min(segment.end, window.end) };
}

export function chooseSegmentIndex(segments, duration, style, gapUse, window = null) {
  const candidates = segments
    .map((segment, index) => {
      const s = clipToWindow(segment, window);
      return { ...s, index, length: s.end - s.start, use: gapUse[segment.gapId] || 0 };
    })
    .filter((segment) => segment.length >= duration);

  if (!candidates.length) return -1;

  if (style === "compact") {
    candidates.sort((a, b) => a.start - b.start || a.length - b.length);
    return candidates[0].index;
  }
  if (style === "deep") {
    candidates.sort((a, b) => b.length - a.length || a.start - b.start);
    return candidates[0].index;
  }
  if (style === "spread") {
    candidates.sort((a, b) => a.use - b.use || b.length - a.length || a.start - b.start);
    return candidates[0].index;
  }

  candidates.sort((a, b) => {
    const scoreA = a.length - a.use * 12 - a.start * 0.01;
    const scoreB = b.length - b.use * 12 - b.start * 0.01;
    return scoreB - scoreA;
  });
  return candidates[0].index;
}

export function placeWithinSegment(segment, duration, style, orderIndex) {
  const slack = Math.max(0, segment.end - segment.start - duration);
  if (style === "spread") {
    return segment.start + Math.floor(slack / 2);
  }
  if (style === "balanced") {
    return segment.start + Math.min(slack, orderIndex * 5);
  }
  return segment.start;
}

export function pushLeftovers(segments, chosen, start, end) {
  if (start - chosen.start >= 5) segments.push({ gapId: chosen.gapId, start: chosen.start, end: start });
  if (chosen.end - end >= 5) segments.push({ gapId: chosen.gapId, start: end, end: chosen.end });
  segments.sort((a, b) => a.start - b.start);
}

/**
 * @returns {null | { reserve, style, scheduled, unscheduled, filled }}
 */
export function buildPreviewPlan({ gaps, tasks, generationStyle, keepBuffer }) {
  if (!gaps.length) return null;

  const style = generationStyle;
  const { reserve, segments: initialSegments } = applyReserve(gaps, keepBuffer);
  const segments = initialSegments.map((s) => ({ ...s }));
  const scheduled = [];
  const unscheduled = [];
  const gapUse = {};
  // Fixed sessions (allocateWeek's `fixed`) go exactly where they are, first; the rest fit around them.
  const sessionFields = (task) => (task.sessionCount ? { sessionIndex: task.sessionIndex, sessionCount: task.sessionCount } : {});
  for (const task of tasks.filter((t) => Number.isFinite(t.fixedStart))) {
    const duration = previewDurationForTask(task);
    const start = task.fixedStart;
    const end = start + duration;
    const i = segments.findIndex((sg) => sg.start <= start && sg.end >= end);
    if (i !== -1) pushLeftovers(segments, segments.splice(i, 1)[0], start, end);
    else {
      // Outside the free time (e.g. moved there by the owner): still shown, and nothing else goes over it.
      for (let k = segments.length - 1; k >= 0; k -= 1) {
        const sg = segments[k];
        if (end <= sg.start || start >= sg.end) continue;
        segments.splice(k, 1);
        pushLeftovers(segments, sg, Math.max(start, sg.start), Math.min(end, sg.end));
      }
    }
    scheduled.push({ taskId: task.id, taskName: task.name, duration, deadline: task.deadline ?? null, ...sessionFields(task), fixed: true, startMinutes: start, endMinutes: end, start: toTime(start), end: toTime(end) });
  }
  const orderedTasks = orderTasksForStyle(tasks.filter((t) => !Number.isFinite(t.fixedStart)), style);

  orderedTasks.forEach((task, index) => {
    const duration = previewDurationForTask(task);
    const window = task.window ?? null;
    const segmentIndex = chooseSegmentIndex(segments, duration, style, gapUse, window);
    if (segmentIndex === -1) {
      unscheduled.push({ taskId: task.id, taskName: task.name, duration });
      return;
    }
    const chosen = segments.splice(segmentIndex, 1)[0];
    // Place inside the window, but cut leftovers from the whole segment so time outside the window stays free.
    const start = placeWithinSegment(clipToWindow(chosen, window), duration, style, index);
    const end = start + duration;
    scheduled.push({
      taskId: task.id,
      taskName: task.name,
      duration,
      deadline: task.deadline ?? null,
      ...(task.sessionCount ? { sessionIndex: task.sessionIndex, sessionCount: task.sessionCount } : {}),
      startMinutes: start,
      endMinutes: end,
      start: toTime(start),
      end: toTime(end),
    });
    gapUse[chosen.gapId] = (gapUse[chosen.gapId] || 0) + 1;
    pushLeftovers(segments, chosen, start, end);
  });

  return {
    reserve,
    style,
    scheduled: scheduled.sort((a, b) => a.startMinutes - b.startMinutes),
    unscheduled,
    filled: scheduled.reduce((sum, item) => sum + item.duration, 0),
  };
}
