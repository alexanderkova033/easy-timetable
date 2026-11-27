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
