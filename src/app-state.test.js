import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  BACKGROUND_OPTIONS,
  LEGACY_BACKGROUND_MAP,
  migrateBackgroundId,
  resolveBackgroundId,
  migrateToAppState,
  loadAppState,
} from "./app-state.js";
import { STORAGE_KEY } from "./shared/constants.js";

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
  it("offers the 7 Easy Writing backdrops, without custom", () => {
    expect(BACKGROUND_OPTIONS.map(b => b.id)).toEqual([
      "dark", "nebula", "glasshouse", "velvet", "linen", "apricotfog", "inkwell",
    ]);
    expect(BACKGROUND_OPTIONS.filter(b => b.scheme === "light").map(b => b.id)).toEqual([
      "linen", "apricotfog", "inkwell",
    ]);
  });

  it("maps every old background id", () => {
    expect(LEGACY_BACKGROUND_MAP).toEqual({
      studio: "linen",
      paper: "linen",
      midnight: "nebula",
      aurora: "dark",
      verdant: "dark",
      ocean: "dark",
      dots: "dark",
      minimal: "dark",
    });
    for (const [oldId, newId] of Object.entries(LEGACY_BACKGROUND_MAP)) {
      expect(migrateBackgroundId(oldId)).toBe(newId);
    }
  });

  it("keeps current ids and treats missing or unknown ones as no choice", () => {
    for (const b of BACKGROUND_OPTIONS) expect(migrateBackgroundId(b.id)).toBe(b.id);
    expect(migrateBackgroundId(undefined)).toBeNull();
    expect(migrateBackgroundId(null)).toBeNull();
    expect(migrateBackgroundId("custom")).toBeNull();
    expect(migrateBackgroundId(42)).toBeNull();
  });

  it("defaults to Linen on a light device and Dark on a dark one", () => {
    expect(resolveBackgroundId(null, false)).toBe("linen");
    expect(resolveBackgroundId(null, true)).toBe("dark");
    expect(resolveBackgroundId("bogus", true)).toBe("dark");
    // A saved choice wins over the device setting.
    expect(resolveBackgroundId("inkwell", true)).toBe("inkwell");
    expect(resolveBackgroundId("midnight", false)).toBe("nebula");
  });

  it("migrates the background in an old v3 save and drops Flashy UI", () => {
    const s = migrateToAppState(v3Save({ backgroundId: "aurora", accentMotion: true }));
    expect(s.backgroundId).toBe("dark");
    expect("accentMotion" in s).toBe(false);
    expect(s.profiles[0].name).toBe("Autumn term");
    expect(migrateToAppState(v3Save({ backgroundId: "paper" })).backgroundId).toBe("linen");
    expect(migrateToAppState(v3Save({})).backgroundId).toBeNull();
  });

  it("is stable when a migrated save is loaded again", () => {
    const once = migrateToAppState(v3Save({ backgroundId: "midnight" }));
    const twice = migrateToAppState(JSON.parse(JSON.stringify(once)));
    expect(twice.backgroundId).toBe("nebula");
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

  it("loads an old saved Studio choice as Linen", () => {
    store.set(STORAGE_KEY, JSON.stringify(v3Save({ backgroundId: "studio", accentMotion: false })));
    const s = loadAppState();
    expect(s.backgroundId).toBe("linen");
    expect("accentMotion" in s).toBe(false);
  });
});
