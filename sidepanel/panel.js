import { ZipWriter } from '../lib/zip.js';
import {
  getDirHandle,
  setDirHandle,
  clearDirHandle,
  dirPermission,
  writeFileToDir,
} from './dirstore.js';

const $ = (sel) => document.querySelector(sel);
const els = {
  list: $('#list'),
  empty: $('#empty'),
  status: $('#status'),
  count: $('#productCount'),
  checkAll: $('#checkAll'),
  btnPack: $('#btnPack'),
  btnDirect: $('#btnDirect'),
  btnClear: $('#btnClear'),
  btnRefresh: $('#btnRefresh'),
  pickedHint: $('#pickedHint'),
  btnClearPicked: $('#btnClearPicked'),
  btnSettings: $('#btnSettings'),
  settingsCaret: $('#settingsCaret'),
  settingsBody: $('#settingsBody'),
  downloadDir: $('#downloadDir'),
  dirDisplay: $('#dirDisplay'),
  dirPathLine: $('#dirPathLine'),
  dirPath: $('#dirPath'),
  btnCopyPath: $('#btnCopyPath'),
  btnChooseDir: $('#btnChooseDir'),
  btnResetDir: $('#btnResetDir'),
  packName: $('#packName'),
  saveAs: $('#saveAs'),
  dirNote: $('#dirNote'),
  hoverPreview: $('#hoverPreview'),
  hpImg: $('#hpImg'),
  hpLoading: $('#hpLoading'),
  hpCaption: $('#hpCaption'),
  videoModal: $('#videoModal'),
  vmTitle: $('#vmTitle'),
  vmClose: $('#vmClose'),
  vmPlayer: $('#vmPlayer'),
  vmTip: $('#vmTip'),
  vmOpenTab: $('#vmOpenTab'),
};

const ALL_CATS = ['main', 'sku', 'desc', 'video'];
const CAT_LABELS = { main: '主图', sku: 'SKU图', desc: '详情图', video: '视频' };
const NOTE_NO_DIR =
  '点「选择文件夹…」可在系统对话框里选任意磁盘目录，一次选择后直接写入；不选择则存到 Chrome 默认下载目录。';

const state = {
  orders: {},
  selected: new Set(), // 勾选的商品
  expanded: new Set(), // 展开的商品
  picked: {}, // orderId -> Set('cat:index')，勾选的单张图片/视频
  activeCats: new Set(['main', 'sku', 'desc']), // 工具栏的分类范围
  dirHandle: null, // FileSystemDirectoryHandle，用户通过系统对话框授权
  dirPerm: 'none', // granted / prompt / denied / unsupported / none
  downloadDir: '',
  dirPath: '', // 用户标注的所选文件夹真实电脑路径（Chrome API 不提供绝对路径）
  defaultDownloadPath: '', // 自动探测到的 Chrome 默认下载目录真实路径
  packName: '电商图片包',
  saveAs: false,
  settingsOpen: true,
  busy: false,
};

// ---------- 工具 ----------

const esc = (v) =>
  String(v == null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

function sanitize(name, fallback = '未命名商品') {
  const out = String(name || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim()
    .slice(0, 60);
  return out || fallback;
}

/** 子目录只允许相对路径，返回 {value, error}。 */
function normalizeDir(raw) {
  const s = String(raw || '').trim();
  if (!s) return { value: '', error: '' };
  if (/^(\/|\\|[a-zA-Z]:)/.test(s)) {
    return {
      value: '',
      error: '要保存到 D:\\图片 这类磁盘目录，请点上方「选择文件夹…」；这里只填所选目录内的子文件夹名。',
    };
  }
  const parts = s
    .replace(/\\/g, '/')
    .split('/')
    .map((p) => p.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim())
    .filter((p) => p && p !== '.' && p !== '..');
  if (!parts.length) return { value: '', error: '子目录名无效，请重新输入。' };
  return { value: parts.slice(0, 4).join('/'), error: s.includes('..') ? '已忽略 .. 路径段。' : '' };
}

/** 规范化用户标注的电脑绝对路径（仅用于显示与复制，不参与实际写入）。 */
function normalizeDirPath(raw) {
  let s = String(raw || '').trim().replace(/^["']|["']$/g, '').replace(/\//g, '\\');
  if (!s) return '';
  const unc = s.startsWith('\\\\');
  const drive = !unc ? s.match(/^[a-zA-Z]:/) : null;
  const prefix = drive ? drive[0] : unc ? '\\\\' : '';
  let rest = drive ? s.slice(2) : unc ? s.slice(2) : s;
  rest = rest.replace(/[:*?"<>|\x00-\x1f]/g, '').replace(/\\+/g, '\\');
  s = prefix + rest;
  if (/^[a-zA-Z]:\\/.test(s) && s.length > 3) s = s.replace(/\\+$/, '');
  return s;
}

/** Chrome 默认下载目录的真实路径（去掉末尾与当前子目录重复的部分，避免拼接两次）。 */
function defaultBasePath() {
  let base = normalizeDirPath(state.defaultDownloadPath);
  if (!base) return '';
  const sub = subDir();
  if (sub) {
    const suffix = sub.replace(/\//g, '\\').replace(/\\+$/, '');
    if (base.toLowerCase().endsWith('\\' + suffix.toLowerCase())) {
      base = base.slice(0, base.length - suffix.length - 1) || base;
    }
  }
  return base;
}

/** 完整落盘路径（真实路径 + 子目录），用于展示与一键复制。
 *  已选文件夹优先用用户标注的真实路径；默认目录用自动探测到的 Chrome 下载目录。 */
function displayFullPath() {
  const base = state.dirHandle
    ? normalizeDirPath(state.dirPath)
    : defaultBasePath();
  if (!base) return '';
  const sub = subDir().replace(/\//g, '\\');
  return sub ? `${base}\\${sub}` : base;
}

/** 从 Chrome 下载记录里推断默认下载目录的真实路径（取出现次数最多的目录）。 */
async function detectDefaultDownloadDir() {
  try {
    if (!chrome.downloads || typeof chrome.downloads.search !== 'function') return '';
    const items = await chrome.downloads.search({ limit: 200, orderBy: ['-startTime'] });
    // 用所有目录的公共父级 + 出现频率综合判断：优先出现次数最多的目录
    const counts = new Map();
    for (const it of items || []) {
      const fn = it && it.filename;
      if (!fn || !/[\\/]/.test(fn)) continue;
      const dir = fn.replace(/[\\/][^\\/]+$/, '');
      if (!dir || dir === fn) continue;
      const key = dir.replace(/[\\/]+$/, '');
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    let best = '';
    let bestCount = 0;
    for (const [dir, count] of counts) {
      if (count > bestCount || (count === bestCount && dir.length < best.length)) {
        best = dir;
        bestCount = count;
      }
    }
    return best;
  } catch (err) {
    return '';
  }
}

async function refreshDefaultPath() {
  const p = await detectDefaultDownloadDir();
  if (p && p !== state.defaultDownloadPath) {
    state.defaultDownloadPath = p;
    updateDirUI();
  }
}

const orderIdOf = (o) => o.orderId || o.url || '';
const pickedSetOf = (id) => {
  if (!state.picked[id]) state.picked[id] = new Set();
  return state.picked[id];
};

function setStatus(text, kind = '') {
  els.status.textContent = text;
  els.status.className = 'statusbar' + (kind ? ' ' + kind : '');
}

/** 按实际图片地址推断扩展名，避免把 JPEG/WebP 存成 .png。 */
function extOf(url) {
  const m = String(url || '').match(/\.(jpg|jpeg|png|webp|gif|bmp)(?:\?|$)/i);
  if (!m) return '.jpg';
  const e = m[1].toLowerCase();
  return e === 'jpeg' ? '.jpg' : '.' + e;
}

/** 把一个商品按分类展开成带勾选键的文件列表。 */
function itemsOf(order, cats = ALL_CATS) {
  const title = sanitize(order.title);
  const rawMap = order.rawMap || {};
  const out = [];
  const add = (cat, index, url, filename, label, caption) => {
    if (!url || typeof url !== 'string') return;
    const ext = cat === 'video' ? '.mp4' : extOf(url);
    const finalName = cat === 'video' ? filename : filename.replace(/\.png$/i, ext);
    out.push({
      key: `${cat}:${index}`,
      cat,
      url,
      fallbackUrl: rawMap[url] || '',
      filename: `${title}/${finalName}`,
      label,
      caption,
    });
  };
  if (cats.includes('main')) {
    (order.images || []).forEach((url, i) =>
      add('main', i, url, `主图/${i + 1}.png`, `主图 ${i + 1}`, `主图 ${i + 1}`)
    );
  }
  if (cats.includes('sku')) {
    const used = new Set();
    (order.skuImages || []).forEach((sku, i) => {
      let name = sanitize(sku.name, `SKU-${i + 1}`);
      if (used.has(name)) name = `${name}_${i + 1}`;
      used.add(name);
      add('sku', i, sku.imageUrl, `SKU图/${name}.png`, `SKU图 ${sku.name || name}`, `SKU图 · ${sku.name || name}`);
    });
  }
  if (cats.includes('desc')) {
    (order.descImages || []).forEach((url, i) =>
      add('desc', i, url, `详情图/${i + 1}.png`, `详情图 ${i + 1}`, `详情图 ${i + 1}`)
    );
  }
  if (cats.includes('video')) {
    (order.videos || []).forEach((v, i) =>
      add('video', i, v.videoUrl, `视频/${i + 1}.mp4`, `视频 ${i + 1}`, '')
    );
  }
  return out;
}

function pickedItemsOf(order) {
  const set = state.picked[orderIdOf(order)];
  if (!set || !set.size) return [];
  return itemsOf(order, ALL_CATS).filter((it) => set.has(it.key));
}

function totalPickedCount() {
  return Object.keys(state.orders).reduce((sum, id) => {
    const set = state.picked[id];
    return sum + (set ? set.size : 0);
  }, 0);
}

/**
 * 决定顶部「打包下载 / 直接下载」作用范围：
 * 1) 只要有任何单张勾选，就合并所有商品的单张勾选（跨商品、跨分类）；
 * 2) 否则按勾选的商品 × 工具栏分类范围。
 */
function resolveScope() {
  const picked = [];
  for (const order of Object.values(state.orders)) picked.push(...pickedItemsOf(order));
  if (picked.length) return { source: 'picked', items: picked, label: `${picked.length} 张已勾选图片` };

  const orders = [...state.selected].map((id) => state.orders[id]).filter(Boolean);
  if (!orders.length || !state.activeCats.size) return { source: 'none', items: [], label: '' };
  const cats = [...state.activeCats];
  const items = orders.flatMap((o) => itemsOf(o, cats));
  return {
    source: 'products',
    items,
    label: `${orders.length} 个商品 · ${items.length} 个文件`,
  };
}

function saveSettings() {
  chrome.storage.local.set({
    settings: {
      activeCats: [...state.activeCats],
      downloadDir: state.downloadDir,
      dirPath: state.dirPath,
      packName: state.packName,
      saveAs: state.saveAs,
      settingsOpen: state.settingsOpen,
    },
  });
}

// ---------- 悬浮大图预览 ----------

const hp = { token: 0, x: 0, y: 0 };

function positionPreview(x, y) {
  const w = els.hoverPreview.offsetWidth || 420;
  const h = els.hoverPreview.offsetHeight || 320;
  let left = x + 18;
  let top = y + 18;
  if (left + w > window.innerWidth - 8) left = Math.max(8, x - w - 18);
  if (top + h > window.innerHeight - 8) top = Math.max(8, y - h - 18);
  els.hoverPreview.style.left = `${left}px`;
  els.hoverPreview.style.top = `${top}px`;
}

function showPreview(el, ev) {
  const full = el.dataset.full;
  if (!full) return;
  const token = ++hp.token;
  hp.x = ev.clientX;
  hp.y = ev.clientY;
  els.hpCaption.textContent = el.dataset.caption || '';
  els.hpImg.classList.remove('ready');
  els.hpLoading.hidden = false;
  els.hpLoading.textContent = '加载大图…';
  els.hoverPreview.hidden = false;
  positionPreview(hp.x, hp.y);
  els.hpImg.onload = () => {
    if (hp.token !== token) return;
    els.hpLoading.hidden = true;
    els.hpImg.classList.add('ready');
    positionPreview(hp.x, hp.y);
  };
  els.hpImg.onerror = () => {
    if (hp.token !== token) return;
    els.hpLoading.textContent = '大图加载失败';
  };
  const fullFb = el.dataset.fullFallback || '';
  loadImageDataUrl({ url: full, fallbackUrl: fullFb })
    .then((dataUrl) => {
      if (hp.token !== token) return;
      els.hpImg.src = dataUrl;
    })
    .catch(() => {
      if (hp.token !== token) return;
      els.hpLoading.textContent = '大图加载失败（原图地址不可用）';
    });
}

function hidePreview() {
  hp.token++;
  els.hoverPreview.hidden = true;
  els.hpImg.removeAttribute('src');
}

function bindHoverPreview() {
  els.list.querySelectorAll('.pickable[data-full]').forEach((el) => {
    el.addEventListener('mouseenter', (ev) => showPreview(el, ev));
    el.addEventListener('mousemove', (ev) => {
      hp.x = ev.clientX;
      hp.y = ev.clientY;
      if (!els.hoverPreview.hidden) positionPreview(hp.x, hp.y);
    });
    el.addEventListener('mouseleave', hidePreview);
  });
}

// ---------- 渲染 ----------

function countsOf(order) {
  return {
    main: (order.images || []).length,
    sku: (order.skuImages || []).length,
    desc: (order.descImages || []).length,
    video: (order.videos || []).length,
  };
}

function renderThumbItem(item, index, set) {
  const picked = set.has(item.key);
  const fullFb = item.fallbackUrl ? ` data-full-fallback="${esc(item.fallbackUrl)}"` : '';
  const thumb = item.fallbackUrl || item.url;
  return `<div class="pickable${picked ? ' is-picked' : ''}" data-cat="${item.cat}" data-key="${esc(item.key)}" data-full="${esc(item.url)}"${fullFb} data-caption="${esc(item.caption)}">
    <input type="checkbox" class="item-check" ${picked ? 'checked' : ''} aria-label="选择 ${esc(item.label)}">
    <img data-thumb-url="${esc(thumb)}" alt="" loading="lazy" referrerpolicy="no-referrer">
    <span class="item-badge">${index + 1}</span>
  </div>`;
}

function renderSkuItem(item, skuName, set) {
  const picked = set.has(item.key);
  const fullFb = item.fallbackUrl ? ` data-full-fallback="${esc(item.fallbackUrl)}"` : '';
  const thumb = item.fallbackUrl || item.url;
  return `<div class="pickable sku-item${picked ? ' is-picked' : ''}" data-cat="${item.cat}" data-key="${esc(item.key)}" data-full="${esc(item.url)}"${fullFb} data-caption="${esc(item.caption)}">
    <input type="checkbox" class="item-check" ${picked ? 'checked' : ''} aria-label="选择 ${esc(item.label)}">
    <img data-thumb-url="${esc(thumb)}" alt="" loading="lazy" referrerpolicy="no-referrer">
    <span title="${esc(skuName || '')}">${esc(skuName || item.label)}</span>
  </div>`;
}

function renderVideoItem(item, set) {
  const picked = set.has(item.key);
  return `<div class="pickable video-row${picked ? ' is-picked' : ''}" data-cat="${item.cat}" data-key="${esc(item.key)}">
    <span class="video-left">
      <input type="checkbox" class="item-check" ${picked ? 'checked' : ''} aria-label="选择 ${esc(item.label)}">
      <span>${esc(item.label)}</span>
    </span>
    <span class="video-actions">
      <button type="button" class="link-btn" data-act="preview-video" data-key="${esc(item.key)}">预览</button>
      <button type="button" class="link-btn" data-act="open-video" data-key="${esc(item.key)}">新标签打开</button>
    </span>
  </div>`;
}

function renderCat(order, cat) {
  const items = itemsOf(order, [cat]);
  const n = items.length;
  const set = pickedSetOf(orderIdOf(order));
  const pickedCount = items.filter((it) => set.has(it.key)).length;
  const allChecked = n > 0 && pickedCount === n;
  let body = '';
  if (cat === 'main' || cat === 'desc') {
    body = n
      ? `<div class="thumbs">${items.map((it, i) => renderThumbItem(it, i, set)).join('')}</div>`
      : '<span class="card-sub">无</span>';
  } else if (cat === 'sku') {
    body = n
      ? `<div class="sku-grid">${items
          .map((it, i) =>
            renderSkuItem(it, (order.skuImages || [])[i] && (order.skuImages || [])[i].name, set)
          )
          .join('')}</div>`
      : '<span class="card-sub">无</span>';
  } else {
    body = n ? items.map((it) => renderVideoItem(it, set)).join('') : '<span class="card-sub">无</span>';
  }
  return `<div class="cat" data-cat="${cat}">
    <div class="cat-head">
      <label class="cat-select">
        <input type="checkbox" class="cat-all" data-cat="${cat}" ${allChecked ? 'checked' : ''} ${n ? '' : 'disabled'}>
        ${CAT_LABELS[cat]}<em>${n}</em>
      </label>
      <div class="cat-actions">
        ${pickedCount ? `<span class="cat-picked">已选 ${pickedCount}</span>` : ''}
        <button class="mini-btn" data-act="dl-cat" data-cat="${cat}" ${n ? '' : 'disabled'}>下载</button>
        <button class="mini-btn" data-act="pack-cat" data-cat="${cat}" ${n ? '' : 'disabled'}>打包</button>
      </div>
    </div>
    ${body}
  </div>`;
}

function renderBody(order) {
  return `<div class="card-body">
    ${ALL_CATS.map((cat) => renderCat(order, cat)).join('')}
    <div class="card-foot">
      <button class="btn primary sm" data-act="pack-order">打包本商品</button>
      <button class="btn ghost sm" data-act="dl-order">下载本商品</button>
    </div>
  </div>`;
}

function renderCard(order) {
  const id = orderIdOf(order);
  const counts = countsOf(order);
  const coverRaw =
    (order.images && order.images[0]) ||
    (order.descImages && order.descImages[0]) ||
    (order.skuImages && order.skuImages[0] && order.skuImages[0].imageUrl) ||
    '';
  const cover = coverRaw || '';
  const coverFb = (order.rawMap && order.rawMap[coverRaw]) || '';
  const chips = ALL_CATS.map(
    (cat) => `<span class="chip${counts[cat] ? '' : ' zero'}">${CAT_LABELS[cat]} <b>${counts[cat]}</b></span>`
  ).join('');
  const selected = state.selected.has(id);
  const expanded = state.expanded.has(id);
  const title = esc(order.title || '未命名商品');
  const rawId = String(id).replace(/^(tb|jd):/, '');
  const badge = /^tb:/.test(id)
    ? '<span class="platform-badge tb">淘宝</span>'
    : /^jd:/.test(id)
      ? '<span class="platform-badge jd">京东</span>'
      : '';
  return `<article class="card${selected ? ' is-selected' : ''}" data-id="${esc(id)}">
    <div class="card-head">
      <input type="checkbox" class="sel" ${selected ? 'checked' : ''} aria-label="选择该商品">
      ${cover ? `<img class="thumb" data-thumb-url="${esc(coverFb || cover)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : '<div class="thumb"></div>'}
      <div class="meta">
        <div class="card-title" title="${title}">${title}</div>
        <div class="card-sub">${badge} 商品编号 ${esc(rawId)}</div>
        <div class="chips">${chips}</div>
      </div>
      <button class="expand-btn" data-act="toggle">${expanded ? '收起' : '展开'}</button>
    </div>
    ${expanded ? renderBody(order) : ''}
  </article>`;
}

function updateToolbar() {
  const ids = Object.keys(state.orders);
  const allChecked = ids.length > 0 && ids.every((id) => state.selected.has(id));
  const someChecked = ids.some((id) => state.selected.has(id));
  els.checkAll.checked = allChecked;
  els.checkAll.indeterminate = !allChecked && someChecked;
  els.checkAll.disabled = ids.length === 0;

  const pickedCount = totalPickedCount();
  els.pickedHint.hidden = pickedCount === 0;
  els.pickedHint.textContent = pickedCount ? `已勾选 ${pickedCount} 张单图` : '';
  els.btnClearPicked.hidden = pickedCount === 0;
  els.count.textContent = ids.length
    ? `已采集 ${ids.length} 个商品${pickedCount ? ` · 已勾选 ${pickedCount} 张` : ''}`
    : '还没有采集到商品';

  const hasScope = resolveScope().items.length > 0;
  els.btnPack.disabled = state.busy || !hasScope;
  els.btnDirect.disabled = state.busy || !hasScope;
  els.btnClear.disabled = state.busy || ids.length === 0;
  els.btnRefresh.disabled = state.busy;
}

function updateIndeterminate() {
  els.list.querySelectorAll('.cat-all').forEach((cb) => {
    const card = cb.closest('.card');
    const cat = cb.dataset.cat;
    const id = card && card.dataset.id;
    const order = id && state.orders[id];
    if (!order) return;
    const items = itemsOf(order, [cat]);
    const set = pickedSetOf(id);
    const n = items.filter((it) => set.has(it.key)).length;
    cb.indeterminate = n > 0 && n < items.length;
  });
}

let lastRenderKey = '';
let listObserver = null;

/** 生成列表渲染指纹：内容、勾选、展开都没变时不重建 DOM，避免详情图多时反复重绘。 */
function renderKeyOf(orders) {
  return JSON.stringify(
    orders.map((o) => {
      const id = orderIdOf(o);
      return [
        id,
        o.title || '',
        (o.images || []).length,
        (o.skuImages || []).length,
        (o.descImages || []).length,
        (o.videos || []).length,
        state.selected.has(id) ? 1 : 0,
        state.expanded.has(id) ? 1 : 0,
        [...(state.picked[id] || [])].sort().join(','),
      ];
    })
  );
}

function render() {
  hidePreview();
  const orders = Object.values(state.orders).sort((a, b) => (b.collectedAt || 0) - (a.collectedAt || 0));
  const ids = new Set(orders.map(orderIdOf));
  for (const id of [...state.selected]) if (!ids.has(id)) state.selected.delete(id);
  for (const id of [...state.expanded]) if (!ids.has(id)) state.expanded.delete(id);
  for (const id of Object.keys(state.picked)) {
    if (!ids.has(id)) delete state.picked[id];
    else {
      const valid = new Set(itemsOf(state.orders[id], ALL_CATS).map((it) => it.key));
      for (const key of state.picked[id]) if (!valid.has(key)) state.picked[id].delete(key);
    }
  }

  const empty = orders.length === 0;
  els.empty.hidden = !empty;
  els.list.hidden = empty;
  if (empty) lastRenderKey = '';

  const key = renderKeyOf(orders);
  if (!empty && key === lastRenderKey) {
    // 内容未变化：只刷新工具栏，不重建 DOM、不重新加载缩略图
    updateIndeterminate();
    updateToolbar();
    return;
  }
  lastRenderKey = key;

  const scrollTop = els.list.scrollTop;
  if (listObserver) {
    listObserver.disconnect();
    listObserver = null;
  }
  els.list.innerHTML = orders.map(renderCard).join('');
  els.list.scrollTop = scrollTop;
  updateIndeterminate();
  updateToolbar();
  bindHoverPreview();
  hydrateImages();
}

// ---------- 下载 ----------

let jobSeq = 0;
const subDir = () => normalizeDir(state.downloadDir).value;
const usingChosenDir = () => !!(state.dirHandle && !state.saveAs);

const isRootDirName = (name) => /^(?:[a-zA-Z]:|\\|\/)$/.test(String(name || '').trim());

/** 必须在用户点击下载的手势中调用，才能弹出目录写入授权确认。 */
async function ensureDirWrite() {
  if (!state.dirHandle || state.saveAs) return true;
  const perm = await dirPermission(state.dirHandle, true);
  state.dirPerm = perm;
  updateDirUI();
  if (perm !== 'granted') {
    setStatus('没有获得所选文件夹的写入权限，请点「更换…」重新授权', 'err');
    return false;
  }
  // 盘根目录即便 queryPermission 返回 granted，Windows 下创建子目录也可能被拒绝，提前探测
  const probe = subDir().split('/')[0] || '电商商品图';
  try {
    await state.dirHandle.getDirectoryHandle(probe.replace(/[\\/:*?"<>|]/g, '_'), { create: true });
  } catch (err) {
    setStatus(
      `所选目录「${state.dirHandle.name}」无法写入（${err && err.name ? err.name : '权限不足'}）。请点「更换…」选择一个普通文件夹，不要选磁盘根目录。`,
      'err'
    );
    return false;
  }
  return true;
}

const pageDataUrlCache = new Map();

/** 让商品页主世界代为取图（带真实页面 Referer），返回 dataURL 与字节数据。 */
async function pageFetchImage(url) {
  if (pageDataUrlCache.has(url)) {
    const cached = pageDataUrlCache.get(url);
    if (cached && cached.dataUrl) {
      const bin = atob(cached.dataUrl.slice(cached.dataUrl.indexOf(',') + 1));
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return { dataUrl: cached.dataUrl, bytes: out };
    }
  }
  const tabs = await chrome.tabs.query({});
  const candidates = tabs
    .filter((t) => t.id && SUPPORTED_HOST.test(t.url || ''))
    .sort((a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0));
  let lastErr = new Error('没有可用的商品页标签');
  for (const t of candidates) {
    try {
      const res = await chrome.tabs.sendMessage(t.id, { type: 'pageFetch', url });
      if (res && res.ok && res.dataUrl) {
        const bin = atob(res.dataUrl.slice(res.dataUrl.indexOf(',') + 1));
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        if (pageDataUrlCache.size > 300) {
          const oldest = pageDataUrlCache.keys().next().value;
          pageDataUrlCache.delete(oldest);
        }
        pageDataUrlCache.set(url, { dataUrl: res.dataUrl });
        return { dataUrl: res.dataUrl, bytes: out };
      }
      lastErr = new Error((res && res.error) || '页面取图失败');
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    `${lastErr && lastErr.message ? lastErr.message : lastErr}（请确认已刷新商品页，且扩展已重新加载）`
  );
}

// 侧边栏直连 CDN 连续失败时，后续直接走商品页代取，省去重复失败请求
let directFetchFailures = 0;

/** 取图：高清原图 -> 页面实际地址 -> 商品页主世界代取。 */
async function fetchImage(item) {
  const urls = [item.url, item.fallbackUrl].filter((u, i, a) => u && a.indexOf(u) === i);
  const errors = [];
  if (directFetchFailures < 3) {
    for (const u of urls) {
      try {
        const res = await fetch(u, { credentials: 'omit', referrerPolicy: 'no-referrer' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (ct.includes('text/html')) throw new Error('返回网页而非图片（链接失效或防盗链）');
        const buf = new Uint8Array(await res.arrayBuffer());
        if (buf.length < 100) throw new Error('图片内容过小');
        directFetchFailures = 0;
        return buf;
      } catch (err) {
        directFetchFailures++;
        errors.push(err && err.message ? err.message : String(err));
      }
    }
  }
  for (const u of urls) {
    try {
      return (await pageFetchImage(u)).bytes;
    } catch (err) {
      errors.push(err && err.message ? err.message : String(err));
    }
  }
  throw new Error(errors[0] || '取图失败');
}

function sniffImageType(bytes) {
  if (!bytes || bytes.length < 12) return 'image/jpeg';
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  return 'image/jpeg';
}

function bytesToDataUrl(bytes, type) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return `data:${type || sniffImageType(bytes)};base64,${btoa(bin)}`;
}

const imageDataUrlCache = new Map();

/** 与下载共用同一条取图通道，输出可直接赋给 <img src> 的 dataURL。 */
async function loadImageDataUrl(item) {
  const key = item.url || item.fallbackUrl;
  if (imageDataUrlCache.has(key)) return imageDataUrlCache.get(key);
  const promise = fetchImage(item).then((bytes) => {
    const url = bytesToDataUrl(bytes);
    if (imageDataUrlCache.size > 300) {
      const oldest = imageDataUrlCache.keys().next().value;
      imageDataUrlCache.delete(oldest);
    }
    imageDataUrlCache.set(key, url);
    return url;
  });
  imageDataUrlCache.set(key, promise);
  try {
    return await promise;
  } catch (err) {
    imageDataUrlCache.delete(key);
    throw err;
  }
}

/** 用已验证可用的取图通道填充侧边栏缩略图。
 *  只加载滚动到视口附近（含上下 240px 缓冲）的图片，限 4 路并发；
 *  详情图有几十上百张时也能快速滚动、不会一次性卡死侧边栏。 */
function hydrateImages() {
  const imgs = [...els.list.querySelectorAll('img[data-thumb-url]')];
  if (!imgs.length) return;
  const queue = [];
  let cursor = 0;
  let running = 0;
  const MAX_WORKERS = 4;

  const pump = () => {
    while (running < MAX_WORKERS && cursor < queue.length) {
      const img = queue[cursor++];
      if (!img || !img.isConnected || img.dataset.thumbLoaded) continue;
      const url = img.dataset.thumbUrl;
      if (!url) continue;
      running++;
      loadImageDataUrl({ url })
        .then((dataUrl) => {
          if (img.isConnected) {
            img.src = dataUrl;
            img.dataset.thumbLoaded = '1';
          }
        })
        .catch((err) => console.warn('[缩略图] 加载失败', url, err))
        .finally(() => {
          running--;
          pump();
        });
    }
  };

  const enqueue = (img) => {
    if (img.dataset.thumbLoaded || img.dataset.thumbQueued) return;
    img.dataset.thumbQueued = '1';
    queue.push(img);
    pump();
  };

  if (typeof IntersectionObserver === 'function') {
    listObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          listObserver && listObserver.unobserve(entry.target);
          enqueue(entry.target);
        }
      },
      { root: els.list, rootMargin: '240px 0px' }
    );
    imgs.forEach((img) => listObserver.observe(img));
  } else {
    imgs.forEach(enqueue);
  }
}

/** 逐文件写入用户选择的文件夹（保留「子目录/商品标题/分类/文件」结构）。 */
async function saveItemsToDir(items, label) {
  const seen = new Set();
  const jobs = items.filter((it) => !seen.has(it.filename) && seen.add(it.filename));
  const sub = subDir();
  const dirName = state.dirHandle.name;
  let ok = 0;
  let fetchFail = 0;
  let writeFail = 0;
  let firstErr = '';
  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i];
    setStatus(`正在保存 ${i + 1}/${jobs.length}：${job.filename.split('/').pop()}`);
    let data;
    try {
      data = await fetchImage(job);
    } catch (err) {
      fetchFail++;
      if (!firstErr) firstErr = `取图失败（${err && err.message ? err.message : err}）`;
      console.warn('[取图失败]', job.url, err);
      continue;
    }
    try {
      await writeFileToDir(
        state.dirHandle,
        (sub ? sub + '/' : '') + job.filename,
        data
      );
      ok++;
    } catch (err) {
      writeFail++;
      if (!firstErr) firstErr = `写入失败（${err && err.name ? err.name : ''} ${err && err.message ? err.message : ''}）`;
      console.warn('[写入文件夹] 跳过', job.filename, err);
    }
  }
  const fail = fetchFail + writeFail;
  setStatus(
    `已保存到「${dirName}」${label ? '：' + label : ''}，成功 ${ok} 个${fail ? `，失败 ${fail} 个（${firstErr}）` : ''}`,
    fail ? 'err' : 'ok'
  );
}

async function sendTasks(items, label) {
  if (!items.length) {
    setStatus('没有可下载的内容', 'err');
    return;
  }
  if (!(await ensureDirWrite())) return;
  if (usingChosenDir()) {
    state.busy = true;
    updateToolbar();
    try {
      await saveItemsToDir(items, label);
    } finally {
      state.busy = false;
      updateToolbar();
    }
    return;
  }
  const tasks = items.map((it) => ({ url: it.url, filename: it.filename }));
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'downloadTasks',
      jobId: `job-${Date.now()}-${++jobSeq}`,
      tasks,
      downloadDir: state.downloadDir,
      saveAs: state.saveAs,
    });
    if (res && res.success) setStatus(`已开始下载${label ? '：' + label : ''}，共 ${tasks.length} 个文件`);
    else setStatus((res && res.error) || '下载任务发送失败', 'err');
  } catch (err) {
    setStatus('下载任务发送失败：' + (err && err.message ? err.message : err), 'err');
  }
}

/** 保存 ZIP：优先直接写入用户选择的文件夹，否则走 Chrome 下载 API。 */
async function saveOutput(blob, filename) {
  if (usingChosenDir()) {
    const sub = subDir();
    const target = (sub ? sub + '/' : '') + filename;
    await writeFileToDir(state.dirHandle, target, new Uint8Array(await blob.arrayBuffer()));
    return `${state.dirHandle.name}/${target}`;
  }
  const url = URL.createObjectURL(blob);
  const dir = subDir();
  const target = dir ? `${dir}/${filename}` : filename;
  try {
    await chrome.downloads.download({
      url,
      filename: target,
      saveAs: state.saveAs,
      conflictAction: 'uniquify',
    });
    setTimeout(() => URL.revokeObjectURL(url), 120000);
    return '';
  } catch (err) {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 120000);
    throw err;
  }
}

async function buildZip(items, label) {
  // 必须在 fetch 之前校验，保留用户手势
  if (!(await ensureDirWrite())) return;
  // 按包内路径去重，避免重复打包同一张图
  const seen = new Set();
  const jobs = items.filter((it) => !seen.has(it.filename) && seen.add(it.filename));
  const zip = new ZipWriter();
  let ok = 0;
  let fail = 0;
  let firstErr = '';
  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i];
    setStatus(`正在打包 ${i + 1}/${jobs.length}：${job.filename.split('/').pop()}`);
    try {
      zip.add(job.filename, await fetchImage(job));
      ok++;
    } catch (err) {
      fail++;
      if (!firstErr) firstErr = err && err.message ? err.message : String(err);
      console.warn('[打包] 跳过', job.url, err);
    }
  }
  if (!ok) {
    setStatus(`打包失败：${jobs.length} 个文件都没能取回（${firstErr || '网络或防盗链原因'}）`, 'err');
    return;
  }
  const filename = `${sanitize(state.packName, '电商图片包')}.zip`;
  try {
    const saved = await saveOutput(zip.build(), filename);
    const where = saved ? `，已保存到「${saved}」` : '';
    setStatus(`打包完成${label ? '：' + label : ''}${where}，成功 ${ok} 个${fail ? `，跳过 ${fail} 个` : ''}`, 'ok');
    refreshDefaultPath();
  } catch (err) {
    setStatus('压缩包保存失败：' + (err && err.message ? err.message : err), 'err');
  }
}

async function onToolbarAction(mode) {
  if (state.busy) return;
  const scope = resolveScope();
  if (!scope.items.length) {
    setStatus('请先勾选要下载的单张图片，或勾选商品及分类', 'err');
    return;
  }
  const note = scope.source === 'picked' ? '（优先打包勾选的单图）' : '';
  if (mode === 'pack') {
    if (!(await ensureDirWrite())) return;
    state.busy = true;
    updateToolbar();
    try {
      await buildZip(scope.items, scope.label + note);
    } finally {
      state.busy = false;
      updateToolbar();
    }
  } else {
    await sendTasks(scope.items, scope.label + note);
  }
}

// ---------- 事件 ----------

els.list.addEventListener('change', (ev) => {
  const target = ev.target;
  const card = target.closest('.card');
  const id = card && card.dataset.id;
  if (!id) return;

  if (target.matches('.sel')) {
    if (target.checked) state.selected.add(id);
    else state.selected.delete(id);
    card.classList.toggle('is-selected', target.checked);
    updateToolbar();
    return;
  }

  if (target.matches('.cat-all')) {
    const cat = target.dataset.cat;
    const order = state.orders[id];
    if (!order) return;
    const set = pickedSetOf(id);
    itemsOf(order, [cat]).forEach((it) => {
      if (target.checked) set.add(it.key);
      else set.delete(it.key);
    });
    render();
    return;
  }

  if (target.matches('.item-check')) {
    const pickable = target.closest('.pickable');
    const key = pickable && pickable.dataset.key;
    if (!key) return;
    const set = pickedSetOf(id);
    if (target.checked) set.add(key);
    else set.delete(key);
    render();
  }
});

els.list.addEventListener('click', (ev) => {
  // 点击图片或视频行本身即可切换勾选，不需要精准点到小方块
  const pickable = ev.target.closest('.pickable');
  if (pickable && !ev.target.closest('a, button, [data-act]')) {
    const cb = pickable.querySelector('.item-check');
    if (cb && ev.target !== cb) {
      cb.checked = !cb.checked;
      cb.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
  }
  const btn = ev.target.closest('[data-act]');
  if (!btn) return;
  const card = btn.closest('.card');
  const id = card && card.dataset.id;
  const order = id && state.orders[id];
  if (!order) return;
  const act = btn.dataset.act;

  if (act === 'preview-video' || act === 'open-video') {
    const key = btn.dataset.key;
    const item = itemsOf(order, ['video']).find((it) => it.key === key);
    if (!item) return;
    if (act === 'open-video') chrome.tabs.create({ url: item.url });
    else openVideoPreview(item);
    return;
  }
  if (act === 'toggle') {
    if (state.expanded.has(id)) state.expanded.delete(id);
    else state.expanded.add(id);
    render();
    return;
  }
  if (act === 'dl-cat' || act === 'pack-cat') {
    const cat = btn.dataset.cat;
    const picked = pickedItemsOf(order).filter((it) => it.cat === cat);
    const items = picked.length ? picked : itemsOf(order, [cat]);
    const label = `${sanitize(order.title)} · ${CAT_LABELS[cat]}`;
    if (act === 'pack-cat') {
      state.busy = true;
      updateToolbar();
      buildZip(items, label).finally(() => {
        state.busy = false;
        updateToolbar();
      });
    } else {
      sendTasks(items, label);
    }
    return;
  }
  if (act === 'dl-order' || act === 'pack-order') {
    const picked = pickedItemsOf(order);
    const items = picked.length ? picked : itemsOf(order, [...state.activeCats]);
    const label = `${sanitize(order.title)}${picked.length ? ' · 已选' : ''}`;
    if (!items.length) {
      setStatus('没有可下载的内容，请勾选图片或分类', 'err');
      return;
    }
    if (act === 'pack-order') {
      state.busy = true;
      updateToolbar();
      buildZip(items, label).finally(() => {
        state.busy = false;
        updateToolbar();
      });
    } else {
      sendTasks(items, label);
    }
  }
});

els.list.addEventListener('scroll', hidePreview);
// ---------- 视频预览弹层 ----------

let vmToken = 0;
let vmBlobUrl = '';

function closeVideoPreview() {
  vmToken++;
  els.videoModal.hidden = true;
  els.vmPlayer.onloadeddata = null;
  els.vmPlayer.oncanplay = null;
  els.vmPlayer.onerror = null;
  try {
    els.vmPlayer.pause();
  } catch (err) {
    /* 忽略 */
  }
  els.vmPlayer.removeAttribute('src');
  try {
    els.vmPlayer.load();
  } catch (err) {
    /* 忽略 */
  }
  if (vmBlobUrl) {
    URL.revokeObjectURL(vmBlobUrl);
    vmBlobUrl = '';
  }
}

/** 直连 CDN 播放失败时，经商品页主世界取回视频字节，用 Blob URL 播放。 */
async function loadVideoViaPage(item, token) {
  els.vmTip.hidden = false;
  els.vmTip.classList.remove('err');
  els.vmTip.textContent = '直连播放失败，正在通过商品页重新获取视频…';
  let bytes = null;
  let lastErr = null;
  for (const u of [item.url, item.fallbackUrl].filter(Boolean)) {
    try {
      bytes = (await pageFetchImage(u)).bytes;
      break;
    } catch (err) {
      lastErr = err;
    }
  }
  if (vmToken !== token) return;
  if (!bytes || !bytes.length) {
    els.vmTip.classList.add('err');
    els.vmTip.textContent = `视频预览失败：${(lastErr && lastErr.message) || '未能取回视频'}。可点「在新标签页打开」，或直接勾选后下载。`;
    return;
  }
  const blob = new Blob([bytes], { type: 'video/mp4' });
  if (vmBlobUrl) URL.revokeObjectURL(vmBlobUrl);
  vmBlobUrl = URL.createObjectURL(blob);
  const player = els.vmPlayer;
  const tokenNow = vmToken;
  player.onloadeddata = () => {
    if (vmToken !== tokenNow) return;
    els.vmTip.hidden = true;
    player.style.visibility = 'visible';
  };
  player.onerror = () => {
    if (vmToken !== tokenNow) return;
    els.vmTip.hidden = false;
    els.vmTip.classList.add('err');
    els.vmTip.textContent = '视频无法在此播放（格式或编码不受支持），可点「在新标签页打开」或下载后用播放器打开。';
  };
  player.src = vmBlobUrl;
  player.load();
}

function openVideoPreview(item) {
  const token = ++vmToken;
  if (vmBlobUrl) {
    URL.revokeObjectURL(vmBlobUrl);
    vmBlobUrl = '';
  }
  const player = els.vmPlayer;
  els.vmTitle.textContent = `${item.label} · 视频预览`;
  els.vmTitle.title = item.url || '';
  els.videoModal.hidden = false;
  els.vmTip.hidden = false;
  els.vmTip.classList.remove('err');
  els.vmTip.textContent = '正在加载视频…';
  player.style.visibility = 'hidden';
  els.vmOpenTab.onclick = () => {
    chrome.tabs.create({ url: item.url });
  };

  let fellBack = false;
  player.onloadeddata = () => {
    if (vmToken !== token) return;
    els.vmTip.hidden = true;
    player.style.visibility = 'visible';
  };
  player.oncanplay = () => {
    if (vmToken !== token) return;
    els.vmTip.hidden = true;
    player.style.visibility = 'visible';
  };
  player.onerror = () => {
    if (vmToken !== token || fellBack) return;
    fellBack = true;
    player.onerror = null;
    loadVideoViaPage(item, token);
  };
  player.src = item.url;
  player.load();
}

els.vmClose.addEventListener('click', closeVideoPreview);
els.videoModal.addEventListener('click', (ev) => {
  if (ev.target === els.videoModal) closeVideoPreview();
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && !els.videoModal.hidden) closeVideoPreview();
});
window.addEventListener('scroll', hidePreview, true);

els.checkAll.addEventListener('change', () => {
  const ids = Object.keys(state.orders);
  if (els.checkAll.checked) ids.forEach((id) => state.selected.add(id));
  else ids.forEach((id) => state.selected.delete(id));
  render();
});

document.querySelectorAll('.global-cat').forEach((cb) => {
  cb.addEventListener('change', () => {
    if (cb.checked) state.activeCats.add(cb.value);
    else state.activeCats.delete(cb.value);
    saveSettings();
    updateToolbar();
  });
});

els.btnClearPicked.addEventListener('click', () => {
  state.picked = {};
  render();
  setStatus('已清空单图勾选，打包将按勾选的商品与分类进行');
});

els.btnPack.addEventListener('click', () => onToolbarAction('pack'));
els.btnDirect.addEventListener('click', () => onToolbarAction('direct'));

els.btnClear.addEventListener('click', () => {
  if (!Object.keys(state.orders).length) return;
  if (!confirm('确定清空已采集的商品列表吗？')) return;
  chrome.storage.local.set({ orders: {} });
  state.orders = {};
  state.selected.clear();
  state.expanded.clear();
  state.picked = {};
  render();
  setStatus('已清空列表');
});

// ---------- 下载设置 ----------

let dirHintOverride = '';

function updateDirUI() {
  const h = state.dirHandle;
  const sub = subDir();
  const full = displayFullPath();
  const dirPathVal = normalizeDirPath(state.dirPath);
  const defaultBase = defaultBasePath();
  const denied = state.dirPerm === 'denied' || state.dirPerm === 'unsupported';
  const missingPath = !!h && !dirPathVal;
  if (document.activeElement !== els.dirPath) els.dirPath.value = dirPathVal;
  els.dirPathLine.hidden = !h;
  els.btnCopyPath.hidden = !full;

  if (dirHintOverride) {
    els.dirNote.textContent = dirHintOverride;
  } else if (!h) {
    els.dirNote.textContent = state.saveAs
      ? '兼容模式已开启：每个文件下载时都会弹系统保存窗口，可自行选择位置。'
      : defaultBase
        ? `未选择文件夹，将保存到 Chrome 默认下载目录：${full || defaultBase}。点「选择文件夹…」可改到任意磁盘目录。`
        : NOTE_NO_DIR;
  } else if (state.saveAs) {
    els.dirNote.textContent = '兼容模式已开启：将逐文件弹窗，不使用上方已选文件夹。取消勾选即可直接写入所选文件夹。';
  } else if (isRootDirName(h.name)) {
    els.dirNote.textContent = '当前选的是磁盘根目录，Windows 通常不允许直接写入。请点「更换…」选一个具体文件夹（如 D:\\图片）。';
  } else if (missingPath) {
    els.dirNote.textContent = `会直接写入文件夹「${h.name}」，但 Chrome 不提供绝对路径。请在上方「电脑路径」粘贴它的真实路径（从资源管理器地址栏复制），保存位置才会显示真实路径。`;
  } else if (denied) {
    els.dirNote.textContent = `已选文件夹「${full || h.name}」没有写入权限，请点「更换…」重新选择并授权。`;
  } else if (state.dirPerm !== 'granted') {
    els.dirNote.textContent = `将直接写入 ${full}\\<商品标题>\\主图\\…。首次写入时 Chrome 会弹出一次授权确认，点「允许」即可。`;
  } else if (full) {
    els.dirNote.textContent = `将直接写入 ${full}\\<商品标题>\\主图\\… ，无需每次弹窗。`;
  } else {
    els.dirNote.textContent = `下载和打包将直接写入「${h.name}」${sub ? `/${sub}` : ''}。`;
  }
  els.dirNote.classList.toggle(
    'warn',
    !!(h && !state.saveAs && !dirHintOverride && (denied || isRootDirName(h.name)))
  );

  if (!h) {
    if (full) {
      els.dirDisplay.textContent = '✓ ' + full;
      els.dirDisplay.title = 'Chrome 默认下载目录' + (sub ? `\\${sub}` : '');
      els.dirDisplay.className = 'dir-display is-set';
    } else {
      els.dirDisplay.textContent = 'Chrome 默认下载目录';
      els.dirDisplay.title = 'Chrome 默认下载目录（尚未从下载记录中识别到真实路径）';
      els.dirDisplay.className = 'dir-display';
    }
    els.dirPathLine.hidden = true;
    els.dirDisplay.classList.remove('clickable');
    els.btnChooseDir.textContent = '选择文件夹…';
    els.btnResetDir.hidden = true;
  } else {
    const root = isRootDirName(h.name);
    if (root) {
      els.dirDisplay.textContent = '⚠ 盘根目录';
      els.dirDisplay.title = '不建议选磁盘根目录，请点「更换…」选具体文件夹';
      els.dirDisplay.className = 'dir-display is-stale';
    } else if (missingPath) {
      els.dirDisplay.textContent = `⚠ ${h.name}（未填真实路径）`;
      els.dirDisplay.title = '点击这里填写该文件夹在电脑上的真实路径';
      els.dirDisplay.className = 'dir-display is-stale clickable';
    } else if (denied) {
      els.dirDisplay.textContent = '⚠ ' + full;
      els.dirDisplay.title = '没有写入权限，请点「更换…」重新选择';
      els.dirDisplay.className = 'dir-display is-stale';
    } else {
      els.dirDisplay.textContent = '✓ ' + full;
      els.dirDisplay.title = full + (state.dirPerm !== 'granted' ? '（首次写入会弹出授权确认）' : '');
      els.dirDisplay.className = 'dir-display is-set';
    }
    if (!missingPath) els.dirDisplay.classList.remove('clickable');
    els.btnChooseDir.textContent = '更换…';
    els.btnResetDir.hidden = false;
  }
}

async function loadDirHandle(announce) {
  try {
    let h = await getDirHandle();
    // 旧版本可能存了盘根目录句柄，自动切到根目录下的专用子文件夹
    if (h && isRootDirName(h.name)) {
      try {
        h = await h.getDirectoryHandle('电商商品图', { create: true });
        await setDirHandle(h);
      } catch (err) {
        console.warn('[目录] 盘根目录转子目录失败', err);
      }
    }
    state.dirHandle = h || null;
    state.dirPerm = h ? await dirPermission(h) : 'none';
  } catch (err) {
    state.dirHandle = null;
    state.dirPerm = 'unsupported';
  }
  updateDirUI();
  if (announce) setStatus(state.dirHandle ? '下载文件夹已更新' : '已恢复默认下载目录', 'ok');
}

function applySettingsUI() {
  els.settingsBody.hidden = !state.settingsOpen;
  els.settingsCaret.textContent = state.settingsOpen ? '▾' : '▸';
  els.btnSettings.setAttribute('aria-expanded', String(state.settingsOpen));
  document.querySelectorAll('.global-cat').forEach((cb) => {
    cb.checked = state.activeCats.has(cb.value);
  });
  els.downloadDir.value = state.downloadDir;
  els.packName.value = state.packName;
  els.saveAs.checked = state.saveAs;
  dirHintOverride = '';
  updateDirUI();
}

els.btnSettings.addEventListener('click', () => {
  state.settingsOpen = !state.settingsOpen;
  applySettingsUI();
  saveSettings();
});

els.btnChooseDir.addEventListener('click', async () => {
  try {
    await chrome.tabs.create({ url: chrome.runtime.getURL('sidepanel/picker.html'), active: true });
    setStatus('已打开文件夹选择窗口，选好后会自动返回侧边栏');
  } catch (err) {
    setStatus('打开文件夹选择窗口失败：' + (err && err.message ? err.message : err), 'err');
  }
});

els.btnResetDir.addEventListener('click', async () => {
  try {
    await clearDirHandle();
  } catch (err) {
    console.warn('[目录] 清除失败', err);
  }
  state.dirHandle = null;
  state.dirPerm = 'none';
  updateDirUI();
  setStatus('已恢复为 Chrome 默认下载目录');
});

els.downloadDir.addEventListener('input', () => {
  const res = normalizeDir(els.downloadDir.value);
  state.downloadDir = res.value;
  dirHintOverride = res.error || '';
  updateDirUI();
  saveSettings();
});

els.downloadDir.addEventListener('blur', () => {
  if (dirHintOverride) return;
  if (state.downloadDir) els.downloadDir.value = state.downloadDir;
});

els.dirPath.addEventListener('input', () => {
  state.dirPath = normalizeDirPath(els.dirPath.value);
  updateDirUI();
  saveSettings();
});

els.dirDisplay.addEventListener('click', () => {
  if (!state.dirHandle || normalizeDirPath(state.dirPath)) return;
  state.settingsOpen = true;
  applySettingsUI();
  els.dirPathLine.hidden = false;
  els.dirPath.focus();
  els.dirPath.select();
  setStatus('请粘贴或输入该文件夹在电脑上的真实路径（可从资源管理器地址栏复制）');
});

els.btnCopyPath.addEventListener('click', async () => {
  const text = displayFullPath();
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    setStatus('已复制保存路径：' + text, 'ok');
  } catch (err) {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    setStatus('已复制保存路径：' + text, 'ok');
  }
});

els.packName.addEventListener('input', () => {
  state.packName = els.packName.value;
  saveSettings();
});

els.saveAs.addEventListener('change', () => {
  state.saveAs = els.saveAs.checked;
  dirHintOverride = '';
  updateDirUI();
  saveSettings();
});

const SUPPORTED_HOST = /^https?:\/\/([^/]+\.)?(jd\.com|jingdonghealth\.cn|taobao\.com|tmall\.com)\//;

async function refreshFromTab(manual) {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id || !SUPPORTED_HOST.test(tab.url || '')) {
      if (manual) setStatus('当前标签页不是京东或淘宝/天猫商品页', 'err');
      return;
    }
    const res = await chrome.tabs.sendMessage(tab.id, { type: 'collectNow' }).catch(() => null);
    if (manual) {
      if (res && res.ok) setStatus('已重新读取当前商品页', 'ok');
      else setStatus('当前页面不是商品详情页，或页面还没加载完', 'err');
    }
  } catch (err) {
    if (manual) setStatus('读取失败：' + (err && err.message ? err.message : err), 'err');
  }
}

els.btnRefresh.addEventListener('click', () => refreshFromTab(true));

// ---------- 消息与存储 ----------

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'orderBack' && msg.data) {
    const id = orderIdOf(msg.data);
    if (id) {
      const old = state.orders[id];
      // 若详情图是后到的，合并而不是覆盖掉已采到的图片
      state.orders[id] = old
        ? {
            ...old,
            ...msg.data,
            images: msg.data.images && msg.data.images.length ? msg.data.images : old.images || [],
            skuImages: msg.data.skuImages && msg.data.skuImages.length ? msg.data.skuImages : old.skuImages || [],
            descImages: msg.data.descImages && msg.data.descImages.length ? msg.data.descImages : old.descImages || [],
            videos: msg.data.videos && msg.data.videos.length ? msg.data.videos : old.videos || [],
          }
        : msg.data;
      render();
    }
    return;
  }
  if (msg.type === 'downloadQueued') {
    setStatus(`下载队列已就绪，共 ${msg.total} 个文件`);
    return;
  }
  if (msg.type === 'downloadProgress') {
    setStatus(`正在下载 ${msg.done}/${msg.total}…`);
    return;
  }
  if (msg.type === 'downloadDone') {
    if (msg.failed) setStatus(`下载结束：成功 ${msg.ok} 个，失败 ${msg.failed} 个`, 'err');
    else setStatus(`下载完成：共 ${msg.ok} 个文件`, 'ok');
    refreshDefaultPath();
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.orders) {
    state.orders = changes.orders.newValue || {};
    render();
  }
  if (changes.dirPickSignal) loadDirHandle(true);
  if ('dirPickPath' in changes) {
    state.dirPath = normalizeDirPath(changes.dirPickPath.newValue || '');
    saveSettings();
    updateDirUI();
  }
});

/** 旧版采集记录的商品编号没有平台前缀，迁移成 jd: 前缀，避免与淘宝同号商品撞车。 */
function migrateOrders(orders) {
  const out = {};
  let changed = false;
  for (const [key, order] of Object.entries(orders || {})) {
    if (/^(jd|tb):/.test(key)) {
      out[key] = order;
      continue;
    }
    const nk = 'jd:' + key;
    out[nk] = { ...order, orderId: nk, platform: (order && order.platform) || 'jd' };
    changed = true;
  }
  if (changed) chrome.storage.local.set({ orders: out });
  return out;
}

async function init() {
  const res = await chrome.storage.local.get(['orders', 'settings']);
  state.orders = migrateOrders(res.orders);
  const s = res.settings || {};
  if (Array.isArray(s.activeCats)) state.activeCats = new Set(s.activeCats.filter((c) => ALL_CATS.includes(c)));
  state.downloadDir = normalizeDir(s.downloadDir || '').value;
  state.dirPath = normalizeDirPath(s.dirPath || '');
  // 旧版默认包名迁移为新的默认包名
  state.packName = sanitize(
    s.packName === '京东商品图包' ? '电商图片包' : s.packName,
    '电商图片包'
  );
  state.saveAs = !!s.saveAs;
  state.settingsOpen = s.settingsOpen !== false;
  await loadDirHandle(false);
  state.defaultDownloadPath = await detectDefaultDownloadDir();
  applySettingsUI();
  render();
  refreshFromTab(false);
}

init();
