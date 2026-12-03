// Weighted pack drawing, pool filtering and level-based odds boost.
// Pure ES module: no DOM, no Node-only APIs, no dependencies.

export const RARITY_ORDER = ['N', 'R', 'SR', 'SSR', 'UR'];

/** Index of the first "high" rarity (SR) boosted by player level on base packs. */
const HIGH_RARITY_START = 2;
/** Level multiplier: 1 + 0.06 * (level - 1), capped at 2.5x. */
const LEVEL_BOOST_PER_LEVEL = 0.06;
const LEVEL_BOOST_CAP = 2.5;

/** Deterministic PRNG (mulberry32). Returns a () => number in [0, 1). */
export function createSeededRng(seed = 1) {
  let a = Number(seed) >>> 0;
  return function rand() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Level multiplier for high-rarity weights (1 at level 1, capped at 2.5). */
export function levelMultiplier(level) {
  const lv = Number.isFinite(level) ? Math.max(1, Math.floor(level)) : 1;
  return Math.min(LEVEL_BOOST_CAP, 1 + LEVEL_BOOST_PER_LEVEL * (lv - 1));
}

/**
 * Returns a NEW weights array. On the base pack, SR/SSR/UR weights are
 * multiplied by the level multiplier; other packs are returned unchanged.
 */
export function adjustWeightsForLevel(weights, level, isBasePack) {
  const out = Array.from(weights);
  if (!isBasePack) return out;
  const mult = levelMultiplier(level);
  for (let i = HIGH_RARITY_START; i < out.length; i++) out[i] *= mult;
  return out;
}

/**
 * Moves the weight of rarities absent from the pool onto the nearest present
 * rarity below (or, failing that, above), so a faction without UR simply
 * folds UR odds into its best existing tier. Returns a new array.
 */
function foldMissingRarities(weights, presentIdx) {
  const w = Array.from({ length: RARITY_ORDER.length }, (_, i) => Math.max(0, Number(weights[i]) || 0));
  const present = new Set(presentIdx);
  for (let i = w.length - 1; i >= 0; i--) {
    if (present.has(i) || w[i] === 0) continue;
    let target = -1;
    for (let j = i - 1; j >= 0; j--) if (present.has(j)) { target = j; break; }
    if (target < 0) for (let j = i + 1; j < w.length; j++) if (present.has(j)) { target = j; break; }
    if (target >= 0) w[target] += w[i];
    w[i] = 0;
  }
  return w;
}

function pickRarityIndex(weights, presentIdx, rand) {
  const w = foldMissingRarities(weights, presentIdx);
  const present = new Set(presentIdx);
  let total = 0;
  for (let i = 0; i < w.length; i++) if (present.has(i)) total += w[i]; else w[i] = 0;
  const highest = Math.max(...presentIdx);
  if (!(total > 0)) return highest; // all-zero weights: fall back to the pool's best tier
  const r = rand() * total;
  let acc = 0;
  let last = highest;
  for (let i = 0; i < w.length; i++) {
    if (w[i] <= 0) continue;
    acc += w[i];
    last = i;
    if (r < acc) return i;
  }
  return last;
}

/** Returns normalized { min, max } card count range for a pack definition. */
export function getPackCardRange(packDef) {
  const rawMin = Number(packDef?.cardsMin);
  const rawMax = Number(packDef?.cardsMax);
  if (Number.isFinite(rawMin) && rawMin >= 1) {
    const min = Math.floor(rawMin);
    const max = Number.isFinite(rawMax) && rawMax >= min ? Math.floor(rawMax) : min;
    return { min, max };
  }
  return { min: 5, max: 5 };
}

/** Rolls an integer card count in [min, max] for a pack definition. */
export function rollPackCardCount(packDef, rand = Math.random) {
  const { min, max } = getPackCardRange(packDef);
  if (min >= max) return min;
  const span = max - min + 1;
  return min + Math.min(span - 1, Math.floor(rand() * span));
}

/** Human-readable card count label, e.g. "1 张" or "3-5 张". */
export function formatPackCardCount(packDef) {
  const { min, max } = getPackCardRange(packDef);
  return min === max ? `${min} 张` : `${min}-${max} 张`;
}

/**
 * Draws `count` characters (duplicates allowed) from a pack.
 * When `count` is null/undefined, rolls a count from `packDef.cardsMin..cardsMax`.
 * - pool: roster filtered by packDef.faction (null = everyone)
 * - rarity odds: packDef.weights [N,R,SR,SSR,UR], boosted by level on base pack
 */
export function drawPackCards(packDef, roster, level, count = null, rand = Math.random) {
  const pool = packDef.faction ? roster.filter((c) => c.faction === packDef.faction) : roster.slice();
  if (pool.length === 0) return [];

  const byRarity = RARITY_ORDER.map((r) => pool.filter((c) => c.rarity === r));
  const presentIdx = byRarity.map((list, i) => (list.length ? i : -1)).filter((i) => i >= 0);
  if (presentIdx.length === 0) return [];

  const drawCount = count == null ? rollPackCardCount(packDef, rand) : Math.max(0, Math.floor(Number(count) || 0));
  const weights = adjustWeightsForLevel(packDef.weights, level, packDef.id === 'base');
  const cards = [];
  for (let n = 0; n < drawCount; n++) {
    const list = byRarity[pickRarityIndex(weights, presentIdx, rand)];
    const idx = Math.min(list.length - 1, Math.floor(rand() * list.length));
    cards.push(list[idx]);
  }
  return cards;
}
