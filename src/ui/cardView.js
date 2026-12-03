// Reusable physical collector card + card detail modal + PNG export + toasts.
//
// createCardElement() builds a printed card (rarity material, live 96x64
// diorama, tilt/foil sheen). Every card registers its teardown in a WeakMap, so
// views just call unmountCards(container) before clearing it.
import { mountDiorama, renderDioramaSnapshot, DIORAMA_W, DIORAMA_H } from '../render/diorama.js';
import { encodeShareCode } from '../engine/storage.js';
import { formatSerial } from '../engine/progression.js';

export const RARITY_KEYS = ['N', 'R', 'SR', 'SSR', 'UR'];

export const RARITY_LABELS = { N: '普通', R: '稀有', SR: '超稀有', SSR: '传说', UR: '殿堂' };

export const FACTION_LABELS = {
  key: 'Key',
  typemoon: 'Type-Moon',
  yuzusoft: '柚子社',
  classic_gal: '经典Gal',
  anime: '经典动画',
};
export const FACTION_ORDER = ['key', 'typemoon', 'yuzusoft', 'classic_gal', 'anime'];

export const FONT_STACK = '"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans SC","Source Han Sans SC",sans-serif';

/** Printed-card material per rarity (shared by DOM card CSS colours and PNG export). */
export const RARITY_THEME = {
  N: { accent: '#64748b', frame: ['#e2e8f0', '#94a3b8'], paper: '#fdfbf7', ink: '#1e293b' },
  R: { accent: '#2563eb', frame: ['#93c5fd', '#1d4ed8'], paper: '#f8fbff', ink: '#14233f' },
  SR: { accent: '#7c3aed', frame: ['#ddd6fe', '#6d28d9'], paper: '#fbf8ff', ink: '#2a1850' },
  SSR: { accent: '#d97706', frame: ['#fde047', '#b45309'], paper: '#fffbee', ink: '#3b2606' },
  UR: { accent: '#db2777', frame: ['#ff7ad1', '#59d8ff'], paper: '#fffafd', ink: '#2c1240' },
};

export const factionLabel = (f) => FACTION_LABELS[f] ?? f ?? '';

const teardowns = new WeakMap();

function h(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

/** Destroy a card element created by createCardElement (idempotent). */
export function destroyCard(el) {
  const fn = teardowns.get(el);
  if (fn) {
    teardowns.delete(el);
    fn();
  }
}

/** Destroy every card inside `root` (call before clearing/re-rendering it). */
export function unmountCards(root) {
  if (!root) return;
  if (root.classList?.contains('pcard')) destroyCard(root);
  root.querySelectorAll?.('.pcard').forEach(destroyCard);
}

function bindTilt(el) {
  const maxTilt = 14;
  let raf = 0;
  let pending = null;
  const apply = () => {
    raf = 0;
    if (!pending) return;
    const { px, py } = pending;
    el.style.setProperty('--rx', `${((0.5 - py) * 2 * maxTilt).toFixed(2)}deg`);
    el.style.setProperty('--ry', `${((px - 0.5) * 2 * maxTilt).toFixed(2)}deg`);
    el.style.setProperty('--mx', `${(px * 100).toFixed(1)}%`);
    el.style.setProperty('--my', `${(py * 100).toFixed(1)}%`);
    el.style.setProperty('--glare', '1');
  };
  const onMove = (e) => {
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return;
    pending = {
      px: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
      py: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)),
    };
    if (!raf) raf = requestAnimationFrame(apply);
  };
  const reset = () => {
    pending = null;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    el.style.setProperty('--rx', '0deg');
    el.style.setProperty('--ry', '0deg');
    el.style.setProperty('--mx', '50%');
    el.style.setProperty('--my', '40%');
    el.style.setProperty('--glare', '0');
  };
  el.addEventListener('pointermove', onMove);
  el.addEventListener('pointerleave', reset);
  el.addEventListener('pointercancel', reset);
  reset();
  return () => {
    el.removeEventListener('pointermove', onMove);
    el.removeEventListener('pointerleave', reset);
    el.removeEventListener('pointercancel', reset);
    if (raf) cancelAnimationFrame(raf);
  };
}

/**
 * Build a printed collector card.
 * @param {object} card roster entry
 * @param {object} opts
 *   scene      scenes.json entry for the diorama window (required for art)
 *   entry      collection entry { count, obtainedAt } (shows xN pill when count > 1)
 *   locked     render the mystery silhouette card
 *   hint       text shown on locked cards (source pack)
 *   size       'mini' | 'normal' | 'large'
 *   tilt       enable pointer tilt (default true)
 *   animated   animate the diorama (default true)
 *   onClick    makes the card a button
 *   count      override owned count pill
 * @returns {{el: HTMLElement, destroy: () => void}}
 */
export function createCardElement(card, opts = {}) {
  const { scene, entry, locked = false, hint = '', size = 'normal', tilt = true, animated = true, onClick } = opts;
  const rarity = RARITY_KEYS.includes(card.rarity) ? card.rarity : 'N';
  const count = opts.count ?? entry?.count ?? 0;

  const root = h('article', `pcard r-${rarity} size-${size}${locked ? ' is-locked' : ''}`);
  root.dataset.id = card.id;
  root.dataset.rarity = rarity;

  const tiltEl = h('div', 'pcard-tilt');
  const frame = h('div', 'pcard-frame');
  const face = h('div', 'pcard-face');

  const head = h('header', 'pcard-head');
  head.append(h('span', `rarity-chip chip-${rarity}`, rarity), h('span', 'pcard-serial', formatSerial(card.serial)));

  const win = h('div', 'pcard-window');
  const canvas = h('canvas', 'pcard-canvas');
  canvas.width = DIORAMA_W;
  canvas.height = DIORAMA_H;
  canvas.setAttribute('aria-label', locked ? '未解锁角色剪影' : `${card.name} 像素场景`);
  canvas.setAttribute('role', 'img');
  win.append(canvas);
  if (!locked && card.placeholder) win.append(h('span', 'pcard-placeholder', '占位图'));
  if (!locked && Number.isFinite(card.score)) win.append(h('span', 'pcard-score', `人气 ${card.score}`));
  if (locked) win.append(h('span', 'pcard-lock', '？'));

  face.append(head, win);

  if (locked) {
    face.append(h('h3', 'pcard-name', '???'), h('p', 'pcard-work', hint || '尚未解锁'));
  } else {
    face.append(h('h3', 'pcard-name', card.name), h('p', 'pcard-en', card.enName));
    const work = h('p', 'pcard-work');
    work.append(h('span', 'pcard-work-title', card.work), document.createTextNode(` · ${card.year}`));
    face.append(work);

    const meta = h('div', 'pcard-meta');
    meta.append(h('span', `faction-badge f-${card.faction}`, factionLabel(card.faction)));
    for (const t of card.traits ?? []) {
      meta.append(h('span', `trait-chip tier-${t.tier}`, t.label));
    }
    face.append(meta, h('p', 'pcard-quote', `「${card.quote}」`));
  }

  if (count > 1 && !locked) face.append(h('span', 'pcard-count', `×${count}`));
  if (opts.isNew) face.append(h('span', 'pcard-new', 'NEW!'));

  frame.append(face);
  const glare = h('div', 'pcard-glare');
  glare.setAttribute('aria-hidden', 'true');
  const sparkles = h('div', 'pcard-sparkles');
  sparkles.setAttribute('aria-hidden', 'true');
  if (!locked && (rarity === 'UR' || rarity === 'SSR')) {
    const n = rarity === 'UR' ? 9 : 5;
    for (let i = 0; i < n; i++) {
      const s = h('i');
      s.style.setProperty('--x', `${8 + ((i * 37) % 84)}%`);
      s.style.setProperty('--y', `${6 + ((i * 53) % 86)}%`);
      s.style.setProperty('--d', `${(i * 0.43).toFixed(2)}s`);
      sparkles.append(s);
    }
  }
  tiltEl.append(frame, glare, sparkles);
  root.append(tiltEl);

  const cleanups = [];
  cleanups.push(mountDiorama(canvas, card, scene ?? { id: card.scene }, { animated, locked }));
  if (tilt) cleanups.push(bindTilt(root));

  if (typeof onClick === 'function') {
    root.tabIndex = 0;
    root.setAttribute('role', 'button');
    root.setAttribute('aria-label', locked ? `未解锁 ${formatSerial(card.serial)}` : `查看 ${card.name}`);
    const click = (e) => onClick(card, e);
    const key = (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        onClick(card, e);
      }
    };
    root.addEventListener('click', click);
    root.addEventListener('keydown', key);
    cleanups.push(() => {
      root.removeEventListener('click', click);
      root.removeEventListener('keydown', key);
    });
  }

  const destroy = () => {
    teardowns.delete(root);
    while (cleanups.length) {
      try {
        cleanups.pop()();
      } catch {
        /* ignore */
      }
    }
  };
  teardowns.set(root, destroy);
  return { el: root, destroy };
}

// --------------------------------------------------------------------- toasts

export function showToast(message, opts = {}) {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const { kind = 'info', duration = 2800 } = typeof opts === 'string' ? { kind: opts } : opts;
  const t = h('div', `toast toast-${kind}`, message);
  t.setAttribute('role', 'status');
  root.append(t);
  while (root.children.length > 4) root.firstChild.remove();
  setTimeout(() => {
    t.classList.add('is-leaving');
    setTimeout(() => t.remove(), 260);
  }, duration);
}

// --------------------------------------------------------------------- modals

let activeModal = null;

export function closeModal() {
  if (activeModal) activeModal.close();
}

export function isModalOpen() {
  return Boolean(activeModal);
}

/**
 * Generic modal shell. `content` is appended inside a dialog box.
 * @returns {{close: () => void, box: HTMLElement}}
 */
export function openModal(content, { label = '对话框', className = '', onClose } = {}) {
  closeModal();
  const root = document.getElementById('modal-root') ?? document.body;
  const previouslyFocused = document.activeElement;
  const backdrop = h('div', 'modal-backdrop');
  const box = h('div', `modal-box ${className}`.trim());
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  box.setAttribute('aria-label', label);
  box.tabIndex = -1;
  const closeBtn = h('button', 'modal-close', '✕');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', '关闭');
  box.append(closeBtn, content);
  backdrop.append(box);
  root.append(backdrop);
  document.body.classList.add('modal-open');

  let closed = false;
  const modal = {
    box,
    close() {
      if (closed) return;
      closed = true;
      if (activeModal === modal) activeModal = null;
      document.removeEventListener('keydown', onKey, true);
      unmountCards(backdrop);
      backdrop.remove();
      if (!activeModal) document.body.classList.remove('modal-open');
      if (typeof onClose === 'function') onClose();
      if (previouslyFocused && typeof previouslyFocused.focus === 'function' && document.contains(previouslyFocused)) {
        previouslyFocused.focus({ preventScroll: true });
      }
    },
  };
  const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
  function onKey(e) {
    if (e.key === 'Escape') {
      e.stopPropagation();
      modal.close();
      return;
    }
    if (e.key === 'Tab') {
      const nodes = [...box.querySelectorAll(FOCUSABLE)].filter((el) => !el.hidden && el.offsetParent !== null);
      if (nodes.length === 0) {
        e.preventDefault();
        box.focus({ preventScroll: true });
        return;
      }
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (e.shiftKey) {
        if (document.activeElement === first || !box.contains(document.activeElement)) {
          e.preventDefault();
          last.focus({ preventScroll: true });
        }
      } else if (document.activeElement === last || !box.contains(document.activeElement)) {
        e.preventDefault();
        first.focus({ preventScroll: true });
      }
    }
  }
  document.addEventListener('keydown', onKey, true);
  closeBtn.addEventListener('click', () => modal.close());
  backdrop.addEventListener('pointerdown', (e) => {
    if (e.target === backdrop) modal.close();
  });
  activeModal = modal;
  box.focus({ preventScroll: true });
  return modal;
}

/** Promise-based confirm dialog (custom, styled). */
export function confirmDialog(message, { title = '请确认', confirmText = '确定', cancelText = '取消', danger = false } = {}) {
  return new Promise((resolve) => {
    const wrap = h('div', 'confirm');
    wrap.append(h('h2', 'confirm-title', title), h('p', 'confirm-text', message));
    const row = h('div', 'confirm-actions');
    const no = h('button', 'btn btn-ghost', cancelText);
    const yes = h('button', `btn ${danger ? 'btn-danger' : 'btn-primary'}`, confirmText);
    no.type = yes.type = 'button';
    row.append(no, yes);
    wrap.append(row);
    let decided = false;
    const done = (v) => {
      if (decided) return;
      decided = true;
      resolve(v);
      modal.close();
    };
    const modal = openModal(wrap, { label: title, className: 'modal-small', onClose: () => done(false) });
    no.addEventListener('click', () => done(false));
    yes.addEventListener('click', () => done(true));
    no.focus();
  });
}

// ------------------------------------------------------------------ clipboard

export async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to legacy path */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ PNG export

function roundRectPath(ctx, x, y, w, hgt, r) {
  const rr = Math.min(r, w / 2, hgt / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + hgt, rr);
  ctx.arcTo(x + w, y + hgt, x, y + hgt, rr);
  ctx.arcTo(x, y + hgt, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function wrapLines(ctx, text, maxWidth, maxLines) {
  const lines = [];
  let line = '';
  for (const ch of Array.from(text)) {
    if (ctx.measureText(line + ch).width > maxWidth && line) {
      lines.push(line);
      line = ch;
      if (lines.length === maxLines) break;
    } else {
      line += ch;
    }
  }
  if (lines.length < maxLines && line) lines.push(line);
  if (lines.length === maxLines && Array.from(text).join('') !== lines.join('')) {
    lines[maxLines - 1] = `${lines[maxLines - 1].slice(0, -1)}…`;
  }
  return lines;
}

const EXPORT_W = 800;
const EXPORT_H = 1168;

/** Paint the full printed card onto a fresh canvas (800x1168). */
export async function renderCardCanvas(card, scene, entry) {
  const rarity = RARITY_KEYS.includes(card.rarity) ? card.rarity : 'N';
  const theme = RARITY_THEME[rarity];
  const canvas = document.createElement('canvas');
  canvas.width = EXPORT_W;
  canvas.height = EXPORT_H;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;

  // outer foil frame
  roundRectPath(ctx, 0, 0, EXPORT_W, EXPORT_H, 44);
  ctx.save();
  ctx.clip();
  let g;
  if (rarity === 'UR') {
    g = ctx.createLinearGradient(0, 0, EXPORT_W, EXPORT_H);
    ['#ff5f6d', '#ffc371', '#f9f871', '#7bf0a8', '#59d8ff', '#a78bfa', '#ff7ad1'].forEach((c, i, a) => g.addColorStop(i / (a.length - 1), c));
  } else if (rarity === 'SSR') {
    g = ctx.createLinearGradient(0, 0, EXPORT_W, EXPORT_H);
    [theme.frame[0], '#d97706', '#fef08a', '#b45309', '#fde047'].forEach((c, i, a) => g.addColorStop(i / (a.length - 1), c));
  } else {
    g = ctx.createLinearGradient(0, 0, EXPORT_W, EXPORT_H);
    g.addColorStop(0, theme.frame[0]);
    g.addColorStop(1, theme.frame[1]);
  }
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, EXPORT_W, EXPORT_H);
  ctx.restore();

  // paper
  const inset = 24;
  roundRectPath(ctx, inset, inset, EXPORT_W - inset * 2, EXPORT_H - inset * 2, 26);
  ctx.fillStyle = theme.paper;
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(30,41,59,0.28)';
  ctx.stroke();

  // header: rarity chip + serial
  ctx.textBaseline = 'middle';
  ctx.font = `800 34px ${FONT_STACK}`;
  const chipW = ctx.measureText(rarity).width + 52;
  roundRectPath(ctx, 56, 52, chipW, 54, 27);
  const chipGrad = ctx.createLinearGradient(56, 52, 56 + chipW, 106);
  chipGrad.addColorStop(0, theme.frame[0]);
  chipGrad.addColorStop(1, theme.frame[1]);
  ctx.fillStyle = chipGrad;
  ctx.fill();
  ctx.fillStyle = rarity === 'SSR' ? '#3b2606' : '#fff';
  ctx.textAlign = 'center';
  ctx.fillText(rarity, 56 + chipW / 2, 80);

  ctx.textAlign = 'right';
  ctx.fillStyle = theme.ink;
  ctx.font = `700 32px "SF Mono","Menlo","Courier New",monospace`;
  ctx.fillText(`${formatSerial(card.serial)} / 786`, EXPORT_W - 56, 80);

  // diorama window (672x448 = 96x64 @ 7x, nearest neighbour)
  const winX = (EXPORT_W - 672) / 2;
  const winY = 126;
  const snap = await renderDioramaSnapshot(card, scene ?? { id: card.scene }, { scale: 7, frame: 24 });
  ctx.fillStyle = '#1b1530';
  ctx.fillRect(winX - 8, winY - 8, 688, 464);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(snap, winX, winY, 672, 448);
  ctx.lineWidth = 4;
  ctx.strokeStyle = theme.accent;
  ctx.strokeRect(winX - 8, winY - 8, 688, 464);

  if (Number.isFinite(card.score)) {
    ctx.font = `800 24px ${FONT_STACK}`;
    const label = `人气 ${card.score}`;
    const w = ctx.measureText(label).width + 28;
    roundRectPath(ctx, winX + 672 - w - 12, winY + 12, w, 40, 20);
    ctx.fillStyle = 'rgba(15,10,30,0.72)';
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'center';
    ctx.fillText(label, winX + 672 - w / 2 - 12, winY + 33);
  }

  // typography
  ctx.textAlign = 'center';
  ctx.fillStyle = theme.ink;
  ctx.font = `800 60px ${FONT_STACK}`;
  let nameSize = 60;
  while (ctx.measureText(card.name).width > 680 && nameSize > 34) {
    nameSize -= 2;
    ctx.font = `800 ${nameSize}px ${FONT_STACK}`;
  }
  ctx.fillText(card.name, EXPORT_W / 2, 626);

  ctx.font = `600 28px ${FONT_STACK}`;
  ctx.fillStyle = 'rgba(30,41,59,0.62)';
  ctx.fillText(card.enName ?? '', EXPORT_W / 2, 676);

  ctx.font = `700 30px ${FONT_STACK}`;
  ctx.fillStyle = theme.accent;
  ctx.fillText(`${card.work} · ${card.year}`, EXPORT_W / 2, 724);

  // faction + trait chips
  const chips = [{ text: factionLabel(card.faction), solid: true }, ...(card.traits ?? []).map((t) => ({ text: t.label, solid: false }))];
  ctx.font = `700 24px ${FONT_STACK}`;
  const widths = chips.map((c) => ctx.measureText(c.text).width + 32);
  const gap = 12;
  let x = (EXPORT_W - (widths.reduce((a, b) => a + b, 0) + gap * (chips.length - 1))) / 2;
  chips.forEach((c, i) => {
    roundRectPath(ctx, x, 756, widths[i], 44, 22);
    if (c.solid) {
      ctx.fillStyle = theme.accent;
      ctx.fill();
      ctx.fillStyle = '#fff';
    } else {
      ctx.fillStyle = 'rgba(30,41,59,0.06)';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = theme.accent;
      ctx.stroke();
      ctx.fillStyle = theme.ink;
    }
    ctx.fillText(c.text, x + widths[i] / 2, 779);
    x += widths[i] + gap;
  });

  // quote
  ctx.font = `600 31px ${FONT_STACK}`;
  ctx.fillStyle = theme.ink;
  const lines = wrapLines(ctx, `「${card.quote}」`, 640, 3);
  lines.forEach((ln, i) => ctx.fillText(ln, EXPORT_W / 2, 862 + i * 48));

  // divider + footer
  ctx.fillStyle = 'rgba(30,41,59,0.2)';
  ctx.fillRect(80, 1056, EXPORT_W - 160, 3);
  ctx.textAlign = 'left';
  ctx.font = `700 24px ${FONT_STACK}`;
  ctx.fillStyle = 'rgba(30,41,59,0.6)';
  ctx.fillText('ACG 像素抽卡 · 1 IN 100B', 70, 1100);
  const count = entry?.count ?? 0;
  if (count > 0) {
    ctx.textAlign = 'right';
    ctx.font = `800 30px ${FONT_STACK}`;
    ctx.fillStyle = theme.accent;
    ctx.fillText(`持有 ×${count}`, EXPORT_W - 70, 1100);
  }

  // foil sheen for the top tiers
  if (rarity === 'SSR' || rarity === 'UR' || rarity === 'SR') {
    roundRectPath(ctx, 0, 0, EXPORT_W, EXPORT_H, 44);
    ctx.save();
    ctx.clip();
    const sheen = ctx.createLinearGradient(0, 0, EXPORT_W, EXPORT_H);
    sheen.addColorStop(0, 'rgba(255,255,255,0)');
    sheen.addColorStop(0.42, 'rgba(255,255,255,0)');
    sheen.addColorStop(0.5, rarity === 'UR' ? 'rgba(255,255,255,0.28)' : 'rgba(255,255,255,0.2)');
    sheen.addColorStop(0.58, 'rgba(255,255,255,0)');
    sheen.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = sheen;
    ctx.fillRect(0, 0, EXPORT_W, EXPORT_H);
    ctx.restore();
  }
  return canvas;
}

/** Render the printed card and trigger a PNG download. Resolves to the file name. */
export async function exportCardPng(card, scene, entry) {
  const canvas = await renderCardCanvas(card, scene, entry);
  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/png');
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const fileName = `acg-card-${String(card.serial).padStart(3, '0')}-${card.id}.png`;
  a.href = url;
  a.download = fileName;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  return fileName;
}

// ------------------------------------------------------------ detail modal

/**
 * Card detail inspection modal.
 * @param {object} card roster entry
 * @param {{scene: object, sceneName?: string, entry?: object, shared?: {count:number, obtainedAt:number}, onToast?: Function}} opts
 */
export function openCardModal(card, opts = {}) {
  const { scene, shared = null } = opts;
  const entry = shared ?? opts.entry ?? null;
  const rarity = RARITY_KEYS.includes(card.rarity) ? card.rarity : 'N';

  const wrap = h('div', 'card-detail');
  const stage = h('div', 'card-detail-stage');
  const big = createCardElement(card, { scene, entry, size: 'large', tilt: true });
  stage.append(big.el);

  const info = h('div', 'card-detail-info');
  const title = h('div', 'detail-title');
  title.append(h('span', `rarity-chip chip-${rarity}`, `${rarity} · ${RARITY_LABELS[rarity]}`), h('span', 'pcard-serial', formatSerial(card.serial)));
  info.append(title, h('h2', 'detail-name', card.name), h('p', 'detail-en', card.enName));
  if (shared) {
    info.append(h('p', 'detail-shared', `🎁 来自分享码 · 好友持有 ×${shared.count}`));
  }
  info.append(h('p', 'detail-bio', card.bio));
  info.append(h('blockquote', 'detail-quote', `「${card.quote}」`));

  const facts = h('dl', 'detail-facts');
  const addFact = (k, v) => {
    facts.append(h('dt', null, k), h('dd', null, v));
  };
  addFact('作品', `${card.work}（${card.year}）`);
  addFact('阵营', factionLabel(card.faction));
  addFact('人气分', String(card.score));
  addFact('场景', opts.sceneName ?? scene?.name ?? card.scene);
  if (entry) {
    addFact('持有', `×${entry.count}`);
    if (entry.obtainedAt) addFact(shared ? '获得于' : '首次获得', new Date(entry.obtainedAt).toLocaleDateString('zh-CN'));
  }
  info.append(facts);

  const traits = h('div', 'detail-traits');
  for (const t of card.traits ?? []) traits.append(h('span', `trait-chip tier-${t.tier}`, t.label));
  info.append(traits);

  const code = entry ? encodeShareCode(card.id, entry.count, entry.obtainedAt ?? 0) : '';
  const actions = h('div', 'detail-actions');
  const exportBtn = h('button', 'btn btn-primary', '导出 PNG 实体卡');
  const copyBtn = h('button', 'btn btn-gold', '复制分享码');
  const linkBtn = h('button', 'btn btn-ghost', '复制分享链接');
  exportBtn.type = copyBtn.type = linkBtn.type = 'button';
  actions.append(exportBtn, copyBtn, linkBtn);
  info.append(actions);

  const codeField = h('input', 'share-code-field');
  codeField.readOnly = true;
  codeField.value = code;
  codeField.setAttribute('aria-label', '分享码');
  codeField.addEventListener('focus', () => codeField.select());
  info.append(codeField);

  const toast = opts.onToast ?? showToast;
  exportBtn.addEventListener('click', async () => {
    exportBtn.disabled = true;
    const prev = exportBtn.textContent;
    exportBtn.textContent = '正在印刷…';
    try {
      const name = await exportCardPng(card, scene, entry);
      toast(`已导出 ${name}`, { kind: 'success' });
    } catch (err) {
      toast('导出失败，请重试', { kind: 'error' });
    } finally {
      exportBtn.disabled = false;
      exportBtn.textContent = prev;
    }
  });
  copyBtn.addEventListener('click', async () => {
    const ok = await copyText(code);
    if (ok) toast('分享码已复制，发给好友导入吧！', { kind: 'success' });
    else {
      codeField.focus();
      toast('无法自动复制，请手动复制下方分享码', { kind: 'error' });
    }
  });
  linkBtn.addEventListener('click', async () => {
    const url = new URL(location.href);
    url.hash = '';
    url.searchParams.set('card', code);
    const ok = await copyText(url.toString());
    toast(ok ? '分享链接已复制' : '无法自动复制链接', { kind: ok ? 'success' : 'error' });
  });

  wrap.append(stage, info);
  const modal = openModal(wrap, { label: `${card.name} 卡片详情`, className: `modal-card r-${rarity}` });
  return modal;
}
