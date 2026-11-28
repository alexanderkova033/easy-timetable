/**
 * Task order is priority: the higher a task, the earlier its sessions are placed. Two lists show it,
 * step 3's Priority card and step 2's task rows (Design 10a), and both use these controls.
 * The arrows are handled by the page's click delegation (data-priority-up / -down hold the index).
 */

/** ↑ ↓ for the row at `index` of `count`; the end arrows are disabled. */
export function reorderArrowsHtml(index, count, name, escapeAttr) {
  return `<button type="button" class="arw" data-priority-up="${index}" ${index === 0 ? "disabled" : ""} aria-label="Move ${escapeAttr(name)} up">↑</button><button type="button" class="arw" data-priority-down="${index}" ${index === count - 1 ? "disabled" : ""} aria-label="Move ${escapeAttr(name)} down">↓</button>`;
}

/** The attributes that make a row draggable for reordering. */
export function reorderRowAttrs(taskId, escapeAttr) {
  return `draggable="true" data-priority-id="${escapeAttr(taskId)}"`;
}

/**
 * Drag to reorder inside `listEl`: dropping a row on another moves it to that row's place.
 * @param {HTMLElement} listEl
 * @param {{ idFrom: (raw: string) => any, indexOf: (id: any) => number, move: (from: number, to: number) => void }} api
 */
export function bindReorderDrag(listEl, { idFrom, indexOf, move }) {
  if (!listEl) return;
  let dragged = null;
  listEl.addEventListener("dragstart", event => {
    const item = event.target.closest("[data-priority-id]");
    if (!item) return;
    dragged = idFrom(item.dataset.priorityId);
    item.classList.add("dragging");
    event.dataTransfer.effectAllowed = "move";
  });
  listEl.addEventListener("dragend", event => {
    event.target.closest("[data-priority-id]")?.classList.remove("dragging");
    dragged = null;
  });
  listEl.addEventListener("dragover", event => {
    if (dragged !== null && event.target.closest("[data-priority-id]")) event.preventDefault();
  });
  listEl.addEventListener("drop", event => {
    event.preventDefault();
    const target = event.target.closest("[data-priority-id]");
    if (!target || dragged === null) return;
    const targetId = idFrom(target.dataset.priorityId);
    if (targetId === dragged) return;
    move(indexOf(dragged), indexOf(targetId));
  });
}
