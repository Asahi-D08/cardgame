// Binder tab: 48-card collector album with filters, search, locked silhouettes.
import {
  createCardElement,
  unmountCards,
  RARITY_KEYS,
  FACTION_LABELS,
  FACTION_ORDER,
} from './cardView.js';

// Filters persist across tab switches within a session.
const filters = { rarity: 'ALL', faction: 'ALL', owned: 'ALL', query: '' };

function h(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

/**
 * @param {HTMLElement} container
 * @param {object} ctx app context
 * @returns {{update: () => void, destroy: () => void}}
 */
export function mountBinderView(container, ctx) {
  const { data } = ctx;
  let destroyed = false;
  let searchTimer = null;

  const root = h('section', 'binder-view');

  // ---- banner
  const banner = h('div', 'binder-banner');
  const bannerMain = h('div', 'banner-main');
  const bannerCount = h('h2', 'banner-count');
  const bannerBar = h('div', 'progress');
  const bannerFill = h('div', 'progress-fill');
  bannerBar.append(bannerFill);
  bannerMain.append(bannerCount, bannerBar);
  const chipRow = h('div', 'banner-chips');
  banner.append(bannerMain, chipRow);

  // ---- filters
  const bar = h('div', 'filter-bar');

  const rarityTabs = h('div', 'seg rarity-tabs');
  rarityTabs.setAttribute('role', 'tablist');
  rarityTabs.setAttribute('aria-label', '稀有度筛选');
  const rarityOpts = [['ALL', '全部'], ...[...RARITY_KEYS].reverse().map((k) => [k, k])];
  const rarityBtns = new Map();
  for (const [key, label] of rarityOpts) {
    const b = h('button', `seg-btn${key !== 'ALL' ? ` seg-${key}` : ''}`, label);
    b.type = 'button';
    b.setAttribute('role', 'tab');
    b.addEventListener('click', () => {
      filters.rarity = key;
      syncFilterUi();
      renderGrid();
    });
    rarityBtns.set(key, b);
    rarityTabs.append(b);
  }

  const factionSel = h('select', 'select');
  factionSel.setAttribute('aria-label', '阵营筛选');
  factionSel.append(new Option('全部阵营', 'ALL'));
  for (const f of FACTION_ORDER) factionSel.append(new Option(FACTION_LABELS[f], f));
  factionSel.addEventListener('change', () => {
    filters.faction = factionSel.value;
    renderGrid();
  });

  const ownedSeg = h('div', 'seg owned-seg');
  ownedSeg.setAttribute('aria-label', '拥有状态');
  const ownedBtns = new Map();
  for (const [key, label] of [['ALL', '全部'], ['OWNED', '已拥有'], ['LOCKED', '未解锁']]) {
    const b = h('button', 'seg-btn', label);
    b.type = 'button';
    b.addEventListener('click', () => {
      filters.owned = key;
      syncFilterUi();
      renderGrid();
    });
    ownedBtns.set(key, b);
    ownedSeg.append(b);
  }

  const search = h('input', 'search');
  search.type = 'search';
  search.placeholder = '搜索角色 / 英文名 / 作品';
  search.setAttribute('aria-label', '搜索角色');
  search.autocomplete = 'off';
  search.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      filters.query = search.value.trim();
      renderGrid();
    }, 120);
  });

  bar.append(rarityTabs, factionSel, ownedSeg, search);

  const resultInfo = h('p', 'result-info');
  const grid = h('div', 'card-grid');
  const moreWrap = h('div', 'binder-more');
  root.append(banner, bar, resultInfo, grid, moreWrap);
  container.replaceChildren(root);

  const PAGE_SIZE = 60;
  let visibleLimit = PAGE_SIZE;

  function syncFilterUi() {
    rarityBtns.forEach((b, k) => {
      const on = k === filters.rarity;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-selected', String(on));
    });
    ownedBtns.forEach((b, k) => {
      const on = k === filters.owned;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', String(on));
    });
    factionSel.value = filters.faction;
    if (search.value.trim() !== filters.query) search.value = filters.query;
  }

  function renderBanner() {
    const state = ctx.getState();
    const total = data.roster.length;
    const owned = data.roster.filter((c) => state.collection[c.id]).length;
    bannerCount.textContent = `已收集 ${owned} / ${total}`;
    bannerFill.style.width = `${total ? (owned / total) * 100 : 0}%`;
    chipRow.replaceChildren();
    for (const key of [...RARITY_KEYS].reverse()) {
      const all = data.roster.filter((c) => c.rarity === key);
      const have = all.filter((c) => state.collection[c.id]).length;
      const chip = h('span', `count-chip chip-${key}${have === all.length && all.length ? ' is-full' : ''}`);
      chip.append(h('b', null, key), document.createTextNode(` ${have}/${all.length}`));
      chipRow.append(chip);
    }
  }

  function lockedHint(card) {
    const fp = data.packs.find((p) => p.faction === card.faction);
    const parts = [fp?.name, '全图鉴基础包'].filter(Boolean);
    return `来源：${parts.join(' / ')}`;
  }

  function matches(card, owned) {
    if (filters.rarity !== 'ALL' && card.rarity !== filters.rarity) return false;
    if (filters.faction !== 'ALL' && card.faction !== filters.faction) return false;
    if (filters.owned === 'OWNED' && !owned) return false;
    if (filters.owned === 'LOCKED' && owned) return false;
    const q = filters.query.toLowerCase();
    if (q) {
      const hay = `${card.name} ${card.enName} ${card.work}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  function renderGrid(resetPage = true) {
    if (destroyed) return;
    if (resetPage) visibleLimit = PAGE_SIZE;
    const state = ctx.getState();
    unmountCards(grid);
    grid.replaceChildren();
    moreWrap.replaceChildren();
    const matched = [];
    for (const card of data.roster) {
      const entry = state.collection[card.id];
      if (!matches(card, Boolean(entry))) continue;
      matched.push({ card, entry });
    }
    const slice = matched.slice(0, visibleLimit);
    const frag = document.createDocumentFragment();
    for (const { card, entry } of slice) {
      const scene = data.sceneById.get(card.scene) ?? { id: card.scene };
      const cell = h('div', 'grid-cell');
      const { el } = entry
        ? createCardElement(card, { scene, entry, size: 'normal', onClick: () => ctx.openCard(card) })
        : createCardElement(card, {
          scene,
          locked: true,
          hint: lockedHint(card),
          size: 'normal',
          onClick: () => ctx.toast(`🔒 #${String(card.serial).padStart(4, '0')} 尚未解锁 · ${lockedHint(card)}`, { kind: 'info' }),
        });
      cell.append(el);
      frag.append(cell);
    }
    grid.append(frag);
    resultInfo.textContent = matched.length
      ? `显示 ${slice.length} / ${matched.length} 张（总池 ${data.roster.length} 张）`
      : '';
    if (slice.length < matched.length) {
      const left = matched.length - slice.length;
      const btn = h('button', 'btn btn-ghost', `加载更多（剩余 ${left} 张）`);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        visibleLimit += PAGE_SIZE;
        renderGrid(false);
      });
      moreWrap.append(btn);
    }
    if (!matched.length) {
      const empty = h('div', 'grid-empty');
      empty.append(h('div', 'empty-icon', '🔍'), h('p', null, '没有符合条件的卡片，换个筛选试试？'));
      const reset = h('button', 'btn btn-ghost', '清除筛选');
      reset.type = 'button';
      reset.addEventListener('click', () => {
        Object.assign(filters, { rarity: 'ALL', faction: 'ALL', owned: 'ALL', query: '' });
        syncFilterUi();
        renderGrid(true);
      });
      empty.append(reset);
      grid.append(empty);
    }
  }

  syncFilterUi();
  renderBanner();
  renderGrid();

  return {
    update() {
      if (destroyed) return;
      renderBanner();
      renderGrid();
    },
    destroy() {
      destroyed = true;
      clearTimeout(searchTimer);
      unmountCards(grid);
      grid.replaceChildren();
    },
  };
}
