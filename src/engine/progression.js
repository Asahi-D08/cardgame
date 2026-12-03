// Game state transitions: exp/levels, duplicates -> stardust, level chests,
// free supply, market, trophies. All functions are pure (inputs are never
// mutated; a fresh state object is returned).
import { createSeededRng } from './rng.js';

export const SCHEMA_VERSION = 1;

export const EXP_CELLS = 10; // exp bar is a fixed 10 cells per level
export const NEW_CARD_EXP = { N: 1, R: 2, SR: 4, SSR: 8, UR: 15 };
export const DUPLICATE_EXP = 1; // small exp for a duplicate
export const DUPLICATE_STARDUST = { N: 10, R: 20, SR: 40, SSR: 100, UR: 250 };

export const STARTER_PACKS = ['base', 'base', 'base', 'key', 'rare'];
export const FREE_SUPPLY_PACK_ID = 'base';
export const FREE_SUPPLY_COOLDOWN_MS = 5 * 60 * 1000;
export const MARKET_ROTATION_MS = 15 * 60 * 1000;

export const THEMED_PACK_IDS = ['key', 'typemoon', 'yuzusoft', 'classic_gal', 'anime'];
// Level chest tiers: blue = random themed pack, purple = rare pack, gold = gold pack.
export const CHEST_TIERS = [
  { tier: 'blue', chance: 0.6 },
  { tier: 'purple', chance: 0.3 },
  { tier: 'gold', chance: 0.1 },
];

export function defaultStats() {
  return { packsOpened: 0, cardsOpened: 0, duplicates: 0, chestsOpened: 0, stardustEarned: 0 };
}

export function createInitialState(now = Date.now()) {
  return {
    version: SCHEMA_VERSION,
    packs: [...STARTER_PACKS],
    collection: {}, // characterId -> { count, obtainedAt }
    stardust: 0,
    level: 1,
    exp: 0,
    chests: 0,
    trophies: [], // unlocked trophy ids
    stats: defaultStats(),
    createdAt: now,
    lastFreeSupplyAt: now,
  };
}

/** "#0001".."#9999" (clamped). Invalid input -> "#0001". */
export function formatSerial(n) {
  const v = Math.floor(Number(n));
  const clamped = Number.isFinite(v) ? Math.min(9999, Math.max(1, v)) : 1;
  return `#${String(clamped).padStart(4, '0')}`;
}

function cloneState(state) {
  return {
    ...state,
    packs: [...state.packs],
    collection: Object.fromEntries(Object.entries(state.collection).map(([k, v]) => [k, { ...v }])),
    trophies: [...state.trophies],
    stats: { ...defaultStats(), ...state.stats },
  };
}

/** Adds exp to a (cloned) state, handling 10-cell level-ups. Returns levels gained. */
function addExp(state, amount) {
  state.exp += amount;
  let gained = 0;
  while (state.exp >= EXP_CELLS) {
    state.exp -= EXP_CELLS;
    state.level += 1;
    state.chests += 1;
    gained += 1;
  }
  return gained;
}

function trophyUnlocked(trophy, state, rosterById, roster) {
  const cond = trophy.condition || {};
  const owned = Object.keys(state.collection);
  switch (cond.type) {
    case 'packs_opened':
      return state.stats.packsOpened >= cond.value;
    case 'unique_cards':
      return owned.length >= cond.value;
    case 'first_rarity':
      return owned.some((id) => rosterById.get(id)?.rarity === cond.target);
    case 'faction_complete': {
      const members = roster.filter((c) => c.faction === cond.target);
      return members.length > 0 && members.every((c) => state.collection[c.id]);
    }
    default:
      return false;
  }
}

/**
 * Applies one opened pack worth of cards.
 * New card -> exp by rarity. Duplicate -> stardust by rarity (+ small exp).
 * Then evaluates trophies (reward exp + reward pack) and level-ups.
 * Note: one call counts as one opened pack; use consumePack() to take it off the tray.
 */
export function applyOpenedCards(state, cards, roster, trophies, now = Date.now()) {
  const next = cloneState(state);
  const rosterById = new Map(roster.map((c) => [c.id, c]));
  const newIds = [];
  let expGained = 0;
  let stardustGained = 0;

  for (const card of cards) {
    const entry = next.collection[card.id];
    if (entry) {
      entry.count += 1;
      expGained += DUPLICATE_EXP;
      stardustGained += DUPLICATE_STARDUST[card.rarity] ?? 0;
      next.stats.duplicates += 1;
    } else {
      next.collection[card.id] = { count: 1, obtainedAt: now };
      newIds.push(card.id);
      expGained += NEW_CARD_EXP[card.rarity] ?? 0;
    }
  }
  next.stardust += stardustGained;
  next.stats.stardustEarned += stardustGained;
  next.stats.packsOpened += 1;
  next.stats.cardsOpened += cards.length;

  const unlockedTrophies = [];
  let trophyExp = 0;
  for (const trophy of trophies) {
    if (next.trophies.includes(trophy.id)) continue;
    if (!trophyUnlocked(trophy, next, rosterById, roster)) continue;
    next.trophies.push(trophy.id);
    unlockedTrophies.push(trophy);
    trophyExp += trophy.rewardExp ?? 0;
    if (trophy.rewardPackId) next.packs.push(trophy.rewardPackId);
  }
  expGained += trophyExp;

  const leveledUp = addExp(next, expGained);
  return {
    state: next,
    newIds,
    expGained,
    trophyExp,
    stardustGained,
    leveledUp,
    chestsAwarded: leveledUp,
    unlockedTrophies,
  };
}

/** Removes one pack with the given id from the tray. */
export function consumePack(state, packId) {
  const idx = state.packs.indexOf(packId);
  if (idx < 0) return { ok: false, state, reason: 'no_such_pack' };
  const next = cloneState(state);
  next.packs.splice(idx, 1);
  return { ok: true, state: next };
}

/** Opens one level chest: blue (themed) / purple (rare) / gold pack. */
export function openLevelChest(state, rand = Math.random) {
  if (!(state.chests > 0)) return { state, rewardPackId: null, tier: null };
  const next = cloneState(state);
  next.chests -= 1;
  next.stats.chestsOpened += 1;

  const roll = rand();
  let acc = 0;
  let tier = CHEST_TIERS[CHEST_TIERS.length - 1].tier;
  for (const t of CHEST_TIERS) {
    acc += t.chance;
    if (roll < acc) { tier = t.tier; break; }
  }
  let rewardPackId;
  if (tier === 'gold') rewardPackId = 'gold';
  else if (tier === 'purple') rewardPackId = 'rare';
  else rewardPackId = THEMED_PACK_IDS[Math.min(THEMED_PACK_IDS.length - 1, Math.floor(rand() * THEMED_PACK_IDS.length))];
  next.packs.push(rewardPackId);
  return { state: next, rewardPackId, tier };
}

/**
 * Free base pack: available when the tray is empty (instant) or once the
 * 5-minute cooldown since the last claim has elapsed.
 */
export function claimFreeSupply(state, now = Date.now()) {
  const last = Number.isFinite(state.lastFreeSupplyAt) ? state.lastFreeSupplyAt : 0;
  const remainingMs = Math.max(0, last + FREE_SUPPLY_COOLDOWN_MS - now);
  if (state.packs.length > 0 && remainingMs > 0) {
    return { ok: false, state, packId: null, remainingMs };
  }
  const next = cloneState(state);
  next.packs.push(FREE_SUPPLY_PACK_ID);
  next.lastFreeSupplyAt = now;
  return { ok: true, state: next, packId: FREE_SUPPLY_PACK_ID, remainingMs: 0 };
}

/** Spends stardust to buy a pack from the market. */
export function buyMarketPack(state, packDef) {
  if (!packDef || !Number.isFinite(packDef.price)) return { ok: false, state, reason: 'invalid_pack' };
  if (state.stardust < packDef.price) return { ok: false, state, reason: 'insufficient_stardust' };
  const next = cloneState(state);
  next.stardust -= packDef.price;
  next.packs.push(packDef.id);
  return { ok: true, state: next };
}

/**
 * Market shelf: 3 themed packs + 1 featured (rare, occasionally gold).
 * Rotates every 15 minutes; `seedOffset` gives a manual refresh.
 */
export function getMarketShelf(packs, now = Date.now(), seedOffset = 0) {
  const slot = Math.floor(now / MARKET_ROTATION_MS) + seedOffset;
  const rand = createSeededRng(Math.imul(slot | 0, 0x9e3779b1) ^ 0x5bd1e995);

  const themed = packs.filter((p) => p.faction);
  for (let i = themed.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [themed[i], themed[j]] = [themed[j], themed[i]];
  }
  const rare = packs.find((p) => p.id === 'rare');
  const gold = packs.find((p) => p.id === 'gold');
  const featured = rand() < 0.75 ? rare || gold : gold || rare;
  return [...themed.slice(0, 3), featured].filter(Boolean);
}
