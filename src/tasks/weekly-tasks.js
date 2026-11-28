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
 * takes `count` days, at most one session a day, spread out: the day furthest from its other sessions, then
 * the one with most room in its time window. What finds no day is returned in `unallocated`.
 * @returns {{ tasksByDay: Array<Array<object>>, unallocated: Array<{ taskId, name, size, missing }>, info: Map<id, { target, size, count, days, prorated }> }}
 */
export function allocateWeek({ gapsByDay, tasks, keepBuffer, planMondayISO = null }) {
  const room = gapsByDay.map((gaps) => (gaps.length ? applyReserve(gaps, keepBuffer).segments.map((s) => ({ start: s.start, end: s.end })) : []));
  const used = Array(7).fill(0);
  const tasksByDay = Array.from({ length: 7 }, () => []);
  const unallocated = [];
  const info = new Map();

  for (const task of tasks) {
    const window = WHEN[task.when] ?? null;
    const share = weekShare(task, planMondayISO);
    const fits = (d, size) => windowMinutes(room[d], window) - used[d] >= size && windowMinutes(room[d], null) - used[d] >= size;
    const take = (d, size, n, of) => {
      used[d] += size;
      tasksByDay[d].push({ id: task.id, name: task.name, min: size, max: size, average: size, window, deadline: task.deadline ?? null, sessionOf: task.id, sessionIndex: n, sessionCount: of });
    };
    if (!share.target) { info.set(task.id, { ...share, size: 0, count: 0 }); continue; }

    if (task.per === "day") {
      const ok = share.days.filter((d) => fits(d, task.amount));
      ok.forEach((d, i) => take(d, task.amount, i + 1, share.days.length));
      info.set(task.id, { ...share, size: task.amount, count: share.days.length });
      if (ok.length < share.days.length) unallocated.push({ taskId: task.id, name: task.name, size: task.amount, missing: share.days.length - ok.length });
      continue;
    }

    const split = splitWeekly(task, share.target, share.days.length);
    info.set(task.id, { ...share, ...split });
    // Spread out: aim for evenly spaced days (4 sessions over Mon–Sun → Mon, Wed, Fri, Sun), then take the
    // nearest day with room to each aim, breaking ties by the most room in the task's window.
    // A single session goes on the roomiest day. One session a day, so the task's own picks never compete.
    const E = share.days;
    const spare = (d) => windowMinutes(room[d], window) - used[d];
    const aims = split.count === 1
      ? [null]
      : Array.from({ length: split.count }, (_, i) => E[Math.round((i * (E.length - 1)) / (split.count - 1))]);
    const chosen = [];
    for (const aim of aims) {
      let best = null;
      for (const d of E) {
        if (chosen.includes(d) || !fits(d, split.size)) continue;
        const key = [aim == null ? 0 : Math.abs(d - aim), -spare(d)];
        if (!best || key[0] < best.key[0] || (key[0] === best.key[0] && key[1] < best.key[1])) best = { d, key };
      }
      if (best) chosen.push(best.d);
    }
    // Taken in day order, so session numbers run Monday → Sunday ("Session 2 of 4").
    chosen.sort((a, b) => a - b).forEach((d, i) => take(d, split.size, i + 1, split.count));
    if (chosen.length < split.count) unallocated.push({ taskId: task.id, name: task.name, size: split.size, missing: split.count - chosen.length });
  }
  return { tasksByDay, unallocated, info };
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
