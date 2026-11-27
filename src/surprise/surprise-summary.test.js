import { describe, it, expect } from "vitest";
import { summarizeWeekSurprises, recentThemes, tagChoices } from "./surprise-summary.js";

const day = (dayIdx, dayISO, result, freeMinutesLeft = 0, themeName = null) => ({
  dayIdx,
  dayLabel: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][dayIdx],
  dayISO,
  result,
  freeMinutesLeft,
  themeName,
});
const block = { block: { name: "Sketch" }, reason: null };

describe("summarizeWeekSurprises", () => {
  const week = [
    day(0, "2026-11-23", { block: null, reason: "past" }),
    day(1, "2026-11-24", { block: null, reason: "past" }),
    day(2, "2026-11-25", { block: null, reason: "dismissed" }),
    day(3, "2026-11-26", block),
    day(4, "2026-11-27", block),
    day(5, "2026-11-28", { block: null, reason: "no-match" }, 120, "Outdoors day"),
    day(6, "2026-11-29", { block: null, reason: "no-room" }, 0),
  ];

  it("is hidden when the switch is off or the pool is empty", () => {
    expect(summarizeWeekSurprises({ enabled: false, poolSize: 5, todayISO: "2026-11-25", days: week })).toBeNull();
    expect(summarizeWeekSurprises({ enabled: true, poolSize: 0, todayISO: "2026-11-25", days: week })).toBeNull();
  });

  it("counts today and later only, and gives each other day its reason", () => {
    const s = summarizeWeekSurprises({ enabled: true, poolSize: 5, todayISO: "2026-11-25", days: week });
    expect(s.withSurprise).toBe(2);
    expect(s.of).toBe(5);
    expect(s.notes.map(n => [n.dayLabel, n.kind, n.theme])).toEqual([
      ["Wed", "removed", undefined],
      ["Sat", "no-match", "Outdoors day"],
      ["Sun", "no-free-time", undefined],
    ]);
  });

  it("says 'nothing fits' when some free time is left but no idea fits it", () => {
    const s = summarizeWeekSurprises({
      enabled: true,
      poolSize: 2,
      todayISO: "2026-11-23",
      days: [day(0, "2026-11-23", { block: null, reason: "no-room" }, 10)],
    });
    expect(s.notes[0].kind).toBe("nothing-fits");
  });

  it("never notes a past day, and is hidden for a week that is over", () => {
    expect(summarizeWeekSurprises({ enabled: true, poolSize: 2, todayISO: "2026-12-01", days: week })).toBeNull();
  });
});

describe("recentThemes", () => {
  it("lists the newest first, one per name, at most 5", () => {
    const themes = {
      days: {
        "2026-11-20": { name: "Outdoors day", tags: ["outdoors"] },
        "2026-11-28": { name: "outdoors day", tags: ["outdoors"] },
        "2026-11-10": { name: "Quiet day", tags: ["calm"] },
      },
      weeks: { "2026-11-23": { name: "Make-something week", tags: ["making"] } },
    };
    expect(recentThemes(themes).map(t => t.name)).toEqual(["outdoors day", "Make-something week", "Quiet day"]);
    expect(recentThemes(themes, 2)).toHaveLength(2);
    expect(recentThemes(undefined)).toEqual([]);
  });
});

describe("tagChoices", () => {
  it("adds the pool's own tags after the built-in ones, without repeats", () => {
    expect(tagChoices(["art", "move"], [{ tags: ["move", "chess"] }], ["chess", "baking"])).toEqual([
      "art", "move", "chess", "baking",
    ]);
  });
});
