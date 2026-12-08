// ═══════════════════════════════════════════════════════
// subtitles.js — 字幕自动发现 / 解析 / 叠加渲染
//
//  · 扫描视频所在目录的字幕（Rust 端 find_subtitles）
//  · 读取原始字节后按 BOM / UTF-8 / GB18030 自动解码
//  · 支持 SRT / VTT / ASS / SSA 解析为统一 cues
//  · 用 DOM 覆盖层渲染，样式（字体/颜色/描边/背景/圆角…）全部可配
// ═══════════════════════════════════════════════════════
import { invoke } from './vendor/core.js';

const detectCache = new Map();   // videoPath -> Promise<SubtitleFile[]>
const cueCache = new Map();      // encoding|path -> Promise<cue[]>
const layers = new Set();        // 活跃的字幕图层（配置变更时统一样式刷新）
let CFG = {};

/** 当前字幕配置（AppConfig 的子集，由 main.js 传入） */
export function setSubtitleConfig(cfg) {
  CFG = cfg || {};
  for (const l of layers) l.applyConfig();
}

/** 清理目录/筛选变化后的检测缓存（解析结果按文件路径缓存，无需清） */
export function clearSubtitleDetectCache() {
  detectCache.clear();
}

/** 扫描视频同目录字幕：返回 [{path,name,ext,matched}] */
export async function detectSubtitles(videoPath) {
  if (!videoPath) return [];
  if (!detectCache.has(videoPath)) {
    const p = invoke('find_subtitles', { videoPath }).catch(() => []);
    detectCache.set(videoPath, p);
  }
  return detectCache.get(videoPath);
}

/** 优先匹配同名字幕；没有同名返回 null */
export function pickBestSubtitle(list) {
  if (!Array.isArray(list)) return null;
  return list.find((s) => s && s.matched) || null;
}

/** 读取并解析字幕（带缓存） */
export async function loadSubtitleCues(path, encoding) {
  if (!path) return [];
  const enc = encoding || 'auto';
  const key = `${enc}|${path}`;
  if (!cueCache.has(key)) {
    const p = (async () => {
      const b64 = await invoke('read_subtitle_bytes', { path });
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const text = decodeSubtitle(bytes, enc);
      const ext = (path.match(/\.([^.\\/]+)$/) || [])[1]?.toLowerCase() || '';
      return parseSubtitle(text, ext);
    })();
    cueCache.set(key, p);
    p.catch(() => cueCache.delete(key));
  }
  return cueCache.get(key);
}

/** 字节 → 文本：BOM 优先，其次严格 UTF-8，再退回 GB18030 */
function decodeSubtitle(bytes, encoding) {
  const enc = (encoding || 'auto').toLowerCase();
  if (enc !== 'auto') {
    try { return new TextDecoder(enc).decode(bytes); } catch { /* 回退自动识别 */ }
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { /* 继续 */ }
  try { return new TextDecoder('gb18030').decode(bytes); } catch { /* 继续 */ }
  try { return new TextDecoder('gbk').decode(bytes); } catch { /* 继续 */ }
  return new TextDecoder('utf-8').decode(bytes);
}

/** 根据扩展名解析为按时间排序的 cues（start/end 秒，text 可含换行） */
export function parseSubtitle(text, ext) {
  const src = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const e = (ext || '').toLowerCase();
  let cues;
  if (e === 'ass' || e === 'ssa') cues = parseAss(src);
  else cues = parseSrtLike(src); // SRT / VTT 共用（VTT 的 WEBVTT/NOTE 块无箭头会被跳过）
  cues.sort((a, b) => a.start - b.start);
  return cues;
}

function parseTimeToken(tok) {
  const parts = String(tok || '').trim().split(':');
  let h = 0, m = 0, s = 0;
  if (parts.length === 3) {
    h = Number(parts[0]); m = Number(parts[1]); s = Number(parts[2].replace(',', '.'));
  } else if (parts.length === 2) {
    m = Number(parts[0]); s = Number(parts[1].replace(',', '.'));
  } else {
    return NaN;
  }
  return h * 3600 + m * 60 + s;
}

function parseTiming(line) {
  const [a, b] = String(line).split('-->');
  if (!b) return null;
  const start = parseTimeToken(a);
  const end = parseTimeToken(b.trim().split(/\s+/)[0]);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return [start, end];
}

/** SRT / WebVTT：时间轴行 + 后续文本行 */
function parseSrtLike(text) {
  const cues = [];
  const blocks = text.split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split('\n').filter((l) => l.trim() !== '');
    if (!lines.length) continue;
    const ti = lines.findIndex((l) => l.includes('-->'));
    if (ti < 0) continue;
    const times = parseTiming(lines[ti]);
    if (!times) continue;
    const body = lines.slice(ti + 1).join('\n').replace(/<[^>]+>/g, '').trim();
    if (!body) continue;
    cues.push({ start: times[0], end: times[1], text: body });
  }
  return cues;
}

/** ASS / SSA：解析 [Events] 段，忽略样式覆盖标签，应用文本改用全局样式 */
function parseAss(text) {
  const cues = [];
  let inEvents = false;
  let format = null;
  const idx = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (/^\[.*\]$/.test(line)) {
      inEvents = /^\[events\]$/i.test(line);
      format = null;
      continue;
    }
    if (!inEvents) continue;
    if (/^format\s*:/i.test(line)) {
      format = line.slice(line.indexOf(':') + 1).split(',').map((s) => s.trim().toLowerCase());
      format.forEach((n, i) => { idx[n] = i; });
      continue;
    }
    if (!/^dialogue\s*:/i.test(line)) continue;
    const body = raw.slice(raw.indexOf(':') + 1);
    const parts = splitLimited(body, (format ? format.length : 10) - 1, ',');
    const at = (name, fallback) => parts[idx[name] ?? fallback] ?? '';
    const start = parseTimeToken(at('start', 1));
    const end = parseTimeToken(at('end', 2));
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const bodyText = at('text', 9)
      .replace(/\{[^}]*\}/g, '')
      .replace(/\\[Nn]/g, '\n')
      .replace(/\\h/g, ' ')
      .trim();
    if (!bodyText) continue;
    cues.push({ start, end, text: bodyText });
  }
  return cues;
}

function splitLimited(s, n, sep) {
  const out = [];
  let rest = s;
  for (let i = 0; i < n; i++) {
    const k = rest.indexOf(sep);
    if (k < 0) break;
    out.push(rest.slice(0, k));
    rest = rest.slice(k + 1);
  }
  out.push(rest);
  return out;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function rgba(hex, alpha) {
  const h = String(hex || '#000000').replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
  const r = Number.isFinite(n) ? (n >> 16) & 255 : 0;
  const g = Number.isFinite(n) ? (n >> 8) & 255 : 0;
  const b = Number.isFinite(n) ? n & 255 : 0;
  const a = Math.max(0, Math.min(1, Number(alpha)));
  return `rgba(${r}, ${g}, ${b}, ${Number.isFinite(a) ? a : 1})`;
}

/**
 * 单个播放器的字幕图层。
 * @param {HTMLVideoElement} video 绑定视频
 * @param {HTMLElement} layerEl 覆盖层元素（内部需有 .subtitle-text）
 * @param {{card?:boolean, getTime?:()=>number}} opts
 *   card=true 时字号按画面高度自适应；getTime 返回原始时间轴秒数（转码/卡片片段需加偏移）
 */
export class SubtitleLayer {
  constructor(video, layerEl, opts = {}) {
    this.video = video;
    this.layer = layerEl;
    this.card = !!opts.card;
    this.getTime = opts.getTime || (() => video.currentTime || 0);
    this.textEl = layerEl.querySelector('.subtitle-text') || layerEl;
    this.cues = [];
    this.enabled = false;
    this._lastText = null;
    this._raf = 0;
    this._onTime = () => this.tick();
    this._onPlay = () => this._startRaf();
    this._onPause = () => this._stopRaf();
    this._onResize = () => this._position();
    for (const ev of ['timeupdate', 'seeking', 'seeked', 'loadedmetadata']) {
      video.addEventListener(ev, this._onTime);
    }
    video.addEventListener('play', this._onPlay);
    video.addEventListener('pause', this._onPause);
    video.addEventListener('ended', this._onPause);
    if (!this.card) {
      window.addEventListener('resize', this._onResize);
      document.addEventListener('fullscreenchange', this._onResize);
    }
    layers.add(this);
    this.applyConfig();
  }

  /** 应用当前样式配置 */
  applyConfig() {
    const c = CFG || {};
    const s = this.layer.style;
    s.setProperty('--sub-color', rgba(c.subtitleColor || '#ffffff', c.subtitleOpacity ?? 1));
    s.setProperty('--sub-bg', rgba(c.subtitleBgColor || '#000000', c.subtitleBgOpacity ?? 0.45));
    s.setProperty('--sub-radius', `${Math.max(0, Number(c.subtitleBgRadius ?? 8))}px`);
    s.setProperty('--sub-pad-y', `${Math.max(0, Number(c.subtitleBgPadding ?? 3))}px`);
    s.setProperty('--sub-pad-x', `${Math.max(0, Number(c.subtitleBgPadding ?? 3) * 1.8)}px`);
    s.setProperty('--sub-family', c.subtitleFontFamily || 'Microsoft YaHei UI, sans-serif');
    s.setProperty('--sub-style', c.subtitleFontStyle || 'normal');
    s.setProperty('--sub-weight', String(c.subtitleFontWeight ?? 600));
    s.setProperty('--sub-stroke', `${Math.max(0, Number(c.subtitleStrokeWidth ?? 0))}px`);
    s.setProperty('--sub-stroke-color', c.subtitleStrokeColor || '#000000');
    s.setProperty('--sub-shadow', (() => {
      const sh = Math.max(0, Number(c.subtitleShadow ?? 3));
      return sh > 0 ? `0 0 ${sh}px rgba(0,0,0,.85), 0 1px 2px rgba(0,0,0,.9)` : 'none';
    })());
    s.setProperty('--sub-lh', String(c.subtitleLineHeight ?? 1.3));
    s.setProperty('--sub-ls', `${Number(c.subtitleLetterSpacing ?? 0)}px`);
    s.setProperty('--sub-maxw', `${Math.max(30, Math.min(100, Number(c.subtitleMaxWidth ?? 88)))}%`);
    s.setProperty('--sub-bottom', `${Math.max(0, Math.min(60, Number(c.subtitleBottom ?? 8)))}%`);
    s.setProperty('--sub-align', c.subtitleAlign || 'center');
    if (!this.card) {
      s.setProperty('--sub-fs', `${Math.max(8, Number(c.subtitleFontSize ?? 32))}px`);
    }
    this._lastText = null;
    this._posAt = 0;
    this.tick();
  }

  setCues(cues) {
    this.cues = Array.isArray(cues) ? cues : [];
    this._lastText = null;
    this._posAt = 0;
    this.tick();
  }

  setEnabled(on) {
    this.enabled = !!on;
    this._lastText = null;
    if (this.enabled) {
      this.tick();
      if (!this.video.paused) this._startRaf();
    } else {
      this._stopRaf();
      this._render('');
    }
  }

  touch() {
    this._lastText = null;
    this.tick();
  }

  /** 重挂到新的容器（卡片池化复用） */
  attachTo(parent) {
    if (this.layer.parentElement !== parent) parent.appendChild(this.layer);
    this._lastText = null;
    this._posAt = 0;
    this.tick();
  }

  /** 从 DOM 摘下但保留对象（卡片入池） */
  detach() {
    this._stopRaf();
    this.layer.remove();
  }

  destroy() {
    this._stopRaf();
    for (const ev of ['timeupdate', 'seeking', 'seeked', 'loadedmetadata']) {
      this.video.removeEventListener(ev, this._onTime);
    }
    this.video.removeEventListener('play', this._onPlay);
    this.video.removeEventListener('pause', this._onPause);
    this.video.removeEventListener('ended', this._onPause);
    if (!this.card) {
      window.removeEventListener('resize', this._onResize);
      document.removeEventListener('fullscreenchange', this._onResize);
    }
    layers.delete(this);
    this.layer.remove();
    this.cues = [];
  }

  _startRaf() {
    if (this._raf || this.card) return; // 卡片用 timeupdate 即可，避免多卡 60fps 开销
    const loop = () => {
      this._textTick();
      this._raf = requestAnimationFrame(loop);
    };
    this._raf = requestAnimationFrame(loop);
  }

  _stopRaf() {
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = 0;
  }

  _isVisible() {
    const c = CFG || {};
    if (!this.enabled || !this.cues.length) return false;
    if (c.subtitleEnabled === false) return false;
    if (this.card && c.subtitleCardEnabled === false) return false;
    return true;
  }

  _time() {
    const delay = Number((CFG || {}).subtitleDelay) || 0;
    return (Number(this.getTime()) || 0) - delay;
  }

  tick() {
    if (!this.layer.isConnected) return; // 池中已摘下：重挂时 attachTo 会补一次
    if (!this._isVisible()) { this._render(''); return; }
    // 卡片数量多时避免每帧读 rect：0.8s 校准一次即可（尺寸变化不频繁）
    if (!this.card || !this._posAt || performance.now() - this._posAt > 800) {
      this._posAt = performance.now();
      this._position();
    }
    this._textTick();
  }

  _textTick() {
    if (!this._isVisible()) { this._render(''); return; }
    const active = this._active(this._time());
    const text = active.map((q) => q.text).join('\n');
    if (text !== this._lastText) this._render(text);
  }

  _position() {
    if (!this._isVisible()) return;
    const el = this.layer;
    const parent = el.parentElement;
    if (!parent) return;
    const vr = this.video.getBoundingClientRect();
    const pr = parent.getBoundingClientRect();
    if (vr.width < 2 || vr.height < 2 || this.video.classList.contains('hidden')) {
      el.style.visibility = 'hidden';
      return;
    }
    el.style.visibility = '';
    // 视频缩放后画面可能溢出舞台：字幕按可见区域钳制，避免被推到可视范围外
    const left = Math.max(0, vr.left - pr.left);
    const top = Math.max(0, vr.top - pr.top);
    const right = Math.min(pr.width, vr.right - pr.left);
    const bottom = Math.min(pr.height, vr.bottom - pr.top);
    const vw = Math.max(2, right - left);
    const vh = Math.max(2, bottom - top);
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    el.style.width = `${vw}px`;
    el.style.height = `${vh}px`;
    const bottomPct = Math.max(0, Math.min(60, Number((CFG || {}).subtitleBottom ?? 8)));
    const padX = this.card ? 4 : Math.max(8, vw * 0.03);
    const padY = this.card
      ? (vh * bottomPct / 100) * 0.5 + 4
      : (vh * bottomPct / 100) + 8;
    el.style.padding = `0 ${padX}px ${padY}px`;
    if (this.card) {
      const base = Math.max(8, Number((CFG || {}).subtitleFontSize ?? 32));
      const scale = Math.max(0.4, Number((CFG || {}).subtitleCardFontScale ?? 100) / 100);
      const fs = Math.max(9, Math.min(34, base * (vh / 720) * scale));
      el.style.setProperty('--sub-fs', `${fs.toFixed(2)}px`);
    }
  }

  /** 找出当前时间激活的字幕（通常 1 条，双语可能多条） */
  _active(t) {
    const cues = this.cues;
    let lo = 0, hi = cues.length - 1, idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].start <= t) { idx = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (idx < 0) return [];
    const out = [];
    // 向前回溯覆盖跨度较长的字幕（限制条数避免极端字幕文件拖慢）
    for (let i = idx, n = 0; i >= 0 && n < 24; i--, n++) {
      const q = cues[i];
      if (q.end > t && q.start <= t) out.push(q);
      else if (q.end <= t && n > 0) break;
    }
    out.reverse();
    return out;
  }

  _render(text) {
    if (!text) {
      if (this._lastText !== '') this.textEl.innerHTML = '';
      this._lastText = '';
      this.layer.classList.add('sub-hidden');
      return;
    }
    this._lastText = text;
    this.layer.classList.remove('sub-hidden');
    this.textEl.innerHTML = text
      .split('\n')
      .map((line) => `<span class="sub-line">${escapeHtml(line) || '&nbsp;'}</span>`)
      .join('<br>');
  }
}
