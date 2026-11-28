/**
 * Step 2's weekly-amount tasks (design/length.md, "Build spec", option 1; calendar.md §3 where length.md
 * doesn't override it): the composer sentence
 *   [name] · [1 h a week ▾] · [about 1 × 1 h ▾] · [any time ▾] · [no deadline ▾]  Add
 * its token popovers, and the task rows with this week's meter. The rules live in
 * src/tasks/weekly-tasks.js; this file only shows them and records the owner's choices.
 */
import { createTaskId } from "../shared/constants.js";
import { formatDuration } from "../shared/time.js";
import { normalizeTaskDeadline } from "../tasks/task-deadlines.js";
import { formatShortPlanDay, toISODateOnlyLocal, parseISODateLocal } from "../week-plan/plan-week.js";
import {
  WEEK_AMOUNTS,
  DAY_AMOUNTS,
  WHEN,
  DEFAULT_TASK,
  splitChoices,
  splitWeekly,
  describeSplit,
  describeAmount,
  normalizeWeeklyTask,
  weekProgress,
} from "../tasks/weekly-tasks.js";
import { reorderArrowsHtml, reorderRowAttrs } from "./reorder.js";

const DAY_SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
export const WHEN_LABEL = Object.freeze({ any: "any time", morning: "mornings", afternoon: "afternoons", evening: "evenings" });
const WHEN_HINT = { any: "", morning: "before 12", afternoon: "12–17", evening: "after 17" };
// The amount limits (weekly-tasks.js normalizeWeeklyTask): 15 min–20 h a week, 5 min–3 h a day.
const LIMITS = { week: { min: 15, max: 20 * 60, step: 15 }, day: { min: 5, max: 180, step: 5 } };

const fmt = formatDuration;

/** The split token: "about 4 × 45m", "3 × 1h", and "1 session" when the week is one session (Design 10a). */
export const splitText = (task, split) => (split.count === 1 ? "1 session" : describeSplit(task, split));

/** "1h a week", "2h, once", "20m a day" */
export const amountLabel = d => (d.oneSession ? `${fmt(d.amount)}, once` : `${fmt(d.amount)} a ${d.per}`);

/**
 * @param {object} ctx
 * @param {object} ctx.els
 * @param {() => object} ctx.profile
 * @param {() => { allocation: object, previewsByDay: Map, planMonday: string, orderedDayIndices: number[] }} ctx.planWeek
 * @param {() => void} ctx.refresh
 * @param {(entry: object) => void} ctx.pushUndo
 * @param {(step: number) => void} ctx.setActiveStep
 * @param {() => void} ctx.showTasksTab
 * @param {(el, text, type?) => void} ctx.setMessage
 * @param {(el) => void} ctx.clearMessage
 * @param {(s) => string} ctx.escapeHtml
 * @param {(s) => string} ctx.escapeAttr
 * @param {() => ScrollBehavior} ctx.scrollBehavior
 * @param {() => Date} [ctx.now]
 */
export function createTaskUi(ctx) {
  const { els, profile, escapeHtml, escapeAttr } = ctx;
  const now = ctx.now ?? (() => new Date());
  const freshDraft = () => ({ ...DEFAULT_TASK, deadline: null });
  let draft = freshDraft();
  let editingId = null;
  let openTok = null;
  let otherOpen = false;

  // ---- what the week offers the draft ----
  /** Days with free time inside the task's "when" window (for "needs N days" and the auto estimate). */
  const daysInWindow = when => {
    const w = WHEN[when] ?? null;
    const n = (ctx.planGaps ? ctx.planGaps() : profile().gapsByDay).filter(gaps =>
      gaps.some(g => (w ? Math.min(g.endMinutes, w.end) - Math.max(g.startMinutes, w.start) > 0 : true)),
    ).length;
    return n;
  };

  const splitLabelFor = d => {
    if (d.per !== "week" || d.oneSession) return null;
    const { size, count } = splitWeekly(d, d.amount, daysInWindow(d.when) || 7);
    return splitText(d, { size, count });
  };

  // ---- the composer ----
  const tokenHtml = (tok, label, title) =>
    `<button type="button" class="tok" data-tok="${tok}" aria-haspopup="dialog" aria-expanded="${openTok === tok}" title="${escapeAttr(title)}">${escapeHtml(label)} <span aria-hidden="true">▾</span></button>`;

  const renderComposer = () => {
    if (!els.taskTokens) return;
    const split = splitLabelFor(draft);
    els.taskTokens.innerHTML = [
      tokenHtml("amount", amountLabel(draft), "How much time it deserves"),
      split ? tokenHtml("split", split, "How it's split into sessions") : "",
      tokenHtml("when", WHEN_LABEL[draft.when], "When in the day"),
      tokenHtml("deadline", draft.deadline ? `by ${formatShortPlanDay(draft.deadline)}` : "no deadline", "Deadline"),
    ].join("");
    if (els.taskSubmitBtn) els.taskSubmitBtn.textContent = editingId != null ? "Save" : "Add";
    if (els.cancelTaskEditBtn) els.cancelTaskEditBtn.hidden = editingId == null;
  };

  const opt = (attrs, label, { active = false, disabled = false, hint = "" } = {}) =>
    `<button type="button" class="tok-opt${active ? " active" : ""}" ${attrs}${disabled ? " disabled" : ""} aria-pressed="${active}">${label}${hint ? ` <small>${hint}</small>` : ""}${active ? ' <span class="tok-check" aria-hidden="true">✓</span>' : ""}</button>`;

  const popoverHtml = tok => {
    if (tok === "amount") {
      const values = draft.per === "day" ? DAY_AMOUNTS : WEEK_AMOUNTS;
      const lim = LIMITS[draft.per];
      const isPreset = values.includes(draft.amount);
      const other = otherOpen || !isPreset
        ? `<span class="tok-other"><label class="sr-only" for="amountOther">Minutes ${draft.per === "day" ? "a day" : "a week"}</label><input id="amountOther" class="input input-sm" type="number" min="${lim.min}" max="${lim.max}" step="${draft.per === "day" && draft.amount < 60 ? 5 : lim.step}" value="${draft.amount}"> <span class="muted">min a ${draft.per}</span> <button type="button" class="btn btn-sm" data-amt-set>Set</button></span>`
        : "";
      return `
        <div class="tok-seg" role="group" aria-label="Per">
          <button type="button" class="chip chip-sm${draft.per === "week" ? " active" : ""}" data-amt-per="week" aria-pressed="${draft.per === "week"}">a week</button>
          <button type="button" class="chip chip-sm${draft.per === "day" ? " active" : ""}" data-amt-per="day" aria-pressed="${draft.per === "day"}">a day</button>
        </div>
        <div class="tok-list">
          ${values.map(v => opt(`data-amt-val="${v}"`, fmt(v), { active: !draft.oneSession && draft.amount === v })).join("")}
          ${opt("data-amt-other", "Other…", { active: !isPreset && !draft.oneSession })}
          ${other}
        </div>
        ${draft.per === "week" ? `<hr>${opt("data-amt-once", "One session only", { active: draft.oneSession, hint: `e.g. ${fmt(draft.amount)} once` })}` : ""}`;
    }
    if (tok === "split") {
      const days = daysInWindow(draft.when) || 7;
      const choices = splitChoices(draft.amount, days);
      return `
        <div class="tok-list">
          ${opt('data-split="auto"', "Auto", { active: !draft.session, hint: "fits your free time" })}
          <hr>
          ${choices.length
            ? choices.map(c => opt(`data-split="${c.size}"`, c.label, { active: draft.session === c.size, disabled: !!c.needsDays, hint: c.needsDays ? `needs ${c.needsDays} days` : "" })).join("")
            : `<p class="muted tok-note">No even split for ${fmt(draft.amount)}, so Auto it is.</p>`}
        </div>`;
    }
    if (tok === "when") {
      return `<div class="tok-list">${Object.keys(WHEN).map(w => opt(`data-when="${w}"`, WHEN_LABEL[w], { active: draft.when === w, hint: WHEN_HINT[w] })).join("")}</div>`;
    }
    if (tok === "deadline") {
      return `
        <div class="tok-list">
          ${opt("data-deadline-none", "No deadline", { active: !draft.deadline })}
          <hr>
          <label class="tok-date"><span>Finish by</span> <input type="date" class="input input-sm" id="taskDeadline" value="${draft.deadline ?? ""}"></label>
          <p class="muted tok-note">The amount applies each week up to that date. With “One session only” it's a one-off before it.</p>
        </div>`;
    }
    return "";
  };

  const tokButton = tok => els.taskTokens?.querySelector(`[data-tok="${tok}"]`);

  const positionPop = () => {
    const pop = els.tokPop;
    const btn = tokButton(openTok);
    if (!pop || !btn) return;
    const form = pop.offsetParent ?? els.taskForm;
    const f = form.getBoundingClientRect();
    const b = btn.getBoundingClientRect();
    const left = Math.max(8, Math.min(b.left - f.left, f.width - pop.offsetWidth - 8));
    pop.style.left = `${left}px`;
    pop.style.top = `${b.bottom - f.top + 6}px`;
  };

  const openPop = (tok, { focus = true } = {}) => {
    openTok = tok;
    renderComposer();
    els.tokPop.innerHTML = popoverHtml(tok);
    els.tokPop.dataset.for = tok;
    els.tokPop.setAttribute("aria-label", { amount: "Amount", split: "Split", when: "When in the day", deadline: "Deadline" }[tok]);
    els.tokPop.hidden = false;
    positionPop();
    if (focus) (els.tokPop.querySelector("input, .tok-opt.active, .tok-opt:not([disabled]), button") ?? els.tokPop).focus();
  };

  const closePop = ({ restoreFocus = false } = {}) => {
    if (!openTok) return;
    const tok = openTok;
    openTok = null;
    otherOpen = false;
    if (els.tokPop) els.tokPop.hidden = true;
    renderComposer();
    if (restoreFocus) tokButton(tok)?.focus();
  };

  /** Re-render the open popover after a change that keeps it open, keeping focus on the same control. */
  const refreshPop = focusSel => {
    renderComposer();
    els.tokPop.innerHTML = popoverHtml(openTok);
    positionPop();
    (focusSel ? els.tokPop.querySelector(focusSel) : null)?.focus();
  };

  const setAmount = minutes => {
    const lim = LIMITS[draft.per];
    const step = draft.per === "day" && minutes < 60 ? 5 : lim.step;
    let m = Math.round(Number(minutes) / step) * step;
    if (!Number.isFinite(m)) return;
    m = Math.min(lim.max, Math.max(lim.min, m));
    draft.amount = m;
    if (draft.session && m % draft.session !== 0) draft.session = null; // a fixed split that no longer divides goes back to Auto
  };

  const onPopClick = event => {
    const t = event.target;
    const per = t.closest("[data-amt-per]");
    if (per) {
      if (per.dataset.amtPer !== draft.per) {
        draft.per = per.dataset.amtPer;
        draft.oneSession = false;
        draft.session = null;
        draft.amount = draft.per === "day" ? 20 : DEFAULT_TASK.amount;
        otherOpen = false;
      }
      refreshPop(`[data-amt-per="${draft.per}"]`);
      return;
    }
    const val = t.closest("[data-amt-val]");
    if (val) {
      setAmount(Number(val.dataset.amtVal));
      draft.oneSession = false;
      closePop({ restoreFocus: true });
      return;
    }
    if (t.closest("[data-amt-other]")) {
      otherOpen = true;
      refreshPop("#amountOther");
      return;
    }
    if (t.closest("[data-amt-set]")) {
      setAmount(els.tokPop.querySelector("#amountOther")?.value);
      draft.oneSession = false;
      closePop({ restoreFocus: true });
      return;
    }
    if (t.closest("[data-amt-once]")) {
      draft.oneSession = !draft.oneSession;
      if (draft.oneSession) draft.session = null;
      closePop({ restoreFocus: true });
      return;
    }
    const split = t.closest("[data-split]");
    if (split && !split.disabled) {
      draft.session = split.dataset.split === "auto" ? null : Number(split.dataset.split);
      closePop({ restoreFocus: true });
      return;
    }
    const when = t.closest("[data-when]");
    if (when) {
      draft.when = when.dataset.when;
      closePop({ restoreFocus: true });
      return;
    }
    if (t.closest("[data-deadline-none]")) {
      draft.deadline = null;
      closePop({ restoreFocus: true });
    }
  };

  const resetComposer = () => {
    editingId = null;
    draft = freshDraft();
    closePop();
    renderComposer();
  };

  const submit = () => {
    const p = profile();
    const name = els.taskName.value.trim();
    if (!name) {
      ctx.setMessage(els.taskMessage, "Give the task a name.", "error");
      els.taskName.focus();
      return;
    }
    const existing = editingId != null ? p.tasks.find(t => t.id === editingId) : null;
    const task = normalizeWeeklyTask({
      ...draft,
      id: existing ? existing.id : createTaskId(),
      name,
      // New tasks remember the day they were added, so this week's share is prorated (length.md, "Edge rules").
      addedISO: existing ? existing.addedISO : toISODateOnlyLocal(now()),
    });
    if (!task) return;
    ctx.pushUndo({ kind: "tasks", tasks: p.tasks.map(t => ({ ...t })) });
    if (existing) p.tasks = p.tasks.map(t => (t.id === existing.id ? task : t));
    else p.tasks = [...p.tasks, task];
    if (existing) ctx.onTaskEdited?.(existing.id);
    els.taskName.value = "";
    ctx.clearMessage(els.taskMessage);
    resetComposer();
    ctx.refresh();
    els.taskName.focus();
  };

  const editTask = id => {
    const task = profile().tasks.find(t => t.id === id);
    if (!task) return;
    editingId = id;
    draft = { amount: task.amount, per: task.per, oneSession: task.oneSession, session: task.session, when: task.when, deadline: task.deadline ?? null };
    els.taskName.value = task.name;
    ctx.showTasksTab();
    ctx.setActiveStep(2);
    renderComposer();
    els.taskForm?.scrollIntoView({ behavior: ctx.scrollBehavior(), block: "start" });
    els.taskName.focus({ preventScroll: true });
  };

  const removeTask = id => {
    const p = profile();
    ctx.pushUndo({ kind: "tasks", tasks: p.tasks.map(t => ({ ...t })) });
    p.tasks = p.tasks.filter(t => t.id !== id);
    if (editingId === id) {
      els.taskName.value = "";
      resetComposer();
    }
    ctx.refresh();
  };

  // ---- task rows ----
  const tokensFor = (task, info) => {
    const parts = [describeAmount(task)];
    if (task.when !== "any") parts.push(WHEN_LABEL[task.when]);
    // "about N × size" from this week's actual allocation (length.md, "The split")
    if (task.per === "week" && !task.oneSession) {
      parts.push(info?.count ? splitText(task, { size: info.size, count: info.count }) : task.session ? `${fmt(task.session)} sessions` : "auto split");
    }
    if (task.deadline) parts.push(`by ${formatShortPlanDay(task.deadline)}`);
    return parts.join(" · ");
  };

  const proratedNote = (task, info) => {
    if (!info?.prorated || !task.addedISO) return "";
    const d = parseISODateLocal(task.addedISO);
    const day = d ? DAY_SHORT[(d.getDay() + 6) % 7] : "";
    return `this week ${fmt(info.target)} (added ${day})`;
  };

  const meterHtml = (task, prog, order) => {
    if (!prog || !prog.target) return `<span class="meter"><span class="meter-text muted">not this week</span></span>`;
    if (prog.cells) {
      const cells = order
        .map(d => {
          const st = prog.cells[d];
          return `<span class="cell${st ? ` ${st}` : " off"}" title="${DAY_SHORT[d]}: ${st ?? "not a day for it"}"></span>`;
        })
        .join("");
      return `<span class="meter"><span class="cells" aria-hidden="true">${cells}</span><span class="meter-text">${escapeHtml(prog.text + pinnedNote(task))}</span></span>`;
    }
    const pct = v => `${Math.max(0, Math.min(100, (v / prog.target) * 100)).toFixed(1)}%`;
    return `<span class="meter"><span class="bar" aria-hidden="true"><span class="bar-done" style="width:${pct(prog.done)}"></span><span class="bar-planned" style="width:${pct(prog.planned)}"></span>${prog.short ? `<span class="bar-short" style="width:${pct(prog.short)}"></span>` : ""}</span><span class="meter-text">${escapeHtml(prog.text + pinnedNote(task))}</span></span>`;
  };
  /** "· incl. 45m moved by you" when the owner moved some of it in Google (Design 10b). */
  const pinnedNote = task => {
    const m = ctx.pinnedMinutes?.(task.id) ?? 0;
    return m ? ` · incl. ${fmt(m)} moved by you` : "";
  };

  const renderTasks = () => {
    const p = profile();
    if (els.taskCountMeta) els.taskCountMeta.textContent = p.tasks.length ? String(p.tasks.length) : "";
    if (!p.tasks.length) {
      els.taskList.innerHTML = `<div class="empty"><p>What deserves your time this week? e.g. “Spanish, 3 h a week”</p></div>`;
      return;
    }
    const week = ctx.planWeek(p);
    const progress = weekProgress({ tasks: p.tasks, previewsByDay: week.previewsByDay, allocation: week.allocation, planMondayISO: week.planMonday, now: now() });
    els.taskList.innerHTML = p.tasks
      .map((task, index) => {
        const info = week.allocation.info.get(task.id);
        const prog = progress.get(task.id);
        const note = proratedNote(task, info);
        return `
      <div class="row task-row" data-task-row="${escapeAttr(task.id)}" ${reorderRowAttrs(task.id, escapeAttr)}>
        <span class="rank">${index + 1}</span>
        <span class="row-main">${escapeHtml(task.name)}<small class="task-tokens">${escapeHtml(tokensFor(task, info))}</small>${note ? `<small class="task-note">${escapeHtml(note)}</small>` : ""}</span>
        ${meterHtml(task, prog, week.orderedDayIndices)}
        <span class="row-actions">
          ${reorderArrowsHtml(index, p.tasks.length, task.name, escapeAttr)}
          <button type="button" class="btn btn-sm" data-task-edit="${escapeAttr(task.id)}">Edit</button>
          <button type="button" class="btn btn-sm danger" data-task-delete="${escapeAttr(task.id)}">Delete</button>
        </span>
      </div>`;
      })
      .join("");
  };

  /** The Priority card's second line: "3h a week · evenings". */
  const priorityCaption = task => {
    const parts = [describeAmount(task)];
    if (task.when !== "any") parts.push(WHEN_LABEL[task.when]);
    if (task.deadline) parts.push(`by ${formatShortPlanDay(task.deadline)}`);
    return parts.join(" · ");
  };

  const bind = () => {
    els.taskTokens?.addEventListener("click", event => {
      const tok = event.target.closest("[data-tok]");
      if (!tok) return;
      if (openTok === tok.dataset.tok) closePop();
      else openPop(tok.dataset.tok);
    });
    els.tokPop?.addEventListener("click", onPopClick);
    els.tokPop?.addEventListener("change", event => {
      if (event.target.id === "taskDeadline") {
        draft.deadline = normalizeTaskDeadline(event.target.value) ?? null;
        renderComposer();
      }
    });
    els.tokPop?.addEventListener("keydown", event => {
      if (event.key === "Enter" && event.target.id === "amountOther") {
        event.preventDefault();
        setAmount(event.target.value);
        draft.oneSession = false;
        closePop({ restoreFocus: true });
      } else if (event.key === "Enter" && event.target.id === "taskDeadline") {
        event.preventDefault();
        draft.deadline = normalizeTaskDeadline(event.target.value) ?? null;
        closePop({ restoreFocus: true });
      }
    });
    document.addEventListener("keydown", event => {
      if (event.key === "Escape" && openTok) {
        event.stopPropagation();
        closePop({ restoreFocus: true });
      }
    }, true);
    document.addEventListener("pointerdown", event => {
      if (!openTok) return;
      const path = event.composedPath();
      if (path.includes(els.tokPop) || path.some(n => n instanceof Element && n.matches?.("[data-tok]"))) return;
      closePop();
    });
    els.cancelTaskEditBtn?.addEventListener("click", () => {
      els.taskName.value = "";
      ctx.clearMessage(els.taskMessage);
      resetComposer();
    });
  };

  return { renderComposer, renderTasks, priorityCaption, editTask, removeTask, submit, bind, resetComposer, closePop };
}
