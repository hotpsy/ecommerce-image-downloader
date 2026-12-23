/**
 * MAIN world 注入脚本：在页面上下文里旁路监听详情接口的响应。
 * 只读取响应副本并转发给隔离世界的采集脚本，不改动页面原有请求。
 * 京东：description/channel、pc_item_getWareGraphic
 * 淘宝/天猫：mtop.taobao.pcdetail / mtop.taobao.detail / getdesc 等详情数据接口
 */
(() => {
  'use strict';

  const isTb = /taobao\.com|tmall\.com/i.test(location.host);
  const JD_TARGETS = ['description/channel', 'functionId=pc_item_getWareGraphic'];
  const TB_RE =
    /mtop\.taobao\.(?:pcdetail|detail)|pcdetail|getdesc|getDwdetailDesc|graphic-detail|descUrl|pcADescUrl|itemdesc|initItemDesc|WItemMouldDesc|desc\/index\.html|descVersion|mdetail\.tmall\.com/i;
  const hit = (url) => {
    if (typeof url !== 'string') return false;
    return isTb ? TB_RE.test(url) : JD_TARGETS.some((t) => url.includes(t));
  };

  const FLAG = Symbol.for('ecommerce-image-downloader.hooked');
  if (window[FLAG]) return;
  window[FLAG] = true;

  const relay = (url, body) => {
    try {
      window.postMessage({ __jdImgDl: true, type: 'HOOK_XHR', url, body }, '*');
    } catch (err) {
      /* 忽略转发失败 */
    }
  };

  /** 兼容纯 JSON 与 JSONP 包装（mtopjsonp1({...})） */
  const parseJson = (text) => {
    if (typeof text !== 'string') return null;
    const s = text.trim().replace(/^[\w$.]+\s*\(/, '').replace(/\)\s*;?\s*$/, '');
    try {
      return JSON.parse(s);
    } catch (err) {
      return null;
    }
  };

  // ---- fetch ----
  const rawFetch = window.fetch;
  if (typeof rawFetch === 'function') {
    window.fetch = function (input, init) {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input && input.url;
      const promise = rawFetch.apply(this, arguments);
      if (!hit(url)) return promise;
      promise
        .then((res) => {
          if (!res || !res.ok) return;
          res
            .clone()
            .text()
            .then((text) => {
              const body = parseJson(text);
              if (body) relay(url, body);
            })
            .catch(() => {});
        })
        .catch(() => {});
      return promise;
    };
  }

  // ---- XMLHttpRequest ----
  const rawOpen = XMLHttpRequest.prototype.open;
  const rawSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__jdImgDlUrl = typeof url === 'string' ? url : url ? url.toString() : '';
    return rawOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    const xhr = this;
    const url = xhr.__jdImgDlUrl || '';
    if (hit(url) && url.indexOf('reget=true') === -1) {
      xhr.addEventListener('load', function () {
        if (xhr.readyState === 4 && xhr.status === 200) {
          const body = parseJson(xhr.responseText);
          if (body) relay(url, body);
        }
      });
    }
    return rawSend.apply(this, arguments);
  };
})();

/**
 * 代取图片：扩展侧边栏/后台直接请求 CDN 时可能受 Referer、隐私策略或域名授权影响，
 * 由页面主世界（带真实页面 Referer）代为 fetch 并转成 dataURL 回传。
 */
(() => {
  'use strict';
  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (!d || d.__jdImgDlFetch !== true || typeof d.url !== 'string') return;
    const id = d.id;
    const reply = (payload) => {
      try {
        window.postMessage({ __jdImgDlFetchBack: true, id, ...payload }, '*');
      } catch (err) {
        /* 忽略 */
      }
    };
    fetch(d.url, { credentials: 'omit' })
      .then((res) => {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.blob();
      })
      .then((blob) => {
        const reader = new FileReader();
        reader.onload = () => reply({ ok: true, dataUrl: reader.result });
        reader.onerror = () => reply({ ok: false, error: '图片读取失败' });
        reader.readAsDataURL(blob);
      })
      .catch((err) => reply({ ok: false, error: (err && err.message) || String(err) }));
  });
})();

/**
 * 代取文本（详情 HTML 片段）：同样借页面主世界的真实 Referer 请求，
 * 用于解析 desc.alicdn.com / WItemMouldDesc 等返回富文本 HTML 的详情地址。
 */
(() => {
  'use strict';
  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (!d || d.__jdImgDlFetchText !== true || typeof d.url !== 'string') return;
    const id = d.id;
    const reply = (payload) => {
      try {
        window.postMessage({ __jdImgDlFetchTextBack: true, id, ...payload }, '*');
      } catch (err) {
        /* 忽略 */
      }
    };
    fetch(d.url, { credentials: 'omit' })
      .then((res) => {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.text();
      })
      .then((text) => reply({ ok: true, text }))
      .catch((err) => reply({ ok: false, error: (err && err.message) || String(err) }));
  });
})();
