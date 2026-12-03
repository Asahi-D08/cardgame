// Foil booster pack renderer + drag-to-rip interaction.
//
// Rendering is plain Canvas 2D on a 220x320 logical canvas (backing store is
// scaled for sharpness). Interaction logic lives in a DOM-free state machine
// (`createRipController`) so thresholds / progress maths are unit-testable.

export const PACK_W = 220;
export const PACK_H = 320;
/** y of the tear line across the top seal strip. */
export const TEAR_Y = 38;
/** Pointer-down inside this logical y-range starts a drag-rip. */
export const SEAL_ZONE_H = 64;
/** Progress at/after which the pack snaps open. */
export const RIP_THRESHOLD = 0.55;
/** Fraction of the pack width a pointer must travel for progress = 1. */
export const DRAG_SPAN = 0.85;
const CLICK_SLOP_PX = 6;
const RIP_DURATION_MS = 380;
const RECOIL_DURATION_MS = 170;

const TIER_KEYS = ['N', 'R', 'SR', 'SSR', 'UR'];
const TIER_COLORS = {
  N: ['#c7cdd4', '#7d8791'],
  R: ['#6fb1ff', '#2a56b8'],
  SR: ['#d49bff', '#6a2fb0'],
  SSR: ['#ffe27a', '#d98a12'],
  UR: ['#ff7ad1', '#59d8ff'],
};
const HOLO_PACKS = new Set(['rare', 'gold', 'base']);

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

export function clamp01(v) {
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
}

/** Drag distance (px) over element width (px) -> rip progress 0..1. */
export function ripProgressFromDrag(dxPx, widthPx) {
  if (!(widthPx > 0)) return 0;
  return clamp01(dxPx / (widthPx * DRAG_SPAN));
}

export function shouldCompleteRip(progress, threshold = RIP_THRESHOLD) {
  return clamp01(progress) >= threshold;
}

/** Is a logical-y inside the seal strip where a drag may begin? */
export function inSealZone(yLogical) {
  return yLogical >= 0 && yLogical <= SEAL_ZONE_H;
}

/** Geometry for the torn foil flap at a given progress. */
export function tearGeometry(progress) {
  const p = clamp01(progress);
  const eased = 1 - Math.pow(1 - p, 2);
  return {
    progress: p,
    tearX: Math.round(p * PACK_W),
    flapAngle: eased * 0.22,
    flapLift: Math.round(eased * 6),
    glow: Math.min(1, p * 2.2),
  };
}

/** Which rarity tiers can drop from this pack (weight > 0), in N..UR order. */
export function packTiers(pack) {
  const weights = Array.isArray(pack?.weights) ? pack.weights : [1, 1, 1, 1, 1];
  const tiers = TIER_KEYS.map((key, i) => ({ key, active: (weights[i] ?? 0) > 0, colors: TIER_COLORS[key] }));
  if (!tiers.some((t) => t.active)) tiers.forEach((t) => (t.active = true));
  return tiers;
}

export function hexToRgba(hex, alpha = 1) {
  const m = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(String(hex ?? ''));
  let h = m ? m[1] : '808080';
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const n = parseInt(h, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

export function mixHex(a, b, t) {
  const pa = hexTriplet(a);
  const pb = hexTriplet(b);
  const k = clamp01(t);
  const c = pa.map((v, i) => Math.round(v + (pb[i] - v) * k));
  return `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
}

function hexTriplet(hex) {
  const m = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(String(hex ?? ''));
  let h = m ? m[1] : '808080';
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const n = parseInt(h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function hashString(str) {
  let h = 2166136261;
  const s = String(str ?? '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Rip state machine (DOM-free)
// ---------------------------------------------------------------------------

/**
 * Modes: idle -> (dragging | tearing) -> opened ; dragging -> recoil -> idle.
 * Time is injected through update(dtMs) so the machine is deterministic.
 */
export function createRipController({ threshold = RIP_THRESHOLD, onChange, onStart, onComplete } = {}) {
  const s = { progress: 0, mode: 'idle', pressed: false, eligible: false, startX: 0, moved: 0, started: false, completed: false };

  const emit = () => onChange && onChange(s.progress, s.mode);
  const start = () => {
    if (!s.started) {
      s.started = true;
      if (onStart) onStart();
    }
  };
  function beginTear() {
    s.mode = 'tearing';
    s.pressed = false;
    start();
    emit();
  }
  function finish() {
    s.progress = 1;
    s.mode = 'opened';
    emit();
    if (!s.completed) {
      s.completed = true;
      if (onComplete) onComplete();
    }
  }

  return {
    get progress() { return s.progress; },
    get mode() { return s.mode; },
    get isOpen() { return s.mode === 'opened'; },
    get busy() { return s.mode === 'tearing' || s.mode === 'opened'; },

    /** Pointer pressed. xPx: pointer x, yLogical: y in 0..PACK_H space. */
    pointerDown(xPx, yLogical) {
      if (s.mode !== 'idle' && s.mode !== 'recoil') return false;
      s.pressed = true;
      s.eligible = inSealZone(yLogical);
      s.startX = xPx;
      s.moved = 0;
      if (s.mode === 'recoil') s.mode = 'idle';
      return true;
    },

    /** Pointer moved; widthPx is the rendered pack width. */
    pointerMove(xPx, widthPx) {
      if (!s.pressed) return;
      const dx = xPx - s.startX;
      s.moved = Math.max(s.moved, Math.abs(dx));
      if (!s.eligible || s.moved < CLICK_SLOP_PX) return;
      s.mode = 'dragging';
      s.progress = ripProgressFromDrag(dx, widthPx);
      emit();
      if (shouldCompleteRip(s.progress, threshold)) beginTear();
    },

    /** Pointer released: click => quick rip, partial drag => recoil or finish. */
    pointerUp() {
      if (!s.pressed) return;
      s.pressed = false;
      if (s.mode === 'dragging') {
        if (shouldCompleteRip(s.progress, threshold)) beginTear();
        else {
          s.mode = 'recoil';
          emit();
        }
        return;
      }
      if (s.moved < CLICK_SLOP_PX) this.quickRip();
    },

    pointerCancel() {
      if (!s.pressed) return;
      s.pressed = false;
      if (s.mode === 'dragging') {
        s.mode = 'recoil';
        emit();
      }
    },

    /** Click / double-click / Enter / Space. */
    quickRip() {
      if (s.mode === 'tearing' || s.mode === 'opened') return false;
      beginTear();
      return true;
    },

    /** Advance animations. */
    update(dtMs) {
      const dt = Math.max(0, Number.isFinite(dtMs) ? dtMs : 0);
      if (s.mode === 'tearing') {
        s.progress = Math.min(1, s.progress + dt / RIP_DURATION_MS);
        if (s.progress >= 1) finish();
        else emit();
      } else if (s.mode === 'recoil') {
        s.progress = Math.max(0, s.progress - dt / RECOIL_DURATION_MS);
        if (s.progress <= 0) s.mode = 'idle';
        emit();
      }
      return s.progress;
    },

    reset() {
      s.progress = 0;
      s.mode = 'idle';
      s.pressed = false;
      s.started = false;
      s.completed = false;
      emit();
    },
  };
}

// ---------------------------------------------------------------------------
// Artwork
// ---------------------------------------------------------------------------

/** Serrated (crimped) outline of the foil pack. */
function bodyPath(ctx) {
  const tooth = 3;
  const depth = 4;
  ctx.beginPath();
  ctx.moveTo(0, depth);
  for (let x = 0; x < PACK_W; x += tooth * 2) {
    ctx.lineTo(x + tooth, 0);
    ctx.lineTo(Math.min(PACK_W, x + tooth * 2), depth);
  }
  ctx.lineTo(PACK_W, PACK_H - depth);
  for (let x = PACK_W; x > 0; x -= tooth * 2) {
    ctx.lineTo(x - tooth, PACK_H);
    ctx.lineTo(Math.max(0, x - tooth * 2), PACK_H - depth);
  }
  ctx.closePath();
}

function fitFont(ctx, text, weight, startPx, family, maxW) {
  let px = startPx;
  ctx.font = `${weight} ${px}px ${family}`;
  const w = ctx.measureText ? ctx.measureText(text).width : 0;
  if (w > maxW && w > 0) {
    px = Math.max(8, Math.floor((startPx * maxW) / w));
    ctx.font = `${weight} ${px}px ${family}`;
  }
  return px;
}

const SANS = '"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans CJK SC",system-ui,sans-serif';
const SYMBOLS = '"Apple Symbols","Segoe UI Symbol","Noto Sans Symbols2","Noto Sans CJK SC",serif';

function addStops(grad, stops) {
  let last = 0;
  for (const [o, c] of stops) {
    const off = Math.min(1, Math.max(last, o));
    grad.addColorStop(off, c);
    last = off;
  }
  return grad;
}

function paintPack(ctx, pack, o) {
  const sky = Array.isArray(pack?.sky) && pack.sky.length >= 3 ? pack.sky : ['#1a1a4e', '#4b2f8f', '#7b5bd6'];
  const accent = pack?.accent ?? '#ffffff';
  const phase = o.glowPhase;
  const tilt = o.tilt;

  ctx.save();
  bodyPath(ctx);
  ctx.clip();

  // foil base
  const base = ctx.createLinearGradient(0, 0, PACK_W * 0.35, PACK_H);
  addStops(base, [[0, sky[0]], [0.55, sky[1]], [1, sky[2]]]);
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, PACK_W, PACK_H);

  // nebula blobs
  const nr = rng(hashString(`${pack?.id}-neb`));
  for (let i = 0; i < 3; i++) {
    const x = 30 + nr() * 160 + tilt.x * 4;
    const y = 80 + nr() * 170 + tilt.y * 4;
    const r = 60 + nr() * 50;
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    addStops(g, [[0, hexToRgba(i % 2 ? accent : sky[2], 0.32)], [1, hexToRgba(sky[1], 0)]]);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, PACK_W, PACK_H);
  }

  // diagonal foil hatching
  ctx.strokeStyle = 'rgba(255,255,255,0.045)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let d = -PACK_H; d < PACK_W; d += 9) {
    ctx.moveTo(d, 0);
    ctx.lineTo(d + PACK_H * 0.6, PACK_H);
  }
  ctx.stroke();

  // pixel starfield (parallax with tilt)
  const sr = rng(hashString(`${pack?.id}-stars`));
  for (let i = 0; i < 70; i++) {
    const sx = sr() * PACK_W;
    const sy = sr() * PACK_H;
    const depth = 0.4 + sr() * 1.2;
    const ph = sr();
    const big = sr() < 0.18;
    const tw = 0.35 + 0.65 * Math.abs(Math.sin((phase + ph) * Math.PI * 2));
    ctx.fillStyle = hexToRgba(big ? accent : '#ffffff', tw);
    const x = Math.round(sx + tilt.x * 3 * depth);
    const y = Math.round(sy + tilt.y * 3 * depth);
    ctx.fillRect(x, y, big ? 2 : 1, big ? 2 : 1);
    if (big && tw > 0.8) {
      ctx.fillRect(x - 1, y, 1, 2);
      ctx.fillRect(x + 2, y, 1, 2);
      ctx.fillRect(x, y - 1, 2, 1);
      ctx.fillRect(x, y + 2, 2, 1);
    }
  }

  // seal strip
  const seal = ctx.createLinearGradient(0, 0, 0, TEAR_Y);
  addStops(seal, [[0, 'rgba(255,255,255,0.28)'], [0.45, 'rgba(255,255,255,0.08)'], [1, 'rgba(0,0,0,0.28)']]);
  ctx.fillStyle = seal;
  ctx.fillRect(0, 0, PACK_W, TEAR_Y);
  ctx.fillStyle = 'rgba(0,0,0,0.35)';
  ctx.fillRect(0, TEAR_Y, PACK_W, 1);
  ctx.fillStyle = 'rgba(255,255,255,0.35)';
  ctx.fillRect(0, TEAR_Y + 1, PACK_W, 1);

  // dashed tear guide + hint
  if (o.hintAlpha > 0) {
    ctx.save();
    ctx.globalAlpha = o.hintAlpha;
    ctx.setLineDash && ctx.setLineDash([4, 3]);
    ctx.strokeStyle = 'rgba(255,255,255,0.7)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(10, TEAR_Y - 0.5);
    ctx.lineTo(PACK_W - 10, TEAR_Y - 0.5);
    ctx.stroke();
    ctx.setLineDash && ctx.setLineDash([]);
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `700 10px ${SANS}`;
    ctx.fillText('▶  向右拖动撕开  ▶', PACK_W / 2 + Math.round(Math.sin(phase * Math.PI * 2) * 2), TEAR_Y - 13);
    ctx.restore();
  }

  // emblem medallion
  const cx = PACK_W / 2;
  const cy = 142;
  const halo = ctx.createRadialGradient(cx, cy, 8, cx, cy, 78);
  addStops(halo, [[0, hexToRgba(accent, 0.55)], [1, hexToRgba(accent, 0)]]);
  ctx.fillStyle = halo;
  ctx.fillRect(0, cy - 80, PACK_W, 160);
  ctx.beginPath();
  ctx.arc(cx, cy, 46, 0, Math.PI * 2);
  const medal = ctx.createLinearGradient(cx - 46, cy - 46, cx + 46, cy + 46);
  addStops(medal, [[0, 'rgba(255,255,255,0.35)'], [0.5, 'rgba(255,255,255,0.08)'], [1, 'rgba(0,0,0,0.3)']]);
  ctx.fillStyle = medal;
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = hexToRgba(accent, 0.95);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx, cy, 39, 0, Math.PI * 2);
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(255,255,255,0.35)';
  ctx.stroke();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `700 50px ${SYMBOLS}`;
  ctx.shadowColor = hexToRgba(accent, 0.9);
  ctx.shadowBlur = 12;
  ctx.fillStyle = '#ffffff';
  ctx.fillText(pack?.emblem ?? '★', cx, cy + 2);
  ctx.shadowBlur = 0;
  ctx.shadowColor = 'transparent';

  // title
  const title = String(pack?.name ?? '卡包');
  fitFont(ctx, title, 900, 26, SANS, PACK_W - 34);
  ctx.lineJoin = 'round';
  ctx.lineWidth = 5;
  ctx.strokeStyle = 'rgba(10,6,28,0.85)';
  ctx.strokeText(title, cx, 222);
  const tg = ctx.createLinearGradient(0, 208, 0, 236);
  addStops(tg, [[0, '#ffffff'], [1, accent]]);
  ctx.fillStyle = tg;
  ctx.fillText(title, cx, 222);

  // subtitle
  const sub = String(pack?.subtitle ?? '');
  if (sub) {
    fitFont(ctx, sub, 600, 11, SANS, PACK_W - 30);
    ctx.fillStyle = 'rgba(255,255,255,0.88)';
    ctx.fillText(sub, cx, 246);
  }

  // tier chips (dim = cannot drop from this pack)
  const tiers = packTiers(pack);
  const cw = 32;
  const gap = 4;
  const total = tiers.length * cw + (tiers.length - 1) * gap;
  let x0 = Math.round((PACK_W - total) / 2);
  ctx.font = `800 10px ${SANS}`;
  for (const t of tiers) {
    ctx.save();
    ctx.globalAlpha = t.active ? 1 : 0.28;
    const g = ctx.createLinearGradient(x0, 262, x0, 278);
    addStops(g, [[0, t.colors[0]], [1, t.colors[1]]]);
    ctx.fillStyle = g;
    ctx.fillRect(x0 + 1, 262, cw - 2, 16);
    ctx.fillRect(x0, 263, cw, 14);
    ctx.fillStyle = 'rgba(255,255,255,0.45)';
    ctx.fillRect(x0 + 1, 262, cw - 2, 1);
    ctx.fillStyle = t.active ? '#1a1030' : 'rgba(255,255,255,0.9)';
    ctx.fillText(t.key, x0 + cw / 2, 270.5);
    ctx.restore();
    x0 += cw + gap;
  }

  // card count line
  const cMin = Number.isFinite(Number(pack?.cardsMin)) && Number(pack.cardsMin) >= 1 ? Math.floor(Number(pack.cardsMin)) : 5;
  const cMax = Number.isFinite(Number(pack?.cardsMax)) && Number(pack.cardsMax) >= cMin ? Math.floor(Number(pack.cardsMax)) : cMin;
  const countLine = cMin === cMax
    ? `每包 ${cMin} 张卡片 · ${cMin} ${cMin === 1 ? 'CARD' : 'CARDS'}`
    : `每包 ${cMin}-${cMax} 张卡片 · ${cMin}-${cMax} CARDS`;
  ctx.font = `700 9px ${SANS}`;
  ctx.fillStyle = 'rgba(255,255,255,0.75)';
  ctx.fillText(countLine, cx, 293);

  // owned-count badge
  if (o.count != null && o.count > 0) {
    const bx = PACK_W - 26;
    const by = TEAR_Y + 28;
    const bg = ctx.createLinearGradient(bx, by - 15, bx, by + 15);
    addStops(bg, [[0, '#ff6b81'], [1, '#c4122f']]);
    ctx.beginPath();
    ctx.arc(bx, by, 15, 0, Math.PI * 2);
    ctx.fillStyle = bg;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.font = `900 ${o.count > 9 ? 11 : 13}px ${SANS}`;
    ctx.fillText(`×${o.count}`, bx, by + 1);
  }

  // crimped edges: vertical ridges top + bottom
  for (const [y0, h] of [[0, 14], [PACK_H - 14, 14]]) {
    const cg = ctx.createLinearGradient(0, y0, 0, y0 + h);
    const top = y0 === 0;
    addStops(cg, [[0, top ? 'rgba(255,255,255,0.5)' : 'rgba(0,0,0,0.25)'], [1, top ? 'rgba(0,0,0,0.25)' : 'rgba(255,255,255,0.5)']]);
    ctx.fillStyle = cg;
    ctx.fillRect(0, y0, PACK_W, h);
    for (let x = 0; x < PACK_W; x += 3) {
      ctx.fillStyle = (x / 3) % 2 === 0 ? 'rgba(255,255,255,0.28)' : 'rgba(0,0,0,0.3)';
      ctx.fillRect(x, y0, 1, h);
    }
  }

  // metallic diagonal specular sheen (reacts to tilt)
  const pos = Math.min(1.1, Math.max(-0.1, 0.5 + tilt.x * 0.45 + Math.sin(phase * Math.PI * 2) * 0.1 - tilt.y * 0.1));
  const sheen = ctx.createLinearGradient(0, 0, PACK_W, PACK_H * 0.75);
  addStops(sheen, [
    [0, 'rgba(255,255,255,0)'],
    [pos - 0.2, 'rgba(255,255,255,0)'],
    [pos - 0.04, 'rgba(255,255,255,0.22)'],
    [pos, 'rgba(255,255,255,0.5)'],
    [pos + 0.04, 'rgba(255,255,255,0.22)'],
    [pos + 0.2, 'rgba(255,255,255,0)'],
    [1, 'rgba(255,255,255,0)'],
  ]);
  ctx.fillStyle = sheen;
  ctx.fillRect(0, 0, PACK_W, PACK_H);
  if (HOLO_PACKS.has(pack?.id)) {
    const holo = ctx.createLinearGradient(0, 0, PACK_W, PACK_H * 0.75);
    const p2 = Math.min(1, Math.max(0, pos + 0.12));
    addStops(holo, [
      [0, 'rgba(255,0,128,0)'],
      [p2 - 0.2, 'rgba(255,0,128,0)'],
      [p2 - 0.1, 'rgba(255,200,0,0.16)'],
      [p2, 'rgba(0,255,160,0.16)'],
      [p2 + 0.1, 'rgba(60,140,255,0.16)'],
      [p2 + 0.2, 'rgba(255,0,200,0)'],
      [1, 'rgba(255,0,200,0)'],
    ]);
    ctx.fillStyle = holo;
    ctx.fillRect(0, 0, PACK_W, PACK_H);
  }
  ctx.restore();

  // outline
  ctx.save();
  bodyPath(ctx);
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = 'rgba(255,255,255,0.55)';
  ctx.stroke();
  ctx.restore();
}

function paintLightAndMotes(ctx, pack, geo, phase) {
  const { tearX, glow, progress } = geo;
  if (tearX <= 0) return;
  const accent = pack?.accent ?? '#ffffff';
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  // gap glow
  const gg = ctx.createLinearGradient(0, TEAR_Y - 16, 0, TEAR_Y + 3);
  addStops(gg, [[0, hexToRgba(accent, 0)], [0.7, `rgba(255,244,200,${0.7 * glow})`], [1, `rgba(255,255,255,${0.95 * glow})`]]);
  ctx.fillStyle = gg;
  ctx.fillRect(0, TEAR_Y - 16, tearX, 19);
  // light rays pouring from the slit
  const rr = rng(hashString(`${pack?.id}-rays`));
  const rays = 9;
  for (let i = 0; i < rays; i++) {
    const rx = rr() * tearX;
    const spread = 6 + rr() * 14;
    const len = 30 + rr() * 60 + Math.sin((phase + i / rays) * Math.PI * 2) * 8;
    const g = ctx.createLinearGradient(0, TEAR_Y, 0, TEAR_Y - len);
    addStops(g, [[0, `rgba(255,248,220,${0.3 * glow})`], [1, 'rgba(255,248,220,0)']]);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.moveTo(rx - 1.5, TEAR_Y);
    ctx.lineTo(rx + 1.5, TEAR_Y);
    ctx.lineTo(rx + spread, TEAR_Y - len);
    ctx.lineTo(rx - spread, TEAR_Y - len);
    ctx.closePath();
    ctx.fill();
  }
  // motes
  const mr = rng(hashString(`${pack?.id}-motes`));
  for (let i = 0; i < 18; i++) {
    const mx = mr() * tearX;
    const speed = 0.5 + mr();
    const life = (phase * speed * 3 + mr()) % 1;
    const my = TEAR_Y - life * (30 + progress * 40);
    ctx.fillStyle = `rgba(255,${230 + Math.floor(mr() * 25)},170,${(1 - life) * glow})`;
    const s = mr() < 0.3 ? 2 : 1;
    ctx.fillRect(Math.round(mx), Math.round(my), s, s);
  }
  ctx.restore();
}

/**
 * Draw the foil pack onto `canvas`.
 * opts: { tearProgress = 0, glowPhase = 0, tilt = {x,y} in -1..1, count, scale }
 */
export function drawPackArtwork(canvas, packDef, opts = {}) {
  if (!canvas || typeof canvas.getContext !== 'function') return;
  const { tearProgress = 0, glowPhase = 0, tilt, count = null } = opts;
  const scale = Math.max(1, opts.scale ?? 2);
  const w = PACK_W * scale;
  const h = PACK_H * scale;
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.clearRect(0, 0, PACK_W, PACK_H);

  const geo = tearGeometry(tearProgress);
  const o = {
    glowPhase: ((glowPhase % 1) + 1) % 1,
    tilt: { x: Math.max(-1, Math.min(1, tilt?.x ?? 0)), y: Math.max(-1, Math.min(1, tilt?.y ?? 0)) },
    count,
    hintAlpha: 1 - geo.progress,
  };

  if (geo.tearX <= 0) {
    paintPack(ctx, packDef, o);
    return;
  }

  // lower body
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, TEAR_Y, PACK_W, PACK_H - TEAR_Y);
  ctx.clip();
  paintPack(ctx, packDef, { ...o, hintAlpha: 0 });
  ctx.restore();

  // untouched right part of the seal strip
  if (geo.tearX < PACK_W) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(geo.tearX, 0, PACK_W - geo.tearX, TEAR_Y);
    ctx.clip();
    paintPack(ctx, packDef, { ...o, hintAlpha: 0 });
    ctx.restore();
  }

  // light + motes in the opening (behind the lifted flap)
  paintLightAndMotes(ctx, packDef, geo, o.glowPhase);

  // lifted, rotating flap hinged at the tear head
  ctx.save();
  ctx.translate(geo.tearX, TEAR_Y);
  ctx.rotate(geo.flapAngle);
  ctx.translate(-geo.tearX, -TEAR_Y - geo.flapLift);
  ctx.beginPath();
  ctx.rect(0, 0, geo.tearX, TEAR_Y);
  ctx.clip();
  paintPack(ctx, packDef, { ...o, hintAlpha: 0 });
  ctx.restore();

  // jagged torn fibre edge on the lower body
  ctx.save();
  ctx.fillStyle = 'rgba(255,255,255,0.92)';
  const jr = rng(hashString(`${packDef?.id}-tear`));
  for (let x = 0; x < geo.tearX; x += 3) {
    const jh = 1 + Math.floor(jr() * 3);
    ctx.fillRect(x, TEAR_Y, 2, jh);
  }
  ctx.restore();
}

// ---------------------------------------------------------------------------
// DOM interaction
// ---------------------------------------------------------------------------

/**
 * Wire drag-to-rip / click / keyboard activation onto a pack.
 *
 * @param {HTMLElement} containerEl focusable wrapper (receives key + tilt events)
 * @param {HTMLCanvasElement} canvas pack canvas (drawn via drawPackArtwork)
 * @param {object} packDef packs.json entry
 * @param {() => void} onRipComplete called exactly once when the pack finishes opening
 * @param {{count?: number, onProgress?: Function, onRipStart?: Function}} [options]
 * @returns {() => void} destroy (also has `.reset()` to re-arm the pack)
 */
export function bindPackInteraction(containerEl, canvas, packDef, onRipComplete, options = {}) {
  const noop = () => {};
  noop.reset = noop;
  if (!containerEl || !canvas || typeof canvas.addEventListener !== 'function') return noop;

  const win = typeof window !== 'undefined' ? window : null;
  const raf = (win && win.requestAnimationFrame) ? win.requestAnimationFrame.bind(win) : (fn) => setTimeout(() => fn(Date.now()), 16);
  const caf = (win && win.cancelAnimationFrame) ? win.cancelAnimationFrame.bind(win) : clearTimeout;
  const reduced = (() => {
    try {
      return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch {
      return false;
    }
  })();

  let destroyed = false;
  let rafId = null;
  let lastT = 0;
  let lastDraw = 0;
  let glowPhase = 0;
  let tilt = { x: 0, y: 0 };
  let hovering = false;
  let inView = true;
  let observer = null;

  const ctrl = createRipController({
    onStart: () => options.onRipStart && options.onRipStart(),
    onChange: (p) => options.onProgress && options.onProgress(p),
    onComplete: () => {
      draw();
      if (typeof onRipComplete === 'function') onRipComplete();
    },
  });

  function draw() {
    drawPackArtwork(canvas, packDef, { tearProgress: ctrl.progress, glowPhase, tilt, count: options.count });
  }

  function needsLoop() {
    return !destroyed && (ctrl.mode === 'tearing' || ctrl.mode === 'recoil' || ctrl.mode === 'dragging' || ((hovering || !reduced) && inView && !ctrl.isOpen));
  }

  function frame(now) {
    rafId = null;
    if (destroyed) return;
    const dt = lastT ? Math.min(64, now - lastT) : 16;
    lastT = now;
    const animating = ctrl.mode === 'tearing' || ctrl.mode === 'recoil';
    if (animating) ctrl.update(dt);
    const idleOnly = !animating && ctrl.mode !== 'dragging';
    // idle shimmer is throttled; active animation runs every frame
    if (!idleOnly || now - lastDraw > 70) {
      if (!reduced || !idleOnly) glowPhase = (now / 3600) % 1;
      lastDraw = now;
      draw();
    }
    if (needsLoop()) schedule();
    else lastT = 0;
  }

  function schedule() {
    if (rafId == null && !destroyed) rafId = raf(frame);
  }

  const localX = (e) => e.clientX - canvas.getBoundingClientRect().left;
  const localY = (e) => {
    const r = canvas.getBoundingClientRect();
    return r.height > 0 ? ((e.clientY - r.top) / r.height) * PACK_H : 0;
  };

  function updateTilt(e) {
    const r = canvas.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return;
    tilt = {
      x: Math.max(-1, Math.min(1, ((e.clientX - r.left) / r.width) * 2 - 1)),
      y: Math.max(-1, Math.min(1, ((e.clientY - r.top) / r.height) * 2 - 1)),
    };
  }

  const onPointerDown = (e) => {
    if (destroyed || (e.button != null && e.button > 0)) return;
    updateTilt(e);
    if (ctrl.pointerDown(localX(e), localY(e))) {
      try {
        canvas.setPointerCapture && canvas.setPointerCapture(e.pointerId);
      } catch {
        /* synthetic pointer ids can't be captured */
      }
      schedule();
    }
  };
  const onPointerMove = (e) => {
    if (destroyed) return;
    hovering = true;
    updateTilt(e);
    const r = canvas.getBoundingClientRect();
    ctrl.pointerMove(localX(e), r.width);
    schedule();
  };
  const onPointerUp = (e) => {
    if (destroyed) return;
    try {
      canvas.releasePointerCapture && canvas.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    ctrl.pointerUp();
    schedule();
  };
  const onPointerCancel = () => {
    ctrl.pointerCancel();
    schedule();
  };
  const onPointerLeave = () => {
    hovering = false;
    if (ctrl.mode === 'idle') {
      tilt = { x: 0, y: 0 };
      schedule();
    }
  };
  const onKeyDown = (e) => {
    if (destroyed) return;
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
      e.preventDefault();
      if (ctrl.quickRip()) schedule();
    }
  };
  // assistive-tech / synthetic activation (detail === 0 means no real pointer click)
  const onClick = (e) => {
    if (destroyed) return;
    if (e.detail === 0 && ctrl.quickRip()) schedule();
  };
  const onDblClick = () => {
    if (!destroyed && ctrl.quickRip()) schedule();
  };
  const onDragStart = (e) => e.preventDefault();

  const prevTouch = canvas.style ? canvas.style.touchAction : '';
  if (canvas.style) canvas.style.touchAction = 'pan-y';
  const attrs = [];
  const setAttr = (el, k, v) => {
    if (el.hasAttribute && !el.hasAttribute(k)) {
      el.setAttribute(k, v);
      attrs.push([el, k]);
    }
  };
  setAttr(containerEl, 'tabindex', '0');
  setAttr(containerEl, 'role', 'button');
  setAttr(containerEl, 'aria-label', `拆开${packDef?.name ?? '卡包'}（点击、按 Enter/空格，或向右拖动封口）`);

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerCancel);
  canvas.addEventListener('pointerleave', onPointerLeave);
  canvas.addEventListener('dblclick', onDblClick);
  canvas.addEventListener('dragstart', onDragStart);
  containerEl.addEventListener('keydown', onKeyDown);
  containerEl.addEventListener('click', onClick);

  if (typeof IntersectionObserver !== 'undefined') {
    observer = new IntersectionObserver((entries) => {
      inView = entries.some((e) => e.isIntersecting);
      if (inView) schedule();
    });
    observer.observe(canvas);
  }

  draw();
  schedule();

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (rafId != null) caf(rafId);
    rafId = null;
    canvas.removeEventListener('pointerdown', onPointerDown);
    canvas.removeEventListener('pointermove', onPointerMove);
    canvas.removeEventListener('pointerup', onPointerUp);
    canvas.removeEventListener('pointercancel', onPointerCancel);
    canvas.removeEventListener('pointerleave', onPointerLeave);
    canvas.removeEventListener('dblclick', onDblClick);
    canvas.removeEventListener('dragstart', onDragStart);
    containerEl.removeEventListener('keydown', onKeyDown);
    containerEl.removeEventListener('click', onClick);
    if (observer) observer.disconnect();
    observer = null;
    if (canvas.style) canvas.style.touchAction = prevTouch;
    for (const [el, k] of attrs) el.removeAttribute(k);
  }
  destroy.reset = () => {
    if (destroyed) return;
    ctrl.reset();
    draw();
    schedule();
  };
  return destroy;
}
