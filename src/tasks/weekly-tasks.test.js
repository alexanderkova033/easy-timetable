import { describe, it, expect } from "vitest";
import {
  normalizeWeeklyTask, migrateOldTask, migrateTaskList, splitWeekly, splitChoices, describeSplit, describeAmount,
  weekShare, allocateWeek, weekProgress, isWeeklyTask, pickDays,
} from "./weekly-tasks.js";
import { computeWeekPreviews } from "../week-plan/week-plan.js";
import { computeWeekFitDiagnostics } from "../week-plan/fit-diagnostics.js";
import { eventsForWeek } from "../calendar/plan-to-events.js";

const MON = "2026-11-30";
let gid = 1;
const gap = (s, e) => ({ id: gid++, startMinutes: s, endMinutes: e, start: "", end: "", duration: e - s });
const week = (fn) => Array.from({ length: 7 }, (_, i) => fn(i));
const T = (o) => normalizeWeeklyTask({ name: "Spanish", ...o });
const plan = (gapsByDay, tasks, extra = {}) => {
  const alloc = allocateWeek({ gapsByDay, tasks, keepBuffer: false, planMondayISO: MON });
  const w = computeWeekPreviews({ gapsByDay, tasks: [], tasksByDay: alloc.tasksByDay, generationStyle: "balanced", keepBuffer: false, planWeekMondayISO: MON, weekStartsOn: 1, ...extra });
  return { alloc, w };
};
const placed = (w, taskId) => [...w.previewsByDay].flatMap(([d, p]) => (p?.scheduled ?? []).filter((s) => s.taskId === taskId).map((s) => ({ d, ...s })));

describe("the task", () => {
  it("defaults and limits follow the spec", () => {
    expect(T({})).toMatchObject({ amount: 60, per: "week", oneSession: false, session: null, when: "any" });
    expect(T({ amount: 5 }).amount).toBe(15);
    expect(T({ amount: 99999 }).amount).toBe(1200);
    expect(T({ per: "day", amount: 999 }).amount).toBe(180);
    expect(T({ per: "day", session: 30, oneSession: true })).toMatchObject({ session: null, oneSession: false });
    expect(T({ when: "midnight" }).when).toBe("any");
    expect(normalizeWeeklyTask({ name: " " })).toBeNull();
  });

  it("describes amounts and splits", () => {
    expect(describeAmount(T({ amount: 180 }))).toBe("3h a week");
    expect(describeAmount(T({ per: "day", amount: 20 }))).toBe("20m a day");
    expect(describeAmount(T({ amount: 120, oneSession: true }))).toBe("2h, once");
    expect(describeSplit(T({ amount: 180 }), { size: 45, count: 4 })).toBe("about 4 × 45m");
    expect(describeSplit(T({ amount: 180, session: 60 }), { size: 60, count: 3 })).toBe("3 × 1h");
  });
});

describe("splitting a week amount", () => {
  it("auto: the fewest sessions of 90 min or less, rounded to 15, one a day at most", () => {
    expect(splitWeekly(T({ amount: 60 }))).toEqual({ size: 60, count: 1 }); // "1 h a week" is one session
    expect(splitWeekly(T({ amount: 180 }))).toEqual({ size: 90, count: 2 });
    expect(splitWeekly(T({ amount: 300 }))).toEqual({ size: 75, count: 4 });
    expect(splitWeekly(T({ amount: 1200 }))).toEqual({ size: 180, count: 7 }); // can't exceed 7 days
    expect(splitWeekly(T({ amount: 300 }), 300, 2)).toEqual({ size: 150, count: 2 });
  });

  it("fixed size and one session only", () => {
    expect(splitWeekly(T({ amount: 180, session: 45 }))).toEqual({ size: 45, count: 4 });
    expect(splitWeekly(T({ amount: 120, oneSession: true }))).toEqual({ size: 120, count: 1 });
  });

  it("offers every size that divides the amount evenly into 2–7 sessions", () => {
    expect(splitChoices(180).map((c) => c.label)).toEqual(["6 × 30m", "4 × 45m", "3 × 1h", "2 × 1h 30m"]);
    expect(splitChoices(135).map((c) => c.label)).toEqual(["3 × 45m"]);
    expect(splitChoices(100)).toEqual([]); // only Auto
    expect(splitChoices(180, 5).find((c) => c.count === 6).needsDays).toBe(6);
  });
});

describe("placing a week", () => {
  const free = week(() => [gap(540, 720), gap(1080, 1260)]); // 09–12 and 18–21 every day

  it("spreads sessions out, one a day", () => {
    const t = T({ id: "s", amount: 180, session: 45 });
    const { w } = plan(free, [t]);
    const days = placed(w, "s").map((s) => s.d);
    expect(days).toHaveLength(4);
    expect(new Set(days).size).toBe(4);
    const sorted = [...days].sort();
    expect(Math.min(...sorted.slice(1).map((d, i) => d - sorted[i]))).toBeGreaterThanOrEqual(2);
  });

  it("numbers sessions Monday → Sunday and carries them into Google descriptions", () => {
    const t = T({ id: "s", amount: 180, session: 45 });
    const { w } = plan(free, [t]);
    const s = placed(w, "s").sort((a, b) => a.d - b.d);
    expect(s.map((x) => `${x.sessionIndex}/${x.sessionCount}`)).toEqual(["1/4", "2/4", "3/4", "4/4"]);
    const events = eventsForWeek({ timetableId: "p", planMondayISO: MON, orderedDayIndices: w.orderedDayIndices, previewsByDay: w.previewsByDay, timeZone: "UTC", amountText: () => "3h a week" });
    expect(events[1].description).toBe("Session 2 of 4 · 3h a week · Easy Timetable");
  });

  it("a day task gets one session on every day with room", () => {
    const t = T({ id: "d", per: "day", amount: 20 });
    const gaps = week((i) => (i === 6 ? [] : [gap(540, 600)]));
    const { alloc, w } = plan(gaps, [t]);
    expect(placed(w, "d").map((s) => s.d)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(alloc.unallocated).toEqual([{ taskId: "d", name: "Spanish", size: 20, missing: 1 }]);
  });

  it("'when in the day' keeps every session inside its window", () => {
    const t = T({ id: "e", amount: 180, session: 60, when: "evening" });
    const { w } = plan(free, [t]);
    for (const s of placed(w, "e")) expect(s.startMinutes).toBeGreaterThanOrEqual(1020);
  });

  it("time outside the window stays free for other tasks", () => {
    const gaps = week((i) => (i === 0 ? [gap(960, 1140)] : [])); // 16:00–19:00
    const ev = T({ id: "e", amount: 60, when: "evening", days: undefined });
    const other = T({ id: "o", name: "Read", amount: 60 });
    const { w } = plan(gaps, [ev, other], { generationStyle: "compact" });
    const p = w.previewsByDay.get(0).scheduled;
    expect(p.find((s) => s.taskId === "e").startMinutes).toBeGreaterThanOrEqual(1020);
    expect(p.find((s) => s.taskId === "o")).toBeTruthy();
  });

  it("higher priority goes first when room is short", () => {
    const gaps = week((i) => (i === 0 ? [gap(540, 630)] : []));
    // 90 free minutes: A takes its full hour first; B shrinks to a 30-min session in what's left, and its
    // second session doesn't fit.
    const { alloc } = plan(gaps, [T({ id: "a", name: "A", amount: 60 }), T({ id: "b", name: "B", amount: 60 })]);
    expect(alloc.tasksByDay[0].map((t) => [t.id, t.min])).toEqual([["a", 60], ["b", 30]]);
    expect(alloc.unallocated).toEqual([{ taskId: "b", name: "B", size: 30, missing: 1 }]);
  });

  it("feeds the week check, which then sees the real sessions per day", () => {
    const t = T({ id: "s", amount: 180, session: 45 });
    const { alloc } = plan(free, [t]);
    const diag = computeWeekFitDiagnostics({ gapsByDay: free, tasks: [], tasksByDay: alloc.tasksByDay, keepBuffer: false, generationStyle: "balanced" });
    expect(diag.impossible).toEqual([]);
    expect(diag.emptyDays).toEqual([]);
  });
});

describe("this week's share", () => {
  it("prorates a task added mid-week to the days left", () => {
    const t = T({ amount: 180, addedISO: "2026-12-03" }); // Thursday
    expect(weekShare(t, MON)).toEqual({ target: 105, days: [3, 4, 5, 6], prorated: true }); // 180 × 4/7 ≈ 103 → 105
    expect(weekShare(t, "2026-12-07")).toMatchObject({ target: 180, prorated: false }); // next week: full
  });

  it("stops after the deadline", () => {
    const t = T({ amount: 120, deadline: "2026-12-02" });
    expect(weekShare(t, MON).days).toEqual([0, 1, 2]);
    expect(weekShare(t, "2026-12-07")).toEqual({ target: 0, days: [], prorated: false });
  });

  it("one session with a deadline is a one-off in the week it was added", () => {
    const t = T({ amount: 120, oneSession: true, deadline: "2026-12-10", addedISO: "2026-12-01" });
    expect(weekShare(t, MON).target).toBe(120);
    expect(weekShare(t, "2026-12-07").target).toBe(0);
  });
});

describe("migrating old tasks", () => {
  it("every day → the amount a day, min when min < max", () => {
    expect(migrateOldTask({ id: 1, name: "Read", min: 30, max: 60 })).toMatchObject({ id: 1, per: "day", amount: 30 });
    expect(migrateOldTask({ id: 2, name: "Run", min: 45, max: 45 })).toMatchObject({ per: "day", amount: 45 });
  });

  it("certain days → N × max a week with a fixed split, weekdays dropped", () => {
    const t = migrateOldTask({ id: 3, name: "Gym", min: 40, max: 60, repeatWeekdays: [1, 3], deadline: "2026-12-20" });
    expect(t).toEqual({ id: 3, name: "Gym", amount: 120, per: "week", oneSession: false, session: 60, when: "any", deadline: "2026-12-20" });
  });

  it("a list says whether anything changed, for the one-time note", () => {
    expect(migrateTaskList([{ id: 1, name: "Read", min: 30, max: 30 }]).changed).toBe(true);
    const done = migrateTaskList([{ id: 1, name: "Read", min: 30, max: 30 }]).tasks;
    expect(isWeeklyTask(done[0])).toBe(true);
    expect(migrateTaskList(done)).toEqual({ tasks: done, changed: false });
  });
});

describe("the meter", () => {
  const free = week(() => [gap(540, 720)]);
  const t = T({ id: "s", amount: 180, session: 60 });
  const d = T({ id: "d", name: "Stretch", per: "day", amount: 15 });

  it("counts past sessions as done and the rest as planned", () => {
    const { alloc, w } = plan(free, [t, d]);
    const now = new Date(2026, 11, 3, 12, 0); // Thursday noon
    const p = weekProgress({ tasks: [t, d], previewsByDay: w.previewsByDay, allocation: alloc, planMondayISO: MON, now });
    const s = p.get("s");
    expect(s.done + s.planned).toBe(180);
    expect(s.short).toBe(0);
    expect(s.text).toMatch(/^\d+h? ?\d*m? of 3h$|^\dh of 3h$/);
    const daily = p.get("d");
    expect(daily.cells.slice(0, 4)).toEqual(["done", "done", "done", "done"]);
    expect(daily.cells.slice(4)).toEqual(["planned", "planned", "planned"]);
    expect(daily.text).toBe("4 of 7 days");
  });

  it("shows what doesn't fit, and a tick when everything's done", () => {
    const tight = week((i) => (i < 2 ? [gap(540, 600)] : []));
    const { alloc, w } = plan(tight, [t]);
    const later = new Date(2026, 11, 10);
    const p = weekProgress({ tasks: [t], previewsByDay: w.previewsByDay, allocation: alloc, planMondayISO: MON, now: later }).get("s");
    expect(p).toMatchObject({ done: 120, planned: 0, short: 60, text: "2h of 3h · 1h doesn't fit" });
    const all = plan(free, [t]);
    expect(weekProgress({ tasks: [t], previewsByDay: all.w.previewsByDay, allocation: all.alloc, planMondayISO: MON, now: later }).get("s").text).toBe("3h of 3h ✓");
  });
});

describe("spreading around the week (Design's ring rule)", () => {
  const all = [0, 1, 2, 3, 4, 5, 6];
  const pick = (count, { fits = () => true, days = all, fullWeek = days.length === 7 } = {}) =>
    pickDays({ days, count, fullWeek, fits, spare: () => 0 }).sort((a, b) => a - b);

  it("uses the ring patterns on a full, open week", () => {
    expect(pick(2)).toEqual([0, 3]); // Mon, Thu
    expect(pick(3)).toEqual([0, 2, 4]); // Mon, Wed, Fri
    expect(pick(4)).toEqual([0, 2, 4, 6]); // Mon, Wed, Fri, Sun
    expect(pick(5)).toEqual([0, 1, 3, 4, 5]); // Mon, Tue, Thu, Fri, Sat
  });

  it("rotates to the pattern where the most sessions fit, earliest on a tie", () => {
    // No room on Monday or Thursday: Mon/Thu can't work; rotation 1 (Tue/Fri) fits both.
    expect(pick(2, { fits: (d) => d !== 0 && d !== 3 })).toEqual([1, 4]);
  });

  it("prefers a rotation where every session fits", () => {
    // Wednesday is full: Mon/Wed/Fri loses one, Tue/Thu/Sat (rotation 1) fits all three.
    expect(pick(3, { fits: (d) => d !== 2 })).toEqual([1, 3, 5]);
  });

  it("a pattern day with no room moves to the nearest free day, preferring later", () => {
    // Only Thu, Fri and Sun have room. No rotation fits all 3; the earliest best one is Wed/Fri/Sun (2 of 3).
    // Wednesday has no room: Tuesday and Thursday are both 1 away, Tuesday is full, so Thursday.
    expect(pick(3, { fits: (d) => [3, 4, 6].includes(d) })).toEqual([3, 4, 6]);
    // A tie goes later: Mon–Fri left, 3 sessions aim at Mon, Wed, Fri; Wed is full, Tue and Thu are both 1 away → Thu.
    expect(pick(3, { fits: (d) => d !== 2, days: [0, 1, 2, 3, 4], fullWeek: false })).toEqual([0, 3, 4]);
  });

  it("a shorter week spreads linearly over the days left, no ring", () => {
    expect(pick(2, { days: [3, 4, 5, 6], fullWeek: false })).toEqual([3, 6]);
    expect(pick(3, { days: [3, 4, 5, 6], fullWeek: false })).toEqual([3, 5, 6]);
  });

  it("returns fewer days when not enough have room", () => {
    expect(pick(3, { fits: (d) => d === 2 })).toEqual([2]);
  });
});

describe("auto split fits the gaps (builder's report, 10a)", () => {
  it("uses shorter sessions when no evening holds 90 minutes", () => {
    // Every evening 19:00–20:15: 75 free minutes. 3 h → 2 × 90 can't fit; 3 × 1h does.
    const gaps = week(() => [gap(1140, 1215)]);
    const t = T({ id: "s", amount: 180, when: "evening" });
    const { alloc, w } = plan(gaps, [t]);
    expect(alloc.unallocated).toEqual([]);
    expect(alloc.info.get("s")).toMatchObject({ size: 60, count: 3 });
    expect(placed(w, "s").map((s) => s.duration)).toEqual([60, 60, 60]);
  });

  it("keeps the fewest sessions when they fit", () => {
    const gaps = week(() => [gap(1080, 1260)]);
    expect(plan(gaps, [T({ id: "s", amount: 180, when: "evening" })]).alloc.info.get("s")).toMatchObject({ size: 90, count: 2 });
  });

  it("a fixed split is never changed", () => {
    const gaps = week(() => [gap(1140, 1215)]);
    const { alloc } = plan(gaps, [T({ id: "s", amount: 180, session: 90, when: "evening" })]);
    expect(alloc.info.get("s")).toMatchObject({ size: 90, count: 2 });
    expect(alloc.unallocated).toEqual([{ taskId: "s", name: "Spanish", size: 90, missing: 2 }]);
  });

  it("counts room as pieces, not a daily total", () => {
    // Only Monday is free, as three 40-minute pieces: 2 h in total, but no piece holds 1 h. A total-minutes
    // check would book "1 h a week" there and fail at placement. Now 1 × 1h is refused, and the best it can do
    // is one 30-min session (one a day at most), with the other 30 min reported as not fitting.
    const gaps = week((i) => (i === 0 ? [gap(540, 580), gap(600, 640), gap(660, 700)] : []));
    const { alloc } = plan(gaps, [T({ id: "s", amount: 60 })]);
    expect(alloc.info.get("s")).toMatchObject({ size: 30, count: 2 });
    expect(alloc.tasksByDay[0].map((t) => t.min)).toEqual([30]);
    expect(alloc.unallocated).toEqual([{ taskId: "s", name: "Spanish", size: 30, missing: 1 }]);
  });

  it("taking a session uses up its piece for the next task", () => {
    const gaps = week((i) => (i === 0 ? [gap(540, 600)] : []));
    const { alloc } = plan(gaps, [T({ id: "a", name: "A", amount: 60 }), T({ id: "b", name: "B", amount: 30 })]);
    expect(alloc.tasksByDay[0].map((t) => t.id)).toEqual(["a"]);
    expect(alloc.unallocated.map((u) => u.taskId)).toEqual(["b"]);
  });
});

describe("fixed sessions (written to Google, or moved there by the owner)", () => {
  const fixedPlan = (gapsByDay, tasks, fixed) => {
    const alloc = allocateWeek({ gapsByDay, tasks, keepBuffer: false, planMondayISO: MON, fixed });
    const w = computeWeekPreviews({ gapsByDay, tasks: [], tasksByDay: alloc.tasksByDay, generationStyle: "balanced", keepBuffer: false, planWeekMondayISO: MON, weekStartsOn: 1 });
    return { alloc, w };
  };

  it("places a fixed session exactly where it is and cuts it out of room", () => {
    const g = week(() => [gap(17 * 60, 21 * 60)]);
    const t = T({ id: "s", amount: 180, session: 60, when: "evening" });
    const { alloc, w } = fixedPlan(g, [t], [{ taskId: "s", dayIdx: 2, startMinutes: 19 * 60 + 15, endMinutes: 20 * 60 + 15 }]);
    const sp = placed(w, "s");
    expect(sp.find((s) => s.d === 2)).toMatchObject({ startMinutes: 1155, endMinutes: 1215, fixed: true });
    // the fixed one counts: 3 sessions in all, one a day
    expect(sp).toHaveLength(3);
    expect(new Set(sp.map((s) => s.d)).size).toBe(3);
    expect(alloc.info.get("s")).toMatchObject({ count: 3, size: 60 });
    expect(sp.map((s) => s.sessionIndex)).toEqual([1, 2, 3]);
    expect(sp.every((s) => s.sessionCount === 3)).toBe(true);
  });

  it("a fixed day-task session covers its day, even outside the task's window (the pinned Stretch, round B2)", () => {
    const g = week(() => [gap(8 * 60, 9 * 60), gap(17 * 60, 22 * 60)]);
    const stretch = T({ id: "st", name: "Stretch", amount: 20, per: "day", when: "morning" });
    const { alloc, w } = fixedPlan(g, [stretch], [{ taskId: "st", dayIdx: 0, startMinutes: 20 * 60, endMinutes: 20 * 60 + 20 }]);
    const sp = placed(w, "st");
    expect(sp.filter((s) => s.d === 0)).toHaveLength(1);
    expect(sp.find((s) => s.d === 0)).toMatchObject({ startMinutes: 1200, fixed: true });
    expect(sp).toHaveLength(7);
    expect(alloc.unallocated).toEqual([]);
  });

  it("other tasks fit around fixed sessions, never over them", () => {
    const g = week(() => [gap(9 * 60, 11 * 60)]);
    const a = T({ id: "a", amount: 60, oneSession: true });
    const b = T({ id: "b", name: "Read", amount: 60, oneSession: true });
    const { w } = fixedPlan(g, [a, b], [{ taskId: "a", dayIdx: 0, startMinutes: 9 * 60 + 30, endMinutes: 10 * 60 + 30 }]);
    const pa = placed(w, "a");
    const pb = placed(w, "b");
    expect(pa).toEqual([expect.objectContaining({ d: 0, startMinutes: 570 })]);
    expect(pb.every((s) => s.d !== 0 || s.endMinutes <= 570 || s.startMinutes >= 630)).toBe(true);
  });

  it("a week task whose fixed sessions already make its amount gets no more", () => {
    const g = week(() => [gap(9 * 60, 17 * 60)]);
    const t = T({ id: "s", amount: 120, session: 60 });
    const fixed = [{ taskId: "s", dayIdx: 1, startMinutes: 600, endMinutes: 660 }, { taskId: "s", dayIdx: 4, startMinutes: 600, endMinutes: 660 }];
    const { alloc, w } = fixedPlan(g, [t], fixed);
    expect(placed(w, "s").map((s) => s.d)).toEqual([1, 4]);
    expect(alloc.unallocated).toEqual([]);
  });

  it("ignores fixed sessions of tasks that no longer exist, and a second one on the same day", () => {
    const g = week(() => [gap(9 * 60, 17 * 60)]);
    const t = T({ id: "s", amount: 60, oneSession: true });
    const fixed = [{ taskId: "gone", dayIdx: 0, startMinutes: 600, endMinutes: 660 }, { taskId: "s", dayIdx: 2, startMinutes: 600, endMinutes: 660 }, { taskId: "s", dayIdx: 2, startMinutes: 700, endMinutes: 760 }];
    const { w } = fixedPlan(g, [t], fixed);
    expect(placed(w, "s").map((s) => [s.d, s.startMinutes])).toEqual([[2, 600]]);
    expect(placed(w, "gone")).toEqual([]);
  });
});
