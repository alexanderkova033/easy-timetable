import { describe, it, expect } from "vitest";
import { ACTIVITY_CATALOGUE, ACTIVITY_TAGS } from "./activity-catalogue.js";
import { normalizePoolItem, normalizePool, suggestIdeas, addIdeasToPool } from "./activity-pool.js";
import { normalizeTheme, normalizeThemes, themeForDay, poolForTheme, setDayTheme, setWeekTheme } from "./themes.js";
import {
  freeSegmentsAfterPlan, placeActivity, drawSurprise, seededRng, ensureSurprises,
  rerollSurprise, dismissSurprise, restoreSurprise, surpriseForDay, pruneSurpriseRecord, normalizeSurpriseRecord,
} from "./surprise.js";
import { buildPreviewPlan } from "../week-plan/preview-plan.js";
import { migrateToAppState, APP_VERSION, addProfile, getActiveProfile } from "../app-state.js";

let nextGap = 1;
function gap(startH, endH) {
  const startMinutes = startH * 60, endMinutes = endH * 60;
  return { id: nextGap++, startMinutes, endMinutes, start: "", end: "", duration: endMinutes - startMinutes };
}
const item = (id, tags, min = 30, max = 30, name = id) => ({ id, name, tags, min, max });

describe("catalogue", () => {
  it("has unique ids, sane lengths and known tags", () => {
    const ids = new Set(ACTIVITY_CATALOGUE.map((a) => a.id));
    expect(ids.size).toBe(ACTIVITY_CATALOGUE.length);
    expect(ACTIVITY_CATALOGUE.length).toBeGreaterThan(60);
    for (const a of ACTIVITY_CATALOGUE) {
      expect(a.min).toBeGreaterThan(0);
      expect(a.max).toBeGreaterThanOrEqual(a.min);
      expect(a.tags.length).toBeGreaterThan(0);
    }
    expect(ACTIVITY_TAGS).toContain("outdoors");
  });
});

describe("activity pool", () => {
  it("normalizes items: trims, clamps lengths, dedupes tags, drops nameless", () => {
    expect(normalizePoolItem({ name: "  " })).toBeNull();
    const a = normalizePoolItem({ name: " Kite ", tags: ["Outdoors", "outdoors", " make  stuff "], min: 2, max: 1 });
    expect(a.name).toBe("Kite");
    expect(a.tags).toEqual(["outdoors", "make-stuff"]);
    expect(a.min).toBe(5);
    expect(a.max).toBe(5);
    expect(normalizePool([{ id: "x", name: "A" }, { id: "x", name: "B" }, null])).toHaveLength(1);
  });

  it("random ideas never repeat what's in the pool", () => {
    const pool = addIdeasToPool([], ACTIVITY_CATALOGUE.slice(0, ACTIVITY_CATALOGUE.length - 2));
    const { ideas } = suggestIdeas(pool, ACTIVITY_CATALOGUE, { count: 5, rng: seededRng("t") });
    expect(ideas.map((i) => i.id).sort()).toEqual(ACTIVITY_CATALOGUE.slice(-2).map((i) => i.id).sort());
  });

  it("an idea typed by hand with the same name counts as already in the pool", () => {
    const first = ACTIVITY_CATALOGUE[0];
    const pool = [normalizePoolItem({ name: first.name.toUpperCase() })];
    for (let i = 0; i < 20; i++) {
      const { ideas } = suggestIdeas(pool, ACTIVITY_CATALOGUE, { count: 10, rng: seededRng(`n${i}`) });
      expect(ideas.some((x) => x.id === first.id)).toBe(false);
    }
  });

  it("similar ideas share a tag with the pool", () => {
    const pool = [normalizePoolItem({ name: "My own song", tags: ["music"] })];
    for (let i = 0; i < 10; i++) {
      const r = suggestIdeas(pool, ACTIVITY_CATALOGUE, { mode: "similar", count: 3, rng: seededRng(`s${i}`) });
      expect(r.fellBack).toBe(false);
      expect(r.ideas).toHaveLength(3);
      for (const idea of r.ideas) expect(idea.tags).toContain("music");
    }
  });

  it("similar with an empty or untagged pool falls back to random and says so", () => {
    const r = suggestIdeas([normalizePoolItem({ name: "Thing" })], ACTIVITY_CATALOGUE, { mode: "similar", rng: seededRng("f") });
    expect(r.fellBack).toBe(true);
    expect(r.mode).toBe("random");
    expect(r.ideas).toHaveLength(3);
  });

  it("adding ideas copies them and skips duplicates", () => {
    const idea = ACTIVITY_CATALOGUE[3];
    const pool = addIdeasToPool(addIdeasToPool([], [idea]), [idea]);
    expect(pool).toHaveLength(1);
    expect(pool[0].catalogueId).toBe(idea.id);
    expect(pool[0].id).not.toBe(idea.id);
    pool[0].tags.push("x");
    expect(idea.tags).not.toContain("x");
  });
});

describe("themes", () => {
  it("a day theme beats a week theme", () => {
    let t = setWeekTheme({}, "2026-11-23", { name: "Make-something week", tags: ["making"] });
    t = setDayTheme(t, "2026-11-25", { name: "Outdoors day", tags: ["outdoors"] });
    expect(themeForDay(t, "2026-11-25", "2026-11-23").name).toBe("Outdoors day");
    expect(themeForDay(t, "2026-11-24", "2026-11-23").name).toBe("Make-something week");
    expect(themeForDay(t, "2026-12-01", "2026-11-30")).toBeNull();
    expect(themeForDay(setDayTheme(t, "2026-11-25", null), "2026-11-25", "2026-11-23").name).toBe("Make-something week");
  });

  it("filters the pool by tag; a name-only theme keeps the whole pool; no match means nothing", () => {
    const pool = [item("a", ["outdoors"]), item("b", ["music"])];
    expect(poolForTheme(pool, { name: "Out", tags: ["outdoors"] }).map((p) => p.id)).toEqual(["a"]);
    expect(poolForTheme(pool, { name: "Fun day", tags: [] })).toHaveLength(2);
    expect(poolForTheme(pool, { name: "Cook", tags: ["cooking"] })).toHaveLength(0);
  });

  it("drops bad keys and empty themes", () => {
    expect(normalizeTheme({ name: "", tags: [] })).toBeNull();
    expect(normalizeTheme({ tags: ["art", "music"] }).name).toBe("art + music");
    expect(normalizeThemes({ days: { nope: { name: "x" }, "2026-11-25": { name: "Ok" } } })).toEqual({ days: { "2026-11-25": { name: "Ok", tags: [] } }, weeks: {} });
  });
});

describe("free time and placement", () => {
  it("free time is gaps minus tasks, and keeps the buffer free", () => {
    const gaps = [gap(9, 12)];
    const plan = buildPreviewPlan({ gaps, tasks: [{ id: 1, name: "T", min: 60, max: 60 }], generationStyle: "compact", keepBuffer: false });
    expect(freeSegmentsAfterPlan(gaps, plan.scheduled, false)).toEqual([{ start: 600, end: 720 }]);
    const withBuffer = freeSegmentsAfterPlan(gaps, plan.scheduled, true);
    expect(withBuffer[0].end).toBeLessThan(720);
  });

  it("places an activity centred in the longest segment, never overlapping a task", () => {
    const at = placeActivity(item("a", [], 30, 30), [{ start: 600, end: 630 }, { start: 780, end: 900 }]);
    expect(at).toMatchObject({ startMinutes: 825, endMinutes: 855, duration: 30, start: "13:45" });
  });

  it("shortens to fit but never below the minimum", () => {
    expect(placeActivity(item("a", [], 20, 60), [{ start: 600, end: 625 }]).duration).toBe(25);
    expect(placeActivity(item("a", [], 30, 60), [{ start: 600, end: 625 }])).toBeNull();
  });

  it("draws the same pick for the same key, whatever the pool order", () => {
    const pool = [item("a", []), item("b", []), item("c", []), item("d", [])];
    const free = [{ start: 0, end: 600 }];
    const one = drawSurprise({ candidates: pool, freeSegments: free, seedKey: "k" });
    const two = drawSurprise({ candidates: [...pool].reverse(), freeSegments: free, seedKey: "k" });
    expect(one.id).toBe(two.id);
  });
});

describe("surprise record", () => {
  const pool = [item("a", ["outdoors"]), item("b", ["music"]), item("c", ["music"], 150, 150)]; // c never fits the 120-minute slot below
  const free = [{ start: 600, end: 720 }];
  const base = { pool, themes: { days: {}, weeks: {} }, weekMondayISO: "2026-11-23", todayISO: "2026-11-25", seed: "p1" };
  const days = (iso, f = free) => [{ dayISO: iso, freeSegments: f }];

  it("draws once, then stays put while it still fits", () => {
    const r1 = ensureSurprises({ ...base, record: {}, days: days("2026-11-25") });
    expect(r1.changed).toBe(true);
    const id = r1.record["2026-11-25"].itemId;
    expect(id).toBeTruthy();
    const r2 = ensureSurprises({ ...base, record: r1.record, days: days("2026-11-25", [{ start: 0, end: 900 }]) });
    expect(r2.changed).toBe(false);
    expect(r2.record["2026-11-25"].itemId).toBe(id);
  });

  it("skips past days and dismissed days", () => {
    const r = ensureSurprises({ ...base, record: dismissSurprise({}, "2026-11-26"), days: [...days("2026-11-24"), ...days("2026-11-26")] });
    expect(r.record["2026-11-24"]).toBeUndefined();
    expect(r.record["2026-11-26"].dismissed).toBe(true);
  });

  it("redraws when the pick no longer fits, is deleted, or is off the day's theme", () => {
    const rec = { "2026-11-25": { itemId: "c", roll: 0 } };
    expect(ensureSurprises({ ...base, record: rec, days: days("2026-11-25") }).record["2026-11-25"].itemId).not.toBe("c");
    const gone = ensureSurprises({ ...base, pool: pool.slice(1), record: { "2026-11-25": { itemId: "a", roll: 0 } }, days: days("2026-11-25") });
    expect(gone.record["2026-11-25"].itemId).toBe("b");
    const themed = ensureSurprises({ ...base, themes: setDayTheme({}, "2026-11-25", { name: "Music day", tags: ["music"] }), record: { "2026-11-25": { itemId: "a", roll: 0 } }, days: days("2026-11-25") });
    expect(themed.record["2026-11-25"].itemId).toBe("b");
  });

  it("stores null when nothing fits, and fills in once something does", () => {
    const r = ensureSurprises({ ...base, record: {}, days: days("2026-11-25", [{ start: 600, end: 610 }]) });
    expect(r.record["2026-11-25"].itemId).toBeNull();
    expect(ensureSurprises({ ...base, record: r.record, days: days("2026-11-25") }).record["2026-11-25"].itemId).toBeTruthy();
  });

  it("reroll avoids the one just shown when anything else fits", () => {
    const two = [item("a", []), item("b", [])];
    let rec = ensureSurprises({ ...base, pool: two, record: {}, days: days("2026-11-25") }).record;
    for (let i = 0; i < 5; i++) {
      const before = rec["2026-11-25"].itemId;
      rec = ensureSurprises({ ...base, pool: two, record: rerollSurprise(rec, "2026-11-25"), days: days("2026-11-25") }).record;
      expect(rec["2026-11-25"].itemId).not.toBe(before);
    }
  });

  it("restore brings a dismissed day back", () => {
    const rec = restoreSurprise(dismissSurprise({}, "2026-11-25"), "2026-11-25");
    expect(ensureSurprises({ ...base, record: rec, days: days("2026-11-25") }).record["2026-11-25"].itemId).toBeTruthy();
  });

  it("surpriseForDay says why there's no block", () => {
    const args = { enabled: true, record: {}, dayISO: "2026-11-25", pool, themes: base.themes, weekMondayISO: base.weekMondayISO, freeSegments: free };
    expect(surpriseForDay({ ...args, enabled: false }).reason).toBe("off");
    expect(surpriseForDay({ ...args, pool: [] }).reason).toBe("empty-pool");
    expect(surpriseForDay({ ...args, themes: setDayTheme({}, "2026-11-25", { name: "Cook", tags: ["cooking"] }) }).reason).toBe("no-match");
    expect(surpriseForDay({ ...args, record: dismissSurprise({}, "2026-11-25") }).reason).toBe("dismissed");
    expect(surpriseForDay({ ...args, record: { "2026-11-25": { itemId: "c", roll: 0 } } }).reason).toBe("no-room");
    const ok = surpriseForDay({ ...args, record: { "2026-11-25": { itemId: "a", roll: 0 } } });
    expect(ok.block).toMatchObject({ itemId: "a", name: "a", start: "10:45", end: "11:15" });
  });

  it("prunes entries older than four weeks and cleans bad data", () => {
    const rec = normalizeSurpriseRecord({ "2026-10-01": { itemId: "a", roll: 0 }, "2026-11-20": { itemId: "b", roll: 2 }, bad: {}, "2026-11-21": "x" });
    expect(Object.keys(rec)).toEqual(["2026-10-01", "2026-11-20"]);
    expect(Object.keys(pruneSurpriseRecord(rec, "2026-11-25"))).toEqual(["2026-11-20"]);
  });
});

describe("saved data", () => {
  it("old saves load with the boredom features off and empty", () => {
    const old = migrateToAppState({ version: APP_VERSION, profiles: [{ id: "p", name: "Spring", gapsByDay: Array.from({ length: 7 }, () => []), tasks: [] }], activeProfileId: "p" });
    const p = getActiveProfile(old);
    expect(p).toMatchObject({ activityPool: [], surpriseOn: false, surprisesByDay: {}, themes: { days: {}, weeks: {} } });
  });

  it("keeps the pool, toggle and themes; a copied timetable keeps the pool but draws its own surprises", () => {
    const app = migrateToAppState({
      version: APP_VERSION, activeProfileId: "p",
      profiles: [{ id: "p", name: "Mine", activityPool: [{ id: "a1", name: "Kite", tags: ["outdoors"], min: 30, max: 60 }], surpriseOn: true, surprisesByDay: { "2026-11-25": { itemId: "a1", roll: 0 } }, themes: { weeks: { "2026-11-23": { name: "Outside week", tags: ["outdoors"] } } } }],
    });
    const p = getActiveProfile(app);
    expect(p.surpriseOn).toBe(true);
    expect(p.activityPool[0].name).toBe("Kite");
    expect(p.themes.weeks["2026-11-23"].name).toBe("Outside week");
    addProfile(app, "Copy");
    const c = getActiveProfile(app);
    expect(c.activityPool[0].name).toBe("Kite");
    expect(c.surprisesByDay).toEqual({});
    c.activityPool[0].tags.push("x");
    expect(p.activityPool[0].tags).toEqual(["outdoors"]);
  });
});
