import { describe, it, expect } from "vitest";
import { createFakeGoogle } from "./fake-google.js";
import { createAuth, createCalendarApi, SCOPES } from "./google-api.js";
import { ownerChanges, diffEvents, eventIdFor } from "./plan-to-events.js";

const TZ = "Europe/London";
const week = { timeMin: new Date(2026, 11, 7).getTime(), timeMax: new Date(2026, 11, 14).getTime(), timeZone: TZ };

function ev(id, day, start, end, summary) {
  const s = `${day}T${start}:00`;
  const e = `${day}T${end}:00`;
  return {
    id, summary, description: "d",
    start: { dateTime: s, timeZone: TZ }, end: { dateTime: e, timeZone: TZ },
    transparency: "opaque", colorId: "9", reminders: { useDefault: false, overrides: [] },
    extendedProperties: { private: { easyTimetable: "1", kind: "task", key: id, wStart: s, wEnd: e, wTitle: summary } },
  };
}

async function setup(seed) {
  const g = createFakeGoogle({ seed, storage: null });
  const auth = createAuth({ clientId: "fake", oauth2: g.oauth2 });
  const api = createCalendarApi({ getToken: () => auth.getToken(), fetchImpl: g.fetch });
  await auth.getToken({ interactive: true });
  return { g, auth, api };
}

describe("fake Google under the real API", () => {
  it("signs in with every scope, and refuses when the owner unticks one", async () => {
    const { auth } = await setup();
    expect(auth.hasToken()).toBe(true);
    const g = createFakeGoogle({ storage: null });
    g.control.grant(SCOPES.slice(0, 2));
    const a2 = createAuth({ clientId: "fake", oauth2: g.oauth2 });
    await a2.getToken({ interactive: true });
    expect(a2.canWrite()).toBe(false);
    g.control.grant([SCOPES[0], SCOPES[2]]);
    await expect(createAuth({ clientId: "fake", oauth2: g.oauth2 }).getToken({ interactive: true })).rejects.toMatchObject({ missing: [SCOPES[1]] });
    g.control.failAuth("popup_closed");
    await expect(createAuth({ clientId: "fake", oauth2: g.oauth2 }).getToken({ interactive: true })).rejects.toThrow("popup_closed");
  });

  it("lists calendars and returns busy times for the ticked ones only", async () => {
    const { g, api } = await setup();
    g.control.addBusy("alex@example.com", "2026-12-08T09:00:00", "2026-12-08T10:30:00");
    g.control.addBusy("holidays@group.v.calendar.google.com", "2026-12-09T00:00:00", "2026-12-10T00:00:00");
    const cals = await api.listCalendars();
    expect(cals.find(c => c.primary).id).toBe("alex@example.com");
    const { busy } = await api.busyTimes({ calendarIds: ["alex@example.com"], ...week });
    expect(busy).toHaveLength(1);
    expect(busy[0].endMs - busy[0].startMs).toBe(90 * 60_000);
  });

  it("writes, finds nothing to change on a second pass, and keeps what the owner moved or deleted", async () => {
    const { g, api } = await setup();
    const calendarId = await api.ensureAppCalendar({ knownId: null, timeZone: TZ });
    const days = new Set(["2026-12-08", "2026-12-09"]);
    const desired = [ev(eventIdFor("a"), "2026-12-08", "09:00", "10:00", "Gym"), ev(eventIdFor("b"), "2026-12-09", "18:00", "19:00", "Spanish")];
    let existing = await api.listOurEvents({ calendarId, ...week });
    const r1 = await api.writeWeek({ calendarId, desired, existing, days, changes: ownerChanges(existing, { writtenIds: [] }), writtenIds: [] });
    expect(r1).toMatchObject({ created: 2, failed: [] });
    expect(r1.writtenIds.sort()).toEqual(desired.map(d => d.id).sort());

    existing = await api.listOurEvents({ calendarId, ...week });
    expect(diffEvents(existing, desired, days, ownerChanges(existing, { writtenIds: r1.writtenIds }))).toMatchObject({ create: [], update: [], remove: [], unchanged: 2 });

    g.control.moveEvent("Gym", "2026-12-08T17:00:00", "2026-12-08T18:00:00");
    g.control.deleteEvent("Spanish");
    existing = await api.listOurEvents({ calendarId, ...week });
    const changes = ownerChanges(existing, { writtenIds: r1.writtenIds });
    expect(changes.moved.map(m => m.summary)).toEqual(["Gym"]);
    expect(changes.deleted).toEqual([desired[1].id]);
    const r2 = await api.writeWeek({ calendarId, desired, existing, days, changes, writtenIds: r1.writtenIds });
    expect(r2).toMatchObject({ created: 0, updated: 0, pinned: 1, skippedDeleted: 1 });
    expect(g.control.events().map(e => `${e.summary} ${e.start}`)).toEqual(["Gym 2026-12-08T17:00:00"]);
  });

  it("revives a deleted id when asked to write it again (409, then update)", async () => {
    const { g, api } = await setup();
    const calendarId = await api.ensureAppCalendar({ knownId: null, timeZone: TZ });
    const d = [ev(eventIdFor("c"), "2026-12-08", "09:00", "10:00", "Read")];
    const r1 = await api.writeWeek({ calendarId, desired: d, existing: [], days: new Set(["2026-12-08"]) });
    g.control.deleteEvent("Read");
    const r2 = await api.writeWeek({ calendarId, desired: d, existing: await api.listOurEvents({ calendarId, ...week }), days: new Set(["2026-12-08"]), writtenIds: [] });
    expect(r1.created).toBe(1);
    expect(r2.created).toBe(1);
    expect(g.control.events()).toHaveLength(1);
  });

  it("deletes the app calendar (and doesn't mind if it's already gone)", async () => {
    const { g, api } = await setup();
    const id = await api.ensureAppCalendar({ knownId: null, timeZone: TZ });
    await api.deleteAppCalendar({ calendarId: id });
    expect(Object.keys(g.control.state().appCalendars)).toEqual([]);
    await expect(api.deleteAppCalendar({ calendarId: id })).resolves.toBeUndefined();
  });

  it("notices a deleted app calendar, and answers 503 when told to fail", async () => {
    const { g, api } = await setup();
    const id1 = await api.ensureAppCalendar({ knownId: null, timeZone: TZ });
    g.control.deleteAppCalendar();
    await expect(api.listOurEvents({ calendarId: id1, ...week })).rejects.toMatchObject({ status: 404 });
    const id2 = await api.ensureAppCalendar({ knownId: id1, timeZone: TZ });
    expect(id2).not.toBe(id1);
    g.control.failNext(1);
    await expect(api.listCalendars()).rejects.toMatchObject({ status: 503 });
  });
});
