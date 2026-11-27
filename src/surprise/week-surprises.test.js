import { describe, it, expect } from "vitest";
import { computeWeekSurprises } from "./week-surprises.js";
import { computeWeekPreviews } from "../week-plan/week-plan.js";
import { buildICSWeekCalendar, formatWeekPlanPlainText } from "../export/week-export.js";
import { defaultProfile } from "../app-state.js";

const MON = "2026-11-23";
function gap(startH, endH, id) {
  return { id, startMinutes: startH * 60, endMinutes: endH * 60, start: "", end: "", duration: (endH - startH) * 60 };
}
function setup(overrides = {}) {
  const p = { ...defaultProfile(), id: "p1", keepBuffer: false, surpriseOn: true, ...overrides };
  p.gapsByDay = p.gapsByDay.map((_, i) => [gap(17, 19, i + 1)]);
  p.tasks = [{ id: 7, name: "Homework", min: 60, max: 60 }];
  p.activityPool = [{ id: "a", name: "Kite flying", tags: ["outdoors"], min: 30, max: 30 }];
  const w = computeWeekPreviews({ gapsByDay: p.gapsByDay, tasks: p.tasks, generationStyle: "compact", keepBuffer: false, planWeekMondayISO: MON, weekStartsOn: 1 });
  return { p, w };
}
const run = (p, w, todayISO = "2026-11-25") =>
  computeWeekSurprises({ profile: p, orderedDayIndices: w.orderedDayIndices, previewsByDay: w.previewsByDay, planMondayISO: MON, todayISO });

describe("week surprises", () => {
  it("fills today onward, after the task, and marks earlier days as past", () => {
    const { p, w } = setup();
    const r = run(p, w);
    expect(r.changed).toBe(true);
    expect(r.byDay.get(0).reason).toBe("past");
    expect(r.byDay.get(1).reason).toBe("past");
    const wed = r.byDay.get(2).block;
    expect(wed).toMatchObject({ name: "Kite flying", start: "18:15", end: "18:45" });
    expect(Object.keys(r.record).sort()).toEqual(["2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29"]);
  });

  it("is stable: a second run with the saved record changes nothing", () => {
    const { p, w } = setup();
    p.surprisesByDay = run(p, w).record;
    expect(run(p, w).changed).toBe(false);
  });

  it("does nothing and saves nothing when the toggle is off", () => {
    const { p, w } = setup({ surpriseOn: false });
    const r = run(p, w);
    expect(r.changed).toBe(false);
    expect(r.byDay.get(3)).toEqual({ block: null, reason: "off" });
  });

  it("exports mark the surprise as a suggestion, free time and no alarm", () => {
    const { p, w } = setup();
    const surprisesByDay = run(p, w).byDay;
    const ics = buildICSWeekCalendar({ planMondayISO: MON, orderedDayIndices: w.orderedDayIndices, previewsByDay: w.previewsByDay, surprisesByDay });
    const events = ics.split("BEGIN:VEVENT").slice(1);
    const surprises = events.filter((e) => e.includes("SUMMARY:Surprise: Kite flying"));
    expect(surprises).toHaveLength(5);
    for (const e of surprises) {
      expect(e).toContain("TRANSP:TRANSPARENT");
      expect(e).not.toContain("VALARM");
    }
    expect(events.filter((e) => e.includes("SUMMARY:Homework"))).toHaveLength(7);

    const text = formatWeekPlanPlainText({ planMondayISO: MON, orderedDayIndices: w.orderedDayIndices, previewsByDay: w.previewsByDay, surprisesByDay });
    const wed = text.split("— Wed 2026-11-25 —")[1].split("—")[0];
    expect(wed.indexOf("Homework")).toBeLessThan(wed.indexOf("Surprise: Kite flying"));
  });

  it("exports without surprises are unchanged", () => {
    const { w } = setup();
    const ics = buildICSWeekCalendar({ planMondayISO: MON, orderedDayIndices: w.orderedDayIndices, previewsByDay: w.previewsByDay });
    expect(ics).not.toContain("Surprise");
  });
});
