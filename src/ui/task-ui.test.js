import { describe, it, expect } from "vitest";
import { amountLabel, WHEN_LABEL } from "./task-ui.js";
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
});
