import { describe, it, expect } from "vitest";
import { computeWeekFitDiagnostics } from "./fit-diagnostics.js";
import { buildFitIssues, joinDays } from "./fit-issues.js";

let id = 1;
const gap = (sH, eH) => ({ id: id++, startMinutes: sH * 60, endMinutes: eH * 60, start: "", end: "", duration: (eH - sH) * 60 });
const task = (name, min, max = min, extra = {}) => ({ id: name, name, min, max, ...extra });
const week = (fn) => Array.from({ length: 7 }, (_, i) => fn(i));
const issuesFor = (gapsByDay, tasks, opts = {}) => {
  const diag = computeWeekFitDiagnostics({ gapsByDay, tasks, keepBuffer: false, ...opts });
  return { diag, issues: buildFitIssues(diag, { gapCount: 1, taskCount: tasks.length }) };
};

describe("week fit: days with no free time", () => {
  it("an empty Sunday is one info line, not an error per task", () => {
    const gapsByDay = week((i) => (i === 6 ? [] : [gap(9, 12)]));
    const tasks = [task("Read", 30), task("Essay", 45), task("Gym", 40), task("Spanish", 15), task("Tidy", 10)];
    const { diag, issues } = issuesFor(gapsByDay, tasks);
    expect(diag.impossible).toEqual([]);
    expect(diag.emptyDays.map((d) => d.dayLabel)).toEqual(["Sun"]);
    expect(issues.map((i) => i.severity)).toEqual(["success", "info"]);
    expect(issues[1].message).toBe("Sunday has no free time, so nothing is planned that day.");
  });

  it("names several empty days in one line", () => {
    const gapsByDay = week((i) => (i >= 5 ? [] : [gap(9, 12)]));
    const { issues } = issuesFor(gapsByDay, [task("Read", 30)]);
    expect(issues.at(-1).message).toBe("Saturday and Sunday have no free time, so nothing is planned on them.");
  });

  it("an empty day only counts when some task would be planned there", () => {
    const gapsByDay = week((i) => (i === 6 ? [] : [gap(9, 12)]));
    const { diag } = issuesFor(gapsByDay, [task("Weekdays only", 30, 30, { repeatWeekdays: [0, 1, 2, 3, 4] })]);
    expect(diag.emptyDays).toEqual([]);
  });
});

describe("week fit: grouping", () => {
  it("a task too long on several days is one issue naming them all", () => {
    const gapsByDay = week((i) => (i < 3 ? [gap(9, 9.5)] : [gap(9, 12)]));
    const { issues } = issuesFor(gapsByDay, [task("Essay", 45)]);
    const errors = issues.filter((i) => i.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe("“Essay” needs at least 45m on Mon, Tue and Wed, where the widest gap is 30m.");
  });

  it("gives each day's widest gap when they differ", () => {
    const gapsByDay = week((i) => (i === 0 ? [gap(9, 9.5)] : i === 1 ? [gap(9, 9.25)] : [gap(9, 12)]));
    const { issues } = issuesFor(gapsByDay, [task("Essay", 45)]);
    expect(issues[0].message).toBe("“Essay” needs at least 45m on Mon (widest gap 30m), Tue (widest gap 15m).");
  });

  it("checks each day only against the tasks placed that day (repeat weekdays)", () => {
    const gapsByDay = week((i) => (i === 0 ? [gap(9, 10)] : [gap(9, 12)]));
    const { diag, issues } = issuesFor(gapsByDay, [task("Long run", 90, 90, { repeatWeekdays: [5] })]);
    expect(diag.impossible).toEqual([]);
    expect(issues[0].severity).toBe("success");
  });

  it("checks due dates when a plan week is given", () => {
    const gapsByDay = week((i) => (i === 0 ? [gap(9, 10)] : [gap(9, 12)]));
    // Due Sunday 2026-11-22, before this plan week: placed on no day, so it can't fail Monday's 60m gap.
    const { diag } = issuesFor(gapsByDay, [task("Old essay", 90, 90, { deadline: "2026-11-22" })], { planWeekMondayISO: "2026-11-23" });
    expect(diag.impossible).toEqual([]);
  });

  it("names the worst day when the minimum doesn't fit", () => {
    const gapsByDay = week((i) => (i === 2 ? [gap(9, 9.75), gap(11, 11.75)] : [gap(9, 13)]));
    const { diag, issues } = issuesFor(gapsByDay, [task("A", 45), task("B", 45), task("C", 45)]);
    expect(diag.worstDayLabel).toBe("Wed");
    expect(issues[0].severity).toBe("error");
    expect(issues[0].message).toMatch(/you need 2h ?15m on Wednesday, but only 1h ?30m is usable/);
  });

  it("lists errors before warnings, success and info", () => {
    const gapsByDay = week((i) => (i === 6 ? [] : i === 0 ? [gap(9, 9.5)] : [gap(9, 12)]));
    const { issues } = issuesFor(gapsByDay, [task("Essay", 45)]);
    expect(issues.map((i) => i.severity)).toEqual(["error", "info"]);
  });
});

describe("week fit: tasks the preview can't place", () => {
  // Two 25-minute gaps hold 50 minutes, exactly the total; but after the two 20-minute tasks
  // only 5-minute scraps are left, so the 10-minute task can't go anywhere.
  const gapMin = (s, e) => ({ id: id++, startMinutes: s, endMinutes: e, start: "", end: "", duration: e - s });
  const gapsByDay = week((i) => (i === 0 ? [gapMin(540, 565), gapMin(600, 625)] : []));
  const tasks = [task("A", 20), task("B", 20), task("Tidy desk", 10)];

  it("reports a task that fits the totals but not the pieces", () => {
    const { diag, issues } = issuesFor(gapsByDay, tasks, { generationStyle: "compact" });
    expect(diag.minNeed).toBeLessThanOrEqual(diag.usable);
    expect(diag.unplaced.map((u) => [u.name, u.dayLabel])).toEqual([["Tidy desk", "Mon"]]);
    expect(issues[0].severity).toBe("error");
    expect(issues[0].message).toMatch(/^“Tidy desk” \(10m\) wasn't placed on Mon: the free time left is in pieces too short/);
    expect(issues.some((i) => i.severity === "success")).toBe(false);
  });

  it("isn't checked without a plan style, so other callers are unchanged", () => {
    const { diag } = issuesFor(gapsByDay, tasks);
    expect(diag.unplaced).toEqual([]);
  });
});

describe("joinDays", () => {
  it("joins with commas and 'and'", () => {
    expect(joinDays(["Mon"])).toBe("Mon");
    expect(joinDays(["Mon", "Tue"])).toBe("Mon and Tue");
    expect(joinDays(["Mon", "Tue", "Wed"])).toBe("Mon, Tue and Wed");
  });
});
