/** The owner's own pool of ideas and activities, and "Add ideas" (random or similar) from the catalogue. Pure. */

export const POOL_MIN_MINUTES = 5;
export const POOL_MAX_MINUTES = 240;

function normTag(t) {
  return String(t ?? "").trim().toLowerCase().replace(/\s+/g, "-").slice(0, 24);
}

export function normalizeTags(raw) {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map(normTag).filter(Boolean))].slice(0, 8);
}

function normName(s) {
  return String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

export function createPoolItemId() {
  return `a-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** @returns {null | { id: string, name: string, tags: string[], min: number, max: number, catalogueId?: string }} */
export function normalizePoolItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  const name = String(raw.name ?? "").trim().slice(0, 120);
  if (!name) return null;
  let min = Math.round(Number(raw.min));
  let max = Math.round(Number(raw.max));
  if (!Number.isFinite(min)) min = 30;
  if (!Number.isFinite(max)) max = min;
  min = Math.min(POOL_MAX_MINUTES, Math.max(POOL_MIN_MINUTES, min));
  max = Math.min(POOL_MAX_MINUTES, Math.max(min, max));
  const item = {
    id: typeof raw.id === "string" && raw.id ? raw.id : createPoolItemId(),
    name,
    tags: normalizeTags(raw.tags),
    min,
    max,
  };
  if (typeof raw.catalogueId === "string" && raw.catalogueId) item.catalogueId = raw.catalogueId;
  return item;
}

export function normalizePool(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const r of raw) {
    const item = normalizePoolItem(r);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

function inPool(pool, entry) {
  const n = normName(entry.name);
  return pool.some((p) => (entry.id && p.catalogueId === entry.id) || normName(p.name) === n);
}

function shuffled(list, rng) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Ideas to add to the pool. Never returns something already in it.
 * "similar" ranks catalogue entries by how many of the pool's tags they share (weighted by how often
 * the pool uses each tag); with nothing to compare against it falls back to random and says so.
 * @param {Array} pool
 * @param {ReadonlyArray} catalogue
 * @param {{ mode?: "random" | "similar", count?: number, rng?: () => number }} [opts]
 * @returns {{ ideas: Array, mode: "random" | "similar", fellBack: boolean }}
 */
export function suggestIdeas(pool, catalogue, { mode = "random", count = 3, rng = Math.random } = {}) {
  const fresh = catalogue.filter((c) => !inPool(pool, c));
  if (mode === "similar") {
    const weight = new Map();
    for (const p of pool) for (const t of p.tags) weight.set(t, (weight.get(t) || 0) + 1);
    const scored = shuffled(fresh, rng)
      .map((c) => ({ c, score: c.tags.reduce((s, t) => s + (weight.get(t) || 0), 0) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);
    if (scored.length) {
      // Take from the best-scoring third so "similar" doesn't always return the same three.
      const top = scored.slice(0, Math.max(count, Math.ceil(scored.length / 3)));
      return { ideas: shuffled(top, rng).slice(0, count).map((x) => x.c), mode: "similar", fellBack: false };
    }
    return { ideas: shuffled(fresh, rng).slice(0, count), mode: "random", fellBack: true };
  }
  return { ideas: shuffled(fresh, rng).slice(0, count), mode: "random", fellBack: false };
}

/** Adds catalogue ideas to the pool as the owner's own items (copied, so editing one never edits the catalogue). */
export function addIdeasToPool(pool, ideas) {
  const next = [...pool];
  for (const idea of ideas) {
    if (inPool(next, idea)) continue;
    const item = normalizePoolItem({ name: idea.name, tags: idea.tags, min: idea.min, max: idea.max, catalogueId: idea.id });
    if (item) next.push(item);
  }
  return next;
}
