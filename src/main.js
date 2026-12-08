// ═══════════════════════════════════════════════════════
// main.js — Rainver 落雨影音 前端逻辑
//   虚拟滚动三视图 / 筛选排序搜索 / 收藏与磁盘根 / 设置 TAB 弹窗
//   外观实时预览 / 自定义快捷键 / 画廊预览 / 配置持久化
// ═══════════════════════════════════════════════════════
import { invoke, convertFileSrc } from './vendor/core.js';
import { getCurrentWindow } from './vendor/window.js';
import { listen } from './vendor/event.js';
import { LogicalSize, LogicalPosition, PhysicalPosition, PhysicalSize } from './vendor/dpi.js';
import { desktopDir, downloadDir, documentDir, pictureDir, audioDir, videoDir } from './vendor/path.js';
import { renderAboutHtml, ABOUT } from './about.js';
import { WebDemuxerPlayer, probeCached, probeResultSync, isMseSupported } from './web-player.js';
import { SubtitleLayer, detectSubtitles, loadSubtitleCues, pickBestSubtitle, setSubtitleConfig } from './subtitles.js';

console.log('[main.js] module loaded successfully');

const win = getCurrentWindow();
const APP_VERSION = ABOUT.version;

// 全局错误捕获：任何未处理异常显示在状态栏，避免静默失败难以排查
window.addEventListener('error', (e) => {
  try { setStatus(`JS错误: ${e.message}（${e.filename?.split('/').pop()}:${e.lineno}）`, true); } catch { /* 忽略 */ }
});

// ─────────── 全局状态 ───────────
const state = {
  cfg: null,           // 后端 AppConfig 镜像
  rootDir: '',
  currentDir: '',
  items: [],
  filtered: [],
  selected: -1,        // 主选中项（信息面板 / 打开预览 / 键盘导航锚点）
  selection: new Set(),// 多选集合（索引）；selected 始终是其中之一
  selVersion: 0,       // 选择变化版本号（渲染签名用，避免每次拼大字符串）
  viewerIndex: -1,
  tabs: [],            // 文件区标签页（每个标签 = 一个目录路径）
  activeTab: 0,
  backStack: [],       // 后退历史：目录路径（'' = 首页）
  progress: {},        // 播放进度：path -> 秒（持久化，续播用）
  thumbCache: new Map(),  // path -> {url, duration, w, h}
  thumbPromises: new Map(), // path -> Promise（并发去重）
  thumbFailed: new Set(),   // 已知取不到缩略图的路径（负缓存，避免反复请求）

  infoCache: new Map(),
  propsCache: new Map(),   // 媒体属性（帧率/编码/码率）探测缓存，供元信息面板复用
  treeState: new Set(),   // 展开的树节点路径
  collectionMode: false,  // 集锦箱模式：文件区显示收藏文件而非目录
  penetrate: null,        // L230：穿透扫描中的目录路径（null = 普通单层浏览）
  galleryVer: 0,          // L236：画廊布局版本（缩略图比例回填后 +1，触发重排）
  pendingReveal: null,    // 跳目录后待选中/滚到的文件路径（集锦箱点击定位）
  systemDark: window.matchMedia('(prefers-color-scheme: dark)').matches,
};



// ─────────── 双栏视图 ───────────
// 两栏使用同一套结构（标签栏 / 滚动区 / 状态栏各一份），$() 按聚焦分栏解析；
// 每个分栏拥有独立的目录、标签页、筛选排序与视图模式记忆。
const PANE_IDS = ['tabBar', 'tabList', 'btnNewTab', 'searchInput', 'searchIcon', 'searchScope', 'searchClear', 'searchHistory', 'searchPager', 'searchFirst', 'searchPrev', 'searchNext', 'searchLast', 'searchPageInput', 'searchPageInfo', 'listHeader', 'scroller', 'content', 'statusBar', 'statCount', 'statPath', 'statSel'];
const paneEls = [new Map(), new Map()];
for (const id of PANE_IDS) {
  const list = document.querySelectorAll(`[id="${id}"]`);
  if (list[0]) paneEls[0].set(id, list[0]);
  if (list[1]) paneEls[1].set(id, list[1]);
}
let activePane = 0;

const $ = (id) => {
  const el = paneEls[activePane].get(id);
  if (el) return el;
  // 动态节点（欢迎页 / 地址输入框等）优先在当前分栏内查找
  const root = document.getElementById(activePane === 0 ? 'paneA' : 'paneB');
  const scoped = root?.querySelector(`[id="${CSS.escape(id)}"]`);
  return scoped || document.getElementById(id);
};
let scroller = $('scroller');
let content = $('content');
const viewerImg = $('viewerImg');


const PANE_STATE_KEYS = ['rootDir', 'currentDir', 'items', 'filtered', 'selected', 'selection', 'selVersion', 'tabs', 'activeTab', 'backStack', 'collectionMode', 'penetrate', 'pendingReveal', 'galleryVer', 'searchMode', 'searchTotal', 'searchReachable', 'searchMs', 'searchOffset', 'searchKey', 'searchPageSize', 'searchReady'];
const PANE_CFG_KEYS = ['viewMode', 'thumbSize', 'galleryThumbSize', 'listThumbSize', 'filterKind', 'sortMode', 'galleryLayout'];
const DUAL_PANE_KEY = 'rainverDualPane';

const dual = {
  enabled: false,
  ready: false,
  busy: false,
  split: 0.5,
  panes: [
    { state: { items: [], filtered: [], selected: -1, selection: new Set(), selVersion: 0, tabs: [], activeTab: 0, backStack: [], currentDir: '', rootDir: '', penetrate: null, collectionMode: false, pendingReveal: null, galleryVer: 0 }, cfg: {}, loaded: true, needsRefresh: false, renderSig: '', renderRef: null },
    { state: { items: [], filtered: [], selected: -1, selection: new Set(), selVersion: 0, tabs: [], activeTab: 0, backStack: [], currentDir: '', rootDir: '', penetrate: null, collectionMode: false, pendingReveal: null, galleryVer: 0 }, cfg: {}, loaded: false, needsRefresh: false, renderSig: '', renderRef: null },
  ],
};

const paneRoot = (i) => document.getElementById(i === 0 ? 'paneA' : 'paneB');
const paneTabSlot = (i) => document.getElementById(i === 0 ? 'paneTabsA' : 'paneTabsB');
const mediaMain = document.getElementById('mediaMain');
const PANE_SPLIT_MIN = 0.2;
const PANE_SPLIT_MAX = 0.8;

/** 设置分栏占比（0.2–0.8），标签行与内容区共用同一个 CSS 变量 */
function setPaneSplit(ratio, persist = true) {
  dual.split = Math.max(PANE_SPLIT_MIN, Math.min(PANE_SPLIT_MAX, ratio));
  mediaMain?.style.setProperty('--pane-split', `${(dual.split * 100).toFixed(2)}%`);
  if (persist) persistDualSoon();
}

// 拖动分栏交界调整占比（标签行与内容区各一个手柄）
let paneSplitDrag = null;
for (const el of [document.getElementById('paneSplitTab'), document.getElementById('paneSplitBody')]) {
  el?.addEventListener('pointerdown', (e) => {
    if (!dual.enabled || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    paneSplitDrag = el;
    document.body.classList.add('pane-resizing');
    el.setPointerCapture?.(e.pointerId);
  });
}
window.addEventListener('pointermove', (e) => {
  if (!paneSplitDrag) return;
  const rect = document.getElementById('paneBodyRow')?.getBoundingClientRect();
  if (!rect || !rect.width) return;
  setPaneSplit((e.clientX - rect.left) / rect.width, false);
});
function endPaneSplitDrag() {
  if (!paneSplitDrag) return;
  paneSplitDrag = null;
  document.body.classList.remove('pane-resizing');
  if (dual.enabled) {
    // 宽度已变化：按新宽度重排当前分栏
    invalidateRender();
    renderVirtual();
  }
  persistDualSoon();
}
window.addEventListener('pointerup', endPaneSplitDrag);
window.addEventListener('pointercancel', endPaneSplitDrag);

/** 初始化两个分栏的记忆槽位（cfg 默认值与当前配置对齐） */
function initPaneRecords() {
  for (let i = 0; i < 2; i++) {
    const p = dual.panes[i];
    for (const k of PANE_CFG_KEYS) if (p.cfg[k] === undefined) p.cfg[k] = state.cfg?.[k];
    if (!(p.state.selection instanceof Set)) p.state.selection = new Set();
    if (!Array.isArray(p.state.items)) p.state.items = [];
    if (!Array.isArray(p.state.filtered)) p.state.filtered = [];
    if (!Array.isArray(p.state.tabs)) p.state.tabs = [];
  }
}

/** 把当前全局状态写回指定分栏的记忆槽 */
function snapshotPane(i = activePane) {
  const p = dual.panes[i];
  for (const k of PANE_STATE_KEYS) p.state[k] = state[k];
  if (state.cfg) for (const k of PANE_CFG_KEYS) p.cfg[k] = state.cfg[k];
  p.renderSig = lastRenderSig;
  p.renderRef = lastFilteredRef;
}

/** 从指定分栏的记忆槽恢复全局状态与 DOM 引用 */
function restorePane(i) {
  const p = dual.panes[i];
  for (const k of PANE_STATE_KEYS) state[k] = p.state[k];
  if (state.cfg) {
    for (const k of PANE_CFG_KEYS) state.cfg[k] = p.cfg[k];
  }
  lastRenderSig = p.renderSig || '';
  lastFilteredRef = p.renderRef || null;
  activePane = i;
  content = paneEls[i].get('content');
  scroller = paneEls[i].get('scroller');
}

/** 复制分栏记忆（关闭双栏时把聚焦栏状态交给左栏） */
function copyPaneRecord(from, to) {
  const a = dual.panes[from];
  const b = dual.panes[to];
  for (const k of PANE_STATE_KEYS) {
    const v = a.state[k];
    b.state[k] = v instanceof Set ? new Set(v) : (Array.isArray(v) ? v.slice() : v);
  }
  b.cfg = { ...a.cfg };
  b.renderSig = a.renderSig;
  b.renderRef = a.renderRef;
  b.loaded = true;
  b.needsRefresh = false;
}

function updatePaneFocusUI(i) {
  document.body.classList.toggle('pane-b-active', i === 1);
  for (let k = 0; k < 2; k++) {
    paneRoot(k)?.classList.toggle('pane-active', k === i);
    paneTabSlot(k)?.classList.toggle('is-active', k === i);
  }
}

/** 暂停非聚焦分栏里的卡片预览，避免后台发声/占用解码 */
function pausePanePreviews(i) {
  paneRoot(i)?.querySelectorAll('video.auto-preview').forEach((v) => v.pause());
}

/** 工具条 / 标签 / 地址栏 / 状态栏全部对齐当前聚焦分栏（不重建列表） */
function refreshPaneChrome() {
  applyListCols();  // 列表列宽（当前分栏的持久化设置）
  syncListHeader(); // 列表表头显隐 / 排序指示
  document.querySelectorAll('.viewBtn').forEach((b) =>
    b.classList.toggle('active', b.dataset.view === (state.cfg?.viewMode ?? 'grid')));
  const zs = $('zoomSlider');
  if (zs) { applyZoomRange(); zs.value = activeThumbSize(); }
  $('btnLayout')?.classList.toggle('hidden', state.cfg?.viewMode !== 'gallery');
  const fk = $('filterKind');
  if (fk) fk.value = state.cfg?.filterKind || 'all';
  const sm = $('sortMode');
  if (sm) sm.value = state.cfg?.sortMode || 'type';
  renderTabs();
  renderBreadcrumb();
  updateStats();
  updateSelStatus();
  showInfo(state.selected);
  syncCollectionModeBtn();
  syncPenetrateButtons();
  updateBackBtn();
  updateQuickDirActive();
  updateTreeDriveHint(state.currentDir);
  revealInTree(state.currentDir).catch(() => {});
}

function syncDualBtn() {
  document.getElementById('btnDual')?.classList.toggle('on', dual.enabled);
}

/** 聚焦分栏切换：保存旧栏记忆 → 恢复新栏记忆 → 刷新共享外框 */
function setActivePane(i) {
  if (i === activePane) return;
  if (!dual.enabled) i = 0;
  if (i === activePane) return;
  const old = activePane;
  snapshotPane(old);
  // 旧栏还在流式扫描：废弃剩余批次，下次聚焦时重新加载
  if (!dirChunkDone) {
    dirChunkSeq++;
    dirChunkDone = true;
    dual.panes[old].needsRefresh = true;
  }
  pausePanePreviews(old);
  restorePane(i);
  updatePaneFocusUI(i);
  refreshPaneChrome();
  if (!dual.panes[i].loaded || dual.panes[i].needsRefresh) {
    loadPane(i);
  } else {
    // 分栏可能在隐藏期间经历窗口缩放：按当前宽度重排（签名相同则零成本）
    renderVirtual();
    scheduleAutoPreviews();
  }
  persistDualSoon();
}

/** 加载指定分栏的内容（该分栏必须已聚焦） */
async function loadPane(i) {
  if (i !== activePane) return;
  const p = dual.panes[i];
  p.loaded = true;
  p.needsRefresh = false;
  if (state.currentDir) {
    await openDirectory(state.currentDir);
  } else {
    state.items = [];
    state.filtered = [];
    resetSelection();
    renderTabs();
    renderBreadcrumb();
    applyFilter();
  }
}

/** 右侧分栏首次载入：沿用左栏目录，之后各自独立记忆 */
async function ensurePaneBFilled() {
  const b = dual.panes[1];
  if (!b.state.currentDir && !(b.state.tabs || []).length) {
    b.state.currentDir = state.currentDir;
    b.state.rootDir = state.currentDir;
    b.state.tabs = (state.tabs || []).slice();
    b.state.activeTab = state.activeTab;
  }
  const back = activePane;
  activePane = 1;
  restorePane(1);
  await loadPane(1);
  snapshotPane(1);
  if (back !== 1) {
    activePane = back;
    restorePane(back);
  }
  updatePaneFocusUI(activePane);
  refreshPaneChrome();
}

/** 开关双栏视图 */
async function setDualPane(on) {
  if (on === dual.enabled || dual.busy) return;
  dual.busy = true;
  try {
    if (on) {
      snapshotPane(activePane);
      dual.enabled = true;
      document.body.classList.add('dual-pane');
      syncDualBtn();
      updatePaneFocusUI(activePane);
      if (!dual.panes[1].loaded || dual.panes[1].needsRefresh) {
        await ensurePaneBFilled();
      }
      // 宽度变为一半：左栏虚拟列表重排
      invalidateRender();
      renderVirtual();
      scheduleAutoPreviews();
    } else {
      const keep = activePane;
      snapshotPane(keep);
      dual.enabled = false;
      document.body.classList.remove('dual-pane');
      syncDualBtn();
      pausePanePreviews(1); // 隐藏右栏：停掉其中的卡片预览
      if (keep === 1) {
        // 聚焦右栏时关闭：右栏状态接管到左栏并重建左栏内容
        copyPaneRecord(1, 0);
        activePane = 0;
        restorePane(0);
        invalidateRender();
        renderTabs();
        renderBreadcrumb();
        updateStats();
        renderVirtual();
      } else {
        activePane = 0;
        restorePane(0);
        // 宽度恢复整宽：左栏虚拟列表重排
        invalidateRender();
        renderVirtual();
      }
      updatePaneFocusUI(0);
      refreshPaneChrome();
      scheduleAutoPreviews();
    }
    persistDualSoon();
  } finally {
    dual.busy = false;
  }
}

function readDualState() {
  try { return JSON.parse(localStorage.getItem(DUAL_PANE_KEY) || 'null'); } catch { return null; }
}

/** 持久化分栏记忆（视图模式 / 目录 / 标签页等） */
function persistDual() {
  if (!dual.ready || !state.cfg) return;
  try {
    snapshotPane(activePane);
    const data = {
      v: 1,
      enabled: dual.enabled,
      active: activePane,
      split: dual.split,
      panes: dual.panes.map((p) => ({
        cfg: { ...p.cfg },
        currentDir: p.state.currentDir || '',
        tabs: (p.state.tabs || []).map((x) => x ?? null),
        activeTab: p.state.activeTab || 0,
      })),
    };
    localStorage.setItem(DUAL_PANE_KEY, JSON.stringify(data));
  } catch { /* 忽略存储失败 */ }
}

let dualPersistTimer = 0;
function persistDualSoon() {
  clearTimeout(dualPersistTimer);
  dualPersistTimer = setTimeout(persistDual, 400);
}

/** 启动时恢复上次的双栏状态（左栏已在 init 中恢复并加载完成） */
async function restoreDualSession(saved) {
  // 先开启双栏布局：分栏宽度就位后，两栏的虚拟列表才能按正确宽度排版
  dual.enabled = true;
  document.body.classList.add('dual-pane');
  syncDualBtn();
  // 左栏按半宽重排
  invalidateRender();
  renderVirtual();
  snapshotPane(0);

  const rec = saved.panes?.[1];
  const b = dual.panes[1];
  if (rec) {
    for (const k of PANE_CFG_KEYS) if (rec.cfg && rec.cfg[k] !== undefined) b.cfg[k] = rec.cfg[k];
    const tabs = Array.isArray(rec.tabs) ? rec.tabs.slice() : [];
    b.state.tabs = tabs;
    b.state.activeTab = Math.max(0, Math.min(Number(rec.activeTab) || 0, Math.max(0, tabs.length - 1)));
    b.state.currentDir = rec.currentDir || (tabs[b.state.activeTab] ?? '');
    b.state.rootDir = b.state.currentDir;
  } else {
    b.state.currentDir = state.currentDir;
    b.state.rootDir = state.currentDir;
    b.state.tabs = (state.tabs || []).slice();
    b.state.activeTab = state.activeTab;
  }
  b.state.items = [];
  b.state.filtered = [];
  b.state.selected = -1;
  b.state.selection = new Set();
  b.loaded = false;
  b.needsRefresh = false;
  // 临时切换到右栏完成首次加载（此时右栏已显示，宽度正确）
  activePane = 1;
  restorePane(1);
  await loadPane(1);
  snapshotPane(1);
  if (saved.active === 1) {
    restorePane(1);
    updatePaneFocusUI(1);
    refreshPaneChrome();
  } else {
    restorePane(0);
    updatePaneFocusUI(0);
    refreshPaneChrome();
  }
  scheduleAutoPreviews();
  persistDualSoon();
}

/** 为两个分栏的同名元素绑定事件；触发时先聚焦事件所在分栏 */
function onPaneEl(id, ev, handler, opts, focus = true) {
  for (let i = 0; i < 2; i++) {
    const el = paneEls[i].get(id);
    if (!el) continue;
    el.addEventListener(ev, (e) => {
      if (focus) setActivePane(i);
      handler(e, i);
    }, opts);
  }
}

// 点击任意分栏（标签行或内容区）即聚焦；捕获阶段先于内部控件逻辑
for (let i = 0; i < 2; i++) {
  const focus = () => setActivePane(i);
  paneRoot(i)?.addEventListener('pointerdown', focus, true);
  paneTabSlot(i)?.addEventListener('pointerdown', focus, true);
}


// 调试接口（生产无害）：暴露内部状态供诊断
window.__state = state;

// ─────────── 「关于」面板：文案全部来自 about.js ───────────
$('aboutInfo').innerHTML = renderAboutHtml();
$('aboutAuthor').addEventListener('click', () => {
  // 用系统浏览器打开作者主页（opener 插件；capabilities 已放行 open-url）
  invoke('plugin:opener|open_url', { url: ABOUT.author.url }).catch((e) => setStatus(String(e), true));
});


// ═══════════════ 启动 ═══════════════
// L239：内置壁纸（随前端分发的 src/wallpaper.jpg）。配置里存哨兵值，
// 应用时解析为相对 URL（不能走 convertFileSrc，那是给绝对本地路径用的）
const BUILTIN_WALLPAPER = '__builtin_wallpaper__';
function resolveWallpaperUrl(p) {
  return p === BUILTIN_WALLPAPER ? './wallpaper.jpg' : convertFileSrc(p);
}

async function init() {
  try {
    state.cfg = await invoke('load_config');
  } catch {
    state.cfg = {}; // 极端情况：用默认值兜底
  }
  const c = state.cfg;
  setSubtitleConfig(c); // 字幕默认样式（预览器/卡片图层共用）
  syncInfoAutoplayBtn(); // 元信息面板「自动播放」按钮状态
  syncInfoVolumeUI();    // 元信息面板音量滑竿/静音按钮状态

  // 双栏记忆：先恢复左栏上次的视图模式（目录/标签页稍后一并恢复）
  const savedDual = readDualState();
  if (savedDual && Number.isFinite(Number(savedDual.split))) setPaneSplit(Number(savedDual.split), false);
  if (savedDual?.panes?.[0]?.cfg) {
    for (const k of PANE_CFG_KEYS) {
      if (savedDual.panes[0].cfg[k] !== undefined) c[k] = savedDual.panes[0].cfg[k];
    }
  }
  initPaneRecords();
  // 搜索框禁用浏览器表单填充：WebView2 的原生补全弹层是白色且无法用 CSS 覆盖，
  // 每次启动换一个 name，避免命中历史表单记录
  const rvSearchName = 'rv-search-' + Math.random().toString(36).slice(2, 8);
  document.querySelectorAll('input.tool-search').forEach((el) => {
    el.setAttribute('autocomplete', 'off');
    el.setAttribute('name', rvSearchName);
  });
  syncSearchScopeUI();   // 搜索范围按钮初始文案（本目录 / 全盘）
  refreshSearchStatus(); // 索引状态（是否已加载/需要提权）
  // 上次停留在「全盘」范围：启动即加载索引，不用等输入框触发
  if ((c.searchScope || 'dir') === 'global') {
    invoke('search_index_ensure')
      .then((st) => {
        state.searchStatus = st;
        state.searchReady = st.phase === 'ready';
        renderSearchIndexUI();
      })
      .catch(() => {});
  }

  // 画廊表演配置迁移 v2：旧版本把幻灯片同屏张数持久化成了 1（旧默认），
  // 新版 0=自动（竖屏 2 张/横屏 1 张）；serde 默认值只补缺失字段、覆盖不了已存的 1
  const gp0 = c.galleryPerf;
  if (gp0 && (gp0.perfVer ?? 0) < 2) {
    if (gp0.slideCount === 1) gp0.slideCount = 0;
    gp0.perfVer = 2;
    saveCfg();
  }

  // 默认快捷键迁移：旧默认是左右方向键，现默认 上一文件 A / 下一文件 D。
  // 仅在"仍是旧默认"（即用户没自定义过）时改写；方向键仍作为固定别名可用。
  const lsc = c.localShortcuts ?? (c.localShortcuts = {});
  if (lsc.viewerPrev === 'ArrowLeft') lsc.viewerPrev = 'a';
  if (lsc.viewerNext === 'ArrowRight') lsc.viewerNext = 'd';
  // L122：沉浸模式默认快捷键 Shift+D（仅用户未自定义过时注入）
  if (!lsc.toggleImmersion) lsc.toggleImmersion = 'Shift+d';
  // L237/L238：M 呼出音频播放器；Ctrl+M 全局卡片静音
  if (!lsc.toggleAudioPanel) lsc.toggleAudioPanel = 'm';
  if (!lsc.toggleCardMute) lsc.toggleCardMute = 'Ctrl+m';

  // L239：首次运行把内置 wallpaper.jpg 设为默认壁纸（深浅两套均开启）
  if (!c.wallpaperDefaultInitialized) {
    c.wallpaperDefaultInitialized = true;
    if (!c.wallpaperPath) c.wallpaperPath = BUILTIN_WALLPAPER;
    c.appearanceDark = c.appearanceDark ?? {};
    c.appearanceLight = c.appearanceLight ?? {};
    if (c.appearanceDark.wallpaperEnabled === undefined) c.appearanceDark.wallpaperEnabled = true;
    if (c.appearanceLight.wallpaperEnabled === undefined) c.appearanceLight.wallpaperEnabled = true;
    saveCfg();
  }
  // 缩略并发默认值迁移：旧默认 2 → 按 CPU 核数（多线程加载优化）；同样只在未自定义过时提升
  if (c.ffmpegConcurrency === 2) {
    c.ffmpegConcurrency = Math.max(4, Math.min(8, navigator.hardwareConcurrency || 4));
  }


  // 视图状态恢复（L80：滑块显示当前视图的独立缩放值）
  $('zoomSlider').value = c.viewMode === 'gallery'
    ? (c.galleryThumbSize ?? 260)
    : (c.viewMode === 'list' ? (c.listThumbSize ?? 48) : (c.thumbSize ?? 160));
  $('sidebar').style.width = (c.sidebarWidth ?? 240) + 'px';
  $('infoPanel').style.width = (c.infoPanelWidth ?? 280) + 'px';
  // 与配置同步显隐（默认可见）；沉浸模式下同样允许显示
  $('infoPanel').classList.toggle('hidden', c.infoPanelVisible === false);
  syncInfoPanelBtn();
  if (c.filterKind) $('filterKind').value = c.filterKind;
  if (c.sortMode) $('sortMode').value = c.sortMode;

  // 主题系统模式监听（L93：主题变化后按新主题重取外观参数）
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    state.systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    if ((state.cfg?.theme ?? 'dark') === 'system') applyAppearance();
  });

  applyAppearance();   // 外观实时预览（壁纸/Mica/透明度/强调色/主题）
  applyGalleryGap();   // L156：画廊卡片间隔
  applyViewMode();
  syncAutoplayBtn();   // L123：恢复自动播放按钮点亮态
  renderFavorites();
  await loadCollectionBox(); // L88：从本地文件读取当前编号集锦箱
  renderCollection();  // L71：集锦箱
  renderQuickDirs();   // L43：常用目录快捷入口
  applySidebarVisible();
  restorePlayerState(); // 音量/静音/音频队列恢复


  // 播放进度与标签页恢复（保持与 state.cfg 同一引用，变更即随 saveCfg 落盘）
  if (!Array.isArray(c.tabs)) c.tabs = [];
  // 双栏记忆：左栏标签页优先于后端配置恢复
  const savedTabs0 = savedDual?.panes?.[0]?.tabs;
  if (Array.isArray(savedTabs0) && savedTabs0.length) {
    c.tabs.length = 0;
    c.tabs.push(...savedTabs0);
  }
  state.tabs = c.tabs;
  state.progress = c.playbackProgress ?? (c.playbackProgress = {});
  const savedActive0 = Number(savedDual?.panes?.[0]?.activeTab);
  state.activeTab = Math.max(0, Math.min(
    Number.isFinite(savedActive0) ? savedActive0 : (Number(c.activeTab) || 0),
    Math.max(0, state.tabs.length - 1)));
  c.activeTab = state.activeTab;


  // 目录树（磁盘作为根节点）；然后打开当前标签页目录
  await renderTree();
  const rec0 = savedDual?.panes?.[0];
  const startDir = (rec0 && typeof rec0.currentDir === 'string')
    ? rec0.currentDir
    : (state.tabs[state.activeTab] || c.lastDir || '');
  if (startDir) {
    await openDirectory(startDir);
  } else {
    renderTabs();
    renderVirtual(); // 欢迎空态
  }

  // 双栏：恢复右栏记忆；上次处于双栏状态则一并恢复布局
  if (savedDual) {
    const recB = savedDual.panes?.[1];
    const b = dual.panes[1];
    if (recB) {
      for (const k of PANE_CFG_KEYS) if (recB.cfg?.[k] !== undefined) b.cfg[k] = recB.cfg[k];
      b.state.tabs = Array.isArray(recB.tabs) ? recB.tabs.slice() : [];
      b.state.activeTab = Math.max(0, Math.min(Number(recB.activeTab) || 0, Math.max(0, b.state.tabs.length - 1)));
      b.state.currentDir = recB.currentDir || '';
      b.state.rootDir = b.state.currentDir;
    }
    if (savedDual.enabled) {
      await restoreDualSession(savedDual);
    } else {
      snapshotPane(0);
    }
  }
  dual.ready = true;
  historyArmed = true;
  updateBackBtn();
  persistDualSoon();


  // 窗口几何恢复由 Rust 端 setup 在窗口显示前完成（config::apply_saved_window_geometry）：
  // 旧的前端恢复既和屏外预渲染 relocate 有竞态（位置会被移回默认值覆盖），
  // 又把存储的物理像素错当 Logical 用（HiDPI 下尺寸错误）。这里不再重复设置。
}
init();

// ═══════════════ L241：鼠标静止自动隐藏指针 ═══════════════
(function initIdleCursor() {
  let timer = null;
  const IDLE_MS = 2800;
  const reveal = () => {
    document.body.classList.remove('cursor-idle');
    clearTimeout(timer);
    if (state.cfg?.autoHideCursor === false) return; // 可在设置中关闭
    timer = setTimeout(() => document.body.classList.add('cursor-idle'), IDLE_MS);
  };
  for (const ev of ['mousemove', 'mousedown', 'wheel']) {
    window.addEventListener(ev, reveal, { passive: true });
  }
  reveal();
})();

// ═══════════════ 外观实时预览 ═══════════════
/** 强调色派生变量：--accent-rgb（rgba 用）/ --accent-on（实底文字）/ --accent-text（浅色模式压暗） */
function applyAccent(hex) {
  const n = parseInt(String(hex).replace('#', ''), 16);
  if (isNaN(n)) return;
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  const root = document.documentElement.style;
  root.setProperty('--accent', hex);
  root.setProperty('--accent-rgb', `${r},${g},${b}`);
  // WCAG 感知亮度：亮强调色实底上用深字
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  root.setProperty('--accent-on', lum > 0.62 ? '#1a1d24' : '#ffffff');
  const isLight = !document.documentElement.classList.contains('dark');
  if (isLight && lum > 0.55) {
    // 浅色模式亮强调色作为文字看不清，等比压暗
    const f = 0.55 / lum;
    root.setProperty('--accent-text', `rgb(${Math.round(r * f)},${Math.round(g * f)},${Math.round(b * f)})`);
  } else {
    root.setProperty('--accent-text', hex);
  }
}

// ─── L93：深色/浅色模式拥有独立外观参数（壁纸路径共享，其余各自独立） ───
// 参数解析 = 当前生效主题的覆盖值 ?? 全局基础值；设置面板改动写入当前主题的覆盖对象
function themeKey() { // 当前生效主题：dark | light（system 按系统解析）
  const t = state.cfg?.theme ?? 'dark';
  return t === 'system' ? (state.systemDark ? 'dark' : 'light') : (t === 'light' ? 'light' : 'dark');
}
function themeOvKey() { return themeKey() === 'dark' ? 'appearanceDark' : 'appearanceLight'; }
function eff(key) { // 读取：当前主题覆盖 ?? 全局基础值
  const v = state.cfg?.[themeOvKey()]?.[key];
  return (v === undefined || v === null) ? state.cfg?.[key] : v;
}
function setEff(key, value) { // 写入：当前主题覆盖
  const k = themeOvKey();
  const ov = state.cfg[k] ?? (state.cfg[k] = {});
  ov[key] = value;
}

function applyAppearance() {
  const c = state.cfg ?? {};
  // 主题按钮图标：深色显示太阳（可切到浅色），浅色显示月亮（可切到深色）
  const dark = themeKey() === 'dark';
  const themeBtn = $('btnTheme');
  if (themeBtn) {
    themeBtn.innerHTML = dark
      ? '<svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>'
      : '<svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';
  }
  // 强调色（按当前主题解析）
  applyAccent(eff('accentColor') || '#0ea5e9');
  applyTheme();
  // 壁纸层（路径共享；开关/透明度/模糊/遮罩按主题独立）
  const wall = $('bgWall'), mask = $('bgMask');
  const wallOn = eff('wallpaperEnabled') && c.wallpaperPath;
  if (wallOn) {
    wall.classList.remove('hidden');
    wall.style.backgroundImage = `url(${resolveWallpaperUrl(c.wallpaperPath)})`;
    wall.style.opacity = (eff('wallpaperOpacity') ?? 1);
    const blur = eff('backgroundBlur') ?? 0;
    // L192：壁纸饱和度 / 亮度（100 = 原图）
    const sat = eff('wallSaturation') ?? 100;
    const bri = eff('wallBrightness') ?? 100;
    // 注意：scale() 不是 filter 函数，必须拆到 transform，否则整条 filter 声明无效
    const filters = [];
    if (blur > 0) filters.push(`blur(${blur}px)`);
    if (sat !== 100) filters.push(`saturate(${sat / 100})`);
    if (bri !== 100) filters.push(`brightness(${bri / 100})`);
    wall.style.filter = filters.join(' ');
    wall.style.transform = blur > 0 ? `scale(${1 + blur / 100})` : '';
    if ((eff('maskOpacity') ?? 0) > 0) {
      mask.classList.remove('hidden');
      mask.style.background = eff('maskColor') || '#0f172a';
      mask.style.opacity = eff('maskOpacity');
    } else {
      mask.classList.add('hidden');
    }
  } else {
    wall.classList.add('hidden');
    mask.classList.add('hidden');
  }
  // Mica / 窗口透明度（后端命令，实时生效；按主题独立）
  const micaOn = eff('micaEnabled') !== false;
  invoke('set_mica', { enabled: micaOn }).catch(() => {});
  const wop = eff('windowOpacity') ?? 1;
  invoke('set_window_opacity', { alpha: wop < 1 ? wop : 1 }).catch(() => {});
  // L60：壁纸与 Mica 均关闭时挂纯色底 —— 界面透明度只由「窗口全局不透明度」控制
  document.body.classList.toggle('solid-bg', !wallOn && !micaOn);
}

// （原生壁纸/基底层同步已移除：当前版本无 DComp 渲染管线，壁纸纯 DOM 实现）

function applyTheme() {
  const t = state.cfg?.theme ?? 'dark';
  const dark = t === 'system' ? state.systemDark : t !== 'light';
  document.documentElement.classList.toggle('dark', dark);
  // --accent-text 依赖明暗模式，切换后重算（按当前主题的强调色）
  applyAccent(eff('accentColor') || '#0ea5e9');
}

// ═══════════════ 目录加载 / 筛选排序 ═══════════════
/** 切换活动标签页（同步写回 cfg，保证持久化） */
function setActiveTab(i) {
  state.activeTab = i;
  if (state.cfg) state.cfg.activeTab = i;
}

// ─── 流式目录加载：Rust 每扫 500 条推一批（dir-chunk 事件），增量渲染 ───
// 大目录不再等全量 JSON 一次序列化/解析完才显示；seq 代际防止换目录后旧批次混入
let dirChunkSeq = 0;
let dirChunkDone = true;
let dirChunkPaint = false;
// 开发测量：localStorage.rainverPerf = '1' 时扫完打印一次耗时/批次，默认静默
let dirChunkStats = null;
const perfDiagOn = () => localStorage.getItem('rainverPerf') === '1';
listen('dir-chunk', (ev) => {
  const { seq, items } = ev.payload ?? {};
  if (dirChunkDone || seq !== dirChunkSeq || !Array.isArray(items) || !items.length) return;
  state.items.push(...items);
  if (dirChunkStats) {
    dirChunkStats.chunks++;
    dirChunkStats.items += items.length;
  }
  if (dirChunkPaint) return;
  dirChunkPaint = true;
  requestAnimationFrame(() => {
    dirChunkPaint = false;
    if (!dirChunkDone) applyFilter(); // 过滤+排序+虚拟重绘（rAF 合帧，只渲染可见卡片）
    if (dirChunkStats) dirChunkStats.paints++;
  });
});

async function openDirectory(dir, opts = {}) {
  if (!dir) return;
  // 后退历史：正常导航记录来源目录（后退导航不再入栈）
  if (!opts.fromBack && historyArmed && state.currentDir !== dir) pushBackEntry(state.currentDir);
  // 真正离开当前目录：释放画廊原图内存池（同目录内的筛选/排序/刷新不丢）
  if (state.currentDir && state.currentDir !== dir) clearGalleryFullPool();
  state.collectionMode = false; // L74：点击新目录时退出集锦箱模式，正常响应
  syncCollectionModeBtn();
  // L230：deep = 穿透扫描（递归所有子目录）；普通导航显式退出穿透
  state.penetrate = opts.deep ? dir : null;
  // 标签页：显式新开 / 首个标签 / 覆盖当前标签（浏览器式）
  // 注意用 push 而非重新赋值，保持与 state.cfg.tabs 的同一引用
  if (opts.newTab || state.tabs.length === 0) {
    state.tabs.push(dir);
    setActiveTab(state.tabs.length - 1);
  } else {
    state.tabs[state.activeTab] = dir;
  }

  state.rootDir = dir;
  state.currentDir = dir;
  syncDrivePathHighlight(); // 进入任意子目录时，所属磁盘根节点同步上色
  if (state.cfg) state.cfg.lastDir = dir; // 此前只读不写，重启后无法恢复目录
  renderTabs();
  setStatus('加载中…');
  // 流式扫描：先重置列表与失败缓存，再发起扫描（await 期间批次陆续到达并增量渲染）
  resetSelection();
  state.thumbFailed.clear(); // 换目录：允许重新尝试之前失败的缩略图
  state.items = [];
  renderBreadcrumb();
  const seq = ++dirChunkSeq;
  dirChunkDone = false;
  dirChunkStats = perfDiagOn() ? { t0: performance.now(), chunks: 0, items: 0, paints: 0 } : null;
  let total = 0;
  try {
    total = await invoke('list_directory_stream', { path: dir, deep: !!opts.deep, seq, includeAll: state.cfg?.mediaOnly === false });
  } catch (e) {
    if (seq !== dirChunkSeq) return; // 已切走：残留批次由新代际接管
    dirChunkDone = true;
    state.items = []; // 失败：丢弃已到达的批次
    setStatus('加载失败: ' + e, true);
    applyFilter();
    saveCfg();
    return;
  }
  if (seq !== dirChunkSeq) return; // 期间已切换目录：本次结果作废
  dirChunkDone = true;
  if (dirChunkStats) {
    const s = dirChunkStats;
    dirChunkStats = null;
    console.debug(`[perf] 扫描 ${(performance.now() - s.t0).toFixed(0)}ms · ${s.items} 项 · ${s.chunks} 批 · ${s.paints} 次重绘`);
  }
  setStatus(opts.deep ? `穿透扫描：${total} 个文件（含全部子目录）` : '');
  applyFilter();
  saveCfg();
  // L73：集锦箱点击定位 —— 跳到所在目录后选中并滚动到该文件
  if (state.pendingReveal) {
    const i = state.filtered.findIndex((x) => x.path === state.pendingReveal);
    if (i >= 0) {
      select(i);
      requestAnimationFrame(() => {
        content.querySelector(`[data-idx="${i}"]`)?.scrollIntoView({ block: 'nearest' });
      });
    }
    state.pendingReveal = null;
  }
  renderAudioQueue(); // 音频列表可能用到本目录的时长信息
  renderAudioNow();
  updateQuickDirActive(); // L43：高亮匹配的快捷入口
  revealInTree(dir).catch(() => {}); // 目录树按文件区位置自动定位选中
  // 悬浮面板正在显示时同样逐级展开并滚动到当前目录（未显示时下次滑出会定位）
  if ($('hoverTreePanel')?.classList.contains('ht-show')) {
    revealInTree(dir, $('hoverTree')).catch(() => {});
  }
  updateTreeDriveHint(dir);   // L229：标题行磁盘「卷标+盘符」
  syncPenetrateButtons();     // L230：穿透按钮状态
}




/** 列表视图列定义（顺序即表头/行内顺序；def 为默认列宽，单位 px） */
const LIST_COLS = [
  { key: 'name', label: '名称', field: 'name', def: 280, min: 120, align: 'left' },
  { key: 'path', label: '路径', field: 'path', def: 220, min: 90, align: 'left' },
  { key: 'modified', label: '修改时间', field: 'modified', def: 128, min: 84, align: 'left', meta: true },
  { key: 'res', label: '分辨率', field: 'res', def: 92, min: 60, align: 'left', meta: true },
  { key: 'dur', label: '时长', field: 'dur', def: 62, min: 46, align: 'left', meta: true },
  { key: 'size', label: '大小', field: 'size', def: 88, min: 60, align: 'left' },
  { key: 'ext', label: '扩展名', field: 'ext', def: 76, min: 60, align: 'left' },
  { key: 'kind', label: '类型', field: 'kind', def: 96, min: 76, align: 'left' },
];
const LIST_COL_DEFAULTS = Object.fromEntries(LIST_COLS.map((c) => [c.key, c.def]));
/** 表头字段 → 排序模式 [升序, 降序] */
const LIST_SORT_MODES = {
  kind: ['type', 'typeDesc'],
  name: ['nameAsc', 'nameDesc'],
  path: ['pathAsc', 'pathDesc'],
  ext: ['extAsc', 'extDesc'],
  modified: ['modifiedAsc', 'modifiedDesc'],
  size: ['sizeAsc', 'sizeDesc'],
  res: ['resAsc', 'resDesc'],
  dur: ['durAsc', 'durDesc'],
};
/** 数值类字段首次点击默认降序 */
const LIST_SORT_DESC_FIRST = new Set(['modified', 'size', 'res', 'dur']);
/** 排序模式 → 表头字段 + 方向 */
const LIST_MODE_FIELD = {
  type: ['kind', 1], typeDesc: ['kind', -1],
  nameAsc: ['name', 1], nameDesc: ['name', -1],
  pathAsc: ['path', 1], pathDesc: ['path', -1],
  extAsc: ['ext', 1], extDesc: ['ext', -1],
  modifiedAsc: ['modified', 1], modifiedDesc: ['modified', -1],
  sizeAsc: ['size', 1], sizeDesc: ['size', -1],
  resAsc: ['res', 1], resDesc: ['res', -1],
  durAsc: ['dur', 1], durDesc: ['dur', -1],
};
function listSortInfo(mode = state.cfg?.sortMode || 'type') {
  const [field, dir] = LIST_MODE_FIELD[mode] || LIST_MODE_FIELD.type;
  return { field, dir };
}
/** 列宽（用户拖动后持久化在 cfg.listCols，缺省回退默认值） */
function listColWidth(key) {
  const w = Number(state.cfg?.listCols?.[key]);
  return Number.isFinite(w) && w > 0 ? w : (LIST_COL_DEFAULTS[key] ?? 80);
}
/** 当前生效的列（列表信息列开关关闭时隐藏 修改时间/分辨率/时长） */
function visibleListCols() {
  const meta = state.cfg?.listViewMeta !== false;
  return LIST_COLS.filter((c) => !c.meta || meta);
}
/** 生成 grid 列模板：minmax(最小宽, 用户列宽)，分栏变窄时自动收窄不溢出 */
function applyListCols() {
  const tpl = visibleListCols()
    .map((c) => `minmax(${c.min}px, ${Math.max(c.min, listColWidth(c.key))}px)`)
    .join(' ');
  document.documentElement.style.setProperty('--list-cols', tpl);
}
/** 分辨率排序权重（像素总数；未加载元数据时为 0） */
function itemDimPx(it) {
  if (it.kind !== 'image' && it.kind !== 'video') return 0;
  const w = it.width || 0, h = it.height || 0;
  return w > 0 && h > 0 ? w * h : 0;
}
/** 时长排序值（秒；未知为 0） */
function itemDurSec(it) {
  if (it.kind !== 'video' && it.kind !== 'audio') return 0;
  return Number(it.duration) || 0;
}
/** 扩展名（小写；文件夹为空） */
function extOf(it) {
  if (it.kind === 'folder') return '';
  return String(it.ext || (it.name.match(/\.([^.]+)$/) || [])[1] || '').toLowerCase();
}
/** 扩展名比较：无扩展名（文件夹等）始终排在最后 */
function cmpExt(a, b, dir) {
  const ea = extOf(a), eb = extOf(b);
  if (!ea && !eb) return 0;
  if (!ea) return 1;
  if (!eb) return -1;
  return dir > 0 ? ea.localeCompare(eb) : eb.localeCompare(ea);
}
/** 数值比较：未知值（0）始终排在最后 */
function cmpUnknownLast(a, b, dir) {
  const ua = !(a > 0), ub = !(b > 0);
  if (ua && ub) return 0;
  if (ua) return 1;
  if (ub) return -1;
  return dir > 0 ? a - b : b - a;
}

/** 类型排序：文件夹统一沉到最后，文件之间按类型分组（升/降序都保持文件夹在底部） */
function typeCmp(a, b, dir) {
  const fa = a.kind === 'folder' ? 1 : 0;
  const fb = b.kind === 'folder' ? 1 : 0;
  if (fa !== fb) return fa - fb;
  if (dir > 0) return kindRank(a) - kindRank(b) || a.name.localeCompare(b.name, 'zh');
  return kindRank(b) - kindRank(a) || a.name.localeCompare(b.name, 'zh');
}

/** 排序比较器（当前目录 / 全盘结果共用，保证两种范围排序语义一致） */
function sortCmpFor(mode) {
  return {
    type: (a, b) => typeCmp(a, b, 1),
    typeDesc: (a, b) => typeCmp(a, b, -1),
    nameAsc: (a, b) => a.name.localeCompare(b.name, 'zh'),
    nameDesc: (a, b) => b.name.localeCompare(a.name, 'zh'),
    pathAsc: (a, b) => a.path.localeCompare(b.path, 'zh'),
    pathDesc: (a, b) => b.path.localeCompare(a.path, 'zh'),
    extAsc: (a, b) => cmpExt(a, b, 1),
    extDesc: (a, b) => cmpExt(a, b, -1),
    sizeAsc: (a, b) => a.size - b.size,
    sizeDesc: (a, b) => b.size - a.size,
    modifiedAsc: (a, b) => a.modified - b.modified,
    modifiedDesc: (a, b) => b.modified - a.modified,
    resAsc: (a, b) => cmpUnknownLast(itemDimPx(a), itemDimPx(b), 1),
    resDesc: (a, b) => cmpUnknownLast(itemDimPx(a), itemDimPx(b), -1),
    durAsc: (a, b) => cmpUnknownLast(itemDurSec(a), itemDurSec(b), 1),
    durDesc: (a, b) => cmpUnknownLast(itemDurSec(a), itemDurSec(b), -1),
  }[mode] || ((a, b) => a.name.localeCompare(b.name, 'zh'));
}

/** 筛选（类型 + 搜索）+ 排序 → filtered */
function applyFilter() {
  const c = state.cfg ?? {};
  const kind = c.filterKind || 'all';
  const raw = ($('searchInput').value || '').trim();
  syncSearchClear();

  // 全盘范围：交给索引后端查询，结果复用同一套虚拟滚动/预览/右键
  if (raw && c.searchScope === 'global') {
    applyGlobalFilter(raw, kind);
    return;
  }
  if (state.searchMode === 'global') {
    // 退出全盘结果：恢复当前目录列表
    state.searchMode = 'dir';
    state.searchTotal = 0;
    state.searchMs = 0;
    if (state.currentDir) openDirectory(state.currentDir);
    return;
  }

  const q = raw.toLowerCase();
  let list = state.items;
  // 类型筛选：文件夹同样参与过滤（只有"全部"才显示文件夹）
  if (kind !== 'all') {
    if (kind === 'folder') {
      list = list.filter((it) => it.kind === 'folder');
    } else if (kind === 'media') {
      list = list.filter((it) => ['image', 'video', 'audio'].includes(it.kind));
    } else {
      list = list.filter((it) => catOf(it) === kind);
    }
  }
  if (q) list = list.filter((it) => it.name.toLowerCase().includes(q));

  state.filtered = [...list].sort(sortCmpFor(c.sortMode || 'type'));
  resetSelection();
  clearPreviewPool(); // 列表已变化：旧文件预览不再复用
  updateStats();
  renderVirtual();
}

// ═══════════════ 全盘搜索（NTFS 索引） ═══════════════
let globalSearchSeq = 0;

/** 文件分类（与后端 search.rs 的 cat 保持一致，目录标记/全盘共用） */
const EXT_CATEGORY = {
  program: ['exe', 'dll', 'msi', 'msix', 'bat', 'cmd', 'ps1', 'lnk', 'com', 'scr', 'jar', 'apk', 'appx'],
  document: ['txt', 'md', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'rtf', 'epub', 'json', 'xml', 'html', 'htm', 'log', 'ini', 'yaml', 'yml', 'srt', 'ass', 'vtt', 'reg'],
  archive: ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso', 'cab', 'tgz', 'zst', 'lzh'],
};
function catOf(item) {
  if (item.kind === 'folder') return 'folder';
  if (item.kind === 'image' || item.kind === 'video' || item.kind === 'audio') return item.kind;
  const ext = (item.ext || (item.name.match(/\.([^.]+)$/) || [])[1] || '').toLowerCase();
  for (const k of Object.keys(EXT_CATEGORY)) {
    if (EXT_CATEGORY[k].includes(ext)) return k;
  }
  return 'other';
}

/** 查询全盘索引；只取一页（≤400），滚动与目录列表共用渲染路径 */
async function applyGlobalFilter(raw, kind) {
  // 索引按需加载：未就绪先触发加载，等 search-index 事件 ready 后再查
  if (!state.searchReady) {
    invoke('search_index_ensure')
      .then(async (st) => {
        state.searchStatus = st;
        if (st.phase === 'ready') {
          state.searchReady = true;
          renderSearchIndexUI();
          applyFilter();
          return;
        }
        renderSearchIndexUI();
        setStatus(st.message || '全盘索引未就绪', st.phase === 'error');
        // 需要管理员权限时，按需提示提权重启（只提示一次）
        if (st.phase === 'error' && !state.elevatePrompted) {
          state.elevatePrompted = true;
          if (await askConfirm('全盘搜索需要读取磁盘索引，是否以管理员身份重启 Rainver？')) {
            invoke('search_elevate_and_restart').catch(() => {});
          }
        }
      })
      .catch(() => {});
    // 索引未就绪：先清空列表，避免展示上一个目录的旧内容
    state.searchMode = 'global';
    state.items = [];
    state.filtered = [];
    state.searchTotal = 0;
    state.searchMs = 0;
    setStatus(state.searchStatus?.message || '正在加载全盘索引…');
    updateStats();
    renderVirtual();
    return;
  }
  const pageSize = Math.max(50, Math.min(1000, Number(state.cfg?.searchPageSize) || 200));
  const key = raw + '\u0000' + kind + '\u0000' + pageSize;
  if (state.searchKey !== key) {
    state.searchKey = key;
    state.searchOffset = 0; // 关键词/类型/页大小变化 → 回到第一页
  }
  const offset = state.searchOffset || 0;
  const mySeq = ++globalSearchSeq;
  // 断开目录流式加载，避免 dir-chunk 继续覆盖搜索结果
  dirChunkSeq++;
  dirChunkDone = true;
  const t0 = performance.now();
  let page;
  try {
    page = await invoke('search_query', { query: raw, kind, offset, limit: pageSize });
  } catch (e) {
    if (mySeq !== globalSearchSeq) return;
    state.searchMode = 'global';
    state.items = [];
    state.filtered = [];
    state.searchTotal = 0;
    state.searchMs = 0;
    setStatus(`全盘搜索不可用：${e}`, true);
    updateStats();
    renderVirtual();
    return;
  }
  if (mySeq !== globalSearchSeq) return;
  // 页码越界（结果集变小）：回退到最后一页（只回退一次，避免死循环）
  const lastOffset = page.total > 0
    ? Math.floor((Math.min(page.total, page.reachable ?? page.total) - 1) / pageSize) * pageSize
    : 0;
  if (!page.items.length && page.total > 0 && offset > lastOffset) {
    state.searchOffset = Math.max(0, lastOffset);
    applyGlobalFilter(raw, kind);
    return;
  }
  state.searchMode = 'global';
  state.searchTotal = page.total;
  state.searchReachable = page.reachable ?? page.total;
  state.searchOffset = page.offset;
  state.searchPageSize = pageSize;
  state.searchMs = Math.round(performance.now() - t0);
  state.items = page.items;
  state.filtered = [...page.items].sort(sortCmpFor(state.cfg?.sortMode || 'nameAsc'));
  resetSelection();
  clearPreviewPool();
  updateStats();
  renderVirtual();
}

/** 搜索范围按钮文案与高亮（两个分栏同步） */
function syncSearchScopeUI() {
  const global = (state.cfg?.searchScope || 'dir') === 'global';
  for (let i = 0; i < 2; i++) {
    const btn = paneEls[i].get('searchScope');
    if (!btn) continue;
    btn.textContent = global ? '全盘' : '本目录';
    btn.classList.toggle('is-global', global);
    btn.title = global
      ? '全盘搜索（用 NTFS 索引；点击切回本目录）'
      : '仅搜索当前目录（点击切换为全盘）';
  }
}

/** 1 分钟热缓存：离开全盘后延迟释放，短时间内切回可直接命中 */
let indexIdleTimer = 0;
function scheduleIndexIdleUnload() {
  clearTimeout(indexIdleTimer);
  indexIdleTimer = setTimeout(() => {
    invoke('search_index_unload')
      .then(() => { state.searchReady = false; renderSearchIndexUI(); })
      .catch(() => {});
  }, 60 * 1000);
}

/** 切换搜索范围并立即重新过滤 */
function setSearchScope(next) {
  state.cfg.searchScope = next;
  state.searchOffset = 0;
  state.searchKey = '';
  syncSearchScopeUI();
  saveCfg();
  if (next === 'global') {
    clearTimeout(indexIdleTimer); // 热缓存期内回到全盘：取消释放
    // 只有切到全盘才加载索引（省内存）
    invoke('search_index_ensure')
      .then((st) => {
        state.searchStatus = st;
        state.searchReady = st.phase === 'ready';
        renderSearchIndexUI();
        if (state.searchReady) applyFilter();
        else setStatus(state.searchStatus?.message || '正在加载全盘索引…');
      })
      .catch(() => {});
  } else {
    globalSearchSeq++;
    // 1 分钟内再切回全盘走热缓存；超时后释放索引内存
    scheduleIndexIdleUnload();
  }
  applyFilter();
}

/** 全盘结果 → 在本软件内跳到文件所在目录并选中（不调用资源管理器） */
function revealItemDir(item) {
  const dir = item.path.replace(/[\\/][^\\/]+$/, '');
  state.cfg.searchScope = 'dir';
  syncSearchScopeUI();
  saveCfg();
  $('searchInput').value = '';
  state.searchMode = 'dir';
  state.pendingReveal = item.path;
  openDirectory(dir);
}

const kindRank = (it) => ({ folder: 0, image: 1, video: 2, audio: 3 }[it.kind] ?? 4);

/** 清空选择（目录/筛选变化时调用） */
function resetSelection() {
  state.selected = -1;
  state.selection = new Set();
  state.selVersion++;
}

function updateStats() {
  const n = state.filtered.length;
  if (state.searchMode === 'global') {
    const mode = state.cfg?.sortMode || 'nameAsc';
    const pageOnly = ['sizeAsc', 'sizeDesc', 'modifiedAsc', 'modifiedDesc', 'resAsc', 'resDesc', 'durAsc', 'durDesc'].includes(mode);
    $('statCount').textContent =
      `全盘命中 ${state.searchTotal ?? n} 项 · 本页 ${n} 项 · ${state.searchMs ?? 0}ms`
      + (pageOnly ? ' · 大小/时间/分辨率/时长排序仅本页' : '');
    $('statPath').textContent = '全盘搜索结果';
    // 翻页控件（可翻页数受收集上限约束，显示总命中不受影响）
    const size = state.searchPageSize || 200;
    const reachable = state.searchReachable ?? state.searchTotal ?? 0;
    const pages = Math.max(1, Math.ceil(reachable / size));
    const cur = Math.min(pages, Math.floor((state.searchOffset || 0) / size) + 1);
    const pager = $('searchPager');
    if (pager) {
      pager.hidden = false;
      pager.title = `全盘命中 ${state.searchTotal ?? 0} 项 · 每页 ${size} 项`;
      const inp = $('searchPageInput');
      // 输入过程中不要覆盖用户正在编辑的页码
      if (inp && document.activeElement !== inp) inp.value = String(cur);
      $('searchPageInfo').textContent = `/ ${pages}`;
      $('searchFirst').disabled = cur <= 1;
      $('searchPrev').disabled = cur <= 1;
      $('searchNext').disabled = cur >= pages;
      $('searchLast').disabled = cur >= pages;
    }
    syncBottomPager();
    updateSelStatus();
    return;
  }
  const pager = $('searchPager');
  if (pager) pager.hidden = true;
  syncBottomPager();
  const dir = state.filtered.filter((i) => i.kind === 'folder').length;
  const img = state.filtered.filter((i) => i.kind === 'image').length;
  const vid = state.filtered.filter((i) => i.kind === 'video').length;
  const aud = state.filtered.filter((i) => i.kind === 'audio').length;
  $('statCount').textContent = `共 ${n} 项（夹 ${dir} · 图 ${img} · 视 ${vid} · 音 ${aud}）`;
  $('statPath').textContent = state.currentDir;
  updateSelStatus();
}

/** 选择状态提示（多选时显示数量） */
function updateSelStatus() {
  const sel = state.selection.size;
  const item = state.filtered[state.selected];
  $('statSel').textContent = sel > 1
    ? `已选中 ${sel} 项`
    : (item ? `已选中: ${item.name}` : '');
}


// ═══════════════ 虚拟滚动渲染 ═══════════════
const GAP = 12;
const cellH = () => (state.cfg?.thumbSize ?? 160) + GAP + 22;

function gridCols() {
  const w = content.clientWidth || 800;
  const size = state.cfg?.thumbSize ?? 160;
  return Math.max(1, Math.floor(w / (size + GAP)));
}

// 渲染签名：行范围/选中/尺寸等未变时（overscan 行内滚动、画廊纯滚动）
// 跳过 innerHTML 全量重建 —— 滚动流畅度与预览视频存活的关键
let lastRenderSig = '';
let lastGallerySigBase = ''; // 画廊签名去掉容器宽度后的部分：仅宽度变化时原地重排而不重建
let lastFilteredRef = null;

/** 强制下次 renderVirtual 全量重建（缩略图缓存清理等签名感知不到的变化） */
function invalidateRender() {
  lastRenderSig = '';
}

/** L70/L318-7：画廊模式列宽（缩放滑块 → 行高基准）
 *  · 量化到离散区间，避免小范围滑动频繁切换每行卡片数
 *  · 最大缩放 → 仅 1 张/行；最小缩放 → 多张/行（随容器宽度动态）
 */
const GALLERY_SIZE_STEPS = [60, 80, 100, 120, 145, 170, 200, 230, 265, 300];
function quantizeGallerySize(size) {
  return GALLERY_SIZE_STEPS.reduce((p, c) =>
    Math.abs(c - size) < Math.abs(p - size) ? c : p);
}
function galleryColW(size) {
  const innerW = (content.clientWidth || 800) - GALLERY_PAD * 2;
  const qs = quantizeGallerySize(size);
  const t = (qs - 60) / (300 - 60); // 0..1
  const minH = 100;                 // 最小行高 → 多列
  const maxH = innerW * 0.82;       // 最大行高 → 1 张/行（竖屏也撑满宽度）
  return Math.max(minH, minH + (maxH - minH) * t);
}

/** L80：缩放状态按视图独立（网格用 thumbSize / 列表用 listThumbSize / 画廊用 galleryThumbSize） */
function activeThumbSize() {
  if (state.cfg?.viewMode === 'gallery') return state.cfg.galleryThumbSize ?? 260;
  if (state.cfg?.viewMode === 'list') return state.cfg.listThumbSize ?? 48;
  return state.cfg?.thumbSize ?? 160;
}
function setActiveThumbSize(v) {
  if (state.cfg.viewMode === 'gallery') state.cfg.galleryThumbSize = v;
  else if (state.cfg.viewMode === 'list') state.cfg.listThumbSize = v;
  else state.cfg.thumbSize = v;
}

/** 缩放滑块可调范围（画廊沿用设置里的缩放范围；列表与图标视图各自独立且范围更大） */
const zoomMin = () => state.cfg?.zoomMin ?? 60;
const zoomMax = () => state.cfg?.zoomMax ?? 240;
const LIST_ZOOM_MIN = 30;
const LIST_ZOOM_MAX = 400;
const GRID_ZOOM_MIN = 40;
const GRID_ZOOM_MAX = 400;
function activeZoomRange() {
  if (state.cfg?.viewMode === 'list') return [LIST_ZOOM_MIN, LIST_ZOOM_MAX];
  if (state.cfg?.viewMode === 'grid') return [GRID_ZOOM_MIN, GRID_ZOOM_MAX];
  return [Math.min(zoomMin(), zoomMax()), Math.max(zoomMin(), zoomMax())];
}
function applyZoomRange() {
  const [zmin, zmax] = activeZoomRange();
  const s = $('zoomSlider');
  s.min = zmin; s.max = zmax;
  s.step = state.cfg?.viewMode === 'list' ? 2 : 10; // 列表行高需要更细的步进
  // 当前缩放值超出新范围时收拢
  const cur = activeThumbSize();
  const cl = Math.min(zmax, Math.max(zmin, cur));
  if (cl !== cur) { setActiveThumbSize(cl); s.value = cl; }
}
/** 列表行高（由缩放滑块控制；默认 48） */
function listRowH() {
  const v = Number(state.cfg?.listThumbSize);
  return Math.max(LIST_ZOOM_MIN, Math.min(LIST_ZOOM_MAX, Number.isFinite(v) && v > 0 ? v : 48));
}
/** 列表缩略图边长（随行高缩放，同时受名称列宽度约束，保证文件名仍可见） */
function listThumbPx(rowH = listRowH()) {
  const nameCap = Math.max(48, listColWidth('name') - 100);
  return Math.max(22, Math.min(320, Math.round(rowH - 12), nameCap));
}
/** 列表文字大小（随行高缩放，避免超大行时文字过小） */
function listRowFontPx(rowH = listRowH()) {
  return Math.round(Math.min(18, Math.max(13, rowH * 0.28)) * 100) / 100;
}

function renderVirtual() {
  syncListHeader(); // 列表表头显隐 / 排序指示（网格与画廊视图下自动隐藏）
  const scrollTop = scroller.scrollTop;
  const viewH = scroller.clientHeight;
  const total = state.filtered.length;
  const size = activeThumbSize(); // L80：缩放状态按视图独立
  const overscan = state.cfg?.overscan ?? 2;

  if (total === 0) {
    // 未选择根目录：欢迎空态；已选目录：无匹配提示
    recycleAutoPreviews();
    content.style.height = '100%'; // 撑满可视区，让欢迎内容垂直居中
    content.innerHTML = !state.currentDir
      ? `<div class="welcome-wrap">
           <!-- L132：文件区顶部磁盘栏（图标与文件夹一样大，显示磁盘名称，点击打开） -->
           <div id="welcomeDrives" class="welcome-drivebar"></div>
           <div class="welcome-hero">
             <svg class="w-16 h-16 accent-icon opacity-80" viewBox="0 0 24 24" fill="currentColor">
               <path d="M12 2C8 7 4 10.5 4 15a8 8 0 1 0 16 0c0-4.5-4-8-8-13z"/></svg>
             <p class="text-base font-semibold">欢迎使用 Rainver 落雨影音</p>
             <p class="text-sm opacity-60 max-w-md leading-relaxed">
               从左侧目录树选择磁盘或文件夹（会自动定位到当前位置），或
               <button id="welcomePick" class="underline hover:opacity-100 opacity-80" style="color:var(--accent)">选择一个文件夹</button>
               开始浏览你的图片 / 视频 / 音频收藏<br/>
               顶部「+」可新建标签页；也可将目录树节点拖入「收藏」区
             </p>
           </div>
         </div>`
      : `<div class="welcome-hero"><p class="text-sm opacity-50">没有匹配的项目</p></div>`;

    const wp = $('welcomePick');
    if (wp) wp.addEventListener('click', pickRoot);
    // L149：磁盘卡片 = 图标+容量进度条横卡，下方显示卷标和盘符
    const wdNode = $('welcomeDrives');
    if (wdNode) {
      invoke('list_drives').then((drives) => {
        wdNode.innerHTML = drives.map((d) => {
          const used = d.total > 0 ? d.total - d.free : 0;
          const pct = d.total > 0 ? Math.max(2, Math.round((used / d.total) * 100)) : 0;
          const letter = d.path.replace(/[\\/]/g, '');
          const capTxt = d.total > 0 ? `${fmtSize(used)} / ${fmtSize(d.total)}` : '';
          return `
          <button class="drive-card" data-drive="${escapeAttr(d.path)}" title="${escapeAttr(d.name)}">
            <div class="drive-card-inner">
              <img class="drive-card-icon" src="./disk.ico" alt="" draggable="false" />
              <div class="drive-card-info">
                <span class="drive-card-cap">${capTxt}</span>
                <div class="drive-card-bar"><div style="width:${pct}%"></div></div>
              </div>
            </div>
            <span class="drive-card-bottom">${escapeHtml(d.name)} (${letter})</span>
          </button>`;
        }).join('');
        wdNode.querySelectorAll('button[data-drive]').forEach((b) => {
          b.addEventListener('click', () => openDirectory(b.dataset.drive));
        });
      }).catch(() => {});
    }
    lastRenderSig = 'empty';
    lastGallerySigBase = '';
    return;
  }

  let html = '';
  let sig;
  let sigBase = '';
  let vlog = '';
  if ((state.cfg?.viewMode ?? 'grid') === 'grid') {
    // L41：文件夹与媒体分离 —— 文件夹只渲染顶部紧凑小图标条，
    // 不再与媒体卡片共享网格尺寸
    const folderIdxs = [];
    const mediaIdxs = [];
    for (let i = 0; i < total; i++) {
      (state.filtered[i].kind === 'folder' ? folderIdxs : mediaIdxs).push(i);
    }
    const cols = Math.max(1, gridCols());
    const mediaRows = Math.ceil(mediaIdxs.length / cols);
    const h = cellH();

    // 图标条排版（与 CSS 对齐）：item 宽 76 / 高 73，间距 6，条内左右 padding 10
    const W = content.clientWidth || 800;
    const perRow = Math.max(1, Math.floor((W - 14) / 82));
    const fRows = Math.ceil(folderIdxs.length / perRow);
    // F = strip padding 16 + 行*73 + (行-1)*6 = 行*79 + 10
    const folderH = fRows ? fRows * 79 + 10 : 0;

    content.style.height = (folderH + mediaRows * h) + 'px';

    // 文件夹条：始终位于顶部（数量少，随签名重建）
    let stripHtml = '';
    if (folderIdxs.length) {
      stripHtml = `<div class="folder-strip">${folderIdxs.map(folderChip).join('')}</div>`;
    }

    // 媒体可视窗口：整体下移 folderH
    const startRow = Math.max(0, Math.floor((scrollTop - folderH) / h) - overscan);
    const endRow = Math.min(
      mediaRows,
      Math.ceil((scrollTop + viewH - folderH) / h) + overscan,
    );
    sig = `g|${total}|${cols}|${startRow}|${endRow}|${state.selVersion}|${size}|${overscan}|${folderIdxs.length}|${perRow}`;
    let cards = '';
    for (let r = startRow; r < endRow; r++) {
      for (let c2 = 0; c2 < cols; c2++) {
        const mi = r * cols + c2;
        if (mi >= mediaIdxs.length) break;
        const i = mediaIdxs[mi];
        cards += gridCard(state.filtered[i], i, c2 * (size + GAP), r * h);
      }
    }
    html = stripHtml
      + `<div id="gridLayer" style="transform:translateY(${folderH}px)">${cards}</div>`;
    vlog = `grid rebuild scroll=${scrollTop} viewH=${viewH} W=${W} h=${h} folderH=${folderH} rows[${startRow},${endRow})/${mediaRows} cols=${cols}`;
  } else if (state.cfg?.viewMode === 'list') {
    const rowH = listRowH();
    content.style.height = total * rowH + 'px';
    const start = Math.max(0, Math.floor(scrollTop / rowH) - overscan * 2);
    const end = Math.min(total, Math.ceil((scrollTop + viewH) / rowH) + overscan * 2);
    sig = `l|${total}|${start}|${end}|${state.selVersion}|${overscan}|${state.cfg?.listViewMeta !== false ? 1 : 0}|${rowH}`;
    for (let i = start; i < end; i++) html += listRow(state.filtered[i], i, i * rowH, rowH);
  } else {
    // 画廊模式（L236）：行优先排列——先从左到右填满一行，再换行向下。
    // 卡片绝对定位（位置由 layoutGalleryNow 计算），无虚拟化。
    // L318 bug 修复：重建 innerHTML 前锁定 content 高度，避免 .gallery-rows 高度为 0
    // 的瞬间导致 scroller.scrollTop 被浏览器钳制回 0。
    if (!content.style.height) content.style.height = (scroller.scrollHeight || content.clientHeight) + 'px';
    // L36：扩大缩放范围；size>320 后斜率加大，最大(800)→列宽 1920，
    // 常见 1080p~4K 窗口均只显示 1 张
    const colW = galleryColW(size);
    // 画廊视图只展示可预览的媒体（文件夹/其他文件不参与，「仅显示媒体文件」开关不影响画廊）
    const tiles = [];
    state.filtered.forEach((it, i) => {
      if (it.kind === 'image' || it.kind === 'video' || it.kind === 'audio') tiles.push(galleryTile(it, i, colW));
    });
    sigBase = `y|${total}|${state.selVersion}|${size}|${state.galleryVer || 0}`;
    sig = `${sigBase}|${Math.round(content.clientWidth)}`;
    html = `<div class="gallery-rows">` + tiles.join('') + `</div>`;

  }

  // 签名未变：内容一致，跳过 DOM 重建（滚动零成本，预览视频原地存活）
  if (sig === lastRenderSig && state.filtered === lastFilteredRef) {
    scheduleAutoPreviews();
    return;
  }
  // 画廊只有容器宽度变化（进入/退出沉浸、进入表演、窗口宽度变化）：
  // 不重建 DOM，原地重新排版即可，预览视频与控制条保持存活，不会回落成封面
  if (sigBase && sigBase === lastGallerySigBase && state.filtered === lastFilteredRef) {
    layoutGalleryNow();
    content.style.height = ''; // 高度交还给 .gallery-rows，避免拉伸后滚动被钳制
    lastRenderSig = sig;
    scheduleAutoPreviews();
    return;
  }
  recycleAutoPreviews(); // innerHTML 替换会销毁 video：先回收入池供重挂复用
  // L318：保存滚动位置，画廊模式重建后恢复（防止偶发回到顶部）
  const savedScrollTop = scroller.scrollTop;
  content.innerHTML = html;
  if (state.cfg?.viewMode === 'gallery') {
    layoutGalleryNow(); // L236：行优先定位
    // 锁定高度已由 .gallery-rows 接管，清掉内联 height 让其随内容自适应
    content.style.height = '';
    scroller.scrollTop = savedScrollTop;
  }
  requestThumbs();
  requestFullImgs(); // L155：画廊图片视口内原质量加载
  prefetchGallerySizes(); // 画廊：提前让视口外 10 张卡片按真实尺寸定型
  scheduleAutoPreviews();
  lastRenderSig = sig;
  lastGallerySigBase = sigBase;
  lastFilteredRef = state.filtered;
  if (vlog) jsDiag(vlog);
}

/// [临时取证] 前端诊断日志（写控制台）
function jsDiag(msg) {
  console.log('[diag]', msg);
}

/** 文件夹占位图标（不走缩略图管线）—— L69：文件区实心淡蓝色 */
const FOLDER_ICO = '<svg viewBox="0 0 24 24"><path fill="#7dd3fc" stroke="#38bdf8" stroke-width="0.6" d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';

// L133：缩略图缓存按请求尺寸分键（默认尺寸键为原 path；大尺寸带 \u0000s{size} 后缀）
function thumbKey(path, size = 512) { return size === 512 ? path : `${path}\u0000s${size}`; }
function thumbGet(path, size = 512) { return state.thumbCache.get(thumbKey(path, size)); }
/** 取该路径任意尺寸的已缓存条目（元数据用：默认缺失时找大尺寸条目） */
function thumbAny(path) {
  const d = state.thumbCache.get(path);
  if (d) return d;
  const pfx = `${path}\u0000s`;
  for (const [k, v] of state.thumbCache) {
    if (k.startsWith(pfx)) return v;
  }
  return undefined;
}
/** L133/L146：画廊缩略图请求尺寸：列宽×dpr，钳制 [512,2400] */
function galleryReq() {
  const colW = galleryColW(state.cfg?.galleryThumbSize ?? 260);
  return Math.max(512, Math.min(2400, Math.round(colW * (window.devicePixelRatio || 1))));
}

// 已有缓存 → 直接内联 <img>（滚动重渲染不再闪烁，也不必再走 IPC/替换流程）
// reqSize：画廊模式传大尺寸（L133），缺省 512
function thumbHtml(item, cls, style = '', reqSize = 512) {
  // 文件夹：直接画图标（不产生 data-thumb 骨架，避免被缩略图队列当媒体处理）
  if (item.kind === 'folder') {
    return `<div class="folder-thumb ${cls}"${style ? ` style="${style}"` : ''}>${FOLDER_ICO}</div>`;
  }
  // 其他文件（「仅显示媒体文件」关闭时）：通用文件图标，不进缩略图队列
  if (item.kind === 'other') {
    return `<div class="folder-thumb ${cls}"${style ? ` style="${style}"` : ''}>${kindIcon('other')}</div>`;
  }
  // L146：必须先查「精确尺寸」缓存；只有精确命中才能不带 data-thumb 直接出图。
  // 否则即便已有 512 小图，也要带着 data-thumb/data-size 渲染，
  // 让懒加载继续把大尺寸请求回来（修复"小图拉伸→永远模糊"）。
  const exact = thumbGet(item.path, reqSize);
  const t = exact || thumbAny(item.path);
  if (t) {
    const needLarge = reqSize !== 512 && !exact;
    const lazyAttr = needLarge
      ? ` data-thumb="${escapeAttr(item.path)}" data-kind="${item.kind}" data-size="${reqSize}"`
      : '';
    return `<img class="${cls}" src="${t.url}" alt="" loading="lazy" decoding="async" draggable="false"${lazyAttr}${style ? ` style="${style}"` : ''}>`;
  }
  // 音频：先用音频图标占位；有内嵌封面时由缩略图回调替换成封面图
  if (item.kind === 'audio') {
    return `<div class="audio-thumb ${cls}" data-thumb="${escapeAttr(item.path)}" data-kind="audio"${style ? ` style="${style}"` : ''}>${AUDIO_ICO}</div>`;
  }
  const sizeAttr = reqSize !== 512 ? ` data-size="${reqSize}"` : '';
  return `<div class="skeleton ${cls}" data-thumb="${escapeAttr(item.path)}" data-kind="${item.kind}"${sizeAttr}${style ? ` style="${style}"` : ''}></div>`;
}

// 视频时长角标：缓存有值直接显示，否则占位并由懒加载回调回填

function durBadgeHtml(item) {
  if (item.kind !== 'video') return '';
  const t = thumbAny(item.path);
  const txt = t?.duration ? fmtDur(t.duration) : '…';
  return `<span class="badge-duration" data-dur="${escapeAttr(item.path)}">${txt}</span>`;
}

/** 卡片占位宽高比：优先缩略图元数据（含后端读回的媒体宽高），未知用默认 */
function ratioCss(item) {
  if (item.kind === 'video' || item.kind === 'image') {
    const t = thumbAny(item.path);
    const w = t?.w || item.width;
    const h = t?.h || item.height;
    if (w > 0 && h > 0) return `${w} / ${h}`;
  }
  return item.kind === 'video' ? '16 / 9' : '1 / 1';
}

/** 角标（时长/类型）贴在缩略图内，避免压住卡片下方的文件名
 *  gallery: 画廊视图下图片不显示类型图标（L64） */
function badgesHtml(item, gallery = false) {
  const typeIco = (gallery && item.kind === 'image') ? '' : `<span class="badge-type">${kindIcon(item.kind)}</span>`;
  return `${durBadgeHtml(item)}${typeIco}`;
}

// L41：网格视图文件夹紧凑小图标（顶部图标条内使用）
function folderChip(idx) {
  const item = state.filtered[idx];
  const sel = state.selection.has(idx) ? ' selected' : '';
  return `
  <div class="folder-item${sel}" data-idx="${idx}" title="${escapeAttr(item.name)}">
    <span class="fi-icon">${FOLDER_ICO}</span>
    <span class="fi-name">${escapeHtml(item.name)}</span>
  </div>`;
}

function gridCard(item, idx, x, y) {
  const size = state.cfg?.thumbSize ?? 160;
  const sel = state.selection.has(idx) ? ' selected' : '';
  const name = escapeHtml(item.name);
  const sub = item.kind === 'audio'
    ? `<div class="px-1.5 pb-1 text-[11px] opacity-60 truncate">${escapeHtml(item.artist || '未知艺术家')} · ${escapeHtml(item.album || '未知专辑')}</div>`
    : '';
  return `
  <div class="media-card${sel}" data-idx="${idx}" style="position:absolute;left:${x}px;top:${y}px;width:${size}px">
    <div class="thumb-box">${thumbHtml(item, 'thumb')}${badgesHtml(item)}</div>
    <div class="px-1.5 py-1 text-xs truncate" title="${name}">${name}</div>
    ${sub}
  </div>`;
}

function listRow(item, idx, y, rowH = listRowH()) {
  const sel = state.selection.has(idx) ? ' selected' : '';
  const name = escapeHtml(item.name);
  const thumbPx = listThumbPx(rowH);
  // L341：列表视图信息列（修改时间 / 分辨率 / 时长），设置项可整体关闭
  const meta = state.cfg?.listViewMeta !== false;
  let metaHtml = '';
  if (meta) {
    const t = (item.kind === 'video' || item.kind === 'image') ? thumbAny(item.path) : null;
    const w = t?.w || item.width, h = t?.h || item.height;
    const res = (w > 0 && h > 0) ? `${w}×${h}` : '';
    const dur = (item.kind === 'audio' || item.kind === 'video') ? fmtDur(item.duration) : '';
    metaHtml =
      `<span class="lr-cell lr-modified">${item.kind === 'folder' ? '' : fmtDate(item.modified)}</span>` +
      `<span class="lr-cell lr-res">${res}</span>` +
      `<span class="lr-cell lr-dur">${dur}</span>`;
  }
  const ext = extOf(item);
  return `
  <div class="media-row${sel}" data-idx="${idx}" style="position:absolute;left:0;right:0;top:${y}px;height:${rowH}px;font-size:${listRowFontPx(rowH)}px">
    <div class="lr-name">${thumbHtml(item, 'rounded-md', `width:${thumbPx}px;height:${thumbPx}px;flex-shrink:0`)}<span class="lr-text" title="${name}">${name}</span></div>
    <span class="lr-cell lr-path" title="${escapeAttr(item.path)}">${escapeHtml(item.path)}</span>
    ${metaHtml}
    <span class="lr-cell lr-size">${item.kind === 'folder' ? '' : fmtSize(item.size)}</span>
    <span class="lr-cell lr-ext">${ext ? escapeHtml(ext.toUpperCase()) : ''}</span>
    <span class="lr-cell lr-kind"><span class="lr-kind-pill is-${item.kind}"><span class="lr-kind-ico">${kindIcon(item.kind)}</span><span class="lr-kind-text">${kindLabel(item.kind)}</span></span></span>
  </div>`;
}

/** 列表表头：显隐 + 排序指示（跟随当前聚焦分栏的视图与排序状态） */
function syncListHeader() {
  const header = $('listHeader');
  if (!header) return;
  const show = (state.cfg?.viewMode ?? 'grid') === 'list'
    && (!!state.currentDir || state.filtered.length > 0);
  header.hidden = !show;
  if (!show) return;
  const metaSig = state.cfg?.listViewMeta !== false ? 'm1' : 'm0';
  if (header.dataset.sig !== metaSig) {
    header.innerHTML = visibleListCols().map((c) => `
    <div class="list-th is-${c.align || 'left'}" data-field="${c.field}" title="点击按「${c.label}」排序">
      <span class="list-th-label">${c.label}</span>
      <span class="list-th-arrow"></span>
      <span class="list-col-resizer" data-col="${c.key}" title="拖动调整列宽 · 双击恢复默认"></span>
    </div>`).join('');
    header.dataset.sig = metaSig;
  }
  const { field, dir } = listSortInfo();
  header.querySelectorAll('.list-th').forEach((th) => {
    const on = th.dataset.field === field;
    th.classList.toggle('is-sorted', on);
    th.classList.toggle('desc', on && dir < 0);
  });
}

// 画廊卡片：占位框按媒体宽高比（完整显示不裁剪）；文件名默认隐藏，悬浮显示在卡片顶部
// L236：colW 给定时直接内联宽高/位置初值，避免首帧跳动（位置随后由 layoutGalleryNow 校正）
function galleryTile(item, idx, colW = 0) {
  const name = escapeHtml(item.name);
  const sel = state.selection.has(idx) ? ' selected' : '';
  const wStyle = colW ? ` width:${colW}px;` : '';
  return `
  <div class="media-card gallery-card${sel}" data-idx="${idx}" style="position:absolute;${wStyle}">
    <div class="thumb-box" style="aspect-ratio:${ratioCss(item)}"${item.kind === 'image' ? ` data-fullimg="${escapeAttr(item.path)}"` : ''}>${thumbHtml(item, 'gallery-thumb', '', galleryReq())}${badgesHtml(item, true)}</div>
    <div class="gallery-name" title="${name}">${name}</div>
  </div>`;
}

// ─── L236/L250：画廊行优先布局（对齐行：每行卡片等高、宽度按比例填满整行，上下相连无大片背景） ───
const GALLERY_PAD = 14;
function galleryGapPx() { return state.cfg?.galleryGap ?? 14; }
/** 卡片媒体区宽高比（数值 w/h），与 ratioCss 的默认值保持一致 */
function itemRatioNum(item) {
  if (item.kind === 'video' || item.kind === 'image') {
    const t = thumbAny(item.path);
    const w = t?.w || item.width;
    const h = t?.h || item.height;
    if (w > 0 && h > 0) return w / h;
  }
  return item.kind === 'video' ? 16 / 9 : 1;
}
/** 就地重排画廊卡片（不重建 DOM，正在自动预览的视频不受影响）。
 *  排列方案（state.cfg.galleryLayout）：
 *  · justified 对齐行：每行卡片等高、按比例缩放正好填满整行（默认）
 *  · optimal  视口最优化：DP 选断点，行缩放偏离 1 最小（竖图不被压太小、横图不被撑太大）
 *  · natural  自然行：不放大，按基准尺寸左对齐排满换行
 *  · masonry  瀑布流：列宽固定，顺序填入最矮列
 *  · balanced 平衡瀑布流：贪心填列后做列间搬移修正，各列总高度差最小
 *  · hero     行首大图：每行首卡放大，其余卡按同行高度匹配剩余宽度 */
function layoutGalleryNow() {
  const m = content.querySelector('.gallery-rows');
  if (!m) return;
  const gap = galleryGapPx();
  // 基准尺寸由缩放滑块决定（行方案=基准行高，列方案=基准列宽）
  const base = galleryColW(state.cfg?.galleryThumbSize ?? 260);
  const innerW = (content.clientWidth || m.clientWidth || scroller.clientWidth) - GALLERY_PAD * 2;
  const layout = state.cfg?.galleryLayout ?? 'justified';

  const cards = [...m.children];
  const items = cards.map((card) => {
    const item = state.filtered[Number(card.dataset.idx)];
    const ratio = item ? itemRatioNum(item) : 1;
    return { card, ratio, natW: base * ratio }; // 基准行高下卡片的自然宽度
  });

  // 卡片就位 + thumb-box 填满卡片（覆盖原 aspect-ratio，由 object-fit 保证媒体不变形）
  const place = (it, x, y, w, h) => {
    it.card.style.width = w + 'px';
    it.card.style.height = h + 'px';
    it.card.style.left = x + 'px';
    it.card.style.top = y + 'px';
    const box = it.card.querySelector('.thumb-box');
    if (box) { box.style.aspectRatio = 'auto'; box.style.height = '100%'; box.style.width = '100%'; }
  };

  // ── 列方案：瀑布流 / 平衡瀑布流 ──
  if (layout === 'masonry' || layout === 'balanced') {
    const cols = Math.max(1, Math.round((innerW + gap) / (base + gap)));
    const colW = (innerW - (cols - 1) * gap) / cols;
    const colH = new Array(cols).fill(GALLERY_PAD);
    const colItems = Array.from({ length: cols }, () => []);
    for (const it of items) {
      let c = 0;
      for (let i = 1; i < cols; i++) if (colH[i] < colH[c]) c = i;
      const h = colW / it.ratio;
      colItems[c].push({ it, h });
      colH[c] += h + gap;
    }
    if (layout === 'balanced' && cols > 1) {
      // 修正：把最高列的队尾卡片搬到最矮列，若能缩小高度差则接受（保持列内顺序）
      for (let n = 0; n < items.length; n++) {
        let hi = 0, lo = 0;
        for (let i = 1; i < cols; i++) {
          if (colH[i] > colH[hi]) hi = i;
          if (colH[i] < colH[lo]) lo = i;
        }
        const range = colH[hi] - colH[lo];
        if (range <= gap + 1) break;
        const tail = colItems[hi][colItems[hi].length - 1];
        if (!tail) break;
        // 搬移后新高差更小才执行（队尾元素是唯一能不动其他卡位置的搬移对象）
        const newHi = colH[hi] - tail.h - gap;
        const newLo = colH[lo] + tail.h + gap;
        const newRange = Math.max(newHi, newLo) - Math.min(newHi, newLo);
        if (newRange >= range) break;
        colItems[hi].pop();
        colItems[lo].push(tail);
        colH[hi] = newHi;
        colH[lo] = newLo;
      }
    }
    let maxH = 0;
    for (let c = 0; c < cols; c++) {
      let y = GALLERY_PAD;
      for (const { it, h } of colItems[c]) {
        place(it, GALLERY_PAD + c * (colW + gap), y, colW, h);
        y += h + gap;
      }
      maxH = Math.max(maxH, colH[c]);
    }
    m.style.height = (maxH - gap + GALLERY_PAD) + 'px';
    return;
  }

  // ── 行首大图：行首卡放大占约 55% 行宽，其余卡缩放适配、正好填满整行（含右侧空白） ──
  if (layout === 'hero') {
    const minH = base * 0.5, maxH = base * 2.2;
    let y = GALLERY_PAD;
    let i = 0;
    const placeAlone = (it) => { // 末行不拉伸：按原始尺寸左对齐
      const w = Math.min(it.natW, innerW);
      place(it, GALLERY_PAD, y, w, w / it.ratio);
      y += w / it.ratio + gap;
    };
    while (i < items.length) {
      const hero = items[i];
      if (i + 1 >= items.length) { placeAlone(hero); i++; continue; }
      // 选同行 trailing 卡数 k：行高 H = (innerW − k·gap) / (hero比例 + Σ比例)，
      // H 随 k 单调下降——过高继续加卡，过矮停止；取首卡宽度占比最接近 55% 的 k
      let sumR = 0, bestK = -1, bestScore = Infinity, fallbackK = -1;
      for (let k = 1; i + k < items.length; k++) {
        sumR += items[i + k].ratio;
        const H = (innerW - k * gap) / (hero.ratio + sumR);
        if (H > maxH) continue;
        if (H < minH) break;
        fallbackK = k;
        const score = Math.abs((H * hero.ratio) / innerW - 0.55);
        if (score < bestScore) { bestScore = score; bestK = k; }
      }
      const k = bestK >= 0 ? bestK : fallbackK;
      if (k < 0) { placeAlone(hero); i++; continue; } // 极端比例：行首卡单独成行
      let sumR2 = 0;
      for (let t = 1; t <= k; t++) sumR2 += items[i + t].ratio;
      const H = (innerW - k * gap) / (hero.ratio + sumR2);
      let x = GALLERY_PAD;
      for (let t = 0; t <= k; t++) {
        const it = items[i + t];
        const w = H * it.ratio;
        place(it, x, y, w, H);
        x += w + gap;
      }
      y += H + gap;
      i += k + 1;
    }
    m.style.height = (y - gap + GALLERY_PAD) + 'px';
    return;
  }

  // ── 自然行：不放大，基准尺寸左对齐 ──
  if (layout === 'natural') {
    let y = GALLERY_PAD, x = GALLERY_PAD;
    for (const it of items) {
      let w = it.natW, h = base;
      if (w > innerW) { w = innerW; h = innerW / it.ratio; } // 单卡超宽才缩
      if (x !== GALLERY_PAD && x + w - GALLERY_PAD > innerW) { y += base + gap; x = GALLERY_PAD; }
      place(it, x, y, w, h);
      x += w + gap;
    }
    m.style.height = (y + base + GALLERY_PAD) + 'px';
    return;
  }

  // ── 视口最优化：DP 断行，每张卡片都被照顾 —— 各行缩放贴近原始尺寸，
  //    末行同样允许 1.4 内拉伸并重罚右侧留白，避免末行孤悬 ──
  const buildRowsOptimal = () => {
    const n = items.length;
    const dp = new Array(n + 1).fill(Infinity);
    const cut = new Array(n + 1).fill(0);
    dp[n] = 0;
    for (let i = n - 1; i >= 0; i--) {
      let w = 0;
      for (let j = i; j < n && j - i < 24; j++) { // 单行最多 24 卡，防止 O(n²) 失控
        w += items[j].natW + (j > i ? gap : 0);
        const scale = (innerW - (j - i) * gap) / (w - (j - i) * gap);
        if (scale > 1.4 && j > i) continue; // 行太空：继续并入卡片（scale 随 j 单调降）
        if (scale < 0.5) break;             // 行太挤：再加更小，停止
        let cost;
        if (j === n - 1) {
          // 末行：同样允许 1.4 内拉伸；超过（右侧留白/孤悬）重罚
          cost = Math.abs(1 - Math.min(scale, 1.4)) + (scale > 1.4 ? 1 : 0);
        } else {
          // 中间行：偏离 1 惩罚，压得太小（<0.55）额外重罚
          cost = Math.abs(1 - Math.min(Math.max(scale, 0.55), 1.4));
          if (scale < 0.55) cost += 2;
        }
        const total = cost + dp[j + 1];
        if (total < dp[i]) { dp[i] = total; cut[i] = j + 1; }
      }
      if (!isFinite(dp[i])) { dp[i] = 2 + (dp[i + 1] ?? 0); cut[i] = i + 1; } // 单卡超宽兜底
    }
    const rows = [];
    for (let i = 0; i < n;) {
      const nxt = cut[i] > i ? cut[i] : i + 1;
      rows.push([i, nxt]); i = nxt;
    }
    return rows;
  };

  const flushRow = (rowItems, isLast, targetH, y) => {
    const n = rowItems.length;
    const totalGap = (n - 1) * gap;
    const rowNatW = rowItems.reduce((s, it) => s + it.natW, 0);
    // 按比例缩放使整行正好填满容器宽度；最后一行限制最大放大，避免单卡被拉得过大
    let scale = (innerW - totalGap) / rowNatW;
    if (isLast) scale = Math.min(scale, 1.4);
    scale = Math.min(scale, 1.4);
    const h = targetH * scale;
    let x = GALLERY_PAD;
    for (const it of rowItems) {
      const w = it.natW * scale;
      place(it, x, y, w, h);
      x += w + gap;
    }
    return h;
  };

  let y = GALLERY_PAD;
  if (layout === 'optimal' && items.length > 2) {
    const rows = buildRowsOptimal();
    rows.forEach(([a, b], k) => {
      y += flushRow(items.slice(a, b), k === rows.length - 1, base, y) + gap;
    });
  } else {
    // ── 对齐行（默认）：贪心填行 ──
    let row = [];
    let rowNatW = 0;
    const flush = (isLast) => {
      if (!row.length) return;
      y += flushRow(row, isLast, base, y) + gap;
      row = []; rowNatW = 0;
    };
    for (const it of items) {
      const projectedW = rowNatW + it.natW + (row.length ? gap : 0);
      if (row.length && projectedW > innerW) flush(false);
      row.push(it);
      rowNatW += it.natW;
    }
    flush(true);
  }

  m.style.height = (y - gap + GALLERY_PAD) + 'px';
}
let galleryLayoutRaf = 0;
function scheduleGalleryLayout() {
  if (galleryLayoutRaf) return;
  galleryLayoutRaf = requestAnimationFrame(() => { galleryLayoutRaf = 0; layoutGalleryNow(); });
}



// ═══════════════ 播放进度（续播 / 跨模式同步） ═══════════════
// 卡片预览、单一播放（<video>）共用同一份 path -> 秒 记录：
//   · 播放中持续写回（卡片 timeupdate / 播放器 timeupdate）
//   · 打开时按记录位置 seek（卡片 loadedmetadata / 播放器 loadedmetadata）
// 因此"返回上级 / 刷新 / 切视图 / 切换单一播放"都不会重头播放，
// 且同一文件在任何模式下的进度条读数都一致。
let progressDirty = false;
const PROGRESS_MAX_ENTRIES = 800;

function progressGet(path) {
  const v = state.progress?.[path];
  return typeof v === 'number' && isFinite(v) && v > 0 ? v : 0;
}

function progressSet(path, sec) {
  if (!path || !isFinite(sec) || sec <= 0) return;
  const rounded = Math.round(sec * 10) / 10;
  if (state.progress[path] === rounded) return;
  state.progress[path] = rounded;
  progressDirty = true;
}

/** 播放完毕：清掉该文件的续播记录（进度归零），下次播放从开头开始 */
function progressReset(path) {
  if (!path || !(path in state.progress)) return;
  delete state.progress[path];
  progressDirty = true;
}

// ─── 进度条双向同步：画廊卡片 ↔ 表演卡片（同文件的进度 UI 与 seek 实时互相对齐） ───
/** 元信息面板内嵌播放器实例（供卡片进度/状态同步共用） */
let infoVideo = null;
let infoVideoToken = 0;

/** 找同文件的其他播放实例：画廊 auto-preview 卡片（dataset.src）+ 表演池视频（_perfPath）+ 元信息面板播放器，排除自身 */
function peerVideosOf(path, srcVideo) {
  const out = [];
  for (const v of content.querySelectorAll('video.auto-preview')) {
    if (v.dataset.src === path && v !== srcVideo) out.push(v);
  }
  for (const v of document.querySelectorAll('#perfOverlay video')) {
    if (v._perfPath === path && v !== srcVideo) out.push(v);
  }
  if (infoVideo && infoVideo !== srcVideo && infoVideo.dataset.src === path && !out.includes(infoVideo)) {
    out.push(infoVideo);
  }
  return out;
}
/** 取视频对应进度条 UI（表演走 _perfCtrl，画廊走 thumb-box，元信息面板走 info-media） */
function seekUiOf(v) {
  const c = v._perfCtrl || v.closest('.thumb-box') || v.closest('.info-media');
  return c ? [c.querySelector('.player-seek-fill'), c.querySelector('.player-seek-knob')] : [];
}
function applySeekUi(v, p) {
  const [fill, knob] = seekUiOf(v);
  if (fill && knob) {
    fill.style.width = p * 100 + '%';
    knob.style.left = p * 100 + '%';
  }
}
/** 播放进度广播（timeupdate 驱动）：对端进度条 UI 跟随；对端暂停时画面位置也一并对齐
 *  （播放中的对端只动 UI 不动播放头，避免互相打断循环/起播节奏） */
function peerSyncProgress(path, sec, dur, srcVideo) {
  if (!path || !(dur > 0) || !(sec >= 0)) return;
  const p = Math.max(0, Math.min(1, sec / dur));
  // 覆盖层表演期间画廊背景被挂起：不再把播放头同步给画廊卡片，
  // 否则暂停的卡片会因 seek 不断换帧（看起来像还在播放）并触发冻结帧重绘
  const skipGallery = previewSuspend.perf;
  for (const v of peerVideosOf(path, srcVideo)) {
    if (skipGallery && v.classList.contains('auto-preview')) continue;
    applySeekUi(v, p);
    if (v.paused && v.duration > 0 && Math.abs(v.currentTime - sec) > 1.5) {
      try { v.currentTime = sec; } catch { /* 忽略 */ }
    }
  }
}
/** 用户在某处拖动进度结束：同文件其他实例（含表演中/画廊预览中）连播放头一起跳转 */
function peerSeekApply(path, sec, srcVideo) {
  if (!path || !(sec >= 0)) return;
  const skipGallery = previewSuspend.perf;
  for (const v of peerVideosOf(path, srcVideo)) {
    if (skipGallery && v.classList.contains('auto-preview')) continue;
    if (v.duration > 0) {
      try { v.currentTime = sec; } catch { /* 忽略 */ }
      applySeekUi(v, Math.max(0, Math.min(1, sec / v.duration)));
    }
  }
  // 记录进度按原始时间轴（重封装预览片段带 startSec 偏移）
  progressSet(path, sec + (Number(srcVideo?.dataset.startSec) || 0));
}

/** 立即落盘（隐藏/失焦/关闭预览/切目录等关键节点调用；平时由定时器节流） */
function flushProgress() {
  if (!progressDirty) return;
  progressDirty = false;
  pruneProgress();
  saveCfg();
}

function pruneProgress() {
  const keys = Object.keys(state.progress);
  if (keys.length <= PROGRESS_MAX_ENTRIES) return;
  for (const k of keys.slice(0, keys.length - PROGRESS_MAX_ENTRIES)) delete state.progress[k];
}

setInterval(flushProgress, 5000); // 播放中每 5s 落盘，避免 timeupdate 频率写盘

// ─── 视频卡片自动预览：进入视口即静音循环播放；悬浮显示进度条与音量 ───

// 受设置-行为「视频自动播放」开关控制；同时播放数量受上限约束（0 = 不限，
// 默认视野内全部播放）。性能设计（滚动不卡顿的关键）：
// 1. video 元素按 path 池化：虚拟滚动重建 DOM 前回收入池，重挂时直接复用
//    （src 已加载，appendChild 即续播，不重新调取/seek/起播）；
// 2. 滚动过程中暂停全部预览（保留当前帧），停止 250ms 后恢复；
// 3. 新建挂载每轮渐进进行，避免几十个解码器同一时刻启动的尖峰。
function autoPreviewLimit() {
  const n = Number(state.cfg?.videoAutoplayLimit) || 0;
  return n > 0 ? n : Infinity;
}

// 预览池：path -> { v, ctrl }；池内元素已从 DOM 摘下、暂停、src 保留
const PREVIEW_POOL_MAX = 32;
const previewPool = new Map();
let autoPreviewTimer = null;

// ─── 预览挂起：单一播放打开 / 窗口失焦 / 最小化 → 暂停列表预览（保留当前帧） ───
// 记录「状态」而不是「事件配对」：任一信号都能算出正确结果，并带 1.5s 兜底轮询，
// 因此不会因为某个 focus/visibility 事件丢失而永久停在暂停态
// （此前用原因集合配对，出现过"从最小化/后台返回后不恢复播放"）。
const previewSuspend = { viewer: false, window: false, perf: false };
const previewsSuspended = () => previewSuspend.viewer || previewSuspend.window || previewSuspend.perf;

// 窗口挂起时记录元信息面板 / 表演模式的播放现场，回前台续播
let infoSuspendWasPlaying = false;
let perfWasRunningOnSuspend = false;

// 预览器视频的窗口挂起快照：最小化/托盘会杀掉转码流，恢复时需要按记录点重建
let viewerSuspendState = null; // { idx, path, sec, wasPlaying, wasTranscode }
let viewerResuming = false;

function pauseAllCardPreviews() {
  clearTimeout(autoPreviewTimer); // 掐掉「滚动停止后恢复」的待触发回调，避免挂起期间再起播
  content.querySelectorAll('video.auto-preview').forEach((v) => v.pause());
}

// 覆盖层表演（瀑布流以外的所有模式）期间，画廊背景视频一律不允许播放：
// 捕获阶段拦截 play 事件，任何遗留/异步路径把它拉起都会立刻暂停，杜绝后台解码泄漏
content.addEventListener('play', (e) => {
  const v = e.target;
  if (previewSuspend.perf && v instanceof HTMLVideoElement && v.classList.contains('auto-preview')) {
    v.pause();
  }
}, true);

/** L37：仅暂停已完全离开视野（带 80px 余量）的预览，视野内播放不受影响 */
function pauseOffscreenPreviews() {
  if (previewsSuspended()) return;
  const view = scroller.getBoundingClientRect();
  // 表演自动滚动时与挂载/起播外扩带保持一致，视频刚离屏不急停（默认仅 80px）
  const m = 80 + perfPlayMargin();
  for (const v of content.querySelectorAll('video.auto-preview')) {
    if (v.paused) continue;
    const r = v.getBoundingClientRect();
    if (r.bottom < view.top - m || r.top > view.bottom + m) v.pause();
  }
}

/** 重算挂起态并应用：挂起 → 暂停 + 掐掉待恢复定时器；解除 → 对齐进度后恢复 */
function applyPreviewSuspension() {
  if (previewsSuspended()) {
    clearTimeout(autoPreviewTimer); // 掐掉"滚动停止后恢复"的待触发回调
    pauseAllCardPreviews();
  } else {
    alignVisiblePreviews();  // 单一播放/后台期间进度可能已走远：先对齐再恢复
    scheduleAutoPreviews();  // 统一走"滚动停止"通道恢复视野内播放
  }
}

function setViewerSuspension(on) {
  if (previewSuspend.viewer === on) return;
  previewSuspend.viewer = on;
  applyPreviewSuspension();
}

function setWindowSuspension(on) {
  if (previewSuspend.window === on) return;
  previewSuspend.window = on;
  applyPreviewSuspension();
  if (on) {
    // 元信息面板内嵌视频：后台暂停，回到前台续播（用户原本暂停的不拉起）
    infoSuspendWasPlaying = !!(infoVideo && !infoVideo.paused);
    if (infoVideo) { try { infoVideo.pause(); } catch { /* 忽略 */ } }
    // 表演模式：后台停止推进与弹卡视频，回前台继续
    if (perf.active) {
      perfWasRunningOnSuspend = !perf.paused;
      if (perfWasRunningOnSuspend) {
        perf.paused = true;
        for (const e of perfVidPool.values()) { try { e.v.pause(); } catch { /* 忽略 */ } }
      }
    }
  } else {
    if (infoSuspendWasPlaying && infoVideo && infoVideo.isConnected) {
      infoVideo.play().catch(() => { /* 浏览器拒绝时保持暂停 */ });
    }
    infoSuspendWasPlaying = false;
    if (perfWasRunningOnSuspend && perf.active) {
      perf.paused = false;
      for (const e of perfVidPool.values()) { if (e.v.isConnected) e.v.play().catch(() => { /* 忽略 */ }); }
      scheduleAutoPreviews();
    }
    perfWasRunningOnSuspend = false;
  }
}

// 窗口是否活跃：最小化/被遮挡 → 否；Tauri 聚焦事件权威；未收到事件时退化为 DOM 判定
let winFocused = null; // null = 尚未收到 Tauri 事件
function windowActive() {
  if (document.hidden) return false;
  if (winFocused !== null) return winFocused;
  return document.hasFocus();
}

function syncWindowSuspension() {
  const suspended = !windowActive();
  setWindowSuspension(suspended);
  if (!suspended) resumeViewerAfterSuspend();
}

/** 窗口恢复：按挂起前的记录重建预览器视频（用户主动暂停的不拉起） */
async function resumeViewerAfterSuspend() {
  const s = viewerSuspendState;
  if (!s || viewerResuming) return;
  viewerSuspendState = null;
  if (viewerCurKind !== 'video' || $('viewer').classList.contains('hidden')) return;
  const item = state.filtered[s.idx];
  if (state.viewerIndex !== s.idx || !item || item.path !== s.path || !s.wasPlaying) return;
  viewerResuming = true;
  try {
    if (s.wasTranscode) {
      const seq = ++tcSeq; // 作废在途跳转，避免旧流覆盖
      setStatus('恢复播放…', false);
      const [info, port] = await Promise.all([
        invoke('transcode_stream', { path: s.path, seekSecs: s.sec }),
        invoke('get_file_server_port'),
      ]);
      if (seq !== tcSeq || state.viewerIndex !== s.idx) return;
      activeEngine = info.engine;
      tcTimeline = { offset: s.sec, duration: item.duration || 0 };
      vVideo.src = `http://127.0.0.1:${port}/stream/${info.id}`;
      vVideo.playbackRate = Number($('videoSpeed')?.value) || 1;
      applyPlayLoop();
      $('videoDur').textContent = fmtDur(tcTimeline.duration) || '0:00';
      viewerMediaDur = tcTimeline.duration;
      setStatus('', false);
      vVideo.play().catch(() => {});
      const engRow = $('infoBody').querySelector('[data-engine="1"] .break-all');
      if (engRow) engRow.textContent = info.engine;
    } else {
      try { if (s.sec > 0) vVideo.currentTime = s.sec; } catch { /* 忽略 */ }
      vVideo.play().catch(() => {});
    }
  } catch (e) {
    console.error('[resume viewer] 恢复失败:', e);
    setStatus(`恢复播放失败: ${e}`, true);
  } finally {
    viewerResuming = false;
  }
}

// 兜底轮询：任何事件丢失都能在 1.5s 内纠正（含最小化后从任务栏恢复）
setInterval(syncWindowSuspension, 1500);


/** 把视野内预览对齐到记录进度（退出单一播放、回到前台时调用，保证各模式进度一致） */
function alignVisiblePreviews() {
  const view = scroller.getBoundingClientRect();
  for (const v of content.querySelectorAll('video.auto-preview')) {
    const saved = progressGet(v.dataset.src);
    if (!(saved > 0) || !(v.duration > 0)) continue;
    const r = v.getBoundingClientRect();
    if (r.bottom < view.top || r.top > view.bottom) continue;
    if (Math.abs(v.currentTime - saved) < 2) continue; // 本来就同步，别动（避免打断循环）
    try {
      v.currentTime = saved;
      // 立即更新卡片进度条 UI（不等 timeupdate）
      const box = v.closest('.thumb-box');
      const fill = box?.querySelector('.player-seek-fill');
      const knob = box?.querySelector('.player-seek-knob');
      if (fill && knob) {
        const p = Math.max(0, Math.min(1, saved / v.duration));
        fill.style.width = p * 100 + '%';
        knob.style.left = p * 100 + '%';
      }
    } catch { /* 忽略 */ }
  }
}



/** video + 控制条入池（同路径去重 + LRU 淘汰，逐出时释放解码资源） */
function poolPutPreview(path, v, ctrl) {
  const stale = previewPool.get(path);
  if (stale) {
    stale.v._revealCleanup?.();
    stale.v._subLayer?.destroy();
    stale.v._subLayer = null;
    stale.v.removeAttribute('src');
    stale.v.load();
  }
  previewPool.delete(path);
  previewPool.set(path, { v, ctrl: ctrl || null });
  while (previewPool.size > PREVIEW_POOL_MAX) {
    const oldest = previewPool.keys().next().value;
    const e = previewPool.get(oldest);
    e.v._revealCleanup?.();
    e.v._subLayer?.destroy();
    e.v._subLayer = null;
    e.v.removeAttribute('src');
    e.v.load(); // 显式丢弃媒体资源，防止内存无限增长
    previewPool.delete(oldest);
  }
}

/** 清空预览池（目录/筛选变化后旧文件不再复用） */
function clearPreviewPool() {
  for (const { v } of previewPool.values()) {
    v._revealCleanup?.();
    v._subLayer?.destroy();
    v._subLayer = null;
    v.removeAttribute('src');
    v.load();
  }
  previewPool.clear();
}

/** 从卡片上摘下预览（detach 不销毁）并暂停入池 */
function detachPreview(v) {
  const box = v.closest('.thumb-box');
  const ctrl = box?.querySelector('.card-ctrl') ?? null;
  const path = v.dataset.src;
  v.pause();
  paintCardFreeze(v); // 回收前先冻结当前帧，卡片停在当时的画面上而不是默认封面
  v._subLayer?.detach();
  v.remove();
  ctrl?.remove();
  // web-demuxer 路径的视频不入池（player 绑定特定文件），直接销毁
  if (v._webPlayer) {
    v._revealCleanup?.();
    v._subLayer?.destroy();
    v._subLayer = null;
    v._webPlayer.destroy();
    v._webPlayer = null;
    return;
  }
  // remux 尚未产出有效数据（快速滚走）→ 取消 Rust 端正在跑的 ffmpeg，释放 CPU/IO
  if (path && REMUX_EXTS.has((path.match(/\.([^.\\/]+)$/) || [])[1]?.toLowerCase()) && v.readyState < 2) {
    invoke('cancel_preview', { path }).catch(() => {});
  }
  if (path) poolPutPreview(path, v, ctrl);
}

/** renderVirtual 替换 innerHTML 前调用：回收 DOM 内全部预览视频供后续复用 */
function recycleAutoPreviews() {
  content.querySelectorAll('video.auto-preview').forEach(detachPreview);
}

/** 限制收紧时按可视顺序保留靠前的预览，超出入池（不销毁，放宽后可复用） */
function enforceAutoPreviewLimit() {
  // 表演滚动模式（瀑布流/随机阵列）不受全局自动播放数量上限约束，保证流畅
  if (perf.active && !previewSuspend.perf) return;
  const limit = autoPreviewLimit();
  const vids = [...content.querySelectorAll('video.auto-preview')];
  if (vids.length <= limit) return;
  const sorted = vids
    .map((v) => ({ v, top: v.closest('.thumb-box')?.getBoundingClientRect().top ?? Infinity }))
    .sort((a, b) => a.top - b.top);
  for (let i = sorted.length - 1; i >= limit; i--) {
    const box = sorted[i].v.closest('.thumb-box');
    detachPreview(sorted[i].v);
    if (box) delete box.dataset.previewPending;
  }
}

// WebView2 无法直接播放的容器（ts/mkv/avi…）→ Rust 端 ffmpeg 无损重封装为 mp4（带缓存）
const REMUX_EXTS = new Set(['ts', 'mts', 'm2ts', 'mkv', 'avi', 'flv', 'wmv', 'rm', 'rmvb', 'vob']);
async function playableVideoSrc(path) {
  const ext = (path.match(/\.([^.\\/]+)$/) || [])[1]?.toLowerCase() || '';
  if (!REMUX_EXTS.has(ext)) return path;
  try { return await invoke('get_playable_path', { path }); }
  catch { return path; } // ffmpeg 缺失/失败 → 回退原文件
}

const CARD_VOL_ON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 5L6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/></svg>';
const CARD_VOL_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 5L6 9H2v6h4l5 4V5z"/><path d="M22 9l-6 6M16 9l6 6"/></svg>';
const CARD_PLAY_ICO = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
const CARD_PAUSE_ICO = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>';
const CARD_EXPAND_ICO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 3h7v7"/><path d="M21 3l-9 9"/><path d="M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5"/></svg>';
const CARD_BACK_ICO = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M11 5v14l-9-7z"/><path d="M22 5v14l-9-7z"/></svg>';
const CARD_FWD_ICO = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M2 5v14l9-7z"/><path d="M13 5v14l9-7z"/></svg>';

// 卡片预览倍速：与预览器一致的一组档位，localStorage 持久化（不进 cfg，避免动后端配置结构）
const CARD_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];
let cardRateStored = Number(localStorage.getItem('cardRate')) || 1;
if (!CARD_RATES.includes(cardRateStored)) cardRateStored = 1;
const cardRateText = (r) => `${Number(Number(r).toFixed(2))}×`;

/** 更新某张卡片控制条上的倍速读数（长按调速 / 全局倍速时同步显示） */
function syncCardRateUi(v, rate) {
  const ctrl = v._perfCtrl || v.closest('.thumb-box')?.querySelector('.card-ctrl');
  const btn = ctrl?.querySelector('.card-ctl-rate');
  if (btn) btn.textContent = cardRateText(rate);
}

/** 把全局卡片倍速应用到所有现存预览（含池中复用实例） */
function applyCardRateGlobal() {
  content.querySelectorAll('video.auto-preview').forEach((v) => {
    v.playbackRate = cardRateStored;
    syncCardRateUi(v, cardRateStored);
  });
  for (const e of previewPool.values()) {
    e.v.playbackRate = cardRateStored;
    const b = e.ctrl?.querySelector('.card-ctl-rate');
    if (b) b.textContent = cardRateText(cardRateStored);
  }
  // 表演实例与元信息面板跟随全局卡片倍速
  document.querySelectorAll('#perfOverlay video').forEach((v) => {
    v.playbackRate = cardRateStored;
    const b = v._perfCtrl?.querySelector('.card-ctl-rate');
    if (b) b.textContent = cardRateText(cardRateStored);
  });
  if (infoVideo) infoVideo.playbackRate = cardRateStored;
}

/** 同步某实例控制条上的播放/暂停图标 */
function syncCardPlayIcon(v) {
  const ctrl = v._perfCtrl ||
    v.closest('.thumb-box')?.querySelector('.card-ctrl') ||
    v.closest('.info-media')?.querySelector('.card-ctrl');
  const b = ctrl?.querySelector('.card-ctl-play');
  if (b) b.innerHTML = v.paused ? CARD_PLAY_ICO : CARD_PAUSE_ICO;
}

/** 播放状态广播：同文件其他实例（画廊卡片 / 表演 / 元信息面板）跟随播放或暂停 */
function peerPlayApply(path, playing, srcVideo) {
  if (!path) return;
  const skipGallery = previewSuspend.perf;
  for (const v of peerVideosOf(path, srcVideo)) {
    if (skipGallery && v.classList.contains('auto-preview')) continue;
    v._userPaused = !playing;
    try {
      if (playing) { if (v.paused) v.play().catch(() => { /* 忽略 */ }); }
      else if (!v.paused) v.pause();
    } catch { /* 忽略 */ }
    syncCardPlayIcon(v);
  }
}

/** 画廊卡片播放时，把进度显示同步到元信息面板（面板暂停时才跟随，播放时以面板为准） */
function syncInfoSeekFromPeer(srcVideo, p) {
  const iv = infoVideo;
  if (!iv || iv === srcVideo || !iv.dataset.src || iv.dataset.src !== srcVideo.dataset.src) return;
  if (!iv.paused) return;
  applySeekUi(iv, p);
}

/** 创建卡片控制条（播放键居中，左右两组控件） */
function makeCardCtrl(v) {
  const ctrl = document.createElement('div');
  ctrl.className = 'card-ctrl';
  ctrl.innerHTML = `
    <div class="player-seek">
      <div class="player-seek-fill"></div>
      <div class="player-seek-knob"></div>
    </div>
    <div class="card-ctl-row">
      <div class="card-ctl-left">
        <button class="card-ctl-btn card-ctl-mute" title="静音"></button>
        <input type="range" min="0" max="100" value="0" class="player-vol card-vol" title="音量" />
      </div>
      <div class="card-ctl-center">
        <button class="card-ctl-btn card-ctl-back" title="快退"></button>
        <button class="card-ctl-btn card-ctl-play" title="播放 / 暂停"></button>
        <button class="card-ctl-btn card-ctl-fwd" title="快进"></button>
      </div>
      <div class="card-ctl-right">
        <button class="card-ctl-btn card-ctl-sub" title="字幕开关">CC</button>
        <button class="card-ctl-btn card-ctl-rate" title="倍速（点击切换，长按画面也可临时提速）"></button>
        <button class="card-ctl-btn card-ctl-expand" title="在预览器中打开"></button>
      </div>
    </div>`;

  const seek = ctrl.querySelector('.player-seek');
  const fill = ctrl.querySelector('.player-seek-fill');
  const knob = ctrl.querySelector('.player-seek-knob');
  const playBtn = ctrl.querySelector('.card-ctl-play');
  const rateBtn = ctrl.querySelector('.card-ctl-rate');
  const muteBtn = ctrl.querySelector('.card-ctl-mute');
  const expandBtn = ctrl.querySelector('.card-ctl-expand');
  const vol = ctrl.querySelector('.card-vol');

  const VOL_ON = CARD_VOL_ON;
  const VOL_OFF = CARD_VOL_OFF;
  const syncMuteIcon = () => { muteBtn.innerHTML = (v.muted || v.volume === 0) ? VOL_OFF : VOL_ON; };

  // 用户手动暂停后，滚动停止的自动续播不再把它拉起（v._userPaused）
  const syncPlayIcon = () => { playBtn.innerHTML = v.paused ? CARD_PLAY_ICO : CARD_PAUSE_ICO; };
  playBtn.addEventListener('click', () => {
    if (v.paused) { v._userPaused = false; v.play().catch(() => { /* 忽略 */ }); }
    else { v._userPaused = true; v.pause(); }
    // 状态同步：同文件其他实例（画廊卡片 / 表演 / 元信息面板）一起播放或暂停
    peerPlayApply(v.dataset.src, !v.paused, v);
  });
  v.addEventListener('play', () => { v._userPaused = false; syncPlayIcon(); });
  v.addEventListener('pause', syncPlayIcon);
  syncPlayIcon();

  // 快退 / 快进：步长与预览器跳转设置一致
  const backBtn = ctrl.querySelector('.card-ctl-back');
  const fwdBtn = ctrl.querySelector('.card-ctl-fwd');
  const seekStep = Math.max(1, Number(state.cfg?.videoSeekStep) || 10);
  backBtn.innerHTML = CARD_BACK_ICO;
  fwdBtn.innerHTML = CARD_FWD_ICO;
  backBtn.title = `快退 ${seekStep} 秒`;
  fwdBtn.title = `快进 ${seekStep} 秒`;
  const nudge = (dir) => {
    if (!(v.duration > 0)) return;
    const t = Math.min(v.duration - 0.05, Math.max(0, v.currentTime + dir * seekStep));
    try { v.currentTime = t; } catch { /* 忽略 */ }
  };
  backBtn.addEventListener('click', () => nudge(-1));
  fwdBtn.addEventListener('click', () => nudge(1));

  // 倍速：点击按档位循环（全局生效，所有卡片/池中实例同步）
  rateBtn.textContent = cardRateText(v.playbackRate || cardRateStored);
  rateBtn.addEventListener('click', () => {
    const i = CARD_RATES.indexOf(cardRateStored);
    cardRateStored = CARD_RATES[(i + 1) % CARD_RATES.length] ?? 1;
    localStorage.setItem('cardRate', String(cardRateStored));
    applyCardRateGlobal();
  });

  // 在预览器中打开该文件（与双击行为互不冲突）
  expandBtn.innerHTML = CARD_EXPAND_ICO;
  expandBtn.addEventListener('click', () => {
    const p = v.dataset.src;
    const idx = state.filtered.findIndex((it) => it.path === p);
    if (idx >= 0) openViewer(idx);
  });

  // 字幕开关：自动识别同目录字幕，点击即时显示 / 隐藏
  const subBtn = ctrl.querySelector('.card-ctl-sub');
  subBtn.addEventListener('click', () => { toggleCardSubtitle(v); });
  syncCardSubUi(v);

  // 进度：点击 / 拖拽跳转
  const setFromPointer = (e) => {
    const r = seek.getBoundingClientRect();
    const p = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    if (v.duration) { try { v.currentTime = p * v.duration; } catch { /* 忽略 */ } }
    fill.style.width = p * 100 + '%';
    knob.style.left = p * 100 + '%';
  };
  let dragging = false;
  seek.addEventListener('pointerdown', (e) => { dragging = true; seek.setPointerCapture(e.pointerId); setFromPointer(e); });
  seek.addEventListener('pointermove', (e) => { if (dragging) setFromPointer(e); });
  seek.addEventListener('pointerup', () => {
    dragging = false;
    // 双向同步：拖动结束后同文件的其他实例（表演卡片等）连播放头一起跳转
    if (v.duration) peerSeekApply(v.dataset.src, v.currentTime, v);
  });
  seek.addEventListener('pointercancel', () => { dragging = false; });
  v.addEventListener('timeupdate', () => {
    if (dragging || !v.duration) return;
    const p = v.currentTime / v.duration;
    fill.style.width = p * 100 + '%';
    knob.style.left = p * 100 + '%';
    // 反向：画廊卡片播放时，元信息面板（暂停态）的进度条跟随显示
    syncInfoSeekFromPeer(v, p);
    // 注意：画廊卡片是循环预览（loop），进度无权威语义——不向表演广播，
    // 否则 loop 回绕到 0 会把暂停中的表演视频拉回开头（表现为「播着播着从头播」）。
    // 反向只允许用户显式拖动（pointerup 的 peerSeekApply）影响表演。
  });

  // 音量：拖动即取消静音；静音按钮双向同步
  vol.addEventListener('input', () => {
    v.volume = Number(vol.value) / 100;
    v.muted = vol.value === '0';
    syncMuteIcon();
  });
  muteBtn.addEventListener('click', () => {
    v.muted = !v.muted;
    if (!v.muted && v.volume === 0) { v.volume = 0.5; vol.value = 50; }
    vol.value = v.muted ? 0 : Math.round(v.volume * 100);
    syncMuteIcon();
  });
  vol.value = v.muted ? 0 : Math.round(v.volume * 100); // L238：初值跟随全局卡片音量
  syncMuteIcon();

  // 控件操作不触发卡片选中 / 双击打开
  for (const ev of ['pointerdown', 'click', 'dblclick']) ctrl.addEventListener(ev, (e) => e.stopPropagation());
  return ctrl;
}

// ─── 卡片视频长按倍速（与预览器一致）：按住 350ms → 2×；向上拖最高 4×；松开还原 ───
let cardSpeedHold = null;

/** 结束卡片长按倍速：还原按下前的播放速度 */
function cardSpeedHoldEnd() {
  if (!cardSpeedHold) return;
  clearTimeout(cardSpeedHold.timer);
  if (cardSpeedHold.active) {
    const { v, prevRate } = cardSpeedHold;
    v.playbackRate = prevRate;
    syncCardRateUi(v, prevRate);
  }
  cardSpeedHold = null;
}

onPaneEl('content', 'pointerdown', (e) => {
  if (e.button !== 0) return;
  // 控件区域不参与（按钮/滑块/控制条）
  if (e.target.closest('button, input, select, a, .card-ctrl')) return;
  const v = e.target.closest('video.auto-preview');
  if (!v) return;
  cardSpeedHoldEnd();
  cardSpeedHold = { timer: 0, active: false, startY: e.clientY, v, prevRate: v.playbackRate || cardRateStored };
  cardSpeedHold.timer = setTimeout(() => {
    if (!cardSpeedHold) return;
    cardSpeedHold.active = true;
    cardDragArm = null; // 长按成立后拖动只调速，不发起文件拖拽
    v.playbackRate = 2;
    syncCardRateUi(v, 2);
  }, SPEED_HOLD_MS);
});
window.addEventListener('pointermove', (e) => {
  if (!cardSpeedHold) return;
  if (!cardSpeedHold.active) {
    // 长按成立前就移动 → 按文件拖拽处理，放弃倍速
    if (Math.abs(e.clientY - cardSpeedHold.startY) > 6) cardSpeedHoldEnd();
    return;
  }
  const dy = cardSpeedHold.startY - e.clientY; // 向上为正
  const rate = Math.min(4, Math.max(2, 2 + (dy / SPEED_DRAG_PX) * 2));
  const v = cardSpeedHold.v;
  if (Math.abs(v.playbackRate - rate) > 0.01) {
    v.playbackRate = rate;
    syncCardRateUi(v, rate);
  }
});
window.addEventListener('pointerup', cardSpeedHoldEnd);
window.addEventListener('pointercancel', cardSpeedHoldEnd);
window.addEventListener('blur', cardSpeedHoldEnd);

/**
 * 卡片预览暂停帧冻结：把当前帧画到覆盖画布上。
 * 暂停（或暂停中拖进度）、回收预览（关闭自动播放/上限收紧）、进入表演暂停时都要用，
 * 否则卡片会回落成默认封面缩略图。
 */
function paintCardFreeze(v) {
  if (!v.paused || !v.isConnected) return;
  // 覆盖层表演期间画廊被模糊遮住且已暂停：不画冻结帧，
  // 避免退出表演前反复重绘造成背景闪烁（退出后恢复播放，帧自然还在）
  if (previewSuspend.perf) return;
  if (!(v.readyState >= 2) || !(v.videoWidth > 0)) return;
  const box = v.closest('.thumb-box');
  if (!box || !box.clientWidth || !box.clientHeight) return;
  let c = v._freezeCanvas;
  if (!c) {
    c = document.createElement('canvas');
    c.className = 'card-freeze';
    v._freezeCanvas = c;
  }
  if (c.parentElement !== box) box.appendChild(c);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  c.width = Math.max(1, Math.round(box.clientWidth * dpr));
  c.height = Math.max(1, Math.round(box.clientHeight * dpr));
  // 与 video 的 object-fit: cover 对齐，居中裁剪绘制
  const scale = Math.max(c.width / v.videoWidth, c.height / v.videoHeight);
  const dw = v.videoWidth * scale, dh = v.videoHeight * scale;
  try {
    c.getContext('2d').drawImage(v, (c.width - dw) / 2, (c.height - dh) / 2, dw, dh);
    c.classList.add('on');
  } catch { /* 帧暂不可绘制时保留上一张冻结帧 */ }
}

function bindCardFrameFreeze(v) {
  if (v._freezeBound) return;
  v._freezeBound = true;
  const paint = () => paintCardFreeze(v);
  const clear = () => { v._freezeCanvas?.classList.remove('on'); };
  v.addEventListener('pause', paint);
  v.addEventListener('seeked', paint); // 暂停中拖动进度条：冻结帧跟着更新
  v.addEventListener('play', clear);
  v.addEventListener('emptied', clear);
}

/**
 * 视频首帧真正上屏后才加 v-ready 淡入（CSS 默认 opacity:0，露出下方缩略图）。
 * 新建视频等 loadeddata/playing；池化重挂的视频 readyState 已≥2，等合成器实际呈现
 * 一帧（rvfc / 两帧 rAF）；500ms 兜底，任何异常都不会永久只显示缩略图。
 */
function armPreviewReveal(v) {
  v.classList.remove('v-ready');
  v._revealCleanup?.();
  let done = false;
  const evs = ['loadeddata', 'canplay', 'playing', 'timeupdate'];
  const reveal = () => {
    if (done) return;
    done = true;
    v.classList.add('v-ready');
    cleanup();
  };
  const onData = () => { if (v.readyState >= 2 && v.videoWidth > 0) reveal(); };
  evs.forEach((e) => v.addEventListener(e, onData));
  if (v.readyState >= 2 && v.videoWidth > 0 && typeof v.requestVideoFrameCallback === 'function') {
    try { v.requestVideoFrameCallback(reveal); } catch { /* 忽略 */ }
  }
  const raf2 = requestAnimationFrame(() => requestAnimationFrame(onData));
  const failsafe = setTimeout(reveal, 500);
  function cleanup() {
    evs.forEach((e) => v.removeEventListener(e, onData));
    cancelAnimationFrame(raf2);
    clearTimeout(failsafe);
    v._revealCleanup = null;
  }
  v._revealCleanup = cleanup;
}

/** 同步卡片字幕按钮点亮态 */
function syncCardSubUi(v) {
  const ctrl = v._perfCtrl || v.closest('.thumb-box')?.querySelector('.card-ctrl');
  const b = ctrl?.querySelector('.card-ctl-sub');
  if (b) b.classList.toggle('on', !!v._subEnabled);
}

/** 加载并应用卡片字幕轨道（cues 在视频片段内按原始时间轴匹配） */
async function applyCardSubtitle(v, track) {
  if (!v._subLayer || !track) return false;
  try {
    const cues = await loadSubtitleCues(track, state.cfg?.subtitleEncoding);
    if (!v._subLayer) return false;
    v._subTrack = track;
    v._subCues = cues;
    v._subLayer.setCues(cues);
    v._subEnabled = true;
    v._subLayer.setEnabled(state.cfg?.subtitleEnabled !== false);
    syncCardSubUi(v);
    return true;
  } catch (e) {
    console.warn('[subtitle] 卡片字幕解析失败:', e);
    return false;
  }
}

/** 卡片自动加载字幕：仅当存在与视频同名的字幕时自动开启 */
async function autoCardSubtitle(v) {
  if (v._subInit || !v._subLayer) return;
  v._subInit = true;
  if (state.cfg?.subtitleAutoSelect === false) return;
  const path = v.dataset.src;
  const list = await detectSubtitles(path);
  if (!v._subLayer || v.dataset.src !== path) return;
  v._subList = list;
  const best = pickBestSubtitle(list);
  if (best) await applyCardSubtitle(v, best.path);
}

/** 设置变化后刷新卡片字幕（新开启时补自动识别当前可见卡片） */
function refreshCardSubtitles() {
  const on = state.cfg?.subtitleEnabled !== false && state.cfg?.subtitleCardEnabled !== false;
  content.querySelectorAll('video.auto-preview').forEach((v) => {
    if (!v._subLayer) return;
    if (on && !v._subInit) autoCardSubtitle(v);
    else if (!on) v._subLayer.setEnabled(false);
    else if (v._subEnabled) v._subLayer.setEnabled(true);
    syncCardSubUi(v);
  });
}

/** 卡片 CC 按钮：无字幕时自动找同目录字幕，找不到给出提示 */
async function toggleCardSubtitle(v) {
  if (!v._subLayer) return;
  if (v._subEnabled) {
    v._subEnabled = false;
    v._subLayer.setEnabled(false);
    syncCardSubUi(v);
    return;
  }
  if (!v._subList) {
    v._subList = await detectSubtitles(v.dataset.src);
    if (!v._subLayer) return;
  }
  const track = v._subTrack || pickBestSubtitle(v._subList)?.path || v._subList[0]?.path || '';
  if (!track) { showTopToast('该视频目录下未找到字幕', 1400); return; }
  if (!v._subCues || v._subTrack !== track) {
    const ok = await applyCardSubtitle(v, track);
    if (!ok) showTopToast('字幕加载失败', 1600);
    return;
  }
  v._subLayer.setCues(v._subCues);
  v._subEnabled = true;
  v._subLayer.setEnabled(state.cfg?.subtitleEnabled !== false);
  syncCardSubUi(v);
}

async function attachCardPreview(box, path) {
  if (!box.isConnected) return;
  // 等待期间限制可能已收紧：超出上限则放弃本次挂载
  if (content.querySelectorAll('video.auto-preview').length >= autoPreviewLimit()) return;
  // 同卡片换新视频：清掉上一段预览留下的冻结帧，避免盖住新画面
  box.querySelectorAll('.card-freeze').forEach((c) => c.remove());

  const ext = (path.match(/\.([^.\\/]+)$/) || [])[1]?.toLowerCase() || '';
  const needsExt = REMUX_EXTS.has(ext);

  const v = document.createElement('video');
  v.className = 'auto-preview';
  v.dataset.src = path;
  v.volume = Math.min(1, Math.max(0, (state.cfg?.cardVolume ?? 20) / 100));
  v.muted = state.cfg?.cardMuted !== false;
  v.loop = true;
  v.playsInline = true;
  v.preload = 'metadata';
  v.playbackRate = cardRateStored; // 卡片倍速（与预览器一样记忆上次选择）
  bindCardFrameFreeze(v);          // 暂停时冻结当前帧，避免回落到封面

  // 字幕覆盖层：位于视频之上、控制条之下（字号按卡片高度自适应）
  const subEl = document.createElement('div');
  subEl.className = 'subtitle-layer sub-hidden';
  const subTxt = document.createElement('div');
  subTxt.className = 'subtitle-text';
  subEl.appendChild(subTxt);
  box.appendChild(subEl);
  v._subLayer = new SubtitleLayer(v, subEl, {
    card: true,
    getTime: () => (Number(v.dataset.startSec) || 0) + (v.currentTime || 0)
  });

  const abortSub = () => { v._subLayer?.destroy(); v._subLayer = null; };
  if (needsExt) {
    // mkv/ts 等：用 ffmpeg 截取 30~120s 短片段 remux 为 mp4（有缓存，几百毫秒）
    // 不再使用 web-demuxer（WASM 实例开销大，多卡片并发会拖垮主线程）
    try {
      const savedPos = progressGet(path);
      const startSec = savedPos > 0 ? savedPos : 0;
      const playPath = await invoke('get_preview_path', {
        path,
        start: startSec > 0 ? startSec : null,
        seconds: null
      });
      if (!box.isConnected) { abortSub(); return; }
      v.dataset.startSec = String(startSec);
      v.src = convertFileSrc(playPath);
    } catch {
      if (!box.isConnected) { abortSub(); return; }
      v.dataset.startSec = '0';
      v.src = convertFileSrc(path); // 回退原文件（浏览器可能恰好支持）
    }
  } else {
    v.dataset.startSec = '0';
    v.src = convertFileSrc(path);
  }

  if (!box.isConnected) { abortSub(); return; }
  if (content.querySelectorAll('video.auto-preview').length >= autoPreviewLimit()) {
    abortSub();
    return;
  }

  // 起播位置：预览片段从 startSec 开始，video.currentTime 是片段内偏移
  let startSec = 0;
  v.addEventListener('loadedmetadata', () => {
    try {
      if (!(v.dataset.startSec)) v.dataset.startSec = '0';
      startSec = Number(v.dataset.startSec) || 0;
      if (!(v.duration > 0)) return;
      const saved = progressGet(path);
      // saved 是原始文件时间，片段内偏移 = saved - startSec
      const localPos = saved > startSec ? saved - startSec : 0;
      v.currentTime = localPos < v.duration - 0.5 ? localPos : 0;
    } catch { /* 忽略 */ }
  }, { once: true });
  // 进度记录节流：1s 最多一次，避免多卡片 timeupdate 高频调用
  let lastProgressTick = 0;
  v.addEventListener('timeupdate', () => {
    const now = performance.now();
    if (now - lastProgressTick < 1000) return;
    lastProgressTick = now;
    startSec = Number(v.dataset.startSec) || 0;
    progressSet(path, startSec + v.currentTime);
  });
  if (!previewsSuspended()) {
    // 新挂载的预览也要满足「可见比例」阈值才起播，避免刚露一角就开始播
    const vr = rectVisibleRatio(box.getBoundingClientRect(), scroller.getBoundingClientRect());
    if (vr > 0 && vr >= cardPlayVisibleRatio()) v.play().catch(() => { /* 静音播放失败则保留缩略图 */ });
  }
  armPreviewReveal(v); // 首帧上屏前透明，下方缩略图兜底，杜绝黑块闪烁
  box.appendChild(v);
  box.appendChild(makeCardCtrl(v));
  // 池中复用的暂停视频：把冻结帧画布一并挂回新卡片
  if (v.paused && v._freezeCanvas?.classList.contains('on')) box.appendChild(v._freezeCanvas);
  // 自动识别并显示同名字幕（设置可关闭）
  if (state.cfg?.subtitleEnabled !== false && state.cfg?.subtitleCardEnabled !== false) {
    autoCardSubtitle(v);
  }
}


// 滚动停止 250ms 后再挂载/恢复，避免虚拟滚动逐帧重建视频
function scheduleAutoPreviews() {
  clearTimeout(autoPreviewTimer);
  autoPreviewTimer = setTimeout(() => {
    setupAutoPreviews();
    // 滚动停止后按最新视口补预视口外卡片尺寸（画廊；函数内部自行判断视图模式）
    prefetchGallerySizes();
  }, 250);
}

// 每轮最多新建挂载数（池命中不受限）；超出部分排到下一轮渐进完成
const NEW_PREVIEWS_PER_TICK = 6;

/**
 * 表演中（瀑布流/随机阵列）的播放外扩带：视口上下各外扩 70% 屏高。
 * 自动滚动时视频在进入视口前就已起播、离开后也不急停，避免边界反复暂停/起播造成卡顿。
 */
function perfPlayMargin() {
  return (perf.active && !previewSuspend.perf) ? scroller.clientHeight * 0.7 : 0;
}

function setupAutoPreviews() {
  if (state.cfg?.videoAutoplay === false) return;
  if ((state.cfg?.viewMode ?? 'grid') !== 'gallery') return; // 网格模式不自动播放
  if (previewsSuspended()) return; // 挂起期间不新建挂载，也不起播
  enforceAutoPreviewLimit(); // 上限可能在设置/重置后收紧


  // 表演滚动模式外扩带内不限挂载数量；其余遵循用户设置的自动播放上限
  const cap = (perf.active && !previewSuspend.perf) ? Infinity : autoPreviewLimit();
  let budget = cap - content.querySelectorAll('video.auto-preview').length;
  if (budget <= 0) { resumeVisiblePreviews(); return; }
  const view = scroller.getBoundingClientRect();
  const m = perfPlayMargin();
  // 收集可见视频卡片，按可视顺序（自上而下）挂载
  const cards = [...content.querySelectorAll('.media-card[data-idx]')]
    .map((card) => {
      const item = state.filtered[Number(card.dataset.idx)];
      const box = item && item.kind === 'video' ? card.querySelector('.thumb-box') : null;
      if (!box || box.dataset.previewPending === '1' || box.querySelector('video.auto-preview')) return null;
      const r = box.getBoundingClientRect();
      if (r.bottom < view.top - m || r.top > view.bottom + m) return null;
      return { box, path: item.path, top: r.top };
    })
    .filter(Boolean)
    .sort((a, b) => a.top - b.top);
  let created = 0;
  let deferred = false;
  for (const c of cards) {
    if (budget-- <= 0) break;
    const pooled = previewPool.get(c.path);
    if (pooled) {
      // 池命中：直接复用（src 已加载，无需重新调取），重挂后同样等首帧重绘再淡入，
      // 起播统一由 resumeVisiblePreviews
      previewPool.delete(c.path);
      armPreviewReveal(pooled.v);
      // 清掉可能残留的其他冻结帧（同卡片上一段预览留下的），保留本视频自己的
      c.box.querySelectorAll('.card-freeze').forEach((n) => { if (n !== pooled.v._freezeCanvas) n.remove(); });
      c.box.appendChild(pooled.v);
      if (pooled.ctrl) c.box.appendChild(pooled.ctrl);
      if (pooled.v.paused && pooled.v._freezeCanvas?.classList.contains('on')) c.box.appendChild(pooled.v._freezeCanvas);
      pooled.v._subLayer?.attachTo(c.box);
      syncCardSubUi(pooled.v);
      continue;
    }
    if (created >= NEW_PREVIEWS_PER_TICK) { deferred = true; break; }
    created++;
    c.box.dataset.previewPending = '1';
    attachCardPreview(c.box, c.path).finally(() => { delete c.box.dataset.previewPending; });
  }
  if (deferred) scheduleAutoPreviews(); // 渐进：剩余视野内卡片下一轮继续
  resumeVisiblePreviews();
}

/** 卡片自动播放的最小可见比例（0~1）：设置项「进入视口可见比例」，默认 20% */
function cardPlayVisibleRatio() {
  const pct = Number(state.cfg?.cardPlayVisiblePct);
  const p = Number.isFinite(pct) ? pct : 20;
  return Math.min(1, Math.max(0, p / 100));
}

/** rect 在视口（可带外扩带）内的可见高度占比 */
function rectVisibleRatio(r, view) {
  if (!(r.height > 0)) return 0;
  const overlap = Math.min(r.bottom, view.bottom) - Math.max(r.top, view.top);
  return overlap > 0 ? overlap / r.height : 0;
}

/** L37：按可见性对齐预览 —— 可见比例达标播放、不足则暂停（滚动停止/挂载后统一调用） */
function resumeVisiblePreviews() {
  if (previewsSuspended()) return;

  const view = scroller.getBoundingClientRect();
  const m = perfPlayMargin();
  const band = { top: view.top - m, bottom: view.bottom + m };
  const need = cardPlayVisibleRatio();
  for (const v of content.querySelectorAll('video.auto-preview')) {
    const vr = rectVisibleRatio(v.getBoundingClientRect(), band);
    const visible = vr > 0 && vr >= need;
    if (visible) {
      // 用户手动点了卡片暂停的，不自动拉起
      if (v.paused && !v._userPaused) v.play().catch(() => {});
    } else if (!v.paused) {
      v.pause();
    }
  }
}

// ─── 缩略图懒加载（IntersectionObserver 单例复用，观察未加载的占位节点） ───
// 占位节点可能是骨架（图片/视频）或图标（音频），两者都带 data-thumb
let thumbObserver = null;

function requestThumbs() {
  if (!thumbObserver) {
    thumbObserver = new IntersectionObserver((entries) => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        thumbObserver.unobserve(en.target);
        loadThumbForNode(en.target);
      }
    }, { root: scroller, rootMargin: '400px' });
  }
  // 重绘后旧节点已不在 DOM：先断开避免观察器持有引用
  thumbObserver.disconnect();
  content.querySelectorAll('[data-thumb]').forEach((n) => thumbObserver.observe(n));
}

// ─── L155/L198：画廊图片「视口内原质量渲染」───
// 缩略图秒开占位；图片卡片进入视口（含下方 300px 预载带）立即加载原图——
// 原图经 new Image() 后台预载，解码完成后再替换 src，避免加载闪烁。
let fullImgObserver = null;

function upgradeFullImg(box, attempt = 0) {
  if (!box.isConnected) return;
  const img = box.querySelector('img.gallery-thumb');
  if (!img) {
    // 缩略图尚未就位：稍后重试（最多约 3s）预载
    if (attempt < 10) setTimeout(() => upgradeFullImg(box, attempt + 1), 500);
    return;
  }
  if (img.dataset.fullDone) return;
  img.dataset.fullDone = '1';
  const orig = convertFileSrc(box.dataset.fullimg);
  if (img.src === orig) return;
  const path = box.dataset.fullimg;
  // 内存池命中（视口外已提前解码）：同步换出，0 空白
  const cached = galleryFullPool.get(path);
  if (cached && cached.complete && cached.naturalWidth > 0) { img.src = orig; return; }
  // 防闪烁：先后台加载 + decode 完成再替换（旧缩略图一直保持显示）
  const pre = new Image();
  pre.decoding = 'async';
  pre.onload = () => {
    const apply = () => { if (img.isConnected) img.src = orig; };
    if (pre.decode) pre.decode().then(apply, apply); else apply();
    // 顺手入池：本次加载结果在目录内保留，滚走再滚回零等待
    if (!galleryFullPool.has(path)) galleryFullPool.set(path, pre);
  };
  pre.src = orig;
}

function requestFullImgs() {
  if (!fullImgObserver) {
    fullImgObserver = new IntersectionObserver((entries) => {
      for (const en of entries) {
        if (en.isIntersecting) upgradeFullImg(en.target); // L198：立即加载，无防抖
      }
    }, { root: scroller, rootMargin: '300px 0px' }); // 视口下方 300px 内的后续卡片跟着预载
  }
  fullImgObserver.disconnect();
  content.querySelectorAll('[data-fullimg]').forEach((n) => fullImgObserver.observe(n));
}

/** 单个占位节点取缩略图并就地替换（失败/无封面则保留占位，如音频图标） */
function loadThumbForNode(node) {
  const path = node.dataset.thumb;
  const kind = node.dataset.kind;
  const req = node.dataset.size ? parseInt(node.dataset.size, 10) || 512 : 512; // L133
  loadThumb(path, kind, req).then((t) => {
    if (!t) return;
    content.querySelectorAll(`[data-thumb="${cssEscape(path)}"], [data-dur="${cssEscape(path)}"]`).forEach((n) => {
      if (n.hasAttribute('data-dur')) {
        if (t.duration) n.textContent = fmtDur(t.duration);
        return;
      }
      // 缩略图尺寸就绪 → 校正画廊占位比例（L236：行布局需按真实比例重排）
      // 注意：只做「就地改样式 + layoutGalleryNow」，绝不能 bump galleryVer ——
      // 那会改变渲染签名，导致滚动期间整个 innerHTML 重建（画面闪烁/位置跳动）。
      const box = n.closest('.thumb-box');
      if (box && t.w > 0 && t.h > 0) {
        const prev = box.style.aspectRatio;
        box.style.aspectRatio = `${t.w} / ${t.h}`;
        if (state.cfg?.viewMode === 'gallery' && box.closest('.gallery-rows') && prev !== box.style.aspectRatio) {
          scheduleGalleryLayout();
        }
      }
      if (n.tagName === 'IMG') {
        // 大尺寸缩略图：先在离屏 Image 中解码完成再换 src，避免直接换 src 的解码空白闪烁
        if (n.src !== t.url) {
          const pre = new Image();
          pre.onload = () => { if (n.isConnected) n.src = t.url; };
          pre.src = t.url;
        }
        // 大尺寸已就位 → 去掉懒加载标记，避免重渲染时重复请求
        n.removeAttribute('data-thumb');
        n.removeAttribute('data-kind');
        n.removeAttribute('data-size');
        return;
      }
      // 骨架节点 → img：等离屏解码完成再替换，骨架一直保持显示，不闪空白
      const img = new Image();
      img.draggable = false;
      img.decoding = 'async';
      // 保留尺寸类，去掉占位类
      img.className = n.className.split(/\s+/)
        .filter((c) => c && !['skeleton', 'audio-thumb', 'folder-thumb'].includes(c))
        .join(' ') || 'thumb';
      if (n.dataset.idx !== undefined) img.dataset.idx = n.dataset.idx;
      // 关键：占位节点上的尺寸样式（列表行内联宽高）必须带到替换后的 img，
      // 否则懒加载完成后 img 会按原图尺寸撑开，表现为图标/缩略图错位乱码，滚动重绘才恢复。
      const placeholderStyle = n.getAttribute('style');
      if (placeholderStyle) img.setAttribute('style', placeholderStyle);
      img.onload = () => { if (n.isConnected) n.replaceWith(img); };
      img.onerror = () => { /* 保留骨架占位 */ };
      img.src = t.url;
    });
    const it = state.items.find((m) => m.path === path);
    if (it) {
      // 回填元数据：列表视图「分辨率 / 时长」列排序需要
      if (t.duration) it.duration = t.duration;
      if (t.w) it.width = t.w;
      if (t.h) it.height = t.h;
    }
  });
}

// ─── 缩略图并发队列：限制同时在飞的 IPC 数，避免几十个解码任务同时打满 CPU ───
// 并发上限按 CPU 核数（多线程优化：核多则同时解码更多缩略图）
const MAX_ACTIVE_THUMBS = Math.max(4, Math.min(12, navigator.hardwareConcurrency || 6));

let activeThumbs = 0;
const thumbQueue = [];

function pumpThumbQueue() {
  while (activeThumbs < MAX_ACTIVE_THUMBS && thumbQueue.length > 0) {
    const job = thumbQueue.shift();
    activeThumbs++;
    job().finally(() => { activeThumbs--; pumpThumbQueue(); });
  }
}

async function loadThumb(path, kind, req = 512) {
  const ck = thumbKey(path, req); // L133：缓存键按尺寸区分
  // 1) 已有缓存：直接返回
  if (state.thumbCache.has(ck)) return state.thumbCache.get(ck);
  // 2) 已知失败（如无内嵌封面的音频）：不再重复请求（负缓存，省 IO 与解码）
  if (state.thumbFailed.has(path)) return null;
  // 3) 加载中：共享同一个 Promise（而非返回 null，避免调用方拿到空结果后不再重试）
  if (state.thumbPromises.has(ck)) return state.thumbPromises.get(ck);
  const p = new Promise((resolve) => {
    thumbQueue.push(async () => {
      try {
        const r = await invoke('get_thumbnail', { path, kind, size: req === 512 ? null : req });
        const t = { url: convertFileSrc(r.thumbPath), duration: r.duration ?? null, w: r.width, h: r.height };
        state.thumbCache.set(ck, t);
        resolve(t);
      } catch {
        state.thumbFailed.add(path); // 负缓存
        resolve(null);
      }
    });
  }).finally(() => state.thumbPromises.delete(ck));
  state.thumbPromises.set(ck, p);
  pumpThumbQueue();
  return p;
}

// ─── 画廊视口外卡片预载：提前取最近 10 张屏外卡片的原图并解码（图片），
// 缩略图（含真实宽高）也顺带提前取回，卡片先按真实比例定型；
// 原图解码结果留在内存池里——不离开目录就不丢，滚回时零等待、零替换闪烁 ───
const GALLERY_AHEAD = 10;      // 视口外预取卡片数量
const GALLERY_BAND = 500;      // 距视口该像素带内交给正常懒加载管线，带外才走数量预取
const GALLERY_FULL_MAX = 400;  // 原图内存池上限（仅切目录/筛选时清空，防极端目录内存膨胀）
const galleryFullPool = new Map(); // path -> HTMLImageElement（原图，已解码）

/** 目录/筛选变化：释放画廊原图内存池（缩略图缓存 state.thumbCache 另有生命周期） */
function clearGalleryFullPool() {
  galleryFullPool.clear();
}

/** 预载一张原图（去重；完成后留在内存池），可选解码后回调 */
function preloadGalleryFull(path) {
  if (galleryFullPool.has(path)) return Promise.resolve(galleryFullPool.get(path));
  const im = new Image();
  im.decoding = 'async';
  const done = new Promise((resolve) => {
    im.onload = () => {
      // 提前解码：赋给卡片 <img> 时直接走解码缓存，不再有"换 src 的空白帧"
      (im.decode ? im.decode() : Promise.resolve()).then(
        () => resolve(im),
        () => resolve(im)
      );
    };
    im.onerror = () => resolve(null);
  });
  im.src = convertFileSrc(path);
  galleryFullPool.set(path, im);
  if (galleryFullPool.size > GALLERY_FULL_MAX) {
    const first = galleryFullPool.keys().next().value;
    galleryFullPool.delete(first);
  }
  return done;
}

function prefetchGallerySizes() {
  if ((state.cfg?.viewMode ?? 'grid') !== 'gallery') return;
  const view = scroller.getBoundingClientRect();
  const cands = [];
  for (const card of content.querySelectorAll('.gallery-card[data-idx]')) {
    const item = state.filtered[Number(card.dataset.idx)];
    if (!item || (item.kind !== 'image' && item.kind !== 'video')) continue;
    const r = card.getBoundingClientRect();
    // 视口附近（含正常懒加载带）的卡片由 IntersectionObserver 负责，不在这里重复排
    if (r.bottom >= view.top - GALLERY_BAND && r.top <= view.bottom + GALLERY_BAND) continue;
    const gap = r.bottom < view.top ? view.top - r.bottom : r.top - view.bottom;
    // 需要：原图（图片，未预载）或缩略图尺寸（任意，未知）
    const needFull = item.kind === 'image' && !galleryFullPool.has(item.path);
    const needThumb = !thumbAny(item.path);
    if (!needFull && !needThumb) continue;
    const node = card.querySelector('[data-thumb]');
    cands.push({ card, node, item, gap, needFull, needThumb });
  }
  // 距视口最近的 10 张优先
  cands.sort((a, b) => a.gap - b.gap);
  for (const c of cands.slice(0, GALLERY_AHEAD)) {
    // 图片：原图入内存池并预解码（滚入时 upgradeFullImg 命中即同步换出）
    if (c.needFull) preloadGalleryFull(c.item.path).then((im) => {
      // 解码完成后若卡片已在视口，立即就地替换，不必等 IO 回调
      if (im && c.card.isConnected) upgradeFullImg(c.card.querySelector('.thumb-box'));
    });
    // 真实宽高未知：顺带取缩略图，到达后就地定型（loadThumbForNode 内含去重与并发队列）
    if (c.needThumb && c.node) loadThumbForNode(c.node);
  }
}


// ═══════════════ 元信息面板 ═══════════════
async function showInfo(idx, opts = {}) {
  const item = state.filtered[idx];
  const body = $('infoBody');
  disposeInfoVideo(); // 切换选中项先停止上一段播放
  if (!item) { body.innerHTML = ''; body.dataset.infoPath = ''; return; }
  // 预览器打开时面板被全屏覆盖：视频只显示封面，避免与预览器同时出声
  const viewerOpen = !$('viewer').classList.contains('hidden');
  const showPlayer = item.kind === 'video' && !viewerOpen;
  const myPath = item.path;
  const rows = [
    ['文件名', item.name],
    ['路径', item.path],
    ['类型', kindLabel(item.kind)],
  ];
  if (item.kind !== 'folder') {
    const ext = extOf(item);
    if (ext) rows.push(['扩展名', ext.toUpperCase()]);
    rows.push(['大小', fmtSize(item.size)]);
  }
  rows.push(['修改时间', new Date(item.modified * 1000).toLocaleString()]);
  if (item.duration) rows.push(['时长', fmtDur(item.duration)]);
  if (item.width) rows.push(['尺寸', `${item.width} × ${item.height}`]);
  if (item.kind === 'video') rows.push(['播放引擎', engineLabel(item.path, idx)]);
  if (item.title) rows.push(['标题', item.title]);
  if (item.artist) rows.push(['艺术家', item.artist]);
  if (item.album) rows.push(['专辑', item.album]);
  // 文件夹没有缩略图/元信息可查：只显示基础信息；视频直接内嵌播放器
  let cover;
  if (item.kind === 'folder') {
    cover = `<div class="rounded-xl overflow-hidden mb-3 border border-white/20 dark:border-white/10">
         <div class="w-full aspect-square folder-thumb" style="border-radius:0">${FOLDER_ICO}</div>
       </div>`;
  } else if (showPlayer) {
    cover = `<div id="infoPlayer" class="info-media rounded-xl overflow-hidden mb-3 border border-white/20 dark:border-white/10"></div>`;
  } else {
    cover = `<div class="rounded-xl overflow-hidden mb-3 border border-white/20 dark:border-white/10">
         <div id="infoCover" class="skeleton w-full aspect-square"></div>
       </div>`;
  }
  body.innerHTML = cover +
    rows.map(([k, v]) => {
      // 路径可点击打开所在目录；其余值可直接选中复制
      const val = k === '路径'
        ? `<span class="break-all info-path-link" data-info-path="${escapeAttr(String(v))}" title="点击打开所在目录">${escapeHtml(String(v))}</span>`
        : `<span class="break-all">${escapeHtml(String(v))}</span>`;
      return `
      <div class="flex gap-2 text-sm" data-info-k="${escapeAttr(k)}"${k === '播放引擎' ? ' data-engine="1"' : ''}>
        <span class="opacity-50 w-16 shrink-0">${k}</span>
        ${val}
      </div>`;
    }).join('');
  body.dataset.infoPath = myPath; // 异步元信息回来时校验面板仍是该文件

  if (item.kind === 'video' && showPlayer) mountInfoVideo(item, opts.suppressAutoplay === true, idx);

  if (item.kind === 'folder') return; // 无媒体元信息

  try {

    let info = state.infoCache.get(item.path);
    if (!info) {
      info = await invoke('get_media_info', { path: item.path, kind: item.kind });
      state.infoCache.set(item.path, info);
    }
    if (body.dataset.infoPath !== myPath) return; // 已切换文件
    if (info.duration) { addInfoRow('时长', fmtDur(info.duration)); item.duration = info.duration; }
    // 编码信息到达后重算引擎标签（容器可直连但编码浏览器不解时需改判为转码）
    if (item.kind === 'video') {
      const er = body.querySelector('[data-engine="1"] .break-all');
      if (er) er.textContent = engineLabel(item.path, idx);
      if (info.videoCodec) addInfoRow('视频编码', info.videoCodec);
    }
    if (info.width && item.kind === 'image') addInfoRow('尺寸', `${info.width} × ${info.height}`);
    if (info.title) addInfoRow('标题', info.title);
    if (info.artist) addInfoRow('艺术家', info.artist);
    if (info.album) addInfoRow('专辑', info.album);
    if (info.coverPath) {
      setInfoCover(convertFileSrc(info.coverPath));
    } else if (item.kind === 'video') {
      const t = await loadThumb(item.path, 'video');
      if (t) setInfoCover(t.url);
    } else if (item.kind === 'audio') {
      // 音频无内嵌封面 → 显示音频图标（不生成占位图）
      const cv = body.querySelector('#infoCover');
      if (cv) {
        cv.classList.remove('skeleton');
        cv.innerHTML = `<div class="w-full h-full audio-thumb" style="border-radius:0">${AUDIO_ICO}</div>`;
      }
    }
  } catch { /* 保留基础信息 */ }

  // 追加更详细的媒体属性（帧率 / 音视频编码 / 码率）：探测结果按路径缓存
  if (item.kind === 'video' || item.kind === 'audio') {
    if (body.dataset.infoPath !== myPath) return;
    let props = state.propsCache.get(myPath);
    if (!props) {
      try {
        props = await invoke('get_media_props', { path: myPath, kind: item.kind });
        state.propsCache.set(myPath, props);
      } catch { props = null; }
    }
    if (props && body.dataset.infoPath === myPath) {
      if (props.frameRate) addInfoRow('帧率', `${props.frameRate} fps`);
      if (props.videoCodec) addInfoRow('视频编码', props.videoCodec);
      if (props.audioCodec) addInfoRow('音频编码', props.audioCodec);
      const br = props.bitrate ? parseFloat(props.bitrate) : 0;
      if (br) addInfoRow('码率', `${Math.round(br)} kbps`);
    }
  }
}

/** 元信息面板封面：完整显示（contain），不裁剪不拉伸 */
function setInfoCover(url) {
  // 视频：封面作为 poster（未起播前显示，避免黑块）
  const v = document.getElementById('infoVideo');
  if (v) v.poster = url;
  const cv = $('infoBody').querySelector('#infoCover');
  if (!cv) return;
  cv.classList.remove('skeleton');
  cv.style.backgroundColor = 'rgba(125,125,125,.10)';
  cv.style.backgroundImage = `url(${url})`;
  cv.style.backgroundSize = 'contain';
  cv.style.backgroundPosition = 'center';
  cv.style.backgroundRepeat = 'no-repeat';
}


function addInfoRow(k, v) {
  const body = $('infoBody');
  // 去重：基础信息里已有的字段不再重复追加
  if ([...body.querySelectorAll('[data-info-k]')].some((el) => el.dataset.infoK === k)) return;
  body.insertAdjacentHTML('beforeend',
    `<div class="flex gap-2 text-sm" data-info-k="${escapeAttr(k)}"><span class="opacity-50 w-16 shrink-0">${k}</span><span class="break-all">${escapeHtml(String(v))}</span></div>`);
}

// ─── 元信息面板内嵌视频：播放控件复用画廊卡片样式 ───
/** 停止并释放元信息面板里的视频 */
function disposeInfoVideo() {
  const v = infoVideo;
  infoVideo = null;
  infoVideoToken++;
  syncInfoVolumeUI(); // 回到配置音量显示
  if (!v) return;
  clearTimeout(v._ctrlTimer);
  try { v.pause(); } catch { /* 忽略 */ }
  v.removeAttribute('src');
  try { v.load(); } catch { /* 忽略 */ }
}

/** 在元信息面板挂载视频播放器（mkv/ts 等走预览重封装，控件与卡片一致） */
async function mountInfoVideo(item, suppressAutoplay = false, idx = -1) {
  const host = document.getElementById('infoPlayer');
  if (!host) return;
  // 面板隐藏（或沉浸模式）时不挂载：避免后台解码/出声，展开面板时会重建
  const panel = document.getElementById('infoPanel');
  if (!panel || panel.classList.contains('hidden') || panel.offsetParent === null) return;
  const token = ++infoVideoToken;
  const v = document.createElement('video');
  v.id = 'infoVideo';
  v.className = 'info-video';
  v.dataset.src = item.path;
  v.dataset.startSec = '0';
  v.playsInline = true;
  v.preload = 'metadata';
  v.volume = Math.min(1, Math.max(0, (state.cfg?.infoVolume ?? 50) / 100));
  v.muted = state.cfg?.infoMuted !== false;
  v.playbackRate = cardRateStored;

  const loading = document.createElement('div');
  loading.className = 'info-media-loading';
  loading.textContent = '加载预览…';
  host.appendChild(v);
  host.appendChild(loading);
  v.addEventListener('loadedmetadata', () => {
    if (token !== infoVideoToken) return;
    loading.remove();
    // 直连文件从记忆进度续播；重封装预览片段已在后端从该位置起播
    const startBase = Number(v.dataset.startSec) || 0;
    if (!startBase) {
      const saved = progressGet(item.path);
      if (saved > 0 && v.duration > 0 && saved < v.duration - 0.5) {
        try { v.currentTime = saved; } catch { /* 忽略 */ }
      }
    }
  }, { once: true });
  v.addEventListener('error', () => {
    if (token === infoVideoToken) loading.textContent = '预览不可用';
  }, { once: true });

  const ctrl = makeCardCtrl(v);
  ctrl.classList.add('info-ctrl');
  host.appendChild(ctrl);
  // 控制条自动隐藏：指针活动时显示；播放中空闲 2s 隐藏；暂停时常显
  const showCtrl = () => { host.classList.add('ctrl-show'); clearTimeout(v._ctrlTimer); };
  const scheduleCtrlHide = () => {
    clearTimeout(v._ctrlTimer);
    if (!v.paused) v._ctrlTimer = setTimeout(() => host.classList.remove('ctrl-show'), 2000);
  };
  const bumpCtrl = () => { showCtrl(); scheduleCtrlHide(); };
  host.addEventListener('pointerenter', bumpCtrl);
  host.addEventListener('pointermove', bumpCtrl);
  host.addEventListener('pointerleave', () => {
    clearTimeout(v._ctrlTimer);
    if (!v.paused) host.classList.remove('ctrl-show');
  });
  v.addEventListener('pause', showCtrl);
  v.addEventListener('play', bumpCtrl);
  showCtrl();
  scheduleCtrlHide();
  // 面板播放不做循环，播完后播放键恢复为「播放」
  v.addEventListener('ended', () => {
    const b = ctrl.querySelector('.card-ctl-play');
    if (b) b.innerHTML = CARD_PLAY_ICO;
  });
  infoVideo = v;
  // 音量变化（含浏览器自动播放策略强制静音）同步到面板头部控件
  v.addEventListener('volumechange', () => { if (token === infoVideoToken) syncInfoVolumeUI(); });
  syncInfoVolumeUI();

  // 双击视频卡片在预览器中打开
  host.addEventListener('dblclick', (e) => {
    if (e.target.closest('.card-ctrl')) return; // 控制条上的双击不触发
    if (idx >= 0 && idx < state.filtered.length && state.filtered[idx]?.path === item.path) {
      openViewer(idx);
    }
  });

  // 进度同步：面板播放时向画廊卡片 / 表演实例广播进度，并按原始时间轴记录续播进度
  let lastSyncTick = 0;
  v.addEventListener('timeupdate', () => {
    if (!(v.duration > 0)) return;
    const now = performance.now();
    if (now - lastSyncTick < 500) return;
    lastSyncTick = now;
    peerSyncProgress(item.path, v.currentTime, v.duration, v);
    progressSet(item.path, (Number(v.dataset.startSec) || 0) + v.currentTime);
  });

  // 与画廊卡片一致的取流策略：非常规容器先重封装成 mp4 预览片段（从记忆进度起播）
  const ext = (item.path.match(/\.([^.\\/]+)$/) || [])[1]?.toLowerCase() || '';
  const resumeSec = Math.max(0, progressGet(item.path) || 0);
  let src = convertFileSrc(item.path);
  if (REMUX_EXTS.has(ext)) {
    try {
      const playPath = await invoke('get_preview_path', {
        path: item.path,
        start: resumeSec > 0 ? resumeSec : null,
        seconds: null
      });
      if (token !== infoVideoToken || !v.isConnected) return;
      v.dataset.startSec = String(resumeSec);
      src = convertFileSrc(playPath);
    } catch { /* 回退原文件（浏览器可能恰好支持） */ }
  }
  if (token !== infoVideoToken || !v.isConnected) return;
  v.src = src;

  // 「自动播放」按钮开启时：选中视频即起播（被拦截则静音重试）
  if (!suppressAutoplay && state.cfg?.infoAutoplay === true) {
    const play = () => {
      if (token !== infoVideoToken || !v.isConnected) return;
      const broadcast = () => peerPlayApply(item.path, true, v);
      v.play().then(broadcast).catch(() => {
        if (!v.muted) { v.muted = true; v.play().then(broadcast).catch(() => { /* 忽略 */ }); }
      });
    };
    if (v.readyState >= 2) play();
    else v.addEventListener('canplay', play, { once: true });
  }
}

/** 同步元信息面板「自动播放」按钮状态 */
function syncInfoAutoplayBtn() {
  const b = $('infoAutoplayBtn');
  if (!b) return;
  const on = state.cfg?.infoAutoplay === true;
  b.classList.toggle('on', on);
  b.setAttribute('aria-pressed', on ? 'true' : 'false');
  b.title = on ? '已开启：选中视频时自动播放（点击关闭）' : '已关闭：选中视频时点击播放（点击开启自动播放）';
}

// 元信息面板独立按钮：是否自动播放选中的视频（持久化）
$('infoAutoplayBtn').addEventListener('click', () => {
  if (!state.cfg) return;
  state.cfg.infoAutoplay = state.cfg?.infoAutoplay !== true;
  syncInfoAutoplayBtn();
  // 开启时若当前已选中视频且处于暂停，立即起播
  if (state.cfg.infoAutoplay && infoVideo && infoVideo.paused && infoVideo.src) {
    infoVideo.play().catch(() => {
      if (!infoVideo.muted) { infoVideo.muted = true; infoVideo.play().catch(() => { /* 忽略 */ }); }
    });
  }
  saveCfg();
});

// 元信息面板音量：滑竿在左、按钮开启/静音（持久化）
function infoVolumeState() {
  return infoVideo
    ? { muted: infoVideo.muted, volume: infoVideo.volume }
    : {
        muted: state.cfg?.infoMuted !== false,
        volume: Math.min(1, Math.max(0, (state.cfg?.infoVolume ?? 50) / 100))
      };
}

function syncInfoVolumeUI() {
  const { muted, volume } = infoVolumeState();
  const b = $('infoMuteBtn');
  if (b) {
    b.classList.toggle('on', !muted);
    b.innerHTML = (muted ? CARD_VOL_OFF : CARD_VOL_ON) + '<span>音量</span>';
    b.title = muted ? '开启音量' : '静音';
  }
  const s = $('infoVolume');
  if (s && document.activeElement !== s) s.value = String(Math.round(volume * 100));
}

$('infoVolume').addEventListener('input', () => {
  if (!state.cfg) return;
  const val = Math.min(100, Math.max(0, Number($('infoVolume').value) || 0));
  state.cfg.infoVolume = val;
  if (val > 0) state.cfg.infoMuted = false; // 拖动滑竿即开启音量
  if (infoVideo) {
    infoVideo.volume = val / 100;
    if (val > 0) infoVideo.muted = false;
  }
  syncInfoVolumeUI();
});
$('infoVolume').addEventListener('change', () => saveCfg());
$('infoMuteBtn').addEventListener('click', () => {
  if (!state.cfg) return;
  const currentlyMuted = infoVideo ? infoVideo.muted : state.cfg.infoMuted !== false;
  const enable = currentlyMuted; // 点击后目标：开启音量
  state.cfg.infoMuted = !enable;
  if (enable && (state.cfg.infoVolume ?? 50) <= 0) state.cfg.infoVolume = 50;
  if (infoVideo) {
    infoVideo.muted = !enable;
    if (enable) infoVideo.volume = (state.cfg.infoVolume ?? 50) / 100;
  }
  syncInfoVolumeUI();
  saveCfg();
});

// 元信息面板：点击路径在系统资源管理器中打开所在目录并选中文件
$('infoBody').addEventListener('click', (e) => {
  const link = e.target.closest('.info-path-link');
  if (!link) return;
  if (String(window.getSelection?.() || '').trim()) return; // 正在选择文本时不跳转
  const p = link.dataset.infoPath;
  if (!p) return;
  e.preventDefault();
  invoke('reveal_path', { path: p }).catch(() => { /* 权限/路径异常时忽略 */ });
});

// ═══════════════ 专业播放器控制 ═══════════════
const vVideo = $('viewerVideo');
const vAudio = $('audioPlayer');
const viewerAudio = $('viewerAudio'); // web-demuxer 不支持音轨时的辅助播放器
// L124：更圆润精致的播放/暂停图标（与旁侧线性图标大小和谐）
const ICO_PLAY = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 7.5v9a1 1 0 0 0 1.52.86l7.5-4.5a1 1 0 0 0 0-1.72l-7.5-4.5A1 1 0 0 0 9 7.5z"/></svg>';
const ICO_PAUSE = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 6.5A1.5 1.5 0 0 0 6.5 8v8A1.5 1.5 0 0 0 8 17.5h.5A1.5 1.5 0 0 0 10 16V8a1.5 1.5 0 0 0-1.5-1.5zM15.5 6.5A1.5 1.5 0 0 0 14 8v8a1.5 1.5 0 0 0 1.5 1.5h.5a1.5 1.5 0 0 0 1.5-1.5V8a1.5 1.5 0 0 0-1.5-1.5z"/></svg>';

/** 更新播放按钮图标 */
function syncPlayIcon(el, paused) { el.innerHTML = paused ? ICO_PLAY : ICO_PAUSE; }

/** 当前单一播放项（进度记录/同步用） */
const viewerItemPath = () => state.filtered[state.viewerIndex]?.path ?? '';



/** 视频：进度/时间同步到控制栏 */
// ─── 转码流时间轴 ───
// fMP4 直播流没有总时长（duration=Infinity），拖进度/续播都无法用 currentTime 实现。
// 前端维护 { offset, duration }：画面内相对时间 + 起播偏移 = 绝对时间；
// 跳转 = 掐掉当前 ffmpeg，带 -ss 重启转码并换新流地址，音画随单一流自然同步。
let tcTimeline = null;   // 非空 = 当前播转码流
let tcSeekTimer = 0;
let tcSeq = 0;           // 跳转序号：过期响应直接丢弃，防止旧流覆盖新流
let activeEngine = null; // 转码返回的实际引擎标签（showInfo 重渲染时避免被预测标签覆盖）

const tcCur = () => vVideo.currentTime + (tcTimeline ? tcTimeline.offset : 0);
const tcDur = () => (tcTimeline ? (tcTimeline.duration || 0) : (vVideo.duration || 0));

/** 转码流跳转（250ms 防抖，合并拖拽过程中的连续触发） */
function seekTranscode(sec) {
  clearTimeout(tcSeekTimer);
  tcSeekTimer = setTimeout(() => doSeekTranscode(sec), 250);
}

async function doSeekTranscode(sec) {
  const idx = state.viewerIndex;
  const item = state.filtered[idx];
  if (!item) return;
  viewerSuspendState = null; // 用户主动跳转：旧的挂起现场作废
  const seq = ++tcSeq;
  const wasPlaying = !vVideo.paused;
  vVideo.pause();
  setStatus('跳转中…', false);
  try {
    const [info, port] = await Promise.all([
      invoke('transcode_stream', { path: item.path, seekSecs: sec }),
      invoke('get_file_server_port')
    ]);
    if (seq !== tcSeq || state.viewerIndex !== idx) return; // 已有更新的跳转或已切走
    activeEngine = info.engine;
    tcTimeline = { offset: sec, duration: item.duration || 0 };
    vVideo.src = `http://127.0.0.1:${port}/stream/${info.id}`;
    vVideo.playbackRate = Number($('videoSpeed')?.value) || 1;
    applyPlayLoop();
    if (wasPlaying || state.cfg?.videoAutoplay !== false) vVideo.play().catch(() => {});
    setStatus('', false);
    const engRow = $('infoBody').querySelector('[data-engine="1"] .break-all');
    if (engRow) engRow.textContent = info.engine;
  } catch (e) {
    console.error('[transcode seek] 失败:', e);
    setStatus(`跳转失败: ${e}`, true);
  }
}

function clearTranscodeState() {
  clearTimeout(tcSeekTimer);
  tcSeq++;
  tcTimeline = null;
  activeEngine = null;
}

function bindVideoBar() {
  const fill = $('videoSeekFill'), knob = $('videoSeekKnob');
  const setP = (p) => {
    p = Math.max(0, Math.min(1, p));
    fill.style.width = p * 100 + '%';
    knob.style.left = p * 100 + '%';
  };
  vVideo.addEventListener('timeupdate', () => {
    const dur = tcDur(), cur = tcCur();
    setP(dur ? cur / dur : 0);
    $('videoCur').textContent = fmtDur(cur) || '0:00';
    viewerMediaDur = dur; // L131
    progressSet(viewerItemPath(), cur); // 与卡片预览共享进度
  });
  vVideo.addEventListener('durationchange', () => {
    const dur = tcDur();
    $('videoDur').textContent = fmtDur(dur) || '0:00';
    viewerMediaDur = dur; // L131
  });
  // 进度条点击 / 拖拽 seek（转码流重启转码，直连流直接设 currentTime）
  initSeekDrag($('videoSeek'), (p) => {
    const dur = tcDur();
    if (!dur) return;
    if (tcTimeline) seekTranscode(p * dur);
    else vVideo.currentTime = p * dur;
  });
}


/** 通用进度条拖拽（返回进度 0~1） */
function initSeekDrag(seekEl, onChange) {
  const fill = seekEl.querySelector('.player-seek-fill');
  const knob = seekEl.querySelector('.player-seek-knob');
  const apply = (e) => {
    const r = seekEl.getBoundingClientRect();
    const p = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    fill.style.width = p * 100 + '%';
    knob.style.left = p * 100 + '%';
    onChange(p);
  };
  let dragging = false;
  seekEl.addEventListener('mousedown', (e) => { dragging = true; apply(e); });
  window.addEventListener('mousemove', (e) => { if (dragging) apply(e); });
  window.addEventListener('mouseup', () => { dragging = false; });
}

function toggleVideoPlay() {
  if (vVideo.paused) vVideo.play().catch(() => {}); else vVideo.pause();
  showVideoBar(); // 用户主动暂停/播放时亮出控制条
}

/** 预览器视频快进/快退：转码流重启转码跳转，直连流直接改 currentTime */
function seekViewerBy(delta) {
  const dur = tcDur();
  const curPos = tcTimeline ? tcCur() : (vVideo.currentTime || 0);
  const target = Math.max(0, curPos + delta);
  if (tcTimeline) {
    if (dur) seekTranscode(Math.min(target, dur - 0.5));
  } else if (vVideo.duration) {
    vVideo.currentTime = Math.min(target, vVideo.duration);
  }
}


/**
 * 健壮自动播放（多通道）：
 * A. 原生 autoplay 属性（设置 src 前置位，浏览器自行调度）
 * B. play() 立即调用 + canplay/loadeddata 就绪重试（readyState 已就绪时显式补调）
 * C. NotAllowedError（WebView2 自动播放策略）→ 静音兜底（静音自动播放总是被允许）
 * D. AbortError / 其他瞬时错误 → 延迟重试
 * 失败原因写入状态栏，便于定位。
 */
function tryAutoplay(el, muteBtnId) {
  const autoplayOn = () => state.cfg?.videoAutoplay !== false;
  if (!autoplayOn()) { el.autoplay = false; return; }
  el.autoplay = true;   // 通道 A
  let tries = 0;
  const attempt = () => {
    if (el.paused && autoplayOn() && el.src) {
      el.play().then(() => setStatus('')).catch((err) => {
        const why = err?.name || String(err);
        if (!el.paused || !autoplayOn()) return;
        if (why === 'NotAllowedError') {
          if (!el.muted) {
            el.muted = true;
            if (muteBtnId) $(muteBtnId).classList.add('active');
            setStatus('自动播放策略限制，已静音播放');
            el.play().catch(() => setStatus('自动播放失败: ' + why));
          } else {
            setStatus('自动播放失败: ' + why);
          }
        } else if (why === 'AbortError' && tries < 3) {
          tries++;
          setTimeout(attempt, 300);   // 通道 D：加载打断，稍后重试
        } else {
          setStatus('自动播放失败: ' + why);
        }
      });
    }
  };
  attempt();                                            // 通道 B：立即
  el.addEventListener('canplay', attempt, { once: true });
  el.addEventListener('loadeddata', attempt, { once: true });
  if (el.readyState >= 2) attempt();                    // 已就绪补调
}

// 视频控制栏事件
$('videoPlay').addEventListener('click', toggleVideoPlay);
vVideo.addEventListener('play', () => syncPlayIcon($('videoPlay'), false));
vVideo.addEventListener('pause', () => syncPlayIcon($('videoPlay'), true));
vVideo.addEventListener('ended', handlePlaybackEnded); // L130：按播放模式决定下一项
// web-demuxer 路径下，用户拖动进度条时需要重新从目标位置 demux
vVideo.addEventListener('seeking', () => {
  if (webPlayer) webPlayer.seek(vVideo.currentTime).catch(() => {});
});
$('videoMute').addEventListener('click', () => {
  vVideo.muted = !vVideo.muted;
  $('videoMute').classList.toggle('active', vVideo.muted);
  if (state.cfg) { state.cfg.videoMuted = vVideo.muted; saveCfg(); } // 音量状态持久化
});
$('videoVol').addEventListener('input', (e) => {
  const vol = Number(e.target.value);
  vVideo.volume = vol / 100;
  vVideo.muted = vol === 0;
  $('videoMute').classList.toggle('active', vVideo.muted);
  if (state.cfg) { state.cfg.videoVolume = vol; state.cfg.videoMuted = vVideo.muted; saveCfg(); }
});

// L118：倍速持久化（播放控件设置记忆）
const videoSpeedStored = localStorage.getItem('videoSpeed');
if (videoSpeedStored) {
  $('videoSpeed').value = videoSpeedStored;
  vVideo.playbackRate = Number(videoSpeedStored);
}
$('videoSpeed').addEventListener('change', (e) => {
  vVideo.playbackRate = Number(e.target.value);
  localStorage.setItem('videoSpeed', e.target.value);
});

// L235：视频画面缩放 0.5/1/1.5/2/4（CSS transform，以画面中心为原点；不影响原始帧截图）
function applyVideoZoom() {
  const z = Number($('videoZoom')?.value) || 1;
  const tf = z === 1 ? '' : `scale(${z})`;
  vVideo.style.transform = tf;
}
const videoZoomStored = localStorage.getItem('videoZoom');
if (videoZoomStored) $('videoZoom').value = videoZoomStored;
applyVideoZoom();
$('videoZoom').addEventListener('change', (e) => {
  applyVideoZoom();
  localStorage.setItem('videoZoom', e.target.value);
});
// L151：循环按钮已并入播放模式；旧 videoLoop 存储迁移为 loop 模式
if (localStorage.getItem('videoLoop') === '1' && !localStorage.getItem('viewerPlayMode')) {
  localStorage.setItem('viewerPlayMode', 'loop');
}
localStorage.removeItem('videoLoop');
// 全屏切换：Tauri 窗口级全屏真正隐藏任务栏（元素级全屏在无边框窗口下会露出任务栏）。
// 最大化态直接切全屏会损坏 tao 保存的 placement 导致退出全屏失效，
// 由 Rust 端在主线程原子处理（IsZoomed 真实状态 + SW_RESTORE + 按需恢复最大化）
async function toggleAppFullscreen() {
  try {
    await invoke('toggle_fullscreen', { onlyExit: false });
    appFsActive = await win.isFullscreen(); // 切换后的真实状态
  } catch { /* 忽略 */ }
  syncFsDragBlock();
}
$('videoFull').addEventListener('click', viewerFullscreenAction); // L136：播放控件全屏=播放全屏
$('btnFull').addEventListener('click', toggleAppFullscreen); // LOGO 旁：全局全屏
$('btnDual').addEventListener('click', () => setDualPane(!dual.enabled)); // 双栏视图

// L136-139：明确「全局全屏」与「播放全屏」两种模式（都是真全屏、隐藏任务栏，判断不同）。
// 打开预览时记录窗口基准状态 viewerFsPrev：
//   · 'fullscreen'（全局全屏）→ 直接是播放全屏，窗口不动；关闭预览回到全局全屏。
//   · 'maximized'（最大化）→ 进入真全屏（toggle 内部记录"曾最大化"）；
//     关闭预览退出全屏，Rust 自动恢复最大化。
//   · 'normal'（一般模式）→ 预览器普通播放；点全屏进入播放全屏时记录窗口几何，
//     退出播放全屏（仍在预览器）或关闭预览时把窗口位置/尺寸恢复到记录值。
let viewerFsPrev = 'normal';
let viewerFsActive = false;
let viewerSavedGeo = null; // { x, y, w, h }（物理像素）
let viewerSavedScroll = null; // { top, left } 进入预览前的画廊滚动位置

// ─── 所有全屏模式禁止拖动窗口 ───
// 全局全屏 / 播放全屏 / 沉浸（含表演复用）期间：摘除标题栏等拖动区属性，
// 防止整屏窗口被拖离屏幕原位（露出桌面 / 破坏全屏几何）。退出时恢复。
let appFsActive = false; // 全局全屏（LOGO 旁按钮）单独跟踪
function syncFsDragBlock() {
  const blocked = viewerFsActive || appFsActive || document.body.classList.contains('immersive');
  document.querySelectorAll('[data-tauri-drag-region]').forEach((el) => {
    if (blocked) {
      if (el.hasAttribute('data-tauri-drag-region')) {
        el.removeAttribute('data-tauri-drag-region');
        el.dataset.fsDrag = '1'; // 标记为本功能摘除，退出时只恢复这些
      }
    } else if (el.dataset.fsDrag === '1') {
      el.setAttribute('data-tauri-drag-region', '');
      delete el.dataset.fsDrag;
    }
  });
}

// 退出预览器时窗口几何还原（无边框全屏 → maximized）：
// SetWindowPlacement 恢复期间抑制画廊重排，等尺寸稳定（130ms 无新 resize）后
// 只按最终尺寸布局一次并恢复滚动，黑场最后淡出，避免卡片跳动。
// （进入方向已是 Win32 单次直切到最终尺寸，无需 settle，见 captureViewerBase）
let viewerGeoPending = false;
let viewerGeoQuietTimer = 0;
let viewerGeoHardTimer = 0;
function cancelViewerGeoSettle() {
  viewerGeoPending = false;
  clearTimeout(viewerGeoQuietTimer);
  clearTimeout(viewerGeoHardTimer);
}
function finishViewerGeoSettle() {
  if (!viewerGeoPending) return;
  viewerGeoPending = false;
  clearTimeout(viewerGeoQuietTimer);
  clearTimeout(viewerGeoHardTimer);
  renderVirtual(); // 最终尺寸落定，只重排这一次
  // 重排后再恢复滚动，此时容器与进入预览前一致，位置精确还原
  if (viewerSavedScroll) {
    scroller.scrollTop = viewerSavedScroll.top;
    scroller.scrollLeft = viewerSavedScroll.left;
    viewerSavedScroll = null;
  }
  // 窗口几何已稳定：黑场 120ms 淡出后再隐藏，画廊已是最终尺寸、无跳动
  $('viewer').classList.remove('viewer-cover');
  setTimeout(() => {
    $('viewer').classList.add('hidden');
    $('viewer').classList.remove('viewer-in');
  }, 130);
}
function beginViewerGeoSettle() {
  cancelViewerGeoSettle();
  viewerGeoPending = true;
  // 每来一次 resize 都重新计时（见 window resize 监听）；900ms 硬兜底防止无 resize 事件时卡死
  viewerGeoQuietTimer = setTimeout(finishViewerGeoSettle, 130);
  viewerGeoHardTimer = setTimeout(finishViewerGeoSettle, 900);
}

const ICON_FS_EXPAND = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3"/></svg>';
const ICON_FS_COLLAPSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3v3a2 2 0 0 1-2 2H3M16 3v3a2 2 0 0 0 2 2h3M8 21v-3a2 2 0 0 0-2-2H3M16 21v-3a2 2 0 0 1 2-2h3"/></svg>';

/** 同步播放控件全屏按钮的状态（L139：按钮状态对应播放全屏） */
function syncVideoFullBtn() {
  const btn = $('videoFull');
  btn.innerHTML = viewerFsActive ? ICON_FS_COLLAPSE : ICON_FS_EXPAND;
  btn.classList.toggle('active', viewerFsActive);
  if (viewerFsPrev !== 'normal') {
    btn.title = '回到文件预览（关闭预览）'; // 场景1/2：已是播放全屏
  } else if (viewerFsActive) {
    btn.title = '回到预览器播放模式'; // 场景3：全屏中
  } else {
    btn.title = '播放全屏（双击 / Enter）';
  }
}

/** openViewer 首次打开时捕获窗口基准状态 */
async function captureViewerBase() {
  viewerSavedGeo = null;
  try {
    // 全屏切换统一走 tao（toggle_fullscreen 内部即 win.set_fullscreen），
    // tao 自己维护 fullscreen/maximized 标志与 placement，查询结果跨周期一致。
    const fs = await win.isFullscreen();
    const mx = await win.isMaximized();
    jsDiag(`captureBase fs=${fs} mx=${mx}`);
    if (fs) {
      viewerFsPrev = 'fullscreen';
      viewerFsActive = true;
    } else if (mx) {
      viewerFsPrev = 'maximized';
      viewerFsActive = true;
      // 最大化 → 无边框真全屏（Rust 端自实现：保存 maximized placement，
      // SetWindowPos 单次直切到显示器整屏矩形，不经过 normal，退出时原子还原 maximized）
      // 切换只产生一次"变大"的最终尺寸 resize：用黑场瞬现盖住画廊，等两帧上屏后再切，
      // 切完立即按最终尺寸重排一次，内容就绪即淡入
      $('viewer').classList.remove('hidden');
      $('viewer').classList.add('viewer-cover');
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      await invoke('toggle_fullscreen', { onlyExit: false });
      renderVirtual();
    } else {
      viewerFsPrev = 'normal';
      viewerFsActive = false;
    }
  } catch {
    cancelViewerGeoSettle();
    $('viewer').classList.remove('viewer-cover'); // 全屏切换失败：撤掉黑场
    viewerFsPrev = 'normal';
    viewerFsActive = false;
  }
  syncVideoFullBtn();
  syncFsDragBlock();
}

/** 退出全屏并还原记录几何（仅一般模式用） */
async function restoreViewerGeo() {
  const g = viewerSavedGeo;
  viewerSavedGeo = null;
  try {
    await invoke('toggle_fullscreen', { onlyExit: true });
    if (g) {
      // 记录值为物理像素 → 用 Physical 类型，避免重复乘 dpr
      await win.setPosition(new PhysicalPosition(g.x, g.y));
      await win.setSize(new PhysicalSize(g.w, g.h));
    }
  } catch { /* 忽略 */ }
}
async function enterViewerFs() {
  if (viewerFsPrev === 'normal') {
    // 记录窗口位置/尺寸（outer* 返回物理像素，恢复时按物理值设回）
    try {
      const pos = await win.outerPosition();
      const size = await win.outerSize();
      viewerSavedGeo = { x: pos.x, y: pos.y, w: size.width, h: size.height };
      await invoke('toggle_fullscreen', { onlyExit: false });
    } catch { /* 忽略 */ }
  }
  viewerFsActive = true;
  syncVideoFullBtn();
  syncFsDragBlock();
  setStatus('全屏播放（双击 / Enter 退出）');
}
async function exitViewerFs() {
  viewerFsActive = false;
  if (viewerFsPrev === 'normal' && viewerSavedGeo) await restoreViewerGeo();
  syncVideoFullBtn();
  syncFsDragBlock();
  setStatus('已返回预览器播放模式');
}
// L98/L106：双击 / Enter 切换预览器全屏播放（一般模式进入/退出播放全屏）
async function toggleViewerFullscreen() {
  if (viewerFsActive) await exitViewerFs();
  else await enterViewerFs();
}
/** L139：播放控件全屏按钮 / 右键菜单「全屏」统一入口（按3种场景区分响应） */
function viewerFullscreenAction() {
  if (viewerFsPrev !== 'normal') {
    // 场景1全局全屏 / 场景2最大化：打开即播放全屏 → 回到文件预览
    closeViewer();
  } else {
    // 场景3一般模式：进入播放全屏 / 回到预览器播放
    toggleViewerFullscreen();
  }
}

// ═══════════════ L130：播放模式（顺序 / 循环 / 随机 / 一次） ═══════════════
const PLAY_MODES = [
  { id: 'seq', title: '顺序播放（播完列表停止）',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h13M4 12h13M4 17h9"/><path d="M14 14l4 3-4 3"/></svg>' },
  { id: 'loop', title: '循环播放（列表循环）',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 2l4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg>' },
  { id: 'one', title: '单曲循环（当前文件循环）',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 2l4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/><text x="12" y="14.5" font-size="8" font-weight="700" fill="currentColor" stroke="none" text-anchor="middle">1</text></svg>' },
  { id: 'random', title: '随机播放',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3h5v5"/><path d="M4 20L21 3"/><path d="M21 16v5h-5"/><path d="M15 15l6 6"/><path d="M4 4l5 5"/></svg>' },
  { id: 'once', title: '一次播放（播完当前项停止）',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 5v14"/><path d="M12 5l7 7-7 7"/></svg>' },
];
let playMode = localStorage.getItem('viewerPlayMode') || 'seq';
if (!PLAY_MODES.some((m) => m.id === playMode)) playMode = 'seq';
function syncPlayModeBtn() {
  const m = PLAY_MODES.find((x) => x.id === playMode);
  const btn = $('videoPlayMode');
  btn.title = m.title;
  btn.innerHTML = m.icon;
  btn.classList.toggle('active', playMode !== 'seq');
}
/** L247：按当前播放模式设置播放器循环状态（单曲循环=开，其余=关） */
function applyPlayLoop() {
  const loop = playMode === 'one';
  if (webPlayer) webPlayer.loop = loop;
  vVideo.loop = loop;
}
$('videoPlayMode').addEventListener('click', () => {
  const i = PLAY_MODES.findIndex((m) => m.id === playMode);
  playMode = PLAY_MODES[(i + 1) % PLAY_MODES.length].id;
  localStorage.setItem('viewerPlayMode', playMode);
  syncPlayModeBtn();
  applyPlayLoop();
});
syncPlayModeBtn();

/** L130：播放结束时按模式选下一项；无下一项返回 -1 */
function pickAfterEnded() {
  if (playMode === 'once') return -1;
  // L247：单曲循环模式下播放器自身 loop 已开启（HTML5 不会触发 ended），
  // 这里兜底：万一 ended 被触发，重播当前项
  if (playMode === 'one') return state.viewerIndex;
  if (playMode === 'random') {
    const viewable = [];
    state.filtered.forEach((it, i) => {
      if (it.kind === 'image' || it.kind === 'video') viewable.push(i);
    });
    if (viewable.length === 1) return viewable[0] === state.viewerIndex ? -1 : viewable[0];
    let n = state.viewerIndex;
    while (n === state.viewerIndex) n = viewable[Math.floor(Math.random() * viewable.length)];
    return n;
  }
  // 从「下一项」开始环形查找（旧代码从当前项开始，会把自己当成下一项重播）
  const n = nextViewable(state.viewerIndex + 1, 1);
  if (n < 0 || n <= state.viewerIndex) {
    // 发生回绕：循环模式回开头；顺序模式停止
    return playMode === 'loop' ? n : -1;
  }
  return n;
}
/** vVideo ended 统一入口 */
function handlePlaybackEnded() {
  // 播完的视频进度归零：否则切到下一项/下次回到该项时会按结尾位置续播，
  // 表现为刚起播就结束、列表切换错乱
  progressReset(viewerItemPath());
  const n = pickAfterEnded();
  if (n >= 0) openViewer(n, true);
  else syncPlayIcon($('videoPlay'), true);
}

// ═══════════════ L131/L145：悬浮进度条显示当前进度帧缩略图 ═══════════════
let viewerMediaDur = 0; // 当前预览媒体总时长
const seekPreviewEl = $('seekPreview');
const seekPreviewImgEl = $('seekPreviewImg');
const seekPreviewTEl = $('seekPreviewT');
const frameCache = new Map(); // `${path}|${sec}` → objectURL/assetURL（LRU，越旧越先淘汰）
const FRAME_CACHE_MAX = 360;

function cachePut(path, sec, url) {
  const key = `${path}|${sec}`;
  if (frameCache.has(key)) frameCache.delete(key);
  frameCache.set(key, url);
  if (frameCache.size > FRAME_CACHE_MAX) {
    const [oldKey, oldUrl] = frameCache.entries().next().value;
    frameCache.delete(oldKey);
    if (oldUrl.startsWith('blob:')) URL.revokeObjectURL(oldUrl); // asset 协议 URL 无需 revoke
  }
}
function frameCacheClear() {
  for (const url of frameCache.values()) {
    if (url.startsWith('blob:')) URL.revokeObjectURL(url);
  }
  frameCache.clear();
}
let frameJobToken = 0;

// ── L131c：关键帧序列（后台 ffmpeg 实时落盘 {key}.dir/，前端轮询清单来一张显一张） ──
let frameGenMeta = null;  // { path, interval, secs: [已缓存帧秒，升序], done, pollTimer }
let frameGenBuilding = ''; // 防重复请求

/** 雪碧图（后台关键帧序列）适用判定：仅 TS/MKV 等浏览器无法直连解码的格式——
 *  它们只能靠 ffmpeg 抽帧。mp4/webm 等正常视频走实时客户端抽帧（extractVideo
 *  pump），零 ffmpeg 开销且逐秒精确。 */
function needsSeekSprite(path) {
  if (isWebPlayerActive()) return true; // 播放中走 web-demuxer/转码 = 非直连格式
  const ext = (path.match(/\.([^.\\/]+)$/) || [])[1]?.toLowerCase() || '';
  return TRANSCODE_EXTS.has(ext);
}

function buildFrames(path) {
  if (!needsSeekSprite(path)) return; // 正常视频走实时抽帧，不启动后台扫描
  if (frameGenBuilding === path) return;
  if (frameGenMeta && frameGenMeta.path === path) {
    startFramePoll();
    return;
  }
  if (!viewerMediaDur || viewerMediaDur <= 1) return;
  frameGenBuilding = path;
  invoke('build_seek_frames', { path, duration: viewerMediaDur })
    .then(([interval]) => {
      frameGenBuilding = '';
      frameGenMeta = { path, interval, secs: [], done: false, genToken: ++frameJobToken };
      startFramePoll();
    })
    .catch(() => { frameGenBuilding = ''; });
}

/** 轮询 list_seek_frames：每次拿到 (路径,秒) 全量清单，新帧进缓存、命中悬浮位立即上屏。
 *  done 前每 300ms 一次；done 且全部入缓存后停。 */
function startFramePoll() {
  const m = frameGenMeta;
  if (!m) return;
  if (m.pollTimer) clearTimeout(m.pollTimer);
  const path = m.path;
  m.pollTimer = setTimeout(function poll() {
    if (!frameGenMeta || frameGenMeta.path !== path) return; // 切文件了
    invoke('list_seek_frames', { path }).then(([interval, done, items]) => {
      if (!frameGenMeta || frameGenMeta.path !== path) return;
      if (interval > 0) m.interval = interval;
      m.done = done;
      for (const [p, sec] of items) {
        const key = `${path}|${sec}`;
        if (!frameCache.has(key)) {
          const url = convertFileSrc(p);
          frameCache.set(key, url);
          if (!m.done && !m.secs.includes(sec)) {
            m.secs.push(sec);
            // 悬浮位置命中（新帧恰好覆盖当前悬浮秒）：立即上屏
            if (hoverPath === path && hoverSec >= sec &&
                !seekPreviewEl.classList.contains('hidden')) {
              const best = nearestGenSec(path, hoverSec);
              if (best !== null) showGenFrame(path, best);
            }
          }
        }
      }
      // done：近似秒（idx×interval）整体替换为 pts.txt 精确秒——近似 key
      // 不清理会让混合列表里残留偏差帧，done 后显示必须全走精确映射
      if (done) {
        m.secs = items.map(([, s]) => s).sort((a, b) => a - b);
      }
      // 全部落缓存或已完成 → 停轮询；否则继续
      if (!(m.done && items.every(([, sec]) => frameCache.has(`${path}|${sec}`)))) {
        m.pollTimer = setTimeout(poll, 300);
      }
    }).catch(() => {
      m.pollTimer = setTimeout(poll, 600); // 出错降频重试
    });
  }, 100);
}

function stopFramePoll() {
  if (frameGenMeta?.pollTimer) {
    clearTimeout(frameGenMeta.pollTimer);
    frameGenMeta.pollTimer = 0;
  }
}

/** 清除可能的内联样式（单帧模式不需要 object-position 等） */
function clearSpriteMode() {
  seekPreviewImgEl.style.objectFit = '';
  seekPreviewImgEl.style.objectPosition = '';
  seekPreviewImgEl.style.height = '';
  seekPreviewImgEl.style.width = '';
}

/** 在已缓存的关键帧秒中找 ≤ sec 的最大项；没有则返回 null */
function nearestGenSec(path, sec) {
  const m = frameGenMeta;
  if (!m || m.path !== path || !m.secs.length) return null;
  let lo = 0, hi = m.secs.length - 1, best = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (m.secs[mid] <= sec) { best = m.secs[mid]; lo = mid + 1; }
    else hi = mid - 1;
  }
  // 关键帧序列可能在结尾覆盖不到片尾——秒超过最后一帧时退用最后一帧
  if (best === null && m.secs.length) return m.secs[0];
  return best;
}

/** 显示指定秒的关键帧（URL 已在 frameCache） */
function showGenFrame(path, sec) {
  const url = frameCache.get(`${path}|${sec}`);
  if (!url) return false;
  seekPreviewEl.classList.remove('sp-pending');
  clearSpriteMode();
  if (seekPreviewImgEl.src !== url) seekPreviewImgEl.src = url;
  return true;
}

/** 显示离 sec 最近（≤sec）的已生成关键帧；命中返回 true。
 *  进行中（近似映射）帧内容可能落后 hover 很多（扫描未及）：偏差超过 2 个窗口
 *  就放弃，让位给精确的单帧兜底；done 后是精确映射，无容差限制。 */
function showNearestGenFrame(path, sec) {
  const m = frameGenMeta;
  const best = nearestGenSec(path, sec);
  if (best === null) return false;
  if (m && !m.done && best < sec - m.interval * 2) return false;
  return showGenFrame(path, best);
}

// L145：客户端即时抽帧（独立隐藏 video + canvas，不走 IPC/ffmpeg，毫秒级出图）
const extractVideo = document.createElement('video');
extractVideo.muted = true;
extractVideo.preload = 'auto';
extractVideo.playsInline = true;
extractVideo.crossOrigin = 'anonymous'; // asset 协议带 CORS 头，保证 canvas 不被标记污染
const extractCanvas = document.createElement('canvas');
let extractSrcPath = '';

const onceOn = (el, ev, timeoutMs) => new Promise((resolve, reject) => {
  const t = setTimeout(() => { cleanup(); reject(new Error('timeout')); }, timeoutMs);
  const ok = () => { cleanup(); resolve(); };
  const bad = () => { cleanup(); reject(new Error(ev)); };
  const cleanup = () => { clearTimeout(t); el.removeEventListener(ev, ok); el.removeEventListener('error', bad); };
  el.addEventListener(ev, ok);
  el.addEventListener('error', bad);
});

/** 确保抽帧 video 已加载指定文件 */
async function ensureExtractSrc(path) {
  if (extractSrcPath === path) return;
  extractSrcPath = path;
  extractVideo.src = convertFileSrc(path);
  await onceOn(extractVideo, 'loadedmetadata', 4000);
}

// ── 客户端抽帧：seeked 与 rvfc 竞速等帧，落点校验防脏帧 ──
// 修复原实现竞态：seeked 不区分是哪次 seek，快速划动时旧请求画出的是新位置的帧
// 却写进旧秒的缓存 key（脏缓存）。现在落点校验 + 代次作废双保险。
let extractJobSeq = 0;
const SEEK_TOL = 0.35; // seek 落点容差（秒），与旧实现一致

/** 等 seek 完成且帧可用：seeked 与 rvfc 竞速，谁先到算谁（不会慢于只等 seeked） */
function waitPresentedFrame(my) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      extractVideo.removeEventListener('error', onErr);
      extractVideo.removeEventListener('seeked', onSeeked);
      if (err) reject(err); else resolve();
    };
    const timer = setTimeout(() => finish(new Error('timeout')), 1500);
    const onErr = () => finish(new Error('video-error'));
    const onSeeked = () => finish(my !== extractJobSeq ? new Error('superseded') : null);
    extractVideo.addEventListener('error', onErr);
    extractVideo.addEventListener('seeked', onSeeked);
    if (extractVideo.requestVideoFrameCallback) {
      extractVideo.requestVideoFrameCallback(() => {
        finish(my !== extractJobSeq ? new Error('superseded') : null);
      });
    }
  });
}

/** 抽取一帧：seek → 等帧可用 → 画 canvas → JPEG blob（异步编码不占主线程）→ objectURL */
async function extractFrame(path, sec) {
  await ensureExtractSrc(path);
  const my = ++extractJobSeq;
  if (Math.abs(extractVideo.currentTime - sec) > SEEK_TOL) {
    extractVideo.currentTime = sec;
    await waitPresentedFrame(my);
  } else if (extractVideo.readyState < 2) {
    await onceOn(extractVideo, 'loadeddata', 1500); // 位置已对但帧未就绪（首次加载）
  }
  if (my !== extractJobSeq) throw new Error('superseded');
  if (Math.abs(extractVideo.currentTime - sec) > SEEK_TOL) throw new Error('seek-drift');
  const vw = extractVideo.videoWidth;
  const vh = extractVideo.videoHeight;
  if (!vw || !vh) throw new Error('no-dim');
  const w = 320;
  const h = Math.max(2, Math.round((vh / vw) * w / 2) * 2);
  extractCanvas.width = w;
  extractCanvas.height = h;
  extractCanvas.getContext('2d').drawImage(extractVideo, 0, 0, w, h);
  const blob = await new Promise((res, rej) => {
    extractCanvas.toBlob((b) => (b ? res(b) : rej(new Error('blob-fail'))), 'image/jpeg', 0.82);
  });
  if (my !== extractJobSeq) throw new Error('superseded');
  return URL.createObjectURL(blob);
}

/** IPC 抽帧（web-demuxer/转码主路径 + 客户端失败后备）；带 60ms 防抖 */
let ipcDebounce = 0;
function ipcExtractFrame(path, sec, myToken) {
  const d = ++ipcDebounce;
  setTimeout(() => {
    if (d !== ipcDebounce) return; // 移动中：新请求取消旧的
    invoke('frame_at', { path, time: sec }).then((p) => {
      const url = convertFileSrc(p);
      cachePut(path, sec, url);
      if (myToken === frameJobToken) revealFrame(path, sec, url);
    }).catch(() => { /* 失败保留旧帧 */ });
  }, 60);
}

let hoverPath = '', hoverSec = -1; // 当前悬浮位置

// ── 抽帧执行器（pump）：同一时刻只跑一个 seek；主请求随时插队，预取绝不饿死主请求 ──
// （上一版预取与主请求互相作废、且预取列表不含中心秒，导致主帧饿死反而更慢——已改单执行器）
let pumpPath = '';
let pumpIdle = true;
let pumpWake = null;
let wantSec = -1, wantToken = 0;           // 主请求：当前悬浮秒（最高优先级）
let prefetchList = [], prefetchIdx = 0, prefetchOn = false;

function wakePump() { pumpWake?.(); }
function startPrefetch(sec) { // 以中心向 ±8 秒交替展开（中心秒由主请求处理，不重复入列）
  prefetchList = [];
  for (let d = 1; d <= 8; d++) prefetchList.push(sec + d, sec - d);
  prefetchIdx = 0; prefetchOn = true;
}
function extractStop() { // 关预览/离开进度条：停 pump 并作废在途抽帧
  pumpPath = ''; wantSec = -1; prefetchOn = false; prefetchList = [];
  extractJobSeq++;
  pumpWake?.();
}
/** 帧就绪后刷新气泡（hover 已移走则丢弃） */
function revealFrame(path, sec, url) {
  if (hoverPath !== path || hoverSec !== sec) return;
  seekPreviewEl.classList.remove('sp-pending');
  if (seekPreviewImgEl.src !== url) seekPreviewImgEl.src = url;
}

async function pumpLoop() {
  pumpIdle = false;
  try {
    while (pumpPath) {
      const path = pumpPath;
      let sec = -1, isWant = false;
      if (wantSec >= 0) { sec = wantSec; wantSec = -1; isWant = true; }
      else if (prefetchOn) {
        const dur = Math.ceil(viewerMediaDur || 0);
        while (prefetchIdx < prefetchList.length) {
          const s = prefetchList[prefetchIdx++];
          if (s < 0 || (dur && s > dur) || frameCache.has(`${path}|${s}`)) continue;
          sec = s; break;
        }
      }
      if (sec < 0) { // 无活：休眠到新请求唤醒
        await new Promise((r) => { pumpWake = r; });
        pumpWake = null;
        continue;
      }
      try {
        const url = await extractFrame(path, sec);
        if (pumpPath !== path) { URL.revokeObjectURL(url); return; }
        cachePut(path, sec, url);
        revealFrame(path, sec, url); // 主请求或预取命中当前悬浮秒都会刷新
      } catch (err) {
        if (String(err?.message || err) === 'superseded') continue; // 主请求插入，让位
        if (isWant) ipcExtractFrame(path, sec, wantToken); // 客户端失败退 IPC
        // 预取单帧失败：跳过继续
      }
    }
  } finally { pumpIdle = true; }
}
function kickPump(path) {
  if (!pumpIdle) return; // 循环在跑：新 wantSec 下一迭代处理
  pumpPath = path;
  pumpLoop();
}

/** 显示指定时间的帧（按整秒一档；HTML5 可播文件走客户端即时抽帧，其余走 IPC） */
function showSeekFrame(path, t, leftPx, barW) {
  const sec = Math.max(0, Math.round(t));
  hoverPath = path; hoverSec = sec;
  seekPreviewTEl.textContent = fmtDur(t) || '0:00';
  // 位置：夹在 [88, width-88]，防止超出进度条两端
  seekPreviewEl.style.left = Math.max(88, Math.min(barW - 88, leftPx)) + 'px';
  seekPreviewEl.classList.remove('hidden');
  // 优先级：精确秒帧（客户端抽帧/单帧缓存）> 已生成关键帧序列的 ≤sec 最近帧
  // > 兜底抽帧。关键帧命中即可毫秒级显示，不遮蔽后续更精确的缓存帧。
  if (!frameCache.get(`${path}|${sec}`) && showNearestGenFrame(path, sec)) return;
  // 未就绪：启动后台关键帧序列生成，同时走单帧路径兜底
  buildFrames(path);
  const key = `${path}|${sec}`;
  const hit = frameCache.get(key);
  if (isWebPlayerActive()) {
    if (hit) {
      seekPreviewEl.classList.remove('sp-pending');
      clearSpriteMode();
      if (seekPreviewImgEl.src !== hit) seekPreviewImgEl.src = hit;
    } else {
      seekPreviewEl.classList.add('sp-pending');
      ipcExtractFrame(path, sec, ++frameJobToken);
    }
    return;
  }
  if (hit) {
    seekPreviewEl.classList.remove('sp-pending');
    clearSpriteMode();
    if (seekPreviewImgEl.src !== hit) seekPreviewImgEl.src = hit;
  } else {
    seekPreviewEl.classList.add('sp-pending');
    if (!pumpIdle && pumpPath !== path) {
      pumpPath = path;
      extractJobSeq++;
    }
    wantSec = sec;
    wantToken = ++frameJobToken;
    extractJobSeq++;
    wakePump();
  }
  startPrefetch(sec);
  kickPump(path);
}
$('videoSeek').addEventListener('pointerenter', () => {
  const path = viewerItemPath();
  if (path) {
    // 雪碧图构建在 pointerenter 触发，hover 前预跑，到 hover 时大概率已就绪
    buildFrames(path);
    if (!isWebPlayerActive()) ensureExtractSrc(path).catch(() => {});
  }
});
let seekMoveRaf = 0, seekMoveEvt = null;
$('videoSeek').addEventListener('pointermove', (e) => {
  seekMoveEvt = e;
  if (seekMoveRaf) return; // rAF 合并：一帧最多处理一次，高频划动不再连续打断
  seekMoveRaf = requestAnimationFrame(() => {
    seekMoveRaf = 0;
    const ev = seekMoveEvt;
    seekMoveEvt = null;
    if (!ev) return;
    const path = viewerItemPath();
    if (!path || !viewerMediaDur) return;
    const r = $('videoSeek').getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width));
    showSeekFrame(path, ratio * viewerMediaDur, ratio * r.width, r.width);
  });
});
$('videoSeek').addEventListener('pointerleave', () => {
  seekPreviewEl.classList.add('hidden');
  extractStop();
  stopFramePoll(); // 停逐帧轮询（进入播放才继续）
});


// ═══════════════ 音频播放模块（独立于预览层，支持后台播放） ═══════════════
// 队列/索引/音量都持久化到配置；收起面板或关闭预览都不会中断播放。
let audioMode = 'list'; // list | one | shuffle

const AUDIO_ICO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>';

function audioQueue() { return state.cfg?.audioQueue ?? (state.cfg.audioQueue = []); }
const audioIndex = () => state.cfg?.audioQueueIndex ?? 0;
function setAudioIndex(i) {
  if (!state.cfg) return;
  state.cfg.audioQueueIndex = Math.max(0, i);
  saveCfg();
}
const audioCurrent = () => audioQueue()[audioIndex()] ?? '';

/** 面板开关（与播放状态无关，收起后继续后台播放） */
function openAudioPanel() {
  renderAudioNow();
  renderAudioQueue();
  $('audioPanel').classList.remove('hidden');
}
function closeAudioPanel() { $('audioPanel').classList.add('hidden'); }

/** 用一批路径替换队列并从 start 开始播放 */
function audioSetQueue(paths, start = 0) {
  if (!state.cfg) return;
  state.cfg.audioQueue = [...paths];
  setAudioIndex(start);
  renderAudioQueue();
  playAudioIndex(start);
}

/** 播放队列第 i 首（环形） */
async function playAudioIndex(i) {
  const q = audioQueue();
  if (!q.length) return;
  const idx = ((i % q.length) + q.length) % q.length;
  setAudioIndex(idx);
  const path = q[idx];
  vAudio.src = convertFileSrc(path);
  vAudio.volume = (state.cfg.audioVolume ?? 100) / 100;
  vAudio.muted = !!state.cfg.audioMuted;
  vAudio.playbackRate = Number($('audioSpeed').value) || 1;
  syncAudioVolumeUI();
  renderAudioNow();
  renderAudioQueue();
  try { await vAudio.play(); } catch { /* 自动播放限制等，忽略 */ }
  loadAudioMeta(path); // 标题/艺术家/封面异步补
}

/** 补齐当前曲目的元信息与封面 */
async function loadAudioMeta(path) {
  const item = state.items.find((m) => m.path === path);
  const fallback = item ? item.name.replace(/\.[^.]+$/, '') : (path.split(/[\\/]/).pop() || '');
  let info = state.infoCache.get(path);
  if (!info) {
    try {
      info = await invoke('get_media_info', { path, kind: 'audio' });
      state.infoCache.set(path, info);
    } catch { info = null; }
  }
  if (audioCurrent() !== path) return; // 期间已切歌
  $('audioTitle').textContent = info?.title || fallback || '未知曲目';
  $('audioArtist').textContent = [info?.artist, info?.album].filter(Boolean).join(' · ') || '';
  setAudioCover(info?.coverPath || null);
}

/** 封面：有内嵌封面显示图片，没有则显示音频图标 */
function setAudioCover(coverPath) {
  $('audioCover').innerHTML = coverPath
    ? `<img src="${convertFileSrc(coverPath)}" alt="" draggable="false">`
    : AUDIO_ICO;
}

function syncAudioVolumeUI() {
  const v = Math.round((vAudio.volume ?? 1) * 100);
  $('audioVol').value = String(vAudio.muted ? 0 : v);
  $('audioMute').classList.toggle('active', vAudio.muted || v === 0);
}

function audioNext(auto = false) {
  const q = audioQueue();
  if (!q.length) return;
  if (auto && audioMode === 'one') { vAudio.currentTime = 0; vAudio.play().catch(() => {}); return; }
  if (audioMode === 'shuffle' && q.length > 1) {
    let n = audioIndex();
    while (n === audioIndex()) n = Math.floor(Math.random() * q.length);
    playAudioIndex(n);
    return;
  }
  playAudioIndex(audioIndex() + 1);
}

function audioPrev() {
  if (!audioQueue().length) return;
  if (vAudio.currentTime > 3) { vAudio.currentTime = 0; return; } // 常见播放器行为
  playAudioIndex(audioIndex() - 1);
}

function audioToggle() {
  if (!audioQueue().length) return;
  if (vAudio.paused) vAudio.play().catch(() => {}); else vAudio.pause();
}

/** 下一首播放：插到当前曲目之后 */
function audioPlayNext(path) {
  const q = audioQueue();
  const at = q.indexOf(path);
  if (at >= 0) q.splice(at, 1);
  q.splice(Math.min(audioIndex() + 1, q.length), 0, path);
  renderAudioQueue();
  saveCfg();
  if (q.length === 1) playAudioIndex(0); // 队列原本为空：直接开播
}

/** 追加到队列末尾（去重） */
function audioEnqueue(paths) {
  const q = audioQueue();
  let added = 0;
  for (const p of paths) {
    if (!q.includes(p)) { q.push(p); added++; }
  }
  renderAudioQueue();
  saveCfg();
  if (added && !vAudio.src) playAudioIndex(0);
  return added;
}

function renderAudioNow() {
  const path = audioCurrent();
  const item = state.items.find((m) => m.path === path);
  $('npMini').classList.toggle('hidden', !path);
  const name = path ? (item ? item.name.replace(/\.[^.]+$/, '') : (path.split(/[\\/]/).pop() || '')) : '';
  $('npTitle').textContent = name;
  $('npTitle').title = path;
  syncPlayIcon($('audioPlay'), vAudio.paused);
  syncPlayIcon($('npPlay'), vAudio.paused);
  const n = audioQueue().length;
  $('apCount').textContent = n ? `共 ${n} 首` : '';
  if (!path) { $('audioTitle').textContent = '未在播放'; $('audioArtist').textContent = ''; setAudioCover(null); }
}

function renderAudioQueue() {
  const q = audioQueue();
  const cur = audioIndex();
  $('apList').innerHTML = q.length
    ? q.map((p, i) => {
        const item = state.items.find((m) => m.path === p);
        const nm = item ? item.name : (p.split(/[\\/]/).pop() || p);
        return `<div class="ap-item${i === cur ? ' active' : ''}" data-api="${i}" title="${escapeAttr(p)}">
          <span class="ap-idx">${i + 1}</span>
          <span class="flex-1 truncate">${escapeHtml(nm)}</span>
          <span class="ap-dur">${item?.duration ? fmtDur(item.duration) : ''}</span>
          <span class="ap-del" data-apdel="${i}" title="从列表移除">✕</span>
        </div>`;
      }).join('')
    : `<div class="px-2 py-3 text-xs opacity-40">播放列表为空 —— 双击音频文件，或用右键「添加到播放列表」</div>`;
}

/** 当前文件夹的音频列表（按显示顺序），以及指定项在其中的位置 */
function audioPathsFrom(idx) {
  const paths = state.filtered.filter((i) => i.kind === 'audio').map((i) => i.path);
  const start = paths.indexOf(state.filtered[idx]?.path);
  return { paths, start: Math.max(0, start) };
}

/** 恢复播放器状态：视频/音频音量与静音、音频队列（配置持久化） */
function restorePlayerState() {
  const c = state.cfg ?? {};
  // 视频 / 卡片预览
  const vv = Math.max(0, Math.min(100, Number(c.videoVolume ?? 100)));
  $('videoVol').value = String(vv);
  vVideo.volume = vv / 100;
  vVideo.muted = !!c.videoMuted || vv === 0;
  $('videoMute').classList.toggle('active', vVideo.muted);
  // 独立音频模块
  const av = Math.max(0, Math.min(100, Number(c.audioVolume ?? 100)));
  vAudio.volume = av / 100;
  vAudio.muted = !!c.audioMuted || av === 0;
  $('audioVol').value = String(vAudio.muted ? 0 : av);
  $('audioMute').classList.toggle('active', vAudio.muted);
  // 音频队列：恢复上次曲目（就绪但不自动播放）
  const cur = audioCurrent();
  if (cur) { vAudio.src = convertFileSrc(cur); loadAudioMeta(cur); }
  renderAudioNow();
  renderAudioQueue();
}


// ─── 音频模块事件 ───
$('audioPlay').addEventListener('click', audioToggle);
$('npPlay').addEventListener('click', audioToggle);
$('audioPrev').addEventListener('click', audioPrev);
$('npPrev').addEventListener('click', audioPrev);
$('audioNext').addEventListener('click', () => audioNext(false));
$('npNext').addEventListener('click', () => audioNext(false));
$('btnAudio').addEventListener('click', () => {
  if ($('audioPanel').classList.contains('hidden')) openAudioPanel(); else closeAudioPanel();
});
$('audioPanelClose').addEventListener('click', closeAudioPanel);
$('audioPanelBackdrop').addEventListener('click', closeAudioPanel);
$('audioMode').addEventListener('click', () => {
  audioMode = audioMode === 'list' ? 'one' : audioMode === 'one' ? 'shuffle' : 'list';
  $('audioMode').classList.toggle('active', audioMode !== 'list');
  setStatus(audioMode === 'list' ? '列表循环' : audioMode === 'one' ? '单曲循环' : '随机播放');
});
$('apClear').addEventListener('click', () => {
  audioSetQueue([], 0);
  vAudio.pause();
  vAudio.removeAttribute('src');
  renderAudioNow();
  renderAudioQueue();
});
$('apAddDir').addEventListener('click', () => {
  const auds = state.items.filter((i) => i.kind === 'audio').map((i) => i.path);
  if (!auds.length) { setStatus('当前文件夹没有音频文件', true); return; }
  const n = audioEnqueue(auds);
  setStatus(n ? `已加入 ${n} 首` : '这些音频都已在列表中');
});
$('apList').addEventListener('click', (e) => {
  const del = e.target.closest('[data-apdel]');
  if (del) {
    const i = Number(del.dataset.apdel);
    const q = audioQueue();
    q.splice(i, 1);
    if (i < audioIndex()) {
      setAudioIndex(audioIndex() - 1);
    } else if (i === audioIndex()) {
      if (q.length) { renderAudioQueue(); playAudioIndex(Math.min(i, q.length - 1)); return; }
      vAudio.pause();
      vAudio.removeAttribute('src');
    }
    renderAudioQueue();
    renderAudioNow();
    saveCfg();
    return;
  }
  const row = e.target.closest('[data-api]');
  if (row) playAudioIndex(Number(row.dataset.api));
});
vAudio.addEventListener('play', () => { syncPlayIcon($('audioPlay'), false); syncPlayIcon($('npPlay'), false); });
vAudio.addEventListener('pause', () => { syncPlayIcon($('audioPlay'), true); syncPlayIcon($('npPlay'), true); });
vAudio.addEventListener('timeupdate', () => {
  const p = vAudio.duration ? vAudio.currentTime / vAudio.duration : 0;
  $('audioSeekFill').style.width = p * 100 + '%';
  $('audioSeekKnob').style.left = p * 100 + '%';
  $('audioCur').textContent = fmtDur(vAudio.currentTime) || '0:00';
});
vAudio.addEventListener('durationchange', () => { $('audioDur').textContent = fmtDur(vAudio.duration) || '0:00'; });
vAudio.addEventListener('ended', () => audioNext(true));
initSeekDrag($('audioSeek'), (p) => { if (vAudio.duration) vAudio.currentTime = p * vAudio.duration; });
$('audioMute').addEventListener('click', () => {
  vAudio.muted = !vAudio.muted;
  if (state.cfg) state.cfg.audioMuted = vAudio.muted; // 音量状态持久化
  syncAudioVolumeUI();
  saveCfg();
});
$('audioVol').addEventListener('input', (e) => {
  vAudio.volume = Number(e.target.value) / 100;
  vAudio.muted = vAudio.volume === 0;
  if (state.cfg) { state.cfg.audioVolume = Number(e.target.value); state.cfg.audioMuted = vAudio.muted; }
  syncAudioVolumeUI();
  saveCfg();
});
$('audioSpeed').addEventListener('change', (e) => { vAudio.playbackRate = Number(e.target.value); });


// ═══════════════ 视频播放引擎分流（HTML5 直连 / ffmpeg 硬件转码流） ═══════════════
// 需要服务端转码的容器格式（浏览器不支持这些容器，编码通常可直解）
const TRANSCODE_EXTS = new Set(['ts', 'mts', 'm2ts', 'mkv', 'avi', 'flv', 'wmv', 'rm', 'rmvb', 'vob', '3gp', 'ogv']);

// ─── web-demuxer 播放器状态 ───────────────────────────
// 全屏预览中走 web-demuxer + MSE 路径时使用的实例
let webPlayer = null;
function isWebPlayerActive() { return webPlayer !== null; }

// 浏览器编码支持探测：canPlayType 运行时判定（HEVC 依赖 Windows 扩展，逐机不同）；
// 不在表内的编码（wmv3/mpeg2video/prores/vvc…）Chromium 一律不支持 → 需转码
const CODEC_PROBE = {
  h264: 'video/mp4; codecs="avc1.42E01E"', avc1: 'video/mp4; codecs="avc1.42E01E"',
  hevc: 'video/mp4; codecs="hvc1"', h265: 'video/mp4; codecs="hvc1"',
  vp9: 'video/mp4; codecs="vp09.00.10.08"', av1: 'video/mp4; codecs="av01.0.04M.08"',
  vp8: 'video/webm; codecs="vp8"', theora: 'video/ogg; codecs="theora"',
};
let codecProbeEl = null;
const codecProbeCache = new Map();
function browserCanPlay(codec) {
  const c = String(codec || '').toLowerCase();
  if (!c) return true; // 未探测到编码：按容器判断
  if (codecProbeCache.has(c)) return codecProbeCache.get(c);
  const mime = CODEC_PROBE[c];
  codecProbeEl ||= document.createElement('video');
  const ok = mime ? !!codecProbeEl.canPlayType(mime) : false;
  codecProbeCache.set(c, ok);
  return ok;
}

/**
 * 判断指定视频文件将使用的播放引擎，返回中文标签。
 * @param {string} path 文件路径
 * @param {number} [idx] 该项在 filtered 中的索引（用于判断是否正在播放）
 */
function engineLabel(path, idx) {
  const ext = (path.match(/\.([^.\\/]+)$/) || [])[1]?.toLowerCase() || '';
  const isPlaying = idx != null && state.viewerIndex === idx;
  if (isPlaying) {
    // 优先展示转码返回的实际引擎（如「h264_nvenc · GPU 零拷贝」）
    if (activeEngine) return activeEngine;
    // 播放中的 src 是 HTTP 流说明走了转码
    if (vVideo.src && vVideo.src.includes('/stream/')) return 'ffmpeg 硬件转码 · 流式';
    return 'HTML5 · video';
  }
  if (TRANSCODE_EXTS.has(ext)) return 'ffmpeg 硬件转码 · 流式';
  // 容器可直连但编码浏览器不解（如 mp4 里的 hevc/vvc）→ 播放时实际会回退转码
  const vc = state.infoCache.get(path)?.videoCodec;
  if (vc && !browserCanPlay(vc)) return 'ffmpeg 硬件转码 · 流式';
  return 'HTML5 · video';
}

// ─── 预览器邻居预载：图片上下 3 张离屏解码，切换零闪屏；直连视频上下 1 个预热缓冲 ───
const VIEWER_IMG_PREFETCH = 3;
const viewerImgPool = new Map();  // idx -> HTMLImageElement（离屏解码，浏览器缓存复用）
// 图片写回原图后的破缓存参数：保存过的文件 URL 追加 ?t=，绕开 WebView 旧图缓存
let imgBust = '';
// 写回后新图的 blob URL（fetch cache:'reload' 强制绕过 WebView 缓存，关闭预览时 revoke）
let savedBlobUrl = '';
const viewerVidWarm = new Map();  // idx -> HTMLVideoElement（离屏缓冲）
let viewerWarmBox = null;
let viewerCurKind = null;         // 当前预览器媒体类型（image/video/null），切换保留旧帧用

/** 把 vVideo 当前帧冻结到 canvas 遮罩盖住舞台（新视频就绪前旧帧不消失） */
function showVideoFreeze() {
  const box = $('videoFreeze');
  if (!box || vVideo.videoWidth <= 0) return;
  const c = box.querySelector('canvas');
  try {
    c.width = vVideo.videoWidth;
    c.height = vVideo.videoHeight;
    c.getContext('2d').drawImage(vVideo, 0, 0);
    box.classList.remove('hidden');
    box.classList.add('flex');
  } catch { /* 帧不可绘制时放弃遮罩（极少见），退回普通切换 */ }
}
function hideVideoFreeze() {
  const box = $('videoFreeze');
  if (!box) return;
  box.classList.add('hidden');
  box.classList.remove('flex');
}

// 预览层入场：内容首帧就绪前保持透明（CSS：#viewer opacity:0 → .viewer-in 淡入），
// 消除"空舞台先黑几帧再出内容"；最大化进入时预览层已是 viewer-cover 黑场，直接转 in
let viewerRevealFailsafe = 0;
function revealViewer() {
  // cover 纯黑场 → in 正常态（同为不透明，无跳变；恢复淡入过渡）
  $('viewer').classList.add('viewer-in');
  $('viewer').classList.remove('viewer-cover');
  clearTimeout(viewerRevealFailsafe);
}
/** 打开预览器：先挂载但不淡入，内容分支在首帧就绪后调 revealViewer */
function armViewerReveal() {
  $('viewer').classList.remove('viewer-in');
  clearTimeout(viewerRevealFailsafe);
  // 兜底：本地文件解码异常/事件丢失时，最多 500ms 后强制淡入，绝不卡在透明状态
  viewerRevealFailsafe = setTimeout(revealViewer, 500);
}

function ensureWarmBox() {
  if (!viewerWarmBox) {
    viewerWarmBox = document.createElement('div');
    // 放在屏外但仍参与缓冲（display:none 在部分内核下会暂停媒体预取）
    viewerWarmBox.style.cssText =
      'position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0;pointer-events:none;z-index:-1;overflow:hidden';
    document.body.appendChild(viewerWarmBox);
  }
  return viewerWarmBox;
}

/** 从 from 起沿 dir（±1）找第 step 个可预览项（image/video），环形查找；无则 -1 */
function nthViewable(from, dir, step) {
  const n = state.filtered.length;
  let cur = from, found = 0;
  for (let k = 0; k < n; k++) {
    cur = (((cur + dir) % n) + n) % n;
    const it = state.filtered[cur];
    if (it?.kind === 'image' || it?.kind === 'video') {
      if (++found === step) return cur;
    }
  }
  return -1;
}

/** 视频是否浏览器可直连（mkv/ts 等需服务端转码，预热会打断当前转码流，不预热） */
function directPlayableVideo(path) {
  const ext = (path.match(/\.([^.\\/]+)$/) || [])[1]?.toLowerCase() || '';
  return !!ext && !TRANSCODE_EXTS.has(ext);
}

/** openViewer 后调用：把上下 3 张图片预解码、上下 1 个直连视频预缓冲，切换时即时呈现 */
function prefetchNeighbors(idx) {
  const wantImgs = new Map(); // idx -> path
  const wantVids = new Map();
  for (const dir of [-1, 1]) {
    for (let s = 1; s <= VIEWER_IMG_PREFETCH; s++) {
      const i = nthViewable(idx, dir, s);
      if (i < 0) continue;
      const it = state.filtered[i];
      if (!it) continue;
      if (it.kind === 'image') wantImgs.set(i, it.path);
      else if (s === 1 && directPlayableVideo(it.path)) wantVids.set(i, it.path);
    }
  }
  // 图片池：移除窗口外的，补入新的
  for (const i of viewerImgPool.keys()) {
    if (!wantImgs.has(i)) { const im = viewerImgPool.get(i); im.src = ''; viewerImgPool.delete(i); }
  }
  for (const [i, p] of wantImgs) {
    if (!viewerImgPool.has(i)) {
      const im = new Image();
      im.decoding = 'async';
      im.src = convertFileSrc(p) + imgBust;
      // 显式解码：切到该图时 img.src 赋值即呈现，无需再等解码
      if (im.decode) im.decode().catch(() => {});
      viewerImgPool.set(i, im);
    }
  }
  // 视频预热：仅保留 ±1
  for (const i of viewerVidWarm.keys()) {
    if (!wantVids.has(i)) {
      const v = viewerVidWarm.get(i);
      v.pause(); v.removeAttribute('src');
      try { v.load(); } catch { /* 忽略 */ }
      v.remove();
      viewerVidWarm.delete(i);
    }
  }
  for (const [i, p] of wantVids) {
    if (viewerVidWarm.has(i)) continue;
    const v = document.createElement('video');
    v.muted = true;
    v.preload = 'auto';
    v.playsInline = true;
    // 预热时直接 seek 到续播点：切过去后即使要重建播放，目标片段也已在缓存中
    const resume = progressGet(p);
    if (resume > 0) {
      const onMeta = () => {
        if (v.duration) v.currentTime = Math.min(resume, v.duration - 0.5);
        v.removeEventListener('loadedmetadata', onMeta);
      };
      v.addEventListener('loadedmetadata', onMeta);
    }
    v.src = convertFileSrc(p);
    ensureWarmBox().appendChild(v);
    viewerVidWarm.set(i, v);
  }
}

/** 关闭预览器：释放全部预载资源 */
function prefetchClear() {
  for (const im of viewerImgPool.values()) im.src = '';
  viewerImgPool.clear();
  for (const v of viewerVidWarm.values()) {
    v.pause();
    v.removeAttribute('src');
    try { v.load(); } catch { /* 忽略 */ }
    v.remove();
  }
  viewerVidWarm.clear();
}

// ═══════════════ 辅助音轨（ffmpeg 转码后与视频同步） ═══════════════
// 用于 web-demuxer 不支持的音轨（如 eac3/dts）：ffmpeg 转码为 AAC，
// 由隐藏的 viewerAudio 播放，监听 vVideo 事件保持同步。
let extAudioCleanup = null;

let audioMediaSource = null;
let audioSourceBuffer = null;
let audioChunkQueue = [];
let audioAppendPending = false;
let audioUnlistenChunk = null;
let audioUnlistenEnd = null;

async function setupExternalAudio(path, audioIndex, viewerIdx) {
  // 清理上一次
  if (extAudioCleanup) { extAudioCleanup(); extAudioCleanup = null; }

  try {
    setStatus('音轨解码中…', false);

    // 创建 MediaSource
    audioMediaSource = new MediaSource();
    viewerAudio.src = URL.createObjectURL(audioMediaSource);
    viewerAudio.playbackRate = vVideo.playbackRate;

    await new Promise((resolve, reject) => {
      const onOpen = () => {
        audioMediaSource.removeEventListener('sourceopen', onOpen);
        try {
          audioSourceBuffer = audioMediaSource.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
          audioSourceBuffer.mode = 'segments';
          audioSourceBuffer.addEventListener('updateend', flushAudioQueue);
          resolve();
        } catch (e) { reject(e); }
      };
      audioMediaSource.addEventListener('sourceopen', onOpen);
      setTimeout(() => reject(new Error('sourceopen timeout')), 5000);
    });

    // 启动 ffmpeg 实时转码音频为 fMP4
    await invoke('stream_audio', { path, audioIndex });

    // 监听音频数据块
    audioUnlistenChunk = await listen('audio-chunk', (e) => {
      const bin = atob(e.payload);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      audioChunkQueue.push(bytes.buffer);
      flushAudioQueue();
    });

    audioUnlistenEnd = await listen('audio-end', () => {
      // 流结束，等队列排空后标记 MediaSource 结束
      const check = () => {
        if (audioChunkQueue.length === 0 && audioSourceBuffer && !audioSourceBuffer.updating) {
          try { audioMediaSource?.endOfStream(); } catch {}
        } else {
          setTimeout(check, 200);
        }
      };
      check();
    });

    setStatus('', false);

    // 同步播放状态：video 驱动 audio
    const onPlay = () => { viewerAudio.play().catch(() => {}); };
    const onPause = () => { viewerAudio.pause(); };
    const onSeek = () => {
      const t = vVideo.currentTime;
      if (Math.abs(viewerAudio.currentTime - t) > 0.5) {
        try { viewerAudio.currentTime = t; } catch {}
      }
    };
    const onRate = () => { viewerAudio.playbackRate = vVideo.playbackRate; };
    const onEnded = () => { viewerAudio.pause(); };

    vVideo.addEventListener('play', onPlay);
    vVideo.addEventListener('pause', onPause);
    vVideo.addEventListener('seeked', onSeek);
    vVideo.addEventListener('ratechange', onRate);
    vVideo.addEventListener('ended', onEnded);

    extAudioCleanup = () => {
      vVideo.removeEventListener('play', onPlay);
      vVideo.removeEventListener('pause', onPause);
      vVideo.removeEventListener('seeked', onSeek);
      vVideo.removeEventListener('ratechange', onRate);
      vVideo.removeEventListener('ended', onEnded);
    };

    if (!vVideo.paused) viewerAudio.play().catch(() => {});
  } catch (e) {
    console.warn('[external-audio] 实时音频失败，无声播放:', e);
    setStatus('音轨解码失败，无声播放', true);
  }
}

function flushAudioQueue() {
  if (!audioSourceBuffer || audioSourceBuffer.updating || audioChunkQueue.length === 0) return;
  audioAppendPending = true;
  const chunk = audioChunkQueue.shift();
  try {
    audioSourceBuffer.appendBuffer(chunk);
  } catch (e) {
    console.warn('[audio] appendBuffer failed:', e);
  }
}

function cleanupExternalAudio() {
  if (extAudioCleanup) { extAudioCleanup(); extAudioCleanup = null; }
  audioUnlistenChunk?.(); audioUnlistenChunk = null;
  audioUnlistenEnd?.(); audioUnlistenEnd = null;
  audioChunkQueue = [];
  audioSourceBuffer = null;
  audioMediaSource = null;
  invoke('stop_audio_stream').catch(() => {});
  viewerAudio.pause();
  viewerAudio.removeAttribute('src');
  viewerAudio.load();
}

// ═══════════════ 画廊预览 ═══════════════
async function openViewer(idx, quiet = false) {
  // 进入预览器：收起搜索历史面板，避免它浮在预览器之上
  hideSearchHistory();
  const si = $('searchInput');
  if (si) si.blur();
  if (idx < 0 || idx >= state.filtered.length) return;
  if (perf.active) return; // 表演中不打开预览器
  // 音频走独立播放模块（不进预览层；面板可收起，继续后台播放）
  if (state.filtered[idx]?.kind === 'audio') {
    const { paths, start } = audioPathsFrom(idx);
    openAudioPanel();
    audioSetQueue(paths, start);
    return;
  }
  // 文件夹 / 音频不可预览：从该位置向后找第一个可预览项
  const target = nextViewable(idx, 1);
  if (target < 0) return;
  idx = target;
  const prevViewerIdx = state.viewerIndex;
  state.viewerIndex = idx;
  viewerSuspendState = null; // 切换文件：作废旧的挂起现场
  const item = state.filtered[idx];
  // L90：仅首次打开（预览层之前是隐藏的）才短暂亮出悬浮控件；切换文件不唤醒
  const wasHidden = $('viewer').classList.contains('hidden');
  if (wasHidden) {
    // 必须先存滚动位置：captureViewerBase 会让窗口最大化→真全屏，视口变高时
    // 浏览器会把 scrollTop 向小钳制，await 之后再存就已经是被钳过的错误值
    viewerSavedScroll = { top: scroller.scrollTop, left: scroller.scrollLeft };
    cancelViewerGeoSettle(); // 极端情况下过渡未完成又重新进入：作废旧 settle
    await captureViewerBase(); // L129：首次打开捕获窗口基准状态
  }
  viewerWakePending = !quiet && wasHidden;
  $('viewer').classList.remove('hidden');
  if (wasHidden) armViewerReveal(); // 首帧就绪前透明，由各内容分支 revealViewer 淡入
  if (viewerWakePending) wakeViewerUI();
  $('viewerTitle').textContent = item.name;
  // L62：控制条左侧显示缩略文件名
  const vfn = $('videoFileName');
  if (vfn) { vfn.textContent = item.name; vfn.title = item.name; }
  $('viewerIndex').textContent = `${idx + 1} / ${state.filtered.length}`;
  vpMarkActive(); // L99：同步播放列表高亮
  updateVideoInfoPanel(); // L152：解码信息悬浮层随文件切换刷新（未开启时内部自动隐藏）
  // 媒体层不再一刀切隐藏：切换期间旧帧保留在舞台上（图片旧图/视频冻结帧），
  // 新内容首帧就绪后再遮盖，做到接近 0 帧切换
  const prevKind = viewerCurKind;
  viewerCurKind = item.kind;
  // 字幕：非视频项一律隐藏字幕层并收起面板
  if (item.kind !== 'video') {
    viewerSubList = [];
    viewerSubTrack = '';
    viewerSubOn = false;
    viewerSubLayer.setCues([]);
    viewerSubLayer.setEnabled(false);
    toggleSubtitlePanel(false);
    syncViewerSubUi();
  }
  $('videoBar').classList.add('hidden');
  $('imgDock').classList.add('hidden'); // L233：停靠区仅图片模式显示
  resetImageTransform(); // 翻转/旋转/缩放/平移为视图级状态，切换项即复位
  // L34：侧切换箭头仅图片显示（视频不显示）；光标复位
  setViewerSideArrows(item.kind === 'image');
  viewerImg.style.cursor = item.kind === 'image' ? 'grab' : '';

  vVideo.pause();
  // L249：打开视频预览时不暂停音频后台播放（音频播放器独立于视频）
  setViewerSuspension(true); // 单一播放期间暂停文件区列表预览
  // 释放画廊预览和上一个转码流占用的 CPU/GPU/IO，避免拖垮全屏播放
  invoke('cancel_all_previews').catch(() => {});
  invoke('stop_transcode_stream').catch(() => {});

  // 图片 URL 带破缓存参数（imgBust 仅在写回原图后变化，保证池与显示 URL 一致）
  const src = convertFileSrc(item.path) + (item.kind === 'image' ? imgBust : '');
  if (item.kind === 'image') {
    $('imgDock').classList.remove('hidden'); // L233：竖排缩放条停靠区
    const img = $('viewerImg');
    const stillHere = () => state.viewerIndex === idx;
    // 清场桥接：视频→图片先冻结旧视频帧，再隐藏视频层（两者都是 flex 项，
    // 不隐藏视频会把图片挤到一侧）；图片 decode 就绪后揭掉冻结帧。
    if (prevKind === 'video') showVideoFreeze();
    $('viewerVideo').classList.add('hidden');
    const revealImage = () => {
      if (!stillHere()) return;
      img.classList.remove('hidden');
      hideVideoFreeze();
    };
    const pre = viewerImgPool.get(idx);
    if (pre && pre.complete && pre.naturalWidth > 0) {
      // 上下 3 张预载命中：原图已下载解码，直接换出，0 帧切换
      img.src = src;
      revealImage();
      revealViewer();
    } else if (prevKind === 'image' && img.src && !img.classList.contains('hidden')) {
      // 图片间切换：旧图保持在屏幕上，新原图后台 decode 完成再换（绝不先显示小图）
      const loader = new Image();
      loader.decoding = 'async';
      loader.onload = () => {
        const go = () => { if (stillHere()) { img.src = src; } };
        if (loader.decode) loader.decode().then(go, go); else go();
      };
      loader.src = src;
    } else {
      // 视频→图片：冻结帧盖住舞台，图片层隐藏直至就绪
      // 首次打开：无旧帧，用缩略图瞬时兜底
      img.classList.add('hidden');
      if (prevKind === null) {
        const t = thumbAny(item.path);
        if (t) { img.src = t.url; img.classList.remove('hidden'); }
      }
      const loader = new Image();
      loader.decoding = 'async';
      loader.onload = () => {
        const go = () => { if (stillHere()) { img.src = src; revealImage(); revealViewer(); } };
        if (loader.decode) loader.decode().then(go, go); else go();
      };
      loader.src = src;
    }
  } else if (item.kind === 'video') {
    jsDiag(`openViewer video idx=${idx} name=${item.name} meta=${item.width}x${item.height}`);
    // 先清掉上一项字幕，识别结果返回后再套用
    viewerSubOn = false;
    viewerSubTrack = '';
    viewerSubList = [];
    viewerSubLayer.setCues([]);
    viewerSubLayer.setEnabled(false);
    syncViewerSubUi();
    loadViewerSubtitle(item.path); // 自动识别同目录字幕
    syncPlayIcon($('videoPlay'), true);
    const autoplay = state.cfg?.videoAutoplay !== false;
    const ext = (item.path.match(/\.([^.\\/]+)$/) || [])[1]?.toLowerCase() || '';
    const needsExt = TRANSCODE_EXTS.has(ext);
    clearTranscodeState(); // 复位转码流时间轴（新项按需重建）
    // 进度读数先归零：切换期间不残留上一项的进度（上一条播完停在 100%）
    $('videoSeekFill').style.width = '0%';
    $('videoSeekKnob').style.left = '0%';
    $('videoCur').textContent = '0:00';

    if (webPlayer) { webPlayer.destroy(); webPlayer = null; }
    // 清场桥接：视频→视频先冻结旧帧；图片→视频保留旧图片层。
    // 视频层先隐藏（防止与图片并排挤占布局），首帧 canplay 后再揭开。
    if (prevKind === 'video') {
      showVideoFreeze();
      revealViewer(); // 冻结帧就是有效画面，直接淡入，不再等 canplay
    }
    $('viewerVideo').classList.add('hidden');
    let freezeRevealed = false;
    const revealNewFrame = () => {
      if (state.viewerIndex !== idx || freezeRevealed) return;
      freezeRevealed = true;
      $('viewerVideo').classList.remove('hidden');
      hideVideoFreeze();
      $('viewerImg').classList.add('hidden');
      revealViewer();
    };
    vVideo.addEventListener('canplay', revealNewFrame, { once: true });
    vVideo.addEventListener('playing', revealNewFrame, { once: true });
    setTimeout(() => { if (state.viewerIndex === idx) revealNewFrame(); }, 15000); // 兜底防卡死

    vVideo.pause();
    vVideo.removeAttribute('src');
    vVideo.load();

    if (needsExt) {
      // 浏览器不支持的容器 → ffmpeg 硬件转码 + HTTP 流（边转边播）
      (async () => {
        cleanupExternalAudio();
        // 视频层保持隐藏直至 canplay（revealNewFrame 统一揭开），转码期间由冻结帧遮盖

        try {
          setStatus('硬件转码中…', false);
          // 续播随转码启动一并传给 -ss，直播流上设 currentTime 无效
          const resume = progressGet(item.path);
          const seekSec = resume > 0 && item.duration && resume < item.duration - 0.5 ? resume : null;
          const [info, port] = await Promise.all([
            invoke('transcode_stream', { path: item.path, seekSecs: seekSec }),
            invoke('get_file_server_port')
          ]);
          if (state.viewerIndex !== idx) return;
          setStatus('', false);

          activeEngine = info.engine;
          tcTimeline = { offset: seekSec || 0, duration: item.duration || 0 };
          vVideo.src = `http://127.0.0.1:${port}/stream/${info.id}`;
          vVideo.playbackRate = Number($('videoSpeed')?.value) || 1;
          applyPlayLoop();
          // fMP4 流可能不触发 durationchange，显式刷新时长显示
          $('videoDur').textContent = fmtDur(tcTimeline.duration) || '0:00';
          viewerMediaDur = tcTimeline.duration;
          if (autoplay) vVideo.play().catch(() => {});

          const engRow = $('infoBody').querySelector('[data-engine="1"] .break-all');
          if (engRow) engRow.textContent = info.engine;
        } catch (e) {
          console.error('[transcode_stream] 失败:', e);
          setStatus(`转码失败: ${e}`, true);
          revealNewFrame(); // 出错也揭开冻结帧，避免旧画面停留 15s
        }
        revealVideoBar();
      })();
    } else {
      // HTML5 可播格式（mp4/webm/ogg…）→ 直接用 <video> 标签
      // 如果编码不支持（如 mp4 中的 hevc），播放失败后回退到 ffmpeg 转码
      cleanupExternalAudio();
      // 视频层保持隐藏直至 canplay（图片→视频时旧图片继续显示，不并排挤占）
      (async () => {
        const playPath = await playableVideoSrc(item.path);
        if (state.viewerIndex !== idx) return;
        const resume = progressGet(item.path);
        vVideo.src = convertFileSrc(playPath);
        vVideo.playbackRate = Number($('videoSpeed')?.value) || 1;
        applyPlayLoop();

        // 编码不支持时回退到 ffmpeg 转码
        const onError = async () => {
          vVideo.removeEventListener('error', onError);
          console.warn('[HTML5] 播放失败，回退到 ffmpeg 转码');
          try {
            setStatus('硬件转码中…', false);
            const resume = progressGet(item.path);
            const seekSec = resume > 0 && item.duration && resume < item.duration - 0.5 ? resume : null;
            const [info, port] = await Promise.all([
              invoke('transcode_stream', { path: item.path, seekSecs: seekSec }),
              invoke('get_file_server_port')
            ]);
            if (state.viewerIndex !== idx) return;
            setStatus('', false);
            activeEngine = info.engine;
            tcTimeline = { offset: seekSec || 0, duration: item.duration || 0 };
            vVideo.src = `http://127.0.0.1:${port}/stream/${info.id}`;
            $('videoDur').textContent = fmtDur(tcTimeline.duration) || '0:00';
            viewerMediaDur = tcTimeline.duration;
            if (autoplay) vVideo.play().catch(() => {});
            const engRow = $('infoBody').querySelector('[data-engine="1"] .break-all');
            if (engRow) engRow.textContent = info.engine;
          } catch (e) {
            console.error('[transcode fallback] 失败:', e);
            setStatus(`播放失败: ${e}`, true);
            revealNewFrame();
          }
        };
        vVideo.addEventListener('error', onError);

        const onMeta = () => {
          if (resume > 0 && vVideo.duration) {
            vVideo.currentTime = Math.min(resume, vVideo.duration - 0.5);
          }
          vVideo.removeEventListener('loadedmetadata', onMeta);
        };
        vVideo.addEventListener('loadedmetadata', onMeta);
        if (autoplay) vVideo.play().catch(() => {});
        revealVideoBar();
      })();
    }
  }
  // 预载上下 3 张图片（离屏解码）+ 上下 1 个直连视频（预缓冲），切换零闪屏
  prefetchNeighbors(idx);
  showInfo(idx);
}

function closeViewer() {
  jsDiag('closeViewer');
  prefetchClear();
  speedHoldEnd();   // 长按倍速进行中关闭：还原播放速度
  hideViewerOsd();
  // 字幕：收起独立面板并清空当前图层（下次打开重新识别）
  toggleSubtitlePanel(false);
  viewerSubOn = false;
  viewerSubTrack = '';
  viewerSubList = [];
  viewerSubLayer.setCues([]);
  viewerSubLayer.setEnabled(false);
  syncViewerSubUi();
  viewerCurKind = null;
  viewerSuspendState = null; // 关闭预览：挂起现场一并作废
  hideVideoFreeze();
  clearTimeout(zoomBadgeTimer);
  clearTimeout(zoomBadgeHideTimer);
  clearTimeout(viewerRevealFailsafe);
  $('viewer').classList.remove('viewer-in'); // 几何变化路径保留黑场 cover 至 settle，见下方
  $('viewerZoomBadge').classList.add('hidden');
  $('viewerPlaylist').classList.remove('viewer-show'); // L99：关预览时收起播放列表
  if (webPlayer) { webPlayer.destroy(); webPlayer = null; }
  cleanupExternalAudio();
  clearTranscodeState(); // 复位转码流时间轴并作废在途跳转
  invoke('stop_transcode_stream').catch(() => {}); // 终止 ffmpeg 转码进程
  invoke('cancel_all_previews').catch(() => {});   // 终止全部预览 remux（预览器建立的 ffmpeg 全回收）
  // ─── 清场：移除所有媒体内容并隐藏媒体层，防止下次打开瞬间露出上一次的图/视频帧 ───
  vVideo.pause();
  vVideo.autoplay = false;
  vVideo.removeAttribute('src');
  try { vVideo.load(); } catch { /* 忽略 */ }
  $('viewerVideo').classList.add('hidden');
  viewerImg.removeAttribute('src');
  viewerImg.classList.add('hidden');
  if (savedBlobUrl) { URL.revokeObjectURL(savedBlobUrl); savedBlobUrl = ''; } // 写回新图的 blob 释放
  frameCacheClear();  // 进度缩略图帧缓存（blob URL 一并释放）
  extractStop();      // 停抽帧执行器、作废在途客户端抽帧
  frameGenMeta = null; frameGenBuilding = ''; // 清逐帧生成（下次 openViewer 重建）
  stopFramePoll();
  clearSpriteMode();
  hoverPath = ''; hoverSec = -1;
  const freezeC = $('videoFreeze')?.querySelector('canvas');
  if (freezeC) { freezeC.width = 0; freezeC.height = 0; } // 冻结帧位图一并丢弃
  const badge0 = $('viewerZoomBadge');
  badge0.textContent = '';
  badge0.classList.add('hidden', 'opacity-0');
  // 注意：不碰音频模块 —— 音频独立播放，关闭预览后继续后台播放
  flushProgress();            // 关闭前落盘，保证下次续播
  setViewerSuspension(false); // 退出单一播放 → 文件区列表恢复播放

  // L136-139：按基准状态分别处理
  //  · 一般模式：退出播放全屏并恢复记录几何
  //  · 最大化：退出真全屏，Rust 自动恢复最大化
  //  · 全局全屏：不动窗口
  let geoChanging = false; // 窗口尺寸将异步变化：滚动恢复推迟到几何稳定后的 settle
  if (viewerFsPrev === 'normal') {
    if (viewerFsActive && viewerSavedGeo) {
      viewerFsActive = false;
      geoChanging = true;
      beginViewerGeoSettle();
      restoreViewerGeo(); // 内含退出全屏 + setPosition/setSize，多次 resize
    } else {
      viewerFsActive = false;
    }
  } else if (viewerFsPrev === 'maximized') {
    viewerFsActive = false;
    geoChanging = true;
    beginViewerGeoSettle();
    invoke('toggle_fullscreen', { onlyExit: true }).catch(() => {});
  } else {
    viewerFsActive = false;
  }
  syncFsDragBlock();
  state.viewerIndex = -1;
  if (geoChanging) {
    // 几何过渡路径：纯黑场瞬现并保留到窗口尺寸稳定，挡住"清媒体+窗口还原 normal"
    // 的所有中间帧，settle 完成后才真正隐藏预览层
    $('viewer').classList.add('viewer-cover');
  } else {
    $('viewer').classList.add('hidden');
    $('viewer').classList.remove('viewer-cover');
    // 尺寸不变：立即恢复滚动
    if (viewerSavedScroll) {
      scroller.scrollTop = viewerSavedScroll.top;
      scroller.scrollLeft = viewerSavedScroll.left;
      viewerSavedScroll = null;
    }
  }
  // 预览器关闭后重建元信息面板（有选中项时恢复内嵌播放器，但不自动起播）
  if (state.selected >= 0) showInfo(state.selected, { suppressAutoplay: true });
}


/** 从 from 起沿 dir 找第一个可预览项（跳过文件夹与音频），环形查找；无则 -1 */
function nextViewable(from, dir) {

  const n = state.filtered.length;
  if (!n) return -1;
  for (let k = 0; k < n; k++) {
    const i = (((from + dir * k) % n) + n) % n;
    if (state.filtered[i]?.kind === 'image' || state.filtered[i]?.kind === 'video') return i;

  }
  return -1;
}

/** 显示视频控制条（宽度由 CSS 固定为"最佳范围内最大尺寸"，不随媒体尺寸变化） */
function revealVideoBar() {
  $('videoBar').classList.remove('hidden');
  // L90：切换文件不唤醒悬浮控件；仅首次打开时补闪控制条（openViewer 时 bar 尚未就绪）
  if (viewerWakePending) {
    viewerWakePending = false;
    showVideoBar();
    hideVideoBarSoon(1600);
  }
}

/** L240：截屏——视频=原始帧；图片=原图；其他=当前窗口客户区截图。保存为 PNG */
async function takeScreenshot() {
  const viewerOpen = !$('viewer').classList.contains('hidden');
  const item = viewerOpen ? state.filtered[state.viewerIndex] : null;
  let data = null;   // PNG 字节数组（save_screenshot 入参）
  let kind = '';

  // 1) 视频预览：提取 HTML5 video 内禀尺寸的原始分辨率帧
  if (item?.kind === 'video') {
    let srcCanvas = null;
    if (vVideo && vVideo.videoWidth > 0) {
      const c = document.createElement('canvas');
      c.width = vVideo.videoWidth;
      c.height = vVideo.videoHeight;
      c.getContext('2d').drawImage(vVideo, 0, 0);
      srcCanvas = c;
    }
    if (srcCanvas) {
      try {
        const blob = await new Promise((res, rej) => srcCanvas.toBlob(res, 'image/png'));
        if (!blob) throw new Error('视频帧编码失败');
        data = Array.from(new Uint8Array(await blob.arrayBuffer()));
        kind = '视频原始帧';
      } catch (e) { setStatus(`截图失败：${e}`, true); return; }
    }
  }

  // 2) 图片预览：绘制原图（naturalWidth/Height，不受视图缩放影响）
  if (!data && item?.kind === 'image' && viewerImg.naturalWidth > 0) {
    try {
      const c = document.createElement('canvas');
      c.width = viewerImg.naturalWidth;
      c.height = viewerImg.naturalHeight;
      c.getContext('2d').drawImage(viewerImg, 0, 0);
      const blob = await new Promise((res, rej) => c.toBlob(res, 'image/png'));
      if (!blob) throw new Error('图片编码失败');
      data = Array.from(new Uint8Array(await blob.arrayBuffer()));
      kind = '原图';
    } catch (e) { setStatus(`截图失败：${e}`, true); return; }
  }

  // 3) 其他情况（无预览 / 音频 / 文件区…）：后端抓窗口客户区
  if (!data) {
    try {
      data = await invoke('capture_window');
      kind = '窗口截图';
    } catch (e) { setStatus(`窗口截图失败：${e}`, true); return; }
    if (!data || !data.length) { setStatus('窗口截图失败：未获取到画面', true); return; }
  }

  try {
    // 默认路径：项目目录/screenshots/，可在设置中修改
    const dir = state.cfg?.screenshotDir || '';
    const ts = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const name = `screenshot_${ts.getFullYear()}${pad(ts.getMonth()+1)}${pad(ts.getDate())}_${pad(ts.getHours())}${pad(ts.getMinutes())}${pad(ts.getSeconds())}.png`;
    const path = dir ? `${dir.replace(/[\\/]+$/, '')}/${name}` : name;
    const saved = await invoke('save_screenshot', { path, data });
    showTopToast(`${kind}已保存：${name}`);
    setStatus(`${kind}已保存：${saved}`);
  } catch (e) {
    setStatus(`截图保存失败：${e}`, true);
  }
}

function viewerStep(d) {
  if (!state.filtered.length) return;
  const cur = state.viewerIndex < 0 ? 0 : state.viewerIndex;
  const next = nextViewable(cur + d, d);
  if (next >= 0) openViewer(next, true); // true = quiet（不唤醒隐藏的悬浮控件）
}

// ─── L255：预览器内删除当前文件（Del=回收站，Shift+Del=永久删除） ───
async function deleteViewerItem(permanent = false) {
  const item = state.filtered[state.viewerIndex];
  if (!item || deleteBusy) return;
  if (permanent) {
    const ok = await askConfirm(
      `将永久删除「${item.name}」，\n不进入回收站，删除后无法恢复。确定继续吗？`,
      '永久删除',
    );
    if (!ok) return;
  }
  deleteBusy = true;
  try {
    await invoke('delete_items', { paths: [item.path], permanent });
    setStatus(permanent ? '已永久删除' : '已删除（移入回收站，可还原）');
    // 本地列表同步移除（避免重扫丢失穿透态），文件区卡片即时消失
    const rm = (arr) => {
      const i = arr.findIndex((x) => x && x.path === item.path);
      if (i >= 0) arr.splice(i, 1);
    };
    rm(state.items);
    rm(state.filtered);
    // 集锦箱中若有该文件的失效引用一并清理
    if (collectionPaths.includes(item.path)) {
      collectionPaths.splice(collectionPaths.indexOf(item.path), 1);
      renderCollection();
      saveCollectionBox();
    }
    resetSelection();
    renderVirtual();
    const idx = state.viewerIndex;
    if (idx >= state.filtered.length || !state.filtered.length) {
      closeViewer(); // 后面没有文件了
    } else {
      openViewer(idx, true); // 原位显示下一项
    }
  } catch (e) {
    setStatus(String(e), true);
  } finally {
    deleteBusy = false;
  }
}

/** L255：当前预览文件加入 / 移出集锦箱（与文件区右键同一逻辑，作用于当前编号） */
function toggleCollectViewerItem() {
  const item = state.filtered[state.viewerIndex];
  if (!item) return;
  const i = collectionPaths.indexOf(item.path);
  if (i >= 0) {
    collectionPaths.splice(i, 1);
    setStatus('已移出集锦箱');
  } else {
    collectionPaths.push(item.path);
    setStatus(`已加入集锦箱 ${collectionIdx} 号`);
  }
  renderCollection();
  saveCollectionBox();
}

// 预览器（关闭；左右切换箭头已移除，改用快捷键 / 控制条上下文件按钮）
$('viewerClose').addEventListener('click', closeViewer);

// 视频控制条：上一 / 下一文件
$('videoPrev').addEventListener('click', () => viewerStep(-1));
$('videoNext').addEventListener('click', () => viewerStep(1));

// ─── L34：图片两侧文件切换箭头（视频不显示） ───
const viewerPrevSide = $('viewerPrevSide');
const viewerNextSide = $('viewerNextSide');
function setViewerSideArrows(show) {
  viewerPrevSide.classList.toggle('hidden', !show);
  viewerNextSide.classList.toggle('hidden', !show);
}
viewerPrevSide.addEventListener('click', () => viewerStep(-1));
viewerNextSide.addEventListener('click', () => viewerStep(1));
// L100：箭头仅鼠标悬浮在按钮（含扩区）上才显示，离开 1 秒缓动消失
viewerPrevSide.addEventListener('mouseenter', showSideArrows);
viewerPrevSide.addEventListener('mouseleave', () => hideSideArrowsSoon());
viewerNextSide.addEventListener('mouseenter', showSideArrows);
viewerNextSide.addEventListener('mouseleave', () => hideSideArrowsSoon());

// L98/L106：双击视频或图片 → 全屏；再次双击退出返回预览器（控件/面板区域不触发）
$('viewerStage').addEventListener('dblclick', (e) => {
  if ($('viewer').classList.contains('hidden')) return;
  if (e.target.closest('button, input, select, a, #videoBar, #viewerPlaylist, #viewerTopFloat, #imgDock, #subtitlePanel')) return;
  const item = state.filtered[state.viewerIndex];
  if (item?.kind !== 'video' && item?.kind !== 'image') return;
  e.preventDefault();
  // L139：与全屏按钮/右键菜单同入口（场景1/2：回到文件预览；场景3：切换播放全屏）
  viewerFullscreenAction();
});

// L110/L112：点击舞台空白处、上部 1/4 或视频画面 → 拖动窗口。
// 移动超过阈值才发起（不干扰双击全屏）；视频模式下 viewerVideo 铺满舞台，
// 画面上的按住拖动即窗口拖动。
let viewerWinDrag = null;
$('viewerStage').addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  // 全屏（播放全屏/全局全屏/沉浸）下禁止拖动窗口：整屏窗口被拖出位置会露出桌面/破坏全屏
  if (viewerFsActive || appFsActive || document.body.classList.contains('immersive')) return;
  if (e.target.closest('button, input, select, a, #videoBar, #viewerPlaylist, #viewerTopFloat, #imgDock, #subtitlePanel')) return;
  const onVideo = e.target === $('viewerVideo');
  if (!(e.target === $('viewerStage') || onVideo || inViewerUpper(e))) return;
  viewerWinDrag = { x: e.clientX, y: e.clientY };
});
window.addEventListener('pointermove', (e) => {
  if (!viewerWinDrag) return;
  if (Math.abs(e.clientX - viewerWinDrag.x) < 6 && Math.abs(e.clientY - viewerWinDrag.y) < 6) return;
  viewerWinDrag = null;
  speedHoldEnd(); // 进入窗口拖动：取消尚未成立的长按倍速，避免拖窗中途误触发
  win.startDragging().catch(() => {});
});
window.addEventListener('pointerup', () => { viewerWinDrag = null; });
window.addEventListener('pointercancel', () => { viewerWinDrag = null; });

// ─── 预览器 OSD（键盘调音量 / 长按倍速时浮现） ───
const OSD_ICO_VOL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5L6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>';
const OSD_ICO_SPEED = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 17a9 9 0 1 1 15 0"/><path d="M12 13l4-3.5"/><circle cx="12" cy="13" r="1.4" fill="currentColor" stroke="none"/></svg>';
const viewerOsdEl = $('viewerOsd');
let viewerOsdTimer = 0;

/** 显示 OSD；sticky=true 时不自动消失（长按倍速期间持续显示） */
function showViewerOsd(icon, label, value, sticky = false) {
  if (!viewerOsdEl) return;
  viewerOsdEl.innerHTML = `<span class="osd-ico">${icon}</span>`
    + `<span class="osd-label">${label}</span><span class="osd-val">${value}</span>`;
  viewerOsdEl.classList.add('on');
  clearTimeout(viewerOsdTimer);
  if (!sticky) viewerOsdTimer = setTimeout(() => viewerOsdEl.classList.remove('on'), 900);
}
function hideViewerOsd() {
  clearTimeout(viewerOsdTimer);
  viewerOsdEl?.classList.remove('on');
}
/** ↑/↓ 调音量时的 OSD 读数 */
function viewerVolumeOsd(pct) {
  showViewerOsd(OSD_ICO_VOL, '音量', `${pct}%`);
}
function viewerSpeedOsd(rate) {
  const txt = (Math.round(rate * 10) / 10).toFixed(1).replace(/\.0$/, '') + '×';
  showViewerOsd(OSD_ICO_SPEED, '倍速', txt, true);
}

// ─── 长按左键倍速：按住不动 350ms → 2×；向上拖平滑增至 4×，向下拖回到 2×；松开还原 ───
const SPEED_HOLD_MS = 350;
const SPEED_DRAG_PX = 140; // 向上拖动该距离完成 2× → 4×
let speedHold = null;      // { timer, active, startY, prevRate }

/** 结束倍速手势：还原按住前的播放速度 */
function speedHoldEnd() {
  if (!speedHold) return;
  clearTimeout(speedHold.timer);
  if (speedHold.active) {
    // 按住期间已切到别的文件则不改新视频的速度
    if (viewerItemPath() === speedHold.path) vVideo.playbackRate = speedHold.prevRate;
    hideViewerOsd();
  }
  speedHold = null;
}

$('viewerStage').addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  if ($('viewer').classList.contains('hidden')) return;
  if (vVideo.classList.contains('hidden')) return; // 仅视频模式
  // 控件区域不参与（按钮/进度条/播放列表/顶部悬浮层）
  if (e.target.closest('button, input, select, a, #videoBar, #viewerPlaylist, #viewerTopFloat, #imgDock, #subtitlePanel')) return;
  if (e.target !== vVideo && e.target !== $('viewerStage')) return;
  speedHoldEnd();
  speedHold = {
    timer: 0, active: false, startY: e.clientY,
    prevRate: vVideo.playbackRate || 1, path: viewerItemPath()
  };
  speedHold.timer = setTimeout(() => {
    if (!speedHold) return;
    speedHold.active = true;
    viewerWinDrag = null; // 与窗口拖动互斥：长按成立后拖动只调速，不拖窗口
    vVideo.playbackRate = 2;
    viewerSpeedOsd(2);
  }, SPEED_HOLD_MS);
});
window.addEventListener('pointermove', (e) => {
  if (!speedHold) return;
  if (!speedHold.active) {
    // 长按成立前就移动 → 按窗口拖动/双击处理，放弃倍速
    if (Math.abs(e.clientY - speedHold.startY) > 6) speedHoldEnd();
    return;
  }
  const dy = speedHold.startY - e.clientY; // 向上为正
  const rate = Math.min(4, Math.max(2, 2 + (dy / SPEED_DRAG_PX) * 2));
  if (Math.abs(vVideo.playbackRate - rate) > 0.01) {
    vVideo.playbackRate = rate;
    viewerSpeedOsd(rate);
  }
});
window.addEventListener('pointerup', speedHoldEnd);
window.addEventListener('pointercancel', speedHoldEnd);
window.addEventListener('blur', speedHoldEnd);

// ─── 滚轮 —— 仅光标位于画面（视频/图片）上时切换文件 / 缩放图片 ───
// 播放列表、控制条、字幕设置面板、图片缩放条等区域保留原生滚轮行为
$('viewerStage').addEventListener('wheel', (e) => {
  if ($('viewer').classList.contains('hidden')) return;
  const item = state.filtered[state.viewerIndex];
  if (!item) return;
  const overMedia = e.target === vVideo || e.target === $('viewerImg');
  if (!overMedia) return;
  if (item.kind === 'image') {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) zoomImageAt(e, e.deltaY < 0 ? 1.12 : 1 / 1.12);
    else viewerStep(e.deltaY > 0 ? 1 : -1);
  } else if (item.kind === 'video' && state.cfg?.videoWheelSwitch !== false) {
    e.preventDefault();
    viewerStep(e.deltaY > 0 ? 1 : -1);
  }
}, { passive: false });

/** 以光标位置为锚点缩放（fit 后尺寸为 1；范围 20%–1200%） */
function zoomImageAt(e, factor) {
  const rect = $('viewerStage').getBoundingClientRect();
  const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
  const mx = e.clientX - cx, my = e.clientY - cy; // 光标距舞台中心
  const z = imgTransform.zoom;
  // 光标对应的图片内坐标（相对中心，忽略旋转）
  const px = (mx - imgTransform.tx) / z, py = (my - imgTransform.ty) / z;
  const nz = Math.min(12, Math.max(0.2, z * factor));
  imgTransform.zoom = nz;
  imgTransform.tx += (z - nz) * px;
  imgTransform.ty += (z - nz) * py;
  applyImageTransform();
  flashZoomBadge();
}

// ─── L35：鼠标按住拖动平移图片 ───
let imgPanning = false;
let panStartX = 0, panStartY = 0, panOrigTx = 0, panOrigTy = 0;
/** L112：指针是否在舞台上部 1/4 区域（含顶部、从顶部算起；该区域交给窗口拖动，不平移图片） */
function inViewerUpper(e) {
  const r = $('viewerStage').getBoundingClientRect();
  return e.clientY - r.top <= r.height / 4;
}
viewerImg.addEventListener('pointerdown', (e) => {
  if ($('viewer').classList.contains('hidden') || e.button !== 0) return;
  hideCtxMenu(); // L100：图片模式下点击图像，已弹出的右键菜单随之消失（指针捕获会拦截全局 mousedown）
  if (inViewerUpper(e)) {
    // L118：上部区域不做图片平移；但必须阻止浏览器原生图片拖动手势
    // （否则指针变拖拽形状、窗口拖动被手势吞掉），随后冒泡给舞台处理器拖窗口
    e.preventDefault();
    return;
  }
  imgPanning = true;
  panStartX = e.clientX; panStartY = e.clientY;
  panOrigTx = imgTransform.tx; panOrigTy = imgTransform.ty;
  viewerImg.setPointerCapture(e.pointerId);
  viewerImg.style.cursor = 'grabbing';
  e.preventDefault();
});
viewerImg.addEventListener('pointermove', (e) => {
  if (!imgPanning) return;
  imgTransform.tx = panOrigTx + (e.clientX - panStartX);
  imgTransform.ty = panOrigTy + (e.clientY - panStartY);
  applyImageTransform();
});
const endImgPan = (e) => {
  if (!imgPanning) return;
  imgPanning = false;
  viewerImg.style.cursor = 'grab';
  try { viewerImg.releasePointerCapture(e.pointerId); } catch { /* 忽略 */ }
};
viewerImg.addEventListener('pointerup', endImgPan);
viewerImg.addEventListener('pointercancel', endImgPan);

// ─── L35：右下角总览图（zoom>1 时显示；点击/拖动可定位） ───
const imgMinimap = $('imgMinimap');
const minimapImgEl = $('minimapImg');
const minimapView = $('minimapView');
const MM_MAX_W = 190, MM_MAX_H = 150;

/** 图片打开/换源后：按宽高比定尺寸、同步图源 */
function setupMinimap() {
  const iw = viewerImg.naturalWidth, ih = viewerImg.naturalHeight;
  if (!iw || !ih) { imgMinimap.classList.add('hidden'); return; }
  const s = Math.min(MM_MAX_W / iw, MM_MAX_H / ih, 1);
  minimapImgEl.style.width = Math.round(iw * s) + 'px';
  minimapImgEl.style.height = Math.round(ih * s) + 'px';
  if (minimapImgEl.src !== viewerImg.currentSrc) minimapImgEl.src = viewerImg.currentSrc;
  updateMinimap();
}

/** 依据当前缩放/平移刷新视口指示框（未缩放时隐藏总览图） */
function updateMinimap() {
  const iw = viewerImg.naturalWidth, ih = viewerImg.naturalHeight;
  if (!iw || !ih || imgTransform.zoom <= 1.01) {
    imgMinimap.classList.add('hidden');
    return;
  }
  const stage = $('viewerStage');
  const sw = stage.clientWidth, sh = stage.clientHeight;
  const s0 = Math.min(sw / iw, sh / ih); // fit 基准（与 object-contain 一致）
  const k = s0 * imgTransform.zoom;
  if (!k) return;
  // 舞台四条边对应的图片坐标（图片中心为原点）
  const pl0 = (-sw / 2 - imgTransform.tx) / k, pr0 = (sw / 2 - imgTransform.tx) / k;
  const pt0 = (-sh / 2 - imgTransform.ty) / k, pb0 = (sh / 2 - imgTransform.ty) / k;
  const pl = Math.max(-iw / 2, pl0), pr = Math.min(iw / 2, pr0);
  const pt = Math.max(-ih / 2, pt0), pb = Math.min(ih / 2, pb0);
  const mmW = parseFloat(minimapImgEl.style.width) || MM_MAX_W;
  const mmS = mmW / iw;
  minimapView.style.left = Math.round((pl + iw / 2) * mmS) + 'px';
  minimapView.style.top = Math.round((pt + ih / 2) * mmS) + 'px';
  minimapView.style.width = Math.max(8, Math.round((pr - pl) * mmS)) + 'px';
  minimapView.style.height = Math.max(8, Math.round((pb - pt) * mmS)) + 'px';
  imgMinimap.classList.remove('hidden');
}

/** 总览图定位：把图片内 (px,py) 点移至舞台中心 → t = -s0*z*p */
function mmCenterTo(e) {
  const iw = viewerImg.naturalWidth, ih = viewerImg.naturalHeight;
  if (!iw || !ih) return;
  const r = minimapImgEl.getBoundingClientRect();
  const px = ((e.clientX - r.left) / r.width - 0.5) * iw;
  const py = ((e.clientY - r.top) / r.height - 0.5) * ih;
  const stage = $('viewerStage');
  const s0 = Math.min(stage.clientWidth / iw, stage.clientHeight / ih);
  imgTransform.tx = -s0 * imgTransform.zoom * px;
  imgTransform.ty = -s0 * imgTransform.zoom * py;
  applyImageTransform();
}
let mmDrag = false;
minimapView.addEventListener('pointerdown', (e) => {
  mmDrag = true;
  minimapView.setPointerCapture(e.pointerId);
  mmCenterTo(e);
  e.preventDefault();
});
minimapView.addEventListener('pointermove', (e) => { if (mmDrag) mmCenterTo(e); });
minimapView.addEventListener('pointerup', () => { mmDrag = false; });
minimapView.addEventListener('pointercancel', () => { mmDrag = false; });
// 点击总览图空白处也可跳转
minimapImgEl.addEventListener('pointerdown', (e) => { mmCenterTo(e); e.preventDefault(); });

// 图源加载完成（缩略图→全尺寸会触发两次）：重新按真实尺寸初始化
viewerImg.addEventListener('load', () => {
  if (!$('viewer').classList.contains('hidden')) setupMinimap();
});

// ─── L233：竖排缩放控制条（停靠在总览区旁，悬浮显示） ───
const IMG_ZOOM_MIN = 0.2, IMG_ZOOM_MAX = 12;
const zoomToRange = (z) => Math.round(Math.log(z / IMG_ZOOM_MIN) / Math.log(IMG_ZOOM_MAX / IMG_ZOOM_MIN) * 100);
const rangeToZoom = (v) => IMG_ZOOM_MIN * Math.pow(IMG_ZOOM_MAX / IMG_ZOOM_MIN, v / 100);
/** 以舞台中心为锚点缩放（按钮用） */
function zoomImageCenter(factor) {
  const r = $('viewerStage').getBoundingClientRect();
  zoomImageAt({ clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }, factor);
}
/** 直接设定缩放（以舞台中心为锚，保留旋转/翻转） */
function setImageZoom(nz) {
  nz = Math.min(IMG_ZOOM_MAX, Math.max(IMG_ZOOM_MIN, nz));
  const z = imgTransform.zoom || 1;
  imgTransform.tx *= nz / z;
  imgTransform.ty *= nz / z;
  imgTransform.zoom = nz;
  applyImageTransform();
  flashZoomBadge();
}
$('imgZoomIn').addEventListener('click', () => zoomImageCenter(1.2));
$('imgZoomOut').addEventListener('click', () => zoomImageCenter(1 / 1.2));
$('imgZoomReset').addEventListener('click', () => {
  // 仅复位缩放/平移，保留旋转与翻转
  imgTransform.zoom = 1; imgTransform.tx = 0; imgTransform.ty = 0;
  applyImageTransform();
  flashZoomBadge();
});
$('imgZoomRange').addEventListener('input', (e) => setImageZoom(rangeToZoom(Number(e.target.value))));

// ─── L234：图片模式按住右键，上滑放大、下滑缩小（单击右键仍弹菜单） ───
let rzActive = false;   // 右键按下中
let rzMoved = false;    // 已产生纵向缩放位移（用于抑制本次右键菜单）
let rzX = 0, rzY = 0, rzAcc = 0;
viewerImg.addEventListener('pointerdown', (e) => {
  if (e.button !== 2 || $('viewer').classList.contains('hidden')) return;
  rzActive = true; rzMoved = false;
  rzX = e.clientX; rzY = e.clientY; rzAcc = 0;
  try { viewerImg.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
  e.preventDefault();
});
viewerImg.addEventListener('pointermove', (e) => {
  if (!rzActive) return;
  rzAcc += rzY - e.clientY; // 向上滑累积为正
  rzX = e.clientX; rzY = e.clientY;
  let steps = 0;
  while (Math.abs(rzAcc) >= 10 && steps < 20) {
    const up = rzAcc > 0;
    rzAcc += up ? -10 : 10;
    rzMoved = true;
    zoomImageAt({ clientX: rzX, clientY: rzY }, up ? 1.07 : 1 / 1.07);
    steps++;
  }
});
const endRz = (e) => {
  if (!rzActive) return;
  rzActive = false;
  try { viewerImg.releasePointerCapture(e.pointerId); } catch { /* 忽略 */ }
  // contextmenu 在 pointerup 之后、本轮宏任务结束前派发：延迟清标志让菜单判定先跑完
  if (rzMoved) setTimeout(() => { rzMoved = false; }, 0);
};
viewerImg.addEventListener('pointerup', endRz);
viewerImg.addEventListener('pointercancel', endRz);


// L84：预览器悬浮 UI 分区控制——控制条 / 图片箭头 / 顶部关闭按钮均为「悬浮出现，离开消失」
// L90：鼠标离开热区后 1 秒消失（带缓动）；切换文件不唤醒（openViewer quiet 参数）
let videoBarTimer = null;
let sideArrowTimer = null;
let topFloatTimer = null;
let viewerWakePending = false; // 首次打开时为 true：videoBar 结构未就绪，待 revealVideoBar 补闪

function showVideoBar() {
  const bar = $('videoBar');
  if (bar.classList.contains('hidden')) return;
  bar.classList.add('viewer-show');
  clearTimeout(videoBarTimer);
}

//  隐藏 播放 控制条
function hideVideoBarSoon(ms = 200) {
  clearTimeout(videoBarTimer);
  videoBarTimer = setTimeout(() => {
    const bar = $('videoBar');
    const videoMode = !$('viewerVideo').classList.contains('hidden');
    const paused = vVideo.paused;
    if (bar.matches(':hover')) return;   // 悬浮在控制条上保持显示
    if (videoMode && paused) return;     // 暂停时常显
    bar.classList.remove('viewer-show');
  }, ms);
}
function showViewerTop() {
  $('viewerTopFloat').classList.add('viewer-show');
  clearTimeout(topFloatTimer);
}
function hideViewerTopSoon(ms = 1000) {   // L90：离开热区 1 秒消失
  clearTimeout(topFloatTimer);
  topFloatTimer = setTimeout(() => {
    if (!$('viewerTopFloat').matches(':hover')) $('viewerTopFloat').classList.remove('viewer-show');
  }, ms);
}
function showSideArrows() {
  document.querySelectorAll('#viewer .viewer-side-arrow').forEach((el) => el.classList.add('viewer-show'));
  clearTimeout(sideArrowTimer);
}
function hideSideArrowsSoon(ms = 1000) {   // L90：图片切换箭头离开 1 秒消失（缓动由 CSS transition 提供）
  clearTimeout(sideArrowTimer);
  sideArrowTimer = setTimeout(() => {
    document.querySelectorAll('#viewer .viewer-side-arrow').forEach((el) => {
      if (!el.matches(':hover')) el.classList.remove('viewer-show');
    });
  }, ms);
}

// ─── L99：预览器右侧悬浮播放列表（鼠标靠近右边缘显示，移出 1 秒缓动消失） ───
let vpFilter = localStorage.getItem('viewerPlaylistFilter') || 'all'; // all | video | image（记录状态）
let vpTimer = null;
let vpSig = ''; // 渲染签名：结构变化才重建列表，避免 mousemove 高频重绘
const VP_ICO = {
  video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="4" width="14" height="16" rx="2"/><path d="M16 10l6-3v10l-6-3"/></svg>',
  image: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>',
};
function vpItems() {
  return state.filtered
    .map((it, idx) => ({ it, idx }))
    .filter(({ it }) => (it.kind === 'video' || it.kind === 'image') && (vpFilter === 'all' || it.kind === vpFilter));
}
function renderViewerPlaylist() {
  document.querySelectorAll('#vpTabs .vp-tab').forEach((b) => b.classList.toggle('on', b.dataset.vp === vpFilter));
  const list = $('vpList');
  list.innerHTML = vpItems().map(({ it, idx }) =>
    `<div class="vp-item${idx === state.viewerIndex ? ' active' : ''}" data-idx="${idx}" title="${escapeHtml(it.name)}">` +
    `<span class="vp-ico">${VP_ICO[it.kind]}</span><span class="vp-name">${escapeHtml(it.name)}</span></div>`
  ).join('');
  list.querySelector('.vp-item.active')?.scrollIntoView({ block: 'nearest' });
}
function showViewerPlaylist() {
  const sig = `${vpFilter}|${state.viewerIndex}|${state.filtered.length}`;
  if (sig !== vpSig) { vpSig = sig; renderViewerPlaylist(); }
  $('viewerPlaylist').classList.add('viewer-show');
  clearTimeout(vpTimer);
}

//   隐藏播放列表
function hideViewerPlaylistSoon(ms = 200) { // L109：离开后 200ms 内消失
  clearTimeout(vpTimer);
  vpTimer = setTimeout(() => {
    if (!$('viewerPlaylist').matches(':hover')) $('viewerPlaylist').classList.remove('viewer-show');
  }, ms);
}
/** 切换文件时同步高亮当前项（面板可见才重渲染） */
function vpMarkActive() {
  vpSig = ''; // 下次显示时强制重建
  const pl = $('viewerPlaylist');
  if (pl.classList.contains('viewer-show')) renderViewerPlaylist();
}
$('vpTabs').addEventListener('click', (e) => {
  const b = e.target.closest('.vp-tab');
  if (!b) return;
  vpFilter = b.dataset.vp;
  localStorage.setItem('viewerPlaylistFilter', vpFilter);
  vpSig = '';
  renderViewerPlaylist();
});
$('vpList').addEventListener('click', (e) => {
  const row = e.target.closest('.vp-item');
  if (!row) return;
  openViewer(Number(row.dataset.idx), true);
});

/** 打开预览 / 暂停等时机：短暂亮出悬浮控件，随后各自按节奏消失 */
function wakeViewerUI() {
  showViewerTop(); hideViewerTopSoon(1200);
  showVideoBar(); hideVideoBarSoon(1600);
}

$('viewer').addEventListener('mousemove', (e) => {
  const h = window.innerHeight, w = window.innerWidth;
  // 顶部 56px 热区：关闭按钮
  if (e.clientY <= 56) showViewerTop(); else hideViewerTopSoon();
  // 底部 160px 热区：播放控制条
  const videoMode = !$('viewerVideo').classList.contains('hidden');
  if (videoMode) { if (e.clientY >= h - 160) showVideoBar(); else hideVideoBarSoon(); }
  // L99：右侧边缘 40px 热区 → 播放列表
  if (e.clientX >= w - 40) showViewerPlaylist(); else hideViewerPlaylistSoon();
});

// L232：不再监听 pause/play 事件弹控制条——openViewer 切文件时的 pause()/autoplay
// 会误触发，导致切换文件控制条自动弹出。用户主动暂停/播放改由 toggleVideoPlay 显式亮条，
// 暂停时常显由 hideVideoBarSoon（videoMode && paused）保证。
bindVideoBar();

// ═══════════════ 字幕：预览器图层 / 独立设置面板 / 设置页 ═══════════════
const viewerSubLayer = new SubtitleLayer(vVideo, $('viewerSubtitle'), { getTime: () => tcCur() });
let viewerSubList = [];
let viewerSubTrack = '';
let viewerSubOn = false;
/** 每个视频用户手动选择的字幕（'' = 关闭）；仅本次运行记忆 */
const viewerSubPrefs = new Map();

const SUB_DEFAULTS = {
  subtitleEnabled: true,
  subtitleAutoSelect: true,
  subtitleCardEnabled: true,
  subtitleEncoding: 'auto',
  subtitleFontFamily: 'Microsoft YaHei UI, Microsoft YaHei, PingFang SC, sans-serif',
  subtitleFontStyle: 'normal',
  subtitleFontSize: 32,
  subtitleFontWeight: 600,
  subtitleColor: '#ffffff',
  subtitleOpacity: 1,
  subtitleStrokeWidth: 1,
  subtitleStrokeColor: '#000000',
  subtitleBgColor: '#000000',
  subtitleBgOpacity: 0.45,
  subtitleBgRadius: 8,
  subtitleBgPadding: 3,
  subtitleShadow: 3,
  subtitleBottom: 8,
  subtitleAlign: 'center',
  subtitleMaxWidth: 88,
  subtitleLineHeight: 1.3,
  subtitleLetterSpacing: 0,
  subtitleDelay: 0,
  subtitleCardFontScale: 100,
};

/** 样式预设：一键切换常用字幕观感 */
const SUB_PRESETS = {
  classic: { subtitleColor: '#ffffff', subtitleStrokeWidth: 2, subtitleStrokeColor: '#000000', subtitleBgOpacity: 0, subtitleShadow: 4, subtitleBgRadius: 8 },
  simple: { subtitleColor: '#ffffff', subtitleStrokeWidth: 0, subtitleBgOpacity: 0.66, subtitleBgRadius: 8, subtitleBgPadding: 3, subtitleShadow: 0 },
  cinema: { subtitleColor: '#ffe082', subtitleStrokeWidth: 1, subtitleStrokeColor: '#000000', subtitleBgOpacity: 0, subtitleShadow: 3 },
  neon: { subtitleColor: '#7dd3fc', subtitleStrokeWidth: 2, subtitleStrokeColor: '#0ea5e9', subtitleBgOpacity: 0.35, subtitleBgRadius: 10, subtitleShadow: 8 },
  capsule: { subtitleColor: '#ffffff', subtitleStrokeWidth: 0, subtitleBgOpacity: 0.75, subtitleBgRadius: 14, subtitleBgPadding: 7, subtitleShadow: 0 },
};

/** 生成字幕控制项（p 为 id 前缀；panel=true 用于预览器面板） */
function subtitleControlsHtml(p, panel) {
  const id = (s) => `${p}${s}`;
  const row = (label, ctrl) => panel
    ? `<div class="sub-row"><label>${label}</label><div class="sub-ctl">${ctrl}</div></div>`
    : `<div class="settingsRow"><label>${label}</label><div class="flex items-center gap-2 flex-1 justify-end">${ctrl}</div></div>`;
  const range = (key, min, max, step) =>
    `<input id="${id(key)}" type="range" min="${min}" max="${max}" step="${step}"${panel ? '' : ' class="w-48"'} />`;
  const toggle = (key) => `<button id="${id(key)}" class="settingsToggle"></button>`;
  const sel = (key, opts) =>
    `<select id="${id(key)}" class="settingsSelect${panel ? '' : ' w-44'}">${opts}</select>`;
  const section = (t) => panel
    ? `<div class="sub-section">${t}</div>`
    : `<div class="settingsGroup"><span>${t}</span></div>`;

  const fontOpts = [
    ['Microsoft YaHei UI, Microsoft YaHei, PingFang SC, sans-serif', '微软雅黑'],
    ['SimHei, Microsoft YaHei, sans-serif', '黑体'],
    ['SimSun, serif', '宋体'],
    ['KaiTi, STKaiti, serif', '楷体'],
    ['Segoe UI, sans-serif', 'Segoe UI'],
    ['Arial, Helvetica, sans-serif', 'Arial'],
    ['Consolas, monospace', 'Consolas'],
  ].map(([v, t]) => `<option value="${v}">${t}</option>`).join('');
  const presetOpts = [
    ['custom', '自定义'],
    ['classic', '经典（白字黑边）'],
    ['simple', '简约（黑底白字）'],
    ['cinema', '电影（暖黄字）'],
    ['neon', '霓虹（蓝色描边）'],
    ['capsule', '胶囊（圆角底色）'],
  ].map(([v, t]) => `<option value="${v}">${t}</option>`).join('');

  const rows = [];
  if (panel) {
    rows.push(row('字幕轨道', `<select id="${id('Track')}" class="settingsSelect" style="max-width:190px"></select>`));
    rows.push(row('显示字幕', toggle('Enabled')));
    rows.push(row('自动选择同名字幕', toggle('Auto')));
    rows.push(row('字幕延迟', `
      <button id="${id('DelayMinus')}" class="sub-mini">-0.5s</button>
      <span id="${id('DelayVal')}" class="sub-val">0.0s</span>
      <button id="${id('DelayPlus')}" class="sub-mini">+0.5s</button>
      <button id="${id('DelayReset')}" class="sub-mini">重置</button>`));
  } else {
    rows.push(row('显示字幕（总开关）', toggle('Enabled')));
    rows.push(row('自动选择同名字幕', toggle('Auto')));
  }
  rows.push(row('样式预设', sel('Preset', presetOpts)));
  rows.push(section('文字'));
  rows.push(row('字体', sel('Font', fontOpts)));
  rows.push(row('字体样式', sel('FontStyle', '<option value="normal">常规</option><option value="italic">斜体</option>')));
  rows.push(row('字号', `${range('Size', 12, 72, 1)}<span id="${id('SizeVal')}" class="sub-val"></span>`));
  rows.push(row('字重', sel('Weight', '<option value="400">常规</option><option value="600">半粗</option><option value="700">粗体</option><option value="900">特粗</option>')));
  rows.push(row('文字颜色', `<input id="${id('Color')}" type="color" class="w-9 h-6 rounded bg-transparent border-0 cursor-pointer" />`));
  rows.push(row('文字不透明度', `${range('Opacity', 0, 100, 1)}<span id="${id('OpacityVal')}" class="sub-val"></span>`));
  rows.push(row('描边宽度', `${range('Stroke', 0, 6, 0.5)}<span id="${id('StrokeVal')}" class="sub-val"></span><input id="${id('StrokeColor')}" type="color" class="w-9 h-6 rounded bg-transparent border-0 cursor-pointer" />`));
  rows.push(section('背景'));
  rows.push(row('背景颜色', `<input id="${id('BgColor')}" type="color" class="w-9 h-6 rounded bg-transparent border-0 cursor-pointer" />`));
  rows.push(row('背景不透明度', `${range('BgOpacity', 0, 100, 1)}<span id="${id('BgOpacityVal')}" class="sub-val"></span>`));
  rows.push(row('背景圆角', `${range('Radius', 0, 24, 1)}<span id="${id('RadiusVal')}" class="sub-val"></span>`));
  rows.push(row('背景内边距', `${range('Pad', 0, 20, 1)}<span id="${id('PadVal')}" class="sub-val"></span>`));
  rows.push(row('文字阴影', `${range('Shadow', 0, 12, 1)}<span id="${id('ShadowVal')}" class="sub-val"></span>`));
  rows.push(section('位置'));
  rows.push(row('底部距离', `${range('Bottom', 0, 40, 1)}<span id="${id('BottomVal')}" class="sub-val"></span>`));
  rows.push(row('最大宽度', `${range('MaxWidth', 40, 100, 1)}<span id="${id('MaxWidthVal')}" class="sub-val"></span>`));
  rows.push(row('对齐方式', sel('Align', '<option value="center">居中</option><option value="left">左对齐</option><option value="right">右对齐</option>')));
  rows.push(row('行高', `${range('LineHeight', 1, 2, 0.05)}<span id="${id('LineHeightVal')}" class="sub-val"></span>`));
  rows.push(row('字间距', `${range('LetterSpacing', -2, 10, 0.5)}<span id="${id('LetterSpacingVal')}" class="sub-val"></span>`));
  rows.push(section('其他'));
  rows.push(row('字幕编码', sel('Encoding', '<option value="auto">自动检测</option><option value="utf-8">UTF-8</option><option value="gbk">GBK / GB18030</option><option value="utf-16le">UTF-16 LE</option><option value="utf-16be">UTF-16 BE</option>')));
  rows.push(row('卡片显示字幕', toggle('Card')));
  rows.push(row('卡片字号缩放', `${range('CardScale', 50, 200, 5)}<span id="${id('CardScaleVal')}" class="sub-val"></span>`));
  rows.push(`<div class="${panel ? 'sub-actions' : 'flex justify-end pt-1'}"><button id="${id('Reset')}" class="settingsBtn">恢复默认</button></div>`);
  return rows.join('');
}

/** 设置页/面板控件 → cfg 的通用绑定 */
function bindSubtitleControls(p, panel) {
  const el = (s) => $(p + s);
  if (!el('Reset')) return;

  const commit = () => {
    setSubtitleConfig(state.cfg);
    refreshCardSubtitles();
    syncViewerSubUi();
    saveCfg();
  };
  const bindToggle = (key, apply) => {
    const b = el(key);
    if (!b) return;
    b.addEventListener('click', () => {
      const next = !b.classList.contains('on');
      b.classList.toggle('on', next);
      apply(next);
      commit();
    });
  };
  const bindColor = (key, cfgKey) => {
    const n = el(key);
    if (!n) return;
    n.addEventListener('input', () => { state.cfg[cfgKey] = n.value; commit(); });
  };
  const bindSelect = (key, cfgKey, numeric) => {
    const n = el(key);
    if (!n) return;
    n.addEventListener('change', () => {
      state.cfg[cfgKey] = numeric ? Number(n.value) : n.value;
      commit();
      const preset = el('Preset');
      if (preset && key !== 'Preset') preset.value = 'custom';
    });
  };
  const bindRange = (key, cfgKey, fmt, transform) => {
    const n = el(key);
    if (!n) return;
    n.addEventListener('input', () => {
      const raw = Number(n.value);
      state.cfg[cfgKey] = transform ? transform(raw) : raw;
      const lab = el(key + 'Val');
      if (lab) lab.textContent = fmt ? fmt(raw) : String(raw);
      commit();
      const preset = el('Preset');
      if (preset) preset.value = 'custom';
    });
  };

  bindToggle('Enabled', (on) => {
    if (panel) {
      if (!on) {
        viewerSubOn = false;
        viewerSubLayer.setEnabled(false);
      } else {
        // 在预览器主动开启字幕时，同步打开总开关（避免按钮无反应）
        if (state.cfg.subtitleEnabled === false) state.cfg.subtitleEnabled = true;
        const t = viewerSubTrack || pickBestSubtitle(viewerSubList)?.path || viewerSubList[0]?.path || '';
        if (!t) { showTopToast('未找到字幕文件', 1400); return; }
        if (viewerSubTrack !== t || !viewerSubLayer.cues.length) selectViewerSubtitle(t);
        else { viewerSubOn = true; viewerSubLayer.setEnabled(true); }
      }
      syncViewerSubUi();
    } else {
      state.cfg.subtitleEnabled = on;
    }
  });
  bindToggle('Auto', (on) => {
    state.cfg.subtitleAutoSelect = on;
    if (on && !viewerSubTrack) {
      const t = pickBestSubtitle(viewerSubList)?.path;
      if (t) {
        viewerSubPrefs.delete(viewerItemPath());
        selectViewerSubtitle(t);
        fillSubTrackSelect();
      }
    }
  });
  bindToggle('Card', (on) => { state.cfg.subtitleCardEnabled = on; });

  bindSelect('Font', 'subtitleFontFamily');
  bindSelect('FontStyle', 'subtitleFontStyle');
  bindSelect('Weight', 'subtitleFontWeight', true);
  bindSelect('Align', 'subtitleAlign');
  bindSelect('Encoding', 'subtitleEncoding');
  el('Encoding')?.addEventListener('change', () => {
    if (viewerSubTrack) selectViewerSubtitle(viewerSubTrack);
  });
  el('Preset')?.addEventListener('change', () => {
    const chosen = el('Preset').value;
    const preset = SUB_PRESETS[chosen];
    if (!preset) return;
    Object.assign(state.cfg, preset);
    setSubtitleConfig(state.cfg);
    saveCfg();
    syncSubtitleControls('sp');
    syncSubtitleControls('setSub');
    // sync 会回落到“自定义”，这里恢复用户刚选的预设
    const mine = $(p + 'Preset');
    if (mine && SUB_PRESETS[chosen]) mine.value = chosen;
  });

  bindColor('Color', 'subtitleColor');
  bindColor('StrokeColor', 'subtitleStrokeColor');
  bindColor('BgColor', 'subtitleBgColor');
  bindRange('Size', 'subtitleFontSize', (v) => `${Math.round(v)}px`);
  bindRange('Opacity', 'subtitleOpacity', (v) => `${Math.round(v)}%`, (v) => v / 100);
  bindRange('Stroke', 'subtitleStrokeWidth', (v) => `${v}px`);
  bindRange('BgOpacity', 'subtitleBgOpacity', (v) => `${Math.round(v)}%`, (v) => v / 100);
  bindRange('Radius', 'subtitleBgRadius', (v) => `${Math.round(v)}px`);
  bindRange('Pad', 'subtitleBgPadding', (v) => `${Math.round(v)}px`);
  bindRange('Shadow', 'subtitleShadow', (v) => `${Math.round(v)}px`);
  bindRange('Bottom', 'subtitleBottom', (v) => `${Math.round(v)}%`);
  bindRange('MaxWidth', 'subtitleMaxWidth', (v) => `${Math.round(v)}%`);
  bindRange('LineHeight', 'subtitleLineHeight', (v) => Number(v).toFixed(2));
  bindRange('LetterSpacing', 'subtitleLetterSpacing', (v) => `${v}px`);
  bindRange('CardScale', 'subtitleCardFontScale', (v) => `${Math.round(v)}%`);

  if (panel) {
    const trackSel = el('Track');
    trackSel?.addEventListener('change', () => {
      const v = trackSel.value;
      viewerSubPrefs.set(viewerItemPath(), v);
      selectViewerSubtitle(v);
    });
    const stepDelay = (d) => {
      const v = Math.round(((Number(state.cfg.subtitleDelay) || 0) + d) * 10) / 10;
      state.cfg.subtitleDelay = Math.max(-30, Math.min(30, v));
      const lab = el('DelayVal');
      if (lab) lab.textContent = state.cfg.subtitleDelay.toFixed(1) + 's';
      commit();
    };
    el('DelayMinus')?.addEventListener('click', () => stepDelay(-0.5));
    el('DelayPlus')?.addEventListener('click', () => stepDelay(0.5));
    el('DelayReset')?.addEventListener('click', () => {
      state.cfg.subtitleDelay = 0;
      const lab = el('DelayVal');
      if (lab) lab.textContent = '0.0s';
      commit();
    });
  }

  el('Reset')?.addEventListener('click', () => {
    Object.assign(state.cfg, SUB_DEFAULTS);
    setSubtitleConfig(state.cfg);
    saveCfg();
    syncSubtitleControls('sp');
    syncSubtitleControls('setSub');
    if (viewerSubTrack) selectViewerSubtitle(viewerSubTrack);
  });
}

/** cfg → 控件值同步（面板与设置页共用） */
function syncSubtitleControls(p) {
  const c = state.cfg;
  if (!c) return;
  const el = (s) => $(p + s);
  if (!el('Reset')) return;
  const setVal = (key, v) => { const n = el(key); if (n) n.value = String(v); };
  const setTxt = (key, v) => { const n = el(key); if (n) n.textContent = v; };
  const setOn = (key, v) => { const n = el(key); if (n) n.classList.toggle('on', !!v); };
  const setSelect = (key, v) => {
    const n = el(key);
    if (!n) return;
    n.value = String(v);
    if (n.value !== String(v) && v) {
      const o = document.createElement('option');
      o.value = String(v);
      o.textContent = String(v).split(',')[0];
      n.appendChild(o);
      n.value = String(v);
    }
  };

  if (p === 'sp') {
    setOn('Enabled', viewerSubOn);
    const tr = el('Track');
    if (tr) tr.value = viewerSubTrack;
    setTxt('DelayVal', (Number(c.subtitleDelay) || 0).toFixed(1) + 's');
  } else {
    setOn('Enabled', c.subtitleEnabled !== false);
  }
  setOn('Auto', c.subtitleAutoSelect !== false);
  setOn('Card', c.subtitleCardEnabled !== false);
  setVal('Preset', 'custom');
  setSelect('Font', c.subtitleFontFamily || SUB_DEFAULTS.subtitleFontFamily);
  setSelect('FontStyle', c.subtitleFontStyle || 'normal');
  setVal('Size', Math.round(c.subtitleFontSize ?? 32));
  setTxt('SizeVal', `${Math.round(c.subtitleFontSize ?? 32)}px`);
  setSelect('Weight', c.subtitleFontWeight ?? 600);
  setVal('Color', c.subtitleColor || '#ffffff');
  setVal('Opacity', Math.round((c.subtitleOpacity ?? 1) * 100));
  setTxt('OpacityVal', `${Math.round((c.subtitleOpacity ?? 1) * 100)}%`);
  setVal('Stroke', c.subtitleStrokeWidth ?? 0);
  setTxt('StrokeVal', `${Number(c.subtitleStrokeWidth ?? 0)}px`);
  setVal('StrokeColor', c.subtitleStrokeColor || '#000000');
  setVal('BgColor', c.subtitleBgColor || '#000000');
  setVal('BgOpacity', Math.round((c.subtitleBgOpacity ?? 0.45) * 100));
  setTxt('BgOpacityVal', `${Math.round((c.subtitleBgOpacity ?? 0.45) * 100)}%`);
  setVal('Radius', Math.round(c.subtitleBgRadius ?? 8));
  setTxt('RadiusVal', `${Math.round(c.subtitleBgRadius ?? 8)}px`);
  setVal('Pad', Math.round(c.subtitleBgPadding ?? 3));
  setTxt('PadVal', `${Math.round(c.subtitleBgPadding ?? 3)}px`);
  setVal('Shadow', Math.round(c.subtitleShadow ?? 3));
  setTxt('ShadowVal', `${Math.round(c.subtitleShadow ?? 3)}px`);
  setVal('Bottom', Math.round(c.subtitleBottom ?? 8));
  setTxt('BottomVal', `${Math.round(c.subtitleBottom ?? 8)}%`);
  setVal('MaxWidth', Math.round(c.subtitleMaxWidth ?? 88));
  setTxt('MaxWidthVal', `${Math.round(c.subtitleMaxWidth ?? 88)}%`);
  setSelect('Align', c.subtitleAlign || 'center');
  setVal('LineHeight', Number(c.subtitleLineHeight ?? 1.3).toFixed(2));
  setTxt('LineHeightVal', Number(c.subtitleLineHeight ?? 1.3).toFixed(2));
  setVal('LetterSpacing', Number(c.subtitleLetterSpacing ?? 0));
  setTxt('LetterSpacingVal', `${Number(c.subtitleLetterSpacing ?? 0)}px`);
  setSelect('Encoding', c.subtitleEncoding || 'auto');
  setVal('CardScale', Math.round(c.subtitleCardFontScale ?? 100));
  setTxt('CardScaleVal', `${Math.round(c.subtitleCardFontScale ?? 100)}%`);
}

/** 填充预览器面板的字幕轨道下拉 */
function fillSubTrackSelect() {
  const sel = $('spTrack');
  if (!sel) return;
  const opts = ['<option value="">关闭字幕</option>'];
  for (const s of viewerSubList) {
    opts.push(`<option value="${escapeAttr(s.path)}">${escapeHtml(s.name)}${s.matched ? ' · 匹配' : ''}</option>`);
  }
  if (viewerSubTrack && !viewerSubList.some((s) => s.path === viewerSubTrack)) {
    const name = viewerSubTrack.split(/[\\/]/).pop() || viewerSubTrack;
    opts.push(`<option value="${escapeAttr(viewerSubTrack)}">${escapeHtml(name)}</option>`);
  }
  sel.innerHTML = opts.join('');
  sel.value = viewerSubTrack;
  const cnt = $('subTrackCount');
  if (cnt) cnt.textContent = viewerSubList.length ? `已识别 ${viewerSubList.length} 个字幕` : '未找到字幕';
}

function syncViewerSubUi() {
  const master = state.cfg?.subtitleEnabled !== false;
  $('videoSubtitle')?.classList.toggle('active', !!viewerSubOn && master);
  const en = $('spEnabled');
  if (en) en.classList.toggle('on', !!viewerSubOn && master);
  const tr = $('spTrack');
  if (tr) tr.value = viewerSubTrack;
}

/** 选择并加载预览器字幕轨道（'' = 关闭） */
async function selectViewerSubtitle(track) {
  viewerSubTrack = track || '';
  viewerSubOn = !!viewerSubTrack;
  if (!viewerSubOn) {
    viewerSubLayer.setCues([]);
    viewerSubLayer.setEnabled(false);
    syncViewerSubUi();
    return;
  }
  try {
    const cues = await loadSubtitleCues(viewerSubTrack, state.cfg?.subtitleEncoding);
    if (viewerSubTrack !== track) return;
    viewerSubLayer.setCues(cues);
    viewerSubLayer.setEnabled(true);
  } catch (e) {
    console.warn('[subtitle] 预览器字幕解析失败:', e);
    viewerSubOn = false;
    viewerSubLayer.setCues([]);
    viewerSubLayer.setEnabled(false);
    showTopToast('字幕加载失败', 1600);
  }
  syncViewerSubUi();
}

/** 打开视频时自动识别同目录字幕 */
async function loadViewerSubtitle(path) {
  if (!path) return;
  const list = await detectSubtitles(path);
  if (viewerItemPath() !== path) return;
  viewerSubList = list;
  let track = viewerSubPrefs.get(path);
  if (track === undefined) {
    track = (state.cfg?.subtitleEnabled !== false && state.cfg?.subtitleAutoSelect !== false)
      ? (pickBestSubtitle(list)?.path || '')
      : '';
  }
  if (track && !list.some((s) => s.path === track)) track = '';
  await selectViewerSubtitle(track);
  fillSubTrackSelect();
  syncSubtitleControls('sp');
}

function toggleSubtitlePanel(force) {
  const panel = $('subtitlePanel');
  if (!panel) return;
  const show = force === undefined ? panel.classList.contains('hidden') : !!force;
  panel.classList.toggle('hidden', !show);
  if (show) {
    fillSubTrackSelect();
    syncSubtitleControls('sp');
    syncViewerSubUi();
    showVideoBar();
  }
}

// 控件初始化（设置页 + 预览器面板）
$('setSubControls').innerHTML = subtitleControlsHtml('setSub', false);
$('spControls').innerHTML = subtitleControlsHtml('sp', true);
bindSubtitleControls('setSub', false);
bindSubtitleControls('sp', true);
$('videoSubtitle').addEventListener('click', () => toggleSubtitlePanel());
$('subtitlePanelClose').addEventListener('click', () => toggleSubtitlePanel(false));


// L62：控制条按钮开关顶部文件名显示（默认不显示）；L153：状态记忆
let viewerShowTitle = localStorage.getItem('viewerShowTitle') === '1';
$('videoTitleToggle').classList.toggle('active', viewerShowTitle);
$('viewerTitle').classList.toggle('hidden', !viewerShowTitle);
$('videoTitleToggle').addEventListener('click', () => {
  viewerShowTitle = !viewerShowTitle;
  localStorage.setItem('viewerShowTitle', viewerShowTitle ? '1' : '0'); // L153
  $('viewerTitle').classList.toggle('hidden', !viewerShowTitle);
  $('videoTitleToggle').classList.toggle('active', viewerShowTitle);
  if (viewerShowTitle) showViewerTop();
});

// ─── L152：解码信息悬浮层（帧率/编码/码率等）；L153：状态记忆 ───
let viewerShowInfo = localStorage.getItem('viewerShowInfo') === '1';
$('videoInfo').classList.toggle('active', viewerShowInfo);
$('videoInfo').addEventListener('click', () => {
  viewerShowInfo = !viewerShowInfo;
  localStorage.setItem('viewerShowInfo', viewerShowInfo ? '1' : '0'); // L153
  $('videoInfo').classList.toggle('active', viewerShowInfo);
  if (viewerShowInfo) updateVideoInfoPanel();
  else $('videoInfoPanel').classList.add('hidden');
});

/** 读取当前预览项的解码信息并渲染悬浮层 */
async function updateVideoInfoPanel() {
  const panel = $('videoInfoPanel');
  if (!viewerShowInfo) { panel.classList.add('hidden'); return; }
  const path = viewerItemPath();
  const item = state.filtered[state.viewerIndex];
  if (!path || !item || (item.kind !== 'video' && item.kind !== 'audio' && item.kind !== 'image')) {
    panel.classList.add('hidden');
    return;
  }
  panel.classList.remove('hidden');
  panel.innerHTML = '<div class="opacity-60">读取中…</div>';
  const myPath = path;
  try {
    const p = await invoke('get_media_props', { path, kind: item.kind });
    if (viewerItemPath() !== myPath || !viewerShowInfo) return; // 已切换文件
    const rows = [];
    rows.push(['引擎', isWebPlayerActive() ? 'web-demuxer + MSE' : vVideo.src && vVideo.src.includes('/stream/') ? 'ffmpeg 硬件转码' : 'HTML5 video']);
    if (p.videoCodec) rows.push(['视频编码', p.videoCodec]);
    if (p.audioCodec) rows.push(['音频编码', p.audioCodec]);
    if (p.width && p.height) rows.push(['分辨率', `${p.width} × ${p.height}`]);
    if (p.frameRate) rows.push(['帧率', p.frameRate]);
    const br = p.bitrate ? parseFloat(p.bitrate) : 0;
    if (br) rows.push(['码率', `${Math.round(br)} kbps`]);
    if (p.duration != null) rows.push(['时长', fmtDur(p.duration)]);
    rows.push(['大小', fmtSize(p.size)]);
    panel.innerHTML = rows.map(([k, v]) =>
      `<div class="vi-row"><span class="vi-k">${k}</span><span class="vi-v">${escapeHtml(String(v))}</span></div>`
    ).join('');
    // L199：实时数据（实测帧率/丢帧，HTML5 播放时每秒刷新）
    if (item.kind === 'video') startInfoLiveTicker();
    else stopInfoLiveTicker();
  } catch (e) {
    panel.innerHTML = `<div class="opacity-60">${escapeHtml(String(e))}</div>`;
  }
}

// L199：实时解码数据刷新器（totalVideoFrames 差值 = 实测帧率）
let infoLiveTimer = 0;
function startInfoLiveTicker() {
  stopInfoLiveTicker();
  const panel = $('videoInfoPanel');
  const v = $('viewerVideo');
  if (!v || typeof v.getVideoPlaybackQuality !== 'function') return;
  let lastFrames = v.getVideoPlaybackQuality().totalVideoFrames;
  infoLiveTimer = setInterval(() => {
    if (!viewerShowInfo || !panel.isConnected || panel.classList.contains('hidden')) {
      stopInfoLiveTicker();
      return;
    }
    const q = v.getVideoPlaybackQuality();
    const fps = q.totalVideoFrames - lastFrames;
    lastFrames = q.totalVideoFrames;
    if (!panel.querySelector('[data-live-fps]')) {
      panel.insertAdjacentHTML('beforeend',
        '<div class="vi-row"><span class="vi-k">实测帧率</span><span class="vi-v" data-live-fps></span></div>' +
        '<div class="vi-row"><span class="vi-k">累计丢帧</span><span class="vi-v" data-live-drop></span></div>');
    }
    panel.querySelector('[data-live-fps]').textContent = fps + ' fps';
    panel.querySelector('[data-live-drop]').textContent = String(q.droppedVideoFrames);
  }, 1000);
}
function stopInfoLiveTicker() {
  if (infoLiveTimer) { clearInterval(infoLiveTimer); infoLiveTimer = 0; }
}

// ═══════════════ 目录树（磁盘即树根） / 收藏 ═══════════════

// ═══════════════ L43：常用目录快捷入口（音乐/图片/视频/文档/下载） ═══════════════
const QUICK_ICONS = {
  music: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>',
  pictures: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>',
  videos: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M10 9l5 3-5 3z" fill="currentColor" stroke="none"/></svg>',
  documents: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M8 13h8M8 17h6"/></svg>',
  downloads: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="M7 11l5 5 5-5"/><path d="M4 21h16"/></svg>',
};

let quickDirsData = [];

async function renderQuickDirs() {
  const box = $('quickDirs');
  try {
    quickDirsData = await invoke('list_quick_dirs');
  } catch {
    quickDirsData = [];
  }
  if (!quickDirsData.length) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  box.innerHTML = quickDirsData.map((d) => `
    <button class="quick-dir" data-qd="${escapeAttr(d.path)}"
            title="${escapeAttr(d.name)} · ${escapeAttr(d.path)}">
      ${QUICK_ICONS[d.key] || QUICK_ICONS.documents}
    </button>`).join('');
  updateQuickDirActive();
}

$('quickDirs').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-qd]');
  if (btn) openDirectory(btn.dataset.qd);
});

/** 高亮当前目录对应的快捷入口 */
function updateQuickDirActive() {
  document.querySelectorAll('#quickDirs [data-qd]').forEach((b) => {
    b.classList.toggle('active', b.dataset.qd === state.currentDir);
  });
}

// L318-10/L337：收藏夹单列/双列切换 + 收起/展开
let favColsMode = localStorage.getItem('favColsMode') || '1';
let favCollapsed = localStorage.getItem('favCollapsed') === '1';
function renderFavorites() {
  const favs = state.cfg?.favorites ?? [];
  // L69：侧栏收藏用实心黄色文件夹图标
  const FOLDER_ICO = `<svg class="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24"><path fill="#facc15" stroke="#eab308" stroke-width="0.6" d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>`;
  const html = favs.length
    ? favs.map((p) => {
        const name = p.split(/[\\/]/).filter(Boolean).pop() || p;
        return `<div class="tree-node group" data-fav="${escapeAttr(p)}">
          <span class="arrow">${FOLDER_ICO}</span>
          <span class="truncate flex-1" title="${escapeHtml(p)}">${escapeHtml(name)}</span>
          <button data-favdel="${escapeAttr(p)}" title="移除收藏"
            class="hidden group-hover:inline text-xs opacity-60 hover:opacity-100 hover:text-red-400">✕</button>
        </div>`;
      }).join('')
    : `<div class="px-2 py-1 text-xs opacity-40">（暂无收藏，点击上方「♥ 收藏」）</div>`;
  // 左侧栏与悬浮面板同步渲染
  for (const id of ['favList', 'hoverFavList']) {
    const list = $(id);
    if (!list) continue;
    list.classList.toggle('cols-2', favColsMode === '2');
    list.classList.toggle('collapsed', favCollapsed);
    list.innerHTML = html;
  }
  for (const id of ['favArrow', 'hoverFavArrow']) {
    const arrow = $(id);
    if (arrow) arrow.textContent = favCollapsed ? '▸' : '▾';
  }
}

/** 收藏夹单列/双列切换 */
function toggleFavCols() {
  favColsMode = favColsMode === '1' ? '2' : '1';
  localStorage.setItem('favColsMode', favColsMode);
  renderFavorites();
}
/** 收藏夹收起/展开 */
function toggleFavCollapsed() {
  favCollapsed = !favCollapsed;
  localStorage.setItem('favCollapsed', favCollapsed ? '1' : '0');
  renderFavorites();
}

$('favColsBtn')?.addEventListener('click', toggleFavCols);
// L337：点击「收藏文件夹」标题收起/展开
$('favToggle')?.addEventListener('click', toggleFavCollapsed);

// ═══════════════ L71-74/L88：集锦箱（收藏的文件） ═══════════════
// L88：5 个独立集锦箱列表，编号 1-5 按钮切换；每个列表存本地文件 box{idx}.json
let collectionCollapsed = localStorage.getItem('collectionCollapsed') === '1';
let collectionView = localStorage.getItem('collectionView') || 'list'; // list | icons
let collectionIdx = Math.min(5, Math.max(1, Number(localStorage.getItem('collectionIdx')) || 1));
let collectionPaths = []; // 当前编号集锦箱的路径列表（内存镜像）

/** 从本地文件读取当前编号集锦箱 */
async function loadCollectionBox() {
  try {
    const list = await invoke('read_collection_box', { idx: collectionIdx });
    collectionPaths = Array.isArray(list) ? list : [];
  } catch (e) {
    collectionPaths = [];
    setStatus(String(e), true);
  }
}

/** 把当前编号集锦箱写回本地文件 */
function saveCollectionBox() {
  invoke('write_collection_box', { idx: collectionIdx, paths: [...collectionPaths] })
    .catch((e) => setStatus(String(e), true));
}

/** 切换集锦箱编号：重读该编号列表；集锦箱模式下同步刷新文件区 */
async function setCollectionIdx(i) {
  if (i === collectionIdx) return;
  collectionIdx = i;
  localStorage.setItem('collectionIdx', String(i));
  await loadCollectionBox();
  renderCollection();
  if (state.collectionMode) enterCollectionMode(); // 视图跟随新编号
}

// L318-4/5：读取 / 写入指定编号集锦箱（不切换当前编号）
async function readBox(idx) {
  try { const list = await invoke('read_collection_box', { idx }); return Array.isArray(list) ? list : []; }
  catch { return []; }
}
function writeBox(idx, paths) {
  return invoke('write_collection_box', { idx, paths: [...paths] }).catch((e) => setStatus(String(e), true));
}

/** L318-4：把选中文件复制到目标编号集锦箱（保留在当前箱） */
async function copyToBox(paths, targetIdx) {
  if (!paths.length) return;
  const target = await readBox(targetIdx);
  let added = 0;
  paths.forEach((p) => { if (!target.includes(p)) { target.push(p); added++; } });
  await writeBox(targetIdx, target);
  if (targetIdx === collectionIdx) { collectionPaths = target; renderCollection(); if (state.collectionMode) refreshCollectionMode(); }
  setStatus(added ? `已复制 ${added} 项到 ${targetIdx} 号集锦箱` : `${targetIdx} 号集锦箱已包含这些项`);
}

/** L318-4：把选中文件移动到目标编号集锦箱（从当前箱移除） */
async function moveToBox(paths, targetIdx) {
  if (!paths.length) return;
  // 加入目标箱
  const target = await readBox(targetIdx);
  paths.forEach((p) => { if (!target.includes(p)) target.push(p); });
  await writeBox(targetIdx, target);
  // 从当前箱移除
  paths.forEach((p) => {
    const i = collectionPaths.indexOf(p);
    if (i >= 0) collectionPaths.splice(i, 1);
  });
  saveCollectionBox();
  renderCollection();
  if (targetIdx === collectionIdx) collectionPaths = target;
  if (state.collectionMode) refreshCollectionMode();
  setStatus(`已移动 ${paths.length} 项到 ${targetIdx} 号集锦箱`);
}

function renderCollection() {
  const paths = collectionPaths;
  const html = paths.length
    ? paths.map((p) => {
        const name = p.split(/[\\/]/).filter(Boolean).pop() || p;
        return `<div class="collection-item" data-col="${escapeAttr(p)}" title="${escapeAttr(p)}">
          ${kindIcon(kindOf(p))}<span class="ci-name">${escapeHtml(name)}</span>
        </div>`;
      }).join('')
    : '<div class="px-2 py-1 text-xs opacity-40">（右键媒体「加入集锦箱」）</div>';
  // 左侧栏与悬浮面板同步渲染
  for (const id of ['collectionList', 'hoverColList']) {
    const list = $(id);
    if (!list) continue;
    list.classList.toggle('collapsed', collectionCollapsed);
    list.classList.toggle('icon-mode', collectionView === 'icons');
    list.innerHTML = html;
  }
  for (const id of ['collectionArrow', 'hoverColArrow']) {
    const arrow = $(id);
    if (arrow) arrow.textContent = collectionCollapsed ? '▸' : '▾';
  }
  // L88：编号按钮选中态
  for (const id of ['collectionTabs', 'hoverColTabs']) {
    const tabs = $(id);
    if (tabs) [...tabs.children].forEach((b, i) => b.classList.toggle('on', i + 1 === collectionIdx));
  }
}

/** 集锦箱模式下刷新文件区（不移出模式）：按当前编号列表重新取元数据 */
async function refreshCollectionMode() {
  try {
    state.items = await invoke('stat_items', { paths: [...collectionPaths] });
  } catch (e) {
    setStatus(String(e), true);
  }
  resetSelection();
  renderBreadcrumb();
  applyFilter();
}

function toggleCollect(path) {
  const i = collectionPaths.indexOf(path);
  if (i >= 0) {
    collectionPaths.splice(i, 1);
    setStatus('已移出集锦箱');
    if (state.collectionMode) refreshCollectionMode(); // L88：移出后刷新但不退出模式
  } else {
    collectionPaths.push(path);
    setStatus(`已加入集锦箱 ${collectionIdx} 号`);
  }
  renderCollection();
  saveCollectionBox();
}

/** 进入/退出集锦箱模式：文件区显示当前编号收藏的文件 */
async function enterCollectionMode() {
  if (!collectionPaths.length) { setStatus(`集锦箱 ${collectionIdx} 号为空（右键媒体加入）`, true); return; }
  state.collectionMode = true;
  syncCollectionModeBtn();
  setStatus(`集锦箱模式 · ${collectionIdx} 号箱`);
  await refreshCollectionMode();
}

/** L318-3：集锦箱进入按钮的点亮/线框态同步 */
function syncCollectionModeBtn() {
  for (const id of ['collectionModeBtn', 'hoverColModeBtn']) {
    $(id)?.classList.toggle('on', state.collectionMode);
  }
}

/** 集锦箱收起/展开 */
function toggleCollectionCollapsed() {
  collectionCollapsed = !collectionCollapsed;
  localStorage.setItem('collectionCollapsed', collectionCollapsed ? '1' : '0');
  renderCollection();
}
/** 集锦箱列表/图标视图切换 */
function toggleCollectionView() {
  collectionView = collectionView === 'list' ? 'icons' : 'list';
  localStorage.setItem('collectionView', collectionView);
  renderCollection();
}
/** 进入 / 退出集锦箱模式 */
function toggleCollectionMode() {
  if (state.collectionMode && state.currentDir) openDirectory(state.currentDir); // 再点退出
  else enterCollectionMode();
}

$('collectionToggle')?.addEventListener('click', toggleCollectionCollapsed);
$('collectionViewBtn')?.addEventListener('click', toggleCollectionView);
$('collectionModeBtn')?.addEventListener('click', toggleCollectionMode);
// L88：集锦箱编号按钮 1-5
$('collectionTabs')?.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-box]');
  if (b) setCollectionIdx(Number(b.dataset.box));
});

// ─── 悬浮面板：快捷访问（系统常用目录：桌面 / 下载 / 文档 / 图片 / 音乐 / 视频） ───
const quickIco = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const QUICK_DIRS = [
  ['桌面', desktopDir, quickIco('<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>')],
  ['下载', downloadDir, quickIco('<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/>')],
  ['文档', documentDir, quickIco('<path d="M6 2h8l4 4v16H6z"/><path d="M14 2v4h4"/>')],
  ['图片', pictureDir, quickIco('<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/>')],
  ['音乐', audioDir, quickIco('<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>')],
  ['视频', videoDir, quickIco('<rect x="2" y="5" width="14" height="14" rx="2"/><path d="m16 10 6-3v10l-6-3z"/>')],
];
let quickDirsCache = null;
async function ensureQuickDirs() {
  if (quickDirsCache) return quickDirsCache;
  const list = await Promise.all(QUICK_DIRS.map(async ([name, fn, icon]) => {
    try {
      const p = await fn();
      return p ? { name, path: String(p), icon } : null;
    } catch { return null; }
  }));
  quickDirsCache = list.filter(Boolean);
  return quickDirsCache;
}
async function renderQuickAccess() {
  const box = $('hoverQuickList');
  if (!box) return;
  const dirs = await ensureQuickDirs();
  box.innerHTML = dirs.map((d) => `
    <button class="quick-item" data-path="${escapeAttr(d.path)}" title="${escapeAttr(d.path)}">
      <span class="quick-ico">${d.icon}</span><span class="truncate">${d.name}</span>
    </button>`).join('');
}
renderQuickAccess();

/** 目录树容器：左侧栏一棵、悬浮面板一棵（共用展开状态与渲染逻辑） */
let hoverTreeRendered = false;   // 悬浮面板首次滑出时才建树，避免启动时多读一次磁盘
let hoverTreeHideTimer = null;
function treeRoots() {
  return [$('folderTree'), $('hoverTree')].filter(Boolean);
}

/** 目录树：顶层 = 所有磁盘（不再单独占一个「磁盘」分区），逐级懒加载子目录 */
async function renderTreeInto(container) {
  if (!container) return;
  container.innerHTML = '';
  let drives = [];
  try { drives = await invoke('list_drives'); } catch { /* 忽略 */ }
  for (const d of drives) {
    const node = makeTreeNode(d.name, d.path, 0, 0, true);
    container.appendChild(node);
    if (state.treeState.has(d.path)) await expandTreeNode(node, 1);
  }
  syncDrivePathHighlight();
  syncPenetrateButtons();
}

/** 渲染左侧栏目录树（启动与设置变更时使用）；悬浮面板已建树时同步重绘 */
async function renderTree() {
  await renderTreeInto($('folderTree'));
  if (hoverTreeRendered) {
    await renderTreeInto($('hoverTree'));
    if (state.currentDir) revealInTree(state.currentDir, $('hoverTree')).catch(() => {});
  }
}

/** 建一个树节点元素（子层容器由 expandTreeNode 作为兄弟节点插入）
 *  isDrive: 磁盘根节点，显示磁盘图标
 *  子文件夹数量不在此处显示 —— L68：仅展开的节点才显示，由 loadChildren 回填 */
function makeTreeNode(name, path, depth, count = 0, isDrive = false) {
  const el = document.createElement('div');
  el.className = 'tree-node' + (isDrive ? ' tree-drive' : '') + (path === state.currentDir ? ' active' : '');
  el.dataset.path = path;
  el.draggable = true; // 支持拖到收藏区
  const driveIco = isDrive
    ? `<svg class="w-3.5 h-3.5 shrink-0 opacity-70 mr-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="2" y="7" width="20" height="10" rx="2"/><circle cx="17" cy="12" r="1.2" fill="currentColor" stroke="none"/><path d="M5 12h6"/></svg>` : '';
  // L229/L253：磁盘根节点名称后追加盘符（统一关键色，样式在 CSS）
  const driveLetter = isDrive
    ? `<span class="tree-drive-letter">${path.slice(0, 2)}</span>` : '';
  // L230/L254：非磁盘节点提供「穿透」按钮（雷达扫描图标，表示搜索全部子目录）
  const penetrateBtn = isDrive ? '' : `
    <button class="tree-penetrate" data-penetrate="1" title="穿透扫描（递归该目录及全部子目录的文件）">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="11" cy="11" r="8.5"/>
        <circle cx="11" cy="11" r="5"/>
        <path d="M11 11l6-6"/>
        <circle cx="11" cy="11" r="1.3" fill="currentColor" stroke="none"/>
        <circle cx="14.7" cy="7.3" r="1" fill="currentColor" stroke="none"/>
      </svg>
    </button>`;
  el.innerHTML = `
    <span class="arrow">${state.treeState.has(path) ? '▾' : '▸'}</span>${driveIco}
    <span class="truncate">${escapeHtml(name)}</span>${driveLetter}<span class="tree-count opacity-50 text-xs ml-1 shrink-0"></span>${penetrateBtn}`;
  el.style.paddingLeft = depth * 14 + 6 + 'px';
  el.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData('application/x-folder', path);
    e.dataTransfer.setData('text/plain', path);
    e.dataTransfer.effectAllowed = 'copy';
    el.classList.add('dragging');
  });
  el.addEventListener('dragend', () => el.classList.remove('dragging'));
  return el;
}

/** L53/L68：展开的节点名称后括号追加子文件夹数量（仅展开时） */
function setTreeNodeCount(path, n) {
  if (state.cfg?.treeFolderCount === false) return;
  treeRoots().forEach((root) => {
    const node = root.querySelector(`.tree-node[data-path="${cssEscape(path)}"]`);
    const span = node?.querySelector('.tree-count');
    if (span) span.textContent = n > 0 ? `(${n})` : '';
  });
}

/** 节点对应的子层容器（结构约定：紧跟其后的兄弟节点） */
function kidsOf(node) {
  const next = node.nextElementSibling;
  return next && next.dataset.children === node.dataset.path ? next : null;
}

/** 展开节点：插入子层容器并加载子目录（必须是兄弟节点，作为子节点会被 flex 排成一行） */
async function expandTreeNode(node, depth) {
  const path = node.dataset.path;
  state.treeState.add(path);
  const arrow = node.querySelector('.arrow');
  if (arrow) arrow.textContent = '▾';
  let kids = kidsOf(node);
  if (!kids) {
    kids = document.createElement('div');
    kids.dataset.children = path;
    node.after(kids);
  }
  await loadChildren(path, kids, depth);
  return kids;
}

/** 收起节点 */
function collapseTreeNode(node) {
  const path = node.dataset.path;
  state.treeState.delete(path);
  const arrow = node.querySelector('.arrow');
  if (arrow) arrow.textContent = '▸';
  const cnt = node.querySelector('.tree-count');
  if (cnt) cnt.textContent = ''; // L68：收起后不再显示数量
  kidsOf(node)?.remove();
}

function treeSetActive(node) {
  const path = node.dataset.path;
  // 左侧栏与悬浮面板两棵树同步选中态
  treeRoots().forEach((root) => {
    root.querySelectorAll('.tree-node.active').forEach((n) => n.classList.remove('active'));
    root.querySelectorAll(`.tree-node[data-path="${cssEscape(path)}"]`)
      .forEach((n) => n.classList.add('active'));
  });
  node.classList.add('active');
  syncDrivePathHighlight();
  // L229/L230：标题行磁盘提示 + 穿透按钮点亮态随选中节点刷新
  updateTreeDriveHint(path);
  syncPenetrateButtons();
}

/** 当前目录所在的磁盘根节点：进入其任意子选项时，磁盘节点同样上强调色 */
function syncDrivePathHighlight() {
  const cur = state.currentDir || '';
  const m = /^([A-Za-z]):/.exec(cur);
  const curLetter = m ? m[1].toUpperCase() : '';
  const isDriveRoot = !cur || cur.length <= 3; // "D:\" / "D:"
  treeRoots().forEach((root) => {
    root.querySelectorAll('.tree-node.tree-drive').forEach((n) => {
      const nm = /^([A-Za-z]):/.exec(n.dataset.path || '');
      const nodeLetter = nm ? nm[1].toUpperCase() : '';
      n.classList.toggle('on-path', !!curLetter && nodeLetter === curLetter && !isDriveRoot);
    });
  });
}

/** 把树节点滚动到视口内的舒适位置（约上 1/3 处），而不是贴着上下边缘；
 *  已在舒适区内的不动，避免同目录附近的普通导航频繁跳动 */
function scrollTreeToNode(node, tree = $('folderTree')) {
  if (!tree || !node) return;
  const viewH = tree.clientHeight;
  if (!viewH) return;
  const treeTop = tree.getBoundingClientRect().top;
  // 节点在滚动内容坐标系中的顶部位置
  const contentTop = node.getBoundingClientRect().top - treeTop + tree.scrollTop;
  const nodeH = node.offsetHeight;
  const inViewTop = contentTop - tree.scrollTop;
  const lo = viewH * 0.22, hi = viewH * 0.62; // 舒适带
  if (inViewTop >= lo && inViewTop + nodeH <= hi) return;
  const maxTop = Math.max(0, tree.scrollHeight - viewH);
  const target = Math.max(0, Math.min(maxTop, contentTop - viewH * 0.32));
  tree.scrollTo({ top: target, behavior: 'smooth' });
}

// ─── L229/L253：目录树标题行显示选中目录所属磁盘「卷标 + 盘符」 ───
function updateTreeDriveHint(dir) {
  let html = '';
  if (dir && /^[A-Za-z]:/.test(dir)) {
    const letter = dir.slice(0, 1).toUpperCase();
    const label = driveLabels[letter] || '';
    html = (label ? `<span class="tdh-label">${escapeHtml(label)}</span>` : '')
      + `<span class="tdh-letter">${letter}:</span>`;
  }
  // 左侧栏标题与悬浮面板标题共用同一提示
  for (const id of ['treeDriveHint', 'hoverTreeHint']) {
    const el = $(id);
    if (el) el.innerHTML = html;
  }
}

// ─── L230：穿透按钮点亮态 ───
function syncPenetrateButtons() {
  treeRoots().forEach((root) => {
    root.querySelectorAll('.tree-penetrate').forEach((b) => {
      const nodePath = b.closest('.tree-node')?.dataset.path;
      b.classList.toggle('on', !!state.penetrate && nodePath === state.penetrate);
    });
  });
}

/** 切换某目录的穿透扫描：同目录再点一次退出；不同目录则直接穿透打开 */
function togglePenetrate(path) {
  if (state.penetrate === path && state.currentDir === path) {
    openDirectory(path); // 退出穿透，回到单层
  } else {
    openDirectory(path, { deep: true });
  }
}

/** 目录树按文件区当前位置自动定位：逐级展开、选中并滚动到可见 */
async function revealInTree(dir, root = $('folderTree')) {
  if (!dir) return;
  const tree = root;
  if (!tree) return;
  const drive = dir.slice(0, 3); // 形如 "D:\"
  let node = tree.querySelector(`.tree-node[data-path="${cssEscape(drive)}"]`);
  if (!node) {
    state.treeState.add(drive);
    await renderTreeInto(tree);
    node = tree.querySelector(`.tree-node[data-path="${cssEscape(drive)}"]`);
    if (!node) return;
  }
  const parts = dir.split(/[\\/]/).filter(Boolean).slice(1); // 去掉盘符
  let cur = drive;
  let depth = 1;
  for (const part of parts) {
    cur = cur.endsWith('\\') ? cur + part : `${cur}\\${part}`;
    const kids = kidsOf(node) ?? (await expandTreeNode(node, depth));
    const next = kids.querySelector(`.tree-node[data-path="${cssEscape(cur)}"]`);
    if (!next) return; // 该层未列出（无权限等）
    node = next;
    depth++;
  }
  treeSetActive(node);
  scrollTreeToNode(node, tree);
  // L42：选中目录自动展开其下级目录树（一层；已展开则保留不重复加载）
  // L333：用户刚主动收起的目录不自动再展开（时间窗内对两棵树同时生效）
  const collapsed = treeCollapsedByUser;
  const justCollapsed = !!collapsed && collapsed.path === dir && Date.now() - collapsed.at < 3000;
  if (!kidsOf(node) && !justCollapsed) {
    await expandTreeNode(node, depth);
  }
}

// ─── 收藏区：接收拖入的目录（左侧栏与悬浮面板） ───
function bindFavDropZone(fav) {
  if (!fav) return;
  fav.addEventListener('dragover', (e) => {
    if (e.dataTransfer.types.includes('application/x-folder')) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      fav.classList.add('drag-over');
    }
  });
  fav.addEventListener('dragleave', () => fav.classList.remove('drag-over'));
  fav.addEventListener('drop', (e) => {
    e.preventDefault();
    fav.classList.remove('drag-over');
    const dir = e.dataTransfer.getData('application/x-folder') || e.dataTransfer.getData('text/plain');
    if (dir && addFavorite(dir)) setStatus(`已收藏：${dir}`);
  });
}
bindFavDropZone($('favList'));
bindFavDropZone($('hoverFavList'));

/** L336：目录树文件夹过滤——默认隐藏系统文件夹；隐藏文件夹需手动开启显示 */
function treeVisibleSubs(subs) {
  const hideSystem = state.cfg?.treeHideSystem !== false; // 默认 true
  const showHidden = state.cfg?.treeShowHidden === true;   // 默认 false
  return subs.filter((s) => {
    if (s.system && hideSystem) return false;
    if (s.hidden && !showHidden) return false;
    return true;
  });
}

async function loadChildren(path, container, depth) {
  try {
    const subsAll = await invoke('list_subfolders', { path });
    const subs = treeVisibleSubs(subsAll);
    setTreeNodeCount(path, subs.length); // L68：数量只对已展开节点显示
    if (subs.length === 0) {
      container.innerHTML = `<div class="text-xs opacity-40" style="padding-left:${depth * 14 + 24}px">（空）</div>`;
      return;
    }
    container.replaceChildren(...subs.map((s) => makeTreeNode(s.name, s.path, depth)));
  } catch {
    container.innerHTML = `<div class="text-xs opacity-40">加载失败</div>`;
  }
}


// 侧边栏事件委托：收藏 / 目录树（磁盘已并入树根）
/** L333：用户刚在树中主动收起的目录（阻止 revealInTree 立刻再展开）
 *  记录时间而非一次性标志：同一个 openDirectory 会对左侧栏与悬浮树各 reveal 一次，
 *  一次性标志会被先跑的那棵树消费掉，导致另一棵树又把目录展开（表现为「单击无法折叠」） */
let treeCollapsedByUser = null; // { path, at }

/** 收藏夹 / 集锦箱点击（左侧栏与悬浮面板共用），命中返回 true */
async function handleFavCollectionClick(e) {
  // 移除收藏
  const del = e.target.closest('[data-favdel]');
  if (del) {
    state.cfg.favorites = (state.cfg.favorites ?? []).filter((p) => p !== del.dataset.favdel);
    renderFavorites();
    saveCfg();
    return true;
  }
  // 收藏夹切换
  const fav = e.target.closest('[data-fav]');
  if (fav) { openDirectory(fav.dataset.fav); return true; }
  // 集锦箱：点击定位到文件所在目录并选中（L73）
  const col = e.target.closest('[data-col]');
  if (col) {
    const p = col.dataset.col;
    const dir = p.replace(/[\\/][^\\/]+$/, '');
    state.pendingReveal = p;
    if (dir === state.currentDir) { // 已在该目录：直接选中
      const i = state.filtered.findIndex((x) => x.path === p);
      if (i >= 0) { select(i); state.pendingReveal = null; }
    } else {
      openDirectory(dir);
    }
    return true;
  }
  return false;
}

$('sidebar').addEventListener('click', async (e) => {
  if (await handleFavCollectionClick(e)) return;
  // 目录树
  const node = e.target.closest('#folderTree .tree-node[data-path]');
  if (!node) return;
  await activateTreeNode(node, e);
});

/** 目录树节点点击：展开/收起 + 打开目录（左侧栏与悬浮面板共用） */
async function activateTreeNode(node, e) {
  const path = node.dataset.path;
  // L230：穿透按钮（不触发展开/打开目录）
  if (e.target.closest('[data-penetrate]')) {
    e.stopPropagation();
    togglePenetrate(path);
    return;
  }
  // L318-1/L333：单击目录节点（箭头或名称）在展开/收起之间切换，同时打开该目录
  const isExpanded = state.treeState.has(path);
  if (isExpanded) {
    // 标记为用户主动收起：openDirectory→revealInTree 的自动展开（L42）跳过该节点，
    // 否则收起后立刻被重新展开，表现为"只会展开"
    treeCollapsedByUser = { path, at: Date.now() };
    collapseTreeNode(node);
  } else {
    treeCollapsedByUser = null;
    const depth = Math.max(0, Math.round((parseInt(node.style.paddingLeft) - 6) / 14)) + 1;
    await expandTreeNode(node, depth);
  }
  treeSetActive(node);
  openDirectory(path);
}

// L318-1：点击「目录树」标题直接收起整个目录树
$('treeTitle')?.addEventListener('click', () => {
  document.querySelectorAll('#folderTree .tree-node[data-path]').forEach((n) => collapseTreeNode(n));
});


// ═══════════════ 面包屑 / 地址栏 ═══════════════
// L148：盘符 → 卷标 缓存（面包屑首段显示卷标；输入时输入框内只显示原始路径）
let driveLabels = {};
invoke('list_drives').then((ds) => {
  ds.forEach((d) => { driveLabels[d.path.replace(/[\\/]+$/, '').toUpperCase()] = d.name; });
  renderBreadcrumb(); // 卷标到达后刷新一次首段显示
  updateTreeDriveHint(state.currentDir); // L229：标题行磁盘提示同步
}).catch(() => {});

function renderBreadcrumb() {
  // 编辑中不被重渲染打断（L148：失焦不取消，回车才跳转）
  if (addrEditing) return;
  $('breadcrumb').classList.remove('addr-editing');
  // 首页入口只保留工具栏的首页按钮，地址栏首段直接是磁盘/路径，避免重复
  if (!state.currentDir) {
    $('breadcrumb').innerHTML =
      '<span class="opacity-30 text-[11px] pl-1">点击空白处输入地址，回车跳转</span>';
    return;
  }
  const parts = state.currentDir.split(/[\\/]/).filter(Boolean);
  let acc = '';
  $('breadcrumb').innerHTML = parts
    .map((p, i) => {
      acc = acc ? `${acc}\\${p}` : `${p}\\`;
      // L148：首段盘符显示卷标（如"本地磁盘 (C:)"）
      let label = p;
      if (i === 0 && /^[A-Za-z]:$/.test(p)) {
        const vol = driveLabels[p.toUpperCase()];
        if (vol) label = `${vol} (${p})`;
      }
      return `<button data-crumb="${escapeAttr(acc)}" class="px-1.5 py-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10 whitespace-nowrap">${escapeHtml(label)}</button>${i < parts.length - 1 ? '<span class="opacity-30">›</span>' : ''}`;
    })
    .join('');
}

$('breadcrumb').addEventListener('click', (e) => {
  const b = e.target.closest('[data-crumb]');
  if (b) { openDirectory(b.dataset.crumb); return; }
  // L143：点击地址栏空白处 → 可输入地址
  startAddrEdit();
});

let addrEditing = false;
// L195：点击地址栏以外的任何区域 → 失焦并退出编辑，回到可点击的面包屑状态
document.addEventListener('mousedown', (e) => {
  if (!addrEditing) return;
  if (e.target.closest('#breadcrumb')) return;
  addrEditing = false;
  renderBreadcrumb();
}, true);
/** L143/L148：面包屑就地变成输入框；回车跳转，Esc 取消；失焦不取消（仍可回车跳转） */
function startAddrEdit() {
  if (addrEditing) return;
  addrEditing = true;
  const bar = $('breadcrumb');
  bar.innerHTML = '';
  const input = document.createElement('input');
  input.id = 'addrInput';
  input.value = state.currentDir ?? ''; // 输入时隐藏卷标，只给原始路径
  input.placeholder = '输入地址，回车跳转';
  input.spellcheck = false;
  bar.classList.add('addr-editing'); // 编辑时输入框撑满工具栏高度
  bar.appendChild(input);
  input.focus();
  input.select();
  input.addEventListener('keydown', (e) => {
    e.stopPropagation(); // 不触发全局快捷键
    if (e.key === 'Enter') {
      const v = input.value.trim();
      addrEditing = false;
      if (v) openDirectory(v); // openDirectory 成功后 renderBreadcrumb 刷新
      else renderBreadcrumb();
    } else if (e.key === 'Escape') {
      addrEditing = false;
      renderBreadcrumb();
    }
  });
}

// ═══════════════ 文件区标签页（每个标签 = 一个目录） ═══════════════
const tabName = (p) => p == null ? '首页' : (p.split(/[\\/]/).filter(Boolean).pop() || p);

function renderTabs() {
  const list = $('tabList');
  list.innerHTML = state.tabs.map((p, i) => `
    <div class="tab-item${i === state.activeTab ? ' active' : ''}" data-tab="${i}" title="${escapeAttr(p ?? '空白首页')}">
      <span class="tab-name">${escapeHtml(tabName(p))}</span>
      <span class="tab-close" data-tabclose="${i}" title="关闭标签页">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" style="width:10px;height:10px"><path d="M6 6l12 12M18 6L6 18"/></svg>
      </span>
    </div>`).join('');
  list.querySelector('.tab-item.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

onPaneEl('tabList', 'click', (e) => {
  const close = e.target.closest('[data-tabclose]');
  if (close) { closeTab(Number(close.dataset.tabclose)); return; }
  const tab = e.target.closest('[data-tab]');
  if (tab) activateTab(Number(tab.dataset.tab));
});

onPaneEl('btnNewTab', 'click', newTab);

/** L79：新建标签页 —— 直接创建空白首页（欢迎空态），不再弹目录选择框 */
function newTab() {
  state.tabs.push(null);
  setActiveTab(state.tabs.length - 1);
  showHomeTab();
}

/** 空白首页：清空当前目录并显示欢迎空态 */
function showHomeTab(opts = {}) {
  // 后退历史：从目录进入首页也可后退回去
  if (!opts.fromBack && historyArmed && state.currentDir) pushBackEntry(state.currentDir);
  state.collectionMode = false;
  syncCollectionModeBtn();
  state.currentDir = '';
  state.items = [];
  resetSelection();
  renderTabs();
  renderBreadcrumb();
  applyFilter();
  saveCfg();
}

async function activateTab(i) {
  if (i < 0 || i >= state.tabs.length || i === state.activeTab) return;
  setActiveTab(i);
  const dir = state.tabs[i];
  if (dir == null) { showHomeTab(); return; }
  await openDirectory(dir);
}

async function closeTab(i) {
  if (i < 0 || i >= state.tabs.length) return;
  state.tabs.splice(i, 1);
  if (state.tabs.length === 0) {
    // 关完最后一个：回到欢迎空态
    setActiveTab(0);
    state.currentDir = '';
    state.items = [];
    resetSelection();
    renderTabs();

    renderBreadcrumb();
    applyFilter();
    saveCfg();
    return;
  }
  if (i < state.activeTab) setActiveTab(state.activeTab - 1);
  else if (i === state.activeTab) setActiveTab(Math.min(i, state.tabs.length - 1));
  const dir = state.tabs[state.activeTab];
  if (dir == null) { showHomeTab(); return; }
  await openDirectory(dir);
}

// ═══════════════ 交互：多选 / 框选 / 双击行为 ═══════════════
// 选择语义与资源管理器一致：
//   单击=单选   Ctrl/Cmd+单击=加选切换   Shift+单击=范围选择
//   空白或卡片上按下拖动=框选（Ctrl 保持已选）   Ctrl+A=全选   Esc=清空
// L150：空白双击检测用「点击对」计时（DOM 重渲染会吞掉原生 dblclick，导致总是失效）
let lastBlankClickT = 0;
// 监听 scroller 而非 content：内容未铺满时，卡片下方/右侧空白属于 scroller，同样算文件区空白
onPaneEl('scroller', 'click', (e) => {
  if (marqueeJustDragged) { marqueeJustDragged = false; return; } // 框选结束那一次 click 忽略
  const card = e.target.closest('[data-idx]');
  if (!card) {
    // L196：双击文件区任何空白处返回上一级（最多回到首页）；
    // 卡片外的区域都算空白（按钮/控件本身有 data-idx 或自身 handler，不会冒泡到这里误判）
    const now = performance.now();
    if (now - lastBlankClickT < 400) { lastBlankClickT = 0; goUp(); }
    else lastBlankClickT = now;
    if (!e.ctrlKey && !e.metaKey && !e.shiftKey) selectNone();
    return;
  }
  const idx = Number(card.dataset.idx);
  if (e.ctrlKey || e.metaKey) select(idx, 'toggle');
  else if (e.shiftKey && state.selected >= 0) select(idx, 'range');
  else select(idx, 'set');
});

onPaneEl('scroller', 'dblclick', (e) => {
  const card = e.target.closest('[data-idx]');
  if (!card) return; // 空白双击由 click 双击对检测处理（L150，避免重渲染吞掉 dblclick）
  const idx = Number(card.dataset.idx);
  const item = state.filtered[idx];
  if (!item) return;
  // 文件夹：双击进入（不受"双击媒体项行为"设置影响）
  if (item.kind === 'folder') { openDirectory(item.path); return; }
  const action = state.cfg?.doubleClickAction ?? 'viewer';
  if (action === 'viewer') openViewer(idx);
  else if (action === 'open') {
    invoke('open_media', { path: item.path }).catch((err) => setStatus(String(err), true));
  }
});

/** 选中：mode = set | toggle | range */
function select(idx, mode = 'set') {
  if (idx < 0 || idx >= state.filtered.length) return;
  if (mode === 'toggle') {
    if (state.selection.has(idx)) state.selection.delete(idx);
    else state.selection.add(idx);
    const first = state.selection.values().next().value;
    state.selected = state.selection.has(idx) ? idx : (first ?? -1);
  } else if (mode === 'range' && state.selected >= 0) {
    const a = Math.min(state.selected, idx);
    const b = Math.max(state.selected, idx);
    state.selection = new Set();
    for (let i = a; i <= b; i++) state.selection.add(i);
    state.selected = idx;
  } else {
    state.selection = new Set([idx]);
    state.selected = idx;
  }
  state.selVersion++;
  applySelectionClasses();
  updateSelStatus();
  showInfo(state.selected);
}

function selectNone() {
  if (!state.selection.size && state.selected < 0) return;
  resetSelection();
  applySelectionClasses();
  updateSelStatus();
  showInfo(-1);
}

function selectAll() {
  if (!state.filtered.length) return;
  state.selection = new Set(state.filtered.map((_, i) => i));
  state.selected = 0;
  state.selVersion++;
  applySelectionClasses();
  updateSelStatus();
  showInfo(state.selected);
}

/** 只更新已渲染节点的选中样式（不整表重建，滚动/框选时不卡） */
function applySelectionClasses() {
  content.querySelectorAll('[data-idx]').forEach((n) => {
    n.classList.toggle('selected', state.selection.has(Number(n.dataset.idx)));
  });
}

// ─── 框选（橡皮筋） ───
let marqueeEl = null;
let marqueeStartV = null;    // 起点（视口坐标）
let marqueeBase = null;      // Ctrl 框选时保留的原选中集合
let marqueeAdditive = false;
let marqueeMoved = false;
let marqueeJustDragged = false;

onPaneEl('scroller', 'mousedown', (e) => {
  if (e.button !== 0 || !state.filtered.length) return;
  // L318-2：点击文件区时让搜索框失焦（框选的 preventDefault 会阻止默认失焦）
  if (document.activeElement === $('searchInput')) $('searchInput').blur();
  if (e.target.closest('.card-ctrl')) return; // 卡片悬浮控件（进度/音量）不参与框选
  if (e.target.closest('[data-idx]')) return; // L78：卡片上按住 = 拖动文件，不进入框选
  marqueeStartV = { x: e.clientX, y: e.clientY };
  marqueeAdditive = e.ctrlKey || e.metaKey;
  marqueeMoved = false;
  e.preventDefault(); // 阻止原生图片拖拽
});

window.addEventListener('mousemove', (e) => {
  if (!marqueeStartV) return;
  if (!marqueeMoved) {
    // 超过阈值才算框选，否则让正常 click 走单选/加选/范围选
    if (Math.abs(e.clientX - marqueeStartV.x) < 4 && Math.abs(e.clientY - marqueeStartV.y) < 4) return;
    marqueeMoved = true;
    marqueeBase = marqueeAdditive ? new Set(state.selection) : new Set();
    if (!marqueeAdditive) {
      state.selection = new Set();
      state.selected = -1;
      applySelectionClasses();
      updateSelStatus();
    }
    marqueeEl = document.createElement('div');
    marqueeEl.className = 'marquee';
    scroller.appendChild(marqueeEl);
  }
  const r = scroller.getBoundingClientRect();
  const x1 = Math.min(e.clientX, marqueeStartV.x);
  const x2 = Math.max(e.clientX, marqueeStartV.x);
  const y1 = Math.min(e.clientY, marqueeStartV.y);
  const y2 = Math.max(e.clientY, marqueeStartV.y);
  // 视口坐标 → 滚动容器内容坐标
  Object.assign(marqueeEl.style, {
    left: (x1 - r.left + scroller.scrollLeft) + 'px',
    top: (y1 - r.top + scroller.scrollTop) + 'px',
    width: (x2 - x1) + 'px',
    height: (y2 - y1) + 'px',
  });
  // 命中检测：与已渲染卡片矩形求交（虚拟滚动下只框到已渲染项）
  const sel = marqueeBase ? new Set(marqueeBase) : new Set();
  content.querySelectorAll('[data-idx]').forEach((n) => {
    const b = n.getBoundingClientRect();
    if (b.right >= x1 && b.left <= x2 && b.bottom >= y1 && b.top <= y2) sel.add(Number(n.dataset.idx));
  });
  state.selection = sel;
  state.selected = sel.size ? sel.values().next().value : -1;
  state.selVersion++;
  applySelectionClasses();
  updateSelStatus();
});

window.addEventListener('mouseup', endMarquee);

/** 结束框选（鼠标移出窗口松开 / 失焦时也要清理） */
function endMarquee() {
  if (!marqueeStartV) return;
  if (marqueeMoved) {
    marqueeJustDragged = true;
    if (state.selected >= 0) showInfo(state.selected);
  }
  marqueeStartV = null;
  marqueeMoved = false;
  marqueeBase = null;
  if (marqueeEl) { marqueeEl.remove(); marqueeEl = null; }
}

// ─── L78/L87/L115：文件拖拽（手动发起原生 DoDragDrop） ───
// 卡片不再使用 HTML5 draggable —— 其拖拽手势会吞掉音量滑块等控件的操作，
// 且 dragstart 阶段取消也无法把本次手势还给控件。
// 改为：pointerdown 落在卡片本体（排除按钮/滑块/下拉/播放控制条等控件）后，
// 移动超过阈值才调用 start_file_drag 发起原生拖拽。
let cardDragArm = null; // { x, y, idx }
onPaneEl('content', 'pointerdown', (e) => {
  if (e.button !== 0) return;
  // L115：控件永远不触发文件拖拽
  if (e.target.closest('button, input, select, a, .card-ctrl')) return;
  const card = e.target.closest('[data-idx]');
  if (!card) return;
  cardDragArm = { x: e.clientX, y: e.clientY, idx: Number(card.dataset.idx) };
});
window.addEventListener('pointermove', (e) => {
  if (!cardDragArm) return;
  if (Math.abs(e.clientX - cardDragArm.x) < 6 && Math.abs(e.clientY - cardDragArm.y) < 6) return;
  const { idx } = cardDragArm;
  cardDragArm = null;
  if (!state.selection.has(idx)) select(idx); // 拖动未选中项 → 先单选它
  const paths = selectedPaths();
  if (!paths.length) return;
  invoke('start_file_drag', { paths }).catch((err) => setStatus(String(err), true));
});
window.addEventListener('pointerup', () => { cardDragArm = null; });
window.addEventListener('pointercancel', () => { cardDragArm = null; });

/** 路径列表加入当前编号的集锦箱（仅文件，去重） */
function collectPaths(paths) {
  let n = 0;
  for (const p of paths) {
    if (kindOf(p) === 'folder') continue;
    if (!collectionPaths.includes(p)) { collectionPaths.push(p); n++; }
  }
  if (n) { renderCollection(); saveCollectionBox(); setStatus(`已加入集锦箱 ${collectionIdx} 号 ${n} 项`); }
  else setStatus('文件已在集锦箱中');
}

/** 路径列表加入收藏夹（仅文件夹） */
function favoritePaths(paths) {
  let n = 0;
  for (const p of paths) if (kindOf(p) === 'folder' && addFavorite(p)) n++;
  if (n) setStatus(`已收藏 ${n} 个文件夹`);
}

// 拖放（外部资源管理器拖入 / 本窗口原生拖拽落回）：Tauri 拖放事件按落点统一分发
listen('tauri://drag-drop', async (e) => {
  const paths = e.payload?.paths;
  // L119 诊断日志：控制台可确认事件是否触发、坐标与路径（重启 tauri dev 后生效）
  console.log('[drag-drop]', JSON.stringify(paths), e.payload?.position);
  if (!paths?.length) return;
  const sc = window.devicePixelRatio || 1;
  const el = document.elementFromPoint(e.payload.position.x / sc, e.payload.position.y / sc);
  if (el?.closest('#collectionList, #hoverColList')) { collectPaths(paths); return; }
  if (el?.closest('#favList, #hoverFavList')) { favoritePaths(paths); return; }
  // 拖入某个分栏时，先聚焦该分栏，复制目标目录跟随落点所在栏
  const paneEl = el?.closest('[data-pane]');
  if (paneEl && document.body.classList.contains('dual-pane')) setActivePane(Number(paneEl.dataset.pane));
  if (el?.closest('#scroller') && state.currentDir) {
    try {
      const n = await invoke('copy_files_into', { srcs: paths, destDir: state.currentDir });
      if (n > 0) { setStatus(`已复制 ${n} 项到当前目录`); openDirectory(state.currentDir); }
      else setStatus('没有需要复制的项');
    } catch (err) { setStatus(String(err), true); }
  }
}).catch(() => {});

// L114：已去掉拖入时的绿边框/遮罩高亮反馈（drag-over 样式与监听一并移除）



// ═══════════════ 图片视图变换（缩放/平移/翻转/旋转，非破坏性） ═══════════════
// 只作用于预览层显示，不修改原文件；切换预览项时复位
let imgTransform = { rotate: 0, flipH: false, flipV: false, zoom: 1, tx: 0, ty: 0 };

function applyImageTransform() {
  const { rotate, flipH, flipV, zoom, tx, ty } = imgTransform;
  // translate → scale → rotate → flip：平移以像素计，缩放以 fit 后尺寸为 1
  const parts = [`translate(${Math.round(tx)}px,${Math.round(ty)}px)`];
  if (zoom !== 1) parts.push(`scale(${zoom})`);
  if (rotate) parts.push(`rotate(${rotate}deg)`);
  if (flipH) parts.push('scaleX(-1)');
  if (flipV) parts.push('scaleY(-1)');
  viewerImg.style.transform = parts.join(' ');
  const badge = $('viewerZoomBadge');
  // 缩放角标仅图片模式显示，且只在缩放操作时短暂闪现（flashZoomBadge），
  // 这里只刷新文本，不主动点亮——切图/旋转/翻转都不会让它常驻
  if (viewerCurKind !== 'image') {
    badge.classList.add('hidden');
  } else {
    badge.textContent = transformLabel();
  }
  // L233：同步竖排缩放条位置与停靠区「已缩放」态（拖动滑块时不回写，避免打架）
  const dock = $('imgDock');
  if (dock) dock.dataset.zoom = zoom > 1.01 ? '1' : '';
  const zr = $('imgZoomRange');
  if (zr && document.activeElement !== zr) zr.value = zoomToRange(zoom);
  updateMinimap();
}

function resetImageTransform() {
  imgTransform = { rotate: 0, flipH: false, flipV: false, zoom: 1, tx: 0, ty: 0 };
  applyImageTransform();
}

// 缩放 OSD：仅缩放操作时短暂闪现，停止 1.1s 后淡出；连续操作持续挂起
let zoomBadgeTimer = 0;
let zoomBadgeHideTimer = 0;
function flashZoomBadge() {
  if (viewerCurKind !== 'image') return;
  const badge = $('viewerZoomBadge');
  badge.classList.remove('opacity-0', 'hidden');
  clearTimeout(zoomBadgeTimer);
  clearTimeout(zoomBadgeHideTimer);
  zoomBadgeTimer = setTimeout(() => {
    badge.classList.add('opacity-0');
    zoomBadgeHideTimer = setTimeout(() => badge.classList.add('hidden'), 200);
  }, 1100);
}

function transformLabel() {
  const { rotate, flipH, flipV, zoom } = imgTransform;
  const parts = [];
  // L318-8：缩放百分比 = 当前显示尺寸 / 图片真实尺寸（而非相对 fit 的倍数）
  const iw = viewerImg.naturalWidth, ih = viewerImg.naturalHeight;
  const stage = $('viewerStage');
  if (iw && ih && stage) {
    const s0 = Math.min(stage.clientWidth / iw, stage.clientHeight / ih); // fit 基准缩放
    const realRatio = s0 * zoom; // 实际显示相对真实尺寸的比例
    parts.push(`${Math.round(realRatio * 100)}%`);
  } else if (zoom !== 1) {
    parts.push(`${Math.round(zoom * 100)}%`);
  }
  if (rotate) parts.push(`${rotate}°`);
  if (flipH) parts.push('水平翻转');
  if (flipV) parts.push('垂直翻转');
  return parts.join(' · ');
}

/** 图片右键的二级菜单项：旋转/翻转直接写回原图（一次解码一次编码）；
 *  「重置变换」仅复位当前视图的预览变换，不动文件 */
function imageTransformItems() {
  const apply = (ops, okTip) => () => applyImageTransformToFile(ops, okTip);
  return [
    { label: '向左旋转 90°', fn: apply(['rotate_ccw'], '已向左旋转 90° 并保存') },
    { label: '向右旋转 90°', fn: apply(['rotate_cw'], '已向右旋转 90° 并保存') },
    { label: '旋转 180°', fn: apply(['rotate_180'], '已旋转 180° 并保存') },
    { label: '水平翻转', fn: apply(['flip_h'], '已水平翻转并保存') },
    { label: '垂直翻转', fn: apply(['flip_v'], '已垂直翻转并保存') },
    { label: '重置变换', fn: () => resetImageTransform() },
  ];
}

/** 把旋转/翻转写回原图（预览器菜单与文件区卡片菜单共用）。
 *  OSD 提示：开始驻留「正在处理…」，完成/失败后替换并自动淡出。 */
async function applyImageTransformToFile(ops, okTip) {
  const idx = state.viewerIndex;
  const item = state.filtered[idx];
  if (!item || item.kind !== 'image') return;
  showTopToast('正在处理…', 0); // 驻留，完成或失败时替换
  try {
    const ret = await invoke('transform_image', { path: item.path, ops });
    if (ret?.width && ret?.height && (item.width !== ret.width || item.height !== ret.height)) {
      item.width = ret.width;
      item.height = ret.height;
      state.galleryVer++;
      const t = state.thumbCache.get(thumbKey(item.path));
      if (t) { t.w = ret.width; t.h = ret.height; }
    }
    // 前端缩略图缓存失效（Rust 端 hash 含 mtime 自动换新 key，旧缓存文件已由后端清理）
    for (const k of [...state.thumbCache.keys()]) {
      if (k === item.path || k.startsWith(item.path + '\u0000')) state.thumbCache.delete(k);
    }
    // 破 WebView 缓存：预载池当前项作废，新图强制绕缓存取回后换出（无白屏）
    imgBust = `?t=${Date.now()}`;
    const stale = viewerImgPool.get(idx);
    if (stale) { stale.src = ''; viewerImgPool.delete(idx); }
    await revealSavedImage(item, idx);
    resetImageTransform();
    showTopToast(okTip); // 约 1.2 秒自动淡出
  } catch (err) {
    showTopToast(`处理失败：${err}`, 3500);
  }
}

/** 写回后无白屏换出新图：asset 协议对 ?t= 破缓存不可靠（WebView 可能仍命中旧图），
 *  改用 fetch cache:'reload' 强制绕过缓存取回新字节 → blob URL 显示，绝对刷新。
 *  同时把 blob 图放入预载池，切换邻居再切回也显示新图。失败时抛出由调用方统一提示。 */
async function revealSavedImage(item, idx) {
  if (savedBlobUrl) { URL.revokeObjectURL(savedBlobUrl); savedBlobUrl = ''; }
  const resp = await fetch(convertFileSrc(item.path), { cache: 'reload' });
  if (!resp.ok) throw new Error(`重新加载图片失败: HTTP ${resp.status}`);
  const blob = await resp.blob();
  savedBlobUrl = URL.createObjectURL(blob);
  const im = new Image();
  im.decoding = 'async';
  im.onload = () => { if (state.viewerIndex === idx) viewerImg.src = savedBlobUrl; };
  im.src = savedBlobUrl;
  viewerImgPool.set(idx, im);
}

// ═══════════════ 自定义右键菜单（按实际区域） ═══════════════

const ctxMenu = $('ctxMenu');
const ICONS = {
  eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>',
  open: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><path d="M15 3h6v6"/><path d="M10 14L21 3"/></svg>',
  copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
  star: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01z"/></svg>',
  starYellow: '<svg viewBox="0 0 24 24" fill="#facc15" stroke="#eab308" stroke-width="1"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01z"/></svg>',
  heart: '<svg viewBox="0 0 24 24" fill="#f472b6" stroke="#ec4899" stroke-width="1"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>',
  starOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01z"/><path d="M2 2l20 20"/></svg>',
  full: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3"/></svg>',
  folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 4v6h-6"/><path d="M1 20v-6h6"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 8h.01M12 11v5"/></svg>',
  rename: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
};

/** 弹出右键菜单；items: [{label, icon, sub, danger, fn} | {label, submenu:[...]} | 'sep'] */
// 删除 / 移除类菜单项统一走警告样式（图标警告色），无需逐个手写 danger
const CTX_DANGER_RE = /删除|移除|移出|回收站|清空|取消收藏/;
const ctxDanger = (it) => !!(it.danger || CTX_DANGER_RE.test(it.label || ''));

function showCtxMenu(x, y, items) {
  hideSubmenu();
  ctxMenu.innerHTML = items.map((it, i) => it === 'sep'
    ? '<div class="ctx-sep"></div>'
    : `<div class="ctx-item${ctxDanger(it) ? ' danger' : ''}" data-ctx="${i}">${ICONS[it.icon] || ''}<span>${escapeHtml(it.label)}</span>${
        it.sub ? `<span class="ctx-sub">${escapeHtml(it.sub)}</span>` : ''
      }${it.submenu ? '<span class="ctx-sub">›</span>' : ''}</div>`
  ).join('');
  ctxMenu.classList.remove('hidden');
  // 定位：防止溢出屏幕
  const r = ctxMenu.getBoundingClientRect();
  const px = Math.min(x, window.innerWidth - r.width - 8);
  const py = Math.min(y, window.innerHeight - r.height - 8);
  ctxMenu.style.left = Math.max(4, px) + 'px';
  ctxMenu.style.top = Math.max(4, py) + 'px';
  ctxMenu.querySelectorAll('[data-ctx]').forEach((el) => {
    const it = items[Number(el.dataset.ctx)];
    if (it.submenu) {
      // 二级菜单：悬浮展开
      el.addEventListener('mouseenter', () => showSubmenu(el, it.submenu));
    } else {
      el.addEventListener('mouseenter', hideSubmenu);
      el.addEventListener('click', () => { hideCtxMenu(); it.fn?.(); });
    }
  });
}

// ─── 二级菜单 ───
const ctxSub = $('ctxSub');

function hideSubmenu() { ctxSub.classList.add('hidden'); }

function showSubmenu(anchor, items) {
  ctxSub.innerHTML = items.map((it, i) => it === 'sep'
    ? '<div class="ctx-sep"></div>'
    : `<div class="ctx-item${ctxDanger(it) ? ' danger' : ''}" data-subctx="${i}">${ICONS[it.icon] || ''}<span>${escapeHtml(it.label)}</span></div>`
  ).join('');
  ctxSub.classList.remove('hidden');
  const a = anchor.getBoundingClientRect();
  const r = ctxSub.getBoundingClientRect();
  let left = a.right - 6;
  if (left + r.width > window.innerWidth - 8) left = Math.max(4, a.left - r.width + 6);
  let top = a.top - 6;
  if (top + r.height > window.innerHeight - 8) top = Math.max(4, window.innerHeight - r.height - 8);
  ctxSub.style.left = left + 'px';
  ctxSub.style.top = top + 'px';
  ctxSub.querySelectorAll('[data-subctx]').forEach((el) => {
    el.addEventListener('click', () => {
      const it = items[Number(el.dataset.subctx)];
      hideCtxMenu();
      it?.fn?.();
    });
  });
}

function hideCtxMenu() { ctxMenu.classList.add('hidden'); hideSubmenu(); }


// 点击其它区域 / 滚动 / Esc 时关闭（ctxSub 是 ctxMenu 的兄弟元素，必须一并豁免，
// 否则 mousedown 会先隐藏子菜单，click 的 mousedown/mouseup 目标失去共同祖先，选项点击永远无效）
window.addEventListener('mousedown', (e) => {
  if (!ctxMenu.contains(e.target) && !ctxSub.contains(e.target)) hideCtxMenu();
});
window.addEventListener('blur', () => {
  hideCtxMenu();
  endMarquee();           // 鼠标移出窗口松开时不会收到 mouseup
  syncWindowSuspension(); // 窗口失焦（后台）→ 暂停列表预览
  flushProgress();
});

window.addEventListener('focus', () => syncWindowSuspension());
document.addEventListener('visibilitychange', () => {
  if (document.hidden) flushProgress(); // 最小化 / 被遮挡
  syncWindowSuspension();
});

onPaneEl('scroller', 'scroll', hideCtxMenu, { passive: true }, false);


/** 全局禁用 Web 默认右键菜单（输入框保留以支持粘贴等） */
window.addEventListener('contextmenu', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
  e.preventDefault();
});

/** 收藏一个目录（去重） */
function addFavorite(dir) {
  if (!dir || (state.cfg.favorites ?? []).includes(dir)) return false;
  state.cfg.favorites = [...(state.cfg.favorites ?? []), dir];
  renderFavorites();
  saveCfg();
  return true;
}

/** 复制文本到剪贴板（带状态提示） */
async function copyText(t, tip = '已复制') {
  try { await navigator.clipboard.writeText(t); setStatus(tip); }
  catch { setStatus('复制失败', true); }
}

// ═══════════════ 文件操作（复制 / 剪切 / 粘贴 / 删除） ═══════════════
// 删除走系统回收站（可撤销），且始终二次确认；粘贴重名自动加序号（后端处理）
let clipboard = null;   // { mode: 'copy' | 'cut', paths: string[] }
let deleteBusy = false; // DEL 长按时不重复弹确认

/** 应用内确认框（WebView 原生 confirm 行为不可靠，这里自己做） */
function askConfirm(message, okLabel = '确定') {
  return new Promise((resolve) => {
    $('confirmMsg').textContent = message;
    $('confirmOk').textContent = okLabel;
    $('confirmModal').classList.remove('hidden');
    const done = (v) => {
      $('confirmModal').classList.add('hidden');
      $('confirmOk').removeEventListener('click', onOk);
      $('confirmCancel').removeEventListener('click', onNo);
      document.removeEventListener('keydown', onKey, true);
      resolve(v);
    };
    const onOk = () => done(true);
    const onNo = () => done(false);
    const onKey = (ev) => {
      if (ev.key === 'Escape') { ev.stopPropagation(); done(false); }
      else if (ev.key === 'Enter') { ev.stopPropagation(); done(true); }
    };
    $('confirmOk').addEventListener('click', onOk);
    $('confirmCancel').addEventListener('click', onNo);
    document.addEventListener('keydown', onKey, true);
  });
}

/** 应用内输入框（替代原生 prompt，UI 与项目一致） */
function askPrompt(title, defaultValue = '') {
  return new Promise((resolve) => {
    $('promptTitle').textContent = title;
    const input = $('promptInput');
    input.value = defaultValue;
    $('promptModal').classList.remove('hidden');
    setTimeout(() => { input.focus(); input.select(); }, 50);
    const done = (v) => {
      $('promptModal').classList.add('hidden');
      $('promptOk').removeEventListener('click', onOk);
      $('promptCancel').removeEventListener('click', onNo);
      document.removeEventListener('keydown', onKey, true);
      resolve(v);
    };
    const onOk = () => done(input.value.trim());
    const onNo = () => done(null);
    const onKey = (ev) => {
      if (ev.key === 'Escape') { ev.stopPropagation(); done(null); }
      else if (ev.key === 'Enter') { ev.stopPropagation(); done(input.value.trim()); }
    };
    $('promptOk').addEventListener('click', onOk);
    $('promptCancel').addEventListener('click', onNo);
    document.addEventListener('keydown', onKey, true);
  });
}

/** 复制 / 剪切当前选择（CF_HDROP 写入系统剪贴板，可与 Windows 资源管理器互操作） */
function copySelection(cut = false) {
  const paths = selectedPaths();
  if (!paths.length) return;
  // 内部备份（IPC 失败 / 离线粘贴兜底）；权威数据以后端系统剪贴板为准
  clipboard = { mode: cut ? 'cut' : 'copy', paths };
  invoke('set_clipboard_files', { paths, cut })
    .then(() => setStatus(`${cut ? '已剪切' : '已复制'} ${paths.length} 项（可粘贴到资源管理器）`))
    .catch((e) => {
      // 后端失败：退回文本剪贴板，至少其它程序能拿到路径
      navigator.clipboard?.writeText(paths.join('\n')).catch(() => {});
      setStatus(`${cut ? '已剪切' : '已复制'} ${paths.length} 项（系统剪贴板不可用：${e}）`, true);
    });
}

/** 粘贴到目标目录（读取系统剪贴板，资源管理器复制的文件也能粘贴） */
async function pasteInto(dir) {
  // L318-5：集锦箱模式下，粘贴 = 把剪贴板文件加入当前集锦箱（文件夹取其内文件）
  if (state.collectionMode) { pasteIntoCollection(); return; }
  if (!dir) { setStatus('未选择目标目录', true); return; }
  let data = null;
  try {
    data = await invoke('get_clipboard_files');
  } catch { /* 后端不可用时退回内部剪贴板 */ }
  // 后端无数据 → 尝试应用内备份
  if (!data?.paths?.length && clipboard?.paths?.length) data = clipboard;
  if (!data?.paths?.length) { setStatus('剪贴板中没有文件', true); return; }
  const isCut = data.mode === 'cut';
  setStatus(isCut ? '移动中…' : '复制中…');
  try {
    const out = await invoke(isCut ? 'move_items' : 'copy_items', {
      paths: data.paths,
      destDir: dir,
    });
    if (isCut) clipboard = null;
    setStatus(`已${isCut ? '移动' : '复制'} ${out.length} 项`);
    await refreshCurrentDir();
    selectByPaths(out); // L126：粘贴后选中粘贴的文件/文件夹
  } catch (e) {
    setStatus(String(e), true);
  }
}

/** L318-5：集锦箱模式下粘贴——文件直接加入，文件夹则加入其内的全部媒体文件 */
async function pasteIntoCollection() {
  let data = null;
  try { data = await invoke('get_clipboard_files'); } catch { /* ignore */ }
  if (!data?.paths?.length && clipboard?.paths?.length) data = clipboard;
  if (!data?.paths?.length) { setStatus('剪贴板中没有文件', true); return; }
  const collected = [];
  let folderCount = 0;
  for (const p of data.paths) {
    const k = kindOf(p);
    if (k === 'folder') {
      folderCount++;
      try {
        const entries = await invoke('list_directory', { path: p });
        entries.forEach((it) => { if (it.kind !== 'folder') collected.push(it.path); });
      } catch { /* 单个文件夹失败不影响其他 */ }
    } else {
      collected.push(p);
    }
  }
  if (!collected.length) { setStatus('剪贴板中没有可加入的媒体文件', true); return; }
  let added = 0;
  collected.forEach((p) => { if (!collectionPaths.includes(p)) { collectionPaths.push(p); added++; } });
  saveCollectionBox();
  renderCollection();
  if (state.collectionMode) refreshCollectionMode();
  const parts = [];
  if (added) parts.push(`${added} 个文件`);
  if (folderCount) parts.push(`${folderCount} 个文件夹`);
  setStatus(`已加入 ${parts.join(' / ')} 到 ${collectionIdx} 号集锦箱`);
}

/** L126：按绝对路径列表选中（粘贴/拖入后定位新文件）；索引基于 state.filtered */
function normPathKey(p) {
  return String(p).replace(/[\\/]+/g, '\\').toLowerCase().replace(/\\+$/, '');
}
function selectByPaths(paths) {
  if (!paths?.length) return;
  const exact = new Set(paths);
  const loose = new Set(paths.map(normPathKey));
  const idxs = [];
  state.filtered.forEach((it, i) => {
    if (exact.has(it.path) || loose.has(normPathKey(it.path))) idxs.push(i);
  });
  if (!idxs.length) return;
  state.selection = new Set(idxs);
  state.selected = idxs[0];
  state.selVersion++;
  applySelectionClasses();
  updateSelStatus();
  showInfo(idxs[0]);
  content.querySelector(`[data-idx="${idxs[0]}"]`)?.scrollIntoView({ block: 'nearest' });
}

/**
 * 删除当前选择
 *   permanent=false（DEL）：移入系统回收站，无提示，可还原
 *   permanent=true （Shift+DEL）：永久删除，必须二次确认，不可恢复
 */
async function deleteSelection(permanent = false) {
  const paths = selectedPaths();
  if (!paths.length || deleteBusy) return;
  deleteBusy = true;
  try {
    if (permanent) {
      const names = paths.map((p) => p.split(/[\\/]/).pop()).slice(0, 3).join('、');
      const more = paths.length > 3 ? ` 等 ${paths.length} 项` : '';
      const ok = await askConfirm(
        `将永久删除「${names}」${more}，\n不进入回收站，删除后无法恢复。确定继续吗？`,
        '永久删除',
      );
      if (!ok) return;
    }
    const n = await invoke('delete_items', { paths, permanent });
    setStatus(permanent
      ? `已永久删除 ${n} 项`
      : `已删除 ${n} 项（移入回收站，可还原）`);
    await refreshCurrentDir();
  } catch (e) {
    setStatus(String(e), true);
  } finally {
    deleteBusy = false;
  }
}

/** 重新扫描当前目录（文件操作后刷新，筛选/排序保留） */
async function refreshCurrentDir() {
  if (!state.currentDir) return;
  const seq = ++dirChunkSeq;
  dirChunkDone = false;
  state.items = [];
  try {
    await invoke('list_directory_stream', { path: state.currentDir, deep: false, seq });
  } catch (e) {
    if (seq !== dirChunkSeq) return;
    setStatus(String(e), true);
  }
  if (seq !== dirChunkSeq) return; // 期间已切换/刷新目录：本次作废
  dirChunkDone = true;
  applyFilter(); // 内部会重置选择并重绘
}


// ─── 媒体项右键（监听 scroller：磁盘根目录内容少时 content 不铺满，空白属于 scroller） ───
onPaneEl('scroller', 'contextmenu', (e) => {
  const card = e.target.closest('[data-idx]');
  e.preventDefault();
  if (!card) {
    // 空白区域：目录操作 + 视图/筛选
    if (!state.currentDir) return;
    showCtxMenu(e.clientX, e.clientY, [
      { label: '粘贴', icon: 'copy', sub: 'Ctrl+V', fn: () => pasteInto(state.currentDir) },
      'sep',
      { label: '刷新', icon: 'refresh', sub: 'F5', fn: () => openDirectory(state.currentDir) },
      { label: '资源管理器打开', icon: 'folder', fn: () => invoke('open_media', { path: state.currentDir }).catch((err) => setStatus(String(err), true)) },
      { label: '复制当前路径', icon: 'copy', fn: () => copyText(state.currentDir, '路径已复制') },
      'sep',
      { label: '收藏当前目录', icon: 'starYellow', fn: () => addFavorite(state.currentDir) },
    ]);
    return;
  }
  const idx = Number(card.dataset.idx);
  const item = state.filtered[idx];
  if (!item) return;
  // 已在多选中的项：保留多选，右键不破坏选择
  if (!state.selection.has(idx)) select(idx);
  const dir = item.path.replace(/[\\/][^\\/]+$/, '');
  const nSel = state.selection.size;
  const multi = nSel > 1;
  const menu = [];

  if (item.kind === 'folder') {
    menu.push(
      { label: '打开', icon: 'folder', fn: () => openDirectory(item.path) },
      { label: '在新标签页打开', icon: 'folder', fn: () => openDirectory(item.path, { newTab: true }) },
    );
  } else if (item.kind === 'audio') {
    menu.push(
      { label: '播放', icon: 'eye', fn: () => openViewer(idx) },
      { label: '下一首播放', icon: 'eye', fn: () => { audioPlayNext(item.path); setStatus('已设为下一首'); } },
      { label: '添加到播放列表', icon: 'star', fn: () => {
          const n = audioEnqueue(selectedPaths());
          setStatus(n ? `已加入 ${n} 首` : '都已在播放列表中');
        } },
    );
  } else {
    menu.push({ label: '预览', icon: 'eye', sub: 'Enter', fn: () => openViewer(idx) });
    if (item.kind === 'image') {
      // 图片：二级菜单「翻转 / 旋转」（视图级，不改原文件）
      menu.push({ label: '翻转 / 旋转', icon: 'refresh', submenu: imageTransformItemsFor(idx) });
    }
  }

  menu.push(
    { label: '系统默认打开', icon: 'open', fn: () => invoke('open_media', { path: item.path }).catch((err) => setStatus(String(err), true)) },
    'sep',
    { label: multi ? `复制 ${nSel} 项` : '复制', icon: 'copy', sub: 'Ctrl+C', fn: () => copySelection(false) },
    { label: multi ? `剪切 ${nSel} 项` : '剪切', icon: 'copy', sub: 'Ctrl+X', fn: () => copySelection(true) },
    // { label: '粘贴到此处', icon: 'copy', sub: 'Ctrl+V', fn: () => pasteInto(item.kind === 'folder' ? item.path : dir) },
    // 'sep',
    { label: '重命名', icon: 'rename', fn: () => renameItem(item) },
    { label: multi ? `删除 ${nSel} 项` : '删除', icon: 'trash', sub: 'Del', fn: () => deleteSelection(false) },
    { label: multi ? `永久删除 ${nSel} 项` : '永久删除', icon: 'trash', danger: true, sub: 'Shift+Del', fn: () => deleteSelection(true) },
    'sep',
    { label: multi ? `复制 ${nSel} 个路径` : '复制文件路径', icon: 'copy', fn: () => copyText(selectedPaths().join('\n'), '路径已复制') },
    { label: '复制文件名', icon: 'copy', fn: () => copyText(item.name, '文件名已复制') },
    'sep',
    { label: '打开所在文件夹', icon: 'folder', fn: () => invoke('open_media', { path: item.kind === 'folder' ? item.path : dir }).catch((err) => setStatus(String(err), true)) },
    item.kind === 'folder'
      ? { label: '收藏该文件夹', icon: 'starYellow', fn: () => addFavorite(item.path) }
      : { label: '收藏所在文件夹', icon: 'starYellow', fn: () => addFavorite(dir) },

  );
  // L82/L335：媒体文件右键集锦箱相关项
  if (item.kind !== 'folder') {
    const paths = selectedPaths().filter((p) => kindOf(p) !== 'folder');
    const inBox = paths.length > 0 && paths.every((p) => collectionPaths.includes(p));
    // L335：集锦箱界面，「移动到/复制到集锦箱」（爱心图标）放在「移出集锦箱」之上
    if (state.collectionMode) {
      const moveSub = [], copySub = [];
      for (let b = 1; b <= 5; b++) {
        const label = b === collectionIdx ? `${b} 号（当前）` : `${b} 号`;
        moveSub.push({ label, fn: () => moveToBox(paths, b) });
        copySub.push({ label, fn: () => copyToBox(paths, b) });
      }
      menu.push('sep',
        { label: '移动到集锦箱', icon: 'heart', submenu: moveSub },
        { label: '复制到集锦箱', icon: 'heart', submenu: copySub },
      );
    }
    menu.push({
      label: inBox ? '移出集锦箱' : '加入集锦箱',
      icon: 'heart',
      fn: () => {
        if (inBox) {
          paths.forEach((p) => {
            const i = collectionPaths.indexOf(p);
            if (i >= 0) collectionPaths.splice(i, 1);
          });
        } else {
          paths.forEach((p) => { if (!collectionPaths.includes(p)) collectionPaths.push(p); });
        }
        renderCollection();
        saveCollectionBox();
        setStatus(inBox ? '已移出集锦箱' : `已加入集锦箱 ${collectionIdx} 号 ${paths.length} 项`);
        if (inBox && state.collectionMode) refreshCollectionMode(); // L88：移出后刷新但不退出模式
      },
    });
    // L63：媒体项右键末尾加「属性」
    menu.push('sep', { label: '属性', icon: 'info', fn: () => openProps(item.path, item.kind) });
  }
  // 全盘搜索结果项：在本软件内跳到文件所在目录并选中（当前目录搜索时不显示）
  if (state.searchMode === 'global') {
    menu.unshift({ label: '跳转到文件目录', icon: 'folder', fn: () => revealItemDir(item) });
  }
  showCtxMenu(e.clientX, e.clientY, menu);
});

/** 重命名单个文件/文件夹：弹出输入框 → 调用后端 rename_item */
async function renameItem(item) {
  if (!item) return;
  const name = await askPrompt('重命名为：', item.name);
  if (!name || name === item.name) return;
  invoke('rename_item', { path: item.path, newName: name })
    .then(() => { setStatus(`已重命名为「${name}」`); openDirectory(state.currentDir); })
    .catch((err) => setStatus(`重命名失败：${err}`, true));
}

/** 当前选中项的路径列表（按索引升序） */
function selectedPaths() {
  return [...state.selection].sort((a, b) => a - b)
    .map((i) => state.filtered[i]?.path)
    .filter(Boolean);
}

/** 卡片菜单里的翻转项：先打开预览，再写回原图（写回完成前 openViewer 的
 *  显示分支可能稍后执行，必须 await 它，否则会覆盖换图竞态） */
function imageTransformItemsFor(idx) {
  return imageTransformItems().map((it) => ({
    label: it.label,
    fn: async () => {
      if ($('viewer').classList.contains('hidden') || state.viewerIndex !== idx) await openViewer(idx);
      it.fn();
    },
  }));
}



// ─── 侧边栏（磁盘 / 收藏 / 目录树）右键：左侧栏与悬浮面板共用同一套菜单 ───
function sidebarContextMenu(e) {
  e.preventDefault();
  // 集锦箱文件右键（L71：交互菜单）
  const colItem = e.target.closest('[data-col]');
  if (colItem) {
    const p = colItem.dataset.col;
    const dir = p.replace(/[\\/][^\\/]+$/, '');
    showCtxMenu(e.clientX, e.clientY, [
      { label: '定位文件', icon: 'folder', fn: () => {
          state.pendingReveal = p;
          if (dir === state.currentDir) {
            const i = state.filtered.findIndex((x) => x.path === p);
            if (i >= 0) { select(i); state.pendingReveal = null; }
          } else openDirectory(dir);
        } },
      { label: '系统默认程序打开', icon: 'open', fn: () => invoke('open_media', { path: p }).catch((err) => setStatus(String(err), true)) },
      { label: '复制路径', icon: 'copy', fn: () => copyText(p, '路径已复制') },
      'sep',
      { label: '移出集锦箱', icon: 'trash', danger: true, fn: () => toggleCollect(p) },
    ]);
    return;
  }
  const fav = e.target.closest('[data-fav]');
  if (fav) {
    const p = fav.dataset.fav;
    showCtxMenu(e.clientX, e.clientY, [
      { label: '打开', icon: 'folder', fn: () => openDirectory(p) },
      { label: '在新标签页打开', icon: 'folder', fn: () => openDirectory(p, { newTab: true }) },
      'sep',
      { label: '复制路径', icon: 'copy', fn: () => copyText(p, '路径已复制') },
      { label: '在系统中打开', icon: 'open', fn: () => invoke('open_media', { path: p }).catch((err) => setStatus(String(err), true)) },
      'sep',
      { label: '移除收藏', icon: 'trash', danger: true, fn: () => {

          state.cfg.favorites = (state.cfg.favorites ?? []).filter((x) => x !== p);
          renderFavorites();
          saveCfg();
        } },
    ]);
    return;
  }
  const node = e.target.closest('.tree-node[data-path]');
  if (node) {
    const p = node.dataset.path;
    const isFav = (state.cfg.favorites ?? []).includes(p);
    showCtxMenu(e.clientX, e.clientY, [
      { label: '打开', icon: 'folder', fn: () => openDirectory(p) },
      { label: '在新标签页打开', icon: 'folder', fn: () => openDirectory(p, { newTab: true }) },
      'sep',
      isFav

        ? { label: '取消收藏', icon: 'starOff', fn: () => {
            state.cfg.favorites = (state.cfg.favorites ?? []).filter((x) => x !== p);
            renderFavorites(); saveCfg();
          } }
        : { label: '加入收藏', icon: 'starYellow', fn: () => addFavorite(p) },
      { label: '复制路径', icon: 'copy', fn: () => copyText(p, '路径已复制') },
      { label: '在系统中打开', icon: 'open', fn: () => invoke('open_media', { path: p }).catch((err) => setStatus(String(err), true)) },
    ]);
  }
}
$('sidebar').addEventListener('contextmenu', sidebarContextMenu);
// 悬浮目录树面板（含收藏 / 集锦箱 / 目录树）使用同一套右键菜单
$('hoverTreePanel')?.addEventListener('contextmenu', sidebarContextMenu);

// ─── 播放器（画廊预览内）右键 ───
$('viewer').addEventListener('contextmenu', async (e) => {
  e.preventDefault();
  // L234：右键拖拽缩放刚结束时不弹菜单（单击右键才弹）
  if (rzMoved) return;
  const item = state.filtered[state.viewerIndex];
  if (!item) return;
  const isVideo = !$('viewerVideo').classList.contains('hidden');
  const isImage = !$('viewerImg').classList.contains('hidden');
  const items = [];
  // L136-139：全屏放右键菜单顶部，状态对应「播放全屏」（与播放控件按钮同一入口）
  items.push({ label: viewerFsActive ? '退出全屏播放' : '全屏播放', icon: 'full', sub: 'Enter', fn: () => viewerFullscreenAction() }, 'sep');
  if (isVideo) {
    items.push(
      { label: $('viewerVideo').paused ? '播放' : '暂停', icon: 'eye', fn: () => toggleVideoPlay() },
      { label: '播放模式', icon: 'refresh', sub: $('videoPlayMode').title, fn: () => $('videoPlayMode').click() },
      { label: '静音切换', icon: 'copy', sub: $('viewerVideo').muted ? '已静音' : '', fn: () => $('videoMute').click() },
      'sep',
    );
  } else if (isImage) {
    // 图片：二级菜单「翻转 / 旋转」（视图级，不改原文件）
    items.push({ label: '翻转 / 旋转', icon: 'refresh', sub: transformLabel(), submenu: imageTransformItems() }, 'sep');
  }
  // L255：集锦箱加入/移出（作用于当前编号）
  const inBox = collectionPaths.includes(item.path);
  items.push(
    { label: '关闭预览', icon: 'eye', sub: 'Esc', fn: () => closeViewer() }, // L63：关闭预览移到上部
    'sep',
    { label: '系统默认程序打开', icon: 'open', fn: () => invoke('open_media', { path: item.path }).catch((err) => setStatus(String(err), true)) },
    { label: '打开所在的目录', icon: 'folder', fn: () => invoke('open_media', { path: item.path.replace(/[\\/][^\\/]+$/, '') }).catch((err) => setStatus(String(err), true)) },
    { label: '复制文件路径', icon: 'copy', fn: () => copyText(item.path, '路径已复制') },
    { label: inBox ? '移出集锦箱' : '加入集锦箱', icon: 'heart', fn: () => toggleCollectViewerItem() },
    'sep',
    { label: '删除', icon: 'trash', sub: 'Del', fn: () => deleteViewerItem(false) },
    { label: '永久删除', icon: 'trash', danger: true, sub: 'Shift+Del', fn: () => deleteViewerItem(true) },
    'sep',
    { label: '属性', icon: 'info', fn: () => openProps(item.path, item.kind) },
  );
  showCtxMenu(e.clientX, e.clientY, items);
});

// ─── L63：属性面板（帧率/分辨率/编码/码率等） ───
async function openProps(path, kind) {
  const modal = $('propsModal'), body = $('propsBody');
  modal.classList.remove('hidden');
  $('propsFileName').textContent = path.split(/[\\/]/).pop();
  body.innerHTML = '<div class="opacity-50 text-xs py-6 text-center">读取中…</div>';
  try {
    const p = await invoke('get_media_props', { path, kind });
    const rows = [
      ['文件名', p.name],
      ['路径', p.path],
      ['类型', kindLabel(p.kind)],
      ['大小', fmtSize(p.size)],
      ['修改时间', p.modified ? new Date(p.modified * 1000).toLocaleString() : ''],
    ];
    if (p.width && p.height) rows.push(['分辨率', `${p.width} × ${p.height}`]);
    if (p.duration != null) rows.push(['时长', fmtDur(p.duration)]);
    if (p.frameRate) rows.push(['帧率', `${p.frameRate} fps`]);
    if (p.videoCodec) rows.push(['视频编码', p.videoCodec]);
    if (p.audioCodec) rows.push(['音频编码', p.audioCodec]);
    // L158：bitrate 后端返回形如 "1536 kb/s" 的字符串，需解析数字（直接相除会 NaN 导致行被过滤）
    const br = p.bitrate ? parseFloat(p.bitrate) : 0;
    if (br) rows.push(['码率', `${Math.round(br)} kbps`]);
    body.innerHTML = rows.filter(([, v]) => v !== '' && v != null).map(([k, v]) =>
      `<div class="flex gap-3"><span class="w-20 shrink-0 opacity-50">${k}</span><span class="flex-1 break-all select-text">${escapeHtml(String(v))}</span></div>`
    ).join('');
  } catch (err) {
    body.innerHTML = `<div class="text-red-400 text-xs py-6 text-center">${escapeHtml(String(err))}</div>`;
  }
}
$('propsClose').addEventListener('click', () => $('propsModal').classList.add('hidden'));
$('propsBackdrop').addEventListener('click', () => $('propsModal').classList.add('hidden'));


// ─── 标题栏右键：窗口快捷操作 ───
$('titlebar').addEventListener('contextmenu', (e) => {
  e.preventDefault();
  showCtxMenu(e.clientX, e.clientY, [
    { label: '最小化', icon: 'info', fn: () => win.minimize() },
    { label: '最大化 / 还原', icon: 'info', fn: () => win.toggleMaximize() },
    'sep',
    { label: '设置', icon: 'info', fn: () => openSettings() },
    { label: '隐藏到托盘', icon: 'info', fn: () => $('btnClose').click() },
  ]);
});

// ═══════════════ 工具栏 ═══════════════
function applyViewMode() {
  applyListCols(); // 列宽模板（列表视图/表头共用）
  document.querySelectorAll('.viewBtn').forEach((b) =>
    b.classList.toggle('active', b.dataset.view === (state.cfg?.viewMode ?? 'grid')));
  applyZoomRange(); // 列表/网格/画廊各自的滑块范围
  $('zoomSlider').value = activeThumbSize(); // L80：切视图后滑块同步到该视图的缩放状态
  // 「算法」按钮仅画廊视图显示
  $('btnLayout').classList.toggle('hidden', state.cfg?.viewMode !== 'gallery');
  $('layoutPop').classList.add('hidden');
  renderVirtual();
  saveCfg();
}

document.querySelectorAll('.viewBtn').forEach((b) =>
  b.addEventListener('click', () => { state.cfg.viewMode = b.dataset.view; applyViewMode(); }));

$('btnTheme').addEventListener('click', () => {
  // 深色 ⇄ 浅色（跟随系统时切到与其相反的显式主题）
  const cur = state.cfg.theme ?? 'dark';
  const dark = cur === 'system' ? state.systemDark : cur !== 'light';
  state.cfg.theme = dark ? 'light' : 'dark';
  applyAppearance(); // L93：切换后按新主题读取各自的外观参数
  saveCfg();
});

// L318-7：画廊缩放防抖——避免小范围滑动频繁重排，80ms trailing
let galleryZoomTimer = null;
$('zoomSlider').addEventListener('input', (e) => {
  setActiveThumbSize(Number(e.target.value)); // L80：写入当前视图独立的缩放状态
  // L236：画廊模式缩放只改列宽并重排行（卡片 left/top/width 带 CSS 过渡），不重建 DOM
  if (state.cfg.viewMode === 'gallery') {
    clearTimeout(galleryZoomTimer);
    galleryZoomTimer = setTimeout(() => layoutGalleryNow(), 80);
  } else {
    renderVirtual();
  }
  saveCfg();
});

// L70/L80：Ctrl+滚轮缩放——网格 / 列表 / 画廊均生效（列表用行高步进，其余步进 20）
let wheelColTransitionT = null;
onPaneEl('scroller', 'wheel', (e) => {
  if (!(e.ctrlKey || e.metaKey)) return;
  const mode = state.cfg?.viewMode;
  if (mode !== 'grid' && mode !== 'gallery' && mode !== 'list') return;
  e.preventDefault();
  const [zmin, zmax] = activeZoomRange();
  const step = mode === 'list' ? 6 : 20;
  const cur = activeThumbSize();
  const nz = Math.min(zmax, Math.max(zmin, cur + (e.deltaY < 0 ? step : -step)));
  if (nz === cur) return;
  setActiveThumbSize(nz);
  $('zoomSlider').value = nz;
  if (mode === 'gallery') {
    const m = content.querySelector('.gallery-rows');
    if (m) {
      // 连滚期间禁用位置过渡，让卡片瞬时跳到新位置；同步给视频 geometry
      // 否则过渡期间 getBoundingClientRect 读到中间值，视频滞留 → 不同步
      m.classList.add('no-anim');
      layoutGalleryNow();
      // 缩放停止 250ms 后恢复过渡（鼠标停顿后视觉柔和）
      clearTimeout(wheelColTransitionT);
      wheelColTransitionT = setTimeout(() => m.classList.remove('no-anim'), 250);
    }
  } else {
    renderVirtual();
  }
  saveCfg();
}, { passive: false });

$('filterKind').addEventListener('change', (e) => {
  state.cfg.filterKind = e.target.value;
  applyFilter();
  saveCfg();
});

$('sortMode').addEventListener('change', (e) => {
  state.cfg.sortMode = e.target.value;
  applyFilter();
  saveCfg();
});

// ─── 列表表头：点击排序（同列再点切换升降序） ───
function applyHeaderSort(field) {
  const modes = LIST_SORT_MODES[field];
  if (!modes) return;
  const cur = listSortInfo();
  const idx = cur.field === field
    ? (cur.dir > 0 ? 1 : 0)                       // 当前升序 → 切降序；当前降序 → 切升序
    : (LIST_SORT_DESC_FIRST.has(field) ? 1 : 0);  // 首次点击：数值列默认降序
  state.cfg.sortMode = modes[idx];
  const sm = $('sortMode');
  if (sm) sm.value = state.cfg.sortMode;
  applyFilter();
  saveCfg();
}

onPaneEl('listHeader', 'click', (e) => {
  if (e.target.closest('.list-col-resizer')) return; // 拖动手柄不触发排序
  const th = e.target.closest('.list-th');
  if (th) applyHeaderSort(th.dataset.field);
});

// ─── 列表表头：拖动列宽（实时生效，松手持久化） ───
let listColDrag = null;
onPaneEl('listHeader', 'pointerdown', (e) => {
  const h = e.target.closest('.list-col-resizer');
  if (!h || e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  const th = h.closest('.list-th');
  listColDrag = {
    key: h.dataset.col,
    startX: e.clientX,
    startW: th?.getBoundingClientRect().width || listColWidth(h.dataset.col),
  };
  document.body.classList.add('list-col-resizing');
  if (h.isConnected) h.setPointerCapture?.(e.pointerId);
});
window.addEventListener('pointermove', (e) => {
  if (!listColDrag) return;
  const col = LIST_COLS.find((c) => c.key === listColDrag.key);
  const min = col?.min ?? 50;
  // 其余列按最小宽预留，保证拖动后整行不溢出
  const othersMin = visibleListCols()
    .filter((c) => c.key !== listColDrag.key)
    .reduce((s, c) => s + c.min, 0);
  const boxW = scroller?.clientWidth || 800;
  const max = Math.max(min, boxW - othersMin - 20);
  const w = Math.round(Math.min(max, Math.max(min, listColDrag.startW + e.clientX - listColDrag.startX)));
  state.cfg.listCols = { ...(state.cfg.listCols || {}), [listColDrag.key]: w };
  applyListCols();
});
function endListColDrag() {
  if (!listColDrag) return;
  listColDrag = null;
  document.body.classList.remove('list-col-resizing');
  saveCfg();
}
window.addEventListener('pointerup', endListColDrag);
window.addEventListener('pointercancel', endListColDrag);
// 双击列宽手柄：恢复该列默认宽度
onPaneEl('listHeader', 'dblclick', (e) => {
  const h = e.target.closest('.list-col-resizer');
  if (!h) return;
  const key = h.dataset.col;
  if (!state.cfg?.listCols || !(key in state.cfg.listCols)) return;
  delete state.cfg.listCols[key];
  applyListCols();
  saveCfg();
});

const searchTimers = [0, 0];

/** 清空按钮始终显示：输入框为空时仅降低不透明度 */
function syncSearchClear() {
  const btn = $('searchClear');
  const input = $('searchInput');
  if (btn && input) btn.classList.toggle('is-idle', !(input.value || '').trim());
}

/** 搜索框输入：防抖过滤 + 更新清空按钮；有内容时收起历史面板 */
onPaneEl('searchInput', 'input', (e, i) => {
  syncSearchClear();
  if (($('searchInput').value || '').trim()) hideSearchHistory();
  else showSearchHistory();
  clearTimeout(searchTimers[i]);
  searchTimers[i] = setTimeout(applyFilter, 200);
});

/** 回车立即搜索并记入历史；Esc 关闭历史面板 */
onPaneEl('searchInput', 'keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    pushSearchHistory($('searchInput').value);
    hideSearchHistory();
    applyFilter();
  } else if (e.key === 'Escape') {
    hideSearchHistory();
  }
});

// 聚焦显示历史，失焦延时关闭（留出点击时间）
onPaneEl('searchInput', 'focus', () => {
  showSearchHistory();
});
onPaneEl('searchInput', 'blur', () => {
  // 失焦（点结果、点别处）说明这次查询用过了，记入历史
  pushSearchHistory($('searchInput').value);
  setTimeout(hideSearchHistory, 160);
});

/** 清空按钮：只清空输入框内容（不动搜索历史、范围与索引） */
onPaneEl('searchClear', 'click', () => {
  $('searchInput').value = '';
  syncSearchClear();
  hideSearchHistory();
  applyFilter();
}, null, false);

/** 搜索图标：聚焦输入框并展开历史 */
onPaneEl('searchIcon', 'click', () => {
  $('searchInput').focus();
  showSearchHistory();
}, null, false);

// ─── 搜索历史 ───
function pushSearchHistory(raw) {
  const q = (raw || '').trim();
  if (!q) return;
  const prev = Array.isArray(state.cfg.searchHistory) ? state.cfg.searchHistory : [];
  const list = prev.filter((x) => x !== q);
  list.unshift(q);
  state.cfg.searchHistory = list.slice(0, 12);
  saveCfg();
}

function renderSearchHistory() {
  const box = $('searchHistory');
  if (!box) return;
  const list = Array.isArray(state.cfg?.searchHistory) ? state.cfg.searchHistory : [];
  const head = '<div class="search-history__head"><span>搜索历史</span>'
    + (list.length ? '<button class="search-history__clear" data-act="clear">清空</button>' : '')
    + '</div>';
  if (!list.length) {
    box.innerHTML = head + '<div class="search-history__empty">暂无搜索历史</div>';
    return;
  }
  box.innerHTML = head + list.map((q, i) =>
    `<div class="search-history__item" data-i="${i}">`
    + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 7.5v5l3 2"/></svg>'
    + `<span>${escapeHtml(q)}</span>`
    + `<button class="search-history__del" data-act="del" data-i="${i}" title="删除">×</button>`
    + '</div>').join('');
}

function showSearchHistory() {
  const box = $('searchHistory');
  const input = $('searchInput');
  if (!box || !input) return;
  // 只在输入框为空时弹出历史（有内容时看结果，不挡视线）
  if ((input.value || '').trim()) {
    box.hidden = true;
    return;
  }
  renderSearchHistory();
  box.hidden = false;
}

function hideSearchHistory() {
  document.querySelectorAll('.search-history').forEach((b) => { b.hidden = true; });
}

// 历史面板：点击条目 / 删除 / 清空
onPaneEl('searchHistory', 'pointerdown', (e) => {
  e.preventDefault(); // 阻止输入框失焦
  e.stopPropagation();
  const list = state.cfg.searchHistory || [];
  if (e.target.closest('[data-act="clear"]')) {
    state.cfg.searchHistory = [];
    saveCfg();
    renderSearchHistory();
    return;
  }
  const item = e.target.closest('.search-history__item');
  if (!item) return;
  const i = Number(item.dataset.i);
  if (e.target.closest('[data-act="del"]')) {
    list.splice(i, 1);
    state.cfg.searchHistory = list;
    saveCfg();
    renderSearchHistory();
    return;
  }
  const q = list[i];
  if (q) {
    pushSearchHistory(q); // 复用的词移到最前
    $('searchInput').value = q;
    syncSearchClear();
    hideSearchHistory();
    applyFilter();
  }
}, null, false);

document.addEventListener('pointerdown', (e) => {
  if (!e.target.closest('.search-wrap')) hideSearchHistory();
});

// ─── 统一的自定义下拉菜单（原生 select 弹层太丑，替换为玻璃质感） ───
let uiSelectMenu = null;

function closeUiSelect() {
  if (uiSelectMenu) {
    uiSelectMenu.remove();
    uiSelectMenu = null;
  }
}

function openUiSelect(sel) {
  if (uiSelectMenu && uiSelectMenu.__sel === sel) {
    closeUiSelect();
    return;
  }
  closeUiSelect();
  if (!sel || sel.disabled || sel.multiple) return;
  const opts = Array.from(sel.options);
  if (!opts.length) return;

  const menu = document.createElement('div');
  menu.className = 'ui-select-menu';
  menu.innerHTML = opts.map((o, i) =>
    `<button type="button" class="ui-select-item${o.value === sel.value ? ' is-active' : ''}" data-i="${i}">`
    + `${escapeHtml(o.textContent || '')}</button>`).join('');
  document.body.appendChild(menu);

  const r = sel.getBoundingClientRect();
  menu.style.minWidth = `${Math.max(150, Math.round(r.width))}px`;
  // 高度自适应：按触发控件上下可用空间决定展开方向与最大高度，避免被窗口裁切
  const MARGIN = 8, GAP = 6;
  const naturalH = menu.scrollHeight + 2; // 含上下边框
  const below = window.innerHeight - r.bottom - MARGIN - GAP;
  const above = r.top - MARGIN - GAP;
  const downward = below >= Math.min(naturalH, above);
  const avail = Math.max(96, downward ? below : above);
  const mh = Math.min(naturalH, avail);
  menu.style.maxHeight = `${Math.round(mh)}px`;
  const mw = menu.offsetWidth;
  const top = downward ? r.bottom + GAP : Math.max(MARGIN, r.top - mh - GAP);
  const left = Math.min(Math.max(8, r.left), window.innerWidth - mw - 8);
  menu.style.top = `${Math.round(top)}px`;
  menu.style.left = `${Math.round(left)}px`;
  menu.__sel = sel;
  uiSelectMenu = menu;

  menu.addEventListener('pointerdown', (e) => e.preventDefault());
  menu.addEventListener('click', (e) => {
    const b = e.target.closest('.ui-select-item');
    if (!b) return;
    const o = opts[Number(b.dataset.i)];
    if (!o) return;
    sel.value = o.value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    closeUiSelect();
  });
}

// 捕获阶段拦截：阻止原生弹层，改用自己的菜单
document.addEventListener('mousedown', (e) => {
  const sel = e.target.closest('select');
  if (sel) {
    if (sel.disabled || sel.multiple) return;
    e.preventDefault();
    e.stopPropagation();
    openUiSelect(sel);
    return;
  }
  if (uiSelectMenu && !e.target.closest('.ui-select-menu')) closeUiSelect();
}, true);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeUiSelect();
});
window.addEventListener('resize', closeUiSelect);
window.addEventListener('blur', closeUiSelect);

// ─── 搜索结果翻页（状态栏） ───
/** 当前分页状态：每页条数 / 可达总数 / 总页数 / 当前页 */
function searchPagerState() {
  const size = state.searchPageSize || Math.max(50, Math.min(1000, state.cfg?.searchPageSize || 200));
  const total = Math.min(state.searchTotal || 0, state.searchReachable ?? state.searchTotal ?? 0);
  const pages = Math.max(1, Math.ceil(total / size));
  const cur = Math.min(pages, Math.floor((state.searchOffset || 0) / size) + 1);
  return { size, total, pages, cur };
}

/** 跳到指定页（1 基）；越界自动夹到首/末页 */
function gotoSearchPageTo(page) {
  const raw = ($('searchInput').value || '').trim();
  if (!raw || state.cfg?.searchScope !== 'global' || state.searchMode !== 'global') return;
  const { size, pages, cur } = searchPagerState();
  const next = Math.min(pages, Math.max(1, Math.round(Number(page) || cur)));
  if (next === cur) return;
  state.searchOffset = (next - 1) * size;
  applyGlobalFilter(raw, state.cfg.filterKind || 'all');
  $('scroller').scrollTop = 0;
}

function gotoSearchPage(delta) {
  gotoSearchPageTo(searchPagerState().cur + delta);
}

onPaneEl('searchFirst', 'click', () => gotoSearchPageTo(1), null, false);
onPaneEl('searchPrev', 'click', () => gotoSearchPage(-1), null, false);
onPaneEl('searchNext', 'click', () => gotoSearchPage(1), null, false);
onPaneEl('searchLast', 'click', () => gotoSearchPageTo(searchPagerState().pages), null, false);
// 页码输入框：回车跳转，Esc / 失焦还原为当前页
onPaneEl('searchPageInput', 'keydown', (e) => {
  if (e.key === 'Enter') {
    gotoSearchPageTo(e.target.value);
    e.target.blur();
  } else if (e.key === 'Escape') {
    e.target.value = String(searchPagerState().cur);
    e.target.blur();
  }
}, null, false);
onPaneEl('searchPageInput', 'blur', (e) => {
  e.target.value = String(searchPagerState().cur);
}, null, false);

// 搜索范围切换：本目录 ↔ 全盘（NTFS 索引）
onPaneEl('searchScope', 'click', () => {
  setSearchScope((state.cfg?.searchScope || 'dir') === 'global' ? 'dir' : 'global');
}, null, false);

// ─── 全盘索引状态（设置页展示 + 事件推送） ───
listen('search-index', (ev) => {
  const wasReady = state.searchReady;
  state.searchStatus = ev.payload;
  state.searchReady = ev.payload.phase === 'ready';
  renderSearchIndexUI();
  // 索引刚就绪：如果当前在全盘范围且有关键词，自动补一次查询
  if (!wasReady && state.searchReady && state.cfg?.searchScope === 'global') {
    const q = ($('searchInput').value || '').trim();
    if (q) applyFilter();
  }
}).catch(() => {});

function renderSearchIndexUI() {
  const st = state.searchStatus;
  const on = !!state.cfg?.searchEnabled;
  $('setSearchEnabled')?.classList.toggle('on', on);
  $('setSearchMediaOnly')?.classList.toggle('on', state.cfg?.searchMediaOnly !== false);
  const el = $('searchIndexStats');
  if (!el) return;
  if (!st) { el.textContent = '…'; return; }
  const phase = {
    idle: '空闲', loading: '加载索引…', scanning: '全量扫描中…',
    incremental: '增量更新中…', ready: '就绪', error: '异常', disabled: '已关闭',
  }[st.phase] || st.phase;
  const mb = ((st.indexBytes || 0) / 1048576).toFixed(1);
  const vols = (st.volumes || []).map((v) => `${v.root} ${v.entries.toLocaleString()}`).join(' · ');
  el.textContent = `${phase} · ${(st.total || 0).toLocaleString()} 条 · ${mb} MB${
    vols ? ' · ' + vols : ''}${st.message ? ' · ' + st.message : ''}`;
  const p = $('searchIndexPath');
  if (p) p.textContent = st.indexPath || '—';
}

async function refreshSearchStatus() {
  try {
    state.searchStatus = await invoke('search_index_status');
    state.searchReady = state.searchStatus?.phase === 'ready';
    renderSearchIndexUI();
  } catch { /* 索引未初始化：忽略 */ }
}

$('btnBack').addEventListener('click', goBack); // 后退（历史记录）
$('btnRefresh').addEventListener('click', () => {
  // L230：穿透中刷新仍按穿透递归扫描
  openDirectory(state.currentDir, state.penetrate ? { deep: true } : {});
});
$('btnHome').addEventListener('click', () => showHomeTab()); // L342：首页按钮（接管原「选择根目录」位置与发光样式）
$('btnAddFav').addEventListener('click', () => {
  if (addFavorite(state.currentDir)) setStatus('已收藏当前目录');
});

function goUp() {
  if (!state.currentDir) return;
  // L150：磁盘根目录（如 "D:\"）再往上 = 回到首页
  if (/^[A-Za-z]:[\\/]?$/.test(state.currentDir)) { showHomeTab(); return; }
  let parent = state.currentDir.replace(/[\\/][^\\/]+[\\/]?$/, '');
  if (!parent) { showHomeTab(); return; }
  if (/^[A-Za-z]:$/.test(parent)) parent += '\\'; // "D:" → "D:\"，否则目录树定位不到磁盘根
  if (parent !== state.currentDir) openDirectory(parent);
}

// ─────────── 后退（每栏独立历史） ───────────
let historyArmed = false;

/** 记录一次目录跳转（'' 代表首页） */
function pushBackEntry(dir) {
  if (!Array.isArray(state.backStack)) state.backStack = [];
  const stack = state.backStack;
  if (stack.length && stack[stack.length - 1] === dir) return;
  stack.push(dir);
  if (stack.length > 100) stack.shift();
  updateBackBtn();
}

function updateBackBtn() {
  const btn = document.getElementById('btnBack');
  if (btn) btn.disabled = !(state.backStack && state.backStack.length);
}

async function goBack() {
  const stack = state.backStack;
  if (!stack || !stack.length) return;
  const target = stack.pop();
  updateBackBtn();
  if (!target) { showHomeTab({ fromBack: true }); return; }
  await openDirectory(target, { fromBack: true });
}


async function pickRoot() {
  try {
    const [dir, items] = await invoke('pick_and_list');
    if (historyArmed && state.currentDir) pushBackEntry(state.currentDir);
    state.rootDir = dir;
    state.currentDir = dir;
    if (state.cfg) state.cfg.lastDir = dir;
    state.items = items;
    resetSelection();
    // 写入当前标签页（尚无标签则建一个）

    if (state.tabs.length === 0) {
      state.tabs.push(dir);
      setActiveTab(state.tabs.length - 1);
    } else {
      state.tabs[state.activeTab] = dir;
    }

    renderTabs();
    renderBreadcrumb();
    applyFilter();
    saveCfg();
    revealInTree(dir);
    if ($('hoverTreePanel')?.classList.contains('ht-show')) revealInTree(dir, $('hoverTree')).catch(() => {});
  } catch (e) {
    if (!String(e).includes('未选择')) setStatus(String(e), true);
  }
}


// ═══════════════ 侧栏开关 / 沉浸模式 ═══════════════
/** 应用左侧栏显示状态 */
function applySidebarVisible() {
  const on = state.cfg?.sidebarVisible !== false;
  $('sidebar').classList.toggle('hidden', !on);
  applyHoverTreeCfg(); // 左侧栏显示时收起悬浮目录树
  renderVirtual(); // 文件区宽度变化 → 重算网格
}

$('btnSidebar').addEventListener('click', () => {
  state.cfg.sidebarVisible = !(state.cfg.sidebarVisible !== false);
  applySidebarVisible();
  saveCfg();
});

// ─── 沉浸模式：只显示文件区；顶条已移除；鼠标移到顶部才显示退出按钮；进入时提示 ESC ───
let immersiveAutoFs = false;   // 记录是否由沉浸模式自动进入全屏
let immersionIdleTimer = null;
let immersionToastTimer = null;

// ─── 沉浸模式顶部悬浮面板：进入时把 标题栏 / 标签页行 / 工具栏 移入面板，退出时还原 ───
const immersiveBars = [];   // { el, parent, before }

function mountImmersiveBars() {
  const host = $('immersiveTopHost');
  if (!host) return;
  for (const id of ['titlebar', 'paneTabRow', 'toolbar']) {
    const el = $(id);
    if (!el || el.parentElement === host) continue;
    immersiveBars.push({ el, parent: el.parentElement, before: el.nextElementSibling });
    host.appendChild(el);
  }
}

function unmountImmersiveBars() {
  // 逆序还原：工具栏先归位，标签页行的 before(工具栏) 才有效
  for (let i = immersiveBars.length - 1; i >= 0; i--) {
    const { el, parent, before } = immersiveBars[i];
    const anchor = before?.parentElement === parent ? before : null;
    parent.insertBefore(el, anchor);
  }
  immersiveBars.length = 0;
}

async function setImmersive(on) {
  document.body.classList.toggle('immersive', on);
  // 沉浸按钮：开启/退出共用，进入后点亮并切换标题
  const immBtn = $('btnImmersion');
  if (immBtn) {
    immBtn.classList.toggle('on', on);
    immBtn.title = on ? '退出沉浸模式 (Esc)' : '沉浸模式（只显示文件区）';
  }
  applyHoverTreeCfg(); // 沉浸模式视同左侧栏隐藏 → 悬浮目录树可用
  const topPanel = $('immersiveTopPanel');
  if (on) {
    mountImmersiveBars();
    // L65：已全屏时保持全屏（不翻转状态）；未全屏且设置开启才自动全屏
    if (state.cfg?.immersiveFullscreen !== false) {
      try {
        const alreadyFs = await win.isFullscreen();
        if (!alreadyFs) {
          await invoke('toggle_fullscreen', { onlyExit: false });
          immersiveAutoFs = true;
        }
      } catch { /* 忽略 */ }
    }
    topPanel?.classList.remove('itp-show');
    $('immersiveBottomPanel')?.classList.remove('ibp-show');
    syncBottomPager();
    if (immersionIdleTimer) { clearTimeout(immersionIdleTimer); immersionIdleTimer = null; }
    // 进入时顶部显示「ESC 退出沉浸模式」，1 秒后缓慢消失
    const toast = $('immersionToast');
    if (toast) {
      toast.classList.remove('hidden');
      requestAnimationFrame(() => toast.classList.add('show'));
      clearTimeout(immersionToastTimer);
      immersionToastTimer = setTimeout(() => {
        toast.classList.remove('show');
        setTimeout(() => toast.classList.add('hidden'), 600);
      }, 1000);
    }
  } else {
    topPanel?.classList.remove('itp-show');
    $('immersiveBottomPanel')?.classList.remove('ibp-show');
    unmountImmersiveBars();
    if (immersionIdleTimer) { clearTimeout(immersionIdleTimer); immersionIdleTimer = null; }
    clearTimeout(immersionToastTimer);
    const toast = $('immersionToast');
    if (toast) { toast.classList.remove('show'); toast.classList.add('hidden'); }
    // 仅退出「由沉浸模式自动进入」的全屏；用户原本的全屏状态不动
    if (immersiveAutoFs) {
      immersiveAutoFs = false;
      invoke('toggle_fullscreen', { onlyExit: true }).catch(() => {});
    }
  }
  syncFsDragBlock();
  renderVirtual(); // 文件区尺寸变化 → 重算列数/行高
  // 退出沉浸后元信息面板重新可见：重建内嵌播放器
  if (!on && state.selected >= 0) showInfo(state.selected);
}

$('btnImmersion').addEventListener('click', () =>
  setImmersive(!document.body.classList.contains('immersive')));

// L123/L318-9：工具栏自动播放开关（点亮显关键色，与设置面板状态同步；切换立即生效）
function syncAutoplayBtn() {
  $('btnAutoplay')?.classList.toggle('on', state.cfg?.videoAutoplay !== false);
}
$('btnAutoplay')?.addEventListener('click', () => {
  state.cfg.videoAutoplay = !(state.cfg.videoAutoplay !== false);
  syncAutoplayBtn();
  saveCfg();
  // L318-9：立即生效——开启时立刻启动可见视频预览，关闭时回收全部预览
  if (state.cfg.videoAutoplay !== false) scheduleAutoPreviews();
  else recycleAutoPreviews();
});
// L65：沉浸模式下鼠标移到顶部 8px 才滑出顶部功能面板，离开后缓慢收起
document.addEventListener('mousemove', (e) => {
  if (!document.body.classList.contains('immersive')) return;
  if (document.body.classList.contains('perf-mode')) return; // 表演中改由设置面板接管顶部
  const panel = $('immersiveTopPanel');
  if (!panel) return;
  // 预览器打开时不触发（面板层级低于预览器）
  if (!$('viewer')?.classList.contains('hidden')) {
    panel.classList.remove('itp-show');
    return;
  }
  if (e.clientY <= 8) {
    if (immersionIdleTimer) { clearTimeout(immersionIdleTimer); immersionIdleTimer = null; }
    panel.classList.add('itp-show');
  } else if (panel.classList.contains('itp-show') && !panel.matches(':hover') && !immersionIdleTimer) {
    // 已在倒计时则不重置：鼠标持续移动也要按时收起
    immersionIdleTimer = setTimeout(() => {
      immersionIdleTimer = null;
      if (!panel.matches(':hover')) panel.classList.remove('itp-show');
    }, 220);
  }
});

// 沉浸模式下：全盘搜索结果存在分页时，鼠标贴底 8px 滑出分页悬浮面板
let bottomPagerHideTimer = null;

/** 当前是否真的有分页可操作（全盘搜索 + 多于 1 页） */
function bottomPagerAvailable() {
  const pager = $('searchPager');
  return !!pager && !pager.hidden && searchPagerState().pages > 1;
}

/** 底部悬浮分页面板随当前分栏的分页状态同步 */
function syncBottomPager() {
  const panel = $('immersiveBottomPanel');
  if (!panel) return;
  if (!bottomPagerAvailable()) {
    panel.classList.remove('ibp-show');
    return;
  }
  const { pages, cur } = searchPagerState();
  $('ibpInfo').textContent = `全盘命中 ${state.searchTotal ?? 0} 项`;
  const inp = $('ibpInput');
  if (inp && document.activeElement !== inp) inp.value = String(cur);
  $('ibpTotal').textContent = `/ ${pages}`;
  $('ibpFirst').disabled = $('ibpPrev').disabled = cur <= 1;
  $('ibpNext').disabled = $('ibpLast').disabled = cur >= pages;
}

document.addEventListener('mousemove', (e) => {
  const panel = $('immersiveBottomPanel');
  if (!panel) return;
  const viewerOpen = !$('viewer')?.classList.contains('hidden');
  if (!document.body.classList.contains('immersive')
    || document.body.classList.contains('perf-mode')
    || viewerOpen
    || !bottomPagerAvailable()) {
    if (panel.classList.contains('ibp-show')) panel.classList.remove('ibp-show');
    if (bottomPagerHideTimer) { clearTimeout(bottomPagerHideTimer); bottomPagerHideTimer = null; }
    return;
  }
  if (e.clientY >= window.innerHeight - 8) {
    if (bottomPagerHideTimer) { clearTimeout(bottomPagerHideTimer); bottomPagerHideTimer = null; }
    panel.classList.add('ibp-show');
  } else if (panel.classList.contains('ibp-show') && !panel.matches(':hover') && !bottomPagerHideTimer) {
    // 已在倒计时则不重置：鼠标持续移动也要按时收起
    bottomPagerHideTimer = setTimeout(() => {
      bottomPagerHideTimer = null;
      if (!panel.matches(':hover')) panel.classList.remove('ibp-show');
    }, 220);
  }
});

$('ibpFirst')?.addEventListener('click', () => gotoSearchPageTo(1));
$('ibpPrev')?.addEventListener('click', () => gotoSearchPage(-1));
$('ibpNext')?.addEventListener('click', () => gotoSearchPage(1));
$('ibpLast')?.addEventListener('click', () => gotoSearchPageTo(searchPagerState().pages));
$('ibpInput')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    gotoSearchPageTo(e.target.value);
    e.target.blur();
  } else if (e.key === 'Escape') {
    e.target.value = String(searchPagerState().cur);
    e.target.blur();
  }
});
$('ibpInput')?.addEventListener('blur', (e) => {
  e.target.value = String(searchPagerState().cur);
});

// ═══════════════ 悬浮面板：目录树 / 收藏+集锦箱（左侧栏隐藏 / 沉浸模式时贴边滑出） ═══════════════
/** 是否允许触发：左侧栏隐藏或沉浸模式（预览器/设置弹窗打开时不触发） */
function hoverPanelsEligible() {
  if (document.body.classList.contains('perf-mode')) return false; // 表演中由专用设置面板接管
  if (!document.body.classList.contains('immersive') && state.cfg?.sidebarVisible !== false) return false;
  if (!$('viewer')?.classList.contains('hidden')) return false;
  if (!$('settingsModal')?.classList.contains('hidden')) return false;
  return true;
}

/** 应用显示位置 / 背景不透明度设置（设置-界面） */
function applyHoverTreeCfg() {
  const panel = $('hoverTreePanel');
  if (!panel) return;
  const side = state.cfg?.hoverTreeSide === 'right' ? 'right' : 'left';
  panel.classList.toggle('ht-left', side === 'left');
  panel.classList.toggle('ht-right', side === 'right');
  panel.style.setProperty('--ht-alpha', String(state.cfg?.hoverTreeOpacity ?? 0.72));
  panel.style.setProperty('--hp-width', `${Math.round(state.cfg?.hoverPanelWidth ?? 300)}px`);
  panel.style.setProperty('--hp-height', `${Math.round(state.cfg?.hoverPanelHeight ?? 1000)}px`);
  panel.style.setProperty('--ht-blur', `${Math.round(state.cfg?.hoverTreeBlur ?? 18)}px`);
  // 悬浮顶部栏面板：宽度（占窗口比例）/ 不透明度 / 模糊度
  const topPanel = $('immersiveTopPanel');
  if (topPanel) {
    topPanel.style.setProperty('--itp-width', `${Math.round(state.cfg?.immersiveTopWidth ?? 82)}vw`);
    topPanel.style.setProperty('--itp-height', `${Math.round(state.cfg?.immersiveTopHeight ?? 0)}px`);
    topPanel.style.setProperty('--itp-alpha', String(state.cfg?.immersiveTopOpacity ?? 0.82));
    topPanel.style.setProperty('--itp-blur', `${Math.round(state.cfg?.immersiveTopBlur ?? 18)}px`);
  }
  // 底部悬浮分页面板沿用顶部面板的玻璃参数（不透明度 / 模糊度）
  const bottomPanel = $('immersiveBottomPanel');
  if (bottomPanel) {
    bottomPanel.style.setProperty('--itp-alpha', String(state.cfg?.immersiveTopOpacity ?? 0.82));
    bottomPanel.style.setProperty('--itp-blur', `${Math.round(state.cfg?.immersiveTopBlur ?? 18)}px`);
  }
  if (!hoverPanelsEligible()) { clearHoverTreeHide(); panel.classList.remove('ht-show'); }
}

/** 面板纵向作用带（与面板居中高度对齐，上下各留 24px 容差） */
function hoverPanelBand(panel) {
  const h = panel?.offsetHeight || 480;
  const top = (window.innerHeight - h) / 2;
  return { top: top - 24, bottom: top + h + 24 };
}

/** 鼠标是否落在面板的贴边触发区（边缘 8px + 面板纵向作用带） */
function hoverPanelHit(panel, e) {
  const side = panel.classList.contains('ht-right') ? 'right' : 'left';
  const nearEdge = side === 'left' ? e.clientX <= 8 : e.clientX >= window.innerWidth - 8;
  if (!nearEdge) return false;
  const band = hoverPanelBand(panel);
  return e.clientY >= band.top && e.clientY <= band.bottom;
}

async function showHoverTree() {
  if (!hoverPanelsEligible()) return;
  const panel = $('hoverTreePanel');
  const wasHidden = !panel.classList.contains('ht-show');
  panel.classList.add('ht-show');
  if (!hoverTreeRendered) {
    hoverTreeRendered = true;
    await renderTreeInto($('hoverTree'));
    if (state.currentDir) revealInTree(state.currentDir, $('hoverTree')).catch(() => {});
  } else if (wasHidden && state.currentDir) {
    // 与左侧栏一致：每次滑出都定位到当前目录（逐级展开 + 滚动到舒适位置）
    revealInTree(state.currentDir, $('hoverTree')).catch(() => {});
  }
}

/** 清除待执行的收起定时器 */
function clearHoverTreeHide() {
  if (hoverTreeHideTimer) { clearTimeout(hoverTreeHideTimer); hoverTreeHideTimer = null; }
}

/** 延迟收起：避免鼠标从边缘移入面板的途中闪退 */
function scheduleHideHoverTree() {
  if (hoverTreeHideTimer) return; // 已在倒计时：不因鼠标继续移动而反复顺延
  hoverTreeHideTimer = setTimeout(() => {
    hoverTreeHideTimer = null;
    const panel = $('hoverTreePanel');
    if (panel && !panel.matches(':hover')) panel.classList.remove('ht-show');
  }, 220);
}

function hideHoverTree() {
  clearHoverTreeHide();
  $('hoverTreePanel')?.classList.remove('ht-show');
}

// 贴边 8px 且落在面板高度范围内 → 滑出；离开面板 → 稍后收起
document.addEventListener('mousemove', (e) => {
  const panel = $('hoverTreePanel');
  if (!panel) return;
  if (!hoverPanelsEligible()) {
    if (panel.classList.contains('ht-show') || hoverTreeHideTimer) hideHoverTree();
    return;
  }
  if (hoverPanelHit(panel, e)) {
    clearHoverTreeHide();
    showHoverTree();
  } else if (panel.classList.contains('ht-show') && !panel.matches(':hover')) {
    scheduleHideHoverTree();
  }
});

// 面板内点击：目录树 + 收藏/集锦（与左侧栏同一套逻辑）
$('hoverTreePanel').addEventListener('click', async (e) => {
  const quick = e.target.closest('#hoverQuickList .quick-item');
  if (quick) {
    hideHoverTree();
    if (quick.dataset.path) await openDirectory(quick.dataset.path);
    return;
  }
  const node = e.target.closest('#hoverTree .tree-node[data-path]');
  if (node) { await activateTreeNode(node, e); return; }
  if (e.target.closest('#hoverFavColsBtn')) { toggleFavCols(); return; }
  if (e.target.closest('#hoverFavToggle')) { toggleFavCollapsed(); return; }
  if (e.target.closest('#hoverAddFav')) {
    if (addFavorite(state.currentDir)) setStatus('已收藏当前目录');
    return;
  }
  if (e.target.closest('#hoverColToggle')) { toggleCollectionCollapsed(); return; }
  if (e.target.closest('#hoverColViewBtn')) { toggleCollectionView(); return; }
  if (e.target.closest('#hoverColModeBtn')) { toggleCollectionMode(); return; }
  const box = e.target.closest('#hoverColTabs button[data-box]');
  if (box) { await setCollectionIdx(Number(box.dataset.box)); return; }
  await handleFavCollectionClick(e);
});

// ═══════════════ 面板拖拽 ═══════════════
// 元信息按钮：面板开启时点亮
function syncInfoPanelBtn() {
  $('btnInfoPanel')?.classList.toggle('on', !$('infoPanel').classList.contains('hidden'));
}
$('btnInfoPanel').addEventListener('click', () => {
  state.cfg.infoPanelVisible = !(state.cfg.infoPanelVisible ?? true);
  $('infoPanel').classList.toggle('hidden', !state.cfg.infoPanelVisible);
  syncInfoPanelBtn();
  // 展开面板时重建内容：隐藏期间不挂载视频，避免后台播放
  if (state.cfg.infoPanelVisible && state.selected >= 0) showInfo(state.selected);
  saveCfg();
});


(function initPanelDrag() {
  let dragging = false;
  $('infoDrag').addEventListener('mousedown', (e) => { dragging = true; e.preventDefault(); });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    state.cfg.infoPanelWidth = Math.max(200, window.innerWidth - e.clientX); // 上限放开

    $('infoPanel').style.width = state.cfg.infoPanelWidth + 'px';
  });
  window.addEventListener('mouseup', () => { if (dragging) { dragging = false; saveCfg(); } });
})();

(function initSidebarDrag() {
  const bar = $('sidebar');
  let dragging = false;
  bar.addEventListener('mousemove', (e) => {
    bar.style.cursor = e.offsetX > bar.clientWidth - 4 ? 'col-resize' : '';
  });
  bar.addEventListener('mousedown', (e) => {
    if (e.offsetX > bar.clientWidth - 4) { dragging = true; e.preventDefault(); }
  });
  window.addEventListener('mousemove', (e) => {
    if (dragging) {
      state.cfg.sidebarWidth = Math.min(420, Math.max(160, e.clientX));
      bar.style.width = state.cfg.sidebarWidth + 'px';
      renderVirtual();
    }
  });
  window.addEventListener('mouseup', () => { if (dragging) { dragging = false; saveCfg(); } });
})();

// ═══════════════ 窗口控制 ═══════════════
$('btnMin').addEventListener('click', () => {
  setWindowSuspension(true); // 最小化即暂停列表预览（随后由轮询按真实状态维持）
  flushProgress();
  win.minimize();
});
$('btnMax').addEventListener('click', () => win.toggleMaximize());
$('btnClose').addEventListener('click', async () => {
  await persistGeometry();
  win.hide(); // 隐藏到托盘
});

// Tauri 窗口聚焦事件：判定"切到后台"的权威来源（DOM blur 只作补充）
win.onFocusChanged(({ payload: focused }) => {
  winFocused = focused;
  if (!focused) flushProgress();
  syncWindowSuspension();
}).catch(() => {});



async function persistGeometry() {
  try {
    const max = await win.isMaximized();
    if (max) {
      await invoke('save_window_geometry', { x: 0, y: 0, width: 1280, height: 800, maximized: true });
    } else {
      const pos = await win.outerPosition();
      const size = await win.outerSize();
      await invoke('save_window_geometry', {
        x: pos.x, y: pos.y, width: size.width, height: size.height, maximized: false,
      });
    }
  } catch { /* 忽略 */ }
}

// ═══════════════ 快捷键（本地，可配置） ═══════════════
const ACTION_NAMES = {
  openViewer: '预览器打开', viewerClose: '关闭预览',
  viewerPrev: '上一项', viewerNext: '下一项',
  goUp: '返回上级', focusSearch: '聚焦搜索',
  toggleTheme: '切换主题', togglePanel: '元信息面板',
  toggleImmersion: '沉浸模式',
  toggleAudioPanel: '音频播放器', // L237：M 呼出/收起
  toggleCardMute: '卡片静音开关', // L238：Ctrl+M
};

/** 事件是否匹配组合键字符串（"Ctrl+f" / "Escape"） */
function matchShortcut(combo, e) {
  if (!combo) return false;
  const parts = combo.split('+').map((s) => s.trim().toLowerCase());
  const key = parts.pop();
  const needCtrl = parts.includes('ctrl');
  const needAlt = parts.includes('alt');
  const needShift = parts.includes('shift');
  if (e.ctrlKey !== needCtrl || e.altKey !== needAlt) return false;
  if (e.shiftKey !== needShift) return false; // L122：无 Shift 的组合不匹配 Shift+按键（如 'd' 不匹配 Shift+D）
  const k = e.key.toLowerCase();
  return k === key || k === key.replace(/escape/, 'esc');
}

/** 触发动作 */
function runAction(action) {
  const viewerOpen = !$('viewer').classList.contains('hidden');
  switch (action) {
    // 文件夹不能进预览：跳到下一个可预览项
    case 'openViewer': if (state.selected >= 0) openViewer(state.selected); break;
    case 'viewerClose': if (viewerOpen) closeViewer(); break;
    // 上下文件只在预览层内生效，避免在文件区按 A/D 误开预览
    case 'viewerPrev': if (viewerOpen) viewerStep(-1); break;
    case 'viewerNext': if (viewerOpen) viewerStep(1); break;
    case 'goUp': goUp(); break;
    case 'focusSearch': $('searchInput').focus(); break;
    case 'toggleTheme': $('btnTheme').click(); break;
    case 'togglePanel': $('btnInfoPanel').click(); break;
    // L122：沉浸模式进入/退出（默认 Shift+D）
    case 'toggleImmersion': setImmersive(!document.body.classList.contains('immersive')); break;
    // L237：音频播放器呼出/收起
    case 'toggleAudioPanel':
      if ($('audioPanel').classList.contains('hidden')) openAudioPanel();
      else closeAudioPanel();
      break;
    // L238：全局卡片静音开关
    case 'toggleCardMute': toggleCardMute(); break;
  }
}

// [临时诊断] F8：切换一个不透明红色全屏层（z-index 99999）。
// 目的：判定"网页绘制层"与"原生视频层"的真实上下关系。
//  · 红层盖住视频 → WebView 层在视频之上，遮挡问题只出在设置面板自身的像素
//  · 视频盖住红层 → 整个 WebView 合成层实际位于视频之下，是原生挂载问题
window.addEventListener('keydown', (e) => {
  if (e.key !== 'F8') return;
  const existing = document.getElementById('__zprobe');
  if (existing) { existing.remove(); return; }
  const d = document.createElement('div');
  d.id = '__zprobe';
  d.style.cssText =
    'position:fixed;inset:0;background:red;z-index:99999;pointer-events:none;';
  document.body.appendChild(d);
});

window.addEventListener('keydown', (e) => {
  // 确认框打开时：按键交给它自己处理
  if (!$('confirmModal').classList.contains('hidden')) return;

  // 设置弹窗打开时：仅 Esc 关闭
  if (!$('settingsModal').classList.contains('hidden')) {
    if (e.key === 'Escape') closeSettings();
    return;
  }
  // 画廊表演设置面板（居中弹窗）打开时：F2 / Esc 关闭；演出中的顶部悬浮形态不拦截 Esc
  if (!$('perfModal').classList.contains('hidden') && !$('perfModal').classList.contains('perf-dock')) {
    if (e.key === 'Escape' || e.key === 'F2') { closePerfSettings(); e.preventDefault(); }
    return;
  }

  // 全局：Shift+F 切换窗口全屏（隐藏任务栏），不限预览层
  if (e.shiftKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'f') {
    toggleAppFullscreen(); e.preventDefault(); return;
  }

  // F1：进入 / 退出画廊表演；F2：表演中弹出设置面板
  if (e.key === 'F1') {
    if (perf.active) exitPerf(); else enterPerf();
    e.preventDefault(); return;
  }
  if (e.key === 'F2') {
    // F2 弹出 / 关闭设置面板（表演内外均可呼出预先配置）
    const pm = $('perfModal');
    if (pm.classList.contains('perf-dock')) {
      if (pm.classList.contains('show')) closePerfSettings();
      else showPerfDock();
    } else if (pm.classList.contains('hidden')) openPerfSettings();
    else closePerfSettings();
    e.preventDefault(); return;
  }
  // 表演中：空格暂停/继续；Tab 切换模式；数字键 1-9 直跳指定模式；Esc 由下方通用分支退出表演
  if (perf.active) {
    if (e.code === 'Space') { togglePerfPause(); e.preventDefault(); return; }
    if (e.key === 'Tab') { perfCycleMode(e.shiftKey ? -1 : 1); e.preventDefault(); return; }
    // 数字键 1-9：直跳对应模式
    const numModes = { '1': 'waterfall', '2': 'cards', '3': 'array', '4': 'slideshow', '5': 'cover', '6': 'carousel', '7': 'mosaic', '8': 'float', '9': 'tunnel' };
    if (numModes[e.key]) {
      const next = numModes[e.key];
      if (next !== perf.mode) {
        ensurePerfCfg().mode = next;
        saveCfg();
        syncPerfUI();
        startPerfMode(next);
        showTopToast('模式：' + PERF_MODE_NAMES[next]);
      }
      e.preventDefault(); return;
    }
    // 方向键 / WASD / Enter 等导航键在表演期间屏蔽（避免与视口自动滚动冲突）
    const navKeys = ['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End','PageUp','PageDown','Enter'];
    if (navKeys.includes(e.key) || 'wasd'.includes(e.key.toLowerCase())) { e.preventDefault(); return; }
  }

  // 本地可配置快捷键（L240 截屏 / L238 卡片静音需要在所有界面全局生效，提前取出）
  const ls = state.cfg?.localShortcuts ?? {};

  // L240：截屏全局可用（视频=原始帧，图片=原图，其他=窗口截图）；默认 F11，可配置
  const shotKey = state.cfg?.screenshotHotkey || 'F11';
  if (e.key === shotKey || matchShortcut(shotKey, e)) { takeScreenshot(); e.preventDefault(); return; }
  // L238：全局卡片静音/开启（默认 Ctrl+M，可配置）
  if (matchShortcut(ls.toggleCardMute || 'Ctrl+m', e)) { runAction('toggleCardMute'); e.preventDefault(); return; }

  // 音频播放界面打开时：空格播放/暂停、Esc 收起、左右切换、M（可配置）收起
  if (!$('audioPanel').classList.contains('hidden')) {
    if (e.key === 'Escape') { closeAudioPanel(); e.preventDefault(); return; }
    if (matchShortcut(ls.toggleAudioPanel || 'm', e)) { closeAudioPanel(); e.preventDefault(); return; }
    if (e.code === 'Space') { audioToggle(); e.preventDefault(); return; }
    if (e.key === 'ArrowLeft') { audioPrev(); e.preventDefault(); return; }
    if (e.key === 'ArrowRight') { audioNext(false); e.preventDefault(); return; }
    return;
  }

  if (!$('viewer').classList.contains('hidden')) {
    // 字幕设置面板打开时：Esc 先收起面板
    if (e.key === 'Escape' && !$('subtitlePanel').classList.contains('hidden')) {
      toggleSubtitlePanel(false);
      e.preventDefault();
      return;
    }
    // 预览模式：Esc / 上下文件 + 播放器控制键
    if (matchShortcut(ls.viewerClose ?? 'Escape', e)) { closeViewer(); e.preventDefault(); return; }
    // L255：Del 移入回收站；Shift+Del 永久删除（右键菜单也有入口）
    if (e.key === 'Delete') { deleteViewerItem(e.shiftKey); e.preventDefault(); return; }
    const isVideo = !$('viewerVideo').classList.contains('hidden');
    // 左右方向键：视频快退 / 快进（步长取设置）；图片仍用左右方向键切换文件
    if (isVideo && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      const step = Number(state.cfg?.videoSeekStep ?? 10);
      seekViewerBy(e.key === 'ArrowLeft' ? -step : step);
      e.preventDefault(); return;
    }
    // 可配置键 + 固定别名（方向键 / A / D）都能切上下文件
    const prevKey = matchShortcut(ls.viewerPrev ?? 'a', e) || (!isVideo && e.key === 'ArrowLeft') || e.key.toLowerCase() === 'a';
    const nextKey = matchShortcut(ls.viewerNext ?? 'd', e) || (!isVideo && e.key === 'ArrowRight') || e.key.toLowerCase() === 'd';
    if (prevKey) { viewerStep(-1); e.preventDefault(); return; }
    if (nextKey) { viewerStep(1); e.preventDefault(); return; }
    // L139：Enter 走播放全屏统一入口（场景1/2回到文件预览；场景3切换播放全屏）
    if (e.key === 'Enter') {
      const t = e.target.tagName;
      if (t !== 'INPUT' && t !== 'SELECT' && t !== 'BUTTON' && t !== 'TEXTAREA') {
        viewerFullscreenAction(); e.preventDefault();
      }
      return;
    }
    if (e.code === 'Space') { if (isVideo) toggleVideoPlay(); e.preventDefault(); return; }
    // L129/L136：F 在预览器内 = 播放全屏统一入口
    if (e.key.toLowerCase() === 'f') { viewerFullscreenAction(); e.preventDefault(); return; }
    // L237：预览器内的纯 M 仍是视频静音（Ctrl+M 已在全局作为卡片静音处理）
    if (!e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'm' && isVideo) { $('videoMute').click(); e.preventDefault(); return; }
    if (e.key.toLowerCase() === 'l' && isVideo) { $('videoPlayMode').click(); e.preventDefault(); return; } // L151：L 键改为切换播放模式
    // 上下方向键：音量增减（步长 5%），同时弹出 OSD 读数
    if (e.key === 'ArrowUp' && isVideo) {
      const cur = Number($('videoVol').value);
      const v = Math.min(100, cur + 5);
      $('videoVol').value = v;
      $('videoVol').dispatchEvent(new Event('input'));
      viewerVolumeOsd(v);
      e.preventDefault(); return;
    }
    if (e.key === 'ArrowDown' && isVideo) {
      const cur = Number($('videoVol').value);
      const v = Math.max(0, cur - 5);
      $('videoVol').value = v;
      $('videoVol').dispatchEvent(new Event('input'));
      viewerVolumeOsd(v);
      e.preventDefault(); return;
    }
    // Q / E：视频快退 / 快进，步长取设置
    const k = e.key.toLowerCase();
    if ((k === 'q' || k === 'e') && isVideo) {
      const step = Number(state.cfg?.videoSeekStep ?? 10);
      seekViewerBy(k === 'q' ? -step : step);
      e.preventDefault(); return;
    }
    return;
  }


  // 表演中：Esc 优先退出画廊表演（在沉浸模式检查之前）
  if (perf.active && e.key === 'Escape') { exitPerf(); e.preventDefault(); return; }

  // 沉浸模式：Esc 退出
  if (document.body.classList.contains('immersive') && e.key === 'Escape') {
    setImmersive(false); e.preventDefault(); return;
  }

  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') {
    if (e.key === 'Escape') e.target.blur();
    return;
  }

  // 元信息面板：空格暂停 / 播放内嵌视频（预览器、音频面板、表演模式已优先处理）
  if (e.code === 'Space' && !e.ctrlKey && !e.metaKey && !e.altKey &&
      e.target.tagName !== 'TEXTAREA' && !e.target.isContentEditable &&
      !e.target.closest?.('button')) {
    const iv = infoVideo;
    if (iv && iv.isConnected && !$('infoPanel').classList.contains('hidden')) {
      if (iv.paused) {
        iv.play().then(() => peerPlayApply(iv.dataset.src, true, iv)).catch(() => {
          if (!iv.muted) {
            iv.muted = true;
            iv.play().then(() => peerPlayApply(iv.dataset.src, true, iv)).catch(() => { /* 忽略 */ });
          }
        });
      } else {
        iv.pause();
        peerPlayApply(iv.dataset.src, false, iv);
      }
      e.preventDefault();
      return;
    }
  }

  // 常规多选键盘操作
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') { selectAll(); e.preventDefault(); return; }
  if (e.key === 'Escape') { selectNone(); return; }

  // 文件操作：Ctrl+C 复制 / Ctrl+X 剪切 / Ctrl+V 粘贴 / Del 删除
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey) {
    const k = e.key.toLowerCase();
    if (k === 'c') {
      // 元信息面板选中文字时交给浏览器复制，不触发文件复制
      const sel = window.getSelection?.();
      if (sel && !sel.isCollapsed && sel.toString().trim() &&
          document.getElementById('infoBody')?.contains(sel.anchorNode)) return;
      copySelection(false); e.preventDefault(); return;
    }
    if (k === 'x') { copySelection(true); e.preventDefault(); return; }
    if (k === 'v') { pasteInto(state.currentDir); e.preventDefault(); return; }
  }
  // DEL=回收站（无提示）；Shift+DEL=永久删除（带确认）
  if (e.key === 'Delete') { deleteSelection(e.shiftKey); e.preventDefault(); return; }
  // 重命名仅保留右键菜单入口（F2 快捷键已移除，释放给画廊表演设置面板）


  // 本地可配置快捷键优先
  for (const [action, combo] of Object.entries(ls)) {
    if (matchShortcut(combo, e)) { runAction(action); e.preventDefault(); return; }
  }
  // L125：画廊模式方向键 / WASD 只控制视口导航（平滑滚动），不切换选中文件
  if ((state.cfg?.viewMode ?? 'grid') === 'gallery') {
    const r = scroller.getBoundingClientRect();
    const step = state.cfg?.galleryScrollStep ?? 0.05; // 视口尺寸的比例（默认 5%）
    const sx = r.width * step, sy = r.height * step;
    const gKey = e.key.toLowerCase();
    let left = 0, top = 0;
    if (e.key === 'ArrowRight' || gKey === 'd') left = sx;
    else if (e.key === 'ArrowLeft' || gKey === 'a') left = -sx;
    if (e.key === 'ArrowDown' || gKey === 's') top = sy;
    else if (e.key === 'ArrowUp' || gKey === 'w') top = -sy;
    if (left !== 0 || top !== 0) {
      scroller.scrollBy({ left, top, behavior: 'smooth' });
      e.preventDefault(); return;
    }
  }
  // 固定补充：方向键导航 + F5 刷新
  switch (e.key) {
    case 'ArrowRight': moveSel(1, 0); break;
    case 'ArrowLeft': moveSel(-1, 0); break;
    case 'ArrowDown': moveSel(0, 1); break;
    case 'ArrowUp': moveSel(0, -1); break;
    case 'Home': select(0); break;

    case 'End': select(state.filtered.length - 1); break;
    case 'F5': if (state.currentDir) openDirectory(state.currentDir); break;
  }
});

function moveSel(dx, dy) {
  const n = state.filtered.length;
  if (!n) return;
  let idx = state.selected < 0 ? 0 : state.selected;
  if ((state.cfg?.viewMode ?? 'grid') === 'grid') {
    const cols = gridCols();
    idx += dy !== 0 ? dy * cols : dx;
  } else {
    idx += dx || dy;
  }
  idx = Math.max(0, Math.min(n - 1, idx));
  select(idx);
  const node = content.querySelector(`[data-idx="${idx}"]`);
  if (node) node.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

// ═══════════════ 滚动监听 ═══════════════
let rafPending = false;
let galleryPrefetchLast = 0;
onPaneEl('scroller', 'scroll', () => {
  // L37：滚动中不暂停仍在视野内的预览；
  // rAF 内仅暂停已完全离开视野的视频，停止 250ms 后对齐可见性
  if (!rafPending) {
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      // 预览器退出的窗口几何过渡中：不按中间尺寸重排，等 settle 统一处理
      if (!viewerGeoPending) renderVirtual();
      pauseOffscreenPreviews();
    });
  }
  // 连续快滑时也持续向前后建预载池（500ms 节流；函数内部自行去重/判断视图）
  const now = performance.now();
  if (now - galleryPrefetchLast > 500) {
    galleryPrefetchLast = now;
    prefetchGallerySizes();
  }
});
// resize 节流：拖动窗口边框/最大化切换会高频触发 resize，每次重建 DOM + IPC
// 会让 UI 线程忙不过来，造成卡顿。150ms trailing debounce 让动作结束后一次性同步
let resizeT = null;
let resizeRafPending = false;
window.addEventListener('resize', () => {
  // 预览器退出导致的全屏→最大化/还原过渡：抑制所有中间尺寸重排，
  // 只刷新"静默计时器"，尺寸稳定 130ms 后由 settle 做唯一一次布局+滚动恢复
  if (viewerGeoPending) {
    clearTimeout(viewerGeoQuietTimer);
    viewerGeoQuietTimer = setTimeout(finishViewerGeoSettle, 130);
    return;
  }
  // rAF 内做 DOM 重建，避免阻塞 resize 事件本身
  if (!resizeRafPending) {
    resizeRafPending = true;
    requestAnimationFrame(() => {
      resizeRafPending = false;
      renderVirtual();
      // 表演模式自适应：float 更新边界（卡位置不重置）；carousel 重算半径/卡框；
      // mosaic/split 为 CSS grid 分数布局，自动适应无需处理
      if (perf.active) perfResize();
    });
  }
  resizeT = setTimeout(() => {
    jsDiag(`resize inner=${window.innerWidth}x${window.innerHeight} scrollerClientH=${scroller.clientHeight}`);
  }, 150);
});


// ═══════════════ 设置弹窗 ═══════════════
$('btnSettings').addEventListener('click', openSettings);
$('settingsClose').addEventListener('click', closeSettings);
$('settingsBackdrop').addEventListener('click', closeSettings);

function openSettings() {
  syncSettingsUI();
  switchTab('appearance');
  $('settingsModal').classList.remove('hidden');
  refreshCacheStats();
}

function closeSettings() {
  $('settingsModal').classList.add('hidden');
  saveCfg();
}

function switchTab(id) {
  document.querySelectorAll('.settingsTab').forEach((b) =>
    b.classList.toggle('active', b.dataset.tab === id));
  document.querySelectorAll('.settingsPage').forEach((p) => {
    p.classList.toggle('hidden', p.id !== `tab-${id}`);
  });
}

document.querySelectorAll('.settingsTab').forEach((b) =>
  b.addEventListener('click', () => switchTab(b.dataset.tab)));

/** 打开弹窗时把 cfg 同步到控件（L93：外观项按当前生效主题读取） */
// 强调色快捷色点：显示颜色并同步当前选中态
function syncAccentPresets() {
  const cur = ($('setAccent').value || '').toLowerCase();
  document.querySelectorAll('#accentPresets .accentDot').forEach((dot) => {
    dot.style.background = dot.dataset.color;
    dot.classList.toggle('is-active', dot.dataset.color === cur);
  });
}

function syncSettingsUI() {
  const c = state.cfg;
  $('setOpacity').value = Math.round((eff('windowOpacity') ?? 1) * 100);
  $('setOpacityVal').textContent = Math.round((eff('windowOpacity') ?? 1) * 100) + '%';
  $('setWallpaperPath').textContent = c.wallpaperPath
    ? (c.wallpaperPath === BUILTIN_WALLPAPER ? 'wallpaper.jpg（内置默认）' : c.wallpaperPath.split(/[\\/]/).pop())
    : '未选择';
  $('setWallpaperToggle').classList.toggle('on', !!eff('wallpaperEnabled'));
  $('setWallpaperOpacity').value = Math.round((eff('wallpaperOpacity') ?? 1) * 100);
  $('setWallpaperOpacityVal').textContent = Math.round((eff('wallpaperOpacity') ?? 1) * 100) + '%';
  $('setWallSat').value = eff('wallSaturation') ?? 100; // L192
  $('setWallSatVal').textContent = (eff('wallSaturation') ?? 100) + '%';
  $('setWallBri').value = eff('wallBrightness') ?? 100;
  $('setWallBriVal').textContent = (eff('wallBrightness') ?? 100) + '%';
  $('setBlur').value = eff('backgroundBlur') ?? 0;
  $('setBlurVal').textContent = (eff('backgroundBlur') ?? 0) + 'px';
  $('setMaskColor').value = eff('maskColor') || '#0f172a';
  $('setMaskOpacity').value = Math.round((eff('maskOpacity') ?? 0) * 100);
  $('setMaskOpacityVal').textContent = Math.round((eff('maskOpacity') ?? 0) * 100) + '%';
  $('setTheme').value = c.theme ?? 'dark';
  $('setMica').classList.toggle('on', eff('micaEnabled') !== false);
  $('setAccent').value = eff('accentColor') || '#0ea5e9';
  syncAccentPresets();

  $('setCacheDir').textContent = c.cacheDir || '默认（%APPDATA%）';
  $('setCacheLimit').value = c.cacheLimitMb ?? 512;
  $('setLru').classList.toggle('on', !!c.lruEnabled);
  // 全盘搜索索引
  $('setSearchEnabled').classList.toggle('on', !!c.searchEnabled);
  $('setSearchMediaOnly').classList.toggle('on', c.searchMediaOnly !== false);
  $('setSearchDays').value = c.searchRebuildDays ?? 7;
  $('setSearchRefresh').value = c.searchRefreshMin ?? 10;
  $('setSearchPageSize').value = c.searchPageSize ?? 200;
  refreshSearchStatus();
  $('setFfmpegN').value = c.ffmpegConcurrency ?? 2;
  $('setOverscan').value = c.overscan ?? 2;
  $('setGalleryGap').value = c.galleryGap ?? 14; // L156
  $('setGalleryGapVal').textContent = (c.galleryGap ?? 14) + 'px';
  $('setGalleryLayout').value = ['justified','optimal','natural','masonry','balanced','hero'].includes(c.galleryLayout) ? c.galleryLayout : 'justified';
  $('setZoomMin').value = c.zoomMin ?? 60;
  $('setZoomMax').value = c.zoomMax ?? 240;
  applyZoomRange();
  $('setMediaOnly').classList.toggle('on', c.mediaOnly !== false); // 默认开：仅显示媒体文件
  $('setGalleryScrollStep').value = Math.round((c.galleryScrollStep ?? 0.05) * 100);
  $('setGalleryScrollStepVal').textContent = Math.round((c.galleryScrollStep ?? 0.05) * 100) + '%';
  $('setDblClick').value = c.doubleClickAction ?? 'viewer';
  $('setVideoAutoplay').classList.toggle('on', c.videoAutoplay !== false);
  $('setVideoAutoplayN').value = c.videoAutoplayLimit ?? 0;
  $('setCardPlayVisible').value = c.cardPlayVisiblePct ?? 20;
  $('setVideoWheel').classList.toggle('on', c.videoWheelSwitch !== false);
  $('setVideoSeekStep').value = c.videoSeekStep ?? 10;
  $('setScreenshotHotkey').value = c.screenshotHotkey ?? 'F11';
  $('setScreenshotDir').textContent = c.screenshotDir || '默认（项目/screenshots）';
  $('setCardVolume').value = c.cardVolume ?? 20; // L238
  $('setCardVolumeVal').textContent = Math.round(c.cardVolume ?? 20) + '%';
  $('setHideCursor').classList.toggle('on', c.autoHideCursor !== false); // L241
  $('setImmersionFs').classList.toggle('on', c.immersiveFullscreen !== false);
  $('setTreeCount').classList.toggle('on', c.treeFolderCount !== false);
  // L336：目录树系统/隐藏文件夹过滤
  $('setTreeHideSystem').classList.toggle('on', c.treeHideSystem !== false);
  $('setTreeShowHidden').classList.toggle('on', c.treeShowHidden === true);
  // 悬浮目录树：位置 / 背景不透明度
  $('setHoverTreeSide').value = c.hoverTreeSide === 'right' ? 'right' : 'left';
  const htOpacity = Math.round((c.hoverTreeOpacity ?? 0.72) * 100);
  $('setHoverTreeOpacity').value = htOpacity;
  $('setHoverTreeOpacityVal').textContent = htOpacity + '%';
  const hpWidth = Math.round(c.hoverPanelWidth ?? 300);
  $('setHoverPanelWidth').value = hpWidth;
  $('setHoverPanelWidthVal').textContent = hpWidth + 'px';
  const hpHeight = Math.round(c.hoverPanelHeight ?? 1000);
  $('setHoverPanelHeight').value = hpHeight;
  $('setHoverPanelHeightVal').textContent = hpHeight + 'px';
  const htBlur = Math.round(c.hoverTreeBlur ?? 18);
  $('setHoverTreeBlur').value = htBlur;
  $('setHoverTreeBlurVal').textContent = htBlur + 'px';
  const topWidth = Math.round(c.immersiveTopWidth ?? 82);
  $('setTopPanelWidth').value = topWidth;
  $('setTopPanelWidthVal').textContent = topWidth + '%';
  const topHeight = Math.round(c.immersiveTopHeight ?? 0);
  $('setTopPanelHeight').value = topHeight;
  $('setTopPanelHeightVal').textContent = topHeight > 0 ? topHeight + 'px' : '自动';
  const topOpacity = Math.round((c.immersiveTopOpacity ?? 0.82) * 100);
  $('setTopPanelOpacity').value = topOpacity;
  $('setTopPanelOpacityVal').textContent = topOpacity + '%';
  const topBlur = Math.round(c.immersiveTopBlur ?? 18);
  $('setTopPanelBlur').value = topBlur;
  $('setTopPanelBlurVal').textContent = topBlur + 'px';
  $('setListMeta').classList.toggle('on', c.listViewMeta !== false); // L341
  applyHoverTreeCfg();
  refreshFfmpegStatus();

  $('setHotkey').value = c.globalHotkey ?? 'Shift+S';
  renderShortcutList();
  syncSubtitleControls('setSub'); // 字幕设置 TAB
}

// ─── 外观 TAB：全部实时预览 + 节流保存（L93：外观项写入当前生效主题的覆盖） ───
$('setOpacity').addEventListener('input', (e) => {
  setEff('windowOpacity', Number(e.target.value) / 100);
  $('setOpacityVal').textContent = e.target.value + '%';
  applyAppearance();
  saveCfg();
});
$('setWallpaperPick').addEventListener('click', async () => {
  try {
    state.cfg.wallpaperPath = await invoke('pick_wallpaper'); // 壁纸路径共享
    if (!eff('wallpaperEnabled')) setEff('wallpaperEnabled', true);
    syncSettingsUI();
    applyAppearance();
    saveCfg();
  } catch (err) { if (!String(err).includes('未选择')) setStatus(String(err), true); }
});
$('setWallpaperToggle').addEventListener('click', (e) => {
  if (!state.cfg.wallpaperPath) return; // 未选壁纸时不可开
  const on = !eff('wallpaperEnabled');
  setEff('wallpaperEnabled', on);
  e.target.classList.toggle('on', on);
  applyAppearance();
  saveCfg();
});
$('setWallpaperOpacity').addEventListener('input', (e) => {
  setEff('wallpaperOpacity', Number(e.target.value) / 100);
  $('setWallpaperOpacityVal').textContent = e.target.value + '%';
  applyAppearance();
  saveCfg();
});
$('setBlur').addEventListener('input', (e) => {
  setEff('backgroundBlur', Number(e.target.value));
  $('setBlurVal').textContent = e.target.value + 'px';
  applyAppearance();
  saveCfg();
});
// L192：壁纸饱和度 / 亮度
$('setWallSat').addEventListener('input', (e) => {
  const v = Number(e.target.value);
  setEff('wallSaturation', v);
  $('setWallSatVal').textContent = v + '%';
  applyAppearance();
  saveCfg();
});
$('setWallBri').addEventListener('input', (e) => {
  const v = Number(e.target.value);
  setEff('wallBrightness', v);
  $('setWallBriVal').textContent = v + '%';
  applyAppearance();
  saveCfg();
});
$('setMaskColor').addEventListener('input', (e) => {
  setEff('maskColor', e.target.value);
  applyAppearance();
  saveCfg();
});
$('setMaskOpacity').addEventListener('input', (e) => {
  setEff('maskOpacity', Number(e.target.value) / 100);
  $('setMaskOpacityVal').textContent = e.target.value + '%';
  applyAppearance();
  saveCfg();
});
$('setTheme').addEventListener('change', (e) => {
  state.cfg.theme = e.target.value;
  applyAppearance(); // L93：切换后按新主题读取各自参数
  syncSettingsUI();  // 控件值跟随新主题刷新
  saveCfg();
});
$('setMica').addEventListener('click', (e) => {
  const on = !eff('micaEnabled');
  setEff('micaEnabled', on);
  e.target.classList.toggle('on', on);
  applyAppearance();
  saveCfg();
});
$('setAccent').addEventListener('input', (e) => {
  setEff('accentColor', e.target.value);
  syncAccentPresets();
  applyAppearance();
  saveCfg();
});
$('accentPresets').addEventListener('click', (e) => {
  const dot = e.target.closest('.accentDot');
  if (!dot) return;
  $('setAccent').value = dot.dataset.color;
  $('setAccent').dispatchEvent(new Event('input'));
});
// 缓存上限快捷档位
$('setCacheLimit').closest('.settingsRow').addEventListener('click', (e) => {
  const chip = e.target.closest('.settingsChip');
  if (!chip) return;
  $('setCacheLimit').value = chip.dataset.cache;
  $('setCacheLimit').dispatchEvent(new Event('input'));
});

// ─── L239：默认外观（深/浅两套参数 + 壁纸路径）的保存与恢复 ───
$('btnSaveAppearanceDefault').addEventListener('click', () => {
  const c = state.cfg;
  c.appearanceDefaults = {
    wallpaperPath: c.wallpaperPath ?? null,
    dark: JSON.parse(JSON.stringify(c.appearanceDark ?? {})),
    light: JSON.parse(JSON.stringify(c.appearanceLight ?? {})),
  };
  saveCfg();
  showTopToast('当前外观已存为默认（深/浅两套）');
});
$('btnRestoreAppearanceDefault').addEventListener('click', () => {
  const d = state.cfg.appearanceDefaults;
  if (!d || (d.dark == null && d.light == null)) {
    setStatus('尚未保存过默认外观', true);
    return;
  }
  if (d.wallpaperPath) state.cfg.wallpaperPath = d.wallpaperPath;
  if (d.dark) state.cfg.appearanceDark = JSON.parse(JSON.stringify(d.dark));
  if (d.light) state.cfg.appearanceLight = JSON.parse(JSON.stringify(d.light));
  saveCfg();
  applyAppearance();
  syncSettingsUI();
  showTopToast('已恢复默认外观');
});

// ─── 行为 TAB ───
/** ffmpeg 检测状态展示 */
async function refreshFfmpegStatus() {
  const el = $('ffmpegStatus');
  const manual = state.cfg?.ffmpegPath;
  el.textContent = '检测中…';
  try {
    const info = await invoke('detect_ffmpeg');
    if (info.found) {
      const ver = info.version ? info.version.replace(/^ffmpeg version /i, '').split(' ').slice(0, 2).join(' ') : '';
      el.textContent = (manual ? '手动：' : '自动：') + (info.path || '') + (ver ? `（v${ver}）` : '');
      el.classList.remove('text-red-400');
    } else {
      el.textContent = manual ? `手动路径无效：${manual}` : '未找到 ffmpeg——请安装后加入 PATH，或点击「手动指定」';
      el.classList.add('text-red-400');
    }
  } catch (e) {
    el.textContent = '检测失败: ' + e;
    el.classList.add('text-red-400');
  }
}
$('setFfmpegDetect').addEventListener('click', () => { refreshFfmpegStatus(); });
$('setFfmpegPick').addEventListener('click', async () => {
  try {
    const p = await invoke('pick_ffmpeg');
    state.cfg.ffmpegPath = p;
    saveCfg();
    refreshFfmpegStatus();
  } catch (err) { if (!String(err).includes('未选择')) setStatus(String(err), true); }
});
$('setFfmpegClear').addEventListener('click', () => {
  state.cfg.ffmpegPath = '';
  saveCfg();
  refreshFfmpegStatus();
});
$('setVideoAutoplay').addEventListener('click', (e) => {
  state.cfg.videoAutoplay = !(state.cfg.videoAutoplay !== false);
  e.target.classList.toggle('on', state.cfg.videoAutoplay);
  syncAutoplayBtn(); // L123：同步工具栏按钮点亮态
  if (state.cfg.videoAutoplay === false) {
    // 关闭开关：移除所有卡片预览视频与控制条，并释放池
    clearTimeout(autoPreviewTimer);
    content.querySelectorAll('video.auto-preview, .card-ctrl').forEach((n) => n.remove());
    clearPreviewPool();
  } else {
    scheduleAutoPreviews(); // 重新打开：立即恢复视野内预览
  }
  saveCfg();
});
$('setVideoAutoplayN').addEventListener('input', (e) => {
  state.cfg.videoAutoplayLimit = Math.max(0, Math.min(64, Number(e.target.value) || 0));
  enforceAutoPreviewLimit(); // 收紧时立即裁剪超出的预览
  scheduleAutoPreviews();   // 放宽时补充挂载
  saveCfg();
});
$('setCardPlayVisible').addEventListener('input', (e) => {
  state.cfg.cardPlayVisiblePct = Math.max(0, Math.min(100, Number(e.target.value) || 0));
  saveCfg();
  resumeVisiblePreviews(); // 阈值变化立即生效：不足比例的暂停，达标的起播
});
$('setVideoWheel').addEventListener('click', (e) => {
  state.cfg.videoWheelSwitch = !(state.cfg.videoWheelSwitch !== false);
  e.target.classList.toggle('on', state.cfg.videoWheelSwitch);
  saveCfg();
});
$('setVideoSeekStep').addEventListener('change', (e) => {
  state.cfg.videoSeekStep = Number(e.target.value);
  saveCfg();
});
$('setScreenshotHotkey').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.target.blur(); return; }
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return;
  e.preventDefault();
  let key = e.key.length === 1 ? e.key.toUpperCase() : e.key;
  const parts = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  parts.push(key);
  state.cfg.screenshotHotkey = parts.join('+');
  e.target.value = state.cfg.screenshotHotkey;
  saveCfg();
});
$('setScreenshotDirPick').addEventListener('click', async () => {
  try {
    const dir = await invoke('pick_cache_dir');
    if (dir) {
      state.cfg.screenshotDir = dir;
      $('setScreenshotDir').textContent = dir;
      saveCfg();
    }
  } catch (e) { setStatus(`选择失败：${e}`, true); }
});
// L238：画廊卡片音量（Ctrl+M 取消静音时使用该音量）
$('setCardVolume').addEventListener('input', (e) => {
  const v = Number(e.target.value);
  state.cfg.cardVolume = v;
  $('setCardVolumeVal').textContent = v + '%';
  applyCardAudioGlobal(); // 现存卡片即时跟随
  saveCfg();
});
// L241：鼠标静止自动隐藏指针
$('setHideCursor').addEventListener('click', (e) => {
  state.cfg.autoHideCursor = !(state.cfg.autoHideCursor !== false);
  e.target.classList.toggle('on', state.cfg.autoHideCursor);
  if (state.cfg.autoHideCursor) document.body.classList.remove('cursor-idle');
  saveCfg();
});
$('setImmersionFs').addEventListener('click', (e) => {
  state.cfg.immersiveFullscreen = !(state.cfg.immersiveFullscreen !== false);
  e.target.classList.toggle('on', state.cfg.immersiveFullscreen);
  saveCfg();
});
$('setTreeCount').addEventListener('click', async (e) => {
  state.cfg.treeFolderCount = !(state.cfg.treeFolderCount !== false);
  e.target.classList.toggle('on', state.cfg.treeFolderCount);
  await renderTree(); // 立即重绘目录树
  saveCfg();
});
// L336：隐藏系统文件夹 / 显示隐藏文件夹——切换后重绘树并恢复当前目录定位
$('setTreeHideSystem').addEventListener('click', async (e) => {
  state.cfg.treeHideSystem = !(state.cfg.treeHideSystem !== false);
  e.target.classList.toggle('on', state.cfg.treeHideSystem);
  await renderTree();
  if (state.currentDir) revealInTree(state.currentDir).catch(() => {});
  saveCfg();
});
$('setTreeShowHidden').addEventListener('click', async (e) => {
  state.cfg.treeShowHidden = !state.cfg.treeShowHidden;
  e.target.classList.toggle('on', state.cfg.treeShowHidden);
  await renderTree();
  if (state.currentDir) revealInTree(state.currentDir).catch(() => {});
  saveCfg();
});
// 悬浮目录树：显示在左侧 / 右侧
$('setHoverTreeSide').addEventListener('change', (e) => {
  state.cfg.hoverTreeSide = e.target.value === 'right' ? 'right' : 'left';
  applyHoverTreeCfg();
  saveCfg();
});
// 悬浮目录树：背景不透明度（实时预览）
$('setHoverTreeOpacity').addEventListener('input', (e) => {
  const v = Number(e.target.value);
  state.cfg.hoverTreeOpacity = v / 100;
  $('setHoverTreeOpacityVal').textContent = v + '%';
  applyHoverTreeCfg();
  saveCfg();
});
// 悬浮目录树面板模糊度
$('setHoverTreeBlur').addEventListener('input', (e) => {
  const v = Number(e.target.value);
  state.cfg.hoverTreeBlur = v;
  $('setHoverTreeBlurVal').textContent = v + 'px';
  applyHoverTreeCfg();
  saveCfg();
});
// 悬浮面板宽度（目录树 / 收藏 / 集锦）
$('setHoverPanelWidth').addEventListener('input', (e) => {
  const v = Number(e.target.value);
  state.cfg.hoverPanelWidth = v;
  $('setHoverPanelWidthVal').textContent = v + 'px';
  applyHoverTreeCfg();
  saveCfg();
});
// 悬浮面板高度
$('setHoverPanelHeight').addEventListener('input', (e) => {
  const v = Number(e.target.value);
  state.cfg.hoverPanelHeight = v;
  $('setHoverPanelHeightVal').textContent = v + 'px';
  applyHoverTreeCfg();
  saveCfg();
});
// 沉浸模式顶部面板宽度（占窗口比例）
$('setTopPanelWidth').addEventListener('input', (e) => {
  const v = Number(e.target.value);
  state.cfg.immersiveTopWidth = v;
  $('setTopPanelWidthVal').textContent = v + '%';
  applyHoverTreeCfg();
  saveCfg();
});
// 沉浸模式顶部面板高度（0 = 自适应内容）
$('setTopPanelHeight').addEventListener('input', (e) => {
  const v = Number(e.target.value);
  state.cfg.immersiveTopHeight = v;
  $('setTopPanelHeightVal').textContent = v > 0 ? v + 'px' : '自动';
  applyHoverTreeCfg();
  saveCfg();
});
// 悬浮顶部栏面板不透明度
$('setTopPanelOpacity').addEventListener('input', (e) => {
  const v = Number(e.target.value);
  state.cfg.immersiveTopOpacity = v / 100;
  $('setTopPanelOpacityVal').textContent = v + '%';
  applyHoverTreeCfg();
  saveCfg();
});
// 悬浮顶部栏面板模糊度
$('setTopPanelBlur').addEventListener('input', (e) => {
  const v = Number(e.target.value);
  state.cfg.immersiveTopBlur = v;
  $('setTopPanelBlurVal').textContent = v + 'px';
  applyHoverTreeCfg();
  saveCfg();
});
// L341：列表视图信息列开关——切换后立即重绘文件区
$('setListMeta').addEventListener('click', (e) => {
  state.cfg.listViewMeta = !(state.cfg.listViewMeta !== false);
  e.target.classList.toggle('on', state.cfg.listViewMeta);
  applyListCols(); // 列模板随信息列开关变化
  renderVirtual();
  saveCfg();
});
// 仅显示媒体文件：关闭后重扫当前目录，非媒体文件按资源管理器方式列出（画廊视图不受影响）
$('setMediaOnly').addEventListener('click', (e) => {
  state.cfg.mediaOnly = !(state.cfg.mediaOnly !== false);
  e.target.classList.toggle('on', state.cfg.mediaOnly);
  saveCfg();
  if (state.currentDir) openDirectory(state.currentDir);
});
$('setCacheDirPick').addEventListener('click', async () => {
  try {
    state.cfg.cacheDir = await invoke('pick_cache_dir');
    $('setCacheDir').textContent = state.cfg.cacheDir;
    saveCfg();
    refreshCacheStats();
  } catch (err) { if (!String(err).includes('未选择')) setStatus(String(err), true); }
});
$('setCacheLimit').addEventListener('input', (e) => {
  state.cfg.cacheLimitMb = Number(e.target.value) || 0;
  saveCfg();
});
$('setLru').addEventListener('click', (e) => {
  state.cfg.lruEnabled = !state.cfg.lruEnabled;
  e.target.classList.toggle('on', state.cfg.lruEnabled);
  saveCfg();
});

// ─── 全盘搜索索引设置 ───
$('setSearchEnabled').addEventListener('click', async (e) => {
  const next = !state.cfg.searchEnabled;
  state.cfg.searchEnabled = next;
  e.target.classList.toggle('on', next);
  saveCfg();
  try {
    const st = await invoke('search_index_set_enabled', { enabled: next });
    state.searchStatus = st;
    renderSearchIndexUI();
    if (next && st.phase === 'error') setStatus(st.message || '启用失败', true);
    else setStatus(next ? '全盘索引已启用，后台开始建库' : '全盘索引已关闭');
  } catch (err) {
    setStatus(String(err), true);
  }
});
$('setSearchMediaOnly').addEventListener('click', (e) => {
  state.cfg.searchMediaOnly = !(state.cfg.searchMediaOnly !== false);
  e.target.classList.toggle('on', state.cfg.searchMediaOnly);
  saveCfg();
  setStatus('过滤策略已保存，下次全量重建生效');
});
$('setSearchDays').addEventListener('input', (e) => {
  state.cfg.searchRebuildDays = Math.max(0, Math.min(365, Number(e.target.value) || 0));
  saveCfg();
});
$('setSearchRefresh').addEventListener('input', (e) => {
  state.cfg.searchRefreshMin = Math.max(0, Math.min(1440, Number(e.target.value) || 0));
  saveCfg();
});
$('setSearchPageSize').addEventListener('input', (e) => {
  state.cfg.searchPageSize = Math.max(50, Math.min(1000, Number(e.target.value) || 200));
  saveCfg();
  state.searchKey = '';
  state.searchOffset = 0;
  if (state.cfg.searchScope === 'global' && state.searchMode === 'global') applyFilter();
});
$('searchIndexUpdate').addEventListener('click', () => {
  invoke('search_index_update')
    .then(() => setStatus('已开始增量更新'))
    .catch((err) => setStatus(String(err), true));
});
$('searchIndexRebuild').addEventListener('click', () => {
  invoke('search_index_rebuild')
    .then(() => setStatus('已开始全量重建'))
    .catch((err) => setStatus(String(err), true));
});
$('searchIndexClear').addEventListener('click', async () => {
  if (!(await askConfirm('清空全盘索引？下次启用会重新扫描全部磁盘。'))) return;
  try {
    await invoke('search_index_clear');
    refreshSearchStatus();
    setStatus('索引已清空');
  } catch (err) { setStatus(String(err), true); }
});
$('searchElevate').addEventListener('click', () => {
  invoke('search_elevate_and_restart')
    .catch((err) => setStatus(String(err), true));
});
$('setFfmpegN').addEventListener('input', (e) => {
  state.cfg.ffmpegConcurrency = Math.max(1, Math.min(16, Number(e.target.value) || 2));
  saveCfg(); // 后端保存时自动应用并发
});
$('setOverscan').addEventListener('input', (e) => {
  state.cfg.overscan = Math.max(1, Math.min(20, Number(e.target.value) || 2));
  renderVirtual();
  saveCfg();
});
$('setGalleryLayout').addEventListener('change', (e) => {
  state.cfg.galleryLayout = e.target.value;
  if (state.cfg?.viewMode === 'gallery') layoutGalleryNow(); // 方案切换即时重排
  saveCfg();
});
// 缩放范围：改动后收拢当前值并即时应用到滑块与滚轮
for (const id of ['setZoomMin', 'setZoomMax']) {
  $(id).addEventListener('change', () => {
    let zmin = Math.max(40, Math.min(400, Number($('setZoomMin').value) || 60));
    let zmax = Math.max(120, Math.min(1600, Number($('setZoomMax').value) || 240));
    if (zmax <= zmin) zmax = zmin + 40;
    state.cfg.zoomMin = zmin; state.cfg.zoomMax = zmax;
    $('setZoomMin').value = zmin; $('setZoomMax').value = zmax;
    applyZoomRange();
    if (state.cfg?.viewMode === 'gallery') layoutGalleryNow(); else renderVirtual();
    saveCfg();
  });
}
// ═══ 排列算法弹出面板（画廊缩放滑块右侧「算法」按钮） ═══
const LAYOUT_ALGOS = [
  ['justified', '对齐行', '每行等高，按比例缩放正好填满整行'],
  ['optimal', '视口最优化', '动态规划断行，各行缩放贴近原始尺寸，末行一并纳入优化'],
  ['natural', '自然行', '不放大，按基准尺寸左对齐排满换行'],
  ['masonry', '瀑布流', '列宽固定，按真实比例依次填入最矮列'],
  ['balanced', '平衡瀑布流', '瀑布流基础上修正列高，各列底部更整齐'],
  ['hero', '行首大图', '行首卡片放大，其余卡片缩放适配正好填满整行'],
];
function renderLayoutPop() {
  const cur = state.cfg?.galleryLayout ?? 'justified';
  $('layoutPop').innerHTML = LAYOUT_ALGOS.map(([v, n, d]) => `
    <button data-layout="${v}" class="${v === cur ? 'cur' : ''}">
      <div class="lp-name">${n}</div><div class="lp-desc">${d}</div>
    </button>`).join('');
}
$('btnLayout').addEventListener('click', (e) => {
  e.stopPropagation();
  const pop = $('layoutPop');
  if (!pop.classList.contains('hidden')) { pop.classList.add('hidden'); return; }
  renderLayoutPop();
  pop.classList.remove('hidden');
});
$('layoutPop').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-layout]');
  if (!btn) return;
  state.cfg.galleryLayout = btn.dataset.layout;
  $('setGalleryLayout').value = btn.dataset.layout; // 设置面板同步
  layoutGalleryNow();
  saveCfg();
  $('layoutPop').classList.add('hidden');
});
document.addEventListener('click', (e) => {
  const pop = $('layoutPop');
  if (pop.classList.contains('hidden')) return;
  if (e.target.closest('#layoutPop') || e.target.closest('#btnLayout')) return;
  pop.classList.add('hidden');
});

// L156：画廊卡片间隔（默认 14px = 调整前的现状）
$('setGalleryGap').addEventListener('input', (e) => {
  const v = Math.max(4, Math.min(32, Number(e.target.value) || 14));
  state.cfg.galleryGap = v;
  $('setGalleryGapVal').textContent = v + 'px';
  applyGalleryGap();
  saveCfg();
});
$('setGalleryScrollStep').addEventListener('input', (e) => {
  const pct = Number(e.target.value) || 5;
  state.cfg.galleryScrollStep = pct / 100;
  $('setGalleryScrollStepVal').textContent = pct + '%';
  saveCfg();
});
function applyGalleryGap() {
  document.documentElement.style.setProperty('--gallery-gap', (state.cfg?.galleryGap ?? 14) + 'px');
  if (state.cfg?.viewMode === 'gallery') layoutGalleryNow(); // L236：间距变化重排
}
$('setDblClick').addEventListener('change', (e) => {
  state.cfg.doubleClickAction = e.target.value;
  saveCfg();
});
$('setCacheClear').addEventListener('click', async () => {
  try {
    await invoke('clear_thumbnail_cache');
    state.thumbCache.clear(); // 内存缓存同步失效
    state.thumbFailed.clear();

    invalidateRender();       // 缩略图已失效：强制重建（渲染签名无法感知缓存变化）
    renderVirtual();
    refreshCacheStats();
  } catch (err) { setStatus(String(err), true); }
});

async function refreshCacheStats() {
  try {
    const s = await invoke('get_cache_stats');
    $('cacheStats').textContent = `${s.fileCount} 个文件 · ${fmtSize(s.totalBytes)}`;
  } catch {
    $('cacheStats').textContent = '统计失败';
  }
}

// ─── 快捷键 TAB ───
// 全局热键捕获输入框
$('setHotkey').addEventListener('keydown', (e) => {
  e.preventDefault();
  if (e.key === 'Escape') { e.target.blur(); return; }
  const parts = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  let key = e.key;
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(key)) return; // 只按修饰键不生效
  key = key.length === 1 ? key.toUpperCase() : key;
  state.cfg.globalHotkey = [...parts, key].join('+');
  e.target.value = state.cfg.globalHotkey;
  saveCfg(); // 保存时后端自动重注册热键
});

// 本地快捷键列表
function renderShortcutList() {
  const ls = state.cfg.localShortcuts ?? {};
  $('shortcutList').innerHTML = Object.entries(ACTION_NAMES).map(([action, label]) => `
    <div class="shortcutRow">
      <span>${label}</span>
      <input class="settingsInput w-40 text-center" readonly data-scaction="${action}"
             placeholder="点击后按键" value="${escapeAttr(ls[action] || '')}">
    </div>`).join('');
  // 捕获逻辑
  $('shortcutList').querySelectorAll('input[data-scaction]').forEach((inp) => {
    inp.addEventListener('keydown', (e) => {
      e.preventDefault();
      if (e.key === 'Escape') { e.target.blur(); return; }
      const parts = [];
      if (e.ctrlKey) parts.push('Ctrl');
      if (e.altKey) parts.push('Alt');
      if (e.shiftKey) parts.push('Shift');
      if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return;
      let key = e.key;
      key = key.length === 1 ? key.toLowerCase() : key;
      const combo = [...parts, key].join('+');
      state.cfg.localShortcuts[inp.dataset.scaction] = combo;
      // 避免与其它动作冲突：同组合键的动作清空
      for (const [a, v] of Object.entries(state.cfg.localShortcuts)) {
        if (a !== inp.dataset.scaction && v === combo) state.cfg.localShortcuts[a] = '';
      }
      renderShortcutList();
      saveCfg();
    });
  });
}

// ─── 关于 TAB ───
$('btnCheckUpdate').addEventListener('click', () => {
  $('aboutMsg').textContent = `当前版本 v${APP_VERSION}，已是最新版本。`;
});
$('btnResetAll').addEventListener('click', async () => {
  if (!confirm('确定要重置全部设置吗？收藏、外观、快捷键等都将恢复默认。')) return;
  try {
    await invoke('reset_config');
    location.reload(); // 重新加载即读取默认配置
  } catch (err) { setStatus(String(err), true); }
});

// ═══════════════ 配置持久化（节流） ═══════════════
let saveTimer;
function saveCfg() {
  persistDualSoon(); // 分栏记忆（视图模式/目录/标签页）随配置一起节流落盘
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    if (!state.cfg) return;
    try {
      await invoke('save_config', { cfg: state.cfg });
    } catch (e) {
      // 热键注册失败等：提示但不清空配置
      if (String(e).includes('HotKey')) setStatus('热键注册失败（可能被占用）', true);
    }
  }, 600);
}

// ═══════════════ 工具函数 ═══════════════
function setStatus(msg, isErr = false) {
  const el = $('statusText');
  el.textContent = msg || '';
  el.classList.toggle('text-red-400', isErr);
}

/** 顶部短暂文字提示（截图等操作后显示，约 1.2 秒后淡出） */
let topToastTimer = null;
function showTopToast(msg, duration = 1200) {
  // 预览器打开时显示在预览器内部顶部，否则显示在主窗口顶部；duration<=0 驻留不自动消失
  const el = !$('viewer').classList.contains('hidden') ? $('viewerToast') : $('topToast');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
  el.style.opacity = '1';
  if (topToastTimer) clearTimeout(topToastTimer);
  if (duration > 0) {
    topToastTimer = setTimeout(() => {
      el.style.opacity = '0';
      setTimeout(() => el.classList.add('hidden'), 300);
    }, duration);
  }
}

function kindIcon(kind) {
  const svg = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">${d}</svg>`;
  if (kind === 'folder') return svg('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>');
  if (kind === 'image') return svg('<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="M21 15l-5-5-9 9"/>');
  if (kind === 'video') return svg('<polygon points="6 3 20 12 6 21 6 3"/>');
  if (kind === 'other') return svg('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>');
  return svg('<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>');
}

/** 前端扩展名 → 媒体大类（集锦箱图标用；与 Rust utils.rs 保持一致） */
function kindOf(path) {
  const ext = (path.split('.').pop() || '').toLowerCase();
  if (['jpg','jpeg','png','webp','avif','gif','bmp','tiff','tif','heic'].includes(ext)) return 'image';
  if (['mp4','mov','mkv','webm','avi','ts','rm','rmvb'].includes(ext)) return 'video';
  if (['mp3','wav','flac','aac','ogg','m4a'].includes(ext)) return 'audio';
  return 'folder';
}

function kindLabel(kind) {
  return { folder: '文件夹', image: '图片', video: '视频', audio: '音频', other: '文件' }[kind] ?? '文件';
}


function fmtSize(bytes) {
  if (!bytes) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let v = bytes, i = 0;
  while (v >= 1024 && i < 3) { v /= 1024; i++; }
  return i === 0 ? `${v} B` : `${v.toFixed(1)} ${u[i]}`;
}

function fmtDur(sec) {
  if (!sec) return '';
  const s = Math.round(sec);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${m}:${String(ss).padStart(2, '0')}`;
}

// L341：列表视图「修改时间」列（Unix 秒 → YYYY-MM-DD HH:mm）
function fmtDate(sec) {
  if (!sec) return '';
  const d = new Date(sec * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escapeAttr(s) { return escapeHtml(s); }
function cssEscape(s) { return (window.CSS && CSS.escape) ? CSS.escape(s) : s.replace(/["\\]/g, '\\$&'); }

// ═══════════════ 画廊表演（F1 进出 / F2 设置面板 / 空格暂停 / Esc 退出） ═══════════════
// 三个模式：waterfall 瀑布流自动滚动 | cards 卡片动画视口定格快切 | array 随机阵列视口快切跳动
const perf = {
  active: false,
  paused: false,
  mode: 'waterfall',
  rafId: 0,            // 瀑布流 rAF
  lastTs: 0,           // rAF 时间戳（算 dt）
  dir: 1,              // 瀑布流当前方向（回弹翻转）
  scrollAccum: 0,      // 亚像素滚动累积（低速时每帧不足 1px 也不会卡死）
  dwellUntil: 0,       // 触底停留截止时间戳
  timer: 0,            // 卡片动画 / 随机阵列 interval
  deck: [],            // 卡片动画洗牌后的本轮牌堆（索引）
  deckPos: 0,          // 牌堆游标
  activatedImmersive: false, // 表演带入的沉浸模式（退出时仅还原自己开启的）
};

function perfCfg() {
  return state.cfg?.galleryPerf ?? {
    mode: 'waterfall', waterfallSpeed: 120, waterfallDirection: 'down',
    waterfallBottom: 'bounce', waterfallDwell: 1, waterfallScrollMode: 'smooth',
    cardsCount: 0, cardsInterval: 2, cardsNoRepeat: true, cardsFade: 450,
    cardsAnim: 'zoomIn', cardsSync: true, cardsSyncMin: 0, cardsSyncMax: 2000,
    cardsRandomFx: false, cardsRandomCount: false, cardsCountMin: 3, cardsCountMax: 12,
    cardsRandom: false, cardsFit: 'full',
    arrayInterval: 2, arrayAnim: 'zoomIn', arrayRandomFx: false,
    slideCount: 0, slideInterval: 5, slideDuration: 0.9,
    slideEffect: 'kenburns', slideRandomFx: true, slideIncludeVideo: false,
    slideRandom: false,
    coverInterval: 2.5, coverEffect: 'zoom', coverRandomFx: false, coverSideCount: 3,
    coverRandom: false,
    // 模式6 3D 圆筒
    carouselSpin: 'step', carouselInterval: 6, carouselSpeed: 8,
    carouselVisible: 2, carouselWidth: 46, carouselRandomStart: false,
    carouselShape: 'cylinder', carouselSolid: 'cube', // 多面体形态的立体形状
    carouselPolySize: 27, // 多面体大小：最大面距 R 占视口短边的百分比（12-45）
    carouselPolyInterval: 6, // 多面体步进：每面切换间隔（秒，0.5-60）
    // 模式7 活拼贴墙
    mosaicCols: 4, mosaicRows: 3, mosaicInterval: 8, mosaicJitter: true,
    mosaicAnim: 'fade', mosaicVideoCount: 6, mosaicWave: false,
    mosaicWaveInterval: 60, mosaicGap: 8,
    mosaicFocus: 'off', mosaicFocusInterval: 10, // 景深聚焦：off|random|timer
    // 模式8 漂浮粒子流
    floatCount: 12, floatSpeed: 1, floatSpin: 8, floatDepth: true,
    floatVideos: 6, floatSwap: 'wrap', floatInterval: 10,
    // 模式9 时空隧道（默认值 = 用户当前调校参数固化，2026-10-13）
    tunnelShape: 'hex', tunnelSpeed: 0.6, tunnelCount: 30,
    tunnelVideos: 6, tunnelStart: 30, // 起播点：进入距近端深度百分比才播
    tunnelCoreVideos: 2, // 主轴同时播放视频卡张数（只播最前面几张，后面的不占性能）
    tunnelWallVideos: 2, // 氛围卡同时播放视频卡上限
    tunnelCoreN: 6, tunnelCoreSize: 18, tunnelCoreGap: 1.1, tunnelCoreDrift: 6,
    tunnelVpx: 4, tunnelVpy: -1, tunnelStars: true,
    tunnelNearZ: 860, tunnelFarZ: 4550, // 近端穿出/远端进入平面（Z 消失点两翼）
    tunnelDof: 6, tunnelGlow: 600, // 景深量 / 消失点辉光范围
    tunnelNeon: true, tunnelNeonEnter: 73, // 霓虹总开关 / 进入时机%（主轴卡生命线位置）
    tunnelNeonWidth: 1, tunnelNeonGlowAmt: 84, // 霓虹线条粗细px（0=无描边）/ 辉光强度%（0=无辉光）
    tunnelWallBright: 100, // 氛围卡片亮度%（30-150，发光卡不受影响恒为正常亮度）
    tunnelWallOpacity: 20, tunnelRandOpacity: 100, tunnelRandOpaque: 34, // 透明度%(0-100)/随机透明概率%/随机不透明概率%
    tunnelNeonRate: 100, // 氛围卡霓虹概率%（独立随机抽奖）
    tunnelSpin: 8, tunnelGlowRate: 59, tunnelGlitchRate: 0, // 宇宙自转漂移 / 发光与失真概率
    tunnelSub: { hex: { speed: 0.6 }, spaced: { count: 30 } }, // 子模式独立参数 {spaced/round/quad/hex/dodec/space: {speed,count,videos,start}}
    // 模式6 3D 圆筒：同时播放视频数上限（默认 6，最大 30）
    perfVidLimit: 6,
    mute: true,
  };
}

/** 画廊表演的媒体池：排除文件夹/音频（无画面） */
function perfMedia() {
  return state.filtered.filter((it) => it.kind === 'image' || it.kind === 'video');
}
/** 幻灯片素材池：图片与视频均参与（视频直接播放） */
function perfSlideMedia() {
  return perfMedia();
}

/** 高质量图源：图片直接用原文件（清晰），视频走播放池直接播放 */
function perfFullSrc(item) {
  if (item.kind === 'image') return convertFileSrc(item.path);
  return '';
}
const PERF_VIDEO_THUMB = 1280;

// ─── 表演图片预加载队列：path -> Image 对象，已加载的进内存，展示时零闪烁 ───
const perfImgPool = new Map();
const PERF_IMG_MAX = 24; // 预加载图片上限（防内存膨胀）
function perfPreloadImage(path) {
  if (perfImgPool.has(path)) return;
  const im = new Image();
  im.decoding = 'async';
  im.src = convertFileSrc(path);
  perfImgPool.set(path, im);
  if (perfImgPool.size > PERF_IMG_MAX) {
    const first = perfImgPool.keys().next().value;
    perfImgPool.delete(first);
  }
}
/** 从预加载池取图；命中则直接复用 Image 对象（已缓存），未命中则创建并返回 */
function perfTakeImage(path) {
  return perfImgPool.get(path) || null;
}
/** 预加载一组媒体路径（图片才走 img 预载；视频走 perfEnsureVideo 池） */
function perfPreloadMedia(items) {
  for (const it of items) {
    if (!it) continue;
    if (it.kind === 'image') perfPreloadImage(it.path);
    else if (it.kind === 'video') perfEnsureVideo(it.path).catch(() => {});
  }
}

/**
 * 随机图片队列：维护一个不断补充的随机媒体队列。
 * 队列中的媒体都已预加载（图片进 perfImgPool，视频进 perfVidPool），
 * 调用方取出即播，完全无加载延迟。
 * - queueRef: 挂在 perf 对象上的字段名（每个模式独立队列）
 * - list: 完整媒体池
 * - n: 本次取几张
 */
function perfRandomQueue(queueRef, list, n) {
  if (!list.length) return [];
  if (!perf[queueRef]) perf[queueRef] = [];
  const q = perf[queueRef];
  // 队列水位低：补充一批新的随机媒体（不重复最近 5 张避免连续重复）
  while (q.length < n + 4) {
    const recent = new Set(q.slice(-5).map((x) => x.path));
    const avail = list.filter((it) => !recent.has(it.path));
    if (!avail.length) break;
    const pick = avail[Math.floor(Math.random() * avail.length)];
    q.push(pick);
    // 后台异步预加载（不阻塞主流程）
    if (pick.kind === 'image') perfPreloadImage(pick.path);
    else if (pick.kind === 'video') perfEnsureVideo(pick.path).catch(() => {});
  }
  // 再预加载队列中未来几张（确保轮到它们时已加载完成）
  perfPreloadMedia(q.slice(0, Math.min(q.length, n + 4)));
  return q.splice(0, n);
}

// ─── 表演视频预判播放队列：提前创建/缓冲 video，展示即播；离队暂停、超量回收 ───
// path -> { v: HTMLVideoElement, last: 时间戳 }。元素可在容器间移动（src 保留不重载）。
const perfVidPool = new Map();
const PERF_VID_MAX = 20;  // 同时缓冲的视频上限（当前展示 + 预判队列）
const PERF_PREFETCH = 6; // 预判未来多少个媒体位
// 进行中的 perfEnsureVideo 调用（去重）：perfPrefetch 与 perfShowVideo 可能并发
// 请求同一文件，若无去重会新建两个 video 元素、池中 set 覆盖——被 attach 播放的是
// 游离元素 A，流转回中央后池命中元素 B（currentTime=0），表现为「播着播着从头播」。
const perfEnsuring = new Map();

/** 确保池中已有某视频（离屏即可开始缓冲，不播放） */
async function perfEnsureVideo(path) {
  let e = perfVidPool.get(path);
  if (e) return e;
  let pr = perfEnsuring.get(path);
  if (pr) return pr;
  pr = (async () => {
    const playPath = await playableVideoSrc(path);
    // await 期间可能已被退出表演清空或已有并发完成的副本
    if (!perf.active) return null;
    e = perfVidPool.get(path);
    if (e) return e;
    const v = document.createElement('video');
    v.muted = true;
    v.loop = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.src = convertFileSrc(playPath);
    // last 必须记为「刚刚使用」：池满时 perfTrimPool 按 last 升序淘汰，
    // 若新建元素 last=0，会被自己触发的这次回收立刻摘掉 src（尚未挂载 = 未连接），
    // 表现为播放一段时间（池满 20）后新进主轴的卡片永远没有画面。
    e = { v, last: performance.now() };
    perfVidPool.set(path, e);
    perfTrimPool();
    return e;
  })();
  perfEnsuring.set(path, pr);
  try {
    return await pr;
  } finally {
    perfEnsuring.delete(path);
  }
}

/** 为表演视频创建悬浮控制条（不绑定任何 v 级监听器；更新由 perfAttachCtrl 单例驱动）。
 *  返回 { wrap, ctrl }：wrap 是透明热区，只有鼠标移到它（=控制条所在的底部区域）上才展开 ctrl。 */
function makePerfCtrl(v, path) {
  const wrap = document.createElement('div');
  wrap.className = 'perf-ctrl-wrap';
  wrap.innerHTML = `
    <div class="card-ctrl perf-ctrl">
      <div class="player-seek">
        <div class="player-seek-fill"></div>
        <div class="player-seek-knob"></div>
      </div>
      <div class="card-ctl-row">
        <div class="card-ctl-left">
          <button class="card-ctl-btn card-ctl-mute" title="静音"></button>
          <input type="range" min="0" max="100" value="0" class="player-vol card-vol" title="音量" />
        </div>
        <div class="card-ctl-center">
          <button class="card-ctl-btn card-ctl-back" title="快退"></button>
          <button class="card-ctl-btn card-ctl-play" title="播放 / 暂停"></button>
          <button class="card-ctl-btn card-ctl-fwd" title="快进"></button>
        </div>
        <div class="card-ctl-right">
          <button class="card-ctl-btn card-ctl-rate" title="倍速（点击切换）"></button>
          <button class="card-ctl-btn card-ctl-expand" title="在预览器中打开"></button>
        </div>
      </div>
    </div>`;
  const ctrl = wrap.querySelector('.card-ctrl');

  const seek = ctrl.querySelector('.player-seek');
  const fill = ctrl.querySelector('.player-seek-fill');
  const knob = ctrl.querySelector('.player-seek-knob');
  const muteBtn = ctrl.querySelector('.card-ctl-mute');
  const vol = ctrl.querySelector('.card-vol');
  const playBtn = ctrl.querySelector('.card-ctl-play');
  const backBtn = ctrl.querySelector('.card-ctl-back');
  const fwdBtn = ctrl.querySelector('.card-ctl-fwd');
  const rateBtn = ctrl.querySelector('.card-ctl-rate');
  const expandBtn = ctrl.querySelector('.card-ctl-expand');

  const syncMuteIcon = () => { muteBtn.innerHTML = (v.muted || v.volume === 0) ? CARD_VOL_OFF : CARD_VOL_ON; };
  const syncPlayIcon = () => { playBtn.innerHTML = v.paused ? CARD_PLAY_ICO : CARD_PAUSE_ICO; };

  // 与画廊卡片一致的居中播放 / 快退 / 快进
  playBtn.addEventListener('click', () => {
    if (v.paused) v.play().catch(() => { /* 忽略 */ });
    else v.pause();
    syncPlayIcon();
    peerPlayApply(path, !v.paused, v);
  });
  syncPlayIcon();

  const seekStep = Math.max(1, Number(state.cfg?.videoSeekStep) || 10);
  backBtn.innerHTML = CARD_BACK_ICO;
  fwdBtn.innerHTML = CARD_FWD_ICO;
  backBtn.title = `快退 ${seekStep} 秒`;
  fwdBtn.title = `快进 ${seekStep} 秒`;
  const nudge = (dir) => {
    if (!(v.duration > 0)) return;
    const t = Math.min(v.duration - 0.05, Math.max(0, v.currentTime + dir * seekStep));
    try { v.currentTime = t; } catch { /* 忽略 */ }
    peerSeekApply(path, v.currentTime, v);
  };
  backBtn.addEventListener('click', () => nudge(-1));
  fwdBtn.addEventListener('click', () => nudge(1));

  // 倍速：与画廊共用全局档位
  rateBtn.textContent = cardRateText(v.playbackRate || cardRateStored);
  rateBtn.addEventListener('click', () => {
    const i = CARD_RATES.indexOf(cardRateStored);
    cardRateStored = CARD_RATES[(i + 1) % CARD_RATES.length] ?? 1;
    localStorage.setItem('cardRate', String(cardRateStored));
    v.playbackRate = cardRateStored;
    rateBtn.textContent = cardRateText(cardRateStored);
    applyCardRateGlobal();
  });

  // 在预览器中打开
  expandBtn.innerHTML = CARD_EXPAND_ICO;
  expandBtn.addEventListener('click', () => {
    const idx = state.filtered.findIndex((it) => it.path === path);
    if (idx >= 0) openViewer(idx);
  });

  const setFromPointer = (e) => {
    const r = seek.getBoundingClientRect();
    const p = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    if (v.duration) { try { v.currentTime = p * v.duration; } catch { /* 忽略 */ } }
    fill.style.width = p * 100 + '%';
    knob.style.left = p * 100 + '%';
  };
  let dragging = false;
  seek.addEventListener('pointerdown', (e) => { dragging = true; seek.setPointerCapture(e.pointerId); setFromPointer(e); });
  seek.addEventListener('pointermove', (e) => { if (dragging) setFromPointer(e); });
  seek.addEventListener('pointerup', () => {
    dragging = false;
    // 双向同步：拖动结束后画廊 / 元信息面板里同文件实例一起跳转
    if (v.duration) peerSeekApply(path, v.currentTime, v);
  });
  seek.addEventListener('pointercancel', () => { dragging = false; });

  vol.addEventListener('input', () => {
    v.volume = Number(vol.value) / 100;
    v.muted = vol.value === '0';
    syncMuteIcon();
  });
  muteBtn.addEventListener('click', () => {
    v.muted = !v.muted;
    if (!v.muted && v.volume === 0) { v.volume = 0.5; vol.value = 50; }
    vol.value = v.muted ? 0 : Math.round(v.volume * 100);
    syncMuteIcon();
  });
  vol.value = v.muted ? 0 : Math.round(v.volume * 100);
  syncMuteIcon();

  // 控制条操作不穿透到表演卡片
  for (const ev of ['pointerdown', 'click', 'dblclick']) ctrl.addEventListener(ev, (e) => e.stopPropagation());
  return { wrap, ctrl };
}

/**
 * 为表演视频挂载悬浮控制条（进度/音量），进度与画廊、全屏查看器共享同一份记录。
 * 视频元素在池中复用，控制条跟随视频在不同模式的容器间移动。
 */
function perfAttachCtrl(v, path, host) {
  // 摘掉挂在旧容器里的热区+控制条（卡片快切/视频换槽）
  v._perfWrap?.remove();
  v._perfWrap = null;
  v._perfCtrl = null;
  const { wrap, ctrl } = makePerfCtrl(v, path);
  host.appendChild(wrap);
  v._perfWrap = wrap;
  v._perfCtrl = ctrl;
  v.dataset.src = path; // 供元信息面板进度跟随 / 通用 peer 同步取路径

  // 全局卡片音量（与画廊一致）；静音跟随表演设置，用户可用按钮临时解除
  v.volume = Math.min(1, Math.max(0, (state.cfg?.cardVolume ?? 20) / 100));
  v.playbackRate = cardRateStored; // 倍速与画廊全局档位一致

  // 每个池内视频只绑一次监听器（防止卡片快切上百帧后监听器堆积）：
  // timeupdate 同时驱动外部进度记录与「当前控制条」UI；ctrl 每帧重建，通过 v._perfCtrl 现取现用
  if (!v._perfBound) {
    v._perfBound = true;
    let lastTick = 0;
    const syncPlayIcon = () => {
      const b = v._perfCtrl?.querySelector('.card-ctl-play');
      if (b) b.innerHTML = v.paused ? CARD_PLAY_ICO : CARD_PAUSE_ICO;
    };
    v.addEventListener('play', syncPlayIcon);
    v.addEventListener('pause', syncPlayIcon);
    v.addEventListener('timeupdate', () => {
      // 控制条进度（高频也要流畅，但只操作 DOM 样式）
      const c = v._perfCtrl;
      if (c && v.duration) {
        const p = v.currentTime / v.duration;
        c.querySelector('.player-seek-fill').style.width = p * 100 + '%';
        c.querySelector('.player-seek-knob').style.left = p * 100 + '%';
        // 元信息面板（暂停态）进度条跟随
        syncInfoSeekFromPeer(v, p);
      }
      // 双向同步：广播给画廊里同文件卡片的进度条（对端暂停时连画面一起对齐）
      if (v.duration) peerSyncProgress(v._perfPath || path, v.currentTime, v.duration, v);
      // 外部进度记录 1s 节流（落盘/跨模式同步用）
      const now = performance.now();
      if (now - lastTick < 1000) return;
      lastTick = now;
      progressSet(v._perfPath || path, v.currentTime);
    });
  }
  v._perfPath = path;

  // 续播 seek 只在该视频本次表演会话的首次展示执行一次；
  // 之后随卡片快切重新挂载/视频循环都不能再拉回旧位置
  if (!v._perfSeeked) {
    v._perfSeeked = true;
    const seekToSaved = () => {
      const saved = progressGet(path);
      if (saved > 0 && v.duration > 0 && saved < v.duration - 0.5 && Math.abs(v.currentTime - saved) > 2) {
        try { v.currentTime = saved; } catch { /* 忽略 */ }
      }
    };
    if (v.readyState >= 1) seekToSaved();
    else v.addEventListener('loadedmetadata', seekToSaved, { once: true });
  }
}

/** 把视频挂进展示容器并起播（命中池则同步挂载，零加载延迟；未命中走异步兜底） */
function perfShowVideo(path, host, guard) {
  const attach = (e) => {
    if (!e || !perf.active || !host.isConnected) return;
    if (guard && !guard()) return; // 卡片已退出本次播放目标（异步加载期间换位）：不再挂载
    e.last = performance.now();
    // 裸元素挂载：清掉在别的模式（如幻灯片）残留的 class/样式
    e.v.className = '';
    e.v.removeAttribute('style');
    e.v.muted = perfCfg().mute !== false;
    if (e.v.parentElement !== host) host.appendChild(e.v);
    // 悬浮控制条（进度/音量），与外部进度记录同步
    perfAttachCtrl(e.v, path, host);
    // 就绪检查：readyState>=2 有当前帧数据才能播；否则等 canplay 再起播，避免黑屏
    const markReady = () => e.v.classList.add('ready');
    if (e.v.readyState >= 2) {
      markReady();
      e.v.play().catch(() => {});
    } else {
      // readyState 已降级（封面流侧位视频脱离 DOM 后 Chromium 释放解码缓冲）：
      // load() 会把 currentTime 清零（media element reset），先记录中断位置，
      // canplay 后恢复——否则卡片流转回中央表现为「从头播起」
      const keepAt = e.v.currentTime;
      e.v.addEventListener('canplay', () => {
        if (keepAt > 1 && e.v.duration > 0 && Math.abs(e.v.currentTime - keepAt) > 1) {
          try { e.v.currentTime = keepAt; } catch { /* 忽略 */ }
        }
        markReady();
        if (e.v.isConnected && perf.active) e.v.play().catch(() => {});
      }, { once: true });
      e.v.load(); // 主动触发加载（某些浏览器对未显式 load 的 video 不预取）
    }
  };
  // 同步快速路径：池中已缓冲（预加载队列已提前完成 playableVideoSrc + 视频元素创建）
  const cached = perfVidPool.get(path);
  if (cached) { attach(cached); return; }
  // 异步兜底：未预加载（罕见，如预加载队列被 LRU 挤出），等加载完成再挂
  perfEnsureVideo(path).then(attach).catch(() => {});
}

/** 暂停所有已脱离展示容器的池内视频（保留缓冲以便复用） */
function perfPauseDetached() {
  for (const e of perfVidPool.values()) {
    if (!e.v.isConnected) e.v.pause();
  }
}

/** LRU 回收：超出上限的最久未用视频释放解码器与缓冲 */
function perfTrimPool() {
  if (perfVidPool.size <= PERF_VID_MAX) return;
  const extra = [...perfVidPool.entries()]
    .filter(([, e]) => !e.v.isConnected)
    .sort((a, b) => a[1].last - b[1].last);
  let n = perfVidPool.size - PERF_VID_MAX;
  for (const [p, e] of extra) {
    if (n-- <= 0) break;
    e.v.pause();
    e.v.removeAttribute('src');
    try { e.v.load(); } catch { /* 忽略 */ }
    perfVidPool.delete(p);
  }
}

/**
 * 预判队列：wanted 为「当前展示 + 未来即将展示」的路径序列。
 * 提前创建缓冲视频；不在队列中的离屏视频随后会被暂停/回收。
 */
function perfPrefetch(wanted) {
  const vids = wanted.filter((p) => kindOf(p) === 'video').slice(0, PERF_VID_MAX);
  const set = new Set(vids);
  for (const p of vids) {
    if (!perfVidPool.has(p)) perfEnsureVideo(p).then(() => perfTrimPool()).catch(() => {});
  }
  for (const [p, e] of perfVidPool) {
    if (!set.has(p) && !e.v.isConnected) e.v.last = Math.min(e.last, performance.now() - 1);
  }
  perfTrimPool();
}

/** 洗牌牌堆中从当前游标起未来 n 个媒体路径（预判用） */
function perfUpcoming(list, n = PERF_PREFETCH) {
  const out = [];
  for (let i = 0; i < n && perf.deckPos + i < perf.deck.length; i++) {
    const it = list[perf.deck[perf.deckPos + i]];
    if (it) out.push(it.path);
  }
  return out;
}

/** 退出表演：停掉并释放全部表演视频 */
function perfClearVideos() {
  for (const e of perfVidPool.values()) {
    e.v.pause();
    e.v.removeAttribute('src');
    try { e.v.load(); } catch { /* 忽略 */ }
  }
  perfVidPool.clear();
}

function enterPerf() {
  if (perf.active) return;
  if (!$('viewer').classList.contains('hidden')) return; // 预览器打开时不进表演
  if (!state.currentDir || !perfMedia().length) { setStatus('当前目录没有可表演的媒体', true); return; }
  perf.active = true;
  perf.paused = false;
  document.body.classList.add('perf-mode');
  // 非画廊视图：自动切换到画廊（表演依赖瀑布流布局与卡片预览）
  if ((state.cfg?.viewMode ?? 'grid') !== 'gallery') {
    state.cfg.viewMode = 'gallery';
    applyViewMode();
  }
  // 复用沉浸模式：隐藏顶栏/侧栏，只留文件区；仅记录自己开启的，退出时还原
  perf.activatedImmersive = !document.body.classList.contains('immersive');
  if (perf.activatedImmersive) setImmersive(true);
  if (perfCfg().mute) muteAllCardPreviews();
  startPerfMode(perfCfg().mode || 'waterfall');
  enterPerfDock();
  showTopToast('画廊表演中 · F2 设置 · 1-9/Tab 切模式 · 空格 暂停 · F1/Esc 退出');
}

function exitPerf() {
  if (!perf.active) return;
  perf.active = false;
  perf.paused = false;
  document.body.classList.remove('perf-mode');
  stopPerfTimers();
  perfModeCleanup(); // 各模式专属定时器/状态（mosaic 每格定时器等）
  previewSuspend.perf = false;
  perfClearVideos(); // 释放表演视频队列
  const overlay = $('perfOverlay');
  overlay.classList.add('hidden');
  overlay.classList.remove('perf-overlay');
  scroller.classList.remove('perf-bg-blur');
  scroller.style.filter = '';
  scroller.style.transform = '';
  overlay.innerHTML = '';
  leavePerfDock();
  if (perf.activatedImmersive) { setImmersive(false); perf.activatedImmersive = false; }
  // 恢复视野内画廊预览播放
  scheduleAutoPreviews();
}

// 托盘右键菜单「表演模式」：进行中则退出，未开始则按上次配置进入
listen('tray-perf', () => {
  if (perf.active) exitPerf();
  else enterPerf();
});

// 窗口隐藏到托盘 / 最小化时，后端已回收全部 ffmpeg 视频类工作（转码流被杀）。
// 暂停预览器视频避免僵等死流，并记录现场：窗口恢复时按此重建转码流或续播。
listen('ffmpeg-released', () => {
  if (viewerCurKind !== 'video') return;
  const idx = state.viewerIndex;
  const item = state.filtered[idx];
  if (!item) return;
  const sec = Number(tcTimeline ? tcCur() : vVideo.currentTime) || 0;
  viewerSuspendState = {
    idx,
    path: item.path,
    sec: Math.max(0, sec),
    wasPlaying: !vVideo.paused,
    wasTranscode: !!tcTimeline,
  };
  try { vVideo.pause(); } catch { /* 忽略 */ }
});

function togglePerfPause() {
  perf.paused = !perf.paused;
  showTopToast(perf.paused ? '表演已暂停（空格继续）' : '表演继续');
  if (perf.paused) {
    pauseAllCardPreviews();
    for (const e of perfVidPool.values()) e.v.pause(); // 弹卡视频一并暂停
  } else {
    // 继续：当前在展示容器内的表演视频恢复播放
    for (const e of perfVidPool.values()) if (e.v.isConnected) e.v.play().catch(() => {});
    scheduleAutoPreviews();
  }
}

function muteAllCardPreviews() {
  content.querySelectorAll('video.auto-preview').forEach((v) => { v.muted = true; });
}

// ─── L238：全局卡片音量/静音（设置/快捷键统一入口） ───
/** 把配置里的卡片音量与静音态同步到所有现存预览视频（含池中复用实例）及其控件 UI */
function applyCardAudioGlobal() {
  const vol = Math.min(1, Math.max(0, (state.cfg?.cardVolume ?? 20) / 100));
  const muted = state.cfg?.cardMuted !== false;
  const syncOne = (v, ctrl) => {
    v.volume = vol;
    v.muted = muted;
    if (!ctrl) return;
    const s = ctrl.querySelector('.card-vol');
    if (s && document.activeElement !== s) s.value = muted ? 0 : Math.round(vol * 100);
    const b = ctrl.querySelector('.card-ctl-mute');
    if (b) b.innerHTML = (muted || vol === 0) ? CARD_VOL_OFF : CARD_VOL_ON;
  };
  content.querySelectorAll('video.auto-preview').forEach((v) => {
    syncOne(v, v.closest('.thumb-box')?.querySelector('.card-ctrl') ?? null);
  });
  for (const e of previewPool.values()) syncOne(e.v, e.ctrl);
}

/** 翻转全局卡片静音（默认快捷键 Ctrl+M，可配置） */
function toggleCardMute() {
  state.cfg.cardMuted = state.cfg.cardMuted === false; // undefined/true → false；false → true
  applyCardAudioGlobal();
  saveCfg();
  showTopToast(state.cfg.cardMuted
    ? '卡片预览已静音'
    : `卡片预览已开启 · 音量 ${Math.round((state.cfg.cardVolume ?? 20))}%`);
}

function stopPerfTimers() {
  if (perf.rafId) { cancelAnimationFrame(perf.rafId); perf.rafId = 0; }
  if (perf.timer) { clearTimeout(perf.timer); clearInterval(perf.timer); perf.timer = 0; }
}

/** 循环切换表演模式：Tab 键 / 模式 TAB 点击均走这里 */
const PERF_MODES = ['waterfall', 'cards', 'array', 'slideshow', 'cover', 'carousel', 'mosaic', 'float', 'tunnel'];
const PERF_MODE_NAMES = { waterfall: '瀑布流', cards: '卡片动画', array: '阵列图案', slideshow: '幻灯片', cover: '封面流', carousel: '3D 圆筒', mosaic: '活拼贴墙', float: '漂浮粒子流', tunnel: '时空隧道' };
function perfCycleMode(step = 1) {
  const cur = PERF_MODES.indexOf(perf.mode);
  const next = PERF_MODES[(cur + step + PERF_MODES.length) % PERF_MODES.length];
  const c = ensurePerfCfg();
  c.mode = next;
  saveCfg();
  syncPerfUI();
  startPerfMode(next);
  showTopToast('模式：' + PERF_MODE_NAMES[next]);
}

/** 切换/启动表演模式（设置面板 TAB 选中即调用） */
function startPerfMode(mode) {
  stopPerfTimers();
  perfModeCleanup(); // 各模式专属定时器/状态（perf.rafId / perf.timer 已由上面统一清）
  perf.mode = mode;
  const overlay = $('perfOverlay');
  // 只有瀑布流（模式1）直接看真实画廊并沿用画廊预览播放；
  // 其余模式（含旧配置遗留的 split 等未知值）全部视为覆盖层，必须暂停画廊背景视频
  const isOverlay = mode !== 'waterfall';
  overlay.classList.toggle('hidden', !isOverlay);
  // 必须显式挂 perf-overlay：背景模糊/压暗样式全靠它（初始 HTML 上没有）
  overlay.classList.toggle('perf-overlay', isOverlay);
  overlay.dataset.mode = isOverlay ? mode : '';
  overlay.innerHTML = '';
  // 弹卡模式：暂停底层画廊的全部预览，只播覆盖层内的媒体；切回滚动模式再恢复
  previewSuspend.perf = isOverlay;
  // 直接模糊+锁定画廊本体（覆盖层拦截点击，scroller 锁交互兜底，滚轮也传不过去）
  // 类 + 内联双保险：类负责 pointer-events，内联 filter 优先级最高，任何样式顺序都压不掉
  scroller.classList.toggle('perf-bg-blur', isOverlay);
  // 内联兜底与 CSS 同理拆开：scale() 写进 filter 是非法值，整条会被浏览器丢弃
  scroller.style.filter = isOverlay ? 'blur(15px)' : '';
  scroller.style.transform = isOverlay ? 'scale(1.06)' : '';
  if (isOverlay) pauseAllCardPreviews();
  if (!isOverlay) {
    perfClearVideos();
    scheduleAutoPreviews();
  }
  if (mode === 'waterfall') startWaterfall();
  else if (mode === 'cards') startCardsAnim();
  else if (mode === 'array') startRandomArray();
  else if (mode === 'slideshow') startSlideshow();
  else if (mode === 'cover') startCoverFlow();
  else if (mode === 'carousel') startCarousel();
  else if (mode === 'mosaic') startMosaic();
  else if (mode === 'float') startFloat();
  else if (mode === 'split') startTunnel(); // 旧配置残留 split 时同样进隧道
  else if (mode === 'tunnel') startTunnel();
  // 旧模式遗留的池内视频此刻均已脱离展示容器，统一起 pause，避免继续占用解码器
  perfPauseDetached();
}

/** 模式专属清理：切换模式 / 退出表演时调用（perf.rafId / perf.timer 由 stopPerfTimers 统一清） */
function perfModeCleanup() {
  // mosaic：自重排定时器 id 在各格 st.timer 上滚动、无法枚举，用换代号让存活链在下次触发时立即作废
  perf._mosGen = (perf._mosGen || 0) + 1;
  if (perf._mosFocusTimer) { clearTimeout(perf._mosFocusTimer); perf._mosFocusTimer = 0; }
  mosCells = [];
  tunCards = [];
  tunStage = null; tunWall = null; tunCoreBox = null; tunStarsEl = null;
  tunGeo.tunRings = [];
  tunGeo.coreFrontCard = null;
  perf._tunFlags = null;
  // 清理霓虹闪烁定时器
  for (const card of tunCards) { if (card._neonFlicker) { clearTimeout(card._neonFlicker); card._neonFlicker = null; } }
  fltCards = [];
  carCards = [];
  carRing = null;
  carPoly = null;
  carPolyGeo.faces = [];
}

// ─── 模式1 瀑布流：视口自动滚动（rAF 平滑 / setInterval 随机跳动） ───
function startWaterfall() {
  const c = perfCfg();
  perf.scrollMode = c.waterfallScrollMode === 'jump' ? 'jump' : 'smooth';
  perf.dir = c.waterfallDirection === 'up' ? -1 : 1;
  // 方向向上时从底部开始滚
  if (perf.dir < 0) scroller.scrollTop = scroller.scrollHeight;
  perf.lastTs = performance.now();
  perf.dwellUntil = 0;
  perf.scrollAccum = 0;
  perf._lastPreviewSync = 0;
  if (perf.scrollMode === 'jump') {
    // 随机跳动：整合旧随机阵列逻辑，跳动速度用 arrayInterval 控制
    jumpRandomViewport();
    scheduleWaterfallJumpTimer();
    return;
  }
  const tick = (ts) => {
    if (!perf.active || perf.mode !== 'waterfall') return;
    const dt = Math.min(0.1, (ts - perf.lastTs) / 1000); // 失焦恢复时限幅，避免一次跳很远
    perf.lastTs = ts;
    if (!perf.paused && ts >= perf.dwellUntil) {
      const cc = perfCfg();
      // 亚像素累积：浏览器 scrollTop 只接受整数，逐帧小数会被丢弃，
      // 导致低速（约 90px/s 以下）看起来完全不动
      perf.scrollAccum += perf.dir * cc.waterfallSpeed * dt;
      const whole = Math.trunc(perf.scrollAccum);
      if (whole !== 0) {
        scroller.scrollTop += whole;
        perf.scrollAccum -= whole;
      }
      const max = scroller.scrollHeight - scroller.clientHeight;
      const hitBottom = perf.dir > 0 && scroller.scrollTop >= max - 1;
      const hitTop = perf.dir < 0 && scroller.scrollTop <= 1;
      if (hitBottom || hitTop) {
        if (cc.waterfallBottom === 'bounce') { perf.dir = -perf.dir; perf.scrollAccum = 0; }
        else scroller.scrollTop = perf.dir > 0 ? 0 : max;          // 从头：跳回起点
        perf.dwellUntil = ts + (cc.waterfallDwell ?? 1) * 1000;
      }
    }
    // 视频保活：持续滚动时 scroll 事件的 250ms 防抖永不触发，
    // 这里每 400ms 直接对齐一次挂载/起播（不等滚动停止），配合外扩带提前播放
    if (!perf.paused && ts - perf._lastPreviewSync > 400) {
      perf._lastPreviewSync = ts;
      setupAutoPreviews();
    }
    perf.rafId = requestAnimationFrame(tick);
  };
  perf.rafId = requestAnimationFrame(tick);
}

/** 瀑布流 jump 模式：定时随机跳动视口 */
function scheduleWaterfallJumpTimer() {
  if (perf.timer) { clearTimeout(perf.timer); clearInterval(perf.timer); perf.timer = 0; }
  const arm = (ms) => {
    perf.timer = setTimeout(() => {
      if (!perf.active || perf.mode !== 'waterfall') return;
      if (perf.paused) { arm(250); return; }
      jumpRandomViewport();
      arm(Math.max(500, (perfCfg().arrayInterval ?? 2) * 1000));
    }, ms);
  };
  arm(Math.max(500, (perfCfg().arrayInterval ?? 2) * 1000));
}

// 滚轮直接控制瀑布流方向（被动监听，不 preventDefault：现有手动滚动完全不受限制）
onPaneEl('scroller', 'wheel', (e) => {
  if (!perf.active || perf.mode !== 'waterfall' || perf.paused) return;
  if (!e.deltaY) return;
  if (perf.scrollMode === 'jump') return; // 随机跳动模式下滚轮只负责浏览，不改变方向
  perf.dir = e.deltaY > 0 ? 1 : -1;
  perf.dwellUntil = 0;
  perf.scrollAccum = 0;
  const c = ensurePerfCfg();
  c.waterfallDirection = perf.dir > 0 ? 'down' : 'up';
  const sel = $('perfWfDirection');
  if (sel) sel.value = c.waterfallDirection; // 设置面板同步显示
  saveCfg();
}, { passive: true });

// ─── 模式2 卡片动画：视口定格，卡片随机快切（去重洗牌 / 多种动画 / 错峰随机） ───
/** 估算"缩放显示的默认数量"：当前列宽下一屏能容纳的卡片数 */
function perfDefaultCount() {
  const colW = galleryColW(state.cfg?.galleryThumbSize ?? 260);
  const W = scroller.clientWidth || window.innerWidth;
  const H = scroller.clientHeight || window.innerHeight;
  const cols = Math.max(1, Math.floor(W / colW));
  const rows = Math.max(1, Math.round(H / colW));
  return Math.min(24, cols * rows);
}

/** Fisher-Yates 洗牌（通用：对给定素材列表洗牌，牌堆存索引） */
function perfShuffle(list) {
  const n = list.length;
  perf.deck = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [perf.deck[i], perf.deck[j]] = [perf.deck[j], perf.deck[i]];
  }
  perf.deckPos = 0;
}

/** 取素材：开启去重走洗牌牌堆，一轮用完重洗；关闭则纯随机 */
function perfNext(list) {
  if (!list.length) return null;
  if (!perfCfg().cardsNoRepeat) return list[Math.floor(Math.random() * list.length)];
  if (perf.deckPos >= perf.deck.length) perfShuffle(list);
  return list[perf.deck[perf.deckPos++]];
}

/** 媒体宽高比（缩略图元数据优先，未知按横竖类型兜底；forced=true 表示用了兜底） */
/** 图片真实宽高比缓存：path -> {w, h}。装箱前由 perfEnsureAspect 主动填充 */
const perfRealAspect = new Map();
function perfAspect(item) {
  // 优先取真实宽高比（perfRealAspect），其次缩略图元数据，最后兜底
  const real = perfRealAspect.get(item.path);
  if (real) return { w: real.w, h: real.h, forced: false };
  const t = thumbAny(item.path);
  const w = t?.w || item.width, h = t?.h || item.height;
  if (w > 0 && h > 0) return { w, h, forced: false };
  return item.kind === 'video' ? { w: 16, h: 9, forced: true } : { w: 1, h: 1, forced: true };
}

/** 主动加载图片拿真实宽高比（视频走 thumbAny 兜底），结果写入 perfRealAspect */
async function perfEnsureAspect(item) {
  if (perfRealAspect.has(item.path)) return;
  if (item.kind !== 'image') return; // 视频用 16:9 兜底，由 perfShowVideo 后续自适应
  if (!perfAspect(item).forced) return; // 已有元数据
  await new Promise((resolve) => {
    const im = new Image();
    im.onload = () => {
      if (im.naturalWidth > 0 && im.naturalHeight > 0) {
        perfRealAspect.set(item.path, { w: im.naturalWidth, h: im.naturalHeight });
      }
      resolve();
    };
    im.onerror = () => resolve();
    im.src = convertFileSrc(item.path);
  });
}

/**
 * 卡片动画铺设：整洁 + 大小有节奏差异 + 铺满。
 *
 * full（完整显示，contain 不裁切）：
 *   动态规划找最优行分组 → 每组按比例分配高度 → 每行反向缩放让宽度恰好铺满。
 *   框比=图比，contain 紧贴无留白；行高自然差异（如首行高、末行矮），不强制统一。
 *
 * fill（铺满，cover 兜底）：
 *   宽高比自适应递归二分 treemap：横图给横框、竖图给竖框，
 *   每次沿能使子框宽高比最接近子集媒体均值的方向切割。绝大多数框比≈图比，
 *   cover 裁切量最小化；仅极端宽高比图（如全景/长条）才需明显裁切。
 */
function perfJustified(picked, W, H, gap, pad, fit = 'full') {
  if (!picked.length) return [];
  const availW = W - pad * 2;
  const availH = H - pad * 2;
  const n = picked.length;
  const AR = picked.map((it) => { const a = perfAspect(it); return a.w / a.h; });

  // ─── fill：宽高比自适应 treemap ───
  if (fit === 'fill') {
    const boxes = [];
    function split(items, x, y, w, h) {
      if (!items.length) return;
      if (items.length === 1) {
        boxes.push({ item: items[0].it, x: x + gap / 2, y: y + gap / 2, w: w - gap, h: h - gap });
        return;
      }
      // 子集平均宽高比
      const mid = Math.ceil(items.length / 2);
      const L = items.slice(0, mid), R = items.slice(mid);
      const avgArL = L.reduce((s, o) => s + o.ar, 0) / L.length;
      const avgArR = R.reduce((s, o) => s + o.ar, 0) / R.length;
      // 候选 A：垂直切（左右分）。左框宽 lw，右框宽 w-lw。
      //   让 lw/w = mid/n，则左框 AR = (lw)/(h)，右框 AR = (w-lw)/h
      // 候选 B：水平切（上下分）。上框 AR = w/th，下框 AR = w/(h-th)
      // 评分：子框 AR 与子集媒体平均 AR 的偏差（log 比例越小越好）
      const lwA = w * mid / items.length;
      const scoreA = Math.abs(Math.log((lwA / h) / avgArL)) + Math.abs(Math.log(((w - lwA) / h) / avgArR));
      const thB = h * mid / items.length;
      const scoreB = Math.abs(Math.log((w / thB) / avgArL)) + Math.abs(Math.log((w / (h - thB)) / avgArR));
      if (scoreA <= scoreB) {
        split(L, x, y, lwA, h);
        split(R, x + lwA, y, w - lwA, h);
      } else {
        split(L, x, y, w, thB);
        split(R, x, y + thB, w, h - thB);
      }
    }
    split(picked.map((it, i) => ({ it, ar: AR[i] })), pad, pad, availW, availH);
    return boxes;
  }

  // ─── full：DP 最优行分组 + 行高比例分配 ───
  // step 1：DP 找最优行数 R
  // cost(i,j) = 第 i..j 张图组成一行时，铺满 availW 所需行高
  // totalH(R 行分组) = sum(行高) + (R-1)*gap，选 ≤ availH 且最大
  const cost = [];
  for (let i = 0; i < n; i++) {
    cost[i] = [];
    let sumAR = 0;
    for (let j = i; j < n; j++) {
      sumAR += AR[j];
      const gaps = (j - i) * gap;
      cost[i][j] = (availW - gaps) / sumAR;
    }
  }
  // dp[j] = 前 j 张图分成若干行，总高度 ≤ availH 时的最大高度
  // prev[j] = 第 j 张图所在行的起始索引
  const dp = new Array(n + 1).fill(-1);
  const prev = new Array(n + 1).fill(-1);
  dp[0] = 0;
  for (let j = 1; j <= n; j++) {
    for (let i = 0; i < j; i++) {
      if (dp[i] < 0) continue;
      const rowH = cost[i][j - 1];
      const newTotal = dp[i] + rowH + (i > 0 ? gap : 0);
      if (newTotal <= availH && newTotal > dp[j]) {
        dp[j] = newTotal;
        prev[j] = i;
      }
    }
  }
  // 回溯得到行分组
  let rows = [];
  if (dp[n] >= 0) {
    let j = n;
    while (j > 0) {
      const i = prev[j];
      rows.unshift({ start: i, end: j - 1, height: cost[i][j - 1] });
      j = i;
    }
  } else {
    // 兜底：单行 + 行高不超 availH
    rows = [{ start: 0, end: n - 1, height: Math.min(cost[0][n - 1], availH) }];
  }

  // step 2：如果 DP 结果行数过少（单行但多图），强制分行
  if (rows.length === 1 && n > 1) {
    // 用理想行数强制分组
    const R = Math.max(2, Math.min(n, Math.round(Math.sqrt(n * availH / availW))));
    rows = [];
    const per = Math.ceil(n / R);
    for (let i = 0; i < n; i += per) {
      const end = Math.min(n - 1, i + per - 1);
      rows.push({ start: i, end, height: cost[i][end] });
    }
  }

  // step 3：高度按比例缩放到 availH
  const totalNat = rows.reduce((s, r) => s + r.height, 0) + (rows.length - 1) * gap;
  const scale = totalNat > 0 ? availH / totalNat : 1;
  // full 模式：仅在缩小或微调（≤1.02x）时应用 scale，避免放大后行宽不足
  const finalScale = Math.min(scale, 1.02);

  // step 4：生成 boxes
  const out = [];
  let y = pad;
  rows.forEach((row) => {
    const rh = row.height * finalScale;
    // 行内：每张图宽度 = rh * AR，反向缩放让总宽 = availW
    const items = picked.slice(row.start, row.end + 1);
    const sumAR = items.reduce((s, it) => { const a = perfAspect(it); return s + a.w / a.h; }, 0);
    const rowW = rh * sumAR + (items.length - 1) * gap;
    // 若行宽 ≠ availW（因 finalScale ≠ 1 或取整），反向缩放让宽度铺满
    const adjRh = rh * (availW - (items.length - 1) * gap) / (rh * sumAR);
    let x = pad;
    items.forEach((it) => {
      const a = perfAspect(it);
      const bw = adjRh * (a.w / a.h);
      out.push({ item: it, x, y, w: bw, h: adjRh });
      x += bw + gap;
    });
    y += adjRh + gap;
  });
  return out;
}

function startCardsAnim() {
  perfShuffle(perfMedia());
  dealCardsFrame(); // 立即铺第一帧
  scheduleCardsTimer();
}

/** 本帧停留时长：错峰开启时 +0~100% 随机；保底 ≥ 入场动画(淡入+错峰上限)+300ms 凝视 */
function cardsFrameDelay() {
  const c = perfCfg();
  const base = Math.max(500, (c.cardsInterval ?? 2) * 1000);
  const ms = c.cardsSync ? base + Math.random() * base : base;
  const floor = (c.cardsFade ?? 450)
    + (c.cardsSync ? Math.max(0, c.cardsSyncMax ?? 2000) : 0) + 300;
  return Math.max(ms, floor);
}

function scheduleCardsTimer() {
  if (perf.timer) { clearTimeout(perf.timer); perf.timer = 0; }
  const arm = (ms) => {
    perf.timer = setTimeout(() => {
      if (!perf.active || perf.mode !== 'cards') return;
      if (perf.paused) { arm(250); return; } // 暂停期间空转等待，不推进画面
      dealCardsFrame();
      arm(cardsFrameDelay());
    }, ms);
  };
  arm(cardsFrameDelay());
}

/** 卡片节点内容：图片走原文件保证清晰；视频交给播放池直接播放（见 dealCardsFrame） */
function perfCardInner(item) {
  const src = perfFullSrc(item);
  if (src) return `<img src="${src}" alt="" draggable="false" decoding="async">`;
  // 视频：先放缩略图占位（避免首次黑屏），perfShowVideo ready 后 video 覆盖在上面
  // thumbAny 返回 {url, duration, w, h} 对象，需取 .url
  const thumb = thumbAny(item.path)?.url || '';
  const cover = thumb ? `<img src="${thumb}" alt="" draggable="false" decoding="async" class="perf-vid-cover">` : '';
  return `<div class="perf-vid" data-perf-video="${escapeAttr(item.path)}">${cover}</div>`;
}

/**
 * 取本帧候选媒体（不立即消耗牌堆）：
 * 去重模式从洗牌牌堆当前游标顺序窥视；随机模式做帧内不重复抽样。
 * consume(n) 由调用方在确定实际用量后结算。
 */
function perfCandidates(list, maxN) {
  if (perfCfg().cardsNoRepeat !== false) {
    const items = [];
    for (let i = 0; i < maxN && perf.deckPos + i < perf.deck.length; i++) {
      const it = list[perf.deck[perf.deckPos + i]];
      if (it) items.push(it);
    }
    return {
      items,
      consume: (n) => {
        perf.deckPos += n;
        if (perf.deckPos >= perf.deck.length) perfShuffle(list); // 本轮用尽，下帧从新牌堆开始
      },
    };
  }
  const idx = Array.from({ length: list.length }, (_, i) => i);
  for (let i = idx.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [idx[i], idx[j]] = [idx[j], idx[i]];
  }
  return { items: idx.slice(0, Math.min(maxN, idx.length)).map((i) => list[i]), consume: () => {} };
}

/** 快切一帧：真实宽高比的两端对齐布局（不堆叠、占比大）+ 每卡独立入场动画 + 错峰延迟 */
async function dealCardsFrame() {
  const overlay = $('perfOverlay');
  const c = perfCfg();
  const list = perfMedia();
  const myFrame = (perf._frame = (perf._frame || 0) + 1);
  const gap = 6, pad = 8;
  const W = window.innerWidth, H = window.innerHeight;
  // 先取最多 24 个候选，布局前拿到全部真实宽高比
  // （缺元数据时按 1:1/16:9 兜底会导致单行误判；改用 perfEnsureAspect 直接 new Image 拿 naturalWidth）
  const cand = perfCandidates(list, 24);
  await Promise.all(cand.items.map(perfEnsureAspect));
  if (!perf.active || perf.mode !== 'cards' || myFrame !== perf._frame) return;
  let picked;
  // 随机数量开关：开启时每帧在 [cardsCountMin, cardsCountMax] 区间内随机
  let targetCount = c.cardsCount;
  if (c.cardsRandomCount) {
    const lo = Math.max(1, Math.min(50, c.cardsCountMin ?? 3));
    const hi = Math.max(lo, Math.min(50, c.cardsCountMax ?? 12));
    targetCount = lo + Math.floor(Math.random() * (hi - lo + 1));
  }
  if (!(targetCount > 0)) {
    // 自动数量：用固定目标行高（约屏高 1/2.6，一屏 2~3 行大卡）做贪心装箱，
    // 不断加入卡片直到排满视口高度。不能依赖 perfJustified 的结果反推数量——
    // 它为了填满高度会把单张宽图也放大到整行满高，任何"按填充率/总高"的
    // 判断都会停在 n=1，表现为所有卡片挤成中间一行。
    const availW = W - pad * 2;
    const targetRowH = H / 2.6;
    let rows = 1, rowW = 0, n = 0;
    for (let k = 0; k < cand.items.length; k++) {
      const a = perfAspect(cand.items[k]);
      const w = targetRowH * (a.w / a.h);
      if (rowW > 0 && rowW + w + gap > availW) { rows++; rowW = 0; }
      rowW += w;
      n = k + 1;
      if (rows * targetRowH >= (H - pad * 2) * 0.95) break;
    }
    picked = cand.items.slice(0, Math.max(1, n));
  } else {
    picked = cand.items.slice(0, Math.min(24, targetCount));
  }
  if (!picked.length) return;
  // 随机图片开启：从预加载随机队列取（媒体已在后台加载完毕，无白闪）
  if (c.cardsRandom) {
    picked = perfRandomQueue('_cardsQueue', perfMedia(), targetCount);
    if (!picked.length) return;
    // 随机分支：拿队列媒体的真实宽高比
    await Promise.all(picked.map(perfEnsureAspect));
    if (!perf.active || perf.mode !== 'cards' || myFrame !== perf._frame) return;
  } else {
    cand.consume(picked.length);
  }
  const fit = c.cardsFit === 'fill' ? 'fill' : 'full';
  const boxes = perfJustified(picked, W, H, gap, pad, fit);
  overlay.dataset.fit = fit; // CSS 按 data-fit 切换 object-fit
  const dur = Math.max(0, c.cardsFade ?? 450);
  const lo = Math.min(c.cardsSyncMin ?? 0, c.cardsSyncMax ?? 2000);
  const hi = Math.max(lo, c.cardsSyncMax ?? 2000);
  // 每卡独立动画（CSS 用 data-anim 而非 overlay.dataset.anim：保证每帧/每卡都能重新触发）
  const FX_LIST = ['zoomIn', 'zoomOut', 'slideUp', 'slideDown', 'slideLeft', 'slideRight', 'blur', 'rotateIn', 'expand', 'swing', 'fade'];
  let html = '';
  for (const b of boxes) {
    const anim = c.cardsRandomFx
      ? FX_LIST[Math.floor(Math.random() * FX_LIST.length)]
      : (c.cardsAnim || 'zoomIn');
    // 同步开启：每张卡片独立的随机入场延迟（错峰出现，充满随机）
    const delay = c.cardsSync && dur > 0 ? Math.round(lo + Math.random() * (hi - lo)) : 0;
    html += `<div class="perf-card" data-anim="${anim}" style="left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px;` +
      `transition-duration:${dur}ms;transition-delay:${delay}ms">${perfCardInner(b.item)}</div>`;
  }
  overlay.innerHTML = html;
  // 视频卡：从预判播放池取出直接播放（命中预缓冲，零起播延迟）
  overlay.querySelectorAll('[data-perf-video]').forEach((n) => {
    perfShowVideo(n.dataset.perfVideo, n);
  });
  // 预判：当前展示 + 牌堆未来序列，提前缓冲视频；旧帧视频脱离容器后暂停
  perfPrefetch([...picked.map((it) => it.path), ...perfUpcoming(list)]);
  perfPauseDetached();
  // 强制 reflow 后加 .on 触发入场过渡
  void overlay.offsetWidth;
  overlay.querySelectorAll('.perf-card').forEach((el) => el.classList.add('on'));
}

// ─── 模式3 阵列图案：弹出式，卡片随机整齐排列成图案（网格/条纹/团簇/环/菱形） ───
const ARRAY_PATTERNS = ['grid', 'rows', 'cols', 'cluster', 'ring', 'diamond'];

function startRandomArray() {
  perfShuffle(perfMedia());
  dealArrayFrame(); // 立即铺第一帧
  scheduleArrayTimer();
}

function scheduleArrayTimer() {
  if (perf.timer) { clearTimeout(perf.timer); perf.timer = 0; }
  const arm = (ms) => {
    perf.timer = setTimeout(() => {
      if (!perf.active || perf.mode !== 'array') return;
      if (perf.paused) { arm(250); return; }
      dealArrayFrame();
      arm(Math.max(500, (perfCfg().arrayInterval ?? 2) * 1000));
    }, ms);
  };
  arm(Math.max(500, (perfCfg().arrayInterval ?? 2) * 1000));
}

/**
 * 生成一帧图案布局：随机一种图案 + 随机数量/大小，返回 [{item,x,y,w,h}]
 * 所有图案都基于网格对齐，保证"随机但整齐"
 */
function arrayPatternLayout(picked, W, H) {
  const pattern = ARRAY_PATTERNS[Math.floor(Math.random() * ARRAY_PATTERNS.length)];
  const pad = 24, gap = 10;
  const availW = W - pad * 2, availH = H - pad * 2;
  const n = picked.length;
  const boxes = [];
  // 通用网格定位：rows × cols 均分布置，返回 cell 中心与尺寸
  const gridCells = (rows, cols, regionW, regionH, offX = 0, offY = 0) => {
    const cw = (regionW - (cols - 1) * gap) / cols;
    const ch = (regionH - (rows - 1) * gap) / rows;
    const cells = [];
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < cols; c++)
        cells.push({ x: offX + c * (cw + gap), y: offY + r * (ch + gap), w: cw, h: ch });
    return cells;
  };
  if (pattern === 'grid') {
    // 均分网格：行列数随机（2-4 列，1-3 行），卡数 = 行×列
    const cols = Math.max(2, Math.min(4, Math.ceil(Math.sqrt(n))));
    const rows = Math.max(1, Math.ceil(n / cols));
    const cells = gridCells(rows, cols, availW, availH, pad, pad);
    for (let i = 0; i < n; i++) boxes.push({ item: picked[i], ...cells[i] });
  } else if (pattern === 'rows' || pattern === 'cols') {
    // 横向条纹 / 纵向条纹：随机分带数（2-4），每带随机卡数
    const bands = 2 + Math.floor(Math.random() * 3); // 2-4
    const isRows = pattern === 'rows';
    const bandSize = (isRows ? availH : availW) / bands;
    let idx = 0;
    for (let b = 0; b < bands && idx < n; b++) {
      const inBand = Math.max(1, Math.round(n / bands)) + (b < n % bands ? 1 : 0);
      const cells = isRows
        ? gridCells(1, inBand, availW, bandSize - gap, pad, pad + b * bandSize)
        : gridCells(inBand, 1, bandSize - gap, availH, pad + b * bandSize, pad);
      for (let i = 0; i < inBand && idx < n; i++, idx++) boxes.push({ item: picked[idx], ...cells[i] });
    }
  } else if (pattern === 'cluster') {
    // 中央团簇：1 张大主卡（约 1/3 屏）居中，周围环绕小卡（环形排列）
    const mainW = availW * (0.28 + Math.random() * 0.08);
    const mainH = availH * (0.42 + Math.random() * 0.1);
    const mx = pad + (availW - mainW) / 2, my = pad + (availH - mainH) / 2;
    boxes.push({ item: picked[0], x: mx, y: my, w: mainW, h: mainH });
    const ringN = n - 1;
    if (ringN > 0) {
      const cx = pad + availW / 2, cy = pad + availH / 2;
      const rx = mainW / 2 + 90, ry = mainH / 2 + 90;
      const ringW = 130, ringH = 130;
      for (let i = 0; i < ringN; i++) {
        const a = (i / ringN) * Math.PI * 2 - Math.PI / 2;
        const x = cx + Math.cos(a) * rx - ringW / 2;
        const y = cy + Math.sin(a) * ry - ringH / 2;
        boxes.push({ item: picked[i + 1], x, y, w: ringW, h: ringH });
      }
    }
  } else if (pattern === 'ring') {
    // 环形阵列：卡片均匀分布在圆环上（半径自适应）
    const cx = pad + availW / 2, cy = pad + availH / 2;
    const radius = Math.min(availW, availH) * (0.3 + Math.random() * 0.1);
    const size = Math.max(90, Math.min(180, Math.floor((Math.min(availW, availH) * 0.8) / n)));
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 - Math.PI / 2;
      const x = cx + Math.cos(a) * radius - size / 2;
      const y = cy + Math.sin(a) * radius - size / 2;
      boxes.push({ item: picked[i], x, y, w: size, h: size });
    }
  } else if (pattern === 'diamond') {
    // 菱形阵列：1-2-3-2-1 或 2-3-2 等菱形行分布
    const rowsSeq = n <= 3 ? [n] : n <= 5 ? [1, n - 2, 1] : n <= 9 ? [1, 2, n - 6 >= 0 ? n - 6 : 2, 2, 1] : [2, 3, n - 10 >= 0 ? n - 10 : 3, 3, 2];
    const rows = rowsSeq.length;
    const maxInRow = Math.max(...rowsSeq);
    const cellH = (availH - (rows - 1) * gap) / rows;
    let idx = 0;
    for (let r = 0; r < rows && idx < n; r++) {
      const inRow = rowsSeq[r];
      const cellW = (availW - (maxInRow - 1) * gap) / maxInRow;
      const rowW = inRow * cellW + (inRow - 1) * gap;
      const startX = pad + (availW - rowW) / 2;
      const y = pad + r * (cellH + gap);
      for (let c = 0; c < inRow && idx < n; c++, idx++) {
        boxes.push({ item: picked[idx], x: startX + c * (cellW + gap), y, w: cellW, h: cellH });
      }
    }
  }
  // 最后按媒体真实宽高比修正每个框（保持整齐的同时让比例不畸形）
  for (const b of boxes) {
    const a = perfAspect(b.item);
    const ar = a.w / a.h;
    const boxAr = b.w / b.h;
    if (Math.abs(ar - boxAr) / boxAr > 0.4) {
      // 差异过大：以高度为基准收缩宽度（保持整齐行高，只调宽度）
      const newW = Math.min(b.w, b.h * ar);
      b.x += (b.w - newW) / 2;
      b.w = newW;
    }
  }
  return boxes;
}

/** 铺一阵列图案帧 */
async function dealArrayFrame() {
  const overlay = $('perfOverlay');
  const c = perfCfg();
  const list = perfMedia();
  const myFrame = (perf._frame = (perf._frame || 0) + 1);
  const W = window.innerWidth, H = window.innerHeight;
  // 随机数量：每次 6-14 张之间浮动（保证每次都不一样）
  const want = 6 + Math.floor(Math.random() * 9);
  const cand = perfCandidates(list, Math.max(want, 14));
  await Promise.all(cand.items.map(async (it) => {
    if (perfAspect(it).forced) { try { await loadThumb(it.path, it.kind, 512); } catch { /* 忽略 */ } }
  }));
  if (!perf.active || perf.mode !== 'array' || myFrame !== perf._frame) return;
  const picked = cand.items.slice(0, want);
  if (!picked.length) return;
  cand.consume(picked.length);
  const boxes = arrayPatternLayout(picked, W, H);
  const dur = Math.max(0, c.cardsFade ?? 450);
  // 每卡独立动画：随机开关开启则每卡随机，否则用统一设置
  const FX_LIST = ['zoomIn', 'zoomOut', 'slideUp', 'slideDown', 'slideLeft', 'slideRight', 'blur', 'rotateIn', 'expand', 'swing', 'fade'];
  let html = '';
  for (const b of boxes) {
    const anim = c.arrayRandomFx
      ? FX_LIST[Math.floor(Math.random() * FX_LIST.length)]
      : (c.arrayAnim || 'zoomIn');
    const delay = c.cardsSync && dur > 0 ? Math.round(Math.random() * (c.cardsSyncMax ?? 2000)) : 0;
    html += `<div class="perf-card" data-anim="${anim}" style="left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px;` +
      `transition-duration:${dur}ms;transition-delay:${delay}ms">${perfCardInner(b.item)}</div>`;
  }
  overlay.innerHTML = html;
  overlay.querySelectorAll('[data-perf-video]').forEach((n) => {
    perfShowVideo(n.dataset.perfVideo, n);
  });
  perfPrefetch([...picked.map((it) => it.path), ...perfUpcoming(list)]);
  perfPauseDetached();
  void overlay.offsetWidth;
  overlay.querySelectorAll('.perf-card').forEach((el) => el.classList.add('on'));
}

/** 快切跳动：优先跳到与当前视口无重叠的位置；内容不足一屏则纯随机 */
function jumpRandomViewport() {
  const viewH = scroller.clientHeight;
  const max = scroller.scrollHeight - viewH;
  if (max <= 0) return; // 一屏都装不满：无需跳
  const cur = scroller.scrollTop;
  // 无重叠区间：[0, cur - viewH] ∪ [cur + viewH, max]
  const lo = cur - viewH, hi = cur + viewH;
  const ranges = [];
  if (lo > 0) ranges.push([0, lo]);
  if (hi < max) ranges.push([hi, max]);
  let target;
  if (ranges.length) {
    const [a, b] = ranges[Math.floor(Math.random() * ranges.length)];
    target = a + Math.random() * (b - a);
  } else {
    target = Math.random() * max; // 卡片不够：忽略无重叠条件
  }
  scroller.scrollTop = target; // 快切，无平滑
  // 跳动后等虚拟列表完成重建（两帧）立即挂载新位置视频，不必等 250ms 防抖
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (perf.active && (perf.mode === 'array' || perf.mode === 'waterfall') && !perf.paused) setupAutoPreviews();
  }));
}

// ─── 模式4 幻灯片：1-2 张大图/视频轮流展示，Ken Burns / 平移 / 翻转 / 圆形展开等 ───
const SLIDE_FX = ['kenburns', 'panL', 'panR', 'fade', 'blur', 'flip', 'slideL', 'circle', 'blackout'];
let slideTurn = 0;
let slideDual = false; // 自动模式：当前是否双槽（竖版媒体左右并排）
function startSlideshow() {
  const list = perfSlideMedia();
  if (!list.length) { // 无媒体：提示并回退瀑布流，避免黑屏
    setStatus('当前目录没有可用于幻灯片的媒体', true);
    startPerfMode('waterfall');
    return;
  }
  perfShuffle(list);
  slideTurn = 0;
  slideDual = false;
  const overlay = $('perfOverlay');
  // 0 = 自动：按媒体方向动态切换——竖版媒体左右并排 2 张，横版媒体单张全屏；
  // 强制 2 张时按屏幕方向排列（竖屏窗口上下、横屏窗口左右）
  const cfgN = perfCfg().slideCount | 0;
  const auto = cfgN === 0;
  const portrait = window.innerHeight > window.innerWidth;
  const n = auto ? 2 : Math.min(2, Math.max(1, cfgN)); // 自动模式常驻双槽，按媒体方向显隐
  overlay.innerHTML = '';
  for (let i = 0; i < n; i++) {
    const slot = document.createElement('div');
    slot.className = 'slide-slot';
    if (!auto && n === 2) {
      if (portrait) { slot.style.top = i === 0 ? '0' : '50%'; slot.style.height = '50%'; }
      else { slot.style.left = i === 0 ? '0' : '50%'; slot.style.width = '50%'; }
    }
    overlay.appendChild(slot);
  }
  // 首轮上片：自动模式走 slideTick（按首个媒体方向定单/双槽），固定模式每格先上一张
  if (auto) { layoutSlideSlots(overlay, false); slideTick(overlay, list); }
  else overlay.querySelectorAll('.slide-slot').forEach((s) => swapSlide(s, list));
  perfPrefetch(perfUpcoming(list, 8));
  if (perf.timer) clearInterval(perf.timer);
  perf.timer = setInterval(() => {
    if (perf.paused) return;
    slideTick(overlay, list);
  }, Math.max(500, (perfCfg().slideInterval ?? 5) * 1000));
}

/** 自动模式槽位布局：双槽=左右各半（竖版媒体并排），单槽=全屏（另一槽隐藏） */
function layoutSlideSlots(overlay, dual) {
  overlay.querySelectorAll('.slide-slot').forEach((s, i) => {
    s.style.top = '0'; s.style.height = '100%';
    if (dual) { s.style.display = ''; s.style.left = i === 0 ? '0' : '50%'; s.style.width = '50%'; }
    else { s.style.display = i === 0 ? '' : 'none'; s.style.left = '0'; s.style.width = '100%'; }
  });
}

/** 每个间隔换一次片：固定模式轮槽；自动模式先看媒体方向，竖版切双槽、横版切单槽。
 *  fillOnly=true 表示首轮补位：不再翻转布局，避免一次 tick 内单/双槽来回跳导致两张叠在同一槽 */
function slideTick(overlay, list, fillOnly) {
  const slots = overlay.querySelectorAll('.slide-slot');
  if (!slots.length) return;
  const auto = (perfCfg().slideCount | 0) === 0;
  if (auto) {
    const item = perfNext(list);
    if (!item) return;
    const a = perfAspect(item);
    let wantDual = fillOnly ? slideDual : a.h > a.w; // 竖版媒体：候选左右并排两张
    // 宽度预算：两张并排按屏高折算的自然宽度之和超出屏宽（预留边距与 Ken Burns 运动余量）时，只显示一张
    if (wantDual && !fillOnly) {
      const otherPath = slideDual ? slots[1 - (slideTurn % 2)]?.dataset.path : null;
      const otherItem = otherPath ? list.find((x) => x.path === otherPath) : null;
      const oa = otherItem ? perfAspect(otherItem) : a; // 尚无同伴时按两张同宽估算
      const sumW = window.innerHeight * (a.w / a.h + oa.w / oa.h);
      if (sumW > window.innerWidth * 0.85) wantDual = false;
    }
    if (!fillOnly && wantDual !== slideDual) {
      slideDual = wantDual;
      layoutSlideSlots(overlay, slideDual);
      slideTurn = 0;
      if (!slideDual) {
        // 双槽切单槽：摘下另一槽媒体（视频脱离后由下方 perfPauseDetached 统一暂停）
        const extra = slots[1];
        const m = extra.querySelector('.slide-img');
        if (m) m.remove();
        delete extra.dataset.path;
      }
    }
    const target = slots[slideTurn % (slideDual ? 2 : 1)];
    target.dataset.path = item.path; // 同步占位标记，防止补位判断在视频异步上片前误判空槽
    swapSlide(target, list, item);
    slideTurn++;
    // 刚切成双槽时另一侧还是空的，立即补一张（补位不再翻转布局），避免半屏空白一个间隔
    if (slideDual && !slots[1].dataset.path) slideTick(overlay, list, true);
  } else {
    swapSlide(slots[slideTurn % slots.length], list);
    slideTurn++;
  }
  perfPrefetch(perfUpcoming(list, 8));
  perfPauseDetached();
}

/** 在指定幻灯片槽位替换一个媒体：新图/视频带效果入场，旧媒体过渡后移出（视频回池暂停） */
async function swapSlide(slot, list, forcedItem) {
  const c = perfCfg();
  // 随机图片开启：从预加载随机队列取（已提前加载，无白闪）
  let item = forcedItem;
  if (!item) {
    if (c.slideRandom) {
      const got = perfRandomQueue('_slideQueue', list, 1);
      item = got[0];
    } else {
      item = perfNext(list);
    }
  }
  if (!item) return;
  // 随机动画开关开启：每张独立抽一种；否则用固定效果
  const fx = c.slideRandomFx !== false
    ? SLIDE_FX[Math.floor(Math.random() * SLIDE_FX.length)]
    : (c.slideEffect || 'kenburns');
  const dur = Math.max(0, (c.slideDuration ?? 0.9) * 1000);
  // 多格时每格隔 N 个间隔才轮一次：运镜时长按每格实际停留计算，保持持续运镜
  // 只数可见槽（自动单槽模式下另一槽只是 display:none，不该计入）
  const slotN = Array.from(slot.parentElement.querySelectorAll('.slide-slot')).filter((s) => s.style.display !== 'none').length || 1;
  const holdMs = (c.slideInterval ?? 5) * 1000 * slotN;

  let media;
  if (item.kind === 'video') {
    const e = await perfEnsureVideo(item.path);
    if (!e || !perf.active || !slot.isConnected) return;
    media = e.v; // 复用预判池中已缓冲的视频，搬到槽位即播
  } else {
    media = document.createElement('img');
    media.draggable = false;
    media.decoding = 'async';
    media.src = perfFullSrc(item);
  }
  const old = slot.querySelector('.slide-img');
  if (old) {
    if (old.tagName === 'VIDEO') {
      old._perfWrap?.remove();
      old._perfWrap = null;
      old._perfCtrl = null;
      old.remove();          // 池视频：立即脱离，随后统一暂停
    }
    else { old.classList.add('leave'); setTimeout(() => old.remove(), dur + 100); }
  }
  // 清掉槽位里可能残留的旧热区/控制条（视频→图片切换等情况）
  slot.querySelector('.perf-ctrl-wrap')?.remove();
  media.removeAttribute('style');
  media.className = `slide-img fx-${fx}`;
  // Ken Burns 类动画时长 = 停留时长（缓慢运镜）；其余 = 过渡时长
  const animMs = (fx === 'kenburns' || fx === 'panL' || fx === 'panR') ? Math.max(dur, holdMs) : dur;
  media.style.animationDuration = animMs + 'ms';
  media.style.setProperty('--slide-dur', dur + 'ms');
  // Ken Burns 推近：每次随机运镜焦点，画面更有变化
  if (fx === 'kenburns') {
    media.style.transformOrigin = `${20 + Math.random() * 60}% ${20 + Math.random() * 60}%`;
  }
  slot.appendChild(media);
  slot.dataset.path = item.path;
  if (item.kind === 'video') {
    media.muted = c.mute !== false;
    // 悬浮控制条（进度/音量），与画廊/全屏查看器进度同步
    perfAttachCtrl(media, item.path, slot);
    media.play().catch(() => {});
  }
}

// ─── 模式5 封面流（Cover Flow）：卡片与媒体绑定，推进时整排平滑横向流动 ───
function coverVisible() { return Math.max(2, Math.min(4, perfCfg().coverSideCount ?? 3)); }
let coverCenter = 0;
let coverStage = null;
let coverList = [];
let coverCards = new Map(); // idx（媒体在本轮序列中的位置）-> 卡片对象；卡随媒体走
let coverPrevCenter = -99;
const coverPreloadSet = new Set(); // 已预加载的图片 URL

function startCoverFlow() {
  const list = perfMedia();
  if (!list.length) { startPerfMode('waterfall'); return; }
  if (!perfCfg().coverRandom) perfShuffle(list); // 随机图片关闭时按洗牌顺序播放
  coverList = list;
  coverCenter = 0;
  coverPrevCenter = -99;
  coverCards = new Map();
  coverPreloadSet.clear();
  perf._coverQueue = null; // 随机图片队列会动态重建
  const overlay = $('perfOverlay');
  overlay.innerHTML = '<div class="cover-stage"></div>';
  coverStage = overlay.querySelector('.cover-stage');
  renderCover();
  if (perf.timer) clearInterval(perf.timer);
  perf.timer = setInterval(() => {
    if (perf.paused) return;
    if (perfCfg().coverRandom) {
      // 随机图片：从预加载随机队列取出新的中央媒体（已提前加载，无白闪）
      const got = perfRandomQueue('_coverQueue', list, coverVisible() * 2 + 3);
      // 重建 coverList 为这个随机批次
      coverList = got;
      coverCenter++;
      if (coverCenter >= coverList.length) {
        coverCenter = 0;
        for (const card of coverCards.values()) card.el.remove();
        coverCards.clear();
        perfClearVideos();
        coverPreloadSet.clear();
      }
      renderCover();
    } else {
      coverCenter++;
      if (coverCenter >= list.length) {
        // 一轮结束：序列重排，旧卡整体清空重建，避免 idx→媒体映射突变造成的错帧
        for (const card of coverCards.values()) card.el.remove();
        coverCards.clear();
        perfClearVideos();
        coverPreloadSet.clear();
        if (!perfCfg().coverRandom) perfShuffle(list);
        coverCenter = 0;
      }
      renderCover();
    }
  }, Math.max(500, (perfCfg().coverInterval ?? 2.5) * 1000));
}

/** 预加载即将成为中央/侧边的图片进内存，减少切换白闪 */
function coverPreload(idxList) {
  for (const idx of idxList) {
    if (idx < 0 || idx >= coverList.length) continue;
    const item = coverList[idx];
    if (item.kind !== 'image') continue;
    const src = perfFullSrc(item);
    if (!src || coverPreloadSet.has(src)) continue;
    coverPreloadSet.add(src);
    const im = new Image();
    im.decoding = 'async';
    im.src = src;
  }
}

/** 卡框尺寸：在（中央 90vw×92vh，侧位 0.72 倍）最大框内按媒体比例等比贴合，边框即媒体边界 */
function coverApplySize(card, ar, atCenter) {
  if (!ar || ar <= 0 || !isFinite(ar)) return;
  card.ar = ar;
  const k = atCenter ? 1 : 0.72;
  const maxW = window.innerWidth * 0.9 * k;
  const maxH = window.innerHeight * 0.92 * k;
  let h = maxH, w = h * ar;
  if (w > maxW) { w = maxW; h = w / ar; }
  card.el.style.width = `${w.toFixed(1)}px`;
  card.el.style.height = `${h.toFixed(1)}px`;
}

/** 按相对中央的偏移写位移/旋转/透明度（CSS transition 负责平滑补间）
 *  间距/深度/旋转随 coverSideCount 自适应；中央卡加正向 Z 提升，确保它在所有侧卡前面
 *  （侧卡 rotateY 后其近端边缘可能越过 Z=0 平面，必须把中央卡主动推到更前） */
function coverPlace(card, o) {
  const V = coverVisible();
  const abs = Math.min(V + 1, Math.abs(o));
  const inView = Math.abs(o) <= V;
  card.el.style.opacity = inView ? String(1 - Math.min(V, abs) * 0.22) : '0';
  card.el.style.zIndex = String(10 - Math.min(V, abs));
  // V=2 → 间距 38vw / 深度 260 / 旋转 46°；V=4 → 间距 22vw / 深度 150 / 旋转 32°
  const spacing = 46 - V * 6;       // vw 间距
  const depth = 320 - V * 42;       // px z 深度（每后退一级）
  const tilt = 54 - V * 5;          // 旋转角
  const tx = o * spacing;
  // 中央卡前置 80px，离中央越近侧卡越靠前，越远越后退（层级感）
  const tz = o === 0 ? 80 : 80 - abs * depth - 60;
  const ry = o < 0 ? tilt : o > 0 ? -tilt : 0;
  const scale = o === 0 ? 1 : 1 - Math.min(V, abs) * 0.12;
  card.el.style.transform =
    `translate(-50%,-50%) translateX(${tx}vw) translateZ(${tz}px) rotateY(${ry}deg) scale(${scale})`;
}

/** 创建一张与指定媒体绑定的卡片（尺寸/内容一次定型，之后只移动不变内容） */
function createCoverCard(idx) {
  const item = coverList[idx];
  const el = document.createElement('div');
  el.className = 'cover-card';
  el.innerHTML = '<div class="cover-inner"><img alt="" draggable="false"></div>';
  const inner = el.querySelector('.cover-inner');
  const img = el.querySelector('img');
  const card = { idx, el, inner, img, path: item.path, isVideo: item.kind === 'video', ar: 0 };
  const asp = perfAspect(item);
  coverApplySize(card, asp.w / asp.h, idx === coverCenter);
  img.addEventListener('load', () => {
    if (img.naturalWidth > 0) coverApplySize(card, img.naturalWidth / img.naturalHeight, card.idx === coverCenter);
  });
  if (item.kind === 'image') {
    img.src = perfFullSrc(item); // 图片走原文件，保证清晰
  } else {
    // 侧位视频用高清封面帧；滑到中央时才换成池视频直接播放
    const cached = thumbAny(item.path);
    if (cached) {
      img.src = cached.url;
      if (cached.w > 0) coverApplySize(card, cached.w / cached.h, idx === coverCenter);
    }
    loadThumb(item.path, item.kind, PERF_VIDEO_THUMB).then((t) => {
      if (t && card.path === item.path) {
        img.src = t.url;
        if (t.w > 0) coverApplySize(card, t.w / t.h, card.idx === coverCenter);
      }
    });
  }
  return card;
}

function renderCover() {
  const list = coverList;
  const wanted = new Set();
  const V = coverVisible();
  // 1) 目标范围 ±VISIBLE：已有卡移动到新偏移；新卡先放屏外再两帧归位（横向滑入）
  for (let idx = coverCenter - V - 1; idx <= coverCenter + V + 1; idx++) {
    if (idx < 0 || idx >= list.length) continue;
    wanted.add(idx);
    let card = coverCards.get(idx);
    if (!card) {
      card = createCoverCard(idx);
      card.idx = idx;
      coverCards.set(idx, card);
      const side = idx < coverCenter ? -1 : 1;
      coverPlace(card, side * (V + 1)); // 挂载即位于屏外
      coverStage.appendChild(card.el);
      requestAnimationFrame(() => requestAnimationFrame(() => coverPlace(card, idx - coverCenter)));
    } else {
      coverPlace(card, idx - coverCenter); // 同一张卡：偏移变化 → transition 平滑流动
    }
  }
  // 2) 离场卡：滑出屏外并淡出，过渡结束再移除
  for (const [idx, card] of Array.from(coverCards)) {
    if (!wanted.has(idx)) {
      const side = idx < coverCenter ? -1 : 1;
      coverPlace(card, side * (V + 1));
      card.el.style.opacity = '0';
      coverCards.delete(idx);
      setTimeout(() => card.el.remove(), 700);
    }
  }
  // 3) 中央视频进播放池；退到侧位的视频摘除并恢复封面；卡框随中央/侧位身份平滑缩放
  for (const card of coverCards.values()) {
    const atCenter = card.idx === coverCenter;
    const hasV = !!card.inner.querySelector('video');
    if (card.isVideo && atCenter && !hasV) {
      card.img.style.display = 'none';
      perfShowVideo(card.path, card.inner);
      const pv = card.inner.querySelector('video');
      if (pv) {
        const fit = () => { if (pv.videoWidth > 0) coverApplySize(card, pv.videoWidth / pv.videoHeight, true); };
        if (pv.readyState >= 1) fit();
        else pv.addEventListener('loadedmetadata', fit, { once: true });
      }
    } else if (card.isVideo && !atCenter && hasV) {
      const pv = card.inner.querySelector('video');
      pv?._perfWrap?.remove();
      if (pv) { pv._perfWrap = null; pv._perfCtrl = null; }
      pv?.remove(); // 脱离即由 perfPauseDetached 暂停
      card.img.style.display = '';
    }
    coverApplySize(card, card.ar, atCenter);
  }
  // 4) 新登基的中央卡：播放所选切换特效（作用于 inner，不影响卡片位移动画）
  //    触发方式：animation:none 内联重置 + reflow + 清空内联让 CSS 类接管 ——
  //    比 className 重写更可靠（同名类重复赋值时浏览器不一定重启动画）
  const centerCard = coverCards.get(coverCenter);
  if (centerCard && coverPrevCenter !== coverCenter) {
    const c = perfCfg();
    const COVER_FX_LIST = ['zoom', 'flip', 'slide', 'fade', 'rotate', 'zoomBlur', 'slideUp', 'flipX', 'elastic', 'curtain', 'glow'];
    const fx = c.coverRandomFx
      ? COVER_FX_LIST[Math.floor(Math.random() * COVER_FX_LIST.length)]
      : (c.coverEffect || 'zoom');
    const inner = centerCard.inner;
    inner.style.animation = 'none';         // 强制取消当前动画（如有）
    inner.className = 'cover-inner';        // 同步清掉 fx 类，避免残留
    void inner.offsetWidth;                 // 强制 reflow，让 animation:none 生效
    inner.style.animation = '';             // 清空内联 → CSS 类的 animation 属性接管
    inner.className = `cover-inner cover-pop fx-${fx}`;
  }
  // 退位卡清掉入场特效类与内联：下次登基时干净起步
  for (const card of coverCards.values()) {
    if (card.idx !== coverCenter) {
      if (card.inner.classList.contains('cover-pop') || card.inner.style.animation) {
        card.inner.style.animation = '';
        card.inner.className = 'cover-inner';
      }
    }
  }
  coverPrevCenter = coverCenter;
  perfPauseDetached();
  // 预判：中央 + 推进方向未来几张，提前缓冲，滑到即播
  const upcoming = [];
  for (let i = 0; i < 5 && coverCenter + i < list.length; i++) upcoming.push(list[coverCenter + i].path);
  perfPrefetch(upcoming);
  // 预加载当前可见 ±V+1 的临近图片进内存，减少中央卡切换白闪
  const V2 = coverVisible();
  const preloadIdx = [];
  for (let i = -V2 - 1; i <= V2 + 1; i++) preloadIdx.push(coverCenter + i);
  coverPreload(preloadIdx);
}

// ─── 模式6-9 公共辅助 ───
/** 洗牌牌堆逐张取号（mosaic / split / float / carousel 共用）：一轮取完自动重洗 */
function dealNextMedia(list) {
  if (!list.length) return null;
  if (perf.deckPos >= perf.deck.length) perfShuffle(list);
  return list[perf.deck[perf.deckPos++]];
}

/** 从牌堆取下一张「图片」（跳过视频项，最多试一整轮） */
function dealNextImage(list) {
  for (let i = 0; i < list.length; i++) {
    const it = dealNextMedia(list);
    if (it && it.kind === 'image') return it;
  }
  return null;
}

/** 视频摘除三件套（封面流同款）：控制条随元素摘除，元素脱离 DOM 回池由 perfPauseDetached 暂停 */
function perfDetachVideo(v) {
  v?._perfWrap?.remove();
  if (v) { v._perfWrap = null; v._perfCtrl = null; }
  v?.remove();
}

/** 视频格/视频槽的封面垫底：先显示缩略图，避免起播前黑块 */
function perfThumbCover(path, img) {
  const t = thumbAny(path);
  if (t?.url) { img.src = t.url; return; }
  loadThumb(path, 'video', 640).then((tt) => { if (tt?.url) img.src = tt.url; });
}

// ─── 模式6 3D 圆筒：卡片围成 3D 圆筒/多面体，步进 / 连续两种推进，可见卡视频自动起播 ───
let carCards = [];
let carRing = null;
let carGeo = { R: 0, cardW: 0, cardH: 0, step: 0, N: 0 };
let carIdx = 0;        // step 模式游标（持续递增，ring 角度 = -idx·step）
let carAngle = 0;      // 当前 ring 角度（度）；连续模式逐帧累加

function startCarousel() {
  const list = perfMedia();
  if (!list.length) { startPerfMode('waterfall'); return; }
  const c = perfCfg();
  // 牌堆：全部媒体（视频不再截池，参与量由「同时播放上限」约束）
  const deck = [...list];
  perfShuffle(deck);
  // 多面体形态：卡片按面法线组合成封闭立体整体翻滚，与圆筒运动完全分离
  if ((c.carouselShape || 'cylinder') === 'polyhedron') {
    startCarouselPoly(deck, c);
    return;
  }
  const overlay = $('perfOverlay');
  overlay.innerHTML = '';
  const stage = document.createElement('div');
  stage.className = 'car-stage';
  carRing = document.createElement('div');
  carRing.className = 'car-ring';
  stage.appendChild(carRing);
  overlay.appendChild(stage);
  // 圆筒：可见卡数推导环大小
  const V = Math.max(1, Math.min(3, c.carouselVisible ?? 2));
  carGeo.N = Math.min(2 * V + 3, 9); // 卡数封顶 9，避免小圆筒上卡过密
  carGeo.step = 360 / carGeo.N;
  carCards = [];
  for (let s = 0; s < carGeo.N; s++) {
    const el = document.createElement('div');
    el.className = 'car-card';
    el.innerHTML = '<div class="car-inner"><img alt="" draggable="false" decoding="async"></div>';
    carRing.appendChild(el);
    carCards.push({ el, inner: el.querySelector('.car-inner'), img: el.querySelector('img'), path: '', isVideo: false, slot: s, _hidden: false, _vid: false });
  }
  carIdx = c.carouselRandomStart ? Math.floor(Math.random() * carGeo.N) : 0;
  carAngle = -carIdx * carGeo.step;
  carLayout();
  carApplyRing(false); // 无过渡落位
  for (const card of carCards) carAssignContent(card, deck);
  if ((c.carouselSpin || 'step') === 'step') {
    carVisibleVideos(deck); // 立即起播可见视频
    scheduleCarouselTimer(deck);
  } else {
    perf.lastTs = performance.now();
    const tick = (ts) => {
      if (!perf.active || perf.mode !== 'carousel') return;
      const dt = Math.min(0.05, (ts - perf.lastTs) / 1000);
      perf.lastTs = ts;
      if (!perf.paused) {
        carAngle -= Math.max(0.5, perfCfg().carouselSpeed ?? 8) * dt;
        carApplyRing(false);
        carVisibleVideos(deck);
        carRecycle(deck);
      }
      perf.rafId = requestAnimationFrame(tick);
    };
    perf.rafId = requestAnimationFrame(tick);
  }
  perfPrefetch(carWanted(deck));
}

/** 步进定时器：推进一格游标（ring CSS transition 补间），刷新可见视频 */
function scheduleCarouselTimer(deck) {
  if (perf.timer) { clearInterval(perf.timer); perf.timer = 0; }
  perf.timer = setInterval(() => {
    if (!perf.active || perf.mode !== 'carousel') return;
    if (perf.paused) return;
    if ((perfCfg().carouselShape || 'cylinder') === 'polyhedron') {
      polyStepAnim(deck); // 多面体：整体复合翻转一步（转场明确）
      return;
    }
    carIdx++;
    carAngle = -carIdx * carGeo.step; // 必须重算：carApplyRing 读 carAngle，只递增游标不更新角度会导致步进不动
    carApplyRing(true);
    carVisibleVideos(deck);
    carRecycle(deck);
    perfPrefetch(carWanted(deck));
  }, Math.max(0.5, (perfCfg().carouselShape || 'cylinder') === 'polyhedron'
    ? (perfCfg().carouselPolyInterval ?? 6) // 多面体：每面切换间隔（独立滑块）
    : (perfCfg().carouselInterval ?? 6)) * 1000);
}

/** 计算卡框尺寸与圆筒半径（R 由卡宽推出，保证相邻卡不重叠）并定型各卡 */
function carLayout() {
  const vw = Math.max(30, Math.min(60, perfCfg().carouselWidth ?? 46));
  carGeo.cardW = window.innerWidth * vw / 100;
  carGeo.cardH = Math.min(window.innerHeight * 0.66, carGeo.cardW * 0.72);
  carGeo.R = (carGeo.cardW / 2) / Math.tan(Math.PI / carGeo.N);
  for (const card of carCards) {
    card.el.style.width = `${carGeo.cardW.toFixed(1)}px`;
    card.el.style.height = `${carGeo.cardH.toFixed(1)}px`;
    card.el.style.transform =
      `translate(-50%,-50%) rotateY(${card.slot * carGeo.step}deg) translateZ(${carGeo.R.toFixed(1)}px)`;
  }
}

function carApplyRing(animate) {
  if (!carRing) return;
  carRing.style.transition = animate ? 'transform 1s ease' : 'none';
  // ring 后推 R：正面卡落在 z≈0 平面，构图居中
  carRing.style.transform = `translateZ(${(-carGeo.R).toFixed(1)}px) rotateY(${carAngle.toFixed(2)}deg)`;
}

/** 归一化角度到 [-180, 180) */
function carNorm(a) { return ((a % 360) + 540) % 360 - 180; }

function carFrontSlotNow() {
  let best = 0, bd = 1e9;
  for (const card of carCards) {
    const d = Math.abs(carNorm(card.slot * carGeo.step + carAngle));
    if (d < bd) { bd = d; best = card.slot; }
  }
  return best;
}

/** 可见视频管理：面向观众（|角度|<90°）的视频卡按面向度升序起播（近者优先），
    受「同时播放视频数」上限约束；转背/隐藏后摘除恢复封面。card._vid 状态门控。 */
function carVisibleVideos(deck) {
  const limit = Math.max(1, Math.min(30, perfCfg().perfVidLimit ?? 6));
  const vis = carCards
    .filter((cd) => cd.isVideo)
    .map((cd) => ({ cd, facing: Math.abs(carNorm(cd.slot * carGeo.step + carAngle)) }))
    .sort((a, b) => a.facing - b.facing);
  let used = 0;
  for (const { cd, facing } of vis) {
    const want = facing < 90 && used < limit;
    if (want) used++;
    if (want && !cd._vid) {
      cd._vid = true;
      cd.img.style.display = 'none';
      perfShowVideo(cd.path, cd.inner);
    } else if (!want && cd._vid) {
      cd._vid = false;
      const pv = cd.inner.querySelector('video');
      if (pv) perfDetachVideo(pv);
      cd.img.style.display = '';
    }
  }
}

/** 转到背面（backface 不可见）的卡在穿越瞬间从牌堆换下一份内容 */
function carRecycle(list) {
  // 隐藏线 = backface 90° 再外推 0.35 步长，确保换装时卡已完全不可见
  const limit = 90 + carGeo.step * 0.35;
  for (const card of carCards) {
    const facing = Math.abs(carNorm(card.slot * carGeo.step + carAngle));
    const hidden = facing > limit;
    if (hidden && !card._hidden) {
      card._hidden = true;
      carAssignContent(card, list); // 只在「可见→隐藏」穿越时换一次，不逐帧刷新
    } else if (!hidden) {
      card._hidden = false;
    }
  }
}

/** 给环上卡分配牌堆下一份内容：图片=原图；视频=封面帧，转可见才由 carVisibleVideos 起播 */
function carAssignContent(card, deck) {
  if (card._vid) { // 换装前摘掉残留视频（防快速连续换装漏摘）
    card._vid = false;
    const pv = card.inner.querySelector('video');
    if (pv) perfDetachVideo(pv);
    card.img.style.display = '';
  }
  for (let i = 0; i < deck.length; i++) {
    const item = dealNextMedia(deck);
    if (!item) return;
    card.path = item.path;
    if (item.kind === 'video') {
      card.isVideo = true;
      perfThumbCover(item.path, card.img);
      // 隐藏态直接挂高清帧（loadThumb 队列并发受控），转正面前已就绪
      loadThumb(item.path, 'video', PERF_VIDEO_THUMB).then((t) => {
        if (t && card.path === item.path) card.img.src = t.url;
      });
    } else {
      card.isVideo = false;
      card.img.src = convertFileSrc(item.path);
    }
    return;
  }
}

/** 预判：中央 ±(V+1) 槽位的 path 序列 */
function carWanted(list) {
  const V = Math.max(1, Math.min(3, perfCfg().carouselVisible ?? 2));
  const front = carFrontSlotNow();
  const out = [];
  for (let k = -V - 1; k <= V + 1; k++) {
    const s = ((front + k) % carGeo.N + carGeo.N) % carGeo.N;
    const card = carCards.find((cd) => cd.slot === s);
    if (card?.path) out.push(card.path);
  }
  return out;
}

/** resize / 卡宽变化：重算半径与卡框并热应用（保持当前角度） */
function carResize() {
  if (!carRing) return;
  carLayout();
  carApplyRing(false);
}

// ─── 多面体形态：N 张卡按均匀面法线组合成封闭立体，整体复合翻滚（与圆筒运动分离） ───
let carPoly = null;
let carPolyGeo = { faces: [] }; // 每面 { n:法线, R:面心距, w, h, roll, clip }
let carPolyRot = { x: -18, y: 24 }; // 当前翻滚角（度）

function startCarouselPoly(deck, c) {
  const overlay = $('perfOverlay');
  overlay.innerHTML = '';
  const stage = document.createElement('div');
  stage.className = 'car-stage';
  carPoly = document.createElement('div');
  carPoly.className = 'car-poly';
  stage.appendChild(carPoly);
  overlay.appendChild(stage);
  const spec = polySolidSpec(c.carouselSolid || 'cube');
  carPolyGeo.faces = spec;
  carGeo.N = spec.length;
  carCards = [];
  for (let s = 0; s < carGeo.N; s++) {
    const el = document.createElement('div');
    el.className = 'car-card';
    el.innerHTML = '<div class="car-inner"><img alt="" draggable="false" decoding="async"></div>';
    carPoly.appendChild(el);
    carCards.push({ el, inner: el.querySelector('.car-inner'), img: el.querySelector('img'), path: '', isVideo: false, slot: s, _hidden: false, _vid: false });
  }
  polyLayout();
  for (const card of carCards) carAssignContent(card, deck);
  carPolyRot = { x: -18, y: 24 };
  polyApplyRot(false);
  polyRecycle(deck);
  polyVideosTick();
  if ((c.carouselSpin || 'step') === 'step') {
    scheduleCarouselTimer(deck); // 内部按形态分支：步进 = 整体复合翻转一步
  } else {
    perf.lastTs = performance.now();
    const tick = (ts) => {
      if (!perf.active || perf.mode !== 'carousel') return;
      const dt = Math.min(0.05, (ts - perf.lastTs) / 1000);
      perf.lastTs = ts;
      if (!perf.paused) {
        const sp = Math.max(0.5, perfCfg().carouselSpeed ?? 8) / 8; // 速度基准 8 → 1x
        carPolyRot.x += 5.3 * sp * dt;
        carPolyRot.y += 8.5 * sp * dt; // 双轴异速 → 复合翻滚
        polyApplyRot(false);
        polyRecycle(deck);
        polyVideosTick();
      }
      perf.rafId = requestAnimationFrame(tick);
    };
    perf.rafId = requestAnimationFrame(tick);
  }
  perfPrefetch(carCards.map((cd) => cd.path).filter(Boolean));
}

/** 立体规格引擎：按所选体式返回每面的 { n:法线, R:面心距, w, h, roll, clip }。
    支持五种柏拉图立体 + 长方体；卡片为「圆心盒」：盒尺寸 = 面外接圆直径 2ρ，
    clip polygon 按真实顶点在面内正视基下的方位精确编码（顶点落位误差 < 1e-5），
    roll=180 使内容视觉正立（180° 旋转非镜像，不破坏顶点落位）。 */
function polySolidSpec(solid) {
  const PHI = (1 + Math.sqrt(5)) / 2;
  const IPHI = 1 / PHI;
  const norm = (v) => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

  // 渲染映射：卡局部点 (a,b) → 世界 a·e1 + b·e2 + R·n（roll=0 时，e1/e2 与 polyLayout 的
  // rotateY(az) rotateX(-elv) 局部基一致）。故 clip 顶点编码 a=dot(p,e1)、b=dot(p,e2) 即精确落位；
  // 整体取反 (−a,−b) + roll=180 等价于卡面旋转半圈 → 内容正立且顶点集合不变。
  const face = (nRaw, vs) => {
    const n = norm(nRaw);
    const c = [0, 1, 2].map((k) => vs.reduce((s, v) => s + v[k], 0) / vs.length);
    const R = Math.hypot(c[0], c[1], c[2]);
    const az = Math.atan2(n[0], n[2]);
    const e1 = [Math.cos(az), 0, -Math.sin(az)];
    const e2 = cross(n, e1);
    const pts = vs.map((v) => { const p = sub(v, c); return [dot(p, e1), dot(p, e2)]; });
    const rho = Math.max(...pts.map((p) => Math.hypot(p[0], p[1])));
    const GROW = 1.003; // 微扩 0.3% 补偿 GPU 光栅化的共享棱半像素缝（相似放大，非重叠拼接）
    // 盒尺寸同步放大 GROW，顶点百分比按原始比例编码 → 实际多边形外扩 GROW 且不超出盒边界
    const clipPts = pts.map((p) => [(-p[0] / rho + 1) / 2 * 100, (-p[1] / rho + 1) / 2 * 100]);
    const clip = 'polygon(' + clipPts.map((p) => `${p[0].toFixed(3)}% ${p[1].toFixed(3)}%`).join(', ') + ')';
    return { n, R, w: 2 * rho * GROW, h: 2 * rho * GROW, roll: 180, clip };
  };
  // 通用面集：对每个法线取 dot 最大的顶点组（同分容差），按 (e1,e2) 面内极角排环序
  const buildFaces = (normalList, verts) => {
    return normalList.map((nRaw) => {
      const n = norm(nRaw);
      const scored = verts.map((v) => ({ v, d: dot(n, v) }));
      const maxd = Math.max(...scored.map((s) => s.d));
      let vs = scored.filter((s) => s.d > maxd - 1e-6).map((s) => s.v);
      const c = [0, 1, 2].map((k) => vs.reduce((s, v) => s + v[k], 0) / vs.length);
      const az = Math.atan2(n[0], n[2]);
      const e1 = [Math.cos(az), 0, -Math.sin(az)];
      const e2 = cross(n, e1);
      vs = vs.map((v) => { const p = sub(v, c); return { v, a: Math.atan2(dot(p, e2), dot(p, e1)) }; })
        .sort((x, y) => x.a - y.a).map((o) => o.v);
      return face(n, vs);
    });
  };
  const cubeSigns = [];
  for (const x of [1, -1]) for (const y of [1, -1]) for (const z of [1, -1]) cubeSigns.push([x, y, z]);
  const axisPairs = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  // 十二面体面法线 = 二十面体顶点方向；二十面体面法线 = 十二面体顶点方向（对偶）
  const dodecaVerts = [
    ...cubeSigns,
    ...[[0, PHI, IPHI], [0, PHI, -IPHI], [0, -PHI, IPHI], [0, -PHI, -IPHI],
      [IPHI, 0, PHI], [IPHI, 0, -PHI], [-IPHI, 0, PHI], [-IPHI, 0, -PHI],
      [PHI, IPHI, 0], [PHI, -IPHI, 0], [-PHI, IPHI, 0], [-PHI, -IPHI, 0]],
  ];
  const icosaVerts = [
    ...[[0, 1, PHI], [0, 1, -PHI], [0, -1, PHI], [0, -1, -PHI],
      [1, PHI, 0], [1, -PHI, 0], [-1, PHI, 0], [-1, -PHI, 0],
      [PHI, 0, 1], [PHI, 0, -1], [-PHI, 0, 1], [-PHI, 0, -1]],
  ];

  if (solid === 'tetra') {
    const verts = [[1, 1, 1], [1, -1, -1], [-1, 1, -1], [-1, -1, 1]];
    return buildFaces(verts.map((v) => [-v[0], -v[1], -v[2]]), verts); // 面法线 = 对顶点反向
  }
  if (solid === 'octa') return buildFaces(cubeSigns, axisPairs); // 面法线=卦限方向，顶点=轴
  if (solid === 'dodeca') return buildFaces(icosaVerts, dodecaVerts); // 12 五边形面
  if (solid === 'icosa') return buildFaces(dodecaVerts, icosaVerts); // 20 三角形面
  if (solid === 'cuboid') {
    const h = 0.75, v = 0.5, d = 0.575; // A×B×C = 1.5×1.0×1.15
    const verts = [];
    for (const x of [h, -h]) for (const y of [v, -v]) for (const z of [d, -d]) verts.push([x, y, z]);
    return buildFaces(axisPairs, verts); // 6 矩形面
  }
  return buildFaces(axisPairs, cubeSigns); // cube：6 正方形面
}

/** 多面体定型：整体缩放使最大面距 = 短边×大小比例；卡尺寸/裁剪/朝向来自 polySolidSpec */
function polyLayout() {
  const minDim = Math.min(window.innerWidth, window.innerHeight);
  const faces = carPolyGeo.faces;
  if (!faces.length) return;
  const baseR = Math.max(...faces.map((f) => f.R));
  const scale = minDim * (Math.max(12, Math.min(45, perfCfg().carouselPolySize ?? 27)) / 100) / baseR;
  for (let s = 0; s < carCards.length; s++) {
    const card = carCards[s];
    const f = faces[s];
    if (!f) continue;
    const n = f.n;
    const az = Math.atan2(n[0], n[2]) * 180 / Math.PI;
    const elv = Math.asin(Math.max(-1, Math.min(1, n[1]))) * 180 / Math.PI;
    card.el.style.width = `${(f.w * scale).toFixed(1)}px`;
    card.el.style.height = `${(f.h * scale).toFixed(1)}px`;
    if (f.clip) {
      card.el.style.clipPath = f.clip;
      card.el.style.webkitClipPath = f.clip;
    } else {
      card.el.style.clipPath = '';
      card.el.style.webkitClipPath = '';
    }
    // rotateY(方位角) rotateX(-仰角) rotateZ(形状方位) translateZ(R)：面法线转到 n，卡面朝外
    card.el.style.transform =
      `translate(-50%,-50%) rotateY(${az.toFixed(2)}deg) rotateX(${(-elv).toFixed(2)}deg) rotateZ(${f.roll.toFixed(2)}deg) translateZ(${(f.R * scale).toFixed(1)}px)`;
  }
}

/** 整体翻滚姿态 */
function polyApplyRot(animate) {
  if (!carPoly) return;
  carPoly.style.transition = animate ? 'transform 1s cubic-bezier(.45,.05,.2,1)' : 'none';
  carPoly.style.transform = `rotateX(${carPolyRot.x.toFixed(2)}deg) rotateY(${carPolyRot.y.toFixed(2)}deg)`;
}

/** 面法线经整体翻滚后的 z 分量：>0 朝观众（n' = Rx(x)·Ry(y)·n） */
function polyFaceZ(slot) {
  const f = carPolyGeo.faces[slot];
  if (!f) return 1;
  const n = f.n;
  const cy = Math.cos(carPolyRot.y * Math.PI / 180), sy = Math.sin(carPolyRot.y * Math.PI / 180);
  const vy = n[1], vz = -n[0] * sy + n[2] * cy;
  const cx = Math.cos(carPolyRot.x * Math.PI / 180), sx = Math.sin(carPolyRot.x * Math.PI / 180);
  return vy * sx + vz * cx;
}

/** 步进翻滚：随机复合翻转动作（转场明确），缓动结束后换装/刷新可见视频 */
function polyStepAnim(deck) {
  const moves = [[90, 0], [-90, 0], [0, 120], [0, -120], [72, 108], [-72, -108]];
  const mv = moves[Math.floor(Math.random() * moves.length)];
  carPolyRot.x += mv[0];
  carPolyRot.y += mv[1];
  polyApplyRot(true);
  setTimeout(() => {
    if (!perf.active || perf.mode !== 'carousel') return;
    if ((perfCfg().carouselShape || 'cylinder') !== 'polyhedron') return;
    polyRecycle(deck);
    polyVideosTick();
    perfPrefetch(carCards.map((cd) => cd.path).filter(Boolean));
  }, 1050);
}

/** 背面卡换装：世界 z < -0.5 视为不可见（面朝外，背向即完全看不见） */
function polyRecycle(deck) {
  for (const card of carCards) {
    const hidden = polyFaceZ(card.slot) < -0.5;
    if (hidden && !card._hidden) {
      card._hidden = true;
      carAssignContent(card, deck); // 只在「可见→隐藏」穿越时换一次
    } else if (!hidden) {
      card._hidden = false;
    }
  }
}

/** 可见视频管理（多面体）：朝前（z>0.25）按面向度降序起播，受同时播放上限约束 */
function polyVideosTick() {
  const limit = Math.max(1, Math.min(30, perfCfg().perfVidLimit ?? 6));
  const vids = carCards
    .filter((cd) => cd.isVideo)
    .map((cd) => ({ cd, z: polyFaceZ(cd.slot) }))
    .sort((a, b) => b.z - a.z);
  let used = 0;
  for (const { cd, z } of vids) {
    const want = z > 0.25 && used < limit;
    if (want) used++;
    if (want && !cd._vid) {
      cd._vid = true;
      cd.img.style.display = 'none';
      perfShowVideo(cd.path, cd.inner);
    } else if (!want && cd._vid) {
      cd._vid = false;
      const pv = cd.inner.querySelector('video');
      if (pv) perfDetachVideo(pv);
      cd.img.style.display = '';
    }
  }
}

/** 多面体 resize：重算几何定型（翻滚角保持） */
function polyResize() {
  if (!carPoly) return;
  polyLayout();
}

/** 窗口 resize 分发（表演中）：仅 float / carousel 需要手动适应 */
function perfResize() {
  if (perf.mode === 'float') {
    fltW = window.innerWidth;
    fltH = window.innerHeight;
  } else if (perf.mode === 'carousel') {
    if (carRing) carResize();
    else polyResize();
  } else if (perf.mode === 'tunnel') {
    tunResize();
  }
}

// ─── 模式7 活拼贴墙：CSS grid 铺满全屏，每格独立定时轮换，双层 crossfade ───
let mosCells = [];

function startMosaic() {
  const list = perfMedia();
  if (!list.length) { startPerfMode('waterfall'); return; }
  const c = perfCfg();
  perfShuffle(list);
  const overlay = $('perfOverlay');
  overlay.innerHTML = '';
  const grid = document.createElement('div');
  grid.className = 'mosaic-grid';
  const cols = Math.max(2, Math.min(8, c.mosaicCols ?? 4));
  const rows = Math.max(2, Math.min(6, c.mosaicRows ?? 3));
  grid.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
  grid.style.gridTemplateRows = `repeat(${rows}, 1fr)`;
  grid.style.gap = `${Math.max(0, c.mosaicGap ?? 8)}px`;
  overlay.appendChild(grid);
  const total = cols * rows;
  // 视频格：随机分配（上限 30，默认 6）
  const vidN = Math.max(0, Math.min(30, c.mosaicVideoCount ?? 6));
  const slots = Array.from({ length: total }, (_, i) => i);
  const vidSlots = new Set();
  for (let i = 0; i < vidN && slots.length; i++) {
    vidSlots.add(slots.splice(Math.floor(Math.random() * slots.length), 1)[0]);
  }
  const vidList = list.filter((it) => it.kind === 'video');
  perf._mosVidPos = 0;
  mosCells = [];
  for (let i = 0; i < total; i++) {
    const el = document.createElement('div');
    el.className = 'mosaic-cell';
    el.innerHTML = '<img class="mosaic-img" alt="" draggable="false" decoding="async">' +
      '<img class="mosaic-img top" alt="" draggable="false" decoding="async">';
    grid.appendChild(el);
    mosCells.push({
      el, imgs: [...el.querySelectorAll('img')], cur: 0, timer: 0,
      isVideo: vidSlots.has(i), video: null, busy: false, path: '',
    });
  }
  // 首轮铺满：图片格直接落位（无过渡），视频格垫封面后起播
  for (const st of mosCells) mosFillCell(st, list, vidList);
  // 每格独立定时器 + 随机相位（首个间隔 30%~100% 随机，避免全屏整齐划一地换片）
  perf._mosGen = (perf._mosGen || 0) + 1; // 换代号：本次启动的定时链与旧实例隔离
  const base = Math.max(0.5, c.mosaicInterval ?? 8);
  for (const st of mosCells) mosArmTimer(st, list, vidList, base * 1000 * (0.3 + Math.random() * 0.7));
  scheduleMosaicWave();
  // 景深聚焦：非 off 时立即挑一格，定时模式挂重挑链
  if ((perfCfg().mosaicFocus || 'off') !== 'off') mosFocusPick();
  scheduleMosaicFocus();
  perfPreloadMedia(perfUpcoming(list, 8));
}

/** 首轮铺满：图片格 base 层直接显示；视频格垫封面帧 + perfShowVideo 起播 */
function mosFillCell(st, list, vidList) {
  if (st.isVideo && vidList.length) {
    const item = vidList[perf._mosVidPos++ % vidList.length];
    st.path = item.path;
    perfThumbCover(item.path, st.imgs[0]);
    st.imgs[0].style.opacity = '1';
    perfShowVideo(item.path, st.el);
    st.video = st.el.querySelector('video');
    return;
  }
  const item = dealNextImage(list);
  if (!item) return;
  st.path = item.path;
  const img = st.imgs[0];
  img.style.transition = 'none';
  img.onload = () => { img.style.transition = ''; };
  img.src = convertFileSrc(item.path);
  img.style.opacity = '1';
  st.cur = 0;
}

/** 每格独立轮换定时器：间隔 ±30% 抖动（可关） */
function mosArmTimer(st, list, vidList, ms) {
  const gen = perf._mosGen || 0;
  st.timer = setTimeout(() => {
    if (gen !== (perf._mosGen || 0)) return; // 模式已切换/重启，整条链作废（防旧链复活误操作新格视频）
    if (!perf.active || perf.mode !== 'mosaic') return;
    if (perf.paused) { mosArmTimer(st, list, vidList, 250); return; }
    mosSwapCell(st, list, vidList);
    const base = Math.max(0.5, perfCfg().mosaicInterval ?? 8);
    const jitter = perfCfg().mosaicJitter ? 0.3 : 0;
    mosArmTimer(st, list, vidList, Math.max(500, base * 1000 * (1 + (Math.random() * 2 - 1) * jitter)));
  }, Math.max(250, ms));
}

/** 单格换片：视频格先摘旧视频再挂新（三件套）；图片格双层 crossfade（fade / zoom / none） */
function mosSwapCell(st, list, vidList) {
  if (st.isVideo && vidList.length) {
    if (st.video) { perfDetachVideo(st.video); st.video = null; }
    const item = vidList[perf._mosVidPos++ % vidList.length];
    st.path = item.path;
    perfShowVideo(item.path, st.el);
    st.video = st.el.querySelector('video');
    return;
  }
  if (st.busy) return; // 上一轮 crossfade 未完成，跳过本次
  const item = dealNextImage(list);
  if (!item || item.path === st.path) return;
  st.busy = true;
  const anim = perfCfg().mosaicAnim || 'fade';
  const instant = anim === 'none';
  const next = st.imgs[1 - st.cur];
  const cur = st.imgs[st.cur];
  // 换入层置顶：crossfade 期间上层不透明度爬升，底层不会透出背景
  next.style.zIndex = '2';
  cur.style.zIndex = '1';
  next.classList.remove('mos-zoom');
  if (instant) next.style.transition = 'none';
  next.onload = () => {
    st.busy = false;
    if (!perf.active || perf.mode !== 'mosaic') return;
    if (anim === 'zoom') next.classList.add('mos-zoom');
    next.style.opacity = '1';
    cur.style.opacity = '0';
    st.cur = 1 - st.cur;
    // 随机景深聚焦：每次换片完成后重挑聚焦格
    if ((perfCfg().mosaicFocus || 'off') === 'random') mosFocusPick();
    if (instant) requestAnimationFrame(() => { next.style.transition = ''; });
  };
  next.src = convertFileSrc(item.path);
  st.path = item.path;
}

/** 波浪刷新：按「格子中心距屏幕中心」排序，从中心向外每格错峰 80ms 换一轮 */
function scheduleMosaicWave() {
  const c = perfCfg();
  if (!c.mosaicWave) return;
  perf.timer = setTimeout(() => {
    if (!perf.active || perf.mode !== 'mosaic') return;
    if (perf.paused) { scheduleMosaicWave(); return; }
    const list = perfMedia();
    const vidList = list.filter((it) => it.kind === 'video');
    const cx = window.innerWidth / 2, cy = window.innerHeight / 2;
    const order = mosCells
      .map((st) => {
        const r = st.el.getBoundingClientRect();
        return { st, d: Math.hypot(r.left + r.width / 2 - cx, r.top + r.height / 2 - cy) };
      })
      .sort((a, b) => a.d - b.d);
    order.forEach((o, i) => {
      setTimeout(() => {
        if (perf.active && perf.mode === 'mosaic' && !perf.paused) mosSwapCell(o.st, list, vidList);
      }, i * 80);
    });
    scheduleMosaicWave();
  }, Math.max(30, c.mosaicWaveInterval ?? 60) * 1000);
}

/** 景深聚焦：随机挑一格保持清晰，其余格模糊降亮（主次感）。off 清除，random/timer 都随机挑格 */
function mosFocusPick() {
  if (!mosCells.length) return;
  const pick = mosCells[Math.floor(Math.random() * mosCells.length)];
  for (const st of mosCells) {
    st.el.classList.toggle('mos-focus', st === pick);
    st.el.classList.toggle('mos-blur', st !== pick);
  }
}
function mosFocusOff() {
  for (const st of mosCells) st.el.classList.remove('mos-focus', 'mos-blur');
}

/** 定时聚焦：固定间隔重挑聚焦格（随机聚焦由每格换片触发，见 mosSwapCell） */
function scheduleMosaicFocus() {
  const c = perfCfg();
  if ((c.mosaicFocus || 'off') !== 'timer') return;
  const tick = () => {
    perf._mosFocusTimer = setTimeout(() => {
      if (!perf.active || perf.mode !== 'mosaic') return;
      if (!perf.paused) mosFocusPick();
      tick();
    }, Math.max(1, c.mosaicFocusInterval ?? 10) * 1000);
  };
  tick();
}

// ─── 模式8 漂浮粒子流：单 rAF 积分驱动全部卡片，边界 wrap 换内容，深度分层 ───
let fltCards = [];
let fltW = 0, fltH = 0;

function startFloat() {
  const list = perfMedia();
  if (!list.length) { startPerfMode('waterfall'); return; }
  const c = perfCfg();
  perfShuffle(list);
  const overlay = $('perfOverlay');
  overlay.innerHTML = '';
  const stage = document.createElement('div');
  stage.className = 'float-stage';
  overlay.appendChild(stage);
  fltW = window.innerWidth;
  fltH = window.innerHeight;
  const n = Math.max(6, Math.min(24, c.floatCount ?? 12));
  const vidN = Math.max(0, Math.min(30, c.floatVideos ?? 6));
  const vidList = list.filter((it) => it.kind === 'video');
  const depthOn = c.floatDepth !== false;
  const blurOK = n <= 16; // 卡多时禁用 blur，保合成器帧率
  fltCards = [];
  for (let i = 0; i < n; i++) {
    const isVideo = i < vidN && vidList.length > 0;
    const item = isVideo ? vidList[i % vidList.length] : dealNextImage(list);
    if (!item) break;
    const el = document.createElement('div');
    el.className = 'float-card';
    el.innerHTML = '<img alt="" draggable="false" decoding="async">';
    stage.appendChild(el);
    // 深度：z∈[0,1] 越大越近 → 更快 / 更大 / 更实 / 更清晰（关深度时全部 z=1）
    const z = depthOn ? Math.random() : 1;
    const a = perfAspect(item);
    const w = fltW * (0.16 + Math.random() * 0.14) * (isVideo ? 1.15 : 1);
    const h = w / Math.max(0.2, a.w / a.h);
    const card = {
      el, path: item.path, isVideo, z,
      w, h,
      x: Math.random() * Math.max(1, fltW - w),
      y: Math.random() * Math.max(1, fltH - h),
      vx: (Math.random() < 0.5 ? -1 : 1) * (0.4 + Math.random() * 0.8),
      vy: (Math.random() < 0.5 ? -1 : 1) * (0.4 + Math.random() * 0.8),
      phase: Math.random() * Math.PI * 2,
      rotFreq: 0.3 + Math.random() * 0.5,
      spin: Math.max(0, Math.min(20, c.floatSpin ?? 8)),
      s: 0.55 + z * 0.45,
    };
    el.style.width = `${w.toFixed(1)}px`;
    el.style.height = `${h.toFixed(1)}px`;
    el.style.opacity = String(0.35 + z * 0.65);
    el.style.zIndex = String(Math.round(z * 100));
    if (blurOK && depthOn && z < 0.5) el.style.filter = `blur(${((0.5 - z) * 6).toFixed(1)}px)`;
    if (isVideo) {
      perfThumbCover(item.path, el.querySelector('img'));
      perfShowVideo(item.path, el);
    } else {
      el.querySelector('img').src = convertFileSrc(item.path);
    }
    fltCards.push(card);
  }
  // timer 轮换模式：定期给图片卡错峰换内容（视频卡循环播放，不参与轮换）
  if ((c.floatSwap || 'wrap') === 'timer') {
    if (perf.timer) clearInterval(perf.timer);
    perf.timer = setInterval(() => {
      if (!perf.active || perf.mode !== 'float' || perf.paused) return;
      fltCards.forEach((card, i) => {
        if (card.isVideo) return;
        setTimeout(() => {
          if (perf.active && perf.mode === 'float' && !perf.paused) fltSwapCard(card, list);
        }, i * 120);
      });
    }, Math.max(0.5, c.floatInterval ?? 10) * 1000);
  }
  perf.lastTs = performance.now();
  const tick = (ts) => {
    if (!perf.active || perf.mode !== 'float') return;
    const dt = Math.min(0.05, (ts - perf.lastTs) / 1000);
    perf.lastTs = ts;
    if (!perf.paused) floatIntegrate(dt, list);
    perf.rafId = requestAnimationFrame(tick);
  };
  perf.rafId = requestAnimationFrame(tick);
}

/** 单 rAF 积分：漂速 = 基础速度 × 深度系数（近快远慢），视频卡减半；wrap 换牌堆内容 */
function floatIntegrate(dt, list) {
  const c = perfCfg();
  const speed = Math.max(0.2, Math.min(3, c.floatSpeed ?? 1));
  const swapOnWrap = (c.floatSwap || 'wrap') === 'wrap';
  for (const card of fltCards) {
    const k = speed * (0.4 + card.z * 1.1) * (card.isVideo ? 0.5 : 1);
    card.x += card.vx * k * 60 * dt;
    card.y += card.vy * k * 60 * dt;
    card.phase += card.rotFreq * dt;
    const rot = Math.sin(card.phase) * card.spin; // 正弦摆动，不持续单向旋转
    let wrapped = false;
    if (card.x + card.w < -40) { card.x = fltW + 20; wrapped = true; }
    else if (card.x > fltW + 40) { card.x = -card.w - 20; wrapped = true; }
    if (card.y + card.h < -40) { card.y = fltH + 20; wrapped = true; }
    else if (card.y > fltH + 40) { card.y = -card.h - 20; wrapped = true; }
    if (wrapped && swapOnWrap && !card.isVideo) fltSwapCard(card, list);
    card.el.style.transform =
      `translate3d(${card.x.toFixed(1)}px,${card.y.toFixed(1)}px,0) rotate(${rot.toFixed(2)}deg) scale(${card.s.toFixed(3)})`;
  }
}

/** 给漂浮卡换牌堆下一张图（仅图片卡） */
function fltSwapCard(card, list) {
  const item = dealNextImage(list);
  if (!item || item.path === card.path) return;
  card.path = item.path;
  card.el.querySelector('img').src = convertFileSrc(item.path);
}

// ─── 模式9 时空隧道：三种结构（间隔排列/闭合管道/零碎宇宙空间）+ 中央飘移卡 ───
// 卡片向观众推进，媒体不足时按复用段位叠加镜像+颜色滤镜补满结构；视频仅进入起播点深度才播放
let tunCards = [];
let tunStage = null;
let tunWall = null;
let tunCoreBox = null;
let tunStarsEl = null;
let tunGeo = {
  shape: 'spaced', near: 800, far: 3300, span: 2500, R: 0, slotW: 0, slotH: 0, layerH: 0,
  edge: 0, ring: 0, rows: 0, ringK: 0, layers: 0, N: 0, tunRings: [], safeR: 0,
  coreN: 0, coreW: 0, coreGap: 0, coreSpan: 1, minDim: 0, coreFrontCard: null,
};

const TUN_SHAPE_LEGACY = { ring: 'round', pipe: 'round', spiral: 'spaced', elevator: 'space' }; // 旧配置值迁移
const TUN_PIPES = { round: 16, dodec: 12, hex: 6, quad: 4 }; // 闭合管道子形状 → 环向面数（round 用 16 面密排近似圆）
const TUN_GLITCH = [ // 科技失真池：偶尔少量随机出现
  'saturate(0) contrast(1.45) brightness(1.1)',
  'invert(.92) hue-rotate(160deg) saturate(1.4)',
  'contrast(1.8) saturate(1.8) hue-rotate(-30deg)',
  'saturate(0) invert(1) contrast(1.2)',
  'hue-rotate(90deg) saturate(2.2) contrast(1.3)',
];
const tunRand = (a, b) => a + Math.random() * (b - a);

/** 当前隧道类型（兼容旧配置值；pipe 拆分为 round/quad/hex/dodec 四种子形状） */
function tunShape() {
  const s = perfCfg().tunnelShape || 'spaced';
  return TUN_SHAPE_LEGACY[s] || s;
}
const tunIsPipe = (s) => s === 'round' || s === 'quad' || s === 'hex' || s === 'dodec';

/** 子模式独立参数（speed/count/videos/start 按形状各自记忆，缺失回落扁平字段兼容旧配置） */
function tunSubCfg(shape) {
  const c = perfCfg();
  const s = shape || tunShape();
  const sub = (c.tunnelSub && c.tunnelSub[s]) || {};
  return {
    speed: sub.speed ?? c.tunnelSpeed ?? 1,
    count: sub.count ?? c.tunnelCount ?? 14,
    videos: sub.videos ?? c.tunnelVideos ?? 6,
    start: sub.start ?? c.tunnelStart ?? 30,
    core: c.tunnelCoreVideos ?? 2, // 主轴同时播放张数（只播最前面几张）
    wall: c.tunnelWallVideos ?? 2, // 氛围卡同时播放上限
  };
}
function tunSetSub(key, val) {
  const c = ensurePerfCfg();
  const s = tunShape();
  if (!c.tunnelSub) c.tunnelSub = {};
  if (!c.tunnelSub[s]) c.tunnelSub[s] = {};
  c.tunnelSub[s][key] = val;
  if (key === 'speed') c.tunnelSpeed = val; // 双写扁平字段兜底
  else if (key === 'count') c.tunnelCount = val;
  else if (key === 'videos') c.tunnelVideos = val;
  else if (key === 'start') c.tunnelStart = val;
  saveCfg(); // 持久化到配置文件
}

/** 素材分配旗标：结构总槽位 > 素材数时，随机撒 ghost 占位（零散空缺），槽位内容此后固定
 *  存储 deck 索引（0..n-1）而非布尔值，-1 = ghost，避免 idx > deck.length 时 deck[idx] 越界 */
function tunDealFlags(total) {
  const deck = perf._tunDeck || [];
  const n = Math.min(deck.length, total);
  const arr = new Array(total).fill(-1);
  for (let i = 0; i < n; i++) arr[i] = i;
  for (let i = total - 1; i > 0; i--) {
    const j = (Math.random() * (i + 1)) | 0;
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  perf._tunFlags = arr;
}

function startTunnel() {
  const list = perfMedia();
  if (!list.length) { startPerfMode('waterfall'); return; }
  const c = perfCfg();
  perfShuffle(list);
  perf._tunDeck = list; // 牌堆：全部媒体轮转发牌，超出牌堆的卡按段位镜像/滤镜复用
  perf._tunDeal = 0;
  perf._tunT = 0; // 中央卡飘移相位时钟
  perf._tunFail = new Map(); // 位置 1/2 兜底：不可播路径的冷却表（避免反复抢占氛围卡）
  perf._tunPriorityUntil = 0; // 位置 1/2 让路窗口截止时间
  const overlay = $('perfOverlay');
  overlay.innerHTML = '';
  tunStage = document.createElement('div');
  tunStage.className = 'tun-stage';
  tunApplyVanish();
  tunStarsEl = null;
  if (c.tunnelStars !== false) { tunStarsEl = tunBuildStars(); tunStage.appendChild(tunStarsEl); }
  tunWall = document.createElement('div');
  tunWall.className = 'tun-world';
  tunGeo.coreN = Math.max(0, Math.min(14, c.tunnelCoreN ?? 6));
  tunGeo.coreFrontCard = null;
  tunCoreBox = null;
  if (tunGeo.coreN > 0) {
    tunCoreBox = document.createElement('div');
    tunCoreBox.className = 'tun-world core-world'; // 独立层序高于壁卡：主轴卡绝不被氛围卡遮挡
  }
  const fog = document.createElement('div');
  fog.className = 'tun-fog';
  const vig = document.createElement('div');
  vig.className = 'tun-vignette';
  tunStage.appendChild(tunWall);
  if (tunCoreBox) tunStage.appendChild(tunCoreBox);
  tunStage.appendChild(fog);
  tunStage.appendChild(vig);
  overlay.appendChild(tunStage);
  tunCards = [];
  tunPlanGroups(); // 依数量与形态做结构分组
  tunLayout();     // 几何定型
  tunDealFlags(tunIsPipe(tunGeo.shape) ? tunGeo.rows * tunGeo.ring : tunGeo.N); // 素材旗标：不足处零散 ghost
  tunBuildWall();
  tunBuildCore();
  for (const card of tunCards) tunApply(card, c);
  tunNeonFront(); // 开场即按进入时机点亮（暂停状态下也不等下一帧）
  perf.lastTs = performance.now();
  const tick = (ts) => {
    if (!perf.active || perf.mode !== 'tunnel') return;
    const dt = Math.min(0.05, (ts - perf.lastTs) / 1000);
    perf.lastTs = ts;
    if (!perf.paused) tunIntegrate(dt, perfCfg());
    perf.rafId = requestAnimationFrame(tick);
  };
  perf.rafId = requestAnimationFrame(tick);
}

/** 结构分组：闭合管道面数由子形状固定（排列形状不受数量影响）；间隔排列每层 ringK 张、末层余数；宇宙逐卡随机 */
function tunPlanGroups() {
  const g = tunGeo;
  const sub = tunSubCfg();
  g.shape = tunShape();
  g.N = Math.max(6, Math.min(36, sub.count ?? 14));
  if (tunIsPipe(g.shape)) {
    g.edge = TUN_PIPES[g.shape] || 16;
    g.ring = g.edge;
  } else if (g.shape === 'spaced') {
    g.ringK = Math.max(3, Math.min(8, Math.round(Math.sqrt(g.N / 2.2))));
    g.layers = Math.ceil(g.N / g.ringK);
  }
}

/** 几何定型：卡槽尺寸、筒半径、纵深（近端穿出/远端进入可设）、近端穿出点、中央卡尺寸与间隔 */
function tunLayout() {
  const g = tunGeo;
  const c = perfCfg();
  const vw = window.innerWidth, vh = window.innerHeight;
  g.minDim = Math.min(vw, vh);
  g.near = Math.max(300, Math.min(950, c.tunnelNearZ ?? 800)); // 近端穿出平面：z 越大离相机越近（屏幕贴脸才消失）
  const spanT = Math.max(1500, Math.min(6000, c.tunnelFarZ ?? 3300)) - g.near; // 远端进入距离 → 结构纵深
  if (tunIsPipe(g.shape)) {
    // 闭合管：宽 = 2R·tan(π/edge) 相邻卡四边精确相接，圈距 = 卡高上下严丝合缝；形状由面数决定与数量无关
    g.R = Math.max(250, Math.min(430, vw * 0.32));
    g.slotW = 2 * g.R * Math.tan(Math.PI / g.edge);
    g.slotH = g.slotW;
    g.rows = Math.max(3, Math.min(Math.floor(120 / g.edge), Math.round(spanT / g.slotH))); // 总卡数 ≤120 防面数多时卡顿
    g.span = g.rows * g.slotH;
  } else if (g.shape === 'spaced') {
    g.slotW = Math.max(170, Math.min(430, vw * 0.2));
    g.slotH = g.slotW * 0.95;
    g.layerH = Math.max(420, spanT / g.layers); // 层距由纵深/层数摊分（保留最小间隔）
    // 防纵深堆叠：卡高不超过层距 85%，超出则整体缩卡
    if (g.slotH > g.layerH * 0.85) { g.slotH = g.layerH * 0.85; g.slotW = g.slotH / 0.95; }
    // 防切向堆叠：弦长约束 R ≥ slotW/(2·sin(π/ringK))，相邻卡之间留 8% 缝
    g.R = Math.max(g.slotW / (2 * Math.sin(Math.PI / g.ringK)) * 1.08, g.minDim * 0.34);
    g.span = g.layers * g.layerH;
  } else { // space 宇宙空间
    // DEMO 碎片是小尺寸零碎残骸（30~180px）：卡体小才不会盖住中心
    g.slotW = Math.max(70, Math.min(210, vw * 0.09));
    g.R = g.minDim * 0.5; // 散布半径基准
    g.span = Math.max(1500, spanT);
    g.safeR = Math.max(g.minDim * 0.12, 130); // 屏幕投影安全区：氛围卡绝不进入主轴周围
  }
  g.far = g.near + g.span;
  // 中央卡：大小 / 间隔 / 数量
  g.coreW = g.minDim * (Math.max(8, Math.min(40, perfCfg().tunnelCoreSize ?? 16)) / 100);
  g.coreGap = Math.max(420, g.span / 7) * Math.max(0.4, Math.min(3, perfCfg().tunnelCoreGap ?? 1));
  g.coreSpan = Math.max(1, g.coreN * g.coreGap);
}

/** 建卡：统一结构（卡 > 媒体层 > 封面图），视频起播时 perfShowVideo 挂进媒体层；host 可指定挂载容器（管道环） */
function tunMakeCard(core, host) {
  const el = document.createElement('div');
  el.className = 'tun-card' + (core ? ' core' : '');
  el.innerHTML = '<div class="tun-media"><img alt="" draggable="false" decoding="async"></div>';
  (host || (core ? tunCoreBox : tunWall)).appendChild(el);
  const card = {
    el, media: el.querySelector('.tun-media'), img: el.querySelector('img'),
    core: !!core, kind: 'image', path: '', aspect: 1, z: 0, dealIdx: 0,
    _vid: false, lastOp: -1, lastBlur: -1,
    pre: 'translate(-50%,-50%)', tail: '',
  };
  tunCards.push(card);
  return card;
}

/** 发牌：主轴卡循环素材；氛围卡按旗标取真实素材，不足即 ghost 半透明占位（槽位内容固定不再轮换） */
/** 氛围卡滤镜（亮度+失真）：发光卡中签恒正常亮度 → 覆盖亮度滑块 */
function tunFxFilter(card, c) {
  let f = '';
  if (card._glow) f = 'brightness(1)';
  else {
    const br = Math.max(30, Math.min(150, c.tunnelWallBright ?? 100)) / 100;
    if (br !== 1) f = `brightness(${br.toFixed(2)})`;
  }
  if (card._glitch) f = (f ? f + ' ' : '') + card._glitch;
  return f;
}
/** 氛围卡发光/霓虹/失真抽奖：what = all|glow|neon|glitch。
 *  概率滑块改动时用单项 what 对已发牌的氛围卡即时重掷（氛围卡槽位内容固定、不回绕换装，只在发牌时抽一次等于滑块永远无效） */
function tunRollFx(card, what) {
  what = what || 'all';
  const c = perfCfg();
  if (what === 'all' || what === 'glow') {
    card._glow = Math.random() * 100 < Math.max(0, Math.min(100, c.tunnelGlowRate ?? 15));
    if (card._glow) {
      card.el.style.setProperty('--gh', String((Math.random() * 360) | 0));
      card.el.classList.add('glow-on'); // ::after 淡发光画在图片之上；外辉光走类
    } else {
      card.el.classList.remove('glow-on');
    }
  }
  if (what === 'all' || what === 'neon') {
    card._neon = Math.random() * 100 < Math.max(0, Math.min(100, c.tunnelNeonRate ?? 10)); // 独立抽奖，与发光互不影响
    if (card._neon) {
      card.el.style.setProperty('--nh', String((Math.random() * 360) | 0));
      card.el.classList.add('neon-on'); // ::before 覆盖层：霓虹描边画在图片之上
    } else {
      card.el.classList.remove('neon-on');
    }
  }
  if (what === 'all' || what === 'glitch') {
    const glR = Math.max(0, Math.min(100, c.tunnelGlitchRate ?? 3));
    card._glitch = Math.random() * 100 < glR ? TUN_GLITCH[(Math.random() * TUN_GLITCH.length) | 0] : null;
  }
  card.el.style.boxShadow = ''; // 外辉光改由 .glow-on 类驱动（随透明度衰减），清内联残留
  card.media.style.filter = tunFxFilter(card, c); // 亮度+失真即时上屏
}
/** 氛围卡透明度抽奖：随机不透明(中签恒1) > 随机透明(中签 35-75%) > 全局基础 → 中签覆盖透明度滑块。
 *  what = all|force|trans：单项重掷时保留另一项的既有结果（避免调透明度把不透明抽奖也洗掉） */
function tunRollOpacity(card, what) {
  what = what || 'all';
  const c = perfCfg();
  card.el.style.opacity = ''; // 透明度写 --op（图片/视频级），清 ghost 期 el 残留
  const wOp = Math.max(0, Math.min(100, c.tunnelWallOpacity ?? 100)) / 100;
  if (what === 'all' || what === 'force') {
    card._opForce = Math.random() * 100 < Math.max(0, Math.min(100, c.tunnelRandOpaque ?? 10)) ? 1 : null;
  }
  if (what === 'all' || what === 'trans') {
    card._transF = Math.random() * 100 < Math.max(0, Math.min(100, c.tunnelRandOpacity ?? 15)) ? (0.35 + Math.random() * 0.4) : 1;
  }
  card._opBase = card._opForce ?? wOp * (card._transF ?? 1);
  card.lastOp = -1; // 强制重写透明度
}
/** 概率滑块即时生效：对已发出的氛围卡重掷指定抽奖并立刻上屏（ghost 无媒体只随全局透明度，跳过） */
function tunRerollWall(what) {
  if (!tunCards.length) return;
  for (const card of tunCards) {
    if (card.core || card.kind === 'ghost') continue;
    if (what === 'force' || what === 'trans') tunRollOpacity(card, what);
    else tunRollFx(card, what);
  }
  tunRetint(); // 同步上屏（按已存旗标重组，不重掷；暂停时也即时可见）
}

function tunAssign(card, idx) {
  const deck = perf._tunDeck || [];
  if (!deck.length) return;
  if (idx === undefined) idx = card.dealIdx = perf._tunDeal++;
  card.dealIdx = idx;
  if (!card.core) { // 氛围卡：旗标存储 deck 索引（-1 = ghost）
    const flags = perf._tunFlags;
    const fi = (!flags || idx >= flags.length) ? -1 : flags[idx];
    if (fi < 0) { tunGhost(card); return; }
    card._deckIdx = fi; // 记录对应的 deck 索引
  }
  const item = deck[card.core ? idx % deck.length : card._deckIdx]; // 主轴循环素材，氛围卡按旗标索引
  card.kind = item.kind;
  card.path = item.path;
  card._vidSkipUntil = 0; // 换装后清掉上次内容的挂载冷却
  const a = perfAspect(item);
  card.aspect = Math.max(0.2, a.w / a.h);
  card.el.classList.remove('ghost');
  card.media.style.display = '';
  card.el.style.background = '';
  card.media.style.transform = '';
  if (card.core) {
    tunNeonOff(card); // 回绕换装 = 旧生命周期结束：霓虹随卡消失（越过进入时机后由 tunNeonFront 重新点亮）
    card.media.style.filter = '';
    card.el.style.boxShadow = ''; // 主轴辉光交由霓虹描边机制接管
  } else {
    // 氛围卡：发光/霓虹/失真独立抽奖（中签覆盖亮度），随机不透明/透明抽奖（中签覆盖透明度）
    tunRollFx(card, 'all');
    tunRollOpacity(card, 'all');
  }
  if (item.kind === 'video') perfThumbCover(item.path, card.img);
  else card.img.src = convertFileSrc(item.path);
  if (card.core) { // 主轴卡异步校准真实宽高比后重定型，保证内容完整不裁切
    perfEnsureAspect(item).then(() => {
      if (card.path !== item.path) return;
      const ra = perfAspect(item);
      if (ra.forced) return;
      const na = Math.max(0.2, ra.w / ra.h);
      if (Math.abs(na - card.aspect) > 0.01) {
        card.aspect = na;
        tunPose(card);
        tunApply(card, perfCfg());
      }
    }).catch(() => {});
  }
}

/** ghost 占位卡：半透明随机色渐变，无媒体不参与播放 */
function tunGhost(card) {
  card.kind = 'ghost';
  card.path = '';
  card.aspect = 1;
  card.el.classList.add('ghost');
  card.media.style.display = 'none';
  card.media.style.filter = '';
  card.media.style.transform = '';
  card.el.style.boxShadow = '';
  const h = (Math.random() * 360) | 0;
  card.el.style.background = `linear-gradient(160deg, hsla(${h},80%,62%,.30), hsla(${(h + 50) % 360},80%,34%,.10))`;
  card.el.style.opacity = ''; // 清 ambient 期残留（ambient 透明度写 --op，不再走 el）
  // ghost 也吃全局氛围透明度（发牌即按当前配置定基，重启后滑块值依然生效）
  card._opForce = null;
  card._transF = 1;
  card._opBase = Math.max(0, Math.min(100, perfCfg().tunnelWallOpacity ?? 100)) / 100;
  card.lastOp = -1; // 强制下帧重写透明度
}

/** 姿态静态部分：尺寸 + 预拼 transform 头尾（每帧只插 z，降低字符串开销） */
function tunPose(card) {
  const g = tunGeo;
  if (card.core) {
    card.el.style.width = g.coreW.toFixed(1) + 'px';
    card.el.style.height = (g.coreW / card.aspect).toFixed(1) + 'px';
    return;
  }
  if (tunIsPipe(g.shape)) {
    // 切向贴壁卡（DEMO 同款）：rotateZ 转到角度 → translateY 推到半径 → rotateX 让卡面法线指向管轴。
    // 管道卡全静态：transform 必须在这里直接写上（tunApply 对管道卡 return，不写样式），
    // 卡高沿管轴方向（rotateX(90°) 后局部 Y → 世界 Z），推进由整圈容器的 translateZ 负责
    card.el.style.width = g.slotW.toFixed(1) + 'px';
    card.el.style.height = g.slotH.toFixed(1) + 'px';
    card.el.style.transform =
      `translate(-50%,-50%) rotateZ(${card.phi.toFixed(4)}rad) translateY(${g.R.toFixed(1)}px) rotateX(90deg)`;
  } else if (g.shape === 'spaced') {
    card.el.style.width = g.slotW.toFixed(1) + 'px';
    card.el.style.height = g.slotH.toFixed(1) + 'px';
    const x = Math.cos(card.phi) * g.R, y = Math.sin(card.phi) * g.R;
    card.pre = `translate(-50%,-50%) translate3d(${x.toFixed(1)}px,${y.toFixed(1)}px,0)`;
    card.tail = ` rotateZ(${(card.phi - Math.PI / 2).toFixed(4)}rad) rotateX(90deg)`;
  } else { // space：零碎碎片（随机小尺寸 + 外围散布），按媒体真实比例定型
    const w = g.slotW * (card.sz || 1);
    card.el.style.width = w.toFixed(1) + 'px';
    card.el.style.height = (w / card.aspect).toFixed(1) + 'px';
    card.pre = `translate(-50%,-50%) translate3d(${card.sx.toFixed(1)}px,${card.sy.toFixed(1)}px,0)`;
    card.tail = ` rotateZ(${card.rz.toFixed(1)}deg) rotateX(${card.rx.toFixed(1)}deg) rotateY(${card.ry.toFixed(1)}deg)`;
  }
}

function tunBuildWall() {
  const g = tunGeo;
  if (tunIsPipe(g.shape)) {
    // 闭合管：每环一个容器，卡完全静态（四边相接由 2R·tan(π/edge) 保证），推进只写整圈容器 translateZ
    g.tunRings = [];
    for (let l = 0; l < g.rows; l++) {
      const ringEl = document.createElement('div');
      ringEl.className = 'tun-ring';
      tunWall.appendChild(ringEl);
      const ring = { el: ringEl, cards: [], z: g.near - l * g.slotH, lastOp: -1 };
      ringEl.style.transform = `translateZ(${ring.z.toFixed(1)}px)`; // 初始姿态立即落位，避免首帧堆叠
      for (let r = 0; r < g.ring; r++) {
        const card = tunMakeCard(false, ringEl);
        tunAssign(card);
        card.ring = ring;
        card.phi = (r / g.ring) * Math.PI * 2; // 多边形/圆管四边精确相接，无随机偏移
        tunPose(card);
        card.z = ring.z;
        ring.cards.push(card);
      }
      g.tunRings.push(ring);
    }
  } else if (g.shape === 'spaced') {
    let idx = 0;
    for (let l = 0; l < g.layers; l++) {
      const cnt = Math.min(g.ringK, g.N - idx); // 末层余数
      for (let r = 0; r < cnt; r++, idx++) {
        const card = tunMakeCard(false);
        card.el.classList.add('fit-contain'); // 间隔排列：媒体完整显示不裁剪
        tunAssign(card);
        card.phi = (r / cnt) * Math.PI * 2 + tunRand(-0.05, 0.05);
        tunPose(card);
        card.z = g.near - (l + 0.5 + tunRand(-0.07, 0.07)) * g.layerH; // 轻微深度抖动防死板，±7% 不会与相邻层堆叠
      }
    }
  } else { // space 宇宙空间：外围散布，少量卡自转 + 自漂移
    for (let i = 0; i < g.N; i++) {
      const card = tunMakeCard(false);
      tunAssign(card);
      // 氛围卡只散布在外围（半径带外移），配合投影安全区绝不进入中心与主轴卡抢位置
      const phi = tunRand(0, Math.PI * 2), rF = tunRand(0.7, 1.4);
      card.sz = tunRand(0.55, 1.25); // 每卡随机尺寸系数：零碎残骸感
      card.sx = Math.cos(phi) * g.R * rF;
      card.sy = Math.sin(phi) * g.R * rF;
      card.rz = tunRand(-38, 38);
      card.rx = tunRand(-30, 30);
      card.ry = tunRand(-30, 30);
      if (Math.random() < 0.3) { // 少量卡带自转/自漂移（速率由「宇宙自转漂移」设置缩放）
        card.spinRz = tunRand(-1, 1); card.spinRx = tunRand(-1, 1); card.spinRy = tunRand(-1, 1);
        card.dx = tunRand(-1, 1); card.dy = tunRand(-1, 1);
      }
      tunPose(card);
      card.z = g.near - (i + tunRand(0.15, 0.85)) * (g.span / g.N);
    }
  }
}

/** 中央卡：始终面向相机，从消失点飘移飞出（双频利萨如 + 第三频慢扰动，轨迹不重复不定向）；每卡随机霓虹色相 */
function tunBuildCore() {
  const g = tunGeo;
  for (let i = 0; i < g.coreN; i++) {
    const card = tunMakeCard(true);
    tunAssign(card);
    tunPose(card);
    card.w1 = tunRand(0.22, 0.42);
    card.w2 = tunRand(0.16, 0.36);
    card.p1 = tunRand(0, Math.PI * 2);
    card.p2 = tunRand(0, Math.PI * 2);
    card.w3 = tunRand(0.05, 0.13); // 慢扰动频：飘移加随机，不会一直朝一个地方
    card.p3 = tunRand(0, Math.PI * 2);
    card.neon = (Math.random() * 360) | 0; // 科技霓虹描边色相（随机）
    card.el.style.setProperty('--neon', String(card.neon));
    card.z = g.near - (i + 0.5) * g.coreGap;
  }
}

/** 单卡姿态：预拼头尾+逐帧 z；远端 12% 区间短过渡渐入、近端贴屏才收口；景深模糊量可设；播放视频跳过模糊 */
function tunApply(card, cfg) {
  const g = tunGeo;
  if (!card.core && tunIsPipe(g.shape)) return; // 管道壁卡全静态：推进/透明度由整圈容器循环统一处理
  if (card.core) {
    const amp = (Math.max(0, Math.min(30, cfg.tunnelCoreDrift ?? 8)) / 100) * g.minDim;
    const T = perf._tunT;
    const x = Math.cos(T * card.w1 + card.p1) * amp + Math.cos(T * card.w3 + card.p3) * amp * 0.45;
    const y = Math.sin(T * card.w2 + card.p2) * amp * 0.72 + Math.sin(T * card.w3 * 1.37 + card.p3 * 2.1) * amp * 0.32;
    card.el.style.transform =
      `translate(-50%,-50%) translate3d(${x.toFixed(1)}px,${y.toFixed(1)}px,${card.z.toFixed(1)}px)`;
  } else {
    card.el.style.transform = `${card.pre} translateZ(${card.z.toFixed(1)}px)${card.tail}`;
  }
  const span = card.core ? g.coreSpan : g.span;
  const t = Math.max(0, Math.min(1, (card.z - (g.near - span)) / span)); // 0=远端 1=近端
  let op = Math.min(1, t / 0.12); // 透明进入只在远处，12% 区间短过渡
  const nf = (g.near - card.z) / (card.core ? 130 : 60); // 近端贴屏前一小段才收口（不再提前消失）
  if (nf < 1) op *= Math.max(0, nf);
  if (g.shape === 'space' && !card.core) {
    // 投影安全区（DEMO 机制）：把卡体半径也算进去，氛围卡整体绝不进入主轴周围
    const d = Math.max(1, 1000 - card.z);
    const sr = Math.hypot(card.sx, card.sy) * 1000 / d;
    const hideR = g.safeR + g.slotW * 0.55 * (card.sz || 1); // 安全区 + 卡半宽
    const fadeR = hideR + g.slotW * 1.1 * (card.sz || 1);
    if (sr < hideR) op = 0;
    else if (sr < fadeR) {
      const st = (sr - hideR) / (fadeR - hideR);
      op *= st * st * (3 - 2 * st);
    }
  }
  const q = Math.round(op * (card._opBase ?? 1) * 50) / 50; // 全局/随机透明基数参与逐帧透明度
  if (q !== card.lastOp) {
    if (card.core || card.kind === 'ghost') card.el.style.opacity = q.toFixed(2);
    else card.el.style.setProperty('--op', q.toFixed(2)); // 氛围卡淡图片/视频+卡底/投影，霓虹/发光覆盖层不受影响
    card.lastOp = q;
  }
  const dof = Math.max(0, Math.min(30, cfg.tunnelDof ?? 6)); // 景深量可设（范围加大，仅作用于氛围卡）
  const b = (card.core || card._vid) ? 0 : Math.round((1 - t) * (1 - t) * dof); // 主轴卡不应用景深
  if (b !== card.lastBlur) {
    card.el.style.filter = b > 0 ? `blur(${b}px)` : '';
    card.lastBlur = b;
  }
}

/** 摘除卡内播放中的视频（回池暂停），恢复封面层 */
function tunDetachVid(card) {
  if (!card._vid) return;
  card._vid = false;
  const pv = card.media.querySelector('video');
  if (pv) { pv.pause(); perfDetachVideo(pv); } // 立刻暂停：脱离 DOM 不作为，否则仍在后台解码
  card.img.style.display = '';
  card.lastBlur = -1; // 强制下帧重估深度模糊
}

/** 单 rAF 积分：整体推进（速度按子模式独立）、近端回绕（氛围卡内容固定、主轴循环换装）、宇宙自转漂移、主轴霓虹最前卡 */
function tunIntegrate(dt, cfg) {
  const g = tunGeo;
  const speed = Math.max(0.2, Math.min(3, tunSubCfg().speed ?? 1));
  perf._tunT += dt;
  // 速度锚定 DEMO 观感（11~14 秒穿全程）：1× ≈ 12 秒穿完整条隧道，范围 0.2-3 → 60s~4s
  const dz = speed * g.span * 0.0833 * dt;
  if (tunIsPipe(g.shape)) {
    // 管道：只写整圈容器的 translateZ + 环级量化透明度（壁卡全静态），回绕后内容固定
    for (const ring of g.tunRings) {
      ring.z += dz;
      if (ring.z > g.near) {
        ring.z -= g.span;
        for (const card of ring.cards) tunDetachVid(card);
        ring.lastOp = -1;
      }
      ring.el.style.transform = `translateZ(${ring.z.toFixed(1)}px)`;
      const depth = (g.near - ring.z) / g.span; // 0 近 → 1 远
      let op = Math.min(1, (1 - depth) / 0.12); // 远端 12% 区间短过渡渐入
      const nf = (g.near - ring.z) / 60; // 近端贴屏才收口（近处卡片不提前消失）
      if (nf < 1) op *= nf < 0 ? 0 : nf;
      const q = Math.round(op * 25) / 25;
      // 景深模糊（仅氛围壁卡，主轴卡由 tunApply 单独处理且不应用景深）；2px 量化降低重栅格化频率
      const dof = Math.max(0, Math.min(30, cfg.tunnelDof ?? 6));
      const blurB = Math.round(depth * depth * dof / 2) * 2;
      for (const card of ring.cards) {
        card.z = ring.z; // 同步卡深度供视频管理
        const cq = Math.round(q * (card._opBase ?? 1) * 25) / 25; // 卡级透明基数（全局/随机透明）
        if (cq !== card.lastOp) {
          if (card.kind === 'ghost') card.el.style.opacity = cq.toFixed(2);
          else card.el.style.setProperty('--op', cq.toFixed(2)); // 壁卡同 tunApply：只淡内容与卡底，霓虹不受影响
          card.lastOp = cq;
        }
        if (card._vid) { if (card.lastBlur !== 0) { card.el.style.filter = ''; card.lastBlur = 0; } }
        else if (blurB !== card.lastBlur) { card.el.style.filter = blurB > 0 ? `blur(${blurB}px)` : ''; card.lastBlur = blurB; }
      }
      ring.lastOp = q;
    }
    for (const card of tunCards) { // 主轴卡照旧自推进 + 循环换装
      if (!card.core) continue;
      card.z += dz;
      if (card.z > g.near) {
        card.z -= g.coreSpan;
        tunDetachVid(card);
        tunAssign(card); // 主轴循环素材
        tunPose(card); // 换媒体后比例可能变化
        perf._tunVidTk = 0; // 主轴换位：让本帧末尾的 tick 立即执行，新进入 1/2 的卡马上挂视频
      }
      tunApply(card, cfg);
    }
  } else {
    const spinR = Math.max(0, Math.min(30, cfg.tunnelSpin ?? 8)); // 宇宙自转/漂移速率
    for (const card of tunCards) {
      card.z += dz;
      if (card.z > g.near) {
        card.z -= card.core ? g.coreSpan : g.span;
        tunDetachVid(card);
        if (card.core) { tunAssign(card); tunPose(card); perf._tunVidTk = 0; } // 主轴换位 → 立即重排视频
      }
      if (!card.core && g.shape === 'space' && card.spinRz) {
        // 少量氛围卡自转 + 自漂移，漂出 1.6R 反弹
        card.rz += card.spinRz * spinR * dt;
        card.rx += card.spinRx * spinR * dt;
        card.ry += card.spinRy * spinR * dt;
        const dr = (spinR / 10) * g.minDim * 0.03 * dt;
        card.sx += card.dx * dr;
        card.sy += card.dy * dr;
        if (Math.hypot(card.sx, card.sy) > g.R * 1.6) { card.dx = -card.dx; card.dy = -card.dy; }
        tunPose(card);
      }
      tunApply(card, cfg);
    }
  }
  tunNeonFront(); // 主轴霓虹：越过进入时机深度的卡点亮，常亮到回绕消失
  tunVideosTick(cfg);
}

/** 主轴霓虹：读取总开关/线条粗细/辉光强度/进入时机 */
function tunNeonVals(c) {
  const nsMax = Math.max(0, Math.min(6, c.tunnelNeonWidth ?? 2)); // 线条粗细 0 = 无描边
  const ngMax = Math.max(0, Math.min(100, c.tunnelNeonGlowAmt ?? 80)) / 100; // 辉光强度 0 = 无辉光
  const en = Math.max(0, Math.min(100, Number(c.tunnelNeonEnter) || 0)); // 进入时机：生命线位置%（0=出生即亮，100=临近死亡才亮）
  return { on: c.tunnelNeon !== false && (nsMax > 0 || ngMax > 0), nsMax, ngMax, enter: en };
}
/** 把霓虹稳态写到卡上（供设置热更新复用） */
function tunNeonSteady(card, v) {
  card.el.style.setProperty('--nw', v.nsMax.toFixed(1) + 'px');
  card.el.style.setProperty('--ns', v.nsMax > 0 ? '.9' : '0');
  card.el.style.setProperty('--ng', v.ngMax > 0 ? v.ngMax.toFixed(2) : '0');
}
/** 清掉卡上的霓虹定时器（交接/设置热更新时用） */
function tunNeonClearTimers(card) {
  if (card._neonFlicker) { clearTimeout(card._neonFlicker); card._neonFlicker = null; }
  if (card._neonReflash) { clearTimeout(card._neonReflash); card._neonReflash = null; }
}
/** 熄灭单张主轴卡霓虹（定时器/类/强度全清）：卡片回绕换装、提高进入时机、总开关关闭时用 */
function tunNeonOff(card) {
  tunNeonClearTimers(card);
  card.el.classList.remove('neon-front');
  card.el.style.setProperty('--ns', '0');
  card.el.style.setProperty('--ng', '0');
}
/** 把当前线条粗细/辉光强度写到所有已点亮的主轴卡（宽度/辉光滑块热更新；闪烁中的卡收尾时会自取最新值） */
function tunNeonRefreshSteady() {
  if (!tunCards.length) return;
  const v = tunNeonVals(perfCfg());
  for (const card of tunCards) {
    if (!card.core || !card.el.classList.contains('neon-front')) continue;
    card.el.style.setProperty('--nw', v.nsMax.toFixed(1) + 'px');
    if (!card._neonFlicker) tunNeonSteady(card, v);
  }
}
/** 霓虹灯开关闪烁：快速随机 on/off 几下后常亮（出现时机由 tunNeonFront 按进入时机调度） */
function tunNeonFlash(card, v) {
  tunNeonClearTimers(card);
  let step = 0;
  const total = 5 + ((Math.random() * 4) | 0);
  const tick = () => {
    const on = step < total ? Math.random() > 0.4 : true;
    card.el.style.setProperty('--ns', (v.nsMax > 0 && on) ? '.9' : '0');
    card.el.style.setProperty('--ng', (v.ngMax > 0 && on) ? v.ngMax.toFixed(2) : '0');
    step++;
    if (step < total + 1) card._neonFlicker = setTimeout(tick, 30 + Math.random() * 80);
    else {
      card._neonFlicker = null;
      // 收尾用“当前”配置：闪烁期间调过线条粗细/辉光强度也能拿到最新值；
      // 若闪烁中已被熄灭（neon-front 移除且定时器已清），这里不再写回，避免“关不掉”
      if (card.el.classList.contains('neon-front')) tunNeonSteady(card, tunNeonVals(perfCfg()));
    }
  };
  tick();
}
/** 主轴霓虹：卡片越过「进入时机」深度即点亮，之后常亮到卡片回绕消失为止（多卡可同时亮，不互相交接熄灭）。
 *  进入时机 enter% = 点亮位置在最远端(0%，出生即亮)与最近端(100%，临近消亡才亮)之间取深度，中间值 = 对应深度。
 *  点亮瞬间走 tunNeonFlash 灯管闪烁；熄灭只发生在：卡片生命周期结束（回绕换装 tunAssign → tunNeonOff）、
 *  进入时机被调高（尚未到达新深度的已点亮卡收回）、总开关关闭。 */
function tunNeonFront() {
  const g = tunGeo;
  const v = tunNeonVals(perfCfg());
  const thr = (v.enter / 100) * 0.98; // 100% 也留 2% 生命可见期（p 恒<1，卡到 p=1 处必已回绕）
  for (const card of tunCards) {
    if (!card.core || card.kind === 'ghost') continue;
    // 生命线进度：0=出生(最远端) 1=死亡(最近端回绕)
    const p = Math.max(0, Math.min(1, (card.z - (g.near - g.coreSpan)) / g.coreSpan));
    const lit = card.el.classList.contains('neon-front');
    if (!v.on) { // 总开关关：清掉所有残留点亮（含闪烁进行中的卡），保证立刻熄灭
      if (lit) tunNeonOff(card);
      continue;
    }
    if (!lit && p >= thr) { // 越过进入时机点：闪动点亮，随后随卡常亮直到卡片消失
      card.el.classList.add('neon-front');
      card.el.style.setProperty('--nw', v.nsMax.toFixed(1) + 'px');
      tunNeonFlash(card, v);
    } else if (lit && p < thr) { // 进入时机调高：把尚未到达新深度的点亮卡收回
      tunNeonOff(card);
    }
  }
}
/** 氛围卡亮度/透明度热更新：按已存的 _glow/_glitch/_opForce/_transF 重组，不重掷概率 */
function tunRetint() {
  if (!tunCards.length) return;
  const c = perfCfg();
  const br = Math.max(30, Math.min(150, c.tunnelWallBright ?? 100)) / 100;
  const wOp = Math.max(0, Math.min(100, c.tunnelWallOpacity ?? 100)) / 100;
  for (const card of tunCards) {
    if (card.core) continue; // 主轴卡不受氛围亮度/透明度影响
    // 透明基数同样作用于 ghost 占位卡（素材不足时槽位多为 ghost，此前它们被跳过 → 滑块看起来完全无效）
    card._opBase = card._opForce ?? wOp * (card._transF ?? 1);
    card.lastOp = -1; // 强制下帧重写透明度
    if (card.kind === 'ghost' || !card.media) continue;
    let f = card._glow ? 'brightness(1)' : (br !== 1 ? `brightness(${br.toFixed(2)})` : '');
    if (card._glitch) f = (f ? f + ' ' : '') + card._glitch;
    card.media.style.filter = f; // 亮度：内联 filter 立即生效
  }
  // 透明度此前只置 lastOp=-1、等下一帧 rAF 才写入：表演被暂停（空格）时没有帧 → 滑块毫无反应。
  // 这里同步跑一帧 0 位移积分（dt=0 不移动任何卡片），透明度与亮度一样即时上屏。
  if (perf.active && perf.mode === 'tunnel' && tunGeo && tunGeo.near) {
    try { tunIntegrate(0, c); } catch (e) { console.warn('[tunnel] tunRetint 同步应用失败', e); }
  }
}

/** 主轴卡的视频是否真的已挂载并在播放（用于位置 1/2 的保播兜底判定） */
function tunCardPlaying(card) {
  const pv = card.media.querySelector('video');
  return !!(pv && pv.isConnected && !pv.paused && !pv.error);
}

/** 位置 1/2 是否「卡住」：有画面却停着 / 报错才算；还在加载（无元素或 readyState<2）给足时间 */
function tunCardStuck(card, now) {
  const pv = card.media.querySelector('video');
  if (pv) {
    if (pv.error) return true;
    if (!pv.getAttribute('src')) return true; // 元素被回收成空壳（无 src）也算卡住
    return pv.isConnected && pv.paused && pv.readyState >= 2;
  }
  return now - (card._vidAt || 0) > 8000; // 异步创建/加载中不判死，超时才兜底
}

/** 视频优先级：
 *  ⓪主轴只播最前面的 coreN 张（设置项，默认 2 张），其余主轴卡不播、不占解码性能；
 *  ①氛围卡使用剩余名额；位置 1/2 播不出来时自动释放其它卡让路（见下方兜底判定）。
 *  ghost 永不播放。250ms 节流：管道卡数多时每帧跑 filter+多路 sort 开销大 */
function tunVideosTick(cfg) {
  const g = tunGeo;
  const now = performance.now();
  if (perf._tunVidTk && now - perf._tunVidTk < 250) return;
  perf._tunVidTk = now;
  const vids = tunCards.filter((cd) => cd.kind === 'video');
  if (!vids.length) return;
  const sub = tunSubCfg();
  const maxN = Math.max(0, Math.min(30, sub.videos ?? 6));
  const startT = 1 - Math.max(5, Math.min(90, sub.start ?? 30)) / 100; // 起播点：距近端深度百分比
  const coreNear = [], wallNear = [], coreFar = [], wallFar = [];
  for (const card of vids) {
    const span = card.core ? g.coreSpan : g.span;
    const t = (card.z - (g.near - span)) / span;
    const bucket = card.core ? (t >= startT ? coreNear : coreFar) : (t >= startT ? wallNear : wallFar);
    bucket.push([card, t]);
  }
  const byDepth = (a, b) => b[1] - a[1];
  coreNear.sort(byDepth); wallNear.sort(byDepth); coreFar.sort(byDepth); wallFar.sort(byDepth);
  // 主轴卡按深度（近→远）排序：只播最前面的 coreN 张（默认 2 张，后面的不占性能）
  const coresByFront = coreNear.concat(coreFar).sort((x, y) => y[0].z - x[0].z).map((e) => e[0]);
  const coreN = Math.max(0, Math.min(maxN, Math.min(8, Math.round(sub.core ?? 2))));
  const corePlay = coresByFront.slice(0, coreN);
  const prime = corePlay.slice(0, 2); // 位置 1/2
  // 氛围卡同时播放上限（默认 2 张），与主轴共用总名额
  const wallN = Math.max(0, Math.min(8, Math.round(sub.wall ?? 2)));
  // 上一轮为 1/2 让路后有一个短暂的「只保主轴」窗口，避免氛围卡立刻抢回名额导致来回抖动
  const priorityHold = perf._tunPriorityUntil && now < perf._tunPriorityUntil;
  const order = [];
  const picked = new Set();
  const take = (c) => { if (!picked.has(c)) { picked.add(c); order.push(c); } };
  // ⓪ 主轴：只取最前面 coreN 张视频卡
  for (const c of corePlay) take(c);
  if (!priorityHold) {
    // ① 氛围卡：最多 wallN 张，且只能用剩余名额
    let wallCount = 0;
    for (const [c] of wallNear) {
      if (wallCount >= wallN || order.length >= maxN) break;
      order.push(c); wallCount++;
    }
    for (const [c] of wallFar) {
      if (wallCount >= wallN || order.length >= maxN) break;
      order.push(c); wallCount++;
    }
  }
  const play = new Set(order);
  // 自愈：_vid 仍为 true 但卡片里已经没有视频元素（视频被同文件的其他卡复用搬走），
  // 复位标记并恢复封面；异步挂载中的卡给 1.5s 宽限，避免把正在加载的视频判死
  for (const card of vids) {
    if (!card._vid) continue;
    if (card.media.querySelector('video')) continue;
    if (now - (card._vidAt || 0) < 1500) continue;
    card._vid = false;
    card.img.style.display = '';
  }
  // 清理「没在播放集合里却挂着视频」的孤儿：perfShowVideo 的异步兜底可能在卡片
  // 已经退出播放集合后才完成挂载，若不扫掉，深处的卡会继续播放并占解码器
  for (const card of tunCards) {
    if (!card.media) continue;
    const pv = card.media.querySelector('video');
    if (!pv) continue;
    if (!play.has(card) || !card._vid) {
      pv.pause();
      perfDetachVideo(pv);
      card._vid = false;
      card.img.style.display = '';
      card.lastBlur = -1;
    }
  }
  // 先释放：把名额/解码器让给主轴（氛围卡优先摘除），再挂载新视频，避免瞬时超编
  for (const card of vids) {
    if (!play.has(card) && card._vid) tunDetachVid(card);
  }
  // 按优先级挂载：同一文件在视频池里只有一个元素，按 order 优先级分配，
  // 高优先卡需要时直接从低优先卡手里接管，保证位置 1/2 永远优先拿到视频
  const claimed = new Set(); // 本轮已被更高优先卡占用的文件
  for (const card of order) {
    if (card.kind !== 'video') continue;
    if (claimed.has(card.path)) { // 同文件只能给一张卡：低优先卡让出
      if (card._vid) tunDetachVid(card);
      continue;
    }
    if (card._vid) {
      const pv = card.media.querySelector('video');
      // 元素在但 src 已被 LRU 回收清空：等同未挂载，本轮直接重建，避免「空元素占位永远不播」
      if (pv && pv.getAttribute('src')) { claimed.add(card.path); continue; }
      if (pv) { pv.pause(); perfDetachVideo(pv); }
      card._vid = false; // 标记在播但元素已被别人拿走 / 已被回收
      card.img.style.display = '';
    }
    if ((card._vidSkipUntil || 0) > now) continue; // 挂载超时冷却中：先显示封面，稍后重试
    const e = perfVidPool.get(card.path);
    if (e && e.v.isConnected && e.v.parentElement !== card.media) {
      // 同一视频正挂在别的卡上：按优先级接管（低优先卡的标记与封面同步复位）
      const owner = tunCards.find((cd) => cd.media === e.v.parentElement);
      if (owner) { owner._vid = false; owner.img.style.display = ''; owner.lastBlur = -1; }
      e.v.pause();
      e.v.remove();
    }
    claimed.add(card.path);
    card._vid = true;
    card._vidAt = now;
    // 封面不立刻隐藏：等视频真正有画面再撤，否则加载失败/慢时会留下空透明卡
    perfShowVideo(card.path, card.media, () => card._vid);
    card.lastBlur = -1;
  }
  // 封面/视频显隐同步：视频就绪才隐藏封面；迟迟没有视频元素则超时回退封面，避免空卡
  for (const card of order) {
    if (card.kind !== 'video' || !card._vid) continue;
    const pv = card.media.querySelector('video');
    if (!pv) {
      if (now - (card._vidAt || 0) > 8000) {
        card._vid = false;
        card._vidSkipUntil = now + 8000;
        card.img.style.display = '';
        card.lastBlur = -1;
      }
      continue;
    }
    if (pv.readyState >= 2) card.img.style.display = 'none';
    else if (card.img.style.display === 'none') card.img.style.display = ''; // 回退/重载期间先露封面
  }
  // 位置 1/2：已挂载但意外暂停的直接拉起，确保不出现「挂着不播」
  if (!perf.paused) {
    for (const c of prime) {
      if (c.kind !== 'video' || !c._vid) continue;
      const pv = c.media.querySelector('video');
      if (pv && pv.isConnected && pv.paused && pv.readyState >= 2) pv.play().catch(() => {});
    }
  }
  // 主轴 1/2 兜底判定：视频卡挂载后 1.2s 仍未真正播放，说明资源被其他卡占用/卡死，
  // 立即释放其余所有卡片视频给 1/2 让路；让路窗口内只保主轴；
  // 释放后仍不行（格式不支持等）则视为不可播，8s 内不再抢占氛围卡
  if (!perf.paused) {
    const fail = perf._tunFail || (perf._tunFail = new Map());
    const stuck = prime.filter((c) => c.kind === 'video' && c._vid
      && tunCardStuck(c, now) && (fail.get(c.path) || 0) < now);
    if (stuck.length) {
      // 元素已报错（格式不支持等）：直接判死，不浪费其余卡片的资源
      const errored = stuck.filter((c) => { const pv = c.media.querySelector('video'); return !!(pv && pv.error); });
      for (const c of errored) {
        fail.set(c.path, now + 8000);
        c._vid = false;
        c._vidSkipUntil = now + 8000;
        c.img.style.display = '';
        c.lastBlur = -1;
      }
      const retry = stuck.filter((c) => !errored.includes(c));
      let freed = 0;
      if (retry.length) {
        for (const card of vids) {
          if (prime.includes(card) || !card._vid) continue;
          tunDetachVid(card);
          freed++;
        }
      }
      if (freed) {
        perf._tunPriorityUntil = now + 1500; // 让路窗口：暂时只保主轴，避免氛围卡立刻抢回
        for (const c of retry) { c._vid = false; c._vidAt = now; c.img.style.display = ''; } // 下轮重新挂载
      } else if (retry.length) {
        // 确实播不了（资源不足等）：解冻封面，8s 内不再反复抢占，避免留下空透明卡
        for (const c of retry) {
          fail.set(c.path, now + 8000);
          c._vid = false;
          c._vidSkipUntil = now + 8000;
          c.img.style.display = '';
          c.lastBlur = -1;
        }
      }
    }
  }
}

/** 中央卡大小/间隔热应用：重算几何并重定型，不打断推进 */
function tunCoreRelayout() {
  if (!tunStage) return;
  const oldNear = tunGeo.near, oldCore = tunGeo.coreSpan || 1;
  tunLayout();
  for (const card of tunCards) {
    if (!card.core) continue;
    card.z = tunGeo.near - ((oldNear - card.z) / oldCore) * tunGeo.coreSpan;
    tunPose(card);
    tunApply(card, perfCfg());
  }
}

/** 消失点：透视原点 + 雾光/暗角渐变中心 + 辉光范围跟随 */
function tunApplyVanish() {
  if (!tunStage) return;
  const c = perfCfg();
  const vx = Math.max(-20, Math.min(20, c.tunnelVpx ?? 0));
  const vy = Math.max(-20, Math.min(20, c.tunnelVpy ?? 0));
  tunStage.style.perspectiveOrigin = `${50 + vx}% ${50 + vy}%`;
  tunStage.style.setProperty('--tun-vx', `${50 + vx}%`);
  tunStage.style.setProperty('--tun-vy', `${50 + vy}%`);
  tunStage.style.setProperty('--tun-glow', `${Math.max(80, Math.min(600, c.tunnelGlow ?? 240))}px`);
}

/** 星光层：纯 CSS 闪烁（无逐帧 JS），少量大星带辉光 */
function tunBuildStars() {
  const box = document.createElement('div');
  box.className = 'tun-stars';
  for (let i = 0; i < 46; i++) {
    const s = document.createElement('i');
    s.className = 'tun-star';
    const big = Math.random() > 0.82;
    const sz = big ? 2 + Math.random() * 1.4 : 1 + Math.random();
    s.style.cssText =
      `left:${(Math.random() * 100).toFixed(1)}%;top:${(Math.random() * 100).toFixed(1)}%;` +
      `width:${sz.toFixed(1)}px;height:${sz.toFixed(1)}px;` +
      `animation-duration:${(2.4 + Math.random() * 3.4).toFixed(2)}s;` +
      `animation-delay:${(-Math.random() * 6).toFixed(2)}s;` +
      (big ? 'box-shadow:0 0 6px rgba(160,210,255,.85);' : '');
    box.appendChild(s);
  }
  return box;
}

/** 窗口 resize 或近/远端调整：重算几何与姿态，按相对进度映射各卡深度；管道几何全静态，直接重建 */
function tunResize() {
  if (!tunStage) return;
  if (tunIsPipe(tunShape())) { startTunnel(); return; }
  const g = tunGeo;
  const oldNear = g.near, oldSpan = g.span || 1, oldCore = g.coreSpan || 1;
  tunLayout();
  for (const card of tunCards) {
    const oldL = card.core ? oldCore : oldSpan;
    const newL = card.core ? g.coreSpan : g.span;
    card.z = g.near - ((oldNear - card.z) / oldL) * newL;
    tunPose(card);
    card.lastOp = -1;
    card.lastBlur = -1;
    tunApply(card, perfCfg());
  }
}

// ─── 表演设置面板（演出中=顶部悬浮下滑；非演出=居中弹窗） ───
let perfDockTimer = 0;

/** 进入表演：把设置卡片切换为顶部悬浮形态（默认收起，鼠标贴顶滑出） */
function enterPerfDock() {
  const m = $('perfModal');
  const wasOpen = !m.classList.contains('hidden');
  m.classList.remove('hidden');
  m.classList.add('perf-dock');
  m.classList.toggle('show', wasOpen);
  if (wasOpen) syncPerfUI();
}
/** 退出表演：还原为隐藏的居中弹窗 */
function leavePerfDock() {
  clearTimeout(perfDockTimer);
  const m = $('perfModal');
  m.classList.remove('perf-dock', 'show');
  m.classList.add('hidden');
}
function showPerfDock() {
  const m = $('perfModal');
  if (!m.classList.contains('perf-dock')) return;
  clearTimeout(perfDockTimer);
  if (!m.classList.contains('show')) { syncPerfUI(); m.classList.add('show'); }
}
/** 鼠标离开面板后延迟收起（持续移动不重置，保证按时隐藏） */
function hidePerfDockSoon() {
  const m = $('perfModal');
  if (!m.classList.contains('perf-dock')) return;
  clearTimeout(perfDockTimer);
  perfDockTimer = setTimeout(() => {
    if ($('perfCard').matches(':hover')) return;
    m.classList.remove('show');
    saveCfg();
  }, 260);
}

function openPerfSettings() {
  syncPerfUI();
  const m = $('perfModal');
  if (document.body.classList.contains('perf-mode')) {
    m.classList.remove('hidden');
    m.classList.add('perf-dock', 'show');
    return;
  }
  m.classList.remove('hidden');
}
function closePerfSettings() {
  const m = $('perfModal');
  if (m.classList.contains('perf-dock')) m.classList.remove('show');
  else m.classList.add('hidden');
  saveCfg();
}

function syncPerfUI() {
  const c = perfCfg();
  document.querySelectorAll('.perfTab').forEach((b) =>
    b.classList.toggle('active', b.dataset.perf === (c.mode || 'waterfall')));
  document.querySelectorAll('.perfPage').forEach((p) =>
    p.classList.toggle('hidden', p.id !== `perf-${c.mode || 'waterfall'}`));
  // 瀑布流
  $('perfWfSpeed').value = c.waterfallSpeed ?? 120;
  $('perfWfSpeedVal').textContent = (c.waterfallSpeed ?? 120) + 'px/s';
  const scrollMode = c.waterfallScrollMode === 'jump' ? 'jump' : 'smooth';
  const wfScrollMode = $('perfWfScrollMode'); if (wfScrollMode) wfScrollMode.value = scrollMode;
  $('perfWfDirection').value = c.waterfallDirection ?? 'down';
  $('perfWfBottom').value = c.waterfallBottom ?? 'bounce';
  $('perfWfDwell').value = c.waterfallDwell ?? 1;
  $('perfWfDwellVal').textContent = (c.waterfallDwell ?? 1) + 's';
  // 跳动速度（jump 模式下用）
  const wfJump = $('perfWfJumpSpeed'); if (wfJump) wfJump.value = c.arrayInterval ?? 2;
  const wfJumpVal = $('perfWfJumpSpeedVal'); if (wfJumpVal) wfJumpVal.textContent = (c.arrayInterval ?? 2) + 's';
  // jump 模式显隐：方向/触底/停留行隐藏，跳动速度行显示
  const wfRowIds = { smooth: ['perfWfDirectionRow', 'perfWfBottomRow', 'perfWfDwellRow'], jump: ['perfWfJumpSpeedRow'] };
  for (const id of [...wfRowIds.smooth, ...wfRowIds.jump]) {
    const el = $(id); if (!el) continue;
    const showInSmooth = wfRowIds.smooth.includes(id);
    el.classList.toggle('hidden', scrollMode === 'jump' ? !wfRowIds.jump.includes(id) : !showInSmooth);
  }
  // 卡片动画
  $('perfCardsCount').value = c.cardsCount ?? 0;
  $('perfCardsInterval').value = c.cardsInterval ?? 2;
  $('perfCardsIntervalVal').textContent = (c.cardsInterval ?? 2) + 's';
  $('perfCardsNoRepeat').classList.toggle('on', c.cardsNoRepeat !== false);
  $('perfCardsFade').value = c.cardsFade ?? 450;
  $('perfCardsFadeVal').textContent = (c.cardsFade ?? 450) + 'ms';
  $('perfCardsAnim').value = c.cardsAnim ?? 'zoomIn';
  $('perfCardsSync').classList.toggle('on', c.cardsSync !== false);
  $('perfCardsSyncMin').value = c.cardsSyncMin ?? 0;
  $('perfCardsSyncMax').value = c.cardsSyncMax ?? 2000;
  $('perfCardsSyncRangeVal').textContent = `${c.cardsSyncMin ?? 0}–${c.cardsSyncMax ?? 2000}ms`;
  // 卡片动画新控件
  const rc = $('perfCardsRandomCount'); if (rc) rc.classList.toggle('on', c.cardsRandomCount === true);
  const cmin = $('perfCardsCountMin'); if (cmin) cmin.value = c.cardsCountMin ?? 3;
  const cmax = $('perfCardsCountMax'); if (cmax) cmax.value = c.cardsCountMax ?? 12;
  const crr = $('perfCardsCountRangeRow'); if (crr) crr.classList.toggle('hidden', c.cardsRandomCount !== true);
  const crf = $('perfCardsRandomFx'); if (crf) crf.classList.toggle('on', c.cardsRandomFx === true);
  const crand = $('perfCardsRandom'); if (crand) crand.classList.toggle('on', c.cardsRandom === true);
  const cfit = $('perfCardsFit'); if (cfit) cfit.value = c.cardsFit === 'fill' ? 'fill' : 'full';
  // 阵列图案
  $('perfArrayInterval').value = c.arrayInterval ?? 2;
  $('perfArrayIntervalVal').textContent = (c.arrayInterval ?? 2) + 's';
  const aa = $('perfArrayAnim'); if (aa) aa.value = c.arrayAnim ?? 'zoomIn';
  const arf = $('perfArrayRandomFx'); if (arf) arf.classList.toggle('on', c.arrayRandomFx === true);
  // 幻灯片
  $('perfSlideCount').value = String(c.slideCount ?? 0);
  $('perfSlideInterval').value = c.slideInterval ?? 5;
  $('perfSlideIntervalVal').textContent = (c.slideInterval ?? 5) + 's';
  $('perfSlideDuration').value = c.slideDuration ?? 0.9;
  $('perfSlideDurationVal').textContent = (c.slideDuration ?? 0.9) + 's';
  $('perfSlideEffect').value = c.slideEffect ?? 'kenburns';
  $('perfSlideRandomFx').classList.toggle('on', c.slideRandomFx !== false);
  const srand = $('perfSlideRandom'); if (srand) srand.classList.toggle('on', c.slideRandom === true);
  // 封面流
  $('perfCoverInterval').value = c.coverInterval ?? 2.5;
  $('perfCoverIntervalVal').textContent = (c.coverInterval ?? 2.5) + 's';
  $('perfCoverEffect').value = c.coverEffect ?? 'zoom';
  const csc = $('perfCoverSideCount'); if (csc) csc.value = String(c.coverSideCount ?? 3);
  const covrf = $('perfCoverRandomFx'); if (covrf) covrf.classList.toggle('on', c.coverRandomFx === true);
  const covrand = $('perfCoverRandom'); if (covrand) covrand.classList.toggle('on', c.coverRandom === true);
  // 3D 圆筒
  const carSpin = $('perfCarSpin'); if (carSpin) carSpin.value = c.carouselSpin || 'step';
  $('perfCarInterval').value = c.carouselInterval ?? 6;
  $('perfCarIntervalVal').textContent = (c.carouselInterval ?? 6) + 's';
  $('perfCarSpeed').value = c.carouselSpeed ?? 8;
  $('perfCarSpeedVal').textContent = (c.carouselSpeed ?? 8) + '°/s';
  $('perfCarVisible').value = String(c.carouselVisible ?? 2);
  $('perfCarWidth').value = c.carouselWidth ?? 46;
  $('perfCarWidthVal').textContent = (c.carouselWidth ?? 46) + 'vw';
  $('perfCarRandom').classList.toggle('on', c.carouselRandomStart === true);
  const carShape = $('perfCarShape'); if (carShape) carShape.value = c.carouselShape || 'cylinder';
  const carSolid = $('perfCarSolid'); if (carSolid) carSolid.value = c.carouselSolid || 'cube';
  $('perfCarPolyInterval').value = c.carouselPolyInterval ?? 6;
  $('perfCarPolyIntervalVal').textContent = (c.carouselPolyInterval ?? 6) + 's';
  $('perfCarPolySize').value = c.carouselPolySize ?? 27;
  $('perfCarPolySizeVal').textContent = (c.carouselPolySize ?? 27) + '%';
  // 活拼贴墙
  $('perfMosCols').value = c.mosaicCols ?? 4;
  $('perfMosRows').value = c.mosaicRows ?? 3;
  $('perfMosInterval').value = c.mosaicInterval ?? 8;
  $('perfMosIntervalVal').textContent = (c.mosaicInterval ?? 8) + 's';
  $('perfMosJitter').classList.toggle('on', c.mosaicJitter !== false);
  $('perfMosAnim').value = c.mosaicAnim || 'fade';
  $('perfMosVideos').value = String(c.mosaicVideoCount ?? 6);
  $('perfMosWave').classList.toggle('on', c.mosaicWave === true);
  $('perfMosWaveInterval').value = c.mosaicWaveInterval ?? 60;
  $('perfMosWaveIntervalVal').textContent = (c.mosaicWaveInterval ?? 60) + 's';
  $('perfMosGap').value = c.mosaicGap ?? 8;
  $('perfMosGapVal').textContent = (c.mosaicGap ?? 8) + 'px';
  const mosFocus = $('perfMosFocus'); if (mosFocus) mosFocus.value = c.mosaicFocus || 'off';
  $('perfMosFocusInterval').value = c.mosaicFocusInterval ?? 10;
  $('perfMosFocusIntervalVal').textContent = (c.mosaicFocusInterval ?? 10) + 's';
  // 漂浮粒子流
  $('perfFltCount').value = c.floatCount ?? 12;
  $('perfFltSpeed').value = c.floatSpeed ?? 1;
  $('perfFltSpeedVal').textContent = (c.floatSpeed ?? 1) + 'x';
  $('perfFltSpin').value = c.floatSpin ?? 8;
  $('perfFltSpinVal').textContent = (c.floatSpin ?? 8) + '°';
  $('perfFltDepth').classList.toggle('on', c.floatDepth !== false);
  $('perfFltVideos').value = String(c.floatVideos ?? 6);
  $('perfFltSwap').value = c.floatSwap || 'wrap';
  $('perfFltInterval').value = c.floatInterval ?? 10;
  $('perfFltIntervalVal').textContent = (c.floatInterval ?? 10) + 's';
  // 时空隧道
  // 时空隧道：speed/count/videos/start 读当前子模式独立参数
  const ts = tunSubCfg();
  $('perfTunShape').value = tunShape();
  $('perfTunSpeed').value = ts.speed;
  $('perfTunSpeedVal').textContent = ts.speed + 'x';
  $('perfTunCount').value = String(Math.max(6, Math.min(36, ts.count)));
  $('perfTunVideos').value = String(ts.videos);
  $('perfTunCoreVideos').value = String(Math.max(1, Math.min(6, c.tunnelCoreVideos ?? 2)));
  $('perfTunWallVideos').value = String(Math.max(0, Math.min(6, c.tunnelWallVideos ?? 2)));
  $('perfTunStart').value = String(ts.start);
  $('perfTunStartVal').textContent = ts.start + '%';
  $('perfTunNearZ').value = String(c.tunnelNearZ ?? 800);
  $('perfTunNearZVal').textContent = (c.tunnelNearZ ?? 800) + 'px';
  $('perfTunFarZ').value = String(c.tunnelFarZ ?? 3300);
  $('perfTunFarZVal').textContent = (c.tunnelFarZ ?? 3300) + 'px';
  $('perfTunDOF').value = String(c.tunnelDof ?? 6);
  $('perfTunDOFVal').textContent = (c.tunnelDof ?? 6) + '';
  $('perfTunNeon').classList.toggle('on', c.tunnelNeon !== false);
  $('perfTunNeonEnter').value = String(c.tunnelNeonEnter ?? 0);
  $('perfTunNeonEnterVal').textContent = (c.tunnelNeonEnter ?? 0) + '%';
  $('perfTunNeonWidth').value = String(c.tunnelNeonWidth ?? 2);
  $('perfTunNeonWidthVal').textContent = (c.tunnelNeonWidth ?? 2) + 'px';
  $('perfTunNeonGlowAmt').value = String(c.tunnelNeonGlowAmt ?? 80);
  $('perfTunNeonGlowAmtVal').textContent = (c.tunnelNeonGlowAmt ?? 80) + '%';
  $('perfTunWallBright').value = String(c.tunnelWallBright ?? 100);
  $('perfTunWallBrightVal').textContent = (c.tunnelWallBright ?? 100) + '%';
  $('perfTunWallOpacity').value = String(c.tunnelWallOpacity ?? 100);
  $('perfTunWallOpacityVal').textContent = (c.tunnelWallOpacity ?? 100) + '%';
  $('perfTunRandOpacity').value = String(c.tunnelRandOpacity ?? 15);
  $('perfTunRandOpacityVal').textContent = (c.tunnelRandOpacity ?? 15) + '%';
  $('perfTunRandOpaque').value = String(c.tunnelRandOpaque ?? 10);
  $('perfTunRandOpaqueVal').textContent = (c.tunnelRandOpaque ?? 10) + '%';
  $('perfTunGlow').value = String(c.tunnelGlow ?? 240);
  $('perfTunGlowVal').textContent = (c.tunnelGlow ?? 240) + 'px';
  $('perfTunSpin').value = String(c.tunnelSpin ?? 8);
  $('perfTunSpinVal').textContent = (c.tunnelSpin ?? 8) + '';
  $('perfTunGlowRate').value = String(c.tunnelGlowRate ?? 15);
  $('perfTunGlowRateVal').textContent = (c.tunnelGlowRate ?? 15) + '%';
  $('perfTunNeonRate').value = String(c.tunnelNeonRate ?? 10);
  $('perfTunNeonRateVal').textContent = (c.tunnelNeonRate ?? 10) + '%';
  $('perfTunGlitchRate').value = String(c.tunnelGlitchRate ?? 3);
  $('perfTunGlitchRateVal').textContent = (c.tunnelGlitchRate ?? 3) + '%';
  $('perfTunCoreN').value = String(Math.max(0, Math.min(14, c.tunnelCoreN ?? 6)));
  $('perfTunCoreSize').value = String(c.tunnelCoreSize ?? 16);
  $('perfTunCoreSizeVal').textContent = (c.tunnelCoreSize ?? 16) + '%';
  $('perfTunCoreGap').value = String(c.tunnelCoreGap ?? 1);
  $('perfTunCoreGapVal').textContent = Number(c.tunnelCoreGap ?? 1).toFixed(1) + 'x';
  $('perfTunDrift').value = String(c.tunnelCoreDrift ?? 8);
  $('perfTunDriftVal').textContent = (c.tunnelCoreDrift ?? 8) + '%';
  $('perfTunVpx').value = String(c.tunnelVpx ?? 0);
  $('perfTunVpxVal').textContent = (c.tunnelVpx ?? 0) + '%';
  $('perfTunVpy').value = String(c.tunnelVpy ?? 0);
  $('perfTunVpyVal').textContent = (c.tunnelVpy ?? 0) + '%';
  $('perfTunStars').classList.toggle('on', c.tunnelStars !== false);
  // 3D 圆筒：同时播放视频数上限
  const carVid = $('perfCarVidLimit'); if (carVid) carVid.value = String(c.perfVidLimit ?? 6);
  $('perfMute').classList.toggle('on', c.mute !== false);
}

function ensurePerfCfg() {
  if (!state.cfg.galleryPerf) state.cfg.galleryPerf = perfCfg();
  return state.cfg.galleryPerf;
}

document.querySelectorAll('.perfTab').forEach((b) =>
  b.addEventListener('click', () => {
    const c = ensurePerfCfg();
    c.mode = b.dataset.perf; // 选中 TAB 即切换表演模式
    syncPerfUI();
    $('perfBody').scrollTop = 0; // 切模式后回到顶部
    saveCfg();
    if (perf.active) startPerfMode(c.mode);
  }));
$('perfClose').addEventListener('click', closePerfSettings);
$('perfBackdrop').addEventListener('click', closePerfSettings);
// 演出中：鼠标贴顶 8px 滑出设置面板；离开面板稍后收起
document.addEventListener('mousemove', (e) => {
  if (!document.body.classList.contains('perf-mode')) return;
  if (e.clientY <= 8) showPerfDock();
});
$('perfCard').addEventListener('mouseenter', () => {
  if (document.body.classList.contains('perf-mode')) clearTimeout(perfDockTimer);
});
$('perfCard').addEventListener('mouseleave', () => hidePerfDockSoon());

// 模式1 子设置
$('perfWfSpeed').addEventListener('input', (e) => {
  ensurePerfCfg().waterfallSpeed = Number(e.target.value);
  $('perfWfSpeedVal').textContent = e.target.value + 'px/s';
  saveCfg();
});
$('perfWfScrollMode')?.addEventListener('change', (e) => {
  ensurePerfCfg().waterfallScrollMode = e.target.value;
  saveCfg();
  syncPerfUI(); // 显隐 方向/触底 行 vs 跳动速度 行
  if (perf.active && perf.mode === 'waterfall') startPerfMode('waterfall'); // 立即重启模式
});
$('perfWfDirection').addEventListener('change', (e) => {
  ensurePerfCfg().waterfallDirection = e.target.value;
  saveCfg();
  if (perf.active && perf.mode === 'waterfall') startPerfMode('waterfall'); // 方向立即生效
});
$('perfWfBottom').addEventListener('change', (e) => { ensurePerfCfg().waterfallBottom = e.target.value; saveCfg(); });
$('perfWfDwell').addEventListener('input', (e) => {
  ensurePerfCfg().waterfallDwell = Number(e.target.value);
  $('perfWfDwellVal').textContent = e.target.value + 's';
  saveCfg();
});
$('perfWfJumpSpeed')?.addEventListener('input', (e) => {
  ensurePerfCfg().arrayInterval = Number(e.target.value); // 复用 arrayInterval 字段
  $('perfWfJumpSpeedVal').textContent = e.target.value + 's';
  saveCfg();
  if (perf.active && perf.mode === 'waterfall' && perf.scrollMode === 'jump') scheduleWaterfallJumpTimer();
});
// 模式2 子设置（数量/间隔/过渡变化即时生效）
$('perfCardsCount').addEventListener('change', (e) => {
  ensurePerfCfg().cardsCount = Math.max(0, Math.min(24, Number(e.target.value) || 0));
  saveCfg();
  if (perf.active && perf.mode === 'cards') dealCardsFrame();
});
$('perfCardsInterval').addEventListener('input', (e) => {
  ensurePerfCfg().cardsInterval = Number(e.target.value);
  $('perfCardsIntervalVal').textContent = e.target.value + 's';
  saveCfg();
  if (perf.active && perf.mode === 'cards') scheduleCardsTimer();
});
$('perfCardsNoRepeat').addEventListener('click', (e) => {
  const c = ensurePerfCfg();
  c.cardsNoRepeat = !(c.cardsNoRepeat !== false);
  e.target.classList.toggle('on', c.cardsNoRepeat);
  saveCfg();
});
$('perfCardsFade').addEventListener('input', (e) => {
  ensurePerfCfg().cardsFade = Number(e.target.value);
  $('perfCardsFadeVal').textContent = e.target.value + 'ms';
  saveCfg();
});
$('perfCardsAnim').addEventListener('change', (e) => {
  ensurePerfCfg().cardsAnim = e.target.value;
  saveCfg();
  if (perf.active && perf.mode === 'cards') dealCardsFrame();
});
$('perfCardsSync').addEventListener('click', (e) => {
  const c = ensurePerfCfg();
  c.cardsSync = !(c.cardsSync !== false);
  e.target.classList.toggle('on', c.cardsSync);
  saveCfg();
});
$('perfCardsSyncMin').addEventListener('input', (e) => {
  const c = ensurePerfCfg();
  c.cardsSyncMin = Math.min(Number(e.target.value), c.cardsSyncMax ?? 2000);
  $('perfCardsSyncRangeVal').textContent = `${c.cardsSyncMin}–${c.cardsSyncMax}ms`;
  saveCfg();
});
$('perfCardsSyncMax').addEventListener('input', (e) => {
  const c = ensurePerfCfg();
  c.cardsSyncMax = Math.max(Number(e.target.value), c.cardsSyncMin ?? 0);
  $('perfCardsSyncRangeVal').textContent = `${c.cardsSyncMin}–${c.cardsSyncMax}ms`;
  saveCfg();
});
// 卡片动画：随机数量 / 随机特效
$('perfCardsRandomCount')?.addEventListener('click', (e) => {
  const c = ensurePerfCfg();
  c.cardsRandomCount = !(c.cardsRandomCount === true);
  e.target.classList.toggle('on', c.cardsRandomCount);
  syncPerfUI(); // 显隐数量范围行
  saveCfg();
  if (perf.active && perf.mode === 'cards') dealCardsFrame();
});
$('perfCardsCountMin')?.addEventListener('change', (e) => {
  const c = ensurePerfCfg();
  c.cardsCountMin = Math.max(1, Math.min(50, Number(e.target.value) || 3));
  saveCfg();
  if (perf.active && perf.mode === 'cards') dealCardsFrame();
});
$('perfCardsCountMax')?.addEventListener('change', (e) => {
  const c = ensurePerfCfg();
  c.cardsCountMax = Math.max(1, Math.min(50, Number(e.target.value) || 12));
  saveCfg();
  if (perf.active && perf.mode === 'cards') dealCardsFrame();
});
$('perfCardsRandomFx')?.addEventListener('click', (e) => {
  const c = ensurePerfCfg();
  c.cardsRandomFx = !(c.cardsRandomFx === true);
  e.target.classList.toggle('on', c.cardsRandomFx);
  saveCfg();
  if (perf.active && perf.mode === 'cards') dealCardsFrame();
});
$('perfCardsRandom')?.addEventListener('click', (e) => {
  const c = ensurePerfCfg();
  c.cardsRandom = !(c.cardsRandom === true);
  e.target.classList.toggle('on', c.cardsRandom);
  saveCfg();
  if (perf.active && perf.mode === 'cards') dealCardsFrame();
});
$('perfCardsFit')?.addEventListener('change', (e) => {
  ensurePerfCfg().cardsFit = e.target.value;
  saveCfg();
  if (perf.active && perf.mode === 'cards') dealCardsFrame();
});
// 模式3 子设置
$('perfArrayInterval').addEventListener('input', (e) => {
  ensurePerfCfg().arrayInterval = Number(e.target.value);
  $('perfArrayIntervalVal').textContent = e.target.value + 's';
  saveCfg();
  if (perf.active && perf.mode === 'array') scheduleArrayTimer();
});
$('perfArrayAnim')?.addEventListener('change', (e) => {
  ensurePerfCfg().arrayAnim = e.target.value;
  saveCfg();
  if (perf.active && perf.mode === 'array') dealArrayFrame();
});
$('perfArrayRandomFx')?.addEventListener('click', (e) => {
  const c = ensurePerfCfg();
  c.arrayRandomFx = !(c.arrayRandomFx === true);
  e.target.classList.toggle('on', c.arrayRandomFx);
  saveCfg();
  if (perf.active && perf.mode === 'array') dealArrayFrame();
});
// 模式4 幻灯片子设置
$('perfSlideCount').addEventListener('change', (e) => {
  ensurePerfCfg().slideCount = Math.max(0, Math.min(2, Number(e.target.value) || 0));
  saveCfg();
  if (perf.active && perf.mode === 'slideshow') startPerfMode('slideshow');
});
$('perfSlideInterval').addEventListener('input', (e) => {
  ensurePerfCfg().slideInterval = Number(e.target.value);
  $('perfSlideIntervalVal').textContent = e.target.value + 's';
  saveCfg();
  if (perf.active && perf.mode === 'slideshow') startPerfMode('slideshow');
});
$('perfSlideDuration').addEventListener('input', (e) => {
  ensurePerfCfg().slideDuration = Number(e.target.value);
  $('perfSlideDurationVal').textContent = e.target.value + 's';
  saveCfg();
});
$('perfSlideEffect').addEventListener('change', (e) => {
  ensurePerfCfg().slideEffect = e.target.value;
  saveCfg(); // 下一张换场即生效，不打断当前播放
});
$('perfSlideRandomFx').addEventListener('click', (e) => {
  const c = ensurePerfCfg();
  c.slideRandomFx = !(c.slideRandomFx !== false);
  e.target.classList.toggle('on', c.slideRandomFx);
  saveCfg();
});
$('perfSlideRandom')?.addEventListener('click', (e) => {
  const c = ensurePerfCfg();
  c.slideRandom = !(c.slideRandom === true);
  e.target.classList.toggle('on', c.slideRandom);
  saveCfg();
  if (perf.active && perf.mode === 'slideshow') startPerfMode('slideshow');
});
// 模式5 封面流子设置
$('perfCoverInterval').addEventListener('input', (e) => {
  ensurePerfCfg().coverInterval = Number(e.target.value);
  $('perfCoverIntervalVal').textContent = e.target.value + 's';
  saveCfg();
  if (perf.active && perf.mode === 'cover') startPerfMode('cover');
});
$('perfCoverEffect').addEventListener('change', (e) => {
  ensurePerfCfg().coverEffect = e.target.value;
  saveCfg(); // 下一次推进时生效
});
$('perfCoverSideCount')?.addEventListener('change', (e) => {
  ensurePerfCfg().coverSideCount = Math.max(2, Math.min(4, Number(e.target.value) || 3));
  saveCfg();
  if (perf.active && perf.mode === 'cover') startPerfMode('cover'); // 重建舞台
});
$('perfCoverRandomFx')?.addEventListener('click', (e) => {
  const c = ensurePerfCfg();
  c.coverRandomFx = !(c.coverRandomFx === true);
  e.target.classList.toggle('on', c.coverRandomFx);
  saveCfg(); // 下一次推进时生效
});
$('perfCoverRandom')?.addEventListener('click', (e) => {
  const c = ensurePerfCfg();
  c.coverRandom = !(c.coverRandom === true);
  e.target.classList.toggle('on', c.coverRandom);
  saveCfg();
  if (perf.active && perf.mode === 'cover') startPerfMode('cover');
});
// 模式6 3D 圆筒子设置
$('perfCarSpin').addEventListener('change', (e) => {
  ensurePerfCfg().carouselSpin = e.target.value;
  saveCfg();
  if (perf.active && perf.mode === 'carousel') startPerfMode('carousel'); // 推进方式切换需重启
});
$('perfCarInterval').addEventListener('input', (e) => {
  ensurePerfCfg().carouselInterval = Number(e.target.value);
  $('perfCarIntervalVal').textContent = e.target.value + 's';
  saveCfg();
  if (perf.active && perf.mode === 'carousel' && (perfCfg().carouselSpin || 'step') === 'step') {
    scheduleCarouselTimer(perfMedia()); // 重新计时
  }
});
$('perfCarSpeed').addEventListener('input', (e) => {
  ensurePerfCfg().carouselSpeed = Number(e.target.value);
  $('perfCarSpeedVal').textContent = e.target.value + '°/s';
  saveCfg(); // 连续模式下一帧积分即生效
});
$('perfCarVisible').addEventListener('change', (e) => {
  ensurePerfCfg().carouselVisible = Math.max(1, Math.min(3, Number(e.target.value) || 2));
  saveCfg();
  if (perf.active && perf.mode === 'carousel') startPerfMode('carousel'); // 环大小变化重建
});
$('perfCarWidth').addEventListener('input', (e) => {
  ensurePerfCfg().carouselWidth = Number(e.target.value);
  $('perfCarWidthVal').textContent = e.target.value + 'vw';
  saveCfg();
  if (perf.active && perf.mode === 'carousel') carResize(); // 半径/卡宽热应用，不打断角度
});
$('perfCarRandom')?.addEventListener('click', (e) => {
  const c = ensurePerfCfg();
  c.carouselRandomStart = !(c.carouselRandomStart === true);
  e.target.classList.toggle('on', c.carouselRandomStart);
  saveCfg(); // 下次进入模式时生效
});
$('perfCarShape').addEventListener('change', (e) => {
  ensurePerfCfg().carouselShape = e.target.value === 'polyhedron' ? 'polyhedron' : 'cylinder';
  saveCfg();
  if (perf.active && perf.mode === 'carousel') startPerfMode('carousel'); // 环面数变化重建
});
$('perfCarSolid').addEventListener('change', (e) => {
  ensurePerfCfg().carouselSolid = e.target.value;
  saveCfg();
  if (perf.active && perf.mode === 'carousel' && (perfCfg().carouselShape || 'cylinder') === 'polyhedron') {
    startPerfMode('carousel'); // 体式变化重建
  }
});
$('perfCarPolyInterval').addEventListener('input', (e) => {
  ensurePerfCfg().carouselPolyInterval = Math.max(0.5, Math.min(60, Number(e.target.value) || 6));
  $('perfCarPolyIntervalVal').textContent = e.target.value + 's';
  saveCfg();
  if (perf.active && perf.mode === 'carousel' && (perfCfg().carouselShape || 'cylinder') === 'polyhedron') {
    startPerfMode('carousel'); // 重挂步进定时器（新周期）
  }
});
$('perfCarPolySize').addEventListener('input', (e) => {
  ensurePerfCfg().carouselPolySize = Math.max(12, Math.min(45, Number(e.target.value) || 27));
  $('perfCarPolySizeVal').textContent = e.target.value + '%';
  saveCfg();
  if (perf.active && perf.mode === 'carousel' && (perfCfg().carouselShape || 'cylinder') === 'polyhedron') {
    polyLayout(); // 大小热应用：重算 R 与卡边长，翻滚角保持
  }
});
// 3D 圆筒：同时播放视频数上限（可见范围内的视频最多同时起播 N 个）
$('perfCarVidLimit').addEventListener('change', (e) => {
  const c = ensurePerfCfg();
  c.perfVidLimit = Math.max(1, Math.min(30, Number(e.target.value) || 6));
  e.target.value = String(c.perfVidLimit);
  saveCfg();
  if (perf.active && perf.mode === 'carousel') {
    if ((perfCfg().carouselShape || 'cylinder') === 'polyhedron') polyVideosTick();
    else carVisibleVideos(perfMedia());
  }
});
// 模式7 活拼贴墙子设置
$('perfMosCols').addEventListener('change', (e) => {
  ensurePerfCfg().mosaicCols = Math.max(2, Math.min(8, Number(e.target.value) || 4));
  saveCfg();
  if (perf.active && perf.mode === 'mosaic') startPerfMode('mosaic'); // 网格重建
});
$('perfMosRows').addEventListener('change', (e) => {
  ensurePerfCfg().mosaicRows = Math.max(2, Math.min(6, Number(e.target.value) || 3));
  saveCfg();
  if (perf.active && perf.mode === 'mosaic') startPerfMode('mosaic');
});
$('perfMosInterval').addEventListener('input', (e) => {
  ensurePerfCfg().mosaicInterval = Number(e.target.value);
  $('perfMosIntervalVal').textContent = e.target.value + 's';
  saveCfg(); // 每格定时器到点后按新间隔续期，不打断当前节奏
});
$('perfMosJitter').addEventListener('click', (e) => {
  const c = ensurePerfCfg();
  c.mosaicJitter = !(c.mosaicJitter !== false);
  e.target.classList.toggle('on', c.mosaicJitter);
  saveCfg();
});
$('perfMosAnim').addEventListener('change', (e) => {
  ensurePerfCfg().mosaicAnim = e.target.value;
  saveCfg(); // 下一次换片生效
});
$('perfMosVideos').addEventListener('change', (e) => {
  ensurePerfCfg().mosaicVideoCount = Math.max(0, Math.min(30, Number(e.target.value) || 0));
  saveCfg();
  if (perf.active && perf.mode === 'mosaic') startPerfMode('mosaic'); // 视频格重新分配
});
$('perfMosWave').addEventListener('click', (e) => {
  const c = ensurePerfCfg();
  c.mosaicWave = !(c.mosaicWave === true);
  e.target.classList.toggle('on', c.mosaicWave);
  saveCfg();
  if (perf.active && perf.mode === 'mosaic') {
    if (c.mosaicWave) scheduleMosaicWave();
    else if (perf.timer) { clearTimeout(perf.timer); perf.timer = 0; }
  }
});
$('perfMosWaveInterval').addEventListener('input', (e) => {
  ensurePerfCfg().mosaicWaveInterval = Number(e.target.value);
  $('perfMosWaveIntervalVal').textContent = e.target.value + 's';
  saveCfg();
  if (perf.active && perf.mode === 'mosaic' && perfCfg().mosaicWave) scheduleMosaicWave(); // 重新计时
});
$('perfMosGap').addEventListener('input', (e) => {
  ensurePerfCfg().mosaicGap = Number(e.target.value);
  $('perfMosGapVal').textContent = e.target.value + 'px';
  saveCfg();
  const g = $('perfOverlay')?.querySelector('.mosaic-grid');
  if (g) g.style.gap = e.target.value + 'px'; // 间隙热应用
});
$('perfMosFocus').addEventListener('change', (e) => {
  ensurePerfCfg().mosaicFocus = e.target.value;
  saveCfg();
  if (perf.active && perf.mode === 'mosaic') {
    if (perf._mosFocusTimer) { clearTimeout(perf._mosFocusTimer); perf._mosFocusTimer = 0; }
    const f = perfCfg().mosaicFocus || 'off';
    if (f === 'random') mosFocusPick();
    else if (f === 'timer') { mosFocusPick(); scheduleMosaicFocus(); } // 重新挂重挑链
    else mosFocusOff();
  }
});
$('perfMosFocusInterval').addEventListener('input', (e) => {
  ensurePerfCfg().mosaicFocusInterval = Number(e.target.value);
  $('perfMosFocusIntervalVal').textContent = e.target.value + 's';
  saveCfg();
  if (perf.active && perf.mode === 'mosaic' && (perfCfg().mosaicFocus || 'off') === 'timer') {
    if (perf._mosFocusTimer) { clearTimeout(perf._mosFocusTimer); perf._mosFocusTimer = 0; }
    scheduleMosaicFocus(); // 重新计时
  }
});
// 模式8 漂浮粒子流子设置
$('perfFltCount').addEventListener('change', (e) => {
  ensurePerfCfg().floatCount = Math.max(6, Math.min(24, Number(e.target.value) || 12));
  saveCfg();
  if (perf.active && perf.mode === 'float') startPerfMode('float');
});
$('perfFltSpeed').addEventListener('input', (e) => {
  ensurePerfCfg().floatSpeed = Number(e.target.value);
  $('perfFltSpeedVal').textContent = e.target.value + 'x';
  saveCfg(); // 下一帧积分即生效
});
$('perfFltSpin').addEventListener('input', (e) => {
  ensurePerfCfg().floatSpin = Number(e.target.value);
  $('perfFltSpinVal').textContent = e.target.value + '°';
  saveCfg();
  const v = Math.max(0, Math.min(20, Number(e.target.value) || 0));
  for (const card of fltCards) card.spin = v; // 摆动幅度热应用
});
$('perfFltDepth').addEventListener('click', (e) => {
  const c = ensurePerfCfg();
  c.floatDepth = !(c.floatDepth !== false);
  e.target.classList.toggle('on', c.floatDepth);
  saveCfg();
  if (perf.active && perf.mode === 'float') startPerfMode('float'); // 深度样式随卡定型，需重铺
});
$('perfFltVideos').addEventListener('change', (e) => {
  ensurePerfCfg().floatVideos = Math.max(0, Math.min(30, Number(e.target.value) || 0));
  saveCfg();
  if (perf.active && perf.mode === 'float') startPerfMode('float');
});
$('perfFltSwap').addEventListener('change', (e) => {
  ensurePerfCfg().floatSwap = e.target.value;
  saveCfg();
  if (perf.active && perf.mode === 'float') startPerfMode('float'); // timer 定时器启停
});
$('perfFltInterval').addEventListener('input', (e) => {
  ensurePerfCfg().floatInterval = Number(e.target.value);
  $('perfFltIntervalVal').textContent = e.target.value + 's';
  saveCfg();
  if (perf.active && perf.mode === 'float' && (perfCfg().floatSwap || 'wrap') === 'timer') {
    startPerfMode('float'); // 重新计时
  }
});
// 模式9 时空隧道子设置（speed/count/videos/start 按子模式独立记忆）
$('perfTunShape').addEventListener('change', (e) => {
  ensurePerfCfg().tunnelShape = e.target.value;
  saveCfg();
  if (perf.active && perf.mode === 'tunnel') startPerfMode('tunnel'); // 结构重建
  syncPerfUI(); // 回填当前子模式的独立参数
});
$('perfTunSpeed').addEventListener('input', (e) => {
  tunSetSub('speed', Number(e.target.value));
  $('perfTunSpeedVal').textContent = e.target.value + 'x';
  saveCfg(); // 下一帧积分即生效
});
$('perfTunCount').addEventListener('change', (e) => {
  tunSetSub('count', Math.max(6, Math.min(36, Number(e.target.value) || 14)));
  saveCfg();
  if (perf.active && perf.mode === 'tunnel') startPerfMode('tunnel'); // 数量变化重建结构
});
$('perfTunVideos').addEventListener('change', (e) => {
  tunSetSub('videos', Math.max(0, Math.min(30, Number(e.target.value) || 0)));
  saveCfg();
  if (perf.active && perf.mode === 'tunnel') tunVideosTick(perfCfg()); // 起播上限热应用
});
$('perfTunCoreVideos').addEventListener('change', (e) => {
  ensurePerfCfg().tunnelCoreVideos = Math.max(1, Math.min(6, Number(e.target.value) || 2));
  saveCfg();
  if (perf.active && perf.mode === 'tunnel') tunVideosTick(perfCfg()); // 立即生效
});
$('perfTunWallVideos').addEventListener('change', (e) => {
  ensurePerfCfg().tunnelWallVideos = Math.max(0, Math.min(6, Number(e.target.value) || 0));
  saveCfg();
  if (perf.active && perf.mode === 'tunnel') tunVideosTick(perfCfg()); // 立即生效
});
$('perfTunStart').addEventListener('input', (e) => {
  tunSetSub('start', Math.max(5, Math.min(90, Number(e.target.value) || 30)));
  $('perfTunStartVal').textContent = e.target.value + '%';
  saveCfg(); // 下一帧 tick 即生效
});
$('perfTunNearZ').addEventListener('input', (e) => {
  ensurePerfCfg().tunnelNearZ = Math.max(300, Math.min(950, Number(e.target.value) || 800));
  $('perfTunNearZVal').textContent = e.target.value + 'px';
  saveCfg();
});
$('perfTunNearZ').addEventListener('change', () => {
  tunResize(); // 近端穿出平面：松手应用（管道重建，其余映射）
});
$('perfTunFarZ').addEventListener('input', (e) => {
  ensurePerfCfg().tunnelFarZ = Math.max(1500, Math.min(6000, Number(e.target.value) || 3300));
  $('perfTunFarZVal').textContent = e.target.value + 'px';
  saveCfg();
});
$('perfTunFarZ').addEventListener('change', () => {
  tunResize();
});
$('perfTunDOF').addEventListener('input', (e) => {
  ensurePerfCfg().tunnelDof = Math.max(0, Math.min(30, Number(e.target.value) || 0));
  $('perfTunDOFVal').textContent = e.target.value;
  saveCfg(); // 下一帧 tunApply 即生效
});
$('perfTunNeon').addEventListener('click', (e) => {
  const next = !e.target.classList.contains('on');
  e.target.classList.toggle('on', next);
  ensurePerfCfg().tunnelNeon = next;
  saveCfg();
  tunNeonFront(); // 立即生效（暂停时也一样）：关闭→清掉全部残留点亮（含闪烁中的），开启→点亮所有越过进入时机深度的卡
});
$('perfTunNeonEnter').addEventListener('input', (e) => {
  ensurePerfCfg().tunnelNeonEnter = Math.max(0, Math.min(100, Number(e.target.value) || 0));
  $('perfTunNeonEnterVal').textContent = e.target.value + '%';
  saveCfg();
  tunNeonFront(); // 时机点移动 → 立即按新深度补点亮/收回（暂停时同样即时生效）
});
$('perfTunWallBright').addEventListener('input', (e) => {
  ensurePerfCfg().tunnelWallBright = Math.max(30, Math.min(150, Number(e.target.value) || 100));
  $('perfTunWallBrightVal').textContent = e.target.value + '%';
  saveCfg();
  tunRetint(); // 亮度即时生效（发光卡不受影响）
});
$('perfTunWallOpacity').addEventListener('input', (e) => {
  ensurePerfCfg().tunnelWallOpacity = Math.max(0, Math.min(100, Number(e.target.value) || 0));
  $('perfTunWallOpacityVal').textContent = e.target.value + '%';
  saveCfg();
  tunRetint(); // 透明度即时生效
});
$('perfTunRandOpacity').addEventListener('input', (e) => {
  ensurePerfCfg().tunnelRandOpacity = Math.max(0, Math.min(100, Number(e.target.value) || 0));
  $('perfTunRandOpacityVal').textContent = e.target.value + '%';
  saveCfg();
  tunRerollWall('trans'); // 即时对已发牌氛围卡重掷随机透明（中签 35-75%，覆盖透明度滑块）
});
$('perfTunRandOpaque').addEventListener('input', (e) => {
  ensurePerfCfg().tunnelRandOpaque = Math.max(0, Math.min(100, Number(e.target.value) || 0));
  $('perfTunRandOpaqueVal').textContent = e.target.value + '%';
  saveCfg();
  tunRerollWall('force'); // 即时重掷随机不透明（中签恒 100%，覆盖透明度滑块）
});
$('perfTunNeonWidth').addEventListener('input', (e) => {
  ensurePerfCfg().tunnelNeonWidth = Math.max(0, Math.min(6, Number(e.target.value) || 0));
  $('perfTunNeonWidthVal').textContent = e.target.value + 'px';
  saveCfg();
  tunNeonRefreshSteady(); // 所有已点亮主轴卡即时更新线宽
});
$('perfTunNeonGlowAmt').addEventListener('input', (e) => {
  ensurePerfCfg().tunnelNeonGlowAmt = Math.max(0, Math.min(100, Number(e.target.value) || 0));
  $('perfTunNeonGlowAmtVal').textContent = e.target.value + '%';
  saveCfg();
  tunNeonRefreshSteady(); // 所有已点亮主轴卡即时更新辉光
});
$('perfTunGlow').addEventListener('input', (e) => {
  ensurePerfCfg().tunnelGlow = Math.max(80, Math.min(600, Number(e.target.value) || 240));
  $('perfTunGlowVal').textContent = e.target.value + 'px';
  saveCfg();
  tunApplyVanish();
});
$('perfTunSpin').addEventListener('input', (e) => {
  ensurePerfCfg().tunnelSpin = Math.max(0, Math.min(30, Number(e.target.value) || 0));
  $('perfTunSpinVal').textContent = e.target.value;
  saveCfg(); // 下一帧积分即生效
});
$('perfTunGlowRate').addEventListener('input', (e) => {
  ensurePerfCfg().tunnelGlowRate = Math.max(0, Math.min(100, Number(e.target.value) || 0));
  $('perfTunGlowRateVal').textContent = e.target.value + '%';
  saveCfg();
  tunRerollWall('glow'); // 即时重掷发光（中签卡亮度恒 100%，覆盖亮度滑块）
});
$('perfTunNeonRate').addEventListener('input', (e) => {
  ensurePerfCfg().tunnelNeonRate = Math.max(0, Math.min(100, Number(e.target.value) || 0));
  $('perfTunNeonRateVal').textContent = e.target.value + '%';
  saveCfg();
  tunRerollWall('neon'); // 即时重掷霓虹描边（氛围卡霓虹概率，独立抽奖）
});
$('perfTunGlitchRate').addEventListener('input', (e) => {
  ensurePerfCfg().tunnelGlitchRate = Math.max(0, Math.min(100, Number(e.target.value) || 0));
  $('perfTunGlitchRateVal').textContent = e.target.value + '%';
  saveCfg();
  tunRerollWall('glitch'); // 即时重掷科技失真滤镜
});
$('perfTunCoreN').addEventListener('change', (e) => {
  ensurePerfCfg().tunnelCoreN = Math.max(0, Math.min(14, Number(e.target.value) || 0));
  saveCfg();
  if (perf.active && perf.mode === 'tunnel') startPerfMode('tunnel'); // 数量变化重建
});
$('perfTunCoreSize').addEventListener('input', (e) => {
  ensurePerfCfg().tunnelCoreSize = Math.max(8, Math.min(40, Number(e.target.value) || 16));
  $('perfTunCoreSizeVal').textContent = e.target.value + '%';
  saveCfg();
  if (perf.active && perf.mode === 'tunnel') tunCoreRelayout(); // 热应用不打断推进
});
$('perfTunCoreGap').addEventListener('input', (e) => {
  ensurePerfCfg().tunnelCoreGap = Math.max(0.4, Math.min(3, Number(e.target.value) || 1));
  $('perfTunCoreGapVal').textContent = Number(e.target.value).toFixed(1) + 'x';
  saveCfg();
  if (perf.active && perf.mode === 'tunnel') tunCoreRelayout();
});
$('perfTunDrift').addEventListener('input', (e) => {
  ensurePerfCfg().tunnelCoreDrift = Math.max(0, Math.min(30, Number(e.target.value) || 0));
  $('perfTunDriftVal').textContent = e.target.value + '%';
  saveCfg(); // 下一帧姿态即生效
});
$('perfTunVpx').addEventListener('input', (e) => {
  ensurePerfCfg().tunnelVpx = Math.max(-20, Math.min(20, Number(e.target.value) || 0));
  $('perfTunVpxVal').textContent = e.target.value + '%';
  saveCfg();
  tunApplyVanish();
});
$('perfTunVpy').addEventListener('input', (e) => {
  ensurePerfCfg().tunnelVpy = Math.max(-20, Math.min(20, Number(e.target.value) || 0));
  $('perfTunVpyVal').textContent = e.target.value + '%';
  saveCfg();
  tunApplyVanish();
});
$('perfTunStars').addEventListener('click', (e) => {
  const c = ensurePerfCfg();
  c.tunnelStars = !(c.tunnelStars !== false);
  e.target.classList.toggle('on', c.tunnelStars);
  saveCfg();
  if (tunStarsEl) tunStarsEl.style.display = c.tunnelStars ? '' : 'none'; // 热开关
});
// 通用：静音（同时作用于预判播放池中的表演视频）
$('perfMute').addEventListener('click', (e) => {
  const c = ensurePerfCfg();
  c.mute = !(c.mute !== false);
  e.target.classList.toggle('on', c.mute);
  for (const pe of perfVidPool.values()) pe.v.muted = c.mute !== false;
  if (c.mute && perf.active) muteAllCardPreviews();
  saveCfg();
});

// （渲染管线已移除：画廊视频卡片预览统一用 HTML5 <video>，TS 等格式经 get_playable_path 重封装）
const RG = { enabled: false, suppressed: false };

async function initRenderGallery() {}
async function destroyRenderGallery() {}
async function toggleRenderPipeline() {}
function scheduleRenderSync() {}
function boxRadiusCss() { return 0; }
/** 画廊视频卡片同步（渲染管线已移除，卡片预览用 HTML5 video） */
async function syncRenderGallery() {}
window.syncRenderGallery = syncRenderGallery;
