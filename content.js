/*!
 * content.js — 网页二维码扫描器（页面内注入）
 * 能力：扫描页面 <img> / CSS 背景图 / <canvas> / SVG <image>，输出链接 + 提取码
 */
(function () {
  'use strict';

  const ROOT = typeof window !== 'undefined' ? window : self;
  if (ROOT.__WBQR_CONTENT__) return;
  ROOT.__WBQR_CONTENT__ = true;

  const VERSION = '1.0.0';
  const HAS_EXT = typeof chrome !== 'undefined' && !!(chrome.runtime && chrome.runtime.id);
  const MAX_REMOTE = 80;
  const MIN_SIDE = 60;

  // 面板底部提示的快捷键：Chrome 由 manifest commands 注册 Ctrl+Shift+Q；
  // Firefox 那个组合容易冲突，改用 Alt+Shift+Q；油猴也只能靠页面内监听 Alt+Shift+Q。
  const IS_GECKO = typeof browser !== 'undefined' && !!browser.runtime && !!browser.runtime.id;
  const HOTKEY_LABEL = HAS_EXT && !IS_GECKO ? 'Ctrl+Shift+Q' : 'Alt+Shift+Q';
  // 空结果提示：截屏识别是扩展专属能力，油猴版换一种引导
  const NO_RESULT_HINT = HAS_EXT
    ? '未发现二维码。若是跨域图片或跨域 iframe，请用「截屏识别」再试一次。'
    : '未发现二维码。可 Alt+点击图片单独识别，或用菜单「点选扫描」指定图片。';

  const KIND_LABEL = { baidu: '网盘', link: '链接', text: '文本' };

  /* 油猴环境下的跨域取图通道（扩展环境下为 null） */
  const GM_XHR = (function () {
    try {
      if (typeof GM_xmlhttpRequest === 'function') return GM_xmlhttpRequest;
      if (typeof GM !== 'undefined' && GM && typeof GM.xmlHttpRequest === 'function') {
        return function (o) {
          return GM.xmlHttpRequest(o);
        };
      }
    } catch (e) {
      /* 没有就是没有 */
    }
    return null;
  })();

  function blobToDataURL(blob) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result));
      fr.onerror = () => reject(new Error('READ_FAILED'));
      fr.readAsDataURL(blob);
    });
  }

  function gmFetchOne(url) {
    return new Promise((resolve) => {
      const fail = (error) => resolve({ url, error });
      try {
        GM_XHR({
          method: 'GET',
          url,
          responseType: 'blob',
          timeout: 15000,
          onload: (res) => {
            if (res.status && (res.status < 200 || res.status >= 300)) return fail('HTTP ' + res.status);
            const blob = res.response;
            if (!blob) return fail('EMPTY');
            if (blob.type && !/^image\//i.test(blob.type)) return fail('NOT_IMAGE');
            blobToDataURL(blob)
              .then((dataURL) => resolve({ url, dataURL }))
              .catch((e) => fail(String((e && e.message) || e)));
          },
          onerror: () => fail('NETWORK'),
          ontimeout: () => fail('TIMEOUT')
        });
      } catch (e) {
        fail(String((e && e.message) || e));
      }
    });
  }

  async function gmFetchBatch(urls) {
    const list = (urls || []).filter(Boolean).slice(0, MAX_REMOTE);
    if (!list.length) return [];
    const out = new Array(list.length);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(6, list.length) }, async () => {
      while (cursor < list.length) {
        const i = cursor++;
        out[i] = await gmFetchOne(list[i]);
      }
    });
    await Promise.all(workers);
    return out.filter(Boolean);
  }

  /* ============================ 页面取数 ============================ */

  function isSameOrigin(url) {
    try {
      return new URL(url, location.href).origin === location.origin;
    } catch (e) {
      return false;
    }
  }

  function pageText() {
    try {
      const text = document.body ? document.body.innerText || '' : '';
      return text.length > 20000 ? text.slice(0, 20000) : text;
    } catch (e) {
      return '';
    }
  }

  function collectCandidates() {
    const direct = []; // 可直接绘制取像素：同源 / data: / blob:
    const remote = []; // 跨域，需后台抓取
    const seen = new Set();

    const consider = (url, kind, el) => {
      if (!url || seen.has(url)) return;
      if (!/^(https?:|data:image|blob:)/i.test(url)) return;
      seen.add(url);
      if (/^data:image\//i.test(url) || /^blob:/i.test(url) || isSameOrigin(url)) {
        direct.push({ url, kind, el });
      } else if (remote.length < MAX_REMOTE) {
        remote.push(url);
      }
    };

    for (const img of Array.from(document.images || [])) {
      const w = img.naturalWidth || img.width || 0;
      const h = img.naturalHeight || img.height || 0;
      if (Math.min(w, h) < MIN_SIDE) continue;
      consider(img.currentSrc || img.src, 'image', img);
    }

    for (const el of Array.from(document.querySelectorAll('[style*="background"]'))) {
      let bg = '';
      try {
        bg = getComputedStyle(el).backgroundImage || '';
      } catch (e) {
        bg = '';
      }
      const re = /url\((['"]?)(.*?)\1\)/gi;
      let m;
      while ((m = re.exec(bg))) consider(m[2], 'background', el);
    }

    for (const node of Array.from(document.querySelectorAll('svg image'))) {
      const href =
        node.getAttribute('href') || node.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || '';
      if (href) consider(href, 'svg-image', node);
    }

    return { direct, remote };
  }

  function fetchViaBackground(urls) {
    if (!urls || !urls.length) return Promise.resolve([]);

    // 扩展：走后台上报（有 host 权限，不受 CORS 限制）
    if (HAS_EXT) {
      return new Promise((resolve) => {
        try {
          chrome.runtime.sendMessage({ type: 'WBQR_FETCH_BATCH', urls }, (res) => {
            void (chrome.runtime && chrome.runtime.lastError);
            resolve((res && res.items) || []);
          });
        } catch (e) {
          resolve([]);
        }
      });
    }

    // 篡改猴：走 GM_xmlhttpRequest（同样绕过 CORS）
    if (GM_XHR) return gmFetchBatch(urls);

    return Promise.resolve([]);
  }

  async function decodeDirect(item) {
    // DOM 图片元素优先（最快，且能取到 blob: 与隐藏图）
    if (item.el && item.el.tagName === 'IMG' && item.el.complete && item.el.naturalWidth) {
      const canvas = QRCore.sourceToCanvas(item.el, 1200);
      if (canvas) return QRCore.decodeCanvas(canvas);
    }
    if (/^data:image\//i.test(item.url)) return QRCore.decodeDataURL(item.url);
    if (item.kind === 'svg-image' || item.kind === 'background') return QRCore.decodeDataURL(item.url);
    return null;
  }

  /* ============================ 主流程 ============================ */

  async function scan() {
    const t0 = performance.now();
    const results = [];
    const seen = new Set();
    let scanned = 0;
    let failed = 0;

    const txt = pageText();
    const push = (raw, source) => {
      const clean = String(raw == null ? '' : raw).trim();
      if (!clean || seen.has(clean)) return;
      seen.add(clean);
      const item = QRCore.enrich(clean, txt);
      item.source = source;
      results.push(item);
    };

    // 1) <canvas> 渲染的二维码
    for (const cv of Array.from(document.querySelectorAll('canvas'))) {
      if (Math.min(cv.width, cv.height) < 80) continue;
      scanned++;
      try {
        const text = QRCore.decodeCanvas(cv);
        if (text) push(text, 'canvas');
      } catch (e) {
        failed++;
      }
    }

    // 2) 同源 / data: / blob: 图片
    const { direct, remote } = collectCandidates();
    for (const item of direct) {
      scanned++;
      try {
        const text = await decodeDirect(item);
        if (text) push(text, item.kind);
        else if (!/^(data|blob):/i.test(item.url)) remote.push(item.url);
      } catch (e) {
        failed++;
        if (!/^(data|blob):/i.test(item.url)) remote.push(item.url);
      }
    }

    // 3) 跨域图片：交给后台带 host 权限抓取
    const uniqRemote = Array.from(new Set(remote)).slice(0, MAX_REMOTE);
    if (uniqRemote.length) {
      const items = await fetchViaBackground(uniqRemote);
      for (const it of items) {
        scanned++;
        if (!it || !it.dataURL) {
          failed++;
          continue;
        }
        try {
          const text = await QRCore.decodeDataURL(it.dataURL);
          if (text) push(text, 'image');
        } catch (e) {
          failed++;
        }
      }
    }

    return {
      results,
      stats: { scanned, failed, images: scanned, ms: Math.round(performance.now() - t0) }
    };
  }

  async function scanSingleURL(url) {
    const t0 = performance.now();
    let text = null;
    if (/^data:image\//i.test(url)) {
      text = await QRCore.decodeDataURL(url);
    } else {
      const items = await fetchViaBackground([url]);
      if (items[0] && items[0].dataURL) text = await QRCore.decodeDataURL(items[0].dataURL);
    }
    const results = text ? [Object.assign(QRCore.enrich(text, pageText()), { source: 'image' })] : [];
    return { results, stats: { scanned: 1, failed: text ? 0 : 1, ms: Math.round(performance.now() - t0) } };
  }

  async function scanAndShow() {
    showPanel({ loading: true, results: [], stats: null, error: null });
    try {
      const r = await scan();
      showPanel({ loading: false, results: r.results, stats: r.stats, error: null });
      return r;
    } catch (e) {
      showPanel({ loading: false, results: [], stats: null, error: '扫描失败：' + ((e && e.message) || e) });
      throw e;
    }
  }

  /* ============================ 面板 UI ============================ */

  const PANEL_CSS = `
  :host { all: initial; }
  * { box-sizing: border-box; }
  .panel {
    position: fixed; top: 16px; right: 16px; width: 372px; max-height: min(72vh, 620px);
    display: flex; flex-direction: column; overflow: hidden;
    font: 13px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
    color: #e6edf3; background: #12161d;
    border: 1px solid #2a3340; border-radius: 12px;
    box-shadow: 0 16px 48px rgba(0,0,0,.55); z-index: 2147483647;
    animation: wbqr-in .16s ease-out;
  }
  .panel[hidden] { display: none !important; }
  @keyframes wbqr-in { from { opacity: 0; transform: translateY(-6px); } to { opacity: 1; transform: none; } }
  .hd {
    display: flex; align-items: center; gap: 8px; padding: 10px 12px;
    background: #161c25; border-bottom: 1px solid #232c38; cursor: move; user-select: none;
  }
  .logo {
    width: 18px; height: 18px; border-radius: 4px; flex: none;
    background: linear-gradient(135deg, #4d8dff, #7c5cff);
    box-shadow: inset 0 0 0 1px rgba(255,255,255,.16);
    position: relative;
  }
  .logo::after {
    content: ""; position: absolute; inset: 4px; border-radius: 1px;
    background:
      linear-gradient(#fff, #fff) left top / 3px 3px no-repeat,
      linear-gradient(#fff, #fff) right top / 3px 3px no-repeat,
      linear-gradient(#fff, #fff) left bottom / 3px 3px no-repeat;
    opacity: .9;
  }
  .ttl { font-size: 13px; font-weight: 600; letter-spacing: .2px; }
  .badge {
    min-width: 18px; height: 18px; padding: 0 5px; border-radius: 9px;
    background: #253040; color: #9fb0c4; font-size: 11px; font-weight: 600;
    display: inline-flex; align-items: center; justify-content: center;
  }
  .badge.hit { background: rgba(77,141,255,.16); color: #7fb0ff; }
  .sp { flex: 1; }
  .x {
    width: 22px; height: 22px; border: 0; border-radius: 6px; cursor: pointer;
    background: transparent; color: #7d8b9c; font-size: 13px; line-height: 1; padding: 0;
  }
  .x:hover { background: #253040; color: #e6edf3; }
  .bd { padding: 10px 12px; overflow: auto; flex: 1; }
  .bd::-webkit-scrollbar { width: 8px; }
  .bd::-webkit-scrollbar-thumb { background: #2b3542; border-radius: 4px; }
  .hint { color: #8b98a9; font-size: 12px; padding: 6px 2px 8px; }
  .hint.warn { color: #ffb454; }
  .list { display: flex; flex-direction: column; gap: 8px; }
  .item {
    border: 1px solid #232c38; border-radius: 9px; padding: 9px 10px;
    background: #171d26; transition: border-color .15s, background .15s;
  }
  .item:hover { border-color: #31404f; background: #1a2029; }
  .row { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; }
  .tag {
    font-size: 10px; line-height: 16px; padding: 0 6px; border-radius: 4px; font-weight: 600;
    letter-spacing: .3px;
  }
  .tag.link { background: rgba(77,141,255,.15); color: #7fb0ff; }
  .tag.baidu { background: rgba(34,197,94,.15); color: #4ade80; }
  .tag.text { background: rgba(167,139,250,.15); color: #b9a4fb; }
  .pwd {
    font-size: 10px; line-height: 16px; padding: 0 6px; border-radius: 4px;
    background: rgba(245,196,81,.13); color: #f5c451; font-weight: 600;
  }
  .txt {
    font: 12px/1.5 ui-monospace, "Cascadia Mono", Consolas, monospace;
    color: #cfd9e5; word-break: break-all; max-height: 74px; overflow: auto;
    white-space: pre-wrap;
  }
  .ops { display: flex; gap: 6px; margin-top: 8px; }
  .mini {
    height: 24px; padding: 0 9px; border-radius: 6px; cursor: pointer; font-size: 12px;
    border: 1px solid #2f3b4a; background: #202836; color: #cfd9e5;
  }
  .mini:hover { background: #28323f; border-color: #3b4a5c; }
  .mini.pri { background: rgba(77,141,255,.14); border-color: rgba(77,141,255,.4); color: #8fbaff; }
  .mini.pri:hover { background: rgba(77,141,255,.22); }
  .ft {
    display: flex; align-items: center; gap: 8px; padding: 9px 12px;
    border-top: 1px solid #232c38; background: #141a22;
  }
  .btn {
    height: 28px; padding: 0 12px; border-radius: 7px; cursor: pointer; font-size: 12px;
    border: 1px solid #2f3b4a; background: #202836; color: #cfd9e5;
  }
  .btn:hover { background: #28323f; }
  .btn.primary { background: #3b74e8; border-color: #3b74e8; color: #fff; font-weight: 600; }
  .btn.primary:hover { background: #4d8dff; }
  .kbd {
    margin-left: auto; font: 10px/1 ui-monospace, Consolas, monospace; color: #6d7a8b;
    border: 1px solid #2a3340; border-radius: 4px; padding: 3px 5px; white-space: nowrap;
  }
  .toast {
    position: fixed; left: 50%; bottom: 28px; transform: translateX(-50%);
    background: rgba(24,30,39,.96); border: 1px solid #33414f; color: #e6edf3;
    padding: 7px 14px; border-radius: 8px; font-size: 12px; box-shadow: 0 8px 24px rgba(0,0,0,.5);
  }
  .toast[hidden] { display: none !important; }
  `;

  const PANEL_HTML = `
  <div class="panel" hidden>
    <div class="hd" data-el="handle">
      <span class="logo"></span>
      <span class="ttl">二维码扫描</span>
      <span class="badge" data-el="count">0</span>
      <span class="sp"></span>
      <button class="x" data-act="close" title="关闭 (Esc)">✕</button>
    </div>
    <div class="bd">
      <div class="hint" data-el="hint">正在扫描页面中的二维码…</div>
      <div class="list" data-el="list"></div>
    </div>
    <div class="ft">
      <button class="btn primary" data-act="rescan">重新扫描</button>
      <button class="btn" data-act="copyall">复制全部</button>
      <span class="kbd">${HOTKEY_LABEL}</span>
    </div>
    <div class="toast" data-el="toast" hidden></div>
  </div>
  `;

  let panelRef = null;
  let state = { loading: false, results: [], stats: null, error: null };

  function mountPanel() {
    if (panelRef) return panelRef;

    const host = document.createElement('div');
    host.id = '__wbqr_host__';
    host.style.cssText =
      'all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<style>' + PANEL_CSS + '</style>' + PANEL_HTML;

    const panel = shadow.querySelector('.panel');
    panelRef = {
      host,
      shadow,
      panel,
      els: {
        hint: shadow.querySelector('[data-el="hint"]'),
        list: shadow.querySelector('[data-el="list"]'),
        count: shadow.querySelector('[data-el="count"]'),
        toast: shadow.querySelector('[data-el="toast"]')
      }
    };

    (document.body || document.documentElement).appendChild(host);

    panel.addEventListener('click', onPanelClick);
    shadow.querySelector('[data-el="handle"]').addEventListener('pointerdown', onDragStart);
    document.addEventListener('keydown', onKeyDown, true);

    return panelRef;
  }

  function onKeyDown(e) {
    if (e.key === 'Escape' && panelRef && !panelRef.panel.hidden) {
      panelRef.panel.hidden = true;
    }
  }

  function onDragStart(e) {
    if (e.target.closest('button')) return;
    const panel = panelRef.panel;
    const rect = panel.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const originX = rect.left;
    const originY = rect.top;
    let moved = false;

    panel.style.left = originX + 'px';
    panel.style.top = originY + 'px';
    panel.style.right = 'auto';

    const onMove = (ev) => {
      if (Math.abs(ev.clientX - startX) + Math.abs(ev.clientY - startY) > 3) moved = true;
      panel.style.left = Math.max(6, Math.min(window.innerWidth - 90, originX + ev.clientX - startX)) + 'px';
      panel.style.top = Math.max(6, Math.min(window.innerHeight - 44, originY + ev.clientY - startY)) + 'px';
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      void moved;
    };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
  }

  function onPanelClick(e) {
    const actBtn = e.target.closest('[data-act]');
    if (actBtn) {
      const act = actBtn.getAttribute('data-act');
      if (act === 'close') panelRef.panel.hidden = true;
      if (act === 'rescan') scanAndShow();
      if (act === 'copyall') {
        const all = state.results.map((r) => r.url || r.text).join('\n');
        if (!all) return toast('没有可复制的内容');
        copyText(all).then((ok) => toast(ok ? '已复制 ' + state.results.length + ' 条' : '复制失败'));
      }
      return;
    }

    const opBtn = e.target.closest('[data-op]');
    if (opBtn) {
      const idx = Number(opBtn.getAttribute('data-idx'));
      const item = state.results[idx];
      if (!item) return;
      const op = opBtn.getAttribute('data-op');
      if (op === 'copy') {
        copyText(item.url || item.text).then((ok) => toast(ok ? '已复制' : '复制失败'));
      } else if (op === 'open' && item.url) {
        window.open(item.url, '_blank', 'noopener');
      }
    }
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:-1000px;opacity:0;';
      (document.body || document.documentElement).appendChild(ta);
      ta.select();
      let ok = false;
      try {
        ok = document.execCommand('copy');
      } catch (e2) {
        ok = false;
      }
      ta.remove();
      return ok;
    }
  }

  let toastTimer = 0;
  function toast(msg) {
    const el = panelRef && panelRef.els.toast;
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.hidden = true;
    }, 1500);
  }

  function render() {
    const { hint, list, count } = panelRef.els;
    count.textContent = String(state.results.length);
    count.classList.toggle('hit', state.results.length > 0);

    if (state.loading) {
      hint.hidden = false;
      hint.className = 'hint';
      hint.textContent = '正在扫描页面中的二维码…';
      list.textContent = '';
      return;
    }

    if (state.error && !state.results.length) {
      hint.hidden = false;
      hint.className = 'hint warn';
      hint.textContent = state.error;
      list.textContent = '';
      return;
    }

    if (!state.results.length) {
      hint.hidden = false;
      hint.className = 'hint warn';
      hint.textContent = NO_RESULT_HINT;
      list.textContent = '';
      return;
    }

    hint.hidden = true;
    list.textContent = '';

    state.results.forEach((r, idx) => {
      const item = document.createElement('div');
      item.className = 'item';

      const row = document.createElement('div');
      row.className = 'row';
      const tag = document.createElement('span');
      tag.className = 'tag ' + (r.kind || 'text');
      tag.textContent = KIND_LABEL[r.kind] || '文本';
      row.appendChild(tag);
      if (r.pwd) {
        const pwd = document.createElement('span');
        pwd.className = 'pwd';
        pwd.textContent = '提取码 ' + r.pwd;
        row.appendChild(pwd);
      }
      item.appendChild(row);

      const txt = document.createElement('div');
      txt.className = 'txt';
      txt.textContent = r.text; // textContent 防注入
      item.appendChild(txt);

      const ops = document.createElement('div');
      ops.className = 'ops';
      const copyBtn = document.createElement('button');
      copyBtn.className = 'mini pri';
      copyBtn.setAttribute('data-op', 'copy');
      copyBtn.setAttribute('data-idx', String(idx));
      copyBtn.textContent = r.url ? '复制链接' : '复制';
      ops.appendChild(copyBtn);
      if (r.url) {
        const openBtn = document.createElement('button');
        openBtn.className = 'mini';
        openBtn.setAttribute('data-op', 'open');
        openBtn.setAttribute('data-idx', String(idx));
        openBtn.textContent = '打开';
        ops.appendChild(openBtn);
      }
      item.appendChild(ops);

      list.appendChild(item);
    });
  }

  function showPanel(next) {
    mountPanel();
    state = Object.assign({}, state, next);
    panelRef.panel.hidden = false;
    render();
  }

  /* ============================ 消息总线 ============================ */

  if (HAS_EXT) {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || !msg.type) return undefined;

      if (msg.type === 'WBQR_PING') {
        sendResponse({ ok: true, version: VERSION });
        return undefined;
      }
      if (msg.type === 'WBQR_SCAN') {
        scan()
          .then((r) => sendResponse({ ok: true, results: r.results, stats: r.stats }))
          .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
        return true;
      }
      if (msg.type === 'WBQR_SCAN_AND_SHOW') {
        scanAndShow()
          .then((r) => sendResponse({ ok: true, results: r.results, stats: r.stats }))
          .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
        return true;
      }
      if (msg.type === 'WBQR_SCAN_URL') {
        scanSingleURL(msg.url)
          .then((r) => {
            showPanel({ loading: false, results: r.results, stats: r.stats });
            sendResponse({ ok: true, results: r.results, stats: r.stats });
          })
          .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
        return true;
      }
      if (msg.type === 'WBQR_SHOW_PANEL') {
        showPanel(msg.payload || { results: [], stats: null });
        sendResponse({ ok: true });
        return undefined;
      }
      if (msg.type === 'WBQR_SCREENSHOT_RESULTS') {
        const payload = msg.payload || { results: [], stats: null };
        showPanel({
          loading: false,
          results: payload.results || [],
          stats: payload.stats || null,
          error: payload.stats && payload.stats.error ? '截屏识别失败：' + payload.stats.error : null
        });
        sendResponse({ ok: true });
        return undefined;
      }
      return undefined;
    });
  }

  // 供 demo 页面 / 控制台调试使用
  ROOT.WBQR = {
    version: VERSION,
    scan,
    scanSingleURL,
    scanAndShow,
    showPanel,
    hidePanel: () => {
      if (panelRef) panelRef.panel.hidden = true;
    }
  };
})();
