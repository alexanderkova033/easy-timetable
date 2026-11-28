import { LEGACY_STORAGE_KEY, STORAGE_KEY } from "./shared/constants.js";
import { normalizePlanWeekMondayISO, mondayISOFOrCurrentWeek } from "./week-plan/plan-week.js";
import { migrateTaskList } from "./tasks/weekly-tasks.js";
import { normalizePool } from "./surprise/activity-pool.js";
import { normalizeThemes } from "./surprise/themes.js";
import { normalizeSurpriseRecord } from "./surprise/surprise.js";
import { normalizeCalendarSettings } from "./calendar/free-from-busy.js";

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const strings = (v, max) => (Array.isArray(v) ? [...new Set(v.filter(x => typeof x === "string" && x))].slice(0, max) : []);

/**
 * A timetable's Google Calendar link (design/calendar.md). The sign-in token is never stored: it lives
 * in memory only. A plan is either drawn by hand ("manual") or read from Google ("google"), never mixed;
 * the drawn gaps stay in gapsByDay either way, so switching back loses nothing.
 * - busyCalendarIds: the calendars that count as busy;
 * - appCalendarId: the "Easy Timetable" calendar the app writes to;
 * - settings: normalizeCalendarSettings() (day window, weekends, shortest gap, room around events);
 * - writtenIds: event ids we wrote and haven't removed ourselves, for ownerChanges();
 * - account: the Google account's name for the header chip (its primary calendar id);
 * - lastRead: the plan week's busy times as last read, so the plan shows offline and after a reload;
 * - frozen: what a week was written with: its free time and its sessions, which stay fixed so a later
 *   change in Google never reshuffles the week (§6);
 * - unpinned: events the owner moved in Google whose pin was dropped because the task was edited;
 * - skipped: free blocks marked "Don't plan here" (for that week only);
 * - remind: "Remind me 10 min before tasks" (off by default);
 * - manualChosen: the person chose to draw by hand (otherwise an empty plan offers Google first).
 */
export function normalizeCalendarLink(raw, { hasGaps = false } = {}) {
  const c = raw && typeof raw === "object" ? raw : {};
  const lastRead =
    c.lastRead && ISO_DAY.test(c.lastRead.mondayISO ?? "") && Array.isArray(c.lastRead.busy)
      ? {
          mondayISO: c.lastRead.mondayISO,
          at: typeof c.lastRead.at === "string" ? c.lastRead.at : null,
          busy: c.lastRead.busy
            .filter(b => Number.isFinite(b?.startMs) && Number.isFinite(b?.endMs) && b.endMs > b.startMs)
            .map(b => ({ startMs: b.startMs, endMs: b.endMs })),
        }
      : null;
  const minutes = v => Number.isFinite(v) && v >= 0 && v <= 1440;
  const frozen =
    c.frozen && ISO_DAY.test(c.frozen.mondayISO ?? "") && Array.isArray(c.frozen.gapsByDay) && c.frozen.gapsByDay.length === 7
      ? {
          mondayISO: c.frozen.mondayISO,
          gapsByDay: c.frozen.gapsByDay.map(d => (Array.isArray(d) ? d : [])),
          sessions: (Array.isArray(c.frozen.sessions) ? c.frozen.sessions : [])
            .filter(x => x && x.taskId != null && Number.isInteger(x.dayIdx) && x.dayIdx >= 0 && x.dayIdx < 7 && minutes(x.startMinutes) && minutes(x.endMinutes) && x.endMinutes > x.startMinutes)
            .map(x => ({ taskId: String(x.taskId), dayIdx: x.dayIdx, startMinutes: x.startMinutes, endMinutes: x.endMinutes })),
        }
      : null;
  const unpinned = (Array.isArray(c.unpinned) ? c.unpinned : [])
    .filter(u => typeof u?.id === "string" && ISO_DAY.test(u?.mondayISO ?? ""))
    .map(u => ({ id: u.id, mondayISO: u.mondayISO }))
    .slice(-200);
  const skipped = (Array.isArray(c.skipped) ? c.skipped : [])
    .filter(x => ISO_DAY.test(x?.dayISO ?? "") && minutes(x?.startMinutes))
    .map(x => ({ dayISO: x.dayISO, startMinutes: x.startMinutes }))
    .slice(-200);
  return {
    source: c.source === "google" ? "google" : "manual",
    busyCalendarIds: strings(c.busyCalendarIds, 50),
    appCalendarId: typeof c.appCalendarId === "string" && c.appCalendarId ? c.appCalendarId : null,
    settings: normalizeCalendarSettings(c.settings),
    writtenIds: strings(c.writtenIds, 5000),
    account: typeof c.account === "string" && c.account ? c.account : null,
    lastRead,
    frozen,
    unpinned,
    skipped,
    remind: c.remind === true,
    manualChosen: c.manualChosen === true || hasGaps,
  };
}

const APP_VERSION = 3;

/**
 * The 22 backdrops copied from Easy Poems (src/ui/backgrounds.css): Easy Writing's 7 plus Easy
 * Poems' own. `bg` and `surface` only paint the swatches in the Look panel; the real palette lives
 * in the CSS. `group` sorts the swatches under small headings (BACKGROUND_GROUPS); within a group
 * they run dark → light, at most 6, so a row of 6 never leaves one alone (Design 7b).
 * Studio ("default") follows the device's light/dark setting, as it does in Easy Poems.
 */
export const BACKGROUND_GROUPS = [
  { id: "plain", label: "Plain and paper" },
  { id: "sky", label: "Sky and night" },
  { id: "places", label: "Places" },
  { id: "seasons", label: "Seasons" },
];

export const BACKGROUND_OPTIONS = [
  { id: "dark", label: "Dark", group: "plain", scheme: "dark", bg: "#121212", surface: "#1c1c1c",
    blurb: "Flat charcoal workspace with slow ambient colour drift." },
  { id: "default", label: "Studio", group: "plain", scheme: "auto", bg: "#090f08", surface: "#182619", lightBg: "#f2f4f0", lightSurface: "#ffffff",
    blurb: "Soft sage washes. Dark or light to match your device." },
  { id: "paper", label: "Warm paper", group: "plain", scheme: "light", bg: "#f8f1e6", surface: "#ffffff" },
  { id: "parchment", label: "Old parchment", group: "plain", scheme: "light", bg: "#f5eedc", surface: "#fdfaf2" },
  { id: "linen", label: "Linen", group: "plain", scheme: "light", bg: "#ede6d4", surface: "#f5f0e0",
    blurb: "Woven cream textile with a soft tonal crescent stitched in." },
  { id: "inkwell", label: "Inkwell", group: "plain", scheme: "light", bg: "#ede7d8", surface: "#f4eee0",
    blurb: "Sumi-e crescent brushed across warm cream paper with a vermilion seal." },
  { id: "night", label: "Night garden", group: "sky", scheme: "dark", bg: "#04060c", surface: "#0b0f1a" },
  { id: "nebula", label: "Galactic arch", group: "sky", scheme: "dark", bg: "#0a0e1a", surface: "#14182a",
    blurb: "Milky Way overhead, a planet's crescent rim along the horizon." },
  { id: "aurora", label: "Aurora", group: "sky", scheme: "dark", bg: "#050810", surface: "#0c1020" },
  { id: "velvet", label: "Velvet hour", group: "sky", scheme: "dark", bg: "#181020", surface: "#241a32",
    blurb: "Plum-to-violet dusk, soft bokeh, a warm gold crescent overhead." },
  { id: "dusk", label: "Amber dusk", group: "sky", scheme: "dark", bg: "#140a18", surface: "#1e1122" },
  { id: "dawn", label: "Dawn blush", group: "sky", scheme: "light", bg: "#eddce4", surface: "#f3e6ec" },
  { id: "forest", label: "Deep forest", group: "places", scheme: "dark", bg: "#030906", surface: "#07120d" },
  { id: "ocean", label: "Open ocean", group: "places", scheme: "dark", bg: "#020c14", surface: "#071520" },
  { id: "rain", label: "Rainy day", group: "places", scheme: "dark", bg: "#090c10", surface: "#101620" },
  { id: "glasshouse", label: "Glasshouse", group: "places", scheme: "dark", bg: "#161a20", surface: "#1f242c",
    blurb: "Refracted prism light through cool grey panels, etched glass crescent." },
  { id: "park", label: "Park afternoon", group: "places", scheme: "light", bg: "#edf4e6", surface: "#f5faf0" },
  { id: "apricotfog", label: "Apricot fog", group: "places", scheme: "light", bg: "#ece1d6", surface: "#f3eae0",
    blurb: "Peach mist over deep teal, a setting crescent low through the haze." },
  { id: "autumn", label: "Autumn", group: "seasons", scheme: "dark", bg: "#150c05", surface: "#20120a" },
  { id: "spring", label: "Spring", group: "seasons", scheme: "light", bg: "#f0f6e8", surface: "#f8fcf2" },
  { id: "summer", label: "Summer", group: "seasons", scheme: "light", bg: "#cde7fa", surface: "#f0faff" },
  { id: "winter", label: "Winter", group: "seasons", scheme: "light", bg: "#c7dbee", surface: "#d9e7f4" },
];

/**
 * Backgrounds from before 5b7544d whose ids no longer exist → the closest of the 22.
 * Old "paper", "aurora" and "ocean" are ids Easy Poems also uses, so they keep their names
 * and become Easy Poems' Warm paper, Aurora and Open ocean.
 */
export const LEGACY_BACKGROUND_MAP = {
  studio: "default",
  midnight: "night",
  verdant: "forest",
  dots: "dark",
  minimal: "dark",
};

/**
 * A saved background id → a current id, or null when there is no usable choice,
 * which means Studio, following the device (see resolveBackgroundId).
 * Keep in sync with the pre-paint script in index.html.
 */
export function migrateBackgroundId(id) {
  if (typeof id !== "string") return null;
  if (BACKGROUND_OPTIONS.some(b => b.id === id)) return id;
  return LEGACY_BACKGROUND_MAP[id] ?? null;
}

/**
 * The backdrop to paint: the saved choice, else Studio, which follows the device's light or dark
 * setting (Design 7b). Once someone picks another background, it no longer follows the device.
 */
export function resolveBackgroundId(id) {
  return migrateBackgroundId(id) ?? "default";
}

export const FONT_SCALES = [
  { id: "sm", label: "Smaller text" },
  { id: "md", label: "Default" },
  { id: "lg", label: "Larger text" },
];

function createProfileId() {
  return `p-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function emptyGapsByDay() {
  return Array.from({ length: 7 }, () => []);
}

function defaultProfile() {
  return {
    id: createProfileId(),
    name: "Default",
    gapsByDay: emptyGapsByDay(),
    tasks: [],
    activeStep: 1,
    generationStyle: "balanced",
    keepBuffer: true,
    activityPool: [],
    surpriseOn: false,
    surprisesByDay: {},
    themes: { days: {}, weeks: {} },
    taskModelNote: false,
    calendar: normalizeCalendarLink(null),
  };
}

/** @param {any} raw */
export function migrateToAppState(raw) {
  if (!raw || typeof raw !== "object") return null;

  if (raw.version === APP_VERSION) {
    return sanitizeAppState(raw);
  }

  const gaps = Array.isArray(raw.gaps) ? raw.gaps : [];
  const gapsByDay = emptyGapsByDay().map(() =>
    gaps.map((g) => ({ ...g, id: g.id })),
  );
  const prof = {
    id: createProfileId(),
    name: "Default",
    gapsByDay,
    tasks: Array.isArray(raw.tasks) ? raw.tasks : [],
    activeStep: Number(raw.activeStep) || 1,
    generationStyle: raw.generationStyle || "balanced",
    keepBuffer: raw.keepBuffer !== false,
  };
  return sanitizeAppState({
    version: APP_VERSION,
    weekStartsOn: 1,
    backgroundId: null,
    fontScale: "md",
    reduceMotion: false,
    calendarCompact: false,
    activeProfileId: prof.id,
    profiles: [prof],
  });
}

function sanitizeProfile(p) {
  const migrated = migrateTaskList(p?.tasks);
  const gapsByDay = emptyGapsByDay();
  if (Array.isArray(p?.gapsByDay) && p.gapsByDay.length === 7) {
    p.gapsByDay.forEach((day, i) => {
      gapsByDay[i] = Array.isArray(day) ? day : [];
    });
  } else if (Array.isArray(p?.gaps)) {
    const g = p.gaps;
    for (let i = 0; i < 7; i++) gapsByDay[i] = g.map((x) => ({ ...x }));
  }
  return {
    id: p?.id ?? createProfileId(),
    name: typeof p?.name === "string" && p.name.trim() ? p.name.trim() : "Untitled",
    gapsByDay,
    // Weekly-amount tasks (design/length.md). Old min/max tasks are migrated here, and the profile
    // remembers to show "Tasks now use a weekly amount. Check yours →" until it's dismissed.
    tasks: migrated.tasks,
    taskModelNote: p?.taskModelNote === true || migrated.changed,
    calendar: normalizeCalendarLink(p?.calendar, { hasGaps: gapsByDay.some(d => d.length) }),
    activeStep: Number(p?.activeStep) || 1,
    generationStyle: p?.generationStyle || "balanced",
    keepBuffer: p?.keepBuffer !== false,
    // Boredom features (added 2026-11). Older saves have none of these and get the defaults.
    activityPool: normalizePool(p?.activityPool),
    surpriseOn: p?.surpriseOn === true,
    surprisesByDay: normalizeSurpriseRecord(p?.surprisesByDay),
    themes: normalizeThemes(p?.themes),
  };
}

function sanitizeAppState(s) {
  const profiles = (Array.isArray(s.profiles) ? s.profiles : []).map(sanitizeProfile);
  if (!profiles.length) profiles.push(defaultProfile());
  let activeProfileId = s.activeProfileId;
  if (!profiles.some((p) => p.id === activeProfileId)) activeProfileId = profiles[0].id;
  return {
    version: APP_VERSION,
    weekStartsOn: s.weekStartsOn === 0 ? 0 : 1,
    planWeekMonday: normalizePlanWeekMondayISO(s.planWeekMonday) ?? mondayISOFOrCurrentWeek(),
    // null = no choice yet: follow the device's light/dark setting.
    // The old "Flashy UI" key (accentMotion) is dropped here (Design review item 17).
    backgroundId: migrateBackgroundId(s.backgroundId),
    fontScale: FONT_SCALES.some((f) => f.id === s.fontScale) ? s.fontScale : "md",
    reduceMotion: !!s.reduceMotion,
    calendarCompact: !!s.calendarCompact,
    activeProfileId,
    profiles,
  };
}

export function loadAppState() {
  try {
    let raw = localStorage.getItem(STORAGE_KEY);
    if (!raw && LEGACY_STORAGE_KEY) {
      raw = localStorage.getItem(LEGACY_STORAGE_KEY);
      if (raw) {
        localStorage.setItem(STORAGE_KEY, raw);
        localStorage.removeItem(LEGACY_STORAGE_KEY);
      }
    }
    if (!raw) {
      return sanitizeAppState({
        version: APP_VERSION,
        weekStartsOn: 1,
        backgroundId: null,
        fontScale: "md",
        reduceMotion: false,
        activeProfileId: "",
        profiles: [defaultProfile()],
      });
    }
    const parsed = JSON.parse(raw);
    const migrated = migrateToAppState(parsed);
    return migrated || sanitizeAppState({ profiles: [defaultProfile()], activeProfileId: "" });
  } catch (e) {
    console.error("loadAppState", e);
    return sanitizeAppState({ profiles: [defaultProfile()], activeProfileId: "" });
  }
}

export function persistAppState(state) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

export function getActiveProfile(app) {
  return app.profiles.find((p) => p.id === app.activeProfileId) || app.profiles[0];
}

export function addProfile(app, name) {
  const base = getActiveProfile(app);
  const prof = sanitizeProfile({
    ...base,
    id: createProfileId(),
    name: name || `Schedule ${app.profiles.length + 1}`,
    gapsByDay: base.gapsByDay.map((day) => day.map((g) => ({ ...g, id: g.id }))),
    tasks: base.tasks.map((t) => ({ ...t, id: t.id })),
    taskModelNote: false,
    // A new plan shares the Google link and settings, but writes its own events and reads its own weeks.
    calendar: { ...base.calendar, writtenIds: [], lastRead: null, frozen: null, unpinned: [], skipped: [] },
    activityPool: base.activityPool.map((a) => ({ ...a, tags: [...a.tags] })),
    surprisesByDay: {}, // a new timetable draws its own surprises
  });
  app.profiles.push(prof);
  app.activeProfileId = prof.id;
}

export function removeProfile(app, profileId) {
  if (app.profiles.length <= 1) return false;
  app.profiles = app.profiles.filter((p) => p.id !== profileId);
  if (app.activeProfileId === profileId) app.activeProfileId = app.profiles[0].id;
  return true;
}

export { createProfileId, defaultProfile, APP_VERSION };
