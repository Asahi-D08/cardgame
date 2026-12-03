import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DIORAMA_W,
  DIORAMA_H,
  PARTICLE_TYPES,
  BOB_PERIOD,
  createRand,
  createParticles,
  stepParticles,
  drawParticles,
  bobOffset,
  shadowRows,
  auraPixels,
  sceneParticleType,
  renderDioramaFrame,
  mountDiorama,
  activeDioramaCount,
  spriteUrl,
  placeholderSpriteUrl,
  resolveSpriteUrl,
  sceneUrl,
} from '../src/render/diorama.js';
import {
  PACK_W,
  PACK_H,
  RIP_THRESHOLD,
  clamp01,
  ripProgressFromDrag,
  shouldCompleteRip,
  inSealZone,
  tearGeometry,
  packTiers,
  hexToRgba,
  createRipController,
  drawPackArtwork,
  bindPackInteraction,
} from '../src/render/pack3d.js';
import { createSoundEngine, soundEngine, rarityIndex } from '../src/render/sound.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
const scenes = readJson('data/scenes.json');
const packs = readJson('data/packs.json').packs;
const roster = readJson('data/roster.json');

/** Recording 2D context that asserts every numeric argument is finite. */
function makeFakeCtx() {
  const calls = [];
  const store = {};
  const grad = { addColorStop(o, c) { assert.ok(o >= 0 && o <= 1, `gradient offset ${o} out of range`); assert.equal(typeof c, 'string'); } };
  return new Proxy(store, {
    get(target, prop) {
      if (prop === 'calls') return calls;
      if (prop in target) return target[prop];
      if (prop === 'measureText') return (t) => ({ width: String(t).length * 10 });
      if (prop === 'createLinearGradient' || prop === 'createRadialGradient') {
        return (...args) => {
          args.forEach((a) => assert.ok(Number.isFinite(a), `${prop} arg ${a}`));
          return grad;
        };
      }
      return (...args) => {
        args.forEach((a) => {
          if (typeof a === 'number') assert.ok(Number.isFinite(a), `${String(prop)} got non-finite ${a}`);
        });
        calls.push([prop, ...args]);
      };
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    },
  });
}

// ---------------------------------------------------------------------------
// Syntax
// ---------------------------------------------------------------------------

test('all render modules have valid syntax (node --check)', () => {
  for (const f of ['diorama.js', 'pack3d.js', 'sound.js']) {
    execFileSync(process.execPath, ['--check', path.join(root, 'src/render', f)], { stdio: 'pipe' });
  }
});

// ---------------------------------------------------------------------------
// Diorama
// ---------------------------------------------------------------------------

test('scenes.json particle types are exactly the 11 implemented systems', () => {
  const declared = new Set(scenes.map((s) => sceneParticleType(s)));
  assert.equal(declared.size, 11);
  assert.deepEqual([...declared].sort(), [...PARTICLE_TYPES].sort());
});

test('every particle type instantiates and steps without NaN or runaway positions', () => {
  for (const scene of scenes) {
    const type = sceneParticleType(scene);
    const rand = createRand(7);
    const particles = createParticles(type, rand, scene.palette);
    assert.ok(particles.length > 0, `${type} has particles`);
    for (let f = 0; f < 600; f++) {
      stepParticles(particles, type, rand, f);
      for (const p of particles) {
        assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y), `${type} finite at frame ${f}`);
        assert.ok(p.x >= -12 && p.x <= DIORAMA_W + 12, `${type} x=${p.x}`);
        assert.ok(p.y >= -12 && p.y <= DIORAMA_H + 12, `${type} y=${p.y}`);
      }
    }
  }
});

test('particles draw only crisp integer rects inside the 96x64 canvas', () => {
  for (const scene of scenes) {
    const type = sceneParticleType(scene);
    const ctx = makeFakeCtx();
    const rand = createRand(3);
    const particles = createParticles(type, rand, scene.palette);
    let drawn = 0;
    for (let f = 0; f < 120; f++) {
      stepParticles(particles, type, rand, f);
      ctx.calls.length = 0;
      drawParticles(ctx, particles, type, f);
      for (const [name, x, y, w, h] of ctx.calls) {
        if (name !== 'fillRect') continue;
        drawn++;
        for (const v of [x, y, w, h]) assert.ok(Number.isInteger(v), `${type} non-integer rect ${[x, y, w, h]}`);
        assert.ok(w >= 1 && h >= 1 && w <= 3 && h <= 3, `${type} size ${w}x${h}`);
        assert.ok(x >= 0 && y >= 0 && x + w <= DIORAMA_W && y + h <= DIORAMA_H, `${type} out of bounds`);
      }
    }
    assert.ok(drawn > 0, `${type} drew something`);
  }
});

test('unknown particle type is a safe no-op', () => {
  assert.deepEqual(createParticles('nope'), []);
  const ctx = makeFakeCtx();
  drawParticles(ctx, [], 'nope', 0);
  assert.equal(sceneParticleType({ particleType: 'snow' }), 'snow');
});

test('breathing bob is integer 0/-1, hits both, and cycles ~1.5s', () => {
  const seen = new Set();
  for (let f = 0; f < BOB_PERIOD * 3; f++) {
    const b = bobOffset(f);
    assert.ok(b === 0 || b === -1);
    assert.ok(!Object.is(b, -0));
    seen.add(b);
  }
  assert.deepEqual([...seen].sort(), [-1, 0]);
  assert.equal(bobOffset(3), bobOffset(3 + BOB_PERIOD));
  assert.equal(Math.round(BOB_PERIOD * 110), 1540);
});

test('shadow rows are integer, centred under the feet, and shrink when lifted', () => {
  const rest = shadowRows(0);
  const lifted = shadowRows(-1);
  const width = (rows) => Math.max(...rows.map((r) => r.w));
  assert.ok(width(lifted) < width(rest));
  for (const r of rest) {
    assert.ok(Number.isInteger(r.x) && Number.isInteger(r.y) && Number.isInteger(r.w));
    assert.ok(r.alpha > 0 && r.alpha < 0.5);
    assert.equal(r.x + r.w / 2, 48);
    assert.ok(r.y >= 54 && r.y <= 58);
  }
});

test('aura only for SSR/UR and stays in bounds', () => {
  for (const r of ['N', 'R', 'SR']) assert.deepEqual(auraPixels(r, 5), []);
  for (const r of ['SSR', 'UR']) {
    let any = 0;
    for (let f = 0; f < 40; f++) {
      for (const a of auraPixels(r, f)) {
        any++;
        assert.ok(a.x >= 0 && a.x < DIORAMA_W && a.y >= 0 && a.y < DIORAMA_H);
        assert.ok(Number.isInteger(a.x) && Number.isInteger(a.y));
      }
    }
    assert.ok(any > 0);
  }
});

test('asset URLs point to valid generated sprites or rarity placeholders for every roster entry and scene', () => {
  for (const r of ['N', 'R', 'SR', 'SSR', 'UR']) {
    const pu = new URL(placeholderSpriteUrl(r));
    assert.ok(fs.existsSync(fileURLFile(pu)), `placeholder exists: ${r}`);
  }
  for (const c of roster) {
    const resolved = new URL(resolveSpriteUrl(c));
    if (c.placeholder) {
      assert.ok(resolved.pathname.endsWith(`/assets/sprites/_placeholder_${c.rarity}.png`));
    } else {
      assert.ok(resolved.pathname.endsWith(`/assets/sprites/${c.id}.png`));
    }
    assert.ok(fs.existsSync(fileURLFile(resolved)), `sprite asset exists: ${c.id}`);
  }
  for (const s of scenes) {
    const u = new URL(sceneUrl(s.id));
    assert.ok(fs.existsSync(fileURLFile(u)), `scene exists: ${s.id}`);
  }
});
function fileURLFile(u) {
  return fileURLToPath(u);
}

test('renderDioramaFrame survives missing images (Node) for all scenes, locked and unlocked', () => {
  const chars = [roster[0], roster[10], roster[40]];
  for (const scene of scenes) {
    for (const ch of chars) {
      for (const locked of [false, true]) {
        const ctx = makeFakeCtx();
        renderDioramaFrame(ctx, ch, scene, { frame: 17, locked });
        assert.equal(ctx.imageSmoothingEnabled, false);
        assert.ok(ctx.calls.length > 5);
      }
    }
  }
  // unknown character/scene must also not throw
  renderDioramaFrame(makeFakeCtx(), { id: 'ghost', rarity: 'UR' }, { id: 'void' }, { frame: 3 });
  renderDioramaFrame(makeFakeCtx(), null, null, {});
});

test('mountDiorama draws immediately, registers on the shared tick, and cleans up', () => {
  const ctx = makeFakeCtx();
  const canvas = { width: 0, height: 0, getContext: () => ctx };
  const before = activeDioramaCount();
  const cleanup = mountDiorama(canvas, roster[0], scenes[0], { animated: true });
  assert.equal(canvas.width, DIORAMA_W);
  assert.equal(canvas.height, DIORAMA_H);
  assert.ok(ctx.calls.length > 0);
  assert.equal(typeof cleanup, 'function');
  assert.equal(activeDioramaCount(), before + 1);
  cleanup();
  cleanup(); // idempotent
  assert.equal(activeDioramaCount(), before);

  const locked = mountDiorama({ width: 0, height: 0, getContext: () => makeFakeCtx() }, roster[0], scenes[0], { locked: true });
  assert.equal(activeDioramaCount(), before, 'locked cards never animate');
  locked();

  const noop = mountDiorama(null, roster[0], scenes[0]);
  assert.equal(typeof noop, 'function');
  noop();
});

// ---------------------------------------------------------------------------
// Sound
// ---------------------------------------------------------------------------

function makeMockAudio({ state = 'running' } = {}) {
  const log = { oscillators: 0, sources: 0, resumed: 0, created: 0 };
  const param = () => ({
    value: 0,
    setValueAtTime() {},
    linearRampToValueAtTime() {},
    exponentialRampToValueAtTime() {},
  });
  class MockAudioContext {
    constructor() {
      log.created++;
      this.state = state;
      this.currentTime = 0;
      this.sampleRate = 8000;
      this.destination = {};
    }
    resume() {
      log.resumed++;
      this.state = 'running';
      return Promise.resolve();
    }
    createGain() { return { gain: param(), connect() {} }; }
    createOscillator() {
      log.oscillators++;
      return { type: 'sine', frequency: param(), detune: { value: 0 }, connect() {}, start() {}, stop() {} };
    }
    createBuffer(ch, len) { return { getChannelData: () => new Float32Array(len) }; }
    createBufferSource() {
      log.sources++;
      return { buffer: null, connect() {}, start() {}, stop() {} };
    }
    createBiquadFilter() { return { type: '', Q: { value: 0 }, frequency: param(), connect() {} }; }
  }
  return { MockAudioContext, log };
}

test('sound engine no-ops safely when AudioContext is absent', () => {
  const eng = createSoundEngine({ AudioContextClass: null });
  for (const r of ['N', 'R', 'SR', 'SSR', 'UR', undefined, 'bogus']) {
    assert.equal(eng.playReveal(r), false);
    assert.equal(eng.playCardFlip(r), false);
  }
  assert.equal(eng.playFoilRip(), false);
  assert.equal(eng.playCoin(), false);
  assert.equal(eng.playLevelUp(), false);
  assert.equal(eng.playClick(), false);
  assert.equal(eng.playRip(), false);
  assert.equal(eng.playFlip('SR'), false);
  assert.equal(eng.playChest(), false);
  assert.equal(eng.unlock(), false);
  // default singleton in Node (no AudioContext global) must not throw either
  assert.doesNotThrow(() => {
    soundEngine.playClick();
    soundEngine.playReveal('UR');
    soundEngine.unlock();
  });
});

test('sound engine survives a throwing AudioContext constructor', () => {
  const eng = createSoundEngine({ AudioContextClass: class { constructor() { throw new Error('blocked'); } } });
  assert.equal(eng.playClick(), false);
  assert.equal(eng.playFoilRip(), false);
});

test('mute state: toggles, persists via callback, and silences output without creating a context', () => {
  const { MockAudioContext, log } = makeMockAudio();
  const changes = [];
  const eng = createSoundEngine({ AudioContextClass: MockAudioContext, muted: true, onMuteChange: (m) => changes.push(m) });
  assert.equal(eng.isMuted(), true);
  assert.equal(eng.playClick(), false);
  assert.equal(log.created, 0, 'muted engine never creates a context');
  eng.setMuted(false);
  eng.setMuted(false);
  eng.setMuted(true);
  assert.deepEqual(changes, [false, true]);
  assert.equal(eng.toggleMuted(), false);
  assert.equal(eng.isMuted(), false);
});

test('all sounds play on a mock AudioContext, resuming a suspended context lazily', () => {
  const { MockAudioContext, log } = makeMockAudio({ state: 'suspended' });
  const eng = createSoundEngine({ AudioContextClass: MockAudioContext });
  assert.equal(log.created, 0, 'lazy: nothing created at construction');
  assert.equal(eng.playClick(), true);
  assert.equal(log.created, 1);
  assert.equal(log.resumed, 1);
  assert.equal(eng.playFoilRip(), true);
  assert.ok(log.sources >= 2);
  assert.equal(eng.playCoin(), true);
  assert.equal(eng.playLevelUp(), true);
  assert.equal(eng.playChest(), true);
  for (const r of ['N', 'R', 'SR', 'SSR', 'UR']) assert.equal(eng.playCardFlip(r), true);
  assert.equal(log.created, 1, 'context reused');
});

test('reveal stingers escalate in complexity N < R < SR < SSR < UR', () => {
  const counts = [];
  for (const r of ['N', 'R', 'SR', 'SSR', 'UR']) {
    const { MockAudioContext, log } = makeMockAudio();
    const eng = createSoundEngine({ AudioContextClass: MockAudioContext });
    assert.equal(eng.playReveal(r), true);
    counts.push(log.oscillators);
  }
  for (let i = 1; i < counts.length; i++) assert.ok(counts[i] > counts[i - 1], `tier ${i} > tier ${i - 1}: ${counts}`);
  assert.equal(rarityIndex('UR'), 4);
  assert.equal(rarityIndex('???'), 0);
});

// ---------------------------------------------------------------------------
// Pack rip logic + artwork
// ---------------------------------------------------------------------------

test('rip progress and threshold helpers', () => {
  assert.equal(clamp01(-3), 0);
  assert.equal(clamp01(9), 1);
  assert.equal(clamp01(NaN), 0);
  assert.equal(ripProgressFromDrag(0, 220), 0);
  assert.equal(ripProgressFromDrag(-50, 220), 0);
  assert.equal(ripProgressFromDrag(5000, 220), 1);
  assert.equal(ripProgressFromDrag(10, 0), 0);
  const half = ripProgressFromDrag(220 * 0.85 * 0.5, 220);
  assert.ok(Math.abs(half - 0.5) < 1e-9);
  assert.equal(RIP_THRESHOLD, 0.55);
  assert.equal(shouldCompleteRip(0.54), false);
  assert.equal(shouldCompleteRip(0.55), true);
  assert.equal(inSealZone(10), true);
  assert.equal(inSealZone(200), false);
  assert.equal(inSealZone(-1), false);
});

test('tear geometry is monotonic and bounded', () => {
  let prev = tearGeometry(0);
  assert.equal(prev.tearX, 0);
  for (let p = 0.05; p <= 1.0001; p += 0.05) {
    const g = tearGeometry(p);
    assert.ok(g.tearX >= prev.tearX && g.flapAngle >= prev.flapAngle && g.glow >= prev.glow);
    assert.ok(g.tearX <= PACK_W && g.glow <= 1);
    prev = g;
  }
  assert.equal(tearGeometry(5).tearX, PACK_W);
  assert.equal(tearGeometry(-5).tearX, 0);
});

test('pack tier chips follow pack weights (gold = SSR/UR only)', () => {
  const active = (id) => packTiers(packs.find((p) => p.id === id)).filter((t) => t.active).map((t) => t.key);
  assert.deepEqual(active('base'), ['N', 'R', 'SR', 'SSR', 'UR']);
  assert.deepEqual(active('rare'), ['R', 'SR', 'SSR', 'UR']);
  assert.deepEqual(active('gold'), ['SSR', 'UR']);
  assert.equal(packTiers({ weights: [0, 0, 0, 0, 0] }).every((t) => t.active), true);
  assert.equal(hexToRgba('#ff0000', 0.5), 'rgba(255, 0, 0, 0.5)');
});

test('rip controller: click completes exactly once', () => {
  let done = 0;
  let started = 0;
  const c = createRipController({ onComplete: () => done++, onStart: () => started++ });
  assert.equal(c.pointerDown(100, 200), true);
  c.pointerUp();
  assert.equal(c.mode, 'tearing');
  c.update(100);
  assert.ok(c.progress > 0 && c.progress < 1);
  assert.equal(done, 0);
  c.update(2000);
  c.update(2000);
  assert.equal(c.mode, 'opened');
  assert.equal(c.progress, 1);
  assert.equal(done, 1);
  assert.equal(started, 1);
  assert.equal(c.quickRip(), false);
  assert.equal(c.pointerDown(0, 0), false);
});

test('rip controller: short drag recoils, long drag snaps open past threshold', () => {
  let done = 0;
  const c = createRipController({ onComplete: () => done++ });
  c.pointerDown(0, 20);
  c.pointerMove(60, 220); // 60 / (220*.85) = .32
  assert.equal(c.mode, 'dragging');
  assert.ok(c.progress > 0.3 && c.progress < 0.35);
  c.pointerUp();
  assert.equal(c.mode, 'recoil');
  c.update(1000);
  assert.equal(c.mode, 'idle');
  assert.equal(c.progress, 0);
  assert.equal(done, 0);

  c.pointerDown(0, 20);
  c.pointerMove(100, 220);
  assert.equal(c.mode, 'dragging');
  c.pointerMove(140, 220); // ~.75 >= threshold -> auto tear
  assert.equal(c.mode, 'tearing');
  c.update(2000);
  assert.equal(c.mode, 'opened');
  assert.equal(done, 1);
});

test('rip controller: drag outside the seal zone does not tear; keyboard works; reset re-arms', () => {
  let done = 0;
  const c = createRipController({ onComplete: () => done++ });
  c.pointerDown(0, 200);
  c.pointerMove(200, 220);
  assert.equal(c.mode, 'idle');
  assert.equal(c.progress, 0);
  c.pointerUp();
  assert.equal(c.mode, 'idle', 'a long non-seal drag is not a click');
  assert.equal(c.quickRip(), true);
  c.update(5000);
  assert.equal(done, 1);
  c.reset();
  assert.equal(c.mode, 'idle');
  assert.equal(c.quickRip(), true);
  c.update(5000);
  assert.equal(done, 2);
  const c2 = createRipController();
  c2.pointerDown(0, 10);
  c2.pointerCancel();
  assert.equal(c2.mode, 'idle');
});

test('drawPackArtwork renders every pack at every tear stage with finite numbers', () => {
  for (const pack of packs) {
    for (const p of [0, 0.15, 0.5, 0.7, 1]) {
      const ctx = makeFakeCtx();
      const canvas = { width: 0, height: 0, getContext: () => ctx };
      drawPackArtwork(canvas, pack, { tearProgress: p, glowPhase: 0.37, tilt: { x: 0.6, y: -0.4 }, count: 3 });
      assert.equal(canvas.width, PACK_W * 2);
      assert.equal(canvas.height, PACK_H * 2);
      assert.ok(ctx.calls.length > 50, `${pack.id}@${p} drew`);
    }
  }
  drawPackArtwork(null, packs[0]);
  drawPackArtwork({ width: 0, height: 0, getContext: () => makeFakeCtx() }, null, { glowPhase: -3, tearProgress: NaN });
});

/** Tiny EventTarget-ish element for exercising bindPackInteraction in Node. */
function fakeEl(rect) {
  const listeners = new Map();
  const attrs = new Map();
  return {
    style: {},
    width: 0,
    height: 0,
    getContext: () => makeFakeCtx(),
    getBoundingClientRect: () => rect ?? { left: 0, top: 0, width: 220, height: 320 },
    setPointerCapture() {},
    releasePointerCapture() {},
    hasAttribute: (k) => attrs.has(k),
    setAttribute: (k, v) => attrs.set(k, v),
    removeAttribute: (k) => attrs.delete(k),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    fire(type, ev = {}) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn({ preventDefault() {}, pointerId: 1, button: 0, detail: 1, ...ev });
    },
    listenerCount: () => [...listeners.values()].reduce((n, s) => n + s.size, 0),
    attrs,
  };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('bindPackInteraction: click, keyboard and drag all open once; destroy removes listeners', async () => {
  // click
  {
    const box = fakeEl();
    const cv = fakeEl();
    let done = 0;
    const destroy = bindPackInteraction(box, cv, packs[0], () => done++);
    assert.ok(cv.listenerCount() > 0 && box.listenerCount() > 0);
    assert.equal(box.attrs.get('tabindex'), '0');
    cv.fire('pointerdown', { clientX: 100, clientY: 150 });
    cv.fire('pointerup', { clientX: 100, clientY: 150 });
    cv.fire('dblclick');
    await sleep(700);
    assert.equal(done, 1);
    destroy();
    assert.equal(cv.listenerCount() + box.listenerCount(), 0);
    assert.equal(box.attrs.size, 0);
  }
  // keyboard
  {
    const box = fakeEl();
    const cv = fakeEl();
    let done = 0;
    const destroy = bindPackInteraction(box, cv, packs[1], () => done++);
    box.fire('keydown', { key: 'a' });
    await sleep(60);
    assert.equal(done, 0);
    box.fire('keydown', { key: 'Enter' });
    await sleep(700);
    assert.equal(done, 1);
    destroy();
  }
  // drag
  {
    const box = fakeEl();
    const cv = fakeEl();
    let done = 0;
    let progressSeen = 0;
    const destroy = bindPackInteraction(box, cv, packs[2], () => done++, { onProgress: (p) => (progressSeen = Math.max(progressSeen, p)) });
    cv.fire('pointerdown', { clientX: 10, clientY: 20 });
    cv.fire('pointermove', { clientX: 80, clientY: 24 });
    assert.ok(progressSeen > 0.2 && progressSeen < RIP_THRESHOLD);
    cv.fire('pointermove', { clientX: 180, clientY: 24 });
    cv.fire('pointerup', { clientX: 180, clientY: 24 });
    await sleep(700);
    assert.equal(done, 1);
    destroy();
    destroy(); // idempotent
  }
  // destroyed controller ignores late events
  {
    const box = fakeEl();
    const cv = fakeEl();
    let done = 0;
    const destroy = bindPackInteraction(box, cv, packs[3], () => done++);
    destroy();
    box.fire('keydown', { key: 'Enter' });
    cv.fire('pointerdown', { clientX: 5, clientY: 5 });
    await sleep(50);
    assert.equal(done, 0);
  }
  assert.equal(typeof bindPackInteraction(null, null, packs[0], () => {}), 'function');
});
