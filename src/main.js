// App bootstrapper: loads data, owns game state, HUD, tab routing, toasts,
// level-up chest modal and shared-card deep links.
import {
  loadState,
  saveState,
  decodeShareCode,
  isUnlockAllCheatCode,
  isStardustCheatCode,
  CHEAT_STARDUST_AMOUNT,
  STORAGE_KEY,
} from './engine/storage.js';
import { openLevelChest, EXP_CELLS } from './engine/progression.js';
import { soundEngine } from './render/sound.js';
import { drawPackArtwork } from './render/pack3d.js';
import { openCardModal, openModal, closeModal, showToast, unmountCards } from './ui/cardView.js';
import { mountHomeView } from './ui/homeView.js';
import { mountBinderView } from './ui/binderView.js';
import { mountMarketView } from './ui/marketView.js';

const TABS = {
  home: mountHomeView,
  binder: mountBinderView,
  market: mountMarketView,
};

const $ = (id) => document.getElementById(id);

function h(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

function safeStorage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function showBootError(title, lines) {
  const box = $('boot-error');
  if (!box) return;
  box.replaceChildren();
  box.append(h('strong', null, title));
  for (const l of lines) {
    const p = h('p');
    if (typeof l === 'string') p.textContent = l;
    else p.append(l);
    box.append(p);
  }
  box.hidden = false;
}

function codeEl(text) {
  return h('code', null, text);
}

async function loadJson(path) {
  const res = await fetch(path, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`${path} → HTTP ${res.status}`);
  return res.json();
}

async function loadData() {
  const [roster, scenes, packFile] = await Promise.all([
    loadJson('./data/roster.json'),
    loadJson('./data/scenes.json'),
    loadJson('./data/packs.json'),
  ]);
  return {
    roster,
    rosterById: new Map(roster.map((c) => [c.id, c])),
    scenes,
    sceneById: new Map(scenes.map((s) => [s.id, s])),
    packs: packFile.packs,
    packById: new Map(packFile.packs.map((p) => [p.id, p])),
    trophies: packFile.trophies,
    rarities: packFile.rarities,
  };
}

function readSharedCodeFromUrl() {
  try {
    const url = new URL(location.href);
    const q = url.searchParams.get('card');
    if (q) return { code: q, source: 'query' };
    const hash = url.hash.replace(/^#\/?/, '');
    const hp = new URLSearchParams(hash.startsWith('?') ? hash.slice(1) : hash);
    const hc = hp.get('card');
    if (hc) return { code: hc, source: 'hash' };
  } catch {
    /* ignore malformed URLs */
  }
  return null;
}

function clearSharedCodeFromUrl() {
  try {
    const url = new URL(location.href);
    url.searchParams.delete('card');
    if (/card=/.test(url.hash)) url.hash = '';
    history.replaceState(null, '', url.pathname + url.search + url.hash);
  } catch {
    /* ignore */
  }
}

async function boot() {
  if (location.protocol === 'file:') {
    showBootError('无法通过 file:// 直接打开', [
      '浏览器会阻止本地页面读取模块与数据文件。请在 acg-cards 目录运行静态服务器：',
      codeEl('python3 -m http.server 8000'),
      '然后访问 http://localhost:8000/',
    ]);
    return;
  }

  let data;
  try {
    data = await loadData();
  } catch (err) {
    showBootError('数据加载失败', [
      `无法读取 data/*.json（${err.message}）。`,
      '请确认在 acg-cards 目录下通过静态服务器访问，例如：',
      codeEl('python3 -m http.server 8000'),
    ]);
    return;
  }
  $('boot-loading')?.remove();

  const storage = safeStorage();
  let state = loadState(storage);

  const viewRoot = $('view');
  let currentTab = null;
  let currentView = null;

  const BACKUP_KEY = `${STORAGE_KEY}-backup`;

  function hasCollectionBackup() {
    try {
      return Boolean(storage?.getItem?.(BACKUP_KEY));
    } catch {
      return false;
    }
  }

  function unlockAllCollection() {
    try {
      if (storage && !storage.getItem(BACKUP_KEY)) {
        storage.setItem(BACKUP_KEY, JSON.stringify(state));
      }
    } catch {
      /* ignore backup errors */
    }
    const now = Date.now();
    const collection = { ...state.collection };
    for (const card of data.roster) {
      if (!collection[card.id]) {
        collection[card.id] = { count: 1, obtainedAt: now };
      }
    }
    ctx.setState({ ...state, collection });
    showToast(`已解锁全部 ${data.roster.length} 张图鉴卡片（已自动备份原存档）`, { kind: 'info' });
  }

  function restoreCollectionBackup() {
    try {
      const raw = storage?.getItem?.(BACKUP_KEY);
      if (!raw) return false;
      storage.setItem(STORAGE_KEY, raw);
      storage.removeItem(BACKUP_KEY);
      state = loadState(storage);
      updateHud();
      currentView?.update?.();
      showToast('已恢复解锁前的原存档', { kind: 'info' });
      return true;
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------- context
  const ctx = {
    data,
    sound: soundEngine,
    getState: () => state,
    setState(next) {
      state = next;
      saveState(storage, state);
      updateHud();
      currentView?.update?.();
    },
    hasCollectionBackup,
    unlockAllCollection,
    restoreCollectionBackup,
    toast: showToast,
    navigate: (tab) => switchTab(tab),
    openCard(card) {
      openCardModal(card, {
        scene: data.sceneById.get(card.scene),
        entry: state.collection[card.id],
        onToast: showToast,
      });
    },
    openSharedCode(code) {
      if (isUnlockAllCheatCode(code)) {
        soundEngine.unlock?.();
        soundEngine.playTrophy?.();
        unlockAllCollection();
        switchTab('binder');
        return true;
      }
      if (isStardustCheatCode(code)) {
        soundEngine.unlock?.();
        soundEngine.playCoin?.();
        const next = {
          ...state,
          stardust: state.stardust + CHEAT_STARDUST_AMOUNT,
          stats: {
            ...state.stats,
            stardustEarned: (state.stats?.stardustEarned ?? 0) + CHEAT_STARDUST_AMOUNT,
          },
        };
        ctx.setState(next);
        showToast(`💰 作弊码生效：星尘 +${CHEAT_STARDUST_AMOUNT.toLocaleString('zh-CN')}`, { kind: 'success' });
        return true;
      }
      const decoded = decodeShareCode(code);
      if (!decoded) {
        showToast('分享码无效或已损坏，请检查后重试', { kind: 'error' });
        return false;
      }
      const card = data.rosterById.get(decoded.id);
      if (!card) {
        showToast('这张卡不在当前卡池中', { kind: 'error' });
        return false;
      }
      openCardModal(card, {
        scene: data.sceneById.get(card.scene),
        shared: { count: decoded.count, obtainedAt: decoded.obtainedAt },
        onToast: showToast,
      });
      return true;
    },
  };

  // -------------------------------------------------------------------- HUD
  const hud = {
    level: $('hud-level'),
    exp: $('hud-exp'),
    expText: $('hud-exp-text'),
    chest: $('hud-chest'),
    stardust: $('hud-stardust'),
    collection: $('hud-collection'),
    mute: $('hud-mute'),
  };
  const expCells = [];
  for (let i = 0; i < EXP_CELLS; i++) {
    const c = h('span', 'exp-cell');
    hud.exp.append(c);
    expCells.push(c);
  }
  let prevStardust = state.stardust;

  function bump(el) {
    el.classList.remove('bump');
    void el.offsetWidth;
    el.classList.add('bump');
  }

  function updateHud() {
    hud.level.textContent = `Lv.${state.level}`;
    expCells.forEach((c, i) => c.classList.toggle('is-on', i < state.exp));
    hud.expText.textContent = `${state.exp}/${EXP_CELLS}`;
    hud.exp.setAttribute('aria-label', `经验 ${state.exp} / ${EXP_CELLS}`);
    hud.chest.hidden = !(state.chests > 0);
    hud.chest.replaceChildren('🎁 ', h('span', 'chest-label', '升级宝箱 '), `×${state.chests}`);
    hud.chest.setAttribute('aria-label', `升级宝箱 ×${state.chests}，点击开启`);
    hud.stardust.textContent = String(state.stardust);
    if (state.stardust !== prevStardust) bump(hud.stardust.parentElement);
    prevStardust = state.stardust;
    const owned = data.roster.filter((c) => state.collection[c.id]).length;
    hud.collection.textContent = `${owned}/${data.roster.length}`;
    const muted = soundEngine.isMuted();
    hud.mute.textContent = muted ? '🔇' : '🔊';
    hud.mute.setAttribute('aria-pressed', String(muted));
    hud.mute.setAttribute('aria-label', muted ? '取消静音' : '静音');
    hud.mute.title = muted ? '音效已静音' : '音效已开启';
  }

  hud.mute.addEventListener('click', () => {
    soundEngine.toggleMuted();
    if (!soundEngine.isMuted()) {
      soundEngine.unlock();
      soundEngine.playClick();
    }
    updateHud();
  });
  document.addEventListener('pointerdown', () => soundEngine.unlock(), { once: true });

  // ---------------------------------------------------------- chest dialog
  function openChestFlow() {
    if (!(state.chests > 0)) return;
    const result = openLevelChest(state);
    if (!result.rewardPackId) return;
    const pack = data.packById.get(result.rewardPackId);
    ctx.setState(result.state);
    soundEngine.unlock();
    soundEngine.playChest();

    const tierLabel = { blue: '蓝色宝箱', purple: '紫色宝箱', gold: '黄金宝箱' }[result.tier] ?? '宝箱';
    const wrap = h('div', `chest-modal tier-${result.tier}`);
    wrap.append(h('div', 'chest-icon', '🎁'), h('h2', null, `${tierLabel}开启！`), h('p', 'chest-sub', '获得卡包，已放入托盘'));
    const art = h('canvas', 'chest-pack');
    if (pack) drawPackArtwork(art, pack, { scale: 1 });
    wrap.append(art, h('strong', 'chest-pack-name', pack?.name ?? result.rewardPackId));
    const row = h('div', 'confirm-actions');
    const ok = h('button', 'btn btn-primary', '收下');
    const go = h('button', 'btn btn-gold', '去开包');
    ok.type = go.type = 'button';
    row.append(ok, go);
    if (state.chests > 0) {
      const more = h('button', 'btn btn-ghost', `再开一个（剩 ${state.chests}）`);
      more.type = 'button';
      more.addEventListener('click', () => {
        closeModal();
        openChestFlow();
      });
      row.prepend(more);
    }
    wrap.append(row);
    const modal = openModal(wrap, { label: '升级宝箱', className: 'modal-small modal-chest' });
    ok.addEventListener('click', () => modal.close());
    go.addEventListener('click', () => {
      modal.close();
      switchTab('home');
    });
    ok.focus();
  }
  hud.chest.addEventListener('click', openChestFlow);

  // ------------------------------------------------------------------- tabs
  const tabButtons = [...document.querySelectorAll('[data-tab]')];
  function switchTab(tab, { force = false } = {}) {
    if (!TABS[tab]) return;
    if (tab === currentTab && !force) return;
    closeModal();
    if (currentView) {
      currentView.destroy();
      currentView = null;
    }
    unmountCards(viewRoot);
    currentTab = tab;
    tabButtons.forEach((b) => {
      const on = b.dataset.tab === tab;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
    });
    viewRoot.dataset.view = tab;
    viewRoot.setAttribute('aria-labelledby', `tab-${tab}`);
    currentView = TABS[tab](viewRoot, ctx);
    window.scrollTo({ top: 0 });
  }
  for (const b of tabButtons) {
    b.addEventListener('click', () => {
      soundEngine.playClick();
      switchTab(b.dataset.tab);
    });
    b.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      const i = tabButtons.indexOf(b);
      const next = tabButtons[(i + (e.key === 'ArrowRight' ? 1 : tabButtons.length - 1)) % tabButtons.length];
      next.focus();
      switchTab(next.dataset.tab);
    });
  }

  // ------------------------------------------------------------------- go
  const urlParams = new URLSearchParams(location.search);
  const wantUnlockAll = urlParams.get('unlockAll') === '1';
  const wantRestoreSave = urlParams.get('restoreSave') === '1';
  if (wantRestoreSave) {
    restoreCollectionBackup();
  } else if (wantUnlockAll) {
    unlockAllCollection();
  }
  if (wantUnlockAll || wantRestoreSave) {
    try {
      const cleanUrl = new URL(location.href);
      cleanUrl.searchParams.delete('unlockAll');
      cleanUrl.searchParams.delete('restoreSave');
      history.replaceState(null, '', cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
    } catch {
      /* ignore */
    }
  }

  updateHud();
  switchTab(wantUnlockAll ? 'binder' : 'home');

  const shared = readSharedCodeFromUrl();
  if (shared) {
    ctx.openSharedCode(shared.code);
    clearSharedCodeFromUrl();
  }
}

boot().catch((err) => {
  console.error(err);
  showBootError('启动失败', [String(err?.message ?? err)]);
});
