/**
 * 隔离世界采集脚本：解析京东 / 淘宝（天猫）商品详情页 DOM，
 * 结合 hook.js 转发的详情接口响应，产出
 * { platform, title, orderId, images, skuImages, descImages, videos }
 * 并写入 chrome.storage.local。
 *
 * orderId 带平台前缀（jd: / tb:），避免两个平台商品编号撞号。
 */
(() => {
  'use strict';

  const MAX_ORDERS = 60;
  const IN_FRAME = window !== window.top;
  const PLATFORM = /taobao\.com|tmall\.com/i.test(location.host) ? 'taobao' : 'jd';
  const TB_DETAIL_RE =
    /mtop\.taobao\.(?:pcdetail|detail)|pcdetail|getdesc|getDwdetailDesc|graphic-detail|descUrl|pcADescUrl|itemdesc|initItemDesc|WItemMouldDesc|desc\/index\.html|descVersion|mdetail\.tmall\.com/i;
  // 真正返回详情 HTML 片段的地址（而非 JS 壳页面）
  const DESC_HTML_RE = /desc\.alicdn\.com|WItemMouldDesc|initItemDesc|hws\.m\.taobao\.com\/cache\/desc|desc\/5\.0/i;

  const state = {
    platform: PLATFORM,
    title: '',
    url: location.href,
    orderId: '',
    images: [],
    skuImages: [],
    descImages: [],
    videos: [],
    rawMap: {}, // 升级后的原图 URL -> 页面原始/实际显示 URL（下载失败时回退）
    collectedAt: 0,
  };

  // ---------- 页面主世界代取图片（绕开扩展上下文的 Referer/CORS 限制） ----------

  let fetchSeq = 0;
  const pendingFetch = new Map();
  const pendingText = new Map();

  window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data) return;
    if (ev.data.__jdImgDlFetchBack === true) {
      const p = pendingFetch.get(ev.data.id);
      if (!p) return;
      pendingFetch.delete(ev.data.id);
      clearTimeout(p.timer);
      if (ev.data.ok) p.resolve(ev.data.dataUrl);
      else p.reject(new Error(ev.data.error || '页面取图失败'));
    } else if (ev.data.__jdImgDlFetchTextBack === true) {
      const p = pendingText.get(ev.data.id);
      if (!p) return;
      pendingText.delete(ev.data.id);
      clearTimeout(p.timer);
      if (ev.data.ok) p.resolve(ev.data.text);
      else p.reject(new Error(ev.data.error || '详情文本读取失败'));
    }
  });

  function fetchViaPage(url) {
    return new Promise((resolve, reject) => {
      const id = ++fetchSeq;
      const p = { resolve, reject };
      p.timer = setTimeout(() => {
        pendingFetch.delete(id);
        reject(new Error('页面取图超时'));
      }, 25000);
      pendingFetch.set(id, p);
      window.postMessage({ __jdImgDlFetch: true, id, url }, '*');
    });
  }

  function fetchTextViaPage(url) {
    return new Promise((resolve, reject) => {
      const id = ++fetchSeq;
      const p = { resolve, reject };
      p.timer = setTimeout(() => {
        pendingText.delete(id);
        reject(new Error('详情文本超时'));
      }, 20000);
      pendingText.set(id, p);
      window.postMessage({ __jdImgDlFetchText: true, id, url }, '*');
    });
  }

  // ---------- 工具 ----------

  function cleanRaw(raw) {
    if (!raw || typeof raw !== 'string') return '';
    let u = raw.trim().replace(/&amp;/g, '&').replace(/^["']|["']$/g, '');
    if (!u || /^(data|blob|javascript):/i.test(u)) return '';
    if (u.startsWith('//')) u = 'https:' + u;
    else if (u.startsWith('http://')) u = 'https://' + u.slice(7);
    return /^https:\/\//i.test(u) ? u : '';
  }

  /** 判断是否为淘宝商品图（排除站点静态资源、图标、头像等）。 */
  function isTaobaoProductImage(u) {
    if (!/alicdn\.com|tbcdn\.cn|taobaocdn\.com/i.test(u)) return false;
    if (/\/tfs\//i.test(u) || /^(?:at|gw)\.alicdn\.com/i.test(u)) return false;
    if (/(?:logo|icon|avatar|qrcode|loading|placeholder|sprite|badge|arrow|default-img)/i.test(u)) return false;
    return true;
  }

  /** 把各平台缩略图地址升级为高清原图，并记住原始地址便于失败回退。 */
  function upgradeUrl(raw, rawMap = state.rawMap) {
    const origin = cleanRaw(raw);
    let u = origin;
    if (!u) return '';
    if (PLATFORM === 'taobao') {
      if (!isTaobaoProductImage(u)) return '';
      // 淘宝 CDN 尺寸档位可能叠加多层后缀，循环剥离到只剩一个标准图片扩展名：
      //   xxx.jpg_400x400q90.jpg、xxx.jpg_q90.jpg.webp、
      //   xxx.jpg_800x800q90s50.jpg.webp、xxx_60x60q90.jpg、xxx.jpg_b.jpg
      let prev;
      do {
        prev = u;
        u = u.replace(
          /\.(jpg|jpeg|png|webp)(?:_[a-z0-9]+)+\.(jpg|jpeg|png|webp)(?:\.webp)?(?=\?|$)/i,
          '.$1'
        );
        u = u.replace(
          /_(\d+x\d+(?:q\d+)?(?:s\d+)?|[bms](?:_\d+x\d+)?|small|normal|q\d+)(?=\.(?:jpg|jpeg|png|webp)(?:\.webp)?(?:\?|$))/i,
          ''
        );
        u = u.replace(/\.webp(?=\?|$)/i, '.jpg');
      } while (u !== prev);
      u = u.replace(/\.(jpg|jpeg|png|webp)(?:\.(?:jpg|jpeg|png|webp))+(?=\?|$)/i, '.$1');
      if (!isTaobaoProductImage(u)) return '';
    } else {
      // 京东：去掉末尾 .avif 后缀，把尺寸段换成 s1920x1920，旧版 /n1/ 换 /n0/
      u = u.replace(/\.avif(?=$|\?)/i, '');
      if (/360buyimg\.com/i.test(u)) u = u.replace(/\/(n\d+)\//, '/n0/');
      if (/s\d+x\d+/.test(u)) u = u.replace(/s(\d+)x(\d+)/g, 's1920x1920');
    }
    if (origin && u !== origin && rawMap) rawMap[u] = origin;
    return u;
  }

  function unique(list) {
    const seen = new Set();
    const out = [];
    for (const item of list) {
      if (!item || seen.has(item)) continue;
      seen.add(item);
      out.push(item);
    }
    return out;
  }

  function bgUrl(el) {
    const bg = getComputedStyle(el).backgroundImage || '';
    const m = bg.match(/url\((['"]?)([^'")]+)\1\)/);
    return m ? m[2] : '';
  }

  function cleanName(str) {
    return (str || '')
      .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
  }

  const qs = (sel) => {
    try {
      return Array.from(document.querySelectorAll(sel));
    } catch (err) {
      return [];
    }
  };

  /** 判断当前页面是否是商品详情页，并取出带平台前缀的唯一编号。 */
  function getOrderId() {
    const href = location.href;
    if (PLATFORM === 'taobao') {
      let m = href.match(/[?&]id=(\d{6,})/);
      if (!m) m = href.match(/\/(\d{8,})\.htm/);
      return m ? 'tb:' + m[1] : '';
    }
    let m = href.match(/item\.jd\.com\/(\d+)\.html/);
    if (m) return 'jd:' + m[1];
    m = href.match(/jingdonghealth\.cn\/(?:item\/)?(\d+)\.html/);
    if (m) return 'jd:' + m[1];
    if (/item\.(m\.)?jd\.com/.test(location.host)) {
      m = href.match(/(\d{6,})/);
      if (m) return 'jd:' + m[1];
    }
    return '';
  }

  function getTitle() {
    const sels =
      PLATFORM === 'taobao'
        ? [
            '[class*="summaryInfoWrap"] h1',
            'h1.tb-main-title',
            '#J_Title .tb-main-title',
            '.tb-detail-hd h1',
            '[class*="itemTitle"] h1',
            'h1',
          ]
        : ['.sku-title-name', '.sku-name', '.itemInfo-wrap .sku-name'];
    for (const sel of sels) {
      const el = document.querySelector(sel);
      const text = el && el.textContent ? el.textContent.trim() : '';
      if (text) return text;
    }
    const suffix = PLATFORM === 'taobao' ? /(?:[-_|]\s*(?:淘宝网|天猫|Tmall|Taobao).*)$/i : /\s*[-_|].*京东.*$/;
    return (document.title || '').replace(suffix, '').trim() || '未命名商品';
  }

  // ---------- 京东 DOM 解析 ----------

  function pickJdImages() {
    let list = [];
    const push = (raw) => {
      const u = upgradeUrl(raw);
      if (u) list.push(u);
    };

    qs('.image-carousel-track .image').forEach((el) => {
      if (el.tagName === 'IMG') {
        push(el.getAttribute('data-src') || el.currentSrc || el.src);
      } else {
        const img = el.querySelector('img');
        if (img) push(img.getAttribute('data-src') || img.currentSrc || img.src);
        else push(bgUrl(el));
      }
    });

    if (!list.length) {
      qs('.image-carousel-track img, [class*="image-carousel"] img').forEach((img) => {
        push(img.getAttribute('data-src') || img.currentSrc || img.src);
      });
    }

    if (!list.length) {
      qs('#spec-list img').forEach((img) => {
        push(img.getAttribute('data-origin') || img.getAttribute('data-src') || img.src);
      });
    }

    if (!list.length) {
      const spec = document.querySelector('#spec-img');
      if (spec) push(spec.getAttribute('data-origin') || spec.src);
    }

    return unique(list);
  }

  function pickJdSkuImages() {
    const list = [];
    qs('.specification-item-sku.has-image').forEach((el, idx) => {
      const img = el.querySelector('img');
      if (!img) return;
      const url = upgradeUrl(
        img.getAttribute('data-src') || img.getAttribute('data-origin') || img.currentSrc || img.src
      );
      if (!url) return;
      const name =
        cleanName(img.getAttribute('alt') || el.getAttribute('title') || el.textContent) || `SKU-${idx + 1}`;
      list.push({ name, imageUrl: url });
    });
    return list;
  }

  function firstSlideIsVideo() {
    const first = document.querySelector('.image-carousel-track .image');
    if (!first) return false;
    if (first.querySelector('video')) return true;
    return /video|play/i.test(first.className || '');
  }

  // ---------- 淘宝 DOM 解析 ----------

  /** 淘宝 PC 详情页主图：新版 React 缩略图列表 + 旧版 J_ImgBooth / J_ThumbNav。 */
  function pickTaobaoImages() {
    const list = [];
    const push = (raw) => {
      const u = upgradeUrl(raw);
      if (u) list.push(u);
    };
    const sels = [
      '[class*="thumbnailsWrap"] img',
      '[class*="thumbnail"] img',
      '[class*="Thumb"] img',
      '#J_ImgBooth',
      '#J_ImageZoom img',
      '[class*="mainImage"] img',
      '[class*="mainPic"] img',
      '[class*="previewImage"] img',
      '[class*="picGallery"] img',
      'ul#J_ThumbNav img',
    ];
    for (const sel of sels) {
      qs(sel).forEach((el) => {
        if (el.tagName === 'IMG') {
          push(el.getAttribute('data-src') || el.getAttribute('data-lazyload') || el.currentSrc || el.src);
        } else {
          const img = el.querySelector('img');
          if (img) push(img.getAttribute('data-src') || img.currentSrc || img.src);
          else push(bgUrl(el));
        }
      });
    }
    return unique(list);
  }

  /** 淘宝 SKU 图片：新版 skuItem 与旧版 J_TSaleProp / tb-prop。 */
  function pickTaobaoSkuImages() {
    const list = [];
    const seen = new Set();
    const sels = [
      '[class*="skuItem"] img',
      '[class*="sku-item"] img',
      '[class*="SkuItem"] img',
      '#J_TSaleProp li img',
      '[class*="saleProp"] img',
      '[data-sku] img',
      '[data-prop-path] img',
    ];
    for (const sel of sels) {
      qs(sel).forEach((img, idx) => {
        const url = upgradeUrl(
          img.getAttribute('data-src') ||
            img.getAttribute('data-lazyload') ||
            img.getAttribute('data-ks-lazyload') ||
            img.currentSrc ||
            img.src
        );
        if (!url || seen.has(url)) return;
        seen.add(url);
        const box = img.closest('[class*="skuItem"], [class*="sku-item"], li, a') || img;
        const name =
          cleanName(img.getAttribute('alt') || img.getAttribute('title') || box.getAttribute('title') || box.textContent) ||
          `SKU-${idx + 1}`;
        list.push({ name, imageUrl: url });
      });
    }
    return list;
  }

  /** 淘宝详情区 DOM 中的图片（懒加载图片会随滚动/切换「图文详情」出现）。 */
  function pickTaobaoDescDom(exclude = []) {
    const list = [];
    const push = (raw) => {
      const u = upgradeUrl(raw);
      if (u) list.push(u);
    };
    // 新版 PC 详情常放在 iframe 或 React 组件里，容器类名不固定，故多档选择器 + 全页大图兜底
    const roots = qs(
      [
        '#J_DivItemDesc',
        '[class*="descWrap"]',
        '[class*="descContent"]',
        '[class*="detailDesc"]',
        '[class*="itemDesc"]',
        '[class*="graphicDetail"]',
        '[class*="graphic-detail"]',
        '[class*="descBox"]',
        '[class*="desc-box"]',
        '[id*="desc"]',
        '[class*="Desc"]',
      ].join(', ')
    ).slice(0, 16);
    for (const root of roots) {
      root.querySelectorAll('img').forEach((img) => {
        push(
          img.getAttribute('data-src') ||
            img.getAttribute('data-lazyload') ||
            img.getAttribute('data-ks-lazyload') ||
            img.getAttribute('data-origin') ||
            img.getAttribute('src') ||
            img.currentSrc ||
            img.src
        );
      });
      root.querySelectorAll('[style*="background"]').forEach((el) => push(bgUrl(el)));
    }

    // 兜底：扫描页面里所有「大尺寸商品图」，排除主图/SKU/推荐位/导航等干扰
    const skip = new Set(exclude);
    const badZone = /recommend|Recommend|guess|similar|similarity|footer|Footer|header|Header|nav|Nav|promo|Promo|float|Float|sidebar|Sidebar/i;
    document.querySelectorAll('img').forEach((img) => {
      const raw =
        img.getAttribute('data-src') ||
        img.getAttribute('data-lazyload') ||
        img.getAttribute('data-ks-lazyload') ||
        img.getAttribute('src') ||
        img.currentSrc ||
        img.src;
      const u = upgradeUrl(raw);
      if (!u || skip.has(u)) return;
      // 向上看 6 层：命中详情容器直接收；先命中推荐/导航等区域则跳过
      let p = img.parentElement;
      let inDesc = false;
      let inBad = false;
      for (let i = 0; i < 6 && p; i++, p = p.parentElement) {
        const c = (typeof p.className === 'string' ? p.className : '') + ' ' + (p.id || '');
        if (/desc|detail/i.test(c)) {
          inDesc = true;
          break;
        }
        if (badZone.test(c)) {
          inBad = true;
          break;
        }
      }
      if (inBad) return;
      const w = img.naturalWidth || Number(img.getAttribute('width')) || parseInt(img.style.width, 10) || 0;
      if (inDesc || w >= 400) push(raw);
    });
    return unique(list);
  }

  // ---------- 通用解析 ----------

  function pickVideos(images) {
    const list = [];
    qs('#video-player_html5_api, .player-video-element, .image-carousel-track video, video').forEach((el) => {
      const src = el.currentSrc || el.src || (el.querySelector('source') && el.querySelector('source').src) || '';
      if (!src || /^blob:/i.test(src)) return;
      const url = src.startsWith('//') ? 'https:' + src : src;
      if (!list.some((v) => v.videoUrl === url)) list.push({ videoUrl: url, coverUrl: images[0] || '' });
    });
    return list;
  }

  function parseDescImages(html) {
    if (!html || typeof html !== 'string') return [];
    const out = [];
    const push = (raw) => {
      const u = upgradeUrl(raw);
      if (u) out.push(u);
    };
    let m;
    const bg = /background-image\s*:\s*url\((['"]?)([^'")]+)\1\)/g;
    while ((m = bg.exec(html))) push(m[2]);
    const lazy = /<img[^>]*\sdata-(?:lazyload(?:-src)?|src|ks-lazyload|origin)\s*=\s*(["'])([^"']+)\1/gi;
    while ((m = lazy.exec(html))) push(m[2]);
    const src = /<img[^>]*\ssrc\s*=\s*(["'])([^"']+)\1/gi;
    while ((m = src.exec(html))) push(m[2]);
    // JSON 中直接给出的图片 URL
    if (!out.length) {
      const urlRe = /https?:\\?\/\\?\/[^\s"'<>]+?\.(?:jpg|jpeg|png|webp)(?:\.webp)?/gi;
      while ((m = urlRe.exec(html))) push(m[0].replace(/\\\//g, '/'));
    }
    return unique(out);
  }

  /** 递归扫描淘宝详情接口 JSON，提取详情图片、视频直链与详情 HTML 片段地址。 */
  function scanTaobaoHook(body) {
    const imgs = [];
    const videos = [];
    const descUrls = [];
    const seenHtml = new Set();
    const walk = (node, depth) => {
      if (depth > 12 || node == null) return;
      if (typeof node === 'string') {
        if (DESC_HTML_RE.test(node)) {
          const u = cleanRaw(node);
          if (u && u.length < 1000 && /^https?:\/\/[^\s"'<>]+$/i.test(u)) descUrls.push(u);
        }
        if (/<img\b|background-image/i.test(node) || (node.length > 160 && /alicdn\.com/i.test(node))) {
          if (!seenHtml.has(node)) {
            seenHtml.add(node);
            imgs.push(...parseDescImages(node));
          }
        } else if (isTaobaoProductImage(node) && /\.(?:jpg|jpeg|png|webp)(?:\.webp)?(?:\?|$)/i.test(node)) {
          imgs.push(upgradeUrl(node));
        }
        if (/cloud\.video\.taobao\.com|\.mp4(?:\?|$)/i.test(node)) {
          const v = cleanRaw(node);
          if (v) videos.push(v);
        }
        return;
      }
      if (Array.isArray(node)) {
        for (const v of node) walk(v, depth + 1);
        return;
      }
      if (typeof node === 'object') {
        for (const k of Object.keys(node)) {
          if (typeof node[k] === 'string' && /(?:descUrl|pcADescUrl|taobaoPcDescUrl|taobaoDescUrl|tmallDescUrl|moduleDescUrl)/i.test(k)) {
            const u = cleanRaw(node[k]);
            if (u && u.length < 1000 && /^https?:\/\/[^\s"'<>]+$/i.test(u)) descUrls.push(u);
          }
          walk(node[k], depth + 1);
        }
      }
    };
    walk(body, 0);
    return { images: unique(imgs), videos: unique(videos), descUrls: unique(descUrls) };
  }

  // ---------- 采集与上报 ----------

  /** 用页面实际渲染成功的图片地址补全回退表，避免只依赖推断出的原图地址。 */
  function enrichRawMap() {
    const collected = new Set([
      ...state.images,
      ...state.descImages,
      ...state.skuImages.map((s) => s.imageUrl),
    ]);
    if (!collected.size) return;
    const imgs = document.querySelectorAll('img');
    for (const el of imgs) {
      const shown = cleanRaw(el.currentSrc || el.src || '');
      if (!shown) continue;
      const up = upgradeUrl(shown);
      if (up && collected.has(up)) state.rawMap[up] = shown;
    }
  }

  function collectDom() {
    const ok = collectDomInner();
    if (ok) enrichRawMap();
    return ok;
  }

  function collectDomInner() {
    const orderId = getOrderId();
    if (!orderId) return false;
    state.orderId = orderId;
    state.platform = PLATFORM;
    state.url = location.href;
    state.title = getTitle();

    if (PLATFORM === 'taobao') {
      state.images = pickTaobaoImages();
      state.skuImages = pickTaobaoSkuImages();
      state.videos = pickVideos(state.images);
      const mainSet = new Set(state.images);
      const skuSet = new Set(state.skuImages.map((s) => s.imageUrl));
      const domDesc = pickTaobaoDescDom([...mainSet, ...skuSet]);
      state.descImages = unique([...state.descImages, ...domDesc.filter((u) => !mainSet.has(u) && !skuSet.has(u))]);
      return true;
    }

    const images = pickJdImages();
    const videos = pickVideos(images);
    if (videos.length && images.length && firstSlideIsVideo()) images.splice(0, 1);
    if (videos.length && !videos[0].coverUrl) videos[0].coverUrl = images[0] || '';
    state.images = images;
    state.skuImages = pickJdSkuImages();
    state.videos = videos;
    return true;
  }

  function isEmpty() {
    return (
      !state.images.length && !state.skuImages.length && !state.descImages.length && !state.videos.length
    );
  }

  function publish() {
    if (!state.orderId || isEmpty()) return;
    state.collectedAt = Date.now();
    const snapshot = {
      ...state,
      images: [...state.images],
      descImages: [...state.descImages],
      skuImages: [...state.skuImages],
      videos: [...state.videos],
      rawMap: { ...state.rawMap },
    };

    chrome.runtime.sendMessage({ type: 'orderBack', data: snapshot }).catch(() => {});

    chrome.storage.local.get(['orders'], (res) => {
      if (chrome.runtime.lastError) return;
      const orders = res.orders || {};
      orders[state.orderId] = snapshot;
      const keys = Object.keys(orders);
      if (keys.length > MAX_ORDERS) {
        keys.sort((a, b) => (orders[a].collectedAt || 0) - (orders[b].collectedAt || 0));
        keys.slice(0, keys.length - MAX_ORDERS).forEach((k) => delete orders[k]);
      }
      chrome.storage.local.set({ orders }, () => void chrome.runtime.lastError);
    });
  }

  function refresh() {
    if (!collectDom()) return false;
    if (!isEmpty()) publish();
    return true;
  }

  /** 轻推页面滚动，促使详情接口发出、懒加载图片就位。 */
  let nudged = false;
  function nudge() {
    if (nudged) return;
    nudged = true;
    if (PLATFORM === 'jd') {
      const tab = document.querySelector('#SPXQ-tab-column');
      if (tab) {
        try {
          tab.click();
        } catch (err) {
          /* 忽略 */
        }
      }
      setTimeout(() => {
        const page = document.querySelector('.page');
        if (!page) return;
        try {
          page.scrollIntoView({ block: 'start' });
          setTimeout(() => window.scrollTo(0, 0), 400);
        } catch (err) {
          /* 忽略 */
        }
      }, 300);
    } else {
      // 淘宝新版 PC 页：「图文详情」是独立标签，需先点开才会加载详情 iframe / 接口
      try {
        const tab = qs('a, button, li, div, span').find(
          (el) => el.children.length <= 1 && /^\s*图文详情\s*$/.test(el.textContent || '')
        );
        if (tab) tab.click();
      } catch (err) {
        /* 忽略 */
      }
      // 分段滚动到详情区，触发详情接口与图片懒加载
      try {
        const height = Math.max(document.body.scrollHeight || 0, 3000);
        [0.35, 0.7, 1].forEach((ratio, i) => {
          setTimeout(() => window.scrollTo(0, Math.round(height * ratio)), i * 550);
        });
        setTimeout(() => window.scrollTo(0, 0), 2200);
      } catch (err) {
        /* 忽略 */
      }
    }
  }

  let hookTimer = null;
  const fetchedDescUrls = new Set();
  function onHookMessage(url, body) {
    if (IN_FRAME) return; // iframe 内只转发，统一由顶层页汇总发布
    if (PLATFORM === 'taobao') {
      if (!TB_DETAIL_RE.test(url || '')) return;
      clearTimeout(hookTimer);
      hookTimer = setTimeout(async () => {
        collectDom();
        const found = scanTaobaoHook(body);
        const mainSet = new Set(state.images);
        const skuSet = new Set(state.skuImages.map((s) => s.imageUrl));
        const merge = (urls) => {
          const add = urls.filter((u) => !mainSet.has(u) && !skuSet.has(u));
          if (add.length) state.descImages = unique([...state.descImages, ...add]);
        };
        merge(found.images);
        if (found.videos.length) {
          state.videos = unique([
            ...state.videos,
            ...found.videos.map((videoUrl) => ({ videoUrl, coverUrl: state.images[0] || '' })),
          ]);
        }
        if (!isEmpty()) publish();

        // 老版/部分店铺通过 descUrl 返回纯 HTML 片段，借页面主世界代取并解析
        for (const descUrl of found.descUrls.slice(0, 3)) {
          if (fetchedDescUrls.has(descUrl)) continue;
          fetchedDescUrls.add(descUrl);
          try {
            const html = await fetchTextViaPage(descUrl);
            const imgs = parseDescImages(html);
            if (imgs.length) {
              merge(imgs);
              enrichRawMap();
              if (!isEmpty()) publish();
            }
          } catch (err) {
            /* 片段取不到时忽略，DOM/iframe 通道仍继续工作 */
          }
        }
      }, 400);
      return;
    }

    const html =
      (body && (body.content || (body.data && (body.data.graphicContent || body.data.content)))) || '';
    if (!html || typeof html !== 'string') return;
    clearTimeout(hookTimer);
    hookTimer = setTimeout(() => {
      window.scrollTo(0, 0);
      collectDom();
      const imgs = parseDescImages(html);
      if (imgs.length) state.descImages = imgs;
      if (!isEmpty()) publish();
    }, 400);
  }

  // ---------- iframe 协同（新版淘宝图文详情常嵌在独立 iframe 里） ----------

  function postToParent(payload) {
    try {
      window.parent.postMessage(payload, '*');
    } catch (err) {
      /* 忽略 */
    }
  }

  if (IN_FRAME) {
    // 转发 iframe 内发出的详情接口响应给顶层页
    window.addEventListener('message', (ev) => {
      if (ev.source !== window || !ev.data || ev.data.__jdImgDl !== true) return;
      if (ev.data.type === 'HOOK_XHR') {
        postToParent({ __jdImgDlFrameHook: true, url: ev.data.url, body: ev.data.body });
      }
    });

    // 上报 iframe 里实际渲染出的商品图与视频
    const frameRawMap = {};
    let frameTimer = null;
    function reportFrameDom() {
      if (!document.body) return;
      const imgs = [];
      document.querySelectorAll('img').forEach((img) => {
        const raw =
          img.getAttribute('data-src') ||
          img.getAttribute('data-lazyload') ||
          img.getAttribute('data-ks-lazyload') ||
          img.getAttribute('src') ||
          img.currentSrc ||
          img.src;
        const u = upgradeUrl(raw, frameRawMap);
        if (u) imgs.push(u);
      });
      const list = unique(imgs);
      postToParent({
        __jdImgDlFrameImages: true,
        images: list,
        videos: pickVideos(list),
        rawMap: { ...frameRawMap },
      });
    }
    function scheduleFrameReport() {
      clearTimeout(frameTimer);
      frameTimer = setTimeout(reportFrameDom, 700);
    }
    const startFrame = () => {
      scheduleFrameReport();
      setTimeout(scheduleFrameReport, 2000);
      setTimeout(scheduleFrameReport, 5000);
      if (document.body) {
        const fObserver = new MutationObserver((records) => {
          for (const r of records) {
            for (const n of r.addedNodes) {
              if (n.nodeType === 1 && (n.tagName === 'IMG' || (n.querySelectorAll && n.querySelectorAll('img').length))) {
                scheduleFrameReport();
                return;
              }
            }
          }
        });
        fObserver.observe(document.body, { childList: true, subtree: true });
      }
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', startFrame, { once: true });
    } else {
      startFrame();
    }
  } else {
    // 顶层页接收 iframe 转发来的详情接口与图片
    window.addEventListener('message', (ev) => {
      const d = ev.data;
      if (!d || ev.source === window) return;
      if (d.__jdImgDlFrameHook === true) {
        onHookMessage(d.url, d.body);
      } else if (d.__jdImgDlFrameImages === true) {
        const mainSet = new Set(state.images);
        const skuSet = new Set(state.skuImages.map((s) => s.imageUrl));
        const add = (d.images || []).filter((u) => !mainSet.has(u) && !skuSet.has(u));
        let changed = false;
        if (add.length) {
          state.descImages = unique([...state.descImages, ...add]);
          changed = true;
        }
        if (d.videos && d.videos.length) {
          state.videos = unique([...state.videos, ...d.videos]);
          changed = true;
        }
        if (d.rawMap) Object.assign(state.rawMap, d.rawMap);
        if (changed && getOrderId() && !isEmpty()) publish();
      }
    });
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data || ev.data.__jdImgDl !== true) return;
    if (ev.data.type === 'HOOK_XHR') onHookMessage(ev.data.url, ev.data.body);
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return;
    if (IN_FRAME) {
      if (msg.type === 'ping') sendResponse({ ok: false });
      return;
    }
    if (msg.type === 'pageFetch' && typeof msg.url === 'string') {
      fetchViaPage(msg.url)
        .then((dataUrl) => sendResponse({ ok: true, dataUrl }))
        .catch((err) => sendResponse({ ok: false, error: err && err.message ? err.message : String(err) }));
      return true;
    }
    if (msg.type === 'collectNow') {
      if (!nudged) nudge();
      const ok = refresh();
      setTimeout(refresh, 1200);
      sendResponse({ ok, data: ok && !isEmpty() ? state : null });
      return true;
    }
    if (msg.type === 'ping') {
      sendResponse({ ok: !!getOrderId() });
      return true;
    }
  });

  // ---------- 启动 ----------

  function boot() {
    if (IN_FRAME || !getOrderId()) return; // 非商品详情页或 iframe 不直接发布
    state.descImages = [];
    state.rawMap = {};
    nudge();
    refresh();
    setTimeout(refresh, 1200);
    setTimeout(refresh, 3000);
    setTimeout(nudge, 1500);
    setTimeout(refresh, 4500);
    setTimeout(refresh, 8000);
    setTimeout(refresh, 12000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }

  // 详情页可能局部刷新/切换商品
  let lastHref = location.href;
  setInterval(() => {
    if (location.href === lastHref) return;
    lastHref = location.href;
    state.images = [];
    state.skuImages = [];
    state.descImages = [];
    state.videos = [];
    state.rawMap = {};
    nudged = false;
    boot();
  }, 1500);

  // 淘宝详情图多为滚动后懒加载插入，观察新增图片并节流重采
  if (!IN_FRAME && PLATFORM === 'taobao') {
    let obsTimer = null;
    const observer = new MutationObserver((records) => {
      let added = false;
      for (const r of records) {
        for (const n of r.addedNodes) {
          if (n.nodeType === 1 && (n.tagName === 'IMG' || (n.querySelectorAll && n.querySelectorAll('img').length))) {
            added = true;
            break;
          }
        }
        if (added) break;
      }
      if (!added) return;
      clearTimeout(obsTimer);
      obsTimer = setTimeout(refresh, 700);
    });
    if (document.body) observer.observe(document.body, { childList: true, subtree: true });
    else document.addEventListener('DOMContentLoaded', () => observer.observe(document.body, { childList: true, subtree: true }), { once: true });
  }
})();
