// localStorage persistence (injectable adapter), schema versioning, graceful
// fallback on corrupt data, and compact share codes.
import { createInitialState, defaultStats, SCHEMA_VERSION } from './progression.js';

export const STORAGE_KEY = 'acg-pixel-cards-v1';

const nonNegInt = (v, fallback) => (Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback);

/** Rebuilds a valid state from untrusted data; returns null if unusable. */
export function sanitizeState(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.version !== SCHEMA_VERSION) return null; // future/unknown schema -> defaults
  if (!Array.isArray(raw.packs)) return null;
  const base = createInitialState(now);

  const collection = {};
  if (raw.collection && typeof raw.collection === 'object' && !Array.isArray(raw.collection)) {
    for (const [id, e] of Object.entries(raw.collection)) {
      if (!e || typeof e !== 'object') continue;
      if (!Number.isFinite(e.count) || e.count < 1) continue;
      collection[id] = { count: Math.floor(e.count), obtainedAt: nonNegInt(e.obtainedAt, now) };
    }
  }
  const stats = defaultStats();
  if (raw.stats && typeof raw.stats === 'object') {
    for (const k of Object.keys(stats)) stats[k] = nonNegInt(raw.stats[k], 0);
  }
  return {
    version: SCHEMA_VERSION,
    packs: raw.packs.filter((p) => typeof p === 'string' && p),
    collection,
    stardust: nonNegInt(raw.stardust, 0),
    level: Math.max(1, nonNegInt(raw.level, 1)),
    exp: Math.min(9, nonNegInt(raw.exp, 0)),
    chests: nonNegInt(raw.chests, 0),
    trophies: Array.isArray(raw.trophies) ? raw.trophies.filter((t) => typeof t === 'string') : [],
    stats,
    createdAt: nonNegInt(raw.createdAt, base.createdAt),
    lastFreeSupplyAt: nonNegInt(raw.lastFreeSupplyAt, base.lastFreeSupplyAt),
  };
}

/** Loads state from a localStorage-like adapter; never throws. */
export function loadState(storage, now = Date.now()) {
  try {
    const text = storage?.getItem?.(STORAGE_KEY);
    if (text) {
      const state = sanitizeState(JSON.parse(text), now);
      if (state) return state;
    }
  } catch {
    // corrupt JSON or inaccessible storage: fall through to defaults
  }
  return createInitialState(now);
}

/** Persists state; silently ignores quota/permission errors. */
export function saveState(storage, state) {
  try {
    storage?.setItem?.(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // storage full / disabled: game keeps running in memory
  }
}

// ---------------------------------------------------------------- share codes
// Format: "ACG1." + base64url("<id>|<count>|<obtainedAt>") + "." + 4-hex checksum

const SHARE_PREFIX = 'ACG1';
const ID_RE = /^[a-z0-9_]{1,40}$/;

function checksum(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return ((h ^ (h >>> 16)) & 0xffff).toString(16).padStart(4, '0');
}

const toB64Url = (s) => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64Url = (s) => {
  const padded = s.replace(/-/g, '+').replace(/_/g, '/');
  return atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
};

export function encodeShareCode(cardId, count, obtainedAt) {
  const body = toB64Url(`${cardId}|${count}|${obtainedAt}`);
  return `${SHARE_PREFIX}.${body}.${checksum(body)}`;
}

/** Returns { id, count, obtainedAt } or null for anything malformed/tampered. */
export function decodeShareCode(code) {
  if (typeof code !== 'string') return null;
  const parts = code.trim().split('.');
  if (parts.length !== 3 || parts[0] !== SHARE_PREFIX) return null;
  const [, body, sum] = parts;
  if (!/^[A-Za-z0-9_-]+$/.test(body) || checksum(body) !== sum) return null;
  try {
    const [id, countStr, atStr, extra] = fromB64Url(body).split('|');
    if (extra !== undefined || !ID_RE.test(id ?? '')) return null;
    if (!/^\d{1,6}$/.test(countStr ?? '') || !/^\d{1,15}$/.test(atStr ?? '')) return null;
    const count = Number(countStr);
    const obtainedAt = Number(atStr);
    if (count < 1 || !Number.isSafeInteger(obtainedAt)) return null;
    return { id, count, obtainedAt };
  } catch {
    return null;
  }
}

export const CHEAT_UNLOCK_ALL_CODE = 'ehzufn';
export const CHEAT_STARDUST_CODE = 'show me the money';
export const CHEAT_STARDUST_AMOUNT = 100_000;

function normalizeCheatInput(code) {
  if (typeof code !== 'string') return '';
  return code.trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Returns true if the share-code input matches the unlock-all cheat code. */
export function isUnlockAllCheatCode(code) {
  return normalizeCheatInput(code) === CHEAT_UNLOCK_ALL_CODE;
}

/** Returns true if the share-code input matches the stardust cheat code. */
export function isStardustCheatCode(code) {
  return normalizeCheatInput(code) === CHEAT_STARDUST_CODE;
}
