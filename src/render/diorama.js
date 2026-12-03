// Native-pixel 96x64 diorama compositor.
//
// Layers (bottom -> top): scene PNG, soft elliptical ground shadow, 32x32 sprite
// (integer-pixel breathing), rarity aura pixels (SSR/UR), themed pixel particles.
//
// Pure helpers (particles, bob, aura, shadow) never touch the DOM so they can be
// unit-tested in Node. All DOM access is lazy and guarded.

export const DIORAMA_W = 96;
export const DIORAMA_H = 64;
export const SPRITE_SIZE = 32;
export const SPRITE_X = 32;
export const SPRITE_Y = 26;
/** Shared tick interval (~9fps retro cadence). */
export const TICK_MS = 110;
/** Breathing cycle length in frames (14 * 110ms ~= 1.5s). */
export const BOB_PERIOD = 14;

const SHADOW_COLOR = [15, 12, 28];
const LOCKED_SILHOUETTE = '#120e1f';

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

/** Deterministic PRNG (mulberry32) so snapshots/particles are reproducible. */
export function createRand(seed = 1) {
  let a = seed >>> 0;
  return function rand() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Stable 32-bit string hash (FNV-1a). */
export function hashString(str) {
  let h = 2166136261;
  const s = String(str ?? '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Fill an integer-aligned rect, cropped to the 96x64 canvas. */
function px(ctx, x, y, w = 1, h = 1) {
  let x0 = Math.round(x);
  let y0 = Math.round(y);
  let x1 = x0 + w;
  let y1 = y0 + h;
  if (x1 <= 0 || y1 <= 0 || x0 >= DIORAMA_W || y0 >= DIORAMA_H) return;
  x0 = Math.max(0, x0);
  y0 = Math.max(0, y0);
  x1 = Math.min(DIORAMA_W, x1);
  y1 = Math.min(DIORAMA_H, y1);
  ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
}

function pick(arr, rand) {
  return arr[Math.floor(rand() * arr.length) % arr.length];
}

function palettePick(palette, fallback, rand) {
  const list = Array.isArray(palette) && palette.length ? palette : fallback;
  return pick(list, rand);
}

// ---------------------------------------------------------------------------
// Breathing / shadow / aura (pure)
// ---------------------------------------------------------------------------

/** Integer-pixel breathing offset: 0 (rest) or -1 (inhale) over BOB_PERIOD frames. */
export function bobOffset(frame, period = BOB_PERIOD) {
  const f = Number.isFinite(frame) ? frame : 0;
  return Math.sin((2 * Math.PI * f) / period) > 0.15 ? -1 : 0;
}

/**
 * Soft 1px elliptical shadow as pixel rows. Core rows are denser, the outer ring
 * is fainter. `bob` of -1 (sprite lifted) shrinks the shadow by 1px.
 * Returns [{ x, y, w, alpha }]
 */
export function shadowRows(bob = 0, cx = 48, cy = 56) {
  const rx = bob < 0 ? 9 : 10;
  const rows = [];
  for (let dy = -2; dy <= 2; dy++) {
    const ry = 2;
    const k = 1 - (dy * dy) / (ry * ry + 0.5);
    if (k <= 0) continue;
    const half = Math.round(rx * Math.sqrt(k));
    const core = Math.max(0, half - 1);
    rows.push({ x: cx - half, y: cy + dy, w: half * 2, alpha: 0.16 });
    if (core > 0) rows.push({ x: cx - core, y: cy + dy, w: core * 2, alpha: 0.2 });
  }
  return rows;
}

const RAINBOW = ['#ff5f7a', '#ffb347', '#fff06a', '#6aff9a', '#59d8ff', '#a77bff', '#ff7ad1'];

/** Subtle shimmer pixels around the sprite for SSR/UR. Others -> []. */
export function auraPixels(rarity, frame) {
  if (rarity !== 'SSR' && rarity !== 'UR') return [];
  const ur = rarity === 'UR';
  const count = ur ? 8 : 5;
  const out = [];
  for (let i = 0; i < count; i++) {
    const phase = (frame + i * 3) % 12;
    if (phase > 5) continue; // blink on/off like a sparkle
    const ang = (i / count) * Math.PI * 2 + frame * 0.05;
    const x = Math.round(48 + Math.cos(ang) * (15 + (i % 3)));
    const y = Math.round(42 + Math.sin(ang) * (13 + (i % 2) * 2));
    const color = ur ? RAINBOW[(i + Math.floor(frame / 2)) % RAINBOW.length] : i % 2 ? '#fff0a8' : '#ffe27a';
    out.push({ x, y, color, alpha: phase < 2 || phase > 4 ? 0.55 : 0.95 });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Particle systems (11, matching scenes.json "particle")
// ---------------------------------------------------------------------------

export const PARTICLE_TYPES = [
  'sakura', 'dust', 'autumn', 'neon', 'sparkle',
  'snow', 'holy', 'warm', 'firefly', 'notes', 'feathers',
];

const wrapX = (p) => {
  if (p.x < -4) p.x += DIORAMA_W + 8;
  else if (p.x > DIORAMA_W + 4) p.x -= DIORAMA_W + 8;
};
const wrapY = (p, rand) => {
  if (p.y > DIORAMA_H + 3) {
    p.y = -3;
    p.x = rand() * DIORAMA_W;
  } else if (p.y < -4) {
    p.y = DIORAMA_H + 2;
    p.x = rand() * DIORAMA_W;
  }
};

const FALLERS = {
  // fall: drifting down with sway, 2x2 petals / leaves
  sakura: { count: 14, colors: ['#ffb7c5', '#ffd1dc', '#ff9db3'], vy: [0.45, 0.8], vx: 0.35, sway: 0.5, big: 0.6 },
  autumn: { count: 12, colors: ['#d83a2e', '#e8a24a', '#c0562a', '#f0c060'], vy: [0.5, 0.9], vx: -0.3, sway: 0.7, big: 0.75 },
  snow: { count: 22, colors: ['#ffffff', '#e8f2ff', '#cfe6ff'], vy: [0.35, 0.9], vx: -0.1, sway: 0.3, big: 0.3 },
};

const SPEC = {
  sakura: fallerSpec('sakura'),
  autumn: fallerSpec('autumn'),
  snow: fallerSpec('snow'),

  dust: {
    count: 16,
    init(rand, i, palette) {
      return { x: rand() * DIORAMA_W, y: rand() * DIORAMA_H, vx: 0.08 + rand() * 0.12, vy: -0.05 - rand() * 0.1,
        phase: rand() * 12, color: pick(['#ffd38a', '#ffe9b8', '#ffb35c'], rand), size: 1 };
    },
    step(p, rand, frame) {
      p.x += p.vx + Math.sin((frame + p.phase) * 0.2) * 0.08;
      p.y += p.vy;
    },
    draw(ctx, p, frame) {
      const on = (Math.floor(frame / 3) + Math.floor(p.phase)) % 4;
      ctx.globalAlpha = on === 0 ? 0.35 : on === 2 ? 0.95 : 0.65;
      ctx.fillStyle = p.color;
      px(ctx, p.x, p.y, 1, 1);
    },
  },

  neon: {
    count: 18,
    init(rand, i, palette) {
      const base = ['#ff4fa3', '#35d6ff', '#ffe14d', '#b46bff'];
      return { x: rand() * DIORAMA_W, y: rand() * (DIORAMA_H - 8), vx: (rand() - 0.5) * 0.12, vy: -0.05 - rand() * 0.15,
        phase: rand() * 10, color: i % 3 === 0 ? palettePick(palette, base, rand) : pick(base, rand), size: rand() < 0.3 ? 2 : 1 };
    },
    step(p, rand, frame) {
      p.x += p.vx;
      p.y += p.vy;
    },
    draw(ctx, p, frame) {
      const t = (frame + Math.floor(p.phase)) % 8;
      if (t > 5) return; // flicker off
      ctx.globalAlpha = t < 2 ? 0.55 : 0.95;
      ctx.fillStyle = p.color;
      px(ctx, p.x, p.y, p.size, p.size);
    },
  },

  sparkle: {
    count: 14,
    init(rand) {
      return { x: rand() * DIORAMA_W, y: rand() * 44, vx: 0, vy: 0, phase: rand() * 16,
        color: pick(['#ffffff', '#fff2c6', '#bff0ff'], rand) };
    },
    step(p, rand, frame) {
      // sea-breeze glints: twinkle in place, hop to a new spot after each flash
      if ((frame + Math.floor(p.phase)) % 16 === 15) {
        p.x = rand() * DIORAMA_W;
        p.y = rand() * 44;
      }
    },
    draw(ctx, p, frame) {
      const t = (frame + Math.floor(p.phase)) % 16;
      if (t > 6) return;
      ctx.fillStyle = p.color;
      ctx.globalAlpha = t === 3 ? 1 : 0.7;
      px(ctx, p.x, p.y, 1, 1);
      if (t >= 2 && t <= 4) {
        ctx.globalAlpha = 0.75;
        px(ctx, p.x - 1, p.y, 1, 1);
        px(ctx, p.x + 1, p.y, 1, 1);
        px(ctx, p.x, p.y - 1, 1, 1);
        px(ctx, p.x, p.y + 1, 1, 1);
      }
    },
  },

  holy: {
    count: 16,
    init(rand) {
      return { x: rand() * DIORAMA_W, y: rand() * DIORAMA_H, vx: 0, vy: -0.12 - rand() * 0.18,
        phase: rand() * 12, color: pick(['#e9d27a', '#fff3b0', '#d9e4ff'], rand), size: rand() < 0.25 ? 2 : 1 };
    },
    step(p, rand, frame) {
      p.x += Math.sin((frame + p.phase) * 0.15) * 0.18;
      p.y += p.vy;
    },
    draw(ctx, p, frame) {
      const t = (frame + Math.floor(p.phase)) % 10;
      ctx.globalAlpha = t < 3 ? 0.45 : t < 7 ? 0.9 : 0.65;
      ctx.fillStyle = p.color;
      px(ctx, p.x, p.y, p.size, p.size);
    },
  },

  warm: {
    count: 14,
    init(rand) {
      return { x: rand() * DIORAMA_W, y: rand() * DIORAMA_H, vx: 0.05 + rand() * 0.1, vy: -0.04 - rand() * 0.08,
        phase: rand() * 12, color: pick(['#ffd9a8', '#f6c28b', '#ffe8c8'], rand), size: rand() < 0.2 ? 2 : 1 };
    },
    step(p, rand, frame) {
      p.x += p.vx + Math.sin((frame + p.phase) * 0.12) * 0.1;
      p.y += p.vy + Math.cos((frame + p.phase) * 0.1) * 0.05;
    },
    draw(ctx, p, frame) {
      ctx.globalAlpha = 0.5 + 0.35 * (((frame + Math.floor(p.phase)) % 8) < 4 ? 1 : 0);
      ctx.fillStyle = p.color;
      px(ctx, p.x, p.y, p.size, p.size);
    },
  },

  firefly: {
    count: 12,
    init(rand) {
      return { x: rand() * DIORAMA_W, y: 14 + rand() * 42, vx: 0, vy: 0, phase: rand() * 20,
        dir: rand() * Math.PI * 2, color: pick(['#d8ff7a', '#b6ff8a', '#fff59a'], rand) };
    },
    step(p, rand) {
      p.dir += (rand() - 0.5) * 0.9;
      p.x += Math.cos(p.dir) * 0.35;
      p.y += Math.sin(p.dir) * 0.25;
      if (p.y < 8) p.dir = Math.abs(p.dir);
      if (p.y > 58) p.dir = -Math.abs(p.dir);
    },
    draw(ctx, p, frame) {
      const t = (frame + Math.floor(p.phase)) % 20;
      if (t > 13) return; // dark phase
      const bright = t > 3 && t < 10;
      ctx.fillStyle = p.color;
      if (bright) {
        ctx.globalAlpha = 0.22;
        px(ctx, p.x - 1, p.y - 1, 3, 3);
      }
      ctx.globalAlpha = bright ? 1 : 0.6;
      px(ctx, p.x, p.y, 1, 1);
    },
  },

  notes: {
    count: 8,
    init(rand, i, palette) {
      const base = ['#b46bff', '#35e0ff', '#ff5fb0', '#ffe14d'];
      return { x: rand() * (DIORAMA_W - 6), y: rand() * DIORAMA_H, vx: 0, vy: -0.25 - rand() * 0.25,
        phase: rand() * 10, kind: i % 3 === 2 ? 'star' : 'note', color: palettePick(palette, base, rand) };
    },
    step(p, rand, frame) {
      p.x += Math.sin((frame + p.phase) * 0.18) * 0.25;
      p.y += p.vy;
    },
    draw(ctx, p, frame) {
      ctx.fillStyle = p.color;
      ctx.globalAlpha = 0.9;
      if (p.kind === 'star') {
        px(ctx, p.x, p.y, 1, 1);
        ctx.globalAlpha = 0.6;
        px(ctx, p.x - 1, p.y, 1, 1);
        px(ctx, p.x + 1, p.y, 1, 1);
        px(ctx, p.x, p.y - 1, 1, 1);
        px(ctx, p.x, p.y + 1, 1, 1);
        return;
      }
      // 3x4 eighth note: head bottom-left, stem, flag
      px(ctx, p.x, p.y + 3, 2, 1);
      px(ctx, p.x, p.y + 2, 2, 1);
      px(ctx, p.x + 1, p.y, 1, 3);
      px(ctx, p.x + 2, p.y + 1, 1, 1);
    },
  },

  feathers: {
    count: 18,
    init(rand, i) {
      return {
        x: rand() * DIORAMA_W,
        y: rand() * DIORAMA_H,
        vx: -0.04 + rand() * 0.14,
        vy: 0.22 + rand() * 0.24,
        sway: 0.4 + rand() * 0.38,
        phase: rand() * 24,
        tilt: 0,
        size: i < 11 ? 2 : 1,
        tint: pick(['#d8eeff', '#ffe2f2', '#fff4d2', '#e4e0ff'], rand),
      };
    },
    step(p, rand, frame) {
      const swayVel = Math.sin((frame + p.phase) * 0.16) * p.sway;
      p.tilt = swayVel > 0.16 ? 1 : swayVel < -0.16 ? -1 : 0;
      p.x += p.vx + swayVel;
      // Gentle buoyancy: slows slightly at the apex of each pendulum swing
      p.y += p.vy * (0.78 + 0.28 * Math.abs(Math.cos((frame + p.phase) * 0.16)));
    },
    draw(ctx, p, frame) {
      if (p.size === 1) {
        // Distant drifting white feather wisp with soft cool contrast shadow
        ctx.globalAlpha = 0.45;
        ctx.fillStyle = '#6d8ac4';
        px(ctx, p.x, p.y + 1, 2, 1);
        ctx.globalAlpha = 0.85;
        ctx.fillStyle = '#ffffff';
        px(ctx, p.x, p.y, 2, 1);
        ctx.globalAlpha = 0.65;
        ctx.fillStyle = p.tint;
        px(ctx, p.x + (p.tilt >= 0 ? 2 : -1), p.y, 1, 1);
        return;
      }
      // Sculpted pure-white pixel feather with soft cool underside shadow + iridescent quill tip
      if (p.tilt > 0) {
        // Gliding right (\ curved feather plume)
        ctx.globalAlpha = 0.48;
        ctx.fillStyle = '#5c7bb8';
        px(ctx, p.x, p.y + 1, 2, 1);
        px(ctx, p.x + 1, p.y + 2, 2, 1);
        ctx.globalAlpha = 0.98;
        ctx.fillStyle = '#ffffff';
        px(ctx, p.x, p.y, 2, 1);
        px(ctx, p.x + 1, p.y + 1, 2, 1);
        ctx.globalAlpha = 0.85;
        ctx.fillStyle = p.tint;
        px(ctx, p.x + 3, p.y + 1, 1, 1);
        px(ctx, p.x + 2, p.y + 2, 1, 1);
      } else if (p.tilt < 0) {
        // Gliding left (/ curved feather plume)
        ctx.globalAlpha = 0.48;
        ctx.fillStyle = '#5c7bb8';
        px(ctx, p.x + 2, p.y + 1, 2, 1);
        px(ctx, p.x + 1, p.y + 2, 2, 1);
        ctx.globalAlpha = 0.98;
        ctx.fillStyle = '#ffffff';
        px(ctx, p.x + 2, p.y, 2, 1);
        px(ctx, p.x + 1, p.y + 1, 2, 1);
        ctx.globalAlpha = 0.85;
        ctx.fillStyle = p.tint;
        px(ctx, p.x, p.y + 1, 1, 1);
        px(ctx, p.x + 1, p.y + 2, 1, 1);
      } else {
        // Horizontal floating feather glide at swing apex
        ctx.globalAlpha = 0.48;
        ctx.fillStyle = '#5c7bb8';
        px(ctx, p.x, p.y + 1, 3, 1);
        ctx.globalAlpha = 0.98;
        ctx.fillStyle = '#ffffff';
        px(ctx, p.x, p.y, 3, 1);
        ctx.globalAlpha = 0.85;
        ctx.fillStyle = p.tint;
        px(ctx, p.x + 3, p.y, 1, 1);
      }
    },
  },
};

function fallerSpec(type) {
  const c = FALLERS[type];
  return {
    count: c.count,
    init(rand) {
      return { x: rand() * DIORAMA_W, y: rand() * DIORAMA_H, vx: c.vx * (0.5 + rand()),
        vy: c.vy[0] + rand() * (c.vy[1] - c.vy[0]), phase: rand() * 20,
        color: pick(c.colors, rand), size: rand() < c.big ? 2 : 1 };
    },
    step(p, rand, frame) {
      p.x += p.vx + Math.sin((frame + p.phase) * 0.2) * c.sway * 0.4;
      p.y += p.vy;
    },
    draw(ctx, p, frame) {
      ctx.globalAlpha = 0.92;
      ctx.fillStyle = p.color;
      if (type !== 'snow' && p.size === 2 && (Math.floor(frame / 3) + Math.floor(p.phase)) % 2 === 0) {
        // tumbling petal/leaf: alternate between a flat and a diagonal 2px shape
        px(ctx, p.x, p.y, 2, 1);
        px(ctx, p.x + 1, p.y + 1, 1, 1);
      } else {
        px(ctx, p.x, p.y, p.size, p.size);
      }
    },
  };
}

/** Create the particle array for a particle type. Unknown type -> []. */
export function createParticles(type, rand = createRand(1), palette = []) {
  const spec = SPEC[type];
  if (!spec) return [];
  const out = [];
  for (let i = 0; i < spec.count; i++) out.push(spec.init(rand, i, palette));
  return out;
}

/** Advance all particles by one frame (mutates). */
export function stepParticles(particles, type, rand = Math.random, frame = 0) {
  const spec = SPEC[type];
  if (!spec) return particles;
  for (const p of particles) {
    spec.step(p, rand, frame);
    wrapX(p);
    wrapY(p, rand);
  }
  return particles;
}

/** Draw particles with crisp integer 1x1 / 2x2 pixels. */
export function drawParticles(ctx, particles, type, frame = 0) {
  const spec = SPEC[type];
  if (!spec) return;
  const prev = ctx.globalAlpha;
  for (const p of particles) spec.draw(ctx, p, frame);
  ctx.globalAlpha = prev;
}

/** Resolve particle type from a scene definition (accepts `particle` or `particleType`). */
export function sceneParticleType(sceneDef) {
  return sceneDef?.particle ?? sceneDef?.particleType ?? null;
}

// ---------------------------------------------------------------------------
// Image cache
// ---------------------------------------------------------------------------

const imageCache = new Map();

export const ASSET_VERSION = '20261203v3';

function resolveUrl(rel, versioned = false) {
  try {
    const u = new URL(rel, import.meta.url);
    if (versioned && u.protocol !== 'file:') {
      u.searchParams.set('v', ASSET_VERSION);
    }
    return u.href;
  } catch {
    return rel;
  }
}

export const spriteUrl = (id) => resolveUrl(`../../assets/sprites/${encodeURIComponent(id)}.png`, true);
export const placeholderSpriteUrl = (rarity) => {
  const key = ['N', 'R', 'SR', 'SSR', 'UR'].includes(rarity) ? rarity : 'N';
  return resolveUrl(`../../assets/sprites/_placeholder_${key}.png`, true);
};
export const resolveSpriteUrl = (character) => {
  if (character && typeof character === 'object' && character.placeholder) {
    return placeholderSpriteUrl(character.rarity);
  }
  const id = characterId(character);
  return id ? spriteUrl(id) : null;
};
export const sceneUrl = (id) => resolveUrl(`../../assets/scenes/${encodeURIComponent(id)}.png`, true);

/**
 * Load (and cache) an image. Returns the live cache entry
 * { url, state: 'loading'|'ready'|'error', img, promise }. Never rejects.
 */
export function loadImage(url) {
  let entry = imageCache.get(url);
  if (entry) return entry;
  entry = { url, state: 'loading', img: null, promise: null };
  imageCache.set(url, entry);
  if (typeof Image === 'undefined') {
    entry.state = 'error';
    entry.promise = Promise.resolve(entry);
    return entry;
  }
  entry.promise = new Promise((resolve) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      entry.state = 'ready';
      entry.img = img;
      resolve(entry);
    };
    img.onerror = () => {
      entry.state = 'error';
      resolve(entry);
    };
    img.src = url;
  });
  return entry;
}

export function clearImageCache() {
  imageCache.clear();
  lockedSceneCache.clear();
}

// ---------------------------------------------------------------------------
// Frame rendering
// ---------------------------------------------------------------------------

function makeCanvas(w, h) {
  if (typeof document !== 'undefined' && document.createElement) {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  return null;
}

function noSmooth(ctx) {
  ctx.imageSmoothingEnabled = false;
}

function drawFallbackScene(ctx, sceneDef, locked) {
  const pal = Array.isArray(sceneDef?.palette) && sceneDef.palette.length ? sceneDef.palette : ['#3b2f5a', '#6b4a3a', '#1c1b3a'];
  const sky = pal[0];
  const ground = pal[1] ?? pal[0];
  ctx.globalAlpha = 1;
  ctx.fillStyle = pal[2] ?? '#1c1b3a';
  px(ctx, 0, 0, DIORAMA_W, DIORAMA_H);
  // banded sky (fake dither-free gradient)
  ctx.fillStyle = sky;
  for (let y = 0; y < 40; y += 8) {
    ctx.globalAlpha = 0.25 + (y / 40) * 0.5;
    px(ctx, 0, y, DIORAMA_W, 8);
  }
  ctx.globalAlpha = 1;
  ctx.fillStyle = ground;
  px(ctx, 0, 44, DIORAMA_W, 20);
  ctx.globalAlpha = 0.35;
  ctx.fillStyle = '#000000';
  px(ctx, 0, 44, DIORAMA_W, 1);
  ctx.globalAlpha = 1;
  if (locked) {
    ctx.fillStyle = 'rgba(20, 18, 32, 0.6)';
    px(ctx, 0, 0, DIORAMA_W, DIORAMA_H);
  }
}

const lockedSceneCache = new Map();

/** Monochrome + dimmed copy of the scene (cached). Falls back to null if pixels unreadable. */
function getLockedScene(entry, sceneId) {
  if (lockedSceneCache.has(sceneId)) return lockedSceneCache.get(sceneId);
  let result = null;
  try {
    const c = makeCanvas(DIORAMA_W, DIORAMA_H);
    const g = c && c.getContext('2d');
    if (g) {
      noSmooth(g);
      g.drawImage(entry.img, 0, 0, DIORAMA_W, DIORAMA_H);
      const data = g.getImageData(0, 0, DIORAMA_W, DIORAMA_H);
      const d = data.data;
      for (let i = 0; i < d.length; i += 4) {
        const l = (d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11) * 0.42 + 14;
        d[i] = l * 0.95;
        d[i + 1] = l * 0.93;
        d[i + 2] = l * 1.08;
      }
      g.putImageData(data, 0, 0);
      result = c;
    }
  } catch {
    result = null; // tainted canvas etc. -> overlay fallback
  }
  lockedSceneCache.set(sceneId, result);
  return result;
}

/** Hand-placed 16-row chibi silhouette used when a sprite is missing or failed. */
function drawFallbackSprite(ctx, locked, x = SPRITE_X, y = SPRITE_Y) {
  ctx.globalAlpha = 1;
  ctx.fillStyle = locked ? LOCKED_SILHOUETTE : '#3a3350';
  // head
  px(ctx, x + 9, y + 3, 14, 12);
  px(ctx, x + 8, y + 5, 16, 8);
  // body + arms + legs
  px(ctx, x + 11, y + 15, 10, 9);
  px(ctx, x + 9, y + 16, 2, 6);
  px(ctx, x + 21, y + 16, 2, 6);
  px(ctx, x + 11, y + 24, 4, 6);
  px(ctx, x + 17, y + 24, 4, 6);
  if (!locked) {
    ctx.fillStyle = '#6a5f8f';
    px(ctx, x + 11, y + 6, 10, 3);
    ctx.fillStyle = '#ffffff';
    px(ctx, x + 12, y + 9, 2, 2);
    px(ctx, x + 18, y + 9, 2, 2);
  }
}

const silhouetteCache = new Map();

function getSilhouette(entry, key) {
  if (silhouetteCache.has(key)) return silhouetteCache.get(key);
  let result = null;
  try {
    const c = makeCanvas(SPRITE_SIZE, SPRITE_SIZE);
    const g = c && c.getContext('2d');
    if (g) {
      noSmooth(g);
      g.drawImage(entry.img, 0, 0, SPRITE_SIZE, SPRITE_SIZE);
      g.globalCompositeOperation = 'source-in';
      g.fillStyle = LOCKED_SILHOUETTE;
      g.fillRect(0, 0, SPRITE_SIZE, SPRITE_SIZE);
      result = c;
    }
  } catch {
    result = null;
  }
  silhouetteCache.set(key, result);
  return result;
}

function characterId(character) {
  return typeof character === 'string' ? character : character?.id;
}

/**
 * Draw one diorama frame onto a 96x64 context (also usable on larger offscreen
 * contexts via `ctx.scale`). Stateless apart from the optional `particles` array.
 *
 * opts: { frame = 0, particles, locked = false, rarity }
 */
export function renderDioramaFrame(ctx, character, sceneDef, opts = {}) {
  const { frame = 0, locked = false } = opts;
  const rarity = opts.rarity ?? character?.rarity;
  const charId = characterId(character);
  const sceneId = sceneDef?.id;
  noSmooth(ctx);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';

  // 1. scene
  const sceneEntry = sceneId ? loadImage(sceneUrl(sceneId)) : null;
  if (sceneEntry && sceneEntry.state === 'ready') {
    let drewLocked = false;
    if (locked) {
      const dim = getLockedScene(sceneEntry, sceneId);
      if (dim) {
        ctx.drawImage(dim, 0, 0);
        drewLocked = true;
      }
    }
    if (!drewLocked) {
      ctx.drawImage(sceneEntry.img, 0, 0, DIORAMA_W, DIORAMA_H);
      if (locked) {
        ctx.fillStyle = 'rgba(20, 18, 32, 0.7)';
        px(ctx, 0, 0, DIORAMA_W, DIORAMA_H);
      }
    }
  } else {
    drawFallbackScene(ctx, sceneDef, locked);
  }

  const bob = locked ? 0 : bobOffset(frame);

  // 2. ground shadow
  const [sr, sg, sb] = SHADOW_COLOR;
  for (const row of shadowRows(bob)) {
    ctx.fillStyle = `rgba(${sr}, ${sg}, ${sb}, ${row.alpha})`;
    px(ctx, row.x, row.y, row.w, 1);
  }

  // 3. sprite
  const sUrl = resolveSpriteUrl(character);
  let spriteEntry = sUrl ? loadImage(sUrl) : null;
  let spriteCacheKey = character?.placeholder ? `_placeholder_${rarity ?? 'N'}` : charId;
  if (spriteEntry && spriteEntry.state === 'error' && !character?.placeholder) {
    spriteEntry = loadImage(placeholderSpriteUrl(rarity));
    spriteCacheKey = `_placeholder_${rarity ?? 'N'}`;
  }
  const sy = SPRITE_Y + bob;
  if (spriteEntry && spriteEntry.state === 'ready') {
    if (locked) {
      const sil = getSilhouette(spriteEntry, spriteCacheKey);
      if (sil) ctx.drawImage(sil, SPRITE_X, sy);
      else drawFallbackSprite(ctx, true, SPRITE_X, sy);
    } else {
      ctx.drawImage(spriteEntry.img, SPRITE_X, sy, SPRITE_SIZE, SPRITE_SIZE);
    }
  } else if (spriteEntry && spriteEntry.state === 'loading') {
    // still loading: draw nothing intrusive for locked; faint placeholder otherwise
    ctx.globalAlpha = 0.5;
    drawFallbackSprite(ctx, locked, SPRITE_X, sy);
    ctx.globalAlpha = 1;
  } else {
    drawFallbackSprite(ctx, locked, SPRITE_X, sy);
  }
  ctx.globalAlpha = 1;

  if (locked) return;

  // 4. aura (SSR / UR)
  for (const a of auraPixels(rarity, frame)) {
    ctx.globalAlpha = a.alpha;
    ctx.fillStyle = a.color;
    px(ctx, a.x, a.y, 1, 1);
  }
  ctx.globalAlpha = 1;

  // 5. particles
  const type = sceneParticleType(sceneDef);
  let particles = opts.particles;
  if (!particles) {
    // deterministic static particle field for snapshots: run N frames from seed
    const rand = createRand(hashString(`${charId}|${sceneId}`));
    particles = createParticles(type, rand, sceneDef?.palette);
    for (let f = 0; f < Math.min(frame, 240); f++) stepParticles(particles, type, rand, f);
  }
  drawParticles(ctx, particles, type, frame);
  ctx.globalAlpha = 1;
}

// ---------------------------------------------------------------------------
// Shared scheduler + live mounting
// ---------------------------------------------------------------------------

const mounts = new Map(); // canvas -> mount
const visible = new Set(); // mounts currently intersecting & animated
let timer = null;
let observer = null;
let globalHooksBound = false;
let reducedMotion = false;

function prefersReducedMotion() {
  try {
    return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

function tick() {
  if (typeof document !== 'undefined' && document.hidden) return;
  for (const m of visible) {
    m.frame += 1;
    stepParticles(m.particles, m.type, m.rand, m.frame);
    m.draw();
  }
}

function syncTimer() {
  const shouldRun = visible.size > 0 && !(typeof document !== 'undefined' && document.hidden);
  if (shouldRun && timer == null) timer = setInterval(tick, TICK_MS);
  else if (!shouldRun && timer != null) {
    clearInterval(timer);
    timer = null;
  }
}

function getObserver() {
  if (observer || typeof IntersectionObserver === 'undefined') return observer;
  observer = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const m = mounts.get(e.target);
      if (!m || !m.animated) continue;
      if (e.isIntersecting) {
        visible.add(m);
        m.draw();
      } else {
        visible.delete(m);
      }
    }
    syncTimer();
  }, { threshold: 0 });
  return observer;
}

function bindGlobalHooks() {
  if (globalHooksBound || typeof document === 'undefined') return;
  globalHooksBound = true;
  document.addEventListener('visibilitychange', syncTimer);
}

/**
 * Mount a diorama on a canvas.
 *
 * @param {HTMLCanvasElement} canvas
 * @param {object} character roster entry (id, rarity)
 * @param {object} sceneDef  scenes.json entry (id, particle, palette)
 * @param {{animated?: boolean, locked?: boolean}} [options]
 * @returns {() => void} cleanup
 */
export function mountDiorama(canvas, character, sceneDef, { animated = true, locked = false } = {}) {
  if (!canvas || typeof canvas.getContext !== 'function') return () => {};
  const ctx = canvas.getContext('2d');
  if (!ctx) return () => {};
  canvas.width = DIORAMA_W;
  canvas.height = DIORAMA_H;
  noSmooth(ctx);
  bindGlobalHooks();
  reducedMotion = prefersReducedMotion();

  const type = sceneParticleType(sceneDef);
  const rand = createRand(hashString(`${characterId(character)}|${sceneDef?.id}`));
  const particles = locked ? [] : createParticles(type, rand, sceneDef?.palette);
  // warm the field so the first frame isn't an empty/uniform distribution
  if (!locked) for (let i = 0; i < 12; i++) stepParticles(particles, type, rand, i);

  const mount = {
    canvas,
    animated: animated && !locked && !reducedMotion,
    frame: 12,
    rand,
    type,
    particles,
    draw() {
      renderDioramaFrame(ctx, character, sceneDef, { frame: mount.frame, particles: mount.particles, locked });
    },
  };
  mounts.set(canvas, mount);
  mount.draw();
  // make sure the first paint after assets arrive happens even without listeners firing
  const spUrl = resolveSpriteUrl(character);
  const ids = [sceneDef?.id && loadImage(sceneUrl(sceneDef.id)), spUrl && loadImage(spUrl)];
  ids.forEach((e) => e && e.state === 'loading' && e.promise.then(() => mounts.get(canvas) === mount && mount.draw()));

  if (mount.animated) {
    const obs = getObserver();
    if (obs) obs.observe(canvas);
    else {
      visible.add(mount);
      syncTimer();
    }
  }

  return function cleanup() {
    if (mounts.get(canvas) !== mount) return;
    mounts.delete(canvas);
    visible.delete(mount);
    if (observer) observer.unobserve(canvas);
    syncTimer();
  };
}

/** Number of canvases currently being driven by the shared tick (diagnostics/tests). */
export function activeDioramaCount() {
  return visible.size;
}

// ---------------------------------------------------------------------------
// Snapshots / export
// ---------------------------------------------------------------------------

/**
 * Render a static diorama frame to a new canvas once assets are loaded.
 * opts: { frame = 24, scale = 1 (integer, nearest-neighbour), locked = false }
 */
export async function renderDioramaSnapshot(character, sceneDef, opts = {}) {
  const { frame = 24, locked = false } = opts;
  const scale = Math.max(1, Math.floor(opts.scale ?? 1));
  const waits = [];
  if (sceneDef?.id) waits.push(loadImage(sceneUrl(sceneDef.id)).promise);
  const spUrl = resolveSpriteUrl(character);
  if (spUrl) waits.push(loadImage(spUrl).promise);
  await Promise.all(waits);

  const base = makeCanvas(DIORAMA_W, DIORAMA_H);
  if (!base) throw new Error('renderDioramaSnapshot: no canvas implementation available');
  const bctx = base.getContext('2d');
  renderDioramaFrame(bctx, character, sceneDef, { frame, locked });
  if (scale === 1) return base;

  const out = makeCanvas(DIORAMA_W * scale, DIORAMA_H * scale);
  const octx = out.getContext('2d');
  octx.imageSmoothingEnabled = false;
  octx.drawImage(base, 0, 0, DIORAMA_W * scale, DIORAMA_H * scale);
  return out;
}

/** Convenience: snapshot -> PNG data URL. */
export async function exportDioramaDataURL(character, sceneDef, opts = {}) {
  const canvas = await renderDioramaSnapshot(character, sceneDef, opts);
  return canvas.toDataURL('image/png');
}
