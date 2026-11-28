import { describe, it, expect } from "vitest";
import { normalizeGoogleEvent, freeGapsForDay, weekGapsFromEvents, weekGapsFromBusy, mergeIntervals, busyMinutesForDay, normalizeCalendarSettings, gapOptionsFrom } from "./free-from-busy.js";
import { eventIdFor, eventsForWeek, diffEvents, ownerChanges, MARKER } from "./plan-to-events.js";
import { computeWeekPreviews } from "../week-plan/week-plan.js";

// Local wall-clock times, so tests pass in any time zone.
const at = (dayISO, hh, mm = 0) => {
  const [y, m, d] = dayISO.split("-").map(Number);
  return new Date(y, m - 1, d, hh, mm).toISOString();
};
const ev = (dayISO, sh, sm, eh, em, extra = {}) => ({ start: { dateTime: at(dayISO, sh, sm) }, end: { dateTime: at(dayISO, eh, em) }, ...extra });
const busy = (...events) => events.map(normalizeGoogleEvent).filter(Boolean);
const spans = (gaps) => gaps.map((g) => `${g.start}-${g.end}`);
const DAY = "2026-12-02";

describe("which events block time", () => {
  it("skips cancelled, 'free' and declined events", () => {
    expect(normalizeGoogleEvent(ev(DAY, 9, 0, 10, 0, { status: "cancelled" }))).toBeNull();
    expect(normalizeGoogleEvent(ev(DAY, 9, 0, 10, 0, { transparency: "transparent" }))).toBeNull();
    expect(normalizeGoogleEvent(ev(DAY, 9, 0, 10, 0, { attendees: [{ self: true, responseStatus: "declined" }] }))).toBeNull();
    expect(normalizeGoogleEvent(ev(DAY, 9, 0, 10, 0, { attendees: [{ self: true, responseStatus: "accepted" }] }))).not.toBeNull();
    expect(normalizeGoogleEvent({ start: {}, end: {} })).toBeNull();
  });

  it("reads all-day events with Google's exclusive end date", () => {
    const b = normalizeGoogleEvent({ start: { date: "2026-12-02" }, end: { date: "2026-12-03" } });
    expect(b.allDay).toBe(true);
    expect(busyMinutesForDay([b], "2026-12-02", { allDayBlocks: true })).toEqual([{ start: 0, end: 1440 }]);
    expect(busyMinutesForDay([b], "2026-12-03", { allDayBlocks: true })).toEqual([]);
  });
});

describe("free gaps from busy time", () => {
  it("is the day window minus events", () => {
    const gaps = freeGapsForDay(busy(ev(DAY, 9, 0, 12, 0), ev(DAY, 14, 0, 15, 30)), DAY);
    expect(spans(gaps)).toEqual(["08:00-09:00", "12:00-14:00", "15:30-22:00"]);
    expect(gaps[1]).toMatchObject({ startMinutes: 720, endMinutes: 840, duration: 120, source: "calendar" });
  });

  it("merges overlapping and touching events", () => {
    expect(mergeIntervals([{ start: 60, end: 120 }, { start: 100, end: 180 }, { start: 180, end: 200 }, { start: 300, end: 310 }]))
      .toEqual([{ start: 60, end: 200 }, { start: 300, end: 310 }]);
    expect(spans(freeGapsForDay(busy(ev(DAY, 9, 0, 11, 0), ev(DAY, 10, 0, 12, 0), ev(DAY, 12, 0, 13, 0)), DAY))).toEqual(["08:00-09:00", "13:00-22:00"]);
  });

  it("rounds edges inward to 5 minutes and drops gaps shorter than the minimum", () => {
    const gaps = freeGapsForDay(busy(ev(DAY, 8, 7, 9, 0), ev(DAY, 9, 10, 10, 2)), DAY, { minGap: 15 });
    expect(spans(gaps)).toEqual(["10:05-22:00"]); // 08:00-08:07 and 09:00-09:10 are too short
  });

  it("clips events that cross midnight to each day", () => {
    const late = { start: { dateTime: at("2026-12-01", 21, 0) }, end: { dateTime: at("2026-12-02", 9, 30) } };
    const week = weekGapsFromEvents([late], "2026-11-30");
    expect(spans(week[1])).toEqual(["08:00-21:00"]); // Tuesday
    expect(spans(week[2])).toEqual(["09:30-22:00"]); // Wednesday
  });

  it("ignores all-day events unless told they block", () => {
    const holiday = { start: { date: DAY }, end: { date: "2026-12-03" } };
    expect(spans(freeGapsForDay(busy(holiday), DAY))).toEqual(["08:00-22:00"]);
    expect(freeGapsForDay(busy(holiday), DAY, { allDayBlocks: true })).toEqual([]);
  });

  it("respects a custom window and events outside it", () => {
    const gaps = freeGapsForDay(busy(ev(DAY, 6, 0, 7, 0), ev(DAY, 23, 0, 23, 30)), DAY, { window: { start: 7 * 60, end: 21 * 60 } });
    expect(spans(gaps)).toEqual(["07:00-21:00"]);
  });

  it("a fully booked day has no gaps", () => {
    expect(freeGapsForDay(busy(ev(DAY, 7, 0, 23, 0)), DAY)).toEqual([]);
  });

  it("feeds straight into the week preview", () => {
    const gapsByDay = weekGapsFromEvents([ev("2026-11-30", 9, 0, 17, 0)], "2026-11-30");
    const w = computeWeekPreviews({ gapsByDay, tasks: [{ id: 1, name: "Read", min: 30, max: 30 }], generationStyle: "compact", keepBuffer: false, planWeekMondayISO: "2026-11-30", weekStartsOn: 1 });
    expect(w.previewsByDay.get(0).scheduled[0]).toMatchObject({ taskName: "Read", start: "08:00", end: "08:30" });
  });
});

describe("plan → calendar events", () => {
  const MON = "2026-11-30";
  const gapsByDay = Array.from({ length: 7 }, (_, i) => (i < 2 ? [{ id: i, startMinutes: 540, endMinutes: 660, start: "09:00", end: "11:00", duration: 120 }] : []));
  const w = computeWeekPreviews({ gapsByDay, tasks: [{ id: 7, name: "Homework", min: 60, max: 60 }], generationStyle: "compact", keepBuffer: false, planWeekMondayISO: MON, weekStartsOn: 1 });
  const surprises = new Map([[1, { block: { itemId: "a", name: "Kite flying", theme: "Outdoors day", startMinutes: 615, endMinutes: 645 } }]]);
  const make = (extra = {}) => eventsForWeek({ timetableId: "p1", planMondayISO: MON, orderedDayIndices: w.orderedDayIndices, previewsByDay: w.previewsByDay, surprisesByDay: surprises, timeZone: "Europe/London", ...extra });

  it("makes Google-valid, stable ids", () => {
    const id = eventIdFor("p1|2026-11-30|task|7|1");
    expect(id).toMatch(/^[0-9a-v]{5,1024}$/);
    expect(id).toBe(eventIdFor("p1|2026-11-30|task|7|1"));
    expect(id).not.toBe(eventIdFor("p1|2026-11-30|task|7|2"));
    expect(id).not.toBe(eventIdFor("p2|2026-11-30|task|7|1"));
  });

  it("writes tasks as busy and surprises as free, with local times and a time zone", () => {
    const events = make();
    expect(events.map((e) => e.summary)).toEqual(["Homework", "Homework", "✦ Kite flying"]);
    const [mon, , surprise] = events;
    expect(mon).toMatchObject({ start: { dateTime: "2026-11-30T09:00:00", timeZone: "Europe/London" }, end: { dateTime: "2026-11-30T10:00:00" }, transparency: "opaque", colorId: "9" });
    expect(surprise).toMatchObject({ start: { dateTime: "2026-12-01T10:15:00" }, transparency: "transparent", colorId: "5" });
    expect(surprise.description).toContain("Outdoors day");
    expect(surprise.extendedProperties.private[MARKER]).toBe("1");
    expect(surprise.reminders).toEqual({ useDefault: false, overrides: [] });
  });

  it("adds a 10-minute popup reminder to tasks only when asked; surprises never get one", () => {
    expect(make().every((e) => e.reminders.overrides.length === 0)).toBe(true);
    const events = make({ remindMinutes: 10 });
    const tasks = events.filter((e) => e.extendedProperties.private.kind === "task");
    const surprises = events.filter((e) => e.extendedProperties.private.kind === "surprise");
    expect(tasks.every((e) => e.reminders.useDefault === false && e.reminders.overrides.length === 1 && e.reminders.overrides[0].method === "popup" && e.reminders.overrides[0].minutes === 10)).toBe(true);
    expect(surprises.every((e) => e.reminders.overrides.length === 0)).toBe(true);
  });

  it("turning reminders on or off counts as a change to write", () => {
    const written = make();
    const desired = make({ remindMinutes: 10 });
    const days = new Set(written.map((e) => e.start.dateTime.slice(0, 10)));
    const diff = diffEvents(written, desired, days);
    expect(diff.update.filter((e) => e.extendedProperties.private.kind === "task")).toHaveLength(2);
    expect(diff.unchanged).toBe(1);
    expect(diffEvents(written, make(), days)).toMatchObject({ update: [], unchanged: 3 });
  });

  it("skips days before fromISO", () => {
    expect(make({ fromISO: "2026-12-01" }).map((e) => e.start.dateTime.slice(0, 10))).toEqual(["2026-12-01", "2026-12-01"]);
  });

  it("the same surprise slot keeps its id when rerolled, so it's replaced, not duplicated", () => {
    const before = make()[2];
    const rerolled = new Map([[1, { block: { itemId: "b", name: "Bake bread", startMinutes: 600, endMinutes: 660 } }]]);
    const after = make({ surprisesByDay: rerolled })[2];
    expect(after.id).toBe(before.id);
    expect(after.summary).toBe("✦ Bake bread");
  });
});

describe("diff against the calendar", () => {
  const desired = [
    { id: "eta", summary: "A", description: "d", start: { dateTime: "2026-11-30T09:00:00" }, end: { dateTime: "2026-11-30T10:00:00" }, transparency: "opaque", colorId: "9" },
    { id: "etb", summary: "B", description: "d", start: { dateTime: "2026-11-30T11:00:00" }, end: { dateTime: "2026-11-30T12:00:00" }, transparency: "opaque", colorId: "9" },
  ];
  const mine = (e, extra = {}) => ({ ...e, extendedProperties: { private: { [MARKER]: "1" } }, ...extra });

  it("creates what's missing, updates what changed, removes what's no longer planned", () => {
    const existing = [
      mine(desired[0], { start: { dateTime: "2026-11-30T09:00:00+00:00" }, end: { dateTime: "2026-11-30T10:00:00+00:00" } }), // same, with offset
      mine({ ...desired[1], summary: "Old name" }), // renamed task: needs an update
      mine({ id: "etc", summary: "Gone", start: { dateTime: "2026-11-30T15:00:00+00:00" }, end: { dateTime: "2026-11-30T16:00:00+00:00" } }),
    ];
    const d = diffEvents(existing, desired, new Set(["2026-11-30"]));
    expect(d.unchanged).toBe(1);
    expect(d.update.map((e) => e.id)).toEqual(["etb"]);
    expect(d.create).toEqual([]);
    expect(d.remove.map((e) => e.id)).toEqual(["etc"]);
  });

  it("never touches events without our marker, or ours on days not being written", () => {
    const existing = [
      { id: "own", summary: "Dentist", start: { dateTime: "2026-11-30T15:00:00+00:00" }, end: { dateTime: "2026-11-30T16:00:00+00:00" } },
      mine({ id: "etz", summary: "Tuesday task", start: { dateTime: "2026-12-01T09:00:00+00:00" }, end: { dateTime: "2026-12-01T10:00:00+00:00" } }),
    ];
    const d = diffEvents(existing, desired, new Set(["2026-11-30"]));
    expect(d.create.map((e) => e.id)).toEqual(["eta", "etb"]);
    expect(d.remove).toEqual([]);
  });
});

describe("calendar settings (calendar.md defaults)", () => {
  it("leaves room around events", () => {
    const gaps = freeGapsForDay(busy(ev(DAY, 12, 0, 13, 0)), DAY, { room: 10, minGap: 30 });
    expect(spans(gaps)).toEqual(["08:00-11:50", "13:10-22:00"]);
  });

  it("weekends can have their own window", () => {
    const week = weekGapsFromBusy([], "2026-11-30", { window: { start: 480, end: 1320 }, weekendWindow: { start: 600, end: 1320 } });
    expect(spans(week[4])).toEqual(["08:00-22:00"]); // Friday
    expect(spans(week[5])).toEqual(["10:00-22:00"]); // Saturday
    expect(spans(week[6])).toEqual(["10:00-22:00"]);
  });

  it("normalizes settings to Design's choices and defaults", () => {
    expect(normalizeCalendarSettings(undefined)).toEqual({
      window: { start: 480, end: 1320 }, weekendOwnWindow: false, weekendWindow: { start: 600, end: 1320 }, minGap: 30, room: 10, allDayBlocks: false,
    });
    expect(normalizeCalendarSettings({ minGap: 20, room: 5, window: { start: 900, end: 910 } })).toMatchObject({ minGap: 30, room: 10, window: { start: 480, end: 1320 } });
    expect(gapOptionsFrom({ weekendOwnWindow: true, minGap: 45, room: 0 })).toEqual({
      window: { start: 480, end: 1320 }, weekendWindow: { start: 600, end: 1320 }, minGap: 45, room: 0, allDayBlocks: false,
    });
    expect(gapOptionsFrom({}).weekendWindow).toBeNull();
  });
});

describe("what the owner changed in Google (calendar.md §6)", () => {
  const MON = "2026-11-30";
  const gapsByDay = Array.from({ length: 7 }, (_, i) => (i === 0 ? [{ id: 1, startMinutes: 540, endMinutes: 720, start: "09:00", end: "12:00", duration: 180 }] : []));
  const tasks = [{ id: 1, name: "Gym", min: 60, max: 60 }, { id: 2, name: "Read", min: 30, max: 30 }];
  const w = computeWeekPreviews({ gapsByDay, tasks, generationStyle: "compact", keepBuffer: false, planWeekMondayISO: MON, weekStartsOn: 1 });
  const desired = eventsForWeek({ timetableId: "p1", planMondayISO: MON, orderedDayIndices: w.orderedDayIndices, previewsByDay: w.previewsByDay, timeZone: "UTC" });
  // What Google returns for an event we wrote: the same fields, with an offset on the times.
  const asGoogle = (e, patch = {}) => ({ ...e, start: { dateTime: `${e.start.dateTime}+00:00` }, end: { dateTime: `${e.end.dateTime}+00:00` }, ...patch });
  const [gym, read] = desired;

  it("records what we wrote on each event", () => {
    expect(gym.extendedProperties.private).toMatchObject({ wStart: "2026-11-30T09:00:00", wEnd: "2026-11-30T10:00:00", wTitle: "Gym" });
  });

  it("nothing changed → nothing reported, and the diff is all unchanged", () => {
    const existing = [asGoogle(gym), asGoogle(read)];
    const changes = ownerChanges(existing, { writtenIds: [gym.id, read.id] });
    expect(changes).toEqual({ moved: [], renamed: [], deleted: [] });
    expect(diffEvents(existing, desired, new Set([MON]), changes)).toMatchObject({ create: [], update: [], remove: [], unchanged: 2 });
  });

  it("a moved event is pinned: never updated or removed, even if the plan wants it elsewhere", () => {
    const existing = [asGoogle(gym, { start: { dateTime: "2026-11-30T18:00:00+00:00" }, end: { dateTime: "2026-11-30T19:00:00+00:00" } }), asGoogle(read)];
    const changes = ownerChanges(existing, { writtenIds: [gym.id, read.id] });
    expect(changes.moved).toEqual([{ id: gym.id, kind: "task", key: gym.extendedProperties.private.key, dayISO: MON, startMinutes: 1080, endMinutes: 1140, summary: "Gym" }]);
    const d = diffEvents(existing, desired, new Set([MON]), changes);
    expect(d).toMatchObject({ create: [], update: [], remove: [], pinned: 1, unchanged: 1 });
  });

  it("a deleted event isn't put back", () => {
    const changes = ownerChanges([asGoogle(read)], { writtenIds: [gym.id, read.id] });
    expect(changes.deleted).toEqual([gym.id]);
    const d = diffEvents([asGoogle(read)], desired, new Set([MON]), changes);
    expect(d).toMatchObject({ create: [], skippedDeleted: 1, unchanged: 1 });
  });

  it("a renamed event keeps Google's title, also when its time is updated", () => {
    const existing = [asGoogle(gym, { summary: "Gym with Sam" }), asGoogle(read)];
    const changes = ownerChanges(existing, { writtenIds: [gym.id, read.id] });
    expect(changes.renamed).toEqual([{ id: gym.id, title: "Gym with Sam" }]);
    expect(diffEvents(existing, desired, new Set([MON]), changes)).toMatchObject({ update: [], unchanged: 2 });
    const later = desired.map((e) => (e.id === gym.id ? { ...e, start: { dateTime: "2026-11-30T09:30:00" }, end: { dateTime: "2026-11-30T10:30:00" } } : e));
    const d = diffEvents(existing, later, new Set([MON]), changes);
    expect(d.update).toHaveLength(1);
    expect(d.update[0].summary).toBe("Gym with Sam");
  });
});
