import { LEGACY_STORAGE_KEY, STORAGE_KEY } from "./shared/constants.js";
import { normalizePlanWeekMondayISO, mondayISOFOrCurrentWeek } from "./week-plan/plan-week.js";
import { normalizeTaskDeadline, normalizeRepeatWeekdays } from "./tasks/task-deadlines.js";
import { normalizePool } from "./surprise/activity-pool.js";
import { normalizeThemes } from "./surprise/themes.js";
import { normalizeSurpriseRecord } from "./surprise/surprise.js";

const APP_VERSION = 3;

/**
 * The 7 backdrops copied from Easy Writing (src/ui/backgrounds.css). `bg` and `surface` only
 * paint the swatches in the Look panel; the real palette lives in the CSS.
 */
export const BACKGROUND_OPTIONS = [
  { id: "dark", label: "Dark", scheme: "dark", bg: "#121212", surface: "#1c1c1c",
    blurb: "Flat charcoal workspace with slow ambient colour drift." },
  { id: "nebula", label: "Galactic arch", scheme: "dark", bg: "#0a0e1a", surface: "#14182a",
    blurb: "Milky Way overhead, a planet's crescent rim along the horizon." },
  { id: "glasshouse", label: "Glasshouse", scheme: "dark", bg: "#161a20", surface: "#1f242c",
    blurb: "Refracted prism light through cool grey panels, etched glass crescent." },
  { id: "velvet", label: "Velvet hour", scheme: "dark", bg: "#181020", surface: "#241a32",
    blurb: "Plum-to-violet dusk, soft bokeh, a warm gold crescent overhead." },
  { id: "linen", label: "Linen", scheme: "light", bg: "#ede6d4", surface: "#f5f0e0",
    blurb: "Woven cream textile with a soft tonal crescent stitched in." },
  { id: "apricotfog", label: "Apricot fog", scheme: "light", bg: "#ece1d6", surface: "#f3eae0",
    blurb: "Peach mist over deep teal, a setting crescent low through the haze." },
  { id: "inkwell", label: "Inkwell", scheme: "light", bg: "#ede7d8", surface: "#f4eee0",
    blurb: "Sumi-e crescent brushed across warm cream paper with a vermilion seal." },
];

/** Backgrounds from before task 6 → the new backdrop (design/a-build.md, "Old saves"). */
export const LEGACY_BACKGROUND_MAP = {
  studio: "linen",
  paper: "linen",
  midnight: "nebula",
  aurora: "dark",
  verdant: "dark",
  ocean: "dark",
  dots: "dark",
  minimal: "dark",
};

/**
 * A saved background id → a current id, or null when there is no usable choice,
 * which means "follow the device" (see resolveBackgroundId).
 * Keep in sync with the pre-paint script in index.html.
 */
export function migrateBackgroundId(id) {
  if (typeof id !== "string") return null;
  if (BACKGROUND_OPTIONS.some(b => b.id === id)) return id;
  return LEGACY_BACKGROUND_MAP[id] ?? null;
}

/** The backdrop to paint: the saved choice, else Dark or Linen by the device's colour scheme. */
export function resolveBackgroundId(id, prefersDark) {
  return migrateBackgroundId(id) ?? (prefersDark ? "dark" : "linen");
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
    tasks: Array.isArray(p?.tasks)
      ? p.tasks.map(t => {
          const d = normalizeTaskDeadline(t?.deadline);
          const next = { ...t };
          if (d) next.deadline = d;
          else delete next.deadline;
          const rw = normalizeRepeatWeekdays(t?.repeatWeekdays);
          if (rw?.length) next.repeatWeekdays = rw;
          else delete next.repeatWeekdays;
          return next;
        })
      : [],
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
