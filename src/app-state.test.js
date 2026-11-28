import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  BACKGROUND_OPTIONS,
  BACKGROUND_GROUPS,
  LEGACY_BACKGROUND_MAP,
  migrateBackgroundId,
  resolveBackgroundId,
  migrateToAppState,
  loadAppState,
} from "./app-state.js";
import { STORAGE_KEY } from "./shared/constants.js";
import { readFileSync } from "node:fs";

const v3Save = extra => ({
  version: 3,
  weekStartsOn: 1,
  fontScale: "md",
  reduceMotion: false,
  activeProfileId: "p1",
  profiles: [{ id: "p1", name: "Autumn term", gapsByDay: [[], [], [], [], [], [], []], tasks: [] }],
  ...extra,
});

describe("backgrounds", () => {
  const EASY_WRITING_7 = ["dark", "nebula", "glasshouse", "velvet", "linen", "apricotfog", "inkwell"];
  const EASY_POEMS_15 = [
    "default", "paper", "night", "forest", "dawn", "ocean", "aurora", "parchment",
    "dusk", "winter", "autumn", "spring", "summer", "rain", "park",
  ];

  it("offers Easy Poems' 22 backdrops, without custom", () => {
    const ids = BACKGROUND_OPTIONS.map(b => b.id);
    expect(ids).toHaveLength(22);
    expect(new Set(ids).size).toBe(22);
    expect([...ids].sort()).toEqual([...EASY_WRITING_7, ...EASY_POEMS_15].sort());
    expect(ids).not.toContain("custom");
  });

  it("puts every backdrop in a known group, with a scheme and swatch colours", () => {
    const groups = new Set(BACKGROUND_GROUPS.map(g => g.id));
    for (const b of BACKGROUND_OPTIONS) {
      expect(groups.has(b.group)).toBe(true);
      expect(["light", "dark", "auto"]).toContain(b.scheme);
      expect(b.bg).toMatch(/^#[0-9a-f]{6}$/);
      expect(b.surface).toMatch(/^#[0-9a-f]{6}$/);
    }
    expect(BACKGROUND_OPTIONS.find(b => b.id === "default")).toMatchObject({ label: "Studio", scheme: "auto" });
  });

  it("maps the old ids that no longer exist", () => {
    expect(LEGACY_BACKGROUND_MAP).toEqual({
      studio: "default",
      midnight: "night",
      verdant: "forest",
      dots: "dark",
      minimal: "dark",
    });
  });

  it("maps every background a save made before 5b7544d could hold", () => {
    const before = {
      studio: "default",
      paper: "paper",
      midnight: "night",
      aurora: "aurora",
      ocean: "ocean",
      verdant: "forest",
      dots: "dark",
      minimal: "dark",
    };
    for (const [oldId, newId] of Object.entries(before)) expect(migrateBackgroundId(oldId)).toBe(newId);
  });

  it("keeps every id a save made since 5b7544d can hold (the 7)", () => {
    for (const id of EASY_WRITING_7) expect(migrateBackgroundId(id)).toBe(id);
  });

  it("keeps current ids and treats missing or unknown ones as no choice", () => {
    for (const b of BACKGROUND_OPTIONS) expect(migrateBackgroundId(b.id)).toBe(b.id);
    expect(migrateBackgroundId(undefined)).toBeNull();
    expect(migrateBackgroundId(null)).toBeNull();
    expect(migrateBackgroundId("custom")).toBeNull();
    expect(migrateBackgroundId(42)).toBeNull();
  });

  it("starts on Studio, which follows the device, until another background is picked", () => {
    expect(resolveBackgroundId(null)).toBe("default");
    expect(resolveBackgroundId(undefined)).toBe("default");
    expect(resolveBackgroundId("bogus")).toBe("default");
    expect(BACKGROUND_OPTIONS.find(b => b.id === "default").scheme).toBe("auto");
    // A saved choice wins, and a fixed backdrop no longer follows the device.
    expect(resolveBackgroundId("inkwell")).toBe("inkwell");
    expect(BACKGROUND_OPTIONS.find(b => b.id === "inkwell").scheme).toBe("light");
    expect(resolveBackgroundId("midnight")).toBe("night");
  });

  it("orders each group dark → light, at most 6, so a row of 6 never leaves one alone", () => {
    const rank = { dark: 0, auto: 1, light: 2 };
    for (const g of BACKGROUND_GROUPS) {
      const members = BACKGROUND_OPTIONS.filter(b => b.group === g.id);
      expect(members.length).toBeGreaterThan(1);
      expect(members.length).toBeLessThanOrEqual(6);
      expect(members.length % 6 === 1).toBe(false);
      const ranks = members.map(b => rank[b.scheme]);
      expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    }
  });

  it("migrates the background in an old v3 save and drops Flashy UI", () => {
    const s = migrateToAppState(v3Save({ backgroundId: "verdant", accentMotion: true }));
    expect(s.backgroundId).toBe("forest");
    expect("accentMotion" in s).toBe(false);
    expect(s.profiles[0].name).toBe("Autumn term");
    expect(migrateToAppState(v3Save({ backgroundId: "paper" })).backgroundId).toBe("paper");
    expect(migrateToAppState(v3Save({ backgroundId: "studio" })).backgroundId).toBe("default");
    expect(migrateToAppState(v3Save({})).backgroundId).toBeNull();
  });

  it("is stable when a migrated save is loaded again", () => {
    const once = migrateToAppState(v3Save({ backgroundId: "midnight" }));
    const twice = migrateToAppState(JSON.parse(JSON.stringify(once)));
    expect(twice.backgroundId).toBe("night");
  });

  it("keeps the pre-paint script in index.html in step with the app", () => {
    const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
    const obj = name => {
      const m = html.match(new RegExp(`var ${name} = (\{[^}]*\});`));
      return Function(`return ${m[1]}`)();
    };
    expect(Object.keys(obj("BGS")).sort()).toEqual(BACKGROUND_OPTIONS.map(b => b.id).sort());
    expect(obj("OLD")).toEqual(LEGACY_BACKGROUND_MAP);
  });

  it("gives a pre-v3 save no background choice", () => {
    const s = migrateToAppState({ gaps: [], tasks: [] });
    expect(s.backgroundId).toBeNull();
  });
});

describe("loadAppState", () => {
  let store;
  beforeEach(() => {
    store = new Map();
    globalThis.localStorage = {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k),
    };
  });
  afterEach(() => {
    delete globalThis.localStorage;
  });

  it("starts with no background choice when nothing is saved", () => {
    const s = loadAppState();
    expect(s.backgroundId).toBeNull();
    expect("accentMotion" in s).toBe(false);
  });

  it("loads an old saved Studio choice as Studio (default)", () => {
    store.set(STORAGE_KEY, JSON.stringify(v3Save({ backgroundId: "studio", accentMotion: false })));
    const s = loadAppState();
    expect(s.backgroundId).toBe("default");
    expect("accentMotion" in s).toBe(false);
  });
});

describe("weekly-amount tasks on load", () => {
  const oldTasks = [
    { id: 1, name: "Read", min: 30, max: 60, average: 45 },
    { id: 2, name: "Gym", min: 45, max: 45, average: 45, repeatWeekdays: [0, 2, 4], deadline: "2026-12-20" },
  ];
  const withTasks = (tasks, extra = {}) =>
    v3Save({ profiles: [{ id: "p1", name: "Autumn term", gapsByDay: [[], [], [], [], [], [], []], tasks, ...extra }] });

  it("migrates old min/max tasks and flags the one-time note", () => {
    const s = migrateToAppState(withTasks(oldTasks));
    const [read, gym] = s.profiles[0].tasks;
    expect(read).toMatchObject({ id: 1, name: "Read", per: "day", amount: 30 });
    expect(gym).toMatchObject({ id: 2, name: "Gym", per: "week", amount: 135, session: 45, deadline: "2026-12-20" });
    expect("min" in read).toBe(false);
    expect(s.profiles[0].taskModelNote).toBe(true);
  });

  it("keeps the note across reloads until it's dismissed, then never shows it again", () => {
    const once = migrateToAppState(withTasks(oldTasks));
    const again = migrateToAppState(JSON.parse(JSON.stringify(once)));
    expect(again.profiles[0].taskModelNote).toBe(true);
    again.profiles[0].taskModelNote = false;
    const later = migrateToAppState(JSON.parse(JSON.stringify(again)));
    expect(later.profiles[0].taskModelNote).toBe(false);
    expect(later.profiles[0].tasks).toEqual(again.profiles[0].tasks);
  });

  it("shows no note for weekly tasks or an empty list", () => {
    const weekly = [{ id: 3, name: "Spanish", amount: 180, per: "week", oneSession: false, session: null, when: "evening" }];
    expect(migrateToAppState(withTasks(weekly)).profiles[0].taskModelNote).toBe(false);
    expect(migrateToAppState(withTasks([])).profiles[0].taskModelNote).toBe(false);
  });

  it("a new plan copies the tasks but not the note", async () => {
    const { addProfile, getActiveProfile } = await import("./app-state.js");
    const s = migrateToAppState(withTasks(oldTasks));
    addProfile(s, "Copy");
    const copy = getActiveProfile(s);
    expect(copy.tasks).toHaveLength(2);
    expect(copy.taskModelNote).toBe(false);
  });
});

describe("the Google Calendar link per timetable", () => {
  const save = calendar => v3Save({ profiles: [{ id: "p1", name: "Autumn term", gapsByDay: [[], [], [], [], [], [], []], tasks: [], ...(calendar === undefined ? {} : { calendar }) }] });

  it("gives an old save a manual link with Design's default settings", () => {
    const c = migrateToAppState(save(undefined)).profiles[0].calendar;
    expect(c).toMatchObject({ source: "manual", busyCalendarIds: [], appCalendarId: null, writtenIds: [], lastRead: null, frozen: null, manualChosen: false });
    expect(c.settings).toMatchObject({ window: { start: 480, end: 1320 }, minGap: 30, room: 10, weekendOwnWindow: false });
  });

  it("counts a plan with drawn gaps as drawn by hand", () => {
    const s = v3Save({ profiles: [{ id: "p1", name: "A", gapsByDay: [[{ id: 1, startMinutes: 540, endMinutes: 600, start: "09:00", end: "10:00", duration: 60 }], [], [], [], [], [], []], tasks: [] }] });
    expect(migrateToAppState(s).profiles[0].calendar.manualChosen).toBe(true);
  });

  it("keeps a Google link and cleans it", () => {
    const c = migrateToAppState(save({
      source: "google",
      busyCalendarIds: ["a@x", "a@x", 7, "work"],
      appCalendarId: "et1",
      settings: { minGap: 45, room: 0, window: { start: 420, end: 1260 }, weekendOwnWindow: true },
      writtenIds: ["e1", "e2"],
      account: "a@x",
      lastRead: { mondayISO: "2026-12-07", at: "2026-12-07T14:05:00.000Z", busy: [{ startMs: 1, endMs: 2 }, { startMs: 5, endMs: 3 }] },
      frozen: { mondayISO: "2026-12-07", gapsByDay: [[], [], [], [], [], [], []] },
      token: "must-not-survive",
    })).profiles[0].calendar;
    expect(c).toMatchObject({ source: "google", busyCalendarIds: ["a@x", "work"], appCalendarId: "et1", writtenIds: ["e1", "e2"], account: "a@x" });
    expect(c.settings).toMatchObject({ minGap: 45, room: 0, window: { start: 420, end: 1260 }, weekendOwnWindow: true });
    expect(c.lastRead.busy).toEqual([{ startMs: 1, endMs: 2 }]);
    expect(c.frozen.mondayISO).toBe("2026-12-07");
    expect("token" in c).toBe(false);
  });

  it("keeps frozen sessions, dropped pins, skipped free time and the reminder setting, cleaned", () => {
    const c = migrateToAppState(save({
      source: "google",
      frozen: {
        mondayISO: "2026-12-07",
        gapsByDay: [[], [], [], [], [], [], []],
        sessions: [{ taskId: 12, dayIdx: 1, startMinutes: 1080, endMinutes: 1140 }, { taskId: 13, dayIdx: 9, startMinutes: 0, endMinutes: 60 }, { taskId: 14, dayIdx: 2, startMinutes: 600, endMinutes: 590 }],
      },
      unpinned: [{ id: "e1", mondayISO: "2026-12-07" }, { id: 5 }],
      skipped: [{ dayISO: "2026-12-08", startMinutes: 540 }, { dayISO: "bad", startMinutes: 1 }],
      remind: true,
    })).profiles[0].calendar;
    expect(c.frozen.sessions).toEqual([{ taskId: "12", dayIdx: 1, startMinutes: 1080, endMinutes: 1140 }]);
    expect(c.unpinned).toEqual([{ id: "e1", mondayISO: "2026-12-07" }]);
    expect(c.skipped).toEqual([{ dayISO: "2026-12-08", startMinutes: 540 }]);
    expect(c.remind).toBe(true);
    const old = migrateToAppState(save({ source: "google", frozen: { mondayISO: "2026-12-07", gapsByDay: [[], [], [], [], [], [], []] } })).profiles[0].calendar;
    expect(old.frozen.sessions).toEqual([]);
    expect(old).toMatchObject({ unpinned: [], skipped: [], remind: false });
  });

  it("falls back to Design's defaults for settings out of range", () => {
    const c = migrateToAppState(save({ source: "google", settings: { minGap: 20, room: 5, window: { start: 900, end: 910 } } })).profiles[0].calendar;
    expect(c.settings).toMatchObject({ minGap: 30, room: 10, window: { start: 480, end: 1320 } });
  });

  it("a new plan shares the link but not what was written or read", async () => {
    const { addProfile, getActiveProfile } = await import("./app-state.js");
    const s = migrateToAppState(save({ source: "google", appCalendarId: "et1", busyCalendarIds: ["a@x"], writtenIds: ["e1"], lastRead: { mondayISO: "2026-12-07", busy: [] } }));
    addProfile(s, "Exam week");
    const c = getActiveProfile(s).calendar;
    expect(c).toMatchObject({ source: "google", appCalendarId: "et1", busyCalendarIds: ["a@x"], writtenIds: [], lastRead: null, frozen: null });
  });
});
