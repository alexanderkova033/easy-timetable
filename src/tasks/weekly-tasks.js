/**
 * Weekly-amount tasks: design/length.md option 1 ("1 now, then add 2", the owner, 2026-11-28) and its build spec.
 * "3 h of Spanish a week" or "20 min a day". The app cuts week amounts into sessions and picks the days.
 * Pure: no DOM, no storage.
 *
 * Task: { id, name, amount: minutes, per: "week" | "day", oneSession: boolean, session: minutes | null (fixed split),
 *         when: "any" | "morning" | "afternoon" | "evening", deadline?: "YYYY-MM-DD", addedISO?: "YYYY-MM-DD" }
 */
import { applyReserve } from "../week-plan/preview-plan.js";
import { planDayISOForWeekdayIndex } from "../week-plan/plan-week.js";
import { normalizeTaskDeadline, normalizeRepeatWeekdays } from "./task-deadlines.js";
import { formatDuration } from "../shared/time.js";

export const WEEK_AMOUNTS = Object.freeze([30, 60, 120, 180, 300]);
export const DAY_AMOUNTS = Object.freeze([10, 15, 20, 30, 45, 60]);
export const FIXED_SIZES = Object.freeze([30, 45, 60, 90, 120]);
export const SESSION_MIN = 30;
export const SESSION_MAX = 90;
export const DEFAULT_TASK = Object.freeze({ amount: 60, per: "week", oneSession: false, session: null, when: "any" });
/** "When in the day" (calendar.md §3): mornings < 12, afternoons 12–17, evenings > 17. */
export const WHEN = Object.freeze({
  any: null,
  morning: Object.freeze({ start: 0, end: 12 * 60 }),
  afternoon: Object.freeze({ start: 12 * 60, end: 17 * 60 }),
  evening: Object.freeze({ start: 17 * 60, end: 24 * 60 }),
});

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const round15 = (m) => Math.max(15, Math.round(m / 15) * 15);
const ceil15 = (m) => Math.max(15, Math.ceil(m / 15) * 15); // session sizes round up, so the week never comes up short
const clampInt = (v, lo, hi, d) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};

/** A weekly-amount task, cleaned to the spec's limits (15 min–20 h a week, 5 min–3 h a day). Null without a name. */
export function normalizeWeeklyTask(raw) {
  if (!raw || typeof raw !== "object") return null;
  const name = String(raw.name ?? "").trim().slice(0, 120);
  if (!name) return null;
  const per = raw.per === "day" ? "day" : "week";
  const amount = per === "day" ? clampInt(raw.amount, 5, 180, 20) : clampInt(raw.amount, 15, 20 * 60, 60);
  const session = per === "week" && raw.session != null && !raw.oneSession ? clampInt(raw.session, 5, 8 * 60, null) : null;
  const t = {
    id: raw.id ?? `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    name,
    amount,
    per,
    oneSession: per === "week" && raw.oneSession === true,
    session,
    when: Object.hasOwn(WHEN, raw.when) ? raw.when : "any",
  };
  const d = normalizeTaskDeadline(raw.deadline);
  if (d) t.deadline = d;
  if (typeof raw.addedISO === "string" && ISO.test(raw.addedISO)) t.addedISO = raw.addedISO;
  return t;
}

/** Is this already a weekly-amount task? */
export const isWeeklyTask = (t) => t != null && typeof t === "object" && t.amount != null && (t.per === "week" || t.per === "day");

/**
 * Old tasks ({ min, max, repeatWeekdays }) → weekly-amount tasks, by the build spec:
 * - every day → the amount a day, `min` if min < max (daily over-commitment was the complaint), else `max`;
 * - N certain days → N × max a week, fixed split N × max (the weekdays themselves are dropped);
 * - a deadline carries over.
 */
export function migrateOldTask(old) {
  if (!old || typeof old !== "object") return null;
  if (isWeeklyTask(old)) return normalizeWeeklyTask(old);
  const min = Math.max(5, Number(old.min) || 30);
  const max = Math.max(min, Number(old.max) || min);
  const days = normalizeRepeatWeekdays(old.repeatWeekdays);
  const base = { id: old.id, name: old.name, deadline: old.deadline, when: "any" };
  if (!days) return normalizeWeeklyTask({ ...base, per: "day", amount: min < max ? min : max });
  return normalizeWeeklyTask({ ...base, per: "week", amount: days.length * max, session: max });
}

/** Migrates a whole task list; `changed` says whether to show "Tasks now use a weekly amount. Check yours →". */
export function migrateTaskList(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  const changed = list.some((t) => !isWeeklyTask(t));
  return { tasks: list.map(migrateOldTask).filter(Boolean), changed };
}

/**
 * The fixed-split choices for the popover: every size from 30/45/60/90/120 that divides the week amount evenly
 * into 2–7 sessions. A choice needing more days than are available is marked `needsDays`.
 * @returns {Array<{ size: number, count: number, label: string, needsDays: number | null }>}
 */
export function splitChoices(amount, availableDays = 7) {
  const out = [];
  for (const size of FIXED_SIZES) {
    if (amount % size !== 0) continue;
    const count = amount / size;
    if (count < 2 || count > 7) continue;
    out.push({ size, count, label: `${count} × ${formatDuration(size)}`, needsDays: count > availableDays ? count : null });
  }
  return out;
}

/** "about 4 × 45m", "3 × 1h" (fixed), "2h, once" */
export function describeSplit(task, { size, count }) {
  if (task.oneSession) return `${formatDuration(task.amount)}, once`;
  return `${task.session ? "" : "about "}${count} × ${formatDuration(size)}`;
}

/**
 * How a week amount is cut, before looking at the week: { size, count }.
 * Fixed split → as many of that size as the amount holds. Auto → the fewest sessions that keep each at or
 * under 90 min, rounded to 15. Never more sessions than days (one a day at most).
 */
export function splitWeekly(task, amount = task.amount, eligibleDays = 7) {
  const days = Math.max(1, eligibleDays);
  if (task.oneSession || amount <= SESSION_MIN) return { size: amount, count: 1 };
  if (task.session) return { size: task.session, count: Math.min(days, Math.max(1, Math.round(amount / task.session))) };
  const count = Math.min(days, Math.max(1, Math.ceil(amount / SESSION_MAX)));
  return { size: ceil15(amount / count), count };
}

/**
 * This week's target and the days a task may use, from the plan week, its deadline and when it was added.
 * - Added mid-week: the target is prorated to the days left, rounded to 15 ("this week 1 h 15 (added Thu)").
 * - Deadline: no days after it; a week wholly after it gets nothing.
 * - One session only with a deadline is a one-off: it belongs to the week it was added in (or, without that,
 *   the week holding the deadline).
 * @returns {{ target: number, days: number[], prorated: boolean }}
 */
export function weekShare(task, planMondayISO) {
  const all = [0, 1, 2, 3, 4, 5, 6];
  const iso = (d) => (planMondayISO ? planDayISOForWeekdayIndex(planMondayISO, d) : null);
  let days = all;
  if (planMondayISO && task.deadline) days = days.filter((d) => iso(d) <= task.deadline);
  if (planMondayISO && task.oneSession && task.deadline) {
    const home = task.addedISO ?? task.deadline;
    if (!(iso(0) <= home && home <= iso(6))) days = [];
  }
  let prorated = false;
  if (planMondayISO && task.addedISO && iso(0) < task.addedISO && task.addedISO <= iso(6)) {
    days = days.filter((d) => iso(d) >= task.addedISO);
    prorated = true;
  }
  if (!days.length) return { target: 0, days: [], prorated };
  if (task.per === "day") return { target: task.amount * days.length, days, prorated };
  const target = prorated && !task.oneSession ? round15((task.amount * days.length) / 7) : task.amount;
  return { target, days, prorated };
}

/**
 * Design's spreading rule (length.md, end): a full week is a ring, so the gap from Sunday to next Monday counts.
 * Sessions sit ⌊7/n⌋ or ⌈7/n⌉ days apart. These are the base patterns (Mon = 0):
 * 2 → Mon, Thu · 3 → Mon, Wed, Fri · 4 → Mon, Wed, Fri, Sun · 5 → Mon, Tue, Thu, Fri, Sat.
 */
export const RING_PATTERNS = Object.freeze({
  1: [0], 2: [0, 3], 3: [0, 2, 4], 4: [0, 2, 4, 6], 5: [0, 1, 3, 4, 5], 6: [0, 1, 2, 3, 4, 5], 7: [0, 1, 2, 3, 4, 5, 6],
});

/**
 * The days a week task's sessions go on.
 * - Full week, 2+ sessions: try all 7 rotations of the ring pattern; keep the one where the most sessions have
 *   room in their window; on a tie, the one starting nearest the week's start.
 * - A shorter week (added mid-week, or cut by a deadline): spread linearly over the days left, no ring.
 * - One session: the roomiest day.
 * - A pattern day with no room: the nearest day with room that doesn't already have this task, preferring later days.
 * @param {{ days: number[], count: number, fullWeek: boolean, fits: (d:number)=>boolean, spare: (d:number)=>number }} p
 * @returns {number[]} chosen days (may be fewer than count)
 */
export function pickDays({ days, count, fullWeek, fits, spare }) {
  if (!days.length || count < 1) return [];
  if (count === 1) {
    const ok = days.filter(fits);
    if (!ok.length) return [];
    return [ok.reduce((a, b) => (spare(b) > spare(a) ? b : a))];
  }
  let aims;
  if (fullWeek && RING_PATTERNS[count]) {
    let best = null;
    for (let r = 0; r < 7; r += 1) {
      const set = RING_PATTERNS[count].map((p) => (p + r) % 7);
      const score = set.filter(fits).length;
      if (!best || score > best.score) best = { set, score }; // ties keep the earlier rotation
    }
    aims = [...best.set].sort((a, b) => a - b);
  } else {
    aims = Array.from({ length: count }, (_, i) => days[Math.round((i * (days.length - 1)) / (count - 1))]);
  }
  const chosen = [];
  // Days that fit their aim first, so a fallback never steals another session's aimed day.
  for (const aim of aims) if (fits(aim) && days.includes(aim) && !chosen.includes(aim)) chosen.push(aim);
  for (const aim of aims) {
    if (chosen.includes(aim)) continue;
    let pick = null;
    for (const d of days) {
      if (chosen.includes(d) || !fits(d)) continue;
      const key = [Math.abs(d - aim), d < aim ? 1 : 0]; // nearest, then later
      if (!pick || key[0] < pick.key[0] || (key[0] === pick.key[0] && key[1] < pick.key[1])) pick = { d, key };
    }
    if (pick) chosen.push(pick.d);
  }
  return chosen;
}

function windowMinutes(segments, window) {
  let total = 0;
  for (const s of segments) {
    const a = window ? Math.max(s.start, window.start) : s.start;
    const b = window ? Math.min(s.end, window.end) : s.end;
    if (b > a) total += b - a;
  }
  return total;
}

/**
 * Chooses each task's days for the plan week and returns the sessions per day, for
 * computeWeekPreviews / computeWeekFitDiagnostics ({ tasksByDay }).
 * Tasks go in priority order. A day task takes one session on each of its days that has room. A week task
 * takes `count` days, at most one session a day, spread around the week (pickDays). What finds no day is
 * returned in `unallocated`.
 *
 * Room is tracked as real free pieces, not a daily total: a session needs one piece long enough inside its
 * time window, and taking it cuts it out of the tightest piece that holds it (as placement roughly will).
 * Auto split "fits the gaps" (length.md): it tries the fewest sessions first (each ≤ 90 min), then more and
 * shorter ones down to 30 min, and keeps the first split that places every session, else the one that places
 * the most minutes.
 * `fixed`: sessions that must stay where they are ({ taskId, dayIdx, startMinutes, endMinutes }: written to Google, or moved
 * there by the owner). They're cut out of room first, count toward their task's days and minutes, and come back in
 * tasksByDay with `fixedStart` so the preview places them exactly.
 * @returns {{ tasksByDay: Array<Array<object>>, unallocated: Array<{ taskId, name, size, missing }>, info: Map<id, { target, size, count, days, prorated }> }}
 */
export function allocateWeek({ gapsByDay, tasks, keepBuffer, planMondayISO = null, fixed = [] }) {
  const room = gapsByDay.map((gaps) => (gaps.length ? applyReserve(gaps, keepBuffer).segments.map((s) => ({ start: s.start, end: s.end })) : []));
  const tasksByDay = Array.from({ length: 7 }, () => []);
  const unallocated = [];
  const info = new Map();

  // Fixed sessions (already written, or moved by the owner): cut out of room first, at exactly their time,
  // and placed by the preview where they are (fixedStart). They count toward their task's share below.
  const known = new Map(tasks.map((t) => [String(t.id), t]));
  const fixedByTask = new Map();
  for (const f of fixed) {
    const task = known.get(String(f.taskId));
    if (!task || !(f.dayIdx >= 0 && f.dayIdx < 7) || !(f.endMinutes > f.startMinutes)) continue;
    const list = fixedByTask.get(task.id) ?? [];
    if (list.some((x) => x.dayIdx === f.dayIdx)) continue; // one session a day still holds
    list.push(f);
    fixedByTask.set(task.id, list);
    room[f.dayIdx] = cutOut(room[f.dayIdx], f.startMinutes, f.endMinutes);
    const size = f.endMinutes - f.startMinutes;
    tasksByDay[f.dayIdx].push({ id: task.id, name: task.name, min: size, max: size, average: size, window: null, deadline: task.deadline ?? null, sessionOf: task.id, fixedStart: f.startMinutes, fixed: true });
  }

  /** The tightest free piece on day d that holds `size` minutes inside `window`, as [index, start] or null. */
  const findPiece = (pieces, size, window) => {
    let best = null;
    pieces.forEach((p, i) => {
      const s = window ? Math.max(p.start, window.start) : p.start;
      const e = window ? Math.min(p.end, window.end) : p.end;
      if (e - s >= size && (!best || e - s < best.len)) best = { i, start: s, len: e - s };
    });
    return best;
  };
  const carve = (pieces, size, window) => {
    const hit = findPiece(pieces, size, window);
    const p = pieces[hit.i];
    const rest = [];
    if (hit.start - p.start >= 5) rest.push({ start: p.start, end: hit.start });
    if (p.end - (hit.start + size) >= 5) rest.push({ start: hit.start + size, end: p.end });
    return [...pieces.slice(0, hit.i), ...rest, ...pieces.slice(hit.i + 1)];
  };

  for (const task of tasks) {
    const window = WHEN[task.when] ?? null;
    const share0 = weekShare(task, planMondayISO);
    const fixedHere = fixedByTask.get(task.id) ?? [];
    const fixedDays = new Set(fixedHere.map((f) => f.dayIdx));
    const fixedMinutes = fixedHere.reduce((m, f) => m + (f.endMinutes - f.startMinutes), 0);
    // What's left to place once the fixed sessions are counted: their days and their minutes.
    const share = fixedHere.length
      ? { ...share0, days: share0.days.filter((d) => !fixedDays.has(d)), target: task.per === "day" ? share0.target : Math.max(0, share0.target - fixedMinutes) }
      : share0;
    const fits = (d, size) => !!findPiece(room[d], size, window);
    const spare = (d) => windowMinutes(room[d], window);
    const take = (d, size, n, of) => {
      room[d] = carve(room[d], size, window);
      tasksByDay[d].push({ id: task.id, name: task.name, min: size, max: size, average: size, window, deadline: task.deadline ?? null, sessionOf: task.id, sessionIndex: n, sessionCount: of });
    };
    const fixedSize = fixedHere.length ? fixedHere[0].endMinutes - fixedHere[0].startMinutes : 0;
    if (!share0.target) { info.set(task.id, { ...share0, size: 0, count: 0 }); continue; }
    if (fixedHere.length && (task.oneSession || share.target < 15 || !share.days.length) && task.per !== "day") {
      info.set(task.id, { ...share0, size: fixedSize, count: fixedHere.length });
      continue;
    }

    if (task.per === "day") {
      const ok = share.days.filter((d) => fits(d, task.amount));
      ok.forEach((d, i) => take(d, task.amount, i + 1, share.days.length));
      info.set(task.id, { ...share0, size: task.amount, count: share0.days.length });
      if (ok.length < share.days.length) unallocated.push({ taskId: task.id, name: task.name, size: task.amount, missing: share.days.length - ok.length });
      continue;
    }

    const first = splitWeekly(task, share.target, share.days.length);
    const options = [first];
    if (!task.session && !task.oneSession) {
      // Auto: also try more, shorter sessions (never under 30 min, never more than the days available).
      for (let c = first.count + 1; c <= share.days.length; c += 1) {
        const size = ceil15(share.target / c);
        if (size < SESSION_MIN) break;
        if (!options.some((o) => o.size === size)) options.push({ size, count: c });
      }
    }
    let best = null;
    for (const opt of options) {
      const chosen = pickDays({ days: share.days, count: opt.count, fullWeek: share.days.length === 7, fits: (d) => fits(d, opt.size), spare });
      const minutes = chosen.length * opt.size;
      if (!best || minutes > best.minutes) best = { split: opt, chosen, minutes };
      if (chosen.length === opt.count) break;
    }
    const { split, chosen } = best;
    info.set(task.id, fixedHere.length ? { ...share0, size: split.size, count: split.count + fixedHere.length } : { ...share, ...split });
    // Taken in day order, so session numbers run Monday → Sunday ("Session 2 of 4").
    chosen.sort((a, b) => a - b).forEach((d, i) => take(d, split.size, i + 1, split.count));
    if (chosen.length < split.count) unallocated.push({ taskId: task.id, name: task.name, size: split.size, missing: split.count - chosen.length });
  }
  // Number every task's sessions Monday → Sunday, fixed ones included ("Session 2 of 4").
  const byTask = new Map();
  for (let d = 0; d < 7; d += 1) for (const s of tasksByDay[d]) byTask.set(s.sessionOf, [...(byTask.get(s.sessionOf) ?? []), s]);
  for (const [id, list] of byTask) list.forEach((s, i) => { s.sessionIndex = i + 1; s.sessionCount = Math.max(list.length, info.get(id)?.count ?? 0); });
  return { tasksByDay, unallocated, info };
}

/** Free pieces minus [start, end). */
function cutOut(pieces, start, end) {
  const out = [];
  for (const p of pieces) {
    if (end <= p.start || start >= p.end) { out.push(p); continue; }
    if (start - p.start >= 5) out.push({ start: p.start, end: start });
    if (p.end - end >= 5) out.push({ start: end, end: p.end });
  }
  return out;
}

/**
 * The meter (length.md): done = sessions whose end has passed; planned = still to come; short = what doesn't fit.
 * Day tasks also get 7 cells: "done" | "planned" | "short" | null (not a day for it).
 * @returns {Map<id, { target, done, planned, short, cells: Array<string|null> | null, text: string }>}
 */
export function weekProgress({ tasks, previewsByDay, allocation, planMondayISO, now = new Date() }) {
  const todayISO = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const out = new Map();
  for (const t of tasks) {
    const share = allocation?.info?.get(t.id) ?? weekShare(t, planMondayISO);
    out.set(t.id, { target: share.target ?? 0, done: 0, planned: 0, short: 0, cells: t.per === "day" ? Array(7).fill(null) : null, days: share.days ?? [] });
  }
  for (const [dayIdx, plan] of previewsByDay) {
    const dayISO = planDayISOForWeekdayIndex(planMondayISO, dayIdx);
    for (const s of plan?.scheduled ?? []) {
      const p = out.get(s.taskId);
      if (!p) continue;
      const past = dayISO < todayISO || (dayISO === todayISO && s.endMinutes <= nowMin);
      if (past) p.done += s.duration;
      else p.planned += s.duration;
      if (p.cells) p.cells[dayIdx] = past ? "done" : "planned";
    }
  }
  for (const t of tasks) {
    const p = out.get(t.id);
    p.short = Math.max(0, p.target - p.done - p.planned);
    if (p.cells) for (const d of p.days) if (!p.cells[d]) p.cells[d] = "short";
    if (t.per === "day") {
      const doneDays = p.cells.filter((c) => c === "done").length;
      p.text = `${doneDays} of ${p.days.length} days`;
    } else if (p.target && p.done >= p.target) {
      p.text = `${formatDuration(p.target)} of ${formatDuration(p.target)} ✓`;
    } else {
      p.text = `${formatDuration(p.done)} of ${formatDuration(p.target)}${p.short ? ` · ${formatDuration(p.short)} doesn't fit` : ""}`;
    }
    delete p.days;
  }
  return out;
}

/** "3h a week", "20m a day", "2h, once" — for task rows and the Google event description. */
export function describeAmount(task) {
  if (task.oneSession) return `${formatDuration(task.amount)}, once`;
  return `${formatDuration(task.amount)} a ${task.per}`;
}
