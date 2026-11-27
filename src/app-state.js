import { LEGACY_STORAGE_KEY, STORAGE_KEY } from "./shared/constants.js";
import { normalizePlanWeekMondayISO, mondayISOFOrCurrentWeek } from "./week-plan/plan-week.js";
import { normalizeTaskDeadline, normalizeRepeatWeekdays } from "./tasks/task-deadlines.js";
import { normalizePool } from "./surprise/activity-pool.js";
import { normalizeThemes } from "./surprise/themes.js";
import { normalizeSurpriseRecord } from "./surprise/surprise.js";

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
