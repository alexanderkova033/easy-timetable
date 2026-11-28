import { describe, it, expect } from "vitest";
import {
  googleWeekGaps,
  planningGaps,
  intersectGaps,
  freeTimeGrew,
  sessionEventId,
  surpriseEventId,
  pinsFrom,
  busyWithPins,
  tasksAfterPins,
  clashes,
  changeSummary,
} from "./week-sync.js";
import { eventsForWeek } from "./plan-to-events.js";

const MON = "2026-12-07";
const ms = (day, hh, mm = 0) => { const [y, m, d] = day.split("-").map(Number); return new Date(y, m - 1, d, hh, mm).getTime(); };
const gap = (s, e) => ({ id: `g${s}`, startMinutes: s, endMinutes: e, start: "", end: "", duration: e - s });

describe("week-sync", () => {
  it("reads free time from busy with the timetable's settings", () => {
    const busy = [{ startMs: ms("2026-12-07", 9), endMs: ms("2026-12-07", 12), allDay: false }];
    const g = googleWeekGaps({ busy, mondayISO: MON, settings: { room: 0, minGap: 30 } });
    expect(g[0].map(x => [x.start, x.end])).toEqual([["08:00", "09:00"], ["12:00", "22:00"]]);
    expect(g[6].map(x => [x.start, x.end])).toEqual([["08:00", "22:00"]]);
  });

  it("plans with the frozen week once written, and the current free time otherwise", () => {
    const current = [[gap(480, 600)], [], [], [], [], [], []];
    const frozen = { mondayISO: MON, gapsByDay: [[gap(480, 540)], [], [], [], [], [], []] };
    expect(planningGaps({ current, frozen, mondayISO: MON })).toBe(frozen.gapsByDay);
    expect(planningGaps({ current, frozen, mondayISO: "2026-12-14" })).toBe(current);
    expect(planningGaps({ current, frozen: null, mondayISO: MON })).toBe(current);
  });

  it("intersects two weeks of gaps (Move clashing items)", () => {
    const a = [[gap(480, 720)], [gap(600, 660)], [], [], [], [], []];
    const b = [[gap(540, 600), gap(660, 800)], [], [], [], [], [], []];
    const r = intersectGaps(a, b, MON);
    expect(r[0].map(x => [x.startMinutes, x.endMinutes])).toEqual([[540, 600], [660, 720]]);
    expect(r[1]).toEqual([]);
  });

  it("says where free time grew since the write, from today on", () => {
    const frozen = { mondayISO: MON, gapsByDay: [[gap(480, 540)], [gap(480, 540)], [], [gap(600, 610)], [], [], []] };
    const current = [[gap(480, 600)], [gap(480, 545)], [], [gap(600, 700)], [], [], []];
    expect(freeTimeGrew({ current, frozen, fromDayIdx: 0 })).toEqual([{ dayIdx: 0, minutes: 60 }, { dayIdx: 3, minutes: 90 }]);
    expect(freeTimeGrew({ current, frozen, fromDayIdx: 1 })).toEqual([{ dayIdx: 3, minutes: 90 }]);
    expect(freeTimeGrew({ current, frozen: null })).toEqual([]);
  });

  it("computes the same event ids as eventsForWeek", () => {
    const previewsByDay = new Map([[1, { scheduled: [{ taskId: 12, taskName: "Gym", startMinutes: 1080, endMinutes: 1140, sessionIndex: 1, sessionCount: 3 }] }]]);
    const surprisesByDay = new Map([[1, { block: { name: "Walk", startMinutes: 600, endMinutes: 630 } }]]);
    const evs = eventsForWeek({ timetableId: "p1", planMondayISO: MON, orderedDayIndices: [0, 1, 2, 3, 4, 5, 6], previewsByDay, surprisesByDay, timeZone: "UTC" });
    expect(evs.map(e => e.id)).toEqual([sessionEventId("p1", "2026-12-08", 12), surpriseEventId("p1", "2026-12-08")]);
  });

  it("turns moved events into pins for this timetable only, and makes them busy", () => {
    const changes = {
      moved: [
        { id: "e1", kind: "task", key: "p1|2026-12-08|task|12|1", dayISO: "2026-12-08", startMinutes: 1080, endMinutes: 1140, summary: "Gym" },
        { id: "e2", kind: "surprise", key: "p1|2026-12-09|surprise", dayISO: "2026-12-09", startMinutes: 600, endMinutes: 630, summary: "✦ Walk" },
        { id: "e3", kind: "task", key: "p2|2026-12-08|task|5|1", dayISO: "2026-12-08", startMinutes: 600, endMinutes: 660, summary: "Other" },
      ],
    };
    const pins = pinsFrom(changes, "p1");
    expect(pins.map(p => [p.id, p.kind, p.taskId])).toEqual([["e1", "task", "12"], ["e2", "surprise", null]]);
    const busy = busyWithPins([], pins);
    expect(busy[0]).toMatchObject({ startMs: ms("2026-12-08", 18), endMs: ms("2026-12-08", 19) });
  });

  it("takes pinned time off a week task's amount, never below 15 minutes", () => {
    const tasks = [
      { id: 12, name: "Gym", per: "week", amount: 180, session: 60 },
      { id: 13, name: "Read", per: "week", amount: 60, session: null },
      { id: 14, name: "Stretch", per: "day", amount: 20 },
    ];
    const pins = [
      { kind: "task", taskId: "12", startMinutes: 1080, endMinutes: 1140 },
      { kind: "task", taskId: "13", startMinutes: 600, endMinutes: 660 },
      { kind: "task", taskId: "14", startMinutes: 480, endMinutes: 500 },
    ];
    const r = tasksAfterPins(tasks, pins);
    expect(r.map(t => [t.id, t.amount, t.session])).toEqual([[12, 120, 60], [14, 20, undefined]]);
    expect(tasksAfterPins(tasks, [])).toBe(tasks);
  });

  it("finds planned items that overlap busy time now", () => {
    const busy = [{ startMs: ms("2026-12-08", 17, 30), endMs: ms("2026-12-08", 18, 30) }];
    const items = [
      { id: "a", dayISO: "2026-12-08", startMinutes: 1080, endMinutes: 1140 },
      { id: "b", dayISO: "2026-12-08", startMinutes: 1100, endMinutes: 1160 },
      { id: "c", dayISO: "2026-12-08", startMinutes: 1140, endMinutes: 1200 },
    ];
    expect(clashes(items, busy).map(i => i.id)).toEqual(["a", "b"]);
  });

  it("words the change count", () => {
    expect(changeSummary({ create: [1], update: [1, 2], remove: [] })).toEqual({ total: 3, text: "3 changes: 1 new · 2 moved" });
    expect(changeSummary({ create: [], update: [], remove: [1] }).text).toBe("1 change: 1 removed");
    expect(changeSummary({ create: [], update: [], remove: [] })).toEqual({ total: 0, text: "" });
  });
});
