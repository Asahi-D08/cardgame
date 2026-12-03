// Market tab: free supply station, rotating shelf, pack odds, 12 trophies, save controls.
import { drawPackArtwork } from '../render/pack3d.js';
import { adjustWeightsForLevel, formatPackCardCount } from '../engine/rng.js';
import {
  buyMarketPack,
  claimFreeSupply,
  createInitialState,
  getMarketShelf,
  MARKET_ROTATION_MS,
  FREE_SUPPLY_COOLDOWN_MS,
} from '../engine/progression.js';
import { confirmDialog, RARITY_KEYS } from './cardView.js';
import { clearPendingReveal, formatCountdown } from './homeView.js';

function h(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

/** Percentage odds per rarity for a pack (absent rarities fold downward, like the engine). */
export function packOdds(pack, roster, level = 1) {
  const pool = pack.faction ? roster.filter((c) => c.faction === pack.faction) : roster;
  const present = RARITY_KEYS.map((k) => pool.some((c) => c.rarity === k));
  const w = adjustWeightsForLevel(pack.weights, level, pack.id === 'base').map((x) => Math.max(0, Number(x) || 0));
  for (let i = w.length - 1; i >= 0; i--) {
    if (present[i] || w[i] === 0) continue;
    let target = -1;
    for (let j = i - 1; j >= 0; j--) if (present[j]) { target = j; break; }
    if (target < 0) for (let j = i + 1; j < w.length; j++) if (present[j]) { target = j; break; }
    if (target >= 0) w[target] += w[i];
    w[i] = 0;
  }
  const total = w.reduce((a, b) => a + b, 0) || 1;
  return w.map((x) => (x / total) * 100);
}

const fmtPct = (p) => (p >= 10 ? p.toFixed(0) : p >= 1 ? p.toFixed(1) : p.toFixed(2)) + '%';

/** { current, target } progress for a trophy. */
export function trophyProgress(trophy, state, roster) {
  const c = trophy.condition ?? {};
  const owned = Object.keys(state.collection);
  switch (c.type) {
    case 'packs_opened':
      return { current: Math.min(state.stats.packsOpened, c.value), target: c.value };
    case 'unique_cards':
      return { current: Math.min(owned.length, c.value), target: c.value };
    case 'first_rarity': {
      const have = roster.some((r) => r.rarity === c.target && state.collection[r.id]);
      return { current: have ? 1 : 0, target: 1 };
    }
    case 'faction_complete': {
      const members = roster.filter((r) => r.faction === c.target);
      const have = members.filter((r) => state.collection[r.id]).length;
      return { current: have, target: members.length };
    }
    default:
      return { current: 0, target: 1 };
  }
}

/**
 * @param {HTMLElement} container
 * @param {object} ctx app context
 * @returns {{update: () => void, destroy: () => void}}
 */
export function mountMarketView(container, ctx) {
  const { data, sound } = ctx;
  let destroyed = false;
  let shelfOffset = 0;
  let shelfSlot = Math.floor(Date.now() / MARKET_ROTATION_MS);
  let timer = null;
  let refs = {};

  const root = h('section', 'market-view');
  container.replaceChildren(root);

  function render() {
    if (destroyed) return;
    const state = ctx.getState();
    root.replaceChildren();
    refs = {};

    // ---------------------------------------------------- supply station + wallet
    const top = h('div', 'market-top');

    const supply = h('div', 'panel supply-station');
    const sHead = h('div', 'panel-title');
    sHead.append(h('h2', null, '📦 免费补给站'), h('span', 'tag', '永不断粮'));
    const sBody = h('div', 'supply-body');
    const sArt = h('canvas', 'supply-art');
    const basePack = data.packById.get('base');
    if (basePack) drawPackArtwork(sArt, basePack, { scale: 1 });
    const sText = h('div', 'supply-text');
    refs.supplyBtn = h('button', 'btn btn-gold btn-lg');
    refs.supplyBtn.type = 'button';
    refs.supplyBtn.addEventListener('click', () => {
      const r = claimFreeSupply(ctx.getState(), Date.now());
      if (!r.ok) {
        ctx.toast(`补给冷却中，还需 ${formatCountdown(r.remainingMs)}`);
        return;
      }
      sound.unlock?.();
      sound.playCoin?.();
      ctx.setState(r.state);
      ctx.toast('📦 已领取 1 包全图鉴基础包', { kind: 'success' });
    });
    refs.supplyNote = h('p', 'supply-note');
    sText.append(
      h('p', 'supply-desc', `每 ${FREE_SUPPLY_COOLDOWN_MS / 60000} 分钟补给 1 包全图鉴基础包；卡包托盘为空时可立即领取。`),
      refs.supplyBtn,
      refs.supplyNote,
    );
    sBody.append(sArt, sText);
    supply.append(sHead, sBody);

    const wallet = h('div', 'panel wallet');
    wallet.append(
      h('h2', null, '⭐ 我的星尘'),
      h('div', 'wallet-amount', String(state.stardust)),
      h('p', 'wallet-note', '重复卡会自动分解为星尘，可在下方货架购买卡包。'),
    );
    const ws = h('div', 'wallet-stats');
    ws.append(
      h('span', null, `已开 ${state.stats.packsOpened} 包`),
      h('span', null, `累计星尘 ${state.stats.stardustEarned}`),
      h('span', null, `托盘 ${state.packs.length} 包`),
    );
    wallet.append(ws);
    top.append(supply, wallet);

    // ---------------------------------------------------- rotating shelf
    const shelfPanel = h('div', 'panel shelf-panel');
    const shHead = h('div', 'panel-title');
    shHead.append(h('h2', null, '🛒 卡包商店 · 限时货架'));
    const shRight = h('div', 'shelf-controls');
    refs.rotate = h('span', 'tag');
    const refresh = h('button', 'btn btn-ghost btn-sm', '手动刷新货架');
    refresh.type = 'button';
    refresh.addEventListener('click', () => {
      shelfOffset += 1;
      sound.playClick?.();
      render();
      ctx.toast('货架已刷新');
    });
    shRight.append(refs.rotate, refresh);
    shHead.append(shRight);
    const shelfGrid = h('div', 'shelf-grid');
    const offers = getMarketShelf(data.packs, Date.now(), shelfOffset);
    for (const pack of offers) {
      const odds = packOdds(pack, data.roster, state.level);
      const card = h('article', 'offer');
      card.style.setProperty('--pack-accent', pack.accent);
      const art = h('canvas', 'offer-art');
      drawPackArtwork(art, pack, { scale: 1 });
      const name = h('h3', null, pack.name);
      const countTag = h('span', 'tag offer-count', `每包 ${formatPackCardCount(pack)}`);
      const sub = h('p', 'offer-sub', pack.subtitle);
      const oddsRow = h('div', 'odds-row');
      RARITY_KEYS.forEach((k, i) => {
        if (odds[i] > 0) {
          const chip = h('span', `odds-chip chip-${k}`);
          chip.append(h('b', null, k), document.createTextNode(` ${fmtPct(odds[i])}`));
          oddsRow.append(chip);
        }
      });
      const afford = state.stardust >= pack.price;
      const buy = h('button', `btn ${afford ? 'btn-primary' : 'btn-ghost'} btn-block`, `购买 · ⭐${pack.price}`);
      buy.type = 'button';
      if (!afford) buy.title = '星尘不足';
      buy.addEventListener('click', () => {
        const r = buyMarketPack(ctx.getState(), pack);
        if (!r.ok) {
          ctx.toast(r.reason === 'insufficient_stardust' ? `星尘不足，还差 ${pack.price - ctx.getState().stardust}` : '无法购买该卡包', { kind: 'error' });
          return;
        }
        sound.playCoin?.();
        ctx.setState(r.state);
        ctx.toast(`已购买 ${pack.name}，已放入托盘`, { kind: 'success' });
      });
      card.append(art, name, countTag, sub, oddsRow, buy);
      shelfGrid.append(card);
    }
    shelfPanel.append(shHead, shelfGrid);

    // ---------------------------------------------------- pack odds encyclopedia
    const oddsPanel = h('div', 'panel odds-panel');
    const oddsHead = h('div', 'panel-title');
    oddsHead.append(h('h2', null, '📖 全部卡包 · 概率一览'));
    oddsPanel.append(oddsHead);
    const note = h('p', 'odds-note', `基础包的 SR 及以上概率随等级提升（当前 ×${(adjustWeightsForLevel([1, 1, 1, 1, 1], state.level, true)[2]).toFixed(2)}）。主题包若无某稀有度会自动顺延到最高档。`);
    const table = h('div', 'odds-table');
    const head = h('div', 'odds-line odds-head');
    head.append(h('span', null, '卡包'), h('span', 'odds-cell', '张数'), ...RARITY_KEYS.map((k) => h('span', `chip-text c-${k}`, k)), h('span', null, '星尘'));
    table.append(head);
    for (const pack of data.packs) {
      const odds = packOdds(pack, data.roster, state.level);
      const line = h('div', 'odds-line');
      const nm = h('span', 'odds-name');
      nm.append(h('i', 'swatch'), document.createTextNode(pack.name));
      nm.firstChild.style.background = `linear-gradient(135deg, ${pack.sky[0]}, ${pack.sky[2]})`;
      line.append(nm, h('span', 'odds-cell', formatPackCardCount(pack)));
      odds.forEach((p, i) => line.append(h('span', `odds-cell${p > 0 ? '' : ' is-zero'}`, p > 0 ? fmtPct(p) : '—')));
      line.append(h('span', 'odds-cell', `⭐${pack.price}`));
      table.append(line);
    }
    oddsPanel.append(note, table);

    // ---------------------------------------------------- trophies
    const tPanel = h('div', 'panel trophy-panel');
    const unlocked = data.trophies.filter((t) => state.trophies.includes(t.id)).length;
    const tHead = h('div', 'panel-title');
    tHead.append(h('h2', null, '🏆 成就奖杯墙'), h('span', 'tag', `${unlocked} / ${data.trophies.length}`));
    const tGrid = h('div', 'trophy-grid');
    for (const t of data.trophies) {
      const done = state.trophies.includes(t.id);
      const p = trophyProgress(t, state, data.roster);
      const pct = p.target ? Math.min(100, (p.current / p.target) * 100) : 0;
      const item = h('article', `trophy${done ? ' is-unlocked' : ''}`);
      const icon = h('div', 'trophy-icon', done ? t.icon : '🔒');
      const body = h('div', 'trophy-body');
      const nameRow = h('div', 'trophy-name');
      nameRow.append(h('strong', null, t.name));
      if (done) nameRow.append(h('span', 'badge-unlocked', '已解锁'));
      const bar = h('div', 'progress progress-sm');
      const fill = h('div', 'progress-fill');
      fill.style.width = `${done ? 100 : pct}%`;
      bar.append(fill);
      const reward = h('p', 'trophy-reward');
      const rp = t.rewardPackId ? data.packById.get(t.rewardPackId) : null;
      reward.textContent = `奖励：+${t.rewardExp ?? 0} EXP${rp ? ` · ${rp.name}` : ''}`;
      body.append(nameRow, h('p', 'trophy-desc', t.desc), bar, h('p', 'trophy-progress', done ? '已完成' : `${p.current} / ${p.target}`), reward);
      item.append(icon, body);
      tGrid.append(item);
    }
    tPanel.append(tHead, tGrid);

    // ---------------------------------------------------- share code import
    const sharePanel = h('div', 'panel share-panel');
    const shareHead = h('div', 'panel-title');
    shareHead.append(h('h2', null, '🔗 导入分享码'));
    const shareDesc = h('p', 'save-text', '输入好友的卡片分享码（如 ACG1.…），立即预览对方抽到的角色实体卡。');
    const shareForm = h('form', 'import-form');
    const shareInput = h('input', 'import-input');
    shareInput.type = 'text';
    shareInput.placeholder = '输入分享码（如 ACG1.…）';
    shareInput.setAttribute('aria-label', '导入分享码');
    const shareBtn = h('button', 'btn btn-primary', '预览卡片');
    shareBtn.type = 'submit';
    shareForm.append(shareInput, shareBtn);
    shareForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const code = shareInput.value.trim();
      if (!code) {
        ctx.toast('请先粘贴好友的分享码', { kind: 'info' });
        shareInput.focus();
        return;
      }
      if (ctx.openSharedCode(code)) shareInput.value = '';
    });
    sharePanel.append(shareHead, shareDesc, shareForm);

    // ---------------------------------------------------- save controls
    const savePanel = h('div', 'panel save-panel');
    const saveHead = h('div', 'panel-title');
    saveHead.append(h('h2', null, '💾 存档管理'));
    const saveText = h('p', 'save-text', '进度自动保存在本机浏览器（localStorage）。重置将清空全部卡片、星尘与成就，且无法恢复。');
    const reset = h('button', 'btn btn-danger', '重置存档…');
    reset.type = 'button';
    reset.addEventListener('click', async () => {
      const ok = await confirmDialog('确定要清空全部进度并重新开始吗？此操作无法撤销。', {
        title: '重置存档',
        confirmText: '确认重置',
        danger: true,
      });
      if (!ok) return;
      clearPendingReveal();
      ctx.setState(createInitialState(Date.now()));
      ctx.toast('存档已重置，欢迎重新开始！', { kind: 'info' });
    });
    savePanel.append(saveHead, saveText, reset);

    root.append(top, shelfPanel, oddsPanel, tPanel, sharePanel, savePanel);
    tick();
  }

  function tick() {
    if (destroyed || !refs.supplyBtn) return;
    const now = Date.now();
    const state = ctx.getState();
    const r = claimFreeSupply(state, now);
    if (r.ok) {
      refs.supplyBtn.disabled = false;
      refs.supplyBtn.textContent = '立即领取';
      refs.supplyNote.textContent = state.packs.length === 0 ? '托盘已空 · 免费基础包即刻发放' : '补给已就绪';
    } else {
      refs.supplyBtn.disabled = true;
      refs.supplyBtn.textContent = `下一包 ${formatCountdown(r.remainingMs)}`;
      refs.supplyNote.textContent = '倒计时结束后可领取';
    }
    const slot = Math.floor(now / MARKET_ROTATION_MS);
    const left = (slot + 1) * MARKET_ROTATION_MS - now;
    if (refs.rotate) refs.rotate.textContent = `下次轮换 ${formatCountdown(left)}`;
    if (slot !== shelfSlot) {
      shelfSlot = slot;
      shelfOffset = 0;
      render();
    }
  }

  render();
  timer = setInterval(tick, 1000);

  return {
    update() {
      if (!destroyed) render();
    },
    destroy() {
      destroyed = true;
      clearInterval(timer);
      root.replaceChildren();
    },
  };
}