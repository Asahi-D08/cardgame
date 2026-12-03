// Home tab: foil pack stage, pack tray, free supply rescue, and the full
// pack-opening ceremony (rip -> deal -> flip one-by-one / flip all -> summary).
import { bindPackInteraction, drawPackArtwork } from '../render/pack3d.js';
import { drawPackCards, formatPackCardCount } from '../engine/rng.js';
import {
  applyOpenedCards,
  claimFreeSupply,
  consumePack,
  DUPLICATE_STARDUST,
} from '../engine/progression.js';
import {
  createCardElement,
  unmountCards,
  isModalOpen,
  RARITY_KEYS,
} from './cardView.js';

/** Reveal session survives tab switches so cards already granted are never lost. */
let pendingSession = null;

/** Drop any in-flight reveal (used when the save is reset). */
export function clearPendingReveal() {
  pendingSession = null;
}

export function formatCountdown(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function h(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

/** Fullscreen SSR gold splash / UR rainbow light-ray burst. */
function showBurst(kind, anchorEl) {
  const root = document.getElementById('fx-root');
  if (!root) return;
  const existing = root.querySelector('.burst');
  if (existing) {
    if (existing.dataset.kind === 'UR' && kind !== 'UR') return;
    existing.remove();
  }
  const r = anchorEl?.getBoundingClientRect?.();
  const cx = r ? r.left + r.width / 2 : window.innerWidth / 2;
  const cy = r ? r.top + r.height / 2 : window.innerHeight / 2;
  const burst = h('div', `burst burst-${kind.toLowerCase()}`);
  burst.dataset.kind = kind;
  burst.style.setProperty('--cx', `${cx}px`);
  burst.style.setProperty('--cy', `${cy}px`);
  burst.setAttribute('aria-hidden', 'true');
  burst.append(h('div', 'burst-flash'));
  if (kind === 'UR') {
    burst.append(h('div', 'burst-rays'), h('div', 'burst-rays burst-rays-2'), h('div', 'burst-ring'), h('div', 'burst-ring burst-ring-2'));
  } else {
    burst.append(h('div', 'burst-splash'), h('div', 'burst-ring'));
    for (let i = 0; i < 12; i++) {
      const d = h('i', 'burst-drop');
      d.style.setProperty('--a', `${i * 30 + (i % 2) * 9}deg`);
      d.style.setProperty('--r', `${120 + ((i * 47) % 160)}px`);
      d.style.setProperty('--s', `${6 + ((i * 5) % 9)}px`);
      burst.append(d);
    }
  }
  root.append(burst);
  setTimeout(() => burst.remove(), kind === 'UR' ? 2800 : 1900);
}

function floatBadge(slot, text, cls) {
  const b = h('span', `float-badge ${cls}`, text);
  slot.append(b);
  setTimeout(() => b.remove(), 1700);
}

/**
 * @param {HTMLElement} container
 * @param {object} ctx app context (see main.js)
 * @returns {{update: () => void, destroy: () => void}}
 */
export function mountHomeView(container, ctx) {
  const { data, sound } = ctx;
  let destroyed = false;
  let phase = pendingSession ? 'reveal' : 'idle';
  let session = pendingSession;
  let ripping = false;
  let selectedPackId = session?.packId ?? null;
  let stageSig = '';
  let destroyPack = null;
  let timer = null;

  const root = h('section', 'home-view');
  const stagePanel = h('div', 'stage-panel');
  const stageEl = h('div', 'stage');
  stagePanel.append(stageEl);

  const tray = h('aside', 'tray-panel');
  const trayTitle = h('div', 'panel-title');
  const trayHeading = h('h2', null, '我的卡包托盘');
  const trayTotal = h('span', 'tray-total');
  trayTitle.append(trayHeading, trayTotal);
  const trayList = h('div', 'tray-list');
  const supplyBox = h('div', 'supply-mini');
  const supplyBtn = h('button', 'btn btn-gold btn-block');
  supplyBtn.type = 'button';
  const supplyNote = h('p', 'supply-note');
  supplyBox.append(supplyBtn, supplyNote);

  const importBox = h('form', 'import-box');
  const importLabel = h('label', 'import-label', '导入分享码');
  const importRow = h('div', 'import-row');
  const importInput = h('input', 'import-input');
  importInput.type = 'text';
  importInput.placeholder = '粘贴 ACG1.… 分享码';
  importInput.autocomplete = 'off';
  importInput.spellcheck = false;
  importInput.id = 'import-code-input';
  importLabel.htmlFor = importInput.id;
  const importBtn = h('button', 'btn btn-ghost', '导入');
  importBtn.type = 'submit';
  importRow.append(importInput, importBtn);
  importBox.append(importLabel, importRow, h('p', 'import-hint', '预览好友分享的卡片，不会写入你的图鉴'));

  tray.append(trayTitle, trayList, supplyBox, importBox);
  root.append(stagePanel, tray);
  container.replaceChildren(root);

  // ------------------------------------------------------------ helpers
  const packsInTray = () => {
    const counts = new Map();
    for (const id of ctx.getState().packs) counts.set(id, (counts.get(id) ?? 0) + 1);
    return data.packs.filter((p) => counts.has(p.id)).map((p) => ({ pack: p, count: counts.get(p.id) }));
  };

  function ensureSelection() {
    const stacks = packsInTray();
    if (!stacks.length) {
      selectedPackId = null;
      return;
    }
    if (!stacks.some((s) => s.pack.id === selectedPackId)) selectedPackId = stacks[0].pack.id;
  }

  const sceneFor = (card) => data.sceneById.get(card.scene) ?? { id: card.scene };

  // ------------------------------------------------------------ tray
  function renderTray() {
    const stacks = packsInTray();
    const total = stacks.reduce((a, s) => a + s.count, 0);
    trayTotal.textContent = `共 ${total} 包`;
    trayList.replaceChildren();
    if (!stacks.length) {
      trayList.append(h('p', 'tray-empty', '托盘空空如也～领取免费补给继续开包吧！'));
    }
    for (const { pack, count } of stacks) {
      const item = h('button', `tray-item${pack.id === selectedPackId ? ' is-selected' : ''}`);
      item.type = 'button';
      item.setAttribute('aria-pressed', String(pack.id === selectedPackId));
      const thumb = h('canvas', 'tray-thumb');
      drawPackArtwork(thumb, pack, { scale: 1 });
      const text = h('span', 'tray-text');
      text.append(h('strong', null, pack.name), h('small', null, pack.subtitle));
      item.append(thumb, text, h('span', 'tray-count', `×${count}`));
      item.addEventListener('click', () => {
        if (ripping || phase !== 'idle' || pack.id === selectedPackId) return;
        selectedPackId = pack.id;
        sound.playClick?.();
        renderTray();
        renderStage(true);
      });
      trayList.append(item);
    }
    updateSupplyUi();
  }

  function updateSupplyUi() {
    const state = ctx.getState();
    const r = claimFreeSupply(state, Date.now());
    if (r.ok) {
      supplyBtn.disabled = false;
      supplyBtn.textContent = state.packs.length === 0 ? '立即领取免费基础包' : '领取免费基础包';
      supplyNote.textContent = state.packs.length === 0 ? '托盘已空，补给站立刻发货' : '补给就绪';
    } else {
      supplyBtn.disabled = true;
      supplyBtn.textContent = `免费补给 ${formatCountdown(r.remainingMs)}`;
      supplyNote.textContent = '每 5 分钟 1 包基础包 · 托盘空了可立即领取';
    }
    const emptyBtn = stageEl.querySelector('.empty-claim');
    if (emptyBtn) emptyBtn.disabled = !r.ok;
  }

  function claimSupply() {
    const r = claimFreeSupply(ctx.getState(), Date.now());
    if (!r.ok) {
      ctx.toast(`补给冷却中，还需 ${formatCountdown(r.remainingMs)}`, { kind: 'info' });
      return;
    }
    sound.unlock?.();
    sound.playCoin?.();
    ctx.setState(r.state);
    ctx.toast('📦 已领取 1 包全图鉴基础包', { kind: 'success' });
  }
  supplyBtn.addEventListener('click', claimSupply);

  importBox.addEventListener('submit', (e) => {
    e.preventDefault();
    const code = importInput.value.trim();
    if (!code) {
      ctx.toast('请先粘贴分享码', { kind: 'error' });
      return;
    }
    if (ctx.openSharedCode(code)) importInput.value = '';
  });

  // ------------------------------------------------------------ stage
  function teardownStage() {
    if (destroyPack) {
      destroyPack();
      destroyPack = null;
    }
    unmountCards(stageEl);
  }

  function renderStage(force = false) {
    const sig = `${phase}|${selectedPackId}|${ctx.getState().packs.join(',')}`;
    if (!force && sig === stageSig) return;
    stageSig = sig;
    teardownStage();
    if (phase === 'reveal') renderReveal();
    else renderIdle();
    updateSupplyUi();
  }

  function renderIdle() {
    stageEl.className = 'stage phase-idle';
    ensureSelection();
    const pack = selectedPackId ? data.packById.get(selectedPackId) : null;
    if (!pack) {
      const empty = h('div', 'empty-stage');
      empty.append(
        h('div', 'empty-icon', '📭'),
        h('h2', null, '卡包托盘空了'),
        h('p', null, '别担心，补给站永远为你备货。'),
      );
      const btn = h('button', 'btn btn-gold btn-xl empty-claim', '立即领取免费基础包');
      btn.type = 'button';
      btn.addEventListener('click', claimSupply);
      empty.append(btn, h('p', 'empty-sub', '也可以前往「补给与成就」用星尘购买更多卡包'));
      stageEl.replaceChildren(empty);
      return;
    }

    const count = ctx.getState().packs.filter((p) => p === pack.id).length;
    const wrap = h('div', 'pack-stage');
    const title = h('div', 'pack-title');
    title.append(h('h2', null, pack.name), h('p', null, pack.subtitle));
    const holder = h('div', 'pack-holder');
    holder.style.setProperty('--pack-accent', pack.accent);
    const canvas = h('canvas', 'pack-canvas');
    holder.append(canvas);
    const hint = h('p', 'pack-hint', '向右拖动撕开封口 · 或点击直接开包');
    const odds = h('div', 'pack-odds');
    pack.weights.forEach((w, i) => {
      if (w > 0) odds.append(h('span', `rarity-chip chip-${RARITY_KEYS[i]}`, RARITY_KEYS[i]));
    });
    const oddsLabel = h('span', 'pack-odds-label', `每包 ${formatPackCardCount(pack)} · 可能出现`);
    odds.prepend(oddsLabel);
    wrap.append(title, holder, hint, odds);
    stageEl.replaceChildren(wrap);

    ripping = false;
    destroyPack = bindPackInteraction(holder, canvas, pack, () => openPack(pack), {
      count,
      onRipStart: () => {
        ripping = true;
        sound.unlock?.();
        sound.playRip?.();
      },
    });
  }

  // ------------------------------------------------------------ opening
  function openPack(pack) {
    if (destroyed) return;
    const state = ctx.getState();
    const consumed = consumePack(state, pack.id);
    if (!consumed.ok) {
      ripping = false;
      renderStage(true);
      renderTray();
      return;
    }
    const cards = drawPackCards(pack, data.roster, state.level);
    if (!cards.length) {
      ripping = false;
      ctx.toast('这个卡包暂时没有可抽取的角色', { kind: 'error' });
      renderStage(true);
      return;
    }
    const applied = applyOpenedCards(consumed.state, cards, data.roster, data.trophies);
    const seen = new Set();
    const isNew = cards.map((c) => {
      const fresh = applied.newIds.includes(c.id) && !seen.has(c.id);
      seen.add(c.id);
      return fresh;
    });
    session = {
      packId: pack.id,
      cards,
      isNew,
      dust: cards.map((c, i) => (isNew[i] ? 0 : DUPLICATE_STARDUST[c.rarity] ?? 0)),
      flipped: cards.map(() => false),
      newCount: isNew.filter(Boolean).length,
      stardust: applied.stardustGained,
      exp: applied.expGained,
      leveledUp: applied.leveledUp,
      level: applied.state.level,
      trophies: applied.unlockedTrophies.map((t) => ({ id: t.id, name: t.name, icon: t.icon, rewardExp: t.rewardExp, rewardPackId: t.rewardPackId })),
      announced: false,
    };
    pendingSession = session;
    phase = 'reveal';
    ripping = false;
    ctx.setState(applied.state); // persists + updates HUD (update() only refreshes tray)
    renderStage(true);
    renderTray();
  }

  // ------------------------------------------------------------ reveal
  let slots = [];
  let controlsEl = null;
  let summaryEl = null;

  function renderReveal() {
    stageEl.className = 'stage phase-reveal';
    const pack = data.packById.get(session.packId);
    const wrap = h('div', 'reveal-stage');
    const head = h('div', 'reveal-head');
    const totalCards = session.cards.length;
    head.append(
      h('h2', null, `${pack?.name ?? '卡包'} · 开出 ${totalCards} 张`),
      h('p', 'reveal-hint', totalCards === 1 ? '点击卡牌翻开 · 也可按 空格 / Enter' : '点击卡牌逐张翻开 · 也可按 空格 / Enter'),
    );
    const row = h('div', `reveal-row count-${Math.min(5, Math.max(1, totalCards))}`);
    slots = [];
    const state = ctx.getState();
    session.cards.forEach((card, i) => {
      const slot = h('div', `reveal-slot rs-${card.rarity}`);
      slot.style.setProperty('--i', String(i));
      slot.tabIndex = 0;
      slot.setAttribute('role', 'button');
      slot.setAttribute('aria-label', `第 ${i + 1} 张卡牌，点击翻开`);
      const flip = h('div', 'flip');
      const back = h('div', 'flip-back');
      if (pack) {
        back.style.setProperty('--sky-a', pack.sky[0]);
        back.style.setProperty('--sky-b', pack.sky[1]);
        back.style.setProperty('--sky-c', pack.sky[2]);
        back.style.setProperty('--accent', pack.accent);
      }
      back.append(h('span', 'back-emblem', pack?.emblem ?? '★'), h('span', 'back-label', 'ACG'));
      if (card.rarity === 'SSR' || card.rarity === 'UR') {
        slot.classList.add(`hint-${card.rarity.toLowerCase()}`);
      }
      const front = h('div', 'flip-front');
      const cv = createCardElement(card, {
        scene: sceneFor(card),
        entry: state.collection[card.id],
        isNew: session.isNew[i],
        size: 'normal',
      });
      front.append(cv.el);
      flip.append(back, front);
      const note = h('div', 'slot-note');
      slot.append(flip, note);
      slot.addEventListener('click', () => {
        if (!session.flipped[i]) flipCard(i);
        else ctx.openCard(card);
      });
      slot.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          if (!session.flipped[i]) flipCard(i);
          else ctx.openCard(card);
        }
      });
      slots.push(slot);
      row.append(slot);
      if (session.flipped[i]) applyFlippedLook(i, false);
    });

    controlsEl = h('div', 'reveal-controls');
    const flipAll = h('button', 'btn btn-primary btn-lg', totalCards === 1 ? '翻开卡片' : '全部翻开');
    flipAll.type = 'button';
    flipAll.addEventListener('click', flipAllCards);
    controlsEl.append(flipAll);

    summaryEl = h('div', 'summary-bar');
    summaryEl.hidden = true;
    wrap.append(head, row, controlsEl, summaryEl);
    stageEl.replaceChildren(wrap);
    updateRevealState();
  }

  function applyFlippedLook(i, animate) {
    const slot = slots[i];
    if (!slot) return;
    const card = session.cards[i];
    slot.classList.add('is-flipped');
    slot.setAttribute('aria-label', `${card.name}，点击查看详情`);
    const note = slot.querySelector('.slot-note');
    if (session.isNew[i]) {
      note.textContent = '+NEW 新解锁';
      note.className = 'slot-note note-new';
      if (animate) floatBadge(slot, '+NEW', 'badge-new');
    } else {
      note.textContent = `重复 · +${session.dust[i]} 星尘`;
      note.className = 'slot-note note-dust';
      if (animate) floatBadge(slot, `+${session.dust[i]} 星尘`, 'badge-dust');
    }
  }

  function flipCard(i) {
    if (!session || session.flipped[i]) return;
    session.flipped[i] = true;
    const card = session.cards[i];
    sound.unlock?.();
    sound.playFlip?.(card.rarity);
    applyFlippedLook(i, true);
    if (card.rarity === 'SSR' || card.rarity === 'UR') showBurst(card.rarity, slots[i]);
    updateRevealState();
  }

  function flipAllCards() {
    if (!session) return;
    const pending = session.flipped.map((f, i) => (f ? -1 : i)).filter((i) => i >= 0);
    // reveal rarest last for drama
    pending.sort((a, b) => RARITY_KEYS.indexOf(session.cards[a].rarity) - RARITY_KEYS.indexOf(session.cards[b].rarity));
    controlsEl?.querySelector('button')?.setAttribute('disabled', 'true');
    pending.forEach((i, n) => setTimeout(() => !destroyed && session && flipCard(i), n * 170));
  }

  function nextUnflipped() {
    return session ? session.flipped.findIndex((f) => !f) : -1;
  }

  function updateRevealState() {
    if (!session || !controlsEl || !summaryEl) return;
    const remaining = session.flipped.filter((f) => !f).length;
    controlsEl.hidden = remaining === 0;
    if (remaining === 0) showSummary();
  }

  function showSummary() {
    summaryEl.hidden = false;
    summaryEl.replaceChildren();
    const stats = h('div', 'summary-stats');
    const addStat = (label, value, cls = '') => {
      const s = h('div', `stat ${cls}`);
      s.append(h('strong', null, value), h('span', null, label));
      stats.append(s);
    };
    addStat('新解锁', `+${session.newCount}`, 'stat-new');
    addStat('获得星尘', `+${session.stardust}`, 'stat-dust');
    addStat('获得经验', `+${session.exp}`, 'stat-exp');
    addStat('当前等级', `Lv.${session.level}`, session.leveledUp ? 'stat-level up' : 'stat-level');
    summaryEl.append(stats);

    if (session.leveledUp > 0) {
      summaryEl.append(h('p', 'summary-line level-line', `🎉 升级了！获得 ${session.leveledUp} 个升级宝箱，点击顶部宝箱开启`));
    }
    if (session.trophies.length) {
      const list = h('ul', 'summary-trophies');
      for (const t of session.trophies) {
        const li = h('li', null, `${t.icon} 解锁奖杯「${t.name}」 +${t.rewardExp ?? 0} EXP${t.rewardPackId ? ` · 奖励卡包 ${data.packById.get(t.rewardPackId)?.name ?? ''}` : ''}`);
        list.append(li);
      }
      summaryEl.append(list);
    }

    const cta = h('div', 'summary-cta');
    const again = h('button', 'btn btn-primary btn-lg', '再开一包');
    const binder = h('button', 'btn btn-ghost btn-lg', '查看图鉴');
    again.type = binder.type = 'button';
    cta.append(again, binder);
    summaryEl.append(cta);
    again.addEventListener('click', () => {
      endSession();
      if (!ctx.getState().packs.length) ctx.toast('托盘已空，领取免费补给继续吧！', { kind: 'info' });
    });
    binder.addEventListener('click', () => {
      endSession();
      ctx.navigate('binder');
    });

    if (!session.announced) {
      session.announced = true;
      if (session.leveledUp > 0) {
        sound.playLevelUp?.();
        ctx.toast(`⬆ 升级！现在是 Lv.${session.level}`, { kind: 'level' });
      }
      for (const t of session.trophies) ctx.toast(`${t.icon} 奖杯解锁：${t.name}`, { kind: 'trophy', duration: 3600 });
    }
    summaryEl.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }

  function endSession() {
    pendingSession = null;
    session = null;
    phase = 'idle';
    ripping = false;
    ensureSelection();
    renderStage(true);
    renderTray();
  }

  // Space / Enter reveals the next face-down card.
  const onKey = (e) => {
    if (destroyed || phase !== 'reveal' || !session) return;
    if (e.key !== ' ' && e.key !== 'Enter') return;
    if (isModalOpen()) return;
    if (e.target?.closest?.('button, input, select, textarea, a, .reveal-slot, .pack-holder')) return;
    const i = nextUnflipped();
    if (i >= 0) {
      e.preventDefault();
      flipCard(i);
    }
  };
  document.addEventListener('keydown', onKey);

  timer = setInterval(updateSupplyUi, 1000);

  // ------------------------------------------------------------ boot
  ensureSelection();
  renderStage(true);
  renderTray();

  return {
    update() {
      if (destroyed) return;
      renderTray();
      if (phase === 'idle' && !ripping) {
        ensureSelection();
        renderStage(false);
      }
    },
    destroy() {
      destroyed = true;
      clearInterval(timer);
      document.removeEventListener('keydown', onKey);
      teardownStage();
      trayList.replaceChildren();
      stageEl.replaceChildren();
    },
  };
}
