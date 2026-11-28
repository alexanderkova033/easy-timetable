/**
 * An in-memory Google for tests and demos: a fake Google Identity Services token client (`oauth2`) and a
 * fake Calendar REST API (`fetch`). The app's real createAuth() and createCalendarApi() run on top of it,
 * so everything above the network (sign-in, free/busy, writing, pins) is exercised as it would be.
 *
 * The page turns it on by setting window.__ET_GOOGLE_FAKE before the app loads (see schedule-app.js).
 * State can be kept in sessionStorage so a reload sees the same "Google" (persistKey).
 * `control` lets a test act like the owner in Google: move, rename or delete our events, add busy time,
 * delete the app calendar, or refuse permissions.
 */
import { SCOPES } from "./google-api.js";

const pad = n => String(n).padStart(2, "0");

/** "2026-12-08T09:00:00" (local wall clock) → ms */
function wallToMs(dt) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(dt ?? ""));
  if (!m) return NaN;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0)).getTime();
}

/** ms → "2026-12-08T09:00:00+01:00", the way Google returns event times */
function msToGoogle(ms) {
  const d = new Date(ms);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const o = Math.abs(off);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(o / 60))}:${pad(o % 60)}`;
}

/** Event start/end as ms, whether written as wall clock or with an offset */
function timeMs(t) {
  const s = String(t?.dateTime ?? "");
  return /[+-]\d{2}:\d{2}$|Z$/.test(s) ? Date.parse(s) : wallToMs(s);
}

function defaultState() {
  return {
    account: "alex@example.com",
    calendars: [
      { id: "alex@example.com", summary: "alex@example.com", backgroundColor: "#7986cb", primary: true, accessRole: "owner" },
      { id: "work@group.calendar.google.com", summary: "Work", backgroundColor: "#33b679", accessRole: "owner" },
      { id: "holidays@group.v.calendar.google.com", summary: "Holidays", backgroundColor: "#f4511e", accessRole: "reader" },
    ],
    busy: {}, // calendarId → [{ start: wall clock, end: wall clock }]
    appCalendars: {}, // id → { id, summary, events: { [eventId]: event } }
    nextId: 1,
    grantScopes: null, // null = all; else the scopes the "owner" ticks on the consent screen
    nextAuthError: null, // "popup_closed" | "popup_failed_to_open" | "access_denied"
    failNext: 0, // the next N API calls answer 503
    requests: [],
  };
}

/**
 * @param {{ seed?: object, persistKey?: string | null, storage?: Storage | null }} [opts]
 */
export function createFakeGoogle({ seed = {}, persistKey = null, storage = globalThis.sessionStorage ?? null } = {}) {
  let state = null;
  if (persistKey && storage) {
    try {
      state = JSON.parse(storage.getItem(persistKey) || "null");
    } catch {
      state = null;
    }
  }
  if (!state) state = { ...defaultState(), ...seed };
  const save = () => {
    if (persistKey && storage) storage.setItem(persistKey, JSON.stringify(state));
  };
  save();

  /* ---------- the token client ---------- */
  const oauth2 = {
    initTokenClient() {
      const client = {
        callback: () => {},
        error_callback: null,
        requestAccessToken() {
          const err = state.nextAuthError;
          state.nextAuthError = null;
          save();
          queueMicrotask(() => {
            if (err === "popup_closed" || err === "popup_failed_to_open") client.error_callback?.({ type: err });
            else if (err) client.callback({ error: err });
            else client.callback({ access_token: `fake-token-${Date.now()}`, expires_in: 3600, scope: (state.grantScopes ?? SCOPES).join(" ") });
          });
        },
      };
      return client;
    },
    revoke(_token, done) {
      state.revoked = (state.revoked ?? 0) + 1;
      save();
      done?.();
    },
  };

  /* ---------- the REST API ---------- */
  const json = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
  const appCal = id => state.appCalendars[id] ?? null;

  async function fakeFetch(urlStr, init = {}) {
    const url = new URL(urlStr);
    const method = (init.method ?? "GET").toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;
    const path = decodeURIComponent(url.pathname.replace(/^\/calendar\/v3/, ""));
    state.requests.push(`${method} ${path}`);
    if (state.failNext > 0) {
      state.failNext -= 1;
      save();
      return json(503, { error: { message: "Backend Error" } });
    }
    try {
      if (method === "GET" && path === "/users/me/calendarList") {
        const items = [
          ...state.calendars,
          ...Object.values(state.appCalendars).map(c => ({ id: c.id, summary: c.summary, backgroundColor: "#4285f4", accessRole: "owner" })),
        ];
        return json(200, { items });
      }
      if (method === "POST" && path === "/freeBusy") {
        const tMin = Date.parse(body.timeMin);
        const tMax = Date.parse(body.timeMax);
        const calendars = {};
        for (const { id } of body.items ?? []) {
          const list = (state.busy[id] ?? [])
            .map(b => ({ s: wallToMs(b.start), e: wallToMs(b.end) }))
            .filter(b => b.e > tMin && b.s < tMax)
            .map(b => ({ start: new Date(b.s).toISOString(), end: new Date(b.e).toISOString() }));
          calendars[id] = { busy: list };
        }
        return json(200, { calendars });
      }
      let m = /^\/calendars\/([^/]+)$/.exec(path);
      if (m && method === "GET") {
        const c = appCal(m[1]);
        return c ? json(200, { id: c.id, summary: c.summary }) : json(404, { error: { message: "Not Found" } });
      }
      if (m && method === "DELETE") {
        if (!appCal(m[1])) return json(404, { error: { message: "Not Found" } });
        delete state.appCalendars[m[1]];
        return json(204, null);
      }
      if (path === "/calendars" && method === "POST") {
        const id = `et${state.nextId++}@group.calendar.google.com`;
        state.appCalendars[id] = { id, summary: body.summary, events: {} };
        return json(200, { id, summary: body.summary });
      }
      m = /^\/calendars\/([^/]+)\/events$/.exec(path);
      if (m) {
        const c = appCal(m[1]);
        if (!c) return json(404, { error: { message: "Not Found" } });
        if (method === "GET") {
          const tMin = Date.parse(url.searchParams.get("timeMin"));
          const tMax = Date.parse(url.searchParams.get("timeMax"));
          const prop = url.searchParams.get("privateExtendedProperty");
          const [pk, pv] = prop ? prop.split("=") : [];
          const items = Object.values(c.events)
            .filter(ev => ev.status !== "cancelled")
            .filter(ev => !pk || ev.extendedProperties?.private?.[pk] === pv)
            .filter(ev => timeMs(ev.end) > tMin && timeMs(ev.start) < tMax)
            .map(ev => ({ ...ev, start: { ...ev.start, dateTime: msToGoogle(timeMs(ev.start)) }, end: { ...ev.end, dateTime: msToGoogle(timeMs(ev.end)) } }));
          return json(200, { items });
        }
        if (method === "POST") {
          if (c.events[body.id]) return json(409, { error: { message: "The requested identifier already exists." } });
          c.events[body.id] = { ...body, status: "confirmed" };
          return json(200, c.events[body.id]);
        }
      }
      m = /^\/calendars\/([^/]+)\/events\/([^/]+)$/.exec(path);
      if (m) {
        const c = appCal(m[1]);
        if (!c) return json(404, { error: { message: "Not Found" } });
        const ev = c.events[m[2]];
        if (method === "PUT") {
          c.events[m[2]] = { ...body, id: m[2], status: body.status ?? "confirmed" };
          return json(200, c.events[m[2]]);
        }
        if (method === "DELETE") {
          if (!ev || ev.status === "cancelled") return json(410, { error: { message: "Resource has been deleted" } });
          ev.status = "cancelled";
          return json(204, null);
        }
      }
      return json(400, { error: { message: `Fake Google doesn't know ${method} ${path}` } });
    } finally {
      save();
    }
  }

  /* ---------- the owner's own actions in "Google" ---------- */
  const ours = () => Object.values(state.appCalendars).flatMap(c => Object.values(c.events).map(ev => ({ c, ev })));
  const findEvent = pred => ours().find(({ ev }) => ev.status !== "cancelled" && pred(ev));
  const control = {
    state: () => JSON.parse(JSON.stringify(state)),
    /** Our live events, simplified: { id, summary, start, end } (wall clock). */
    events: () =>
      ours()
        .filter(({ ev }) => ev.status !== "cancelled")
        .map(({ ev }) => ({ id: ev.id, summary: ev.summary, start: String(ev.start.dateTime).slice(0, 19), end: String(ev.end.dateTime).slice(0, 19), kind: ev.extendedProperties?.private?.kind })),
    addBusy(calendarId, start, end) {
      (state.busy[calendarId] ??= []).push({ start, end });
      save();
    },
    clearBusy(calendarId) {
      state.busy[calendarId] = [];
      save();
    },
    /** Move an event the way the owner would drag it in Google (new wall-clock start/end). */
    moveEvent(match, start, end) {
      const hit = findEvent(ev => ev.id === match || ev.summary === match);
      if (!hit) return false;
      hit.ev.start = { ...hit.ev.start, dateTime: start };
      hit.ev.end = { ...hit.ev.end, dateTime: end };
      save();
      return hit.ev.id;
    },
    renameEvent(match, title) {
      const hit = findEvent(ev => ev.id === match || ev.summary === match);
      if (!hit) return false;
      hit.ev.summary = title;
      save();
      return hit.ev.id;
    },
    deleteEvent(match) {
      const hit = findEvent(ev => ev.id === match || ev.summary === match);
      if (!hit) return false;
      hit.ev.status = "cancelled";
      save();
      return hit.ev.id;
    },
    deleteAppCalendar() {
      state.appCalendars = {};
      save();
    },
    grant(scopes) {
      state.grantScopes = scopes;
      save();
    },
    failAuth(kind) {
      state.nextAuthError = kind;
      save();
    },
    failNext(n = 1) {
      state.failNext = n;
      save();
    },
    requests: () => [...state.requests],
  };

  return { oauth2, fetch: fakeFetch, control };
}
