import { describe, it, expect } from "vitest";
import { amountLabel, splitText, WHEN_LABEL } from "./task-ui.js";
import { WHEN } from "../tasks/weekly-tasks.js";

describe("task sentence labels", () => {
  it("reads the amount token the way the spec words it", () => {
    expect(amountLabel({ amount: 60, per: "week", oneSession: false })).toBe("1h a week");
    expect(amountLabel({ amount: 180, per: "week", oneSession: false })).toBe("3h a week");
    expect(amountLabel({ amount: 20, per: "day", oneSession: false })).toBe("20m a day");
    expect(amountLabel({ amount: 135, per: "week", oneSession: true })).toBe("2h 15m, once");
  });

  it("has a label for every time-of-day window", () => {
    expect(Object.keys(WHEN_LABEL).sort()).toEqual(Object.keys(WHEN).sort());
    expect(WHEN_LABEL.evening).toBe("evenings");
  });

  it("reads a one-session week as '1 session' (Design 10a)", () => {
    const task = { amount: 60, per: "week", oneSession: false, session: null };
    expect(splitText(task, { size: 60, count: 1 })).toBe("1 session");
    expect(splitText(task, { size: 45, count: 4 })).toBe("about 4 × 45m");
    expect(splitText({ ...task, amount: 180, session: 60 }, { size: 60, count: 3 })).toBe("3 × 1h");
  });
});
