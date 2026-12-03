import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  RARITY_ORDER,
  adjustWeightsForLevel,
  drawPackCards,
  createSeededRng,
  getPackCardRange,
  rollPackCardCount,
  formatPackCardCount,
} from '../src/engine/rng.js';
import {
  createInitialState,
  applyOpenedCards,
  openLevelChest,
  claimFreeSupply,
  buyMarketPack,
  getMarketShelf,
  consumePack,
  formatSerial,
} from '../src/engine/progression.js';
import {
  STORAGE_KEY,
  loadState,
  saveState,
  encodeShareCode,
  decodeShareCode,
  isUnlockAllCheatCode,
  isStardustCheatCode,
  CHEAT_UNLOCK_ALL_CODE,
  CHEAT_STARDUST_CODE,
  CHEAT_STARDUST_AMOUNT,
} from '../src/engine/storage.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const roster = JSON.parse(fs.readFileSync(path.join(root, 'data/roster.json'), 'utf8'));
const packsCfg = JSON.parse(fs.readFileSync(path.join(root, 'data/packs.json'), 'utf8'));

function memStorage(initial = {}) {
  const mem = new Map(Object.entries(initial));
  return {
    mem,
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, v),
  };
}

// ---------------------------------------------------------------- brief tests

test('drawPackCards returns 5 valid cards and gracefully handles faction without UR', () => {
  const yuzuPack = packsCfg.packs.find((p) => p.id === 'yuzusoft');
  const cards = drawPackCards(yuzuPack, roster, 1, 5, () => 0.99999);
  assert.equal(cards.length, 5);
  for (const c of cards) {
    assert.equal(c.faction, 'yuzusoft');
    assert.equal(c.rarity, 'SR'); // yuzusoft max rarity is SR (丛雨) under story-driven > moege ranking
  }
});

test('gold pack only yields SSR or UR', () => {
  const goldPack = packsCfg.packs.find((p) => p.id === 'gold');
  const cards = drawPackCards(goldPack, roster, 1, 20);
  for (const c of cards) {
    assert.ok(c.rarity === 'SSR' || c.rarity === 'UR');
  }
});

test('level improves base pack high-rarity odds up to 2.5x cap', () => {
  const base = [1000, 500, 100, 10, 1];
  const lv1 = adjustWeightsForLevel(base, 1, true);
  const lv10 = adjustWeightsForLevel(base, 10, true);
  const lv99 = adjustWeightsForLevel(base, 99, true);
  assert.deepEqual(lv1, base);
  assert.ok(lv10[4] > base[4]);
  assert.equal(lv99[4], 2.5);
});

test('applyOpenedCards tracks new cards, duplicates to stardust, level-up chests, and trophies', () => {
  const state = createInitialState(1000);
  const urCard = roster.find((c) => c.rarity === 'UR');
  const res1 = applyOpenedCards(state, [urCard], roster, packsCfg.trophies, 2000);
  assert.equal(res1.newIds.length, 1);
  assert.ok(res1.leveledUp >= 1);
  assert.ok(res1.chestsAwarded >= 1);
  assert.ok(res1.unlockedTrophies.some((t) => t.id === 'first_ur'));

  const res2 = applyOpenedCards(res1.state, [urCard], roster, packsCfg.trophies, 3000);
  assert.equal(res2.newIds.length, 0);
  assert.equal(res2.stardustGained, 250);
  assert.equal(res2.state.collection[urCard.id].count, 2);
});

test('openLevelChest consumes chest and awards a pack', () => {
  const state = createInitialState(1000);
  state.chests = 1;
  const res = openLevelChest(state, () => 0.95);
  assert.equal(res.state.chests, 0);
  assert.equal(res.rewardPackId, 'gold');
  assert.ok(res.state.packs.includes('gold'));
});

test('claimFreeSupply allows instant refill when pack tray empty, else enforces 5m cooldown', () => {
  const state = createInitialState(1000);
  state.packs = [];
  const r1 = claimFreeSupply(state, 2000);
  assert.equal(r1.ok, true);
  assert.equal(r1.state.packs.length, 1);

  const r2 = claimFreeSupply(r1.state, 3000);
  assert.equal(r2.ok, false);
  assert.ok(r2.remainingMs > 0);
});

test('buyMarketPack deducts stardust and adds pack', () => {
  const state = createInitialState(1000);
  state.stardust = 100;
  const keyPack = packsCfg.packs.find((p) => p.id === 'key');
  const r = buyMarketPack(state, keyPack);
  assert.equal(r.ok, true);
  assert.equal(r.state.stardust, 20);
  assert.equal(r.state.packs.at(-1), 'key');
});

test('storage handles corrupt JSON gracefully and share code round-trips', () => {
  const mem = new Map([['acg-pixel-cards-v1', '{broken']]);
  const mockStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  const s = loadState(mockStorage, 5000);
  assert.equal(s.level, 1);
  saveState(mockStorage, s);
  assert.ok(mem.get('acg-pixel-cards-v1').includes('"level":1'));

  const code = encodeShareCode('saber', 3, 1700000000000);
  assert.deepEqual(decodeShareCode(code), { id: 'saber', count: 3, obtainedAt: 1700000000000 });
  assert.equal(decodeShareCode('not-a-valid-code'), null);
});

test('getMarketShelf returns 4 distinct offers', () => {
  const shelf = getMarketShelf(packsCfg.packs, 1000000, 0);
  assert.equal(shelf.length, 4);
  assert.equal(new Set(shelf.map((p) => p.id)).size, 4);
});

// ------------------------------------------------------- extra: rng.js details

test('RARITY_ORDER matches data/packs.json rarities and roster rarity ids', () => {
  assert.deepEqual(RARITY_ORDER, ['N', 'R', 'SR', 'SSR', 'UR']);
  assert.deepEqual(RARITY_ORDER, packsCfg.rarities.map((r) => r.key));
  for (const c of roster) assert.ok(RARITY_ORDER.includes(c.rarity), c.id);
});

test('seeded RNG is deterministic and drawPackCards is reproducible per seed', () => {
  const base = packsCfg.packs.find((p) => p.id === 'base');
  const a = drawPackCards(base, roster, 3, 5, createSeededRng(42)).map((c) => c.id);
  const b = drawPackCards(base, roster, 3, 5, createSeededRng(42)).map((c) => c.id);
  const c = drawPackCards(base, roster, 3, 5, createSeededRng(43)).map((c2) => c2.id);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
  const r = createSeededRng(7);
  for (let i = 0; i < 1000; i++) {
    const v = r();
    assert.ok(v >= 0 && v < 1);
  }
});

test('adjustWeightsForLevel only boosts SR+ on base pack, never mutates input', () => {
  const base = [1000, 500, 100, 10, 1];
  const frozen = Object.freeze([...base]);
  const lv11 = adjustWeightsForLevel(frozen, 11, true); // 1 + 0.06*10 = 1.6
  assert.equal(lv11[0], 1000);
  assert.equal(lv11[1], 500);
  assert.equal(lv11[2], 160);
  assert.equal(lv11[3], 16);
  assert.equal(lv11[4], 1.6);
  assert.deepEqual(adjustWeightsForLevel(base, 50, false), base);
  assert.notEqual(adjustWeightsForLevel(base, 1, false), base);
});

test('every faction pack (incl. ones without UR) always draws valid in-faction cards', () => {
  const rand = createSeededRng(2026);
  for (const pack of packsCfg.packs.filter((p) => p.faction)) {
    const pool = roster.filter((c) => c.faction === pack.faction);
    const maxRank = Math.max(...pool.map((c) => RARITY_ORDER.indexOf(c.rarity)));
    for (let i = 0; i < 200; i++) {
      for (const card of drawPackCards(pack, roster, 1, 5, rand)) {
        assert.equal(card.faction, pack.faction);
        assert.ok(RARITY_ORDER.indexOf(card.rarity) <= maxRank);
      }
    }
  }
  // yuzusoft has no UR: rand=0.99999 must land on its top rarity (SR) not crash
  const yuzuPack = packsCfg.packs.find((p) => p.id === 'yuzusoft');
  for (const c of drawPackCards(yuzuPack, roster, 1, 5, () => 0.99999)) assert.equal(c.rarity, 'SR');
});

test('rare pack never yields N; base pack distribution roughly follows weights', () => {
  const rand = createSeededRng(99);
  const rare = packsCfg.packs.find((p) => p.id === 'rare');
  for (const c of drawPackCards(rare, roster, 1, 500, rand)) assert.notEqual(c.rarity, 'N');

  const base = packsCfg.packs.find((p) => p.id === 'base');
  const counts = Object.fromEntries(RARITY_ORDER.map((r) => [r, 0]));
  const total = 20000;
  for (const c of drawPackCards(base, roster, 1, total, rand)) counts[c.rarity]++;
  const sum = 1000 + 500 + 100 + 10 + 1;
  assert.ok(Math.abs(counts.N / total - 1000 / sum) < 0.02);
  assert.ok(Math.abs(counts.R / total - 500 / sum) < 0.02);
  assert.ok(Math.abs(counts.SR / total - 100 / sum) < 0.01);
});

test('drawPackCards falls back safely on empty pool or all-zero weights', () => {
  const base = packsCfg.packs.find((p) => p.id === 'base');
  assert.deepEqual(drawPackCards(base, [], 1, 5), []);
  const weird = { id: 'weird', faction: 'anime', weights: [0, 0, 0, 0, 0] };
  const cards = drawPackCards(weird, roster, 1, 5, createSeededRng(1));
  assert.equal(cards.length, 5);
  for (const c of cards) assert.equal(c.faction, 'anime');
});

// ------------------------------------------------- extra: progression.js details

test('createInitialState matches spec: 5 starter packs, empty progress, schema version', () => {
  const s = createInitialState(1234);
  assert.deepEqual(s.packs, ['base', 'base', 'base', 'key', 'rare']);
  assert.equal(s.level, 1);
  assert.equal(s.exp, 0);
  assert.equal(s.chests, 0);
  assert.equal(s.stardust, 0);
  assert.deepEqual(s.collection, {});
  assert.deepEqual(s.trophies, []);
  assert.equal(s.version, 1);
  assert.equal(typeof s.stats, 'object');
  assert.equal(s.stats.packsOpened, 0);
});

test('formatSerial pads to #0001..#9999 and clamps', () => {
  assert.equal(formatSerial(1), '#0001');
  assert.equal(formatSerial(48), '#0048');
  assert.equal(formatSerial(9999), '#9999');
  assert.equal(formatSerial(12345), '#9999');
  assert.equal(formatSerial(0), '#0001');
  assert.equal(formatSerial('7'), '#0007');
  assert.equal(formatSerial(NaN), '#0001');
  for (const c of roster) assert.match(formatSerial(c.serial), /^#\d{4}$/);
});

test('exp bar is 10 cells: new card exp by rarity, level-up grants chest and carries remainder', () => {
  const noTrophies = [];
  let state = createInitialState(0);
  const byRarity = (r) => roster.find((c) => c.rarity === r);
  // N +1, R +2, SR +4 = 7 -> still level 1
  state = applyOpenedCards(state, [byRarity('N'), byRarity('R'), byRarity('SR')], roster, noTrophies, 1).state;
  assert.equal(state.exp, 7);
  assert.equal(state.level, 1);
  // SSR +8 = 15 -> level 2, exp 5, 1 chest
  const r = applyOpenedCards(state, [byRarity('SSR')], roster, noTrophies, 2);
  assert.equal(r.expGained, 8);
  assert.equal(r.leveledUp, 1);
  assert.equal(r.chestsAwarded, 1);
  assert.equal(r.state.level, 2);
  assert.equal(r.state.exp, 5);
  assert.equal(r.state.chests, 1);
});

test('duplicates convert to stardust by rarity and give small exp', () => {
  const expected = { N: 10, R: 20, SR: 40, SSR: 100, UR: 250 };
  for (const [rarity, dust] of Object.entries(expected)) {
    const card = roster.find((c) => c.rarity === rarity);
    const s1 = applyOpenedCards(createInitialState(0), [card], roster, [], 1).state;
    const r = applyOpenedCards(s1, [card], roster, [], 2);
    assert.equal(r.stardustGained, dust, rarity);
    assert.equal(r.state.stardust, s1.stardust + dust);
    assert.ok(r.expGained > 0 && r.expGained <= 2, `${rarity} dup exp small`);
  }
});

test('same new card twice inside one pack: first is new, second is duplicate', () => {
  const card = roster.find((c) => c.rarity === 'R');
  const r = applyOpenedCards(createInitialState(0), [card, card], roster, [], 5);
  assert.deepEqual(r.newIds, [card.id]);
  assert.equal(r.stardustGained, 20);
  assert.equal(r.state.collection[card.id].count, 2);
  assert.equal(r.state.collection[card.id].obtainedAt, 5);
});

test('applyOpenedCards does not mutate input state and counts stats', () => {
  const state = createInitialState(0);
  const snapshot = JSON.stringify(state);
  const r = applyOpenedCards(state, roster.slice(0, 5), roster, packsCfg.trophies, 9);
  assert.equal(JSON.stringify(state), snapshot);
  assert.equal(r.state.stats.packsOpened, 1);
  assert.equal(r.state.stats.cardsOpened, 5);
});

test('all 12 trophies unlock exactly once when whole roster is collected', () => {
  assert.equal(packsCfg.trophies.length, 12);
  const r = applyOpenedCards(createInitialState(0), roster, roster, packsCfg.trophies, 10);
  const ids = r.unlockedTrophies.map((t) => t.id).sort();
  assert.deepEqual(ids, packsCfg.trophies.map((t) => t.id).sort());
  assert.deepEqual([...r.state.trophies].sort(), ids);
  // rewards: exp + packs were granted
  const rewardPacks = packsCfg.trophies.map((t) => t.rewardPackId);
  for (const id of new Set(rewardPacks)) assert.ok(r.state.packs.includes(id), id);
  assert.ok(r.trophyExp > 0);
  assert.ok(r.expGained >= r.trophyExp);

  const again = applyOpenedCards(r.state, [roster[0]], roster, packsCfg.trophies, 11);
  assert.deepEqual(again.unlockedTrophies, []);
});

test('individual trophy conditions fire at their thresholds', () => {
  const t = packsCfg.trophies;
  const ids = (r) => r.unlockedTrophies.map((x) => x.id);
  const cards = (n, pred = () => true) => roster.filter(pred).slice(0, n);
  const nonSr = (c) => c.rarity === 'N' || c.rarity === 'R';

  const r9 = applyOpenedCards(createInitialState(0), cards(9, nonSr), roster, t, 1);
  assert.deepEqual(ids(r9), ['first_pack']);
  const r10 = applyOpenedCards(r9.state, cards(10, nonSr).slice(9), roster, t, 2);
  assert.deepEqual(ids(r10), ['collect_10']);

  const sr = roster.find((c) => c.rarity === 'SR');
  assert.ok(ids(applyOpenedCards(createInitialState(0), [sr], roster, t, 1)).includes('first_sr'));
  const ssr = roster.find((c) => c.rarity === 'SSR');
  const rs = applyOpenedCards(createInitialState(0), [ssr], roster, t, 1);
  assert.ok(ids(rs).includes('first_ssr'));
  assert.ok(!ids(rs).includes('first_sr')); // exact-rarity match only

  const keyAll = roster.filter((c) => c.faction === 'key');
  const rk = applyOpenedCards(createInitialState(0), keyAll.slice(0, -1), roster, t, 1);
  assert.ok(!ids(rk).includes('faction_key'));
  const rk2 = applyOpenedCards(rk.state, keyAll.slice(-1), roster, t, 2);
  assert.ok(ids(rk2).includes('faction_key'));
});

test('trophy reward exp can level up and awards the reward pack to the tray', () => {
  const ur = roster.find((c) => c.rarity === 'UR');
  const r = applyOpenedCards(createInitialState(0), [ur], roster, packsCfg.trophies, 1);
  // 15 (UR) + 5 (first_pack) + 30 (first_ur) = 50 exp => level 6, exp 0
  assert.equal(r.expGained, 50);
  assert.equal(r.state.level, 6);
  assert.equal(r.state.exp, 0);
  assert.equal(r.leveledUp, 5);
  assert.equal(r.chestsAwarded, 5);
  assert.equal(r.state.chests, 5);
  assert.ok(r.state.packs.includes('gold'));
});

test('openLevelChest tiers (blue/purple/gold) and no-chest guard', () => {
  const mk = () => ({ ...createInitialState(0), chests: 3 });
  const themed = ['key', 'typemoon', 'yuzusoft', 'classic_gal', 'anime'];
  const blue = openLevelChest(mk(), () => 0.1);
  assert.equal(blue.tier, 'blue');
  assert.ok(themed.includes(blue.rewardPackId));
  const purple = openLevelChest(mk(), () => 0.7);
  assert.equal(purple.tier, 'purple');
  assert.equal(purple.rewardPackId, 'rare');
  const gold = openLevelChest(mk(), () => 0.95);
  assert.equal(gold.tier, 'gold');

  const none = openLevelChest(createInitialState(0), () => 0.5);
  assert.equal(none.rewardPackId, null);
  assert.equal(none.state.chests, 0);
  assert.equal(none.state.packs.length, 5);
});

test('themed pack ids used by the engine exist in data/packs.json', () => {
  const ids = new Set(packsCfg.packs.map((p) => p.id));
  for (const id of ['base', 'key', 'typemoon', 'yuzusoft', 'classic_gal', 'anime', 'rare', 'gold']) {
    assert.ok(ids.has(id), id);
  }
  for (const t of packsCfg.trophies) assert.ok(ids.has(t.rewardPackId), t.id);
});

test('claimFreeSupply cooldown: blocked within 5 min, ok after, with remaining time', () => {
  const s = createInitialState(0);
  s.packs = ['base'];
  const early = claimFreeSupply(s, 1000);
  assert.equal(early.ok, false);
  assert.equal(early.remainingMs, 5 * 60 * 1000 - 1000);
  assert.equal(early.state.packs.length, 1);
  const ok = claimFreeSupply(s, 5 * 60 * 1000);
  assert.equal(ok.ok, true);
  assert.equal(ok.packId, 'base');
  assert.deepEqual(ok.state.packs, ['base', 'base']);
});

test('buyMarketPack refuses when stardust is insufficient', () => {
  const s = createInitialState(0);
  s.stardust = 79;
  const r = buyMarketPack(s, packsCfg.packs.find((p) => p.id === 'key'));
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'insufficient_stardust');
  assert.equal(r.state.stardust, 79);
  assert.equal(r.state.packs.length, 5);
});

test('consumePack removes one matching pack from the tray', () => {
  const s = createInitialState(0);
  const r = consumePack(s, 'base');
  assert.equal(r.ok, true);
  assert.deepEqual(r.state.packs, ['base', 'base', 'key', 'rare']);
  assert.equal(consumePack(s, 'gold').ok, false);
});

test('market shelf: 3 themed + 1 featured, stable within a 15-minute slot, rotates after', () => {
  const t0 = 15 * 60 * 1000 * 1000;
  const a = getMarketShelf(packsCfg.packs, t0, 0);
  const b = getMarketShelf(packsCfg.packs, t0 + 14 * 60 * 1000, 0);
  assert.deepEqual(a.map((p) => p.id), b.map((p) => p.id));
  assert.equal(a.filter((p) => p.faction).length, 3);
  assert.ok(['rare', 'gold'].includes(a[3].id));
  const seen = new Set();
  for (let i = 0; i < 20; i++) seen.add(getMarketShelf(packsCfg.packs, t0, i).map((p) => p.id).join(','));
  assert.ok(seen.size > 1, 'manual refresh (seedOffset) changes the shelf');
});

// ----------------------------------------------------- extra: storage.js details

test('STORAGE_KEY is the spec key', () => {
  assert.equal(STORAGE_KEY, 'acg-pixel-cards-v1');
});

test('saveState/loadState round-trip preserves full state', () => {
  const st = memStorage();
  let s = createInitialState(100);
  s = applyOpenedCards(s, roster.slice(0, 7), roster, packsCfg.trophies, 200).state;
  saveState(st, s);
  assert.deepEqual(loadState(st, 300), s);
});

test('loadState falls back to defaults for missing, wrong-shape, or wrong-version data', () => {
  assert.equal(loadState(memStorage(), 1).level, 1);
  for (const bad of ['null', '[]', '42', '"x"', '{"version":99,"level":5}', '{"version":1,"packs":"nope"}']) {
    const s = loadState(memStorage({ [STORAGE_KEY]: bad }), 1);
    assert.equal(s.level, 1, bad);
    assert.deepEqual(s.packs, ['base', 'base', 'base', 'key', 'rare'], bad);
  }
  const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('quota'); } };
  assert.equal(loadState(throwing, 1).level, 1);
  assert.doesNotThrow(() => saveState(throwing, createInitialState(1)));
  assert.equal(loadState(null, 1).level, 1);
});

test('loadState sanitizes partially-corrupt fields while keeping valid ones', () => {
  const raw = JSON.stringify({
    version: 1,
    packs: ['base', 5, null, 'gold'],
    collection: { saber: { count: 2, obtainedAt: 50 }, bad: 'x', neg: { count: -1, obtainedAt: 1 } },
    stardust: -20,
    level: 'abc',
    exp: 3,
    chests: 2.7,
    trophies: ['first_pack', 7],
    stats: { packsOpened: 4 },
  });
  const s = loadState(memStorage({ [STORAGE_KEY]: raw }), 1);
  assert.deepEqual(s.packs, ['base', 'gold']);
  assert.deepEqual(s.collection, { saber: { count: 2, obtainedAt: 50 } });
  assert.equal(s.stardust, 0);
  assert.equal(s.level, 1);
  assert.equal(s.exp, 3);
  assert.equal(s.chests, 2);
  assert.deepEqual(s.trophies, ['first_pack']);
  assert.equal(s.stats.packsOpened, 4);
  assert.equal(s.stats.cardsOpened, 0);
});

test('share code is compact, URL-safe, round-trips for every roster card, and rejects tampering', () => {
  for (const c of roster) {
    const code = encodeShareCode(c.id, 2, 1700000000123);
    assert.match(code, /^[A-Za-z0-9_.-]+$/);
    assert.deepEqual(decodeShareCode(code), { id: c.id, count: 2, obtainedAt: 1700000000123 });
  }
  const code = encodeShareCode('saber', 3, 1700000000000);
  const tampered = code.slice(0, -1) + (code.at(-1) === 'A' ? 'B' : 'A');
  assert.equal(decodeShareCode(tampered), null);
  for (const bad of ['', null, undefined, 42, 'ACG1.', 'ACG1.@@@', '  ', encodeShareCode('saber', 0, 1)]) {
    assert.equal(decodeShareCode(bad), null, String(bad));
  }
  assert.deepEqual(decodeShareCode(`  ${code}\n`), { id: 'saber', count: 3, obtainedAt: 1700000000000 });
});

test('unlock-all cheat code ehzufn matches case-insensitively with trim and does not decode as a card share code', () => {
  assert.equal(CHEAT_UNLOCK_ALL_CODE, 'ehzufn');
  assert.equal(isUnlockAllCheatCode('ehzufn'), true);
  assert.equal(isUnlockAllCheatCode('  EHZUFN \n'), true);
  assert.equal(isUnlockAllCheatCode('EhzUfn'), true);
  assert.equal(isUnlockAllCheatCode('ehzufn1'), false);
  assert.equal(isUnlockAllCheatCode(''), false);
  assert.equal(isUnlockAllCheatCode(null), false);
  assert.equal(isUnlockAllCheatCode(encodeShareCode('saber', 1, 1700000000000)), false);
  assert.equal(decodeShareCode('ehzufn'), null);
});

test('stardust cheat code "show me the money" matches flexibly and grants 100000', () => {
  assert.equal(CHEAT_STARDUST_CODE, 'show me the money');
  assert.equal(CHEAT_STARDUST_AMOUNT, 100000);
  assert.equal(isStardustCheatCode('show me the money'), true);
  assert.equal(isStardustCheatCode('  SHOW ME THE MONEY \n'), true);
  assert.equal(isStardustCheatCode('Show  Me   The  Money'), true);
  assert.equal(isStardustCheatCode('showmethemoney'), false);
  assert.equal(isStardustCheatCode('show me the money!'), false);
  assert.equal(isStardustCheatCode(''), false);
  assert.equal(isStardustCheatCode(null), false);
  assert.equal(isStardustCheatCode(encodeShareCode('saber', 1, 1700000000000)), false);
  assert.equal(decodeShareCode('show me the money'), null);
  assert.equal(isUnlockAllCheatCode('show me the money'), false);
  assert.equal(isStardustCheatCode('ehzufn'), false);
});

test('pack card counts: base & gold yield 1 card, other packs yield 3-5 cards within configured range', () => {
  const rng = createSeededRng(2026);
  for (const pack of packsCfg.packs) {
    const range = getPackCardRange(pack);
    if (pack.id === 'base' || pack.id === 'gold') {
      assert.deepEqual(range, { min: 1, max: 1 });
      assert.equal(formatPackCardCount(pack), '1 张');
      for (let i = 0; i < 15; i++) {
        assert.equal(rollPackCardCount(pack, rng), 1);
        assert.equal(drawPackCards(pack, roster, 1, null, rng).length, 1);
      }
    } else {
      assert.ok(range.min >= 3 && range.max <= 5 && range.min <= range.max, pack.id);
      assert.equal(formatPackCardCount(pack), range.min === range.max ? `${range.min} 张` : `${range.min}-${range.max} 张`);
      const seen = new Set();
      for (let i = 0; i < 60; i++) {
        const cards = drawPackCards(pack, roster, 1, null, rng);
        assert.ok(cards.length >= range.min && cards.length <= range.max, `${pack.id} drew ${cards.length}`);
        seen.add(cards.length);
      }
      if (range.max > range.min) {
        assert.ok(seen.has(range.min) && seen.has(range.max), `${pack.id} should cover range ${range.min}..${range.max}`);
      }
    }
  }
});
