/**
 * What the week view says about surprises, in words (design/surprise.md, "States"). Pure.
 * The engine (surprise.js, week-surprises.js) decides; this only sums up its answers.
 */

/**
 * One summary line for the week: how many days from today on got a surprise, and why the others didn't.
 * Past days are never filled, so they get no note.
 * @param {object} p
 * @param {boolean} p.enabled            the timetable's Surprise me switch
 * @param {number} p.poolSize            ideas in the pool (an empty pool is the card's job, not the line's)
 * @param {string} p.todayISO
 * @param {Array<{ dayIdx: number, dayLabel: string, dayISO: string | null,
 *   result: { block: object | null, reason: string | null }, freeMinutesLeft: number, themeName?: string | null }>} p.days
 *   in column order; freeMinutesLeft is the free time left after tasks (and buffer) that day
 * @returns {null | { withSurprise: number, of: number, notes: Array<{ dayIdx: number, dayLabel: string, dayISO: string,
 *   kind: "no-free-time" | "nothing-fits" | "no-match" | "removed", theme?: string }> }}
 */
export function summarizeWeekSurprises({ enabled, poolSize, todayISO, days }) {
  if (!enabled || !poolSize) return null;
  const current = days.filter(d => d.dayISO && d.dayISO >= todayISO);
  if (!current.length) return null;
  let withSurprise = 0;
  const notes = [];
  for (const d of current) {
    const { block, reason } = d.result ?? {};
    if (block) {
      withSurprise += 1;
      continue;
    }
    const base = { dayIdx: d.dayIdx, dayLabel: d.dayLabel, dayISO: d.dayISO };
    if (reason === "dismissed") notes.push({ ...base, kind: "removed" });
    else if (reason === "no-match") notes.push({ ...base, kind: "no-match", theme: d.themeName ?? "" });
    else if (reason === "no-room") notes.push({ ...base, kind: d.freeMinutesLeft >= 5 ? "nothing-fits" : "no-free-time" });
  }
  return { withSurprise, of: current.length, notes };
}

/**
 * The last themes used (newest first, one per name), for the week theme menu.
 * Day themes are keyed by date and week themes by their Monday, so the key orders them in time.
 * @param {{ days?: object, weeks?: object }} themes
 * @returns {Array<{ name: string, tags: string[] }>}
 */
export function recentThemes(themes, limit = 5) {
  const all = [...Object.entries(themes?.days ?? {}), ...Object.entries(themes?.weeks ?? {})]
    .filter(([, t]) => t && typeof t.name === "string" && t.name.trim())
    .sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0));
  const seen = new Set();
  const out = [];
  for (const [, t] of all) {
    const key = t.name.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: t.name, tags: Array.isArray(t.tags) ? [...t.tags] : [] });
    if (out.length >= limit) break;
  }
  return out;
}

/** Tags offered as chips: the built-in ones, then any the pool (or extra) already uses, without repeats. */
export function tagChoices(builtIn, pool, extra = []) {
  const out = [...builtIn];
  for (const t of [...pool.flatMap(p => p.tags ?? []), ...extra]) if (t && !out.includes(t)) out.push(t);
  return out;
}
