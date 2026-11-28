/**
 * Google sign-in (Google Identity Services, token model) and the few Calendar API calls the app needs.
 * Runs entirely in the browser: no server of ours, and the access token is kept in memory only.
 *
 * Narrowest scopes that do the job (developers.google.com/workspace/calendar/api/auth):
 *  - calendar.calendarlist.readonly  pick which calendars count as busy
 *  - calendar.freebusy               busy times only: never titles, people or places
 *  - calendar.app.created            the app's own "Easy Timetable" calendar and its events, nothing else
 */
import { MARKER, diffEvents } from "./plan-to-events.js";

export const SCOPES = [
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
  "https://www.googleapis.com/auth/calendar.freebusy",
  "https://www.googleapis.com/auth/calendar.app.created",
];
export const APP_CALENDAR_NAME = "Easy Timetable";
/** Planning needs these two; without the third (calendar.app.created) the app plans but can't write. */
export const READ_SCOPES = SCOPES.slice(0, 2);
export const WRITE_SCOPE = SCOPES[2];
const API = "https://www.googleapis.com/calendar/v3";
const GIS_SRC = "https://accounts.google.com/gsi/client";

/* ---------- sign-in ---------- */

let gisLoading = null;
/** Loads the Google Identity Services script once. */
export function loadGis(doc = document) {
  if (globalThis.google?.accounts?.oauth2) return Promise.resolve();
  if (!gisLoading) {
    gisLoading = new Promise((resolve, reject) => {
      const s = doc.createElement("script");
      s.src = GIS_SRC;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => { gisLoading = null; reject(new Error("Couldn't load Google sign-in. Check your connection.")); };
      doc.head.appendChild(s);
    });
  }
  return gisLoading;
}

/**
 * @param {{ clientId: string, oauth2?: object, now?: () => number }} opts  oauth2 defaults to google.accounts.oauth2
 * A grant with both read scopes but without calendar.app.created is accepted: the app plans read-only and
 * canWrite() says so; getToken({ interactive: true, askAgain: true }) asks for the missing permission again.
 * A grant missing a read scope is refused, with `missing` listing what's absent.
 * @returns {{ getToken(opts?: { interactive?: boolean, askAgain?: boolean }): Promise<string>, signOut(): void, hasToken(): boolean,
 *   canWrite(): boolean, grantedScopes(): string[] }}
 */
export function createAuth({ clientId, oauth2 = globalThis.google?.accounts?.oauth2, now = () => Date.now() }) {
  if (!clientId) throw new Error("Missing Google OAuth client id.");
  let token = null;
  let expiresAt = 0;
  let pending = null;
  let granted = [];
  const client = oauth2.initTokenClient({
    client_id: clientId,
    scope: SCOPES.join(" "),
    callback: () => {}, // replaced per request below
  });
  return {
    hasToken: () => !!token && now() < expiresAt,
    canWrite: () => granted.includes(WRITE_SCOPE),
    grantedScopes: () => [...granted],
    /**
     * Interactive: may open Google's consent popup (call from a click). Silent: no popup; fails if consent is needed.
     * askAgain: show the consent screen even with a valid token, to ask for a permission that was left out.
     */
    getToken({ interactive = false, askAgain = false } = {}) {
      if (!askAgain && token && now() < expiresAt - 60_000) return Promise.resolve(token);
      if (pending) return pending;
      pending = new Promise((resolve, reject) => {
        client.callback = (resp) => {
          pending = null;
          if (resp?.error || !resp?.access_token) { reject(new Error(resp?.error_description || resp?.error || "Google sign-in failed.")); return; }
          const got = String(resp.scope ?? "").split(" ");
          const missing = SCOPES.filter((s) => !got.includes(s));
          if (READ_SCOPES.some((s) => !got.includes(s))) { reject(Object.assign(new Error("Some calendar permissions weren't granted."), { missing })); return; }
          granted = SCOPES.filter((s) => got.includes(s));
          token = resp.access_token;
          expiresAt = now() + Number(resp.expires_in ?? 3600) * 1000;
          resolve(token);
        };
        client.error_callback = (err) => { pending = null; reject(new Error(err?.message || err?.type || "Google sign-in was closed.")); };
        client.requestAccessToken({ prompt: askAgain ? "consent" : interactive ? "" : "none" });
      });
      return pending;
    },
    signOut() {
      if (token && oauth2.revoke) oauth2.revoke(token, () => {});
      token = null;
      expiresAt = 0;
      granted = [];
    },
  };
}

/* ---------- Calendar API ---------- */

export class CalendarApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * @param {{ getToken: () => Promise<string>, fetchImpl?: typeof fetch }} deps
 */
export function createCalendarApi({ getToken, fetchImpl = globalThis.fetch.bind(globalThis) }) {
  async function call(method, path, { query, body } = {}) {
    const url = new URL(API + path);
    for (const [k, v] of Object.entries(query ?? {})) if (v != null) url.searchParams.set(k, String(v));
    const res = await fetchImpl(url.toString(), {
      method,
      headers: { Authorization: `Bearer ${await getToken()}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 204) return null;
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new CalendarApiError(res.status, data?.error?.message || `Google Calendar error ${res.status}`);
    return data;
  }

  return {
    /** Calendars the owner can pick from: id, name, colour, whether it's their main one. */
    async listCalendars() {
      const items = [];
      let pageToken;
      do {
        const data = await call("GET", "/users/me/calendarList", { query: { pageToken, maxResults: 250 } });
        items.push(...(data.items ?? []));
        pageToken = data.nextPageToken;
      } while (pageToken);
      return items.map((c) => ({ id: c.id, name: c.summaryOverride || c.summary, color: c.backgroundColor, primary: !!c.primary, accessRole: c.accessRole }));
    },

    /** Busy intervals across the given calendars, as { startMs, endMs, allDay:false } for free-from-busy. */
    async busyTimes({ calendarIds, timeMin, timeMax, timeZone }) {
      const data = await call("POST", "/freeBusy", {
        body: { timeMin: new Date(timeMin).toISOString(), timeMax: new Date(timeMax).toISOString(), timeZone, items: calendarIds.map((id) => ({ id })) },
      });
      const busy = [];
      const errors = [];
      for (const [id, cal] of Object.entries(data.calendars ?? {})) {
        if (cal.errors?.length) errors.push({ id, reason: cal.errors[0].reason });
        for (const b of cal.busy ?? []) busy.push({ startMs: Date.parse(b.start), endMs: Date.parse(b.end), allDay: false });
      }
      return { busy, errors };
    },

    /** The app's own calendar: reuses the one whose id we stored, else creates it. */
    async ensureAppCalendar({ knownId, timeZone }) {
      if (knownId) {
        try {
          const c = await call("GET", `/calendars/${encodeURIComponent(knownId)}`);
          return c.id;
        } catch (e) {
          if (!(e instanceof CalendarApiError) || (e.status !== 404 && e.status !== 403)) throw e;
        }
      }
      const created = await call("POST", "/calendars", { body: { summary: APP_CALENDAR_NAME, description: "Tasks and surprises planned by Easy Timetable.", timeZone } });
      return created.id;
    },

    /** Deletes the app's own calendar (calendar.app.created allows it for the one we made). Already gone is fine. */
    async deleteAppCalendar({ calendarId }) {
      try {
        await call("DELETE", `/calendars/${encodeURIComponent(calendarId)}`);
      } catch (e) {
        if (!(e instanceof CalendarApiError) || (e.status !== 404 && e.status !== 410)) throw e;
      }
    },

    /** Our events in the app calendar between two instants (wall-clock times in timeZone). */
    async listOurEvents({ calendarId, timeMin, timeMax, timeZone }) {
      const items = [];
      let pageToken;
      do {
        const data = await call("GET", `/calendars/${encodeURIComponent(calendarId)}/events`, {
          query: { timeMin: new Date(timeMin).toISOString(), timeMax: new Date(timeMax).toISOString(), timeZone, singleEvents: true, showDeleted: false, privateExtendedProperty: `${MARKER}=1`, maxResults: 2500, pageToken },
        });
        items.push(...(data.items ?? []));
        pageToken = data.nextPageToken;
      } while (pageToken);
      return items;
    },

    /**
     * Makes the app calendar match `desired` for the given days.
     * An id we used before and later deleted can't be inserted again (409), so that case revives it with an update.
     * `changes` (from ownerChanges) keeps what the owner moved, deleted or renamed in Google.
     * `writtenIds` in the result is what the caller should remember for the next ownerChanges().
     * @returns {{ created: number, updated: number, removed: number, unchanged: number, pinned: number, skippedDeleted: number, failed: Array<{ id: string, error: string }>, writtenIds: string[] }}
     */
    async writeWeek({ calendarId, desired, existing, days, changes = null, writtenIds = [] }) {
      const diff = diffEvents(existing, desired, days, changes);
      const result = { created: 0, updated: 0, removed: 0, unchanged: diff.unchanged, pinned: diff.pinned, skippedDeleted: diff.skippedDeleted, failed: [], writtenIds: [] };
      const ids = new Set(writtenIds);
      for (const d of changes?.deleted ?? []) ids.delete(d); // the owner deleted it: forget it, never recreate
      for (const ev of existing) if (ev?.extendedProperties?.private?.[MARKER] === "1" && ev.status !== "cancelled") ids.add(ev.id);
      const cal = `/calendars/${encodeURIComponent(calendarId)}/events`;
      for (const ev of diff.create) {
        try {
          await call("POST", cal, { body: ev });
          result.created += 1;
          ids.add(ev.id);
        } catch (e) {
          if (e instanceof CalendarApiError && e.status === 409) {
            try { await call("PUT", `${cal}/${ev.id}`, { body: { ...ev, status: "confirmed" } }); result.created += 1; ids.add(ev.id); continue; }
            catch (e2) { result.failed.push({ id: ev.id, error: e2.message }); continue; }
          }
          result.failed.push({ id: ev.id, error: e.message });
        }
      }
      for (const ev of diff.update) {
        try { await call("PUT", `${cal}/${ev.id}`, { body: ev }); result.updated += 1; }
        catch (e) { result.failed.push({ id: ev.id, error: e.message }); }
      }
      for (const ev of diff.remove) {
        try { await call("DELETE", `${cal}/${ev.id}`); result.removed += 1; ids.delete(ev.id); }
        catch (e) {
          if (e instanceof CalendarApiError && e.status === 410) { result.removed += 1; ids.delete(ev.id); continue; } // already gone
          result.failed.push({ id: ev.id, error: e.message });
        }
      }
      result.writtenIds = [...ids];
      return result;
    },
  };
}
