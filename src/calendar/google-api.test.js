import { describe, it, expect } from "vitest";
import { createAuth, createCalendarApi, SCOPES, CalendarApiError } from "./google-api.js";
import { MARKER } from "./plan-to-events.js";

/* A fake Google Identity Services token client. */
function fakeOauth2(responses) {
  const calls = [];
  return {
    calls,
    revoked: [],
    initTokenClient(cfg) {
      const client = {
        callback: cfg.callback,
        error_callback: null,
        requestAccessToken(opts) {
          calls.push(opts);
          const r = responses.shift();
          queueMicrotask(() => (r?.popupClosed ? client.error_callback?.({ type: "popup_closed" }) : client.callback(r)));
        },
      };
      return client;
    },
    revoke(token) { this.revoked.push(token); },
  };
}

describe("sign-in", () => {
  const ok = { access_token: "tok1", expires_in: 3600, scope: SCOPES.join(" ") };

  it("asks once, reuses the token until close to expiry, then asks again", async () => {
    let t = 0;
    const o = fakeOauth2([ok, { ...ok, access_token: "tok2" }]);
    const auth = createAuth({ clientId: "id", oauth2: o, now: () => t });
    expect(await auth.getToken({ interactive: true })).toBe("tok1");
    t = 30 * 60_000;
    expect(await auth.getToken()).toBe("tok1");
    t = 59.5 * 60_000;
    expect(await auth.getToken()).toBe("tok2");
    expect(o.calls.map((c) => c.prompt)).toEqual(["", "none"]);
  });

  it("refuses a partial grant and says which permissions are missing", async () => {
    const auth = createAuth({ clientId: "id", oauth2: fakeOauth2([{ ...ok, scope: SCOPES[0] }]) });
    await expect(auth.getToken({ interactive: true })).rejects.toMatchObject({ missing: [SCOPES[1], SCOPES[2]] });
  });

  it("accepts a read-only grant: it plans, canWrite() is false, and askAgain shows the consent screen", async () => {
    const o = fakeOauth2([{ ...ok, scope: SCOPES.slice(0, 2).join(" ") }, { ...ok, access_token: "tok2" }]);
    const auth = createAuth({ clientId: "id", oauth2: o });
    expect(await auth.getToken({ interactive: true })).toBe("tok1");
    expect(auth.canWrite()).toBe(false);
    expect(auth.grantedScopes()).toEqual(SCOPES.slice(0, 2));
    expect(await auth.getToken({ interactive: true, askAgain: true })).toBe("tok2");
    expect(o.calls.map((c) => c.prompt)).toEqual(["", "consent"]);
    expect(auth.canWrite()).toBe(true);
  });

  it("still refuses a grant without a read permission", async () => {
    const auth = createAuth({ clientId: "id", oauth2: fakeOauth2([{ ...ok, scope: [SCOPES[0], SCOPES[2]].join(" ") }]) });
    await expect(auth.getToken({ interactive: true })).rejects.toMatchObject({ missing: [SCOPES[1]] });
  });

  it("reports a closed popup and an error response", async () => {
    await expect(createAuth({ clientId: "id", oauth2: fakeOauth2([{ popupClosed: true }]) }).getToken({ interactive: true })).rejects.toThrow(/closed/);
    await expect(createAuth({ clientId: "id", oauth2: fakeOauth2([{ error: "access_denied" }]) }).getToken({ interactive: true })).rejects.toThrow("access_denied");
  });

  it("sign-out revokes and forgets the token", async () => {
    const o = fakeOauth2([ok]);
    const auth = createAuth({ clientId: "id", oauth2: o });
    await auth.getToken({ interactive: true });
    auth.signOut();
    expect(o.revoked).toEqual(["tok1"]);
    expect(auth.hasToken()).toBe(false);
  });
});

/* A fake fetch: routes by "METHOD /path" to handlers, and records every request. */
function fakeFetch(routes) {
  const log = [];
  const fn = async (url, init) => {
    const u = new URL(url);
    const key = `${init.method} ${u.pathname.replace("/calendar/v3", "")}`;
    const body = init.body ? JSON.parse(init.body) : undefined;
    log.push({ key, query: Object.fromEntries(u.searchParams), body, auth: init.headers.Authorization });
    const h = routes[key];
    const [status, data] = h ? h({ query: Object.fromEntries(u.searchParams), body }) : [404, { error: { message: "no route " + key } }];
    return { ok: status >= 200 && status < 300, status, json: async () => data };
  };
  fn.log = log;
  return fn;
}
const api = (routes) => {
  const f = fakeFetch(routes);
  return { f, cal: createCalendarApi({ getToken: async () => "tok", fetchImpl: f }) };
};

describe("Calendar API", () => {
  it("lists calendars across pages", async () => {
    const { cal } = api({
      "GET /users/me/calendarList": ({ query }) => (query.pageToken
        ? [200, { items: [{ id: "b", summary: "School", backgroundColor: "#f00" }] }]
        : [200, { items: [{ id: "a", summary: "Me", summaryOverride: "Mine", primary: true }], nextPageToken: "p2" }]),
    });
    expect(await cal.listCalendars()).toEqual([
      { id: "a", name: "Mine", color: undefined, primary: true, accessRole: undefined },
      { id: "b", name: "School", color: "#f00", primary: false, accessRole: undefined },
    ]);
  });

  it("reads busy times through Free/Busy, with per-calendar errors", async () => {
    const { cal, f } = api({
      "POST /freeBusy": () => [200, { calendars: {
        a: { busy: [{ start: "2026-12-01T09:00:00Z", end: "2026-12-01T10:00:00Z" }] },
        b: { errors: [{ reason: "notFound" }] },
      } }],
    });
    const r = await cal.busyTimes({ calendarIds: ["a", "b"], timeMin: "2026-11-30T00:00:00Z", timeMax: "2026-12-07T00:00:00Z", timeZone: "UTC" });
    expect(r.busy).toEqual([{ startMs: Date.parse("2026-12-01T09:00:00Z"), endMs: Date.parse("2026-12-01T10:00:00Z"), allDay: false }]);
    expect(r.errors).toEqual([{ id: "b", reason: "notFound" }]);
    expect(f.log[0].body.items).toEqual([{ id: "a" }, { id: "b" }]);
    expect(f.log[0].auth).toBe("Bearer tok");
  });

  it("reuses the stored app calendar, or creates one when it's gone", async () => {
    const exists = api({ "GET /calendars/known": () => [200, { id: "known" }] });
    expect(await exists.cal.ensureAppCalendar({ knownId: "known", timeZone: "UTC" })).toBe("known");
    const gone = api({ "GET /calendars/known": () => [404, {}], "POST /calendars": ({ body }) => [200, { id: "new", ...body }] });
    expect(await gone.cal.ensureAppCalendar({ knownId: "known", timeZone: "UTC" })).toBe("new");
    expect(gone.f.log[1].body.summary).toBe("Easy Timetable");
  });

  it("lists only our events, filtered by the marker", async () => {
    const { cal, f } = api({ "GET /calendars/c1/events": () => [200, { items: [{ id: "x" }] }] });
    expect(await cal.listOurEvents({ calendarId: "c1", timeMin: 0, timeMax: 1, timeZone: "UTC" })).toEqual([{ id: "x" }]);
    expect(f.log[0].query.privateExtendedProperty).toBe(`${MARKER}=1`);
  });

  it("writes a week: create, revive a reused id on 409, update, delete, and collect failures", async () => {
    const ev = (id, summary, extra = {}) => ({ id, summary, description: "d", start: { dateTime: "2026-12-01T09:00:00" }, end: { dateTime: "2026-12-01T10:00:00" }, transparency: "opaque", colorId: "9", ...extra });
    const mine = (e) => ({ ...e, extendedProperties: { private: { [MARKER]: "1" } } });
    const desired = [ev("etnew", "New"), ev("etreused", "Reused"), ev("etchg", "Changed"), ev("etbad", "Bad")];
    const existing = [mine(ev("etchg", "Old")), mine(ev("etold", "Old one")), mine(ev("etgone", "Already gone"))];
    const { cal, f } = api({
      "POST /calendars/c1/events": ({ body }) => (body.id === "etreused" ? [409, { error: { message: "exists" } }] : body.id === "etbad" ? [400, { error: { message: "bad event" } }] : [200, body]),
      "PUT /calendars/c1/events/etreused": ({ body }) => [200, body],
      "PUT /calendars/c1/events/etchg": ({ body }) => [200, body],
      "DELETE /calendars/c1/events/etold": () => [204, null],
      "DELETE /calendars/c1/events/etgone": () => [410, { error: { message: "gone" } }],
    });
    const r = await cal.writeWeek({ calendarId: "c1", desired, existing, days: new Set(["2026-12-01"]) });
    expect(r).toMatchObject({ created: 2, updated: 1, removed: 2, unchanged: 0, pinned: 0, skippedDeleted: 0, failed: [{ id: "etbad", error: "bad event" }] });
    expect(r.writtenIds.sort()).toEqual(["etchg", "etnew", "etreused"]);
    expect(f.log.find((l) => l.key === "PUT /calendars/c1/events/etreused").body.status).toBe("confirmed");
  });

  it("turns API errors into CalendarApiError with the status", async () => {
    const { cal } = api({ "GET /users/me/calendarList": () => [401, { error: { message: "Invalid Credentials" } }] });
    await expect(cal.listCalendars()).rejects.toBeInstanceOf(CalendarApiError);
    await expect(cal.listCalendars()).rejects.toMatchObject({ status: 401, message: "Invalid Credentials" });
  });
});
