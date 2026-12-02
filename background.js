/*!
 * background.js — Firefox / Zen 版后台脚本
 *
 * 与 Chrome 版的差异：
 *   1. Firefox 的 MV3 用 background.scripts（不是 service_worker），jsQR / qr-core 由 manifest 预先加载
 *   2. 统一走 browser.* 的 Promise API（Chrome 用 chrome.*，两者同名同参，这里自动选择）
 *   3. 右键菜单在 onInstalled + onStartup 都重建，避免重启后丢失
 *
 * 职责：跨域取图、截屏解码、右键菜单、快捷键
 */

const ext = typeof browser !== 'undefined' ? browser : chrome;

/* Chrome 的 SW 需要手动加载依赖；Firefox 已在 manifest 里排好顺序，这里跳过 */
if (typeof importScripts === 'function') {
  importScripts('lib/jsQR.js', 'lib/qr-core.js');
}

const MENU_SCAN_IMAGE = 'wbqr-scan-image';
const MENU_SCAN_PAGE = 'wbqr-scan-page';
const MENU_SCAN_VIEWPORT = 'wbqr-scan-viewport';

/* ---------------------------- 右键菜单 ---------------------------- */

async function setupMenus() {
  try {
    await ext.contextMenus.removeAll();
  } catch (e) {
    /* 首次安装时没有菜单，忽略 */
  }

  const items = [
    { id: MENU_SCAN_IMAGE, title: '扫描此图片中的二维码', contexts: ['image'] },
    { id: MENU_SCAN_PAGE, title: '扫描本页所有二维码', contexts: ['page', 'frame', 'selection'] },
    { id: MENU_SCAN_VIEWPORT, title: '截屏识别可见区域二维码', contexts: ['page', 'frame'] }
  ];

  for (const item of items) {
    try {
      ext.contextMenus.create(item);
    } catch (e) {
      console.warn('[wbqr] 创建菜单失败', item.id, e && e.message);
    }
  }
}

ext.runtime.onInstalled.addListener(() => {
  setupMenus();
});

// Firefox 重启后菜单不保证保留，启动时再建一次
if (ext.runtime.onStartup) {
  ext.runtime.onStartup.addListener(() => {
    setupMenus();
  });
}

/* ---------------------------- 取图 ---------------------------- */

function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result));
    fr.onerror = () => reject(fr.error || new Error('READ_FAILED'));
    fr.readAsDataURL(blob);
  });
}

async function downscaleToDataURL(blob, maxSide) {
  const bmp = await createImageBitmap(blob);
  const ratio = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * ratio));
  const h = Math.max(1, Math.round(bmp.height * ratio));
  const canvas = new OffscreenCanvas(w, h);
  canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
  if (bmp.close) bmp.close();
  const out = await canvas.convertToBlob({ type: 'image/png' });
  return blobToDataURL(out);
}

async function fetchOne(url) {
  try {
    const res = await fetch(url, { credentials: 'omit', cache: 'force-cache' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const blob = await res.blob();
    if (!/^image\//i.test(blob.type)) throw new Error('NOT_IMAGE');
    if (/svg/i.test(blob.type)) throw new Error('SVG_UNSUPPORTED');
    const dataURL = await downscaleToDataURL(blob, 1200);
    return { url, dataURL };
  } catch (e) {
    return { url, error: String((e && e.message) || e) };
  }
}

async function fetchBatch(urls) {
  const list = (urls || []).filter(Boolean).slice(0, 120);
  if (!list.length) return [];
  const out = new Array(list.length);
  const CONCURRENCY = 6;
  let cursor = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, list.length) }, async () => {
    while (cursor < list.length) {
      const i = cursor++;
      out[i] = await fetchOne(list[i]);
    }
  });
  await Promise.all(workers);
  return out.filter(Boolean);
}

/* ---------------------------- 截屏解码 ---------------------------- */

async function decodeScreenshot(dataURL) {
  const t0 = Date.now();
  const blob = await (await fetch(dataURL)).blob();
  const bmp = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  canvas.getContext('2d').drawImage(bmp, 0, 0);
  if (bmp.close) bmp.close();

  let text = QRCore.decodeCanvas(canvas, { maxSide: 4096 });
  let mode = 'full';
  if (!text) {
    text = QRCore.decodeCanvasTiled(canvas, 2);
    mode = 'tile2';
  }
  if (!text) {
    text = QRCore.decodeCanvasTiled(canvas, 3);
    mode = 'tile3';
  }

  const results = text ? [Object.assign(QRCore.enrich(text, ''), { source: 'screenshot' })] : [];
  return { results, stats: { mode, size: canvas.width + 'x' + canvas.height, ms: Date.now() - t0 } };
}

async function captureAndDecode(tab) {
  try {
    const dataURL = await ext.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    return await decodeScreenshot(dataURL);
  } catch (e) {
    return { results: [], stats: { error: String((e && e.message) || e) } };
  }
}

/* ---------------------------- 注入兜底 ---------------------------- */

async function ensureContent(tabId) {
  try {
    const r = await ext.tabs.sendMessage(tabId, { type: 'WBQR_PING' });
    if (r && r.ok) return true;
  } catch (e) {
    /* 未注入，继续走 executeScript */
  }
  try {
    await ext.scripting.executeScript({
      target: { tabId },
      files: ['lib/jsQR.js', 'lib/qr-core.js', 'content.js']
    });
    return true;
  } catch (e) {
    return false;
  }
}

/** 把消息发给页面，收不到（页面已关 / 未注入）就当没发生 */
async function tellContent(tabId, msg) {
  try {
    return await ext.tabs.sendMessage(tabId, msg);
  } catch (e) {
    return null;
  }
}

/* ---------------------------- 消息路由 ---------------------------- */

ext.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return undefined;

  if (msg.type === 'WBQR_FETCH_BATCH') {
    fetchBatch(msg.urls)
      .then((items) => sendResponse({ ok: true, items }))
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }

  if (msg.type === 'WBQR_DECODE_DATAURL') {
    decodeScreenshot(msg.dataURL)
      .then((r) => sendResponse({ ok: true, results: r.results, stats: r.stats }))
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }

  if (msg.type === 'WBQR_CAPTURE_AND_DECODE') {
    (async () => {
      const tabs = await ext.tabs.query({ active: true, currentWindow: true });
      const tab = tabs && tabs[0];
      return tab ? captureAndDecode(tab) : { results: [], stats: { error: 'NO_TAB' } };
    })()
      .then((r) => sendResponse({ ok: true, results: r.results, stats: r.stats }))
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }

  return undefined;
});

/* ---------------------------- 右键菜单点击 ---------------------------- */

ext.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab || !tab.id) return;
  const ready = await ensureContent(tab.id);
  if (!ready) return;

  if (info.menuItemId === MENU_SCAN_IMAGE && info.srcUrl) {
    await tellContent(tab.id, { type: 'WBQR_SCAN_URL', url: info.srcUrl });
  } else if (info.menuItemId === MENU_SCAN_PAGE) {
    await tellContent(tab.id, { type: 'WBQR_SCAN_AND_SHOW' });
  } else if (info.menuItemId === MENU_SCAN_VIEWPORT) {
    const payload = await captureAndDecode(tab);
    await tellContent(tab.id, { type: 'WBQR_SCREENSHOT_RESULTS', payload });
  }
});

/* ---------------------------- 快捷键 ---------------------------- */

ext.commands.onCommand.addListener(async (command) => {
  if (command !== 'scan-page') return;
  const tabs = await ext.tabs.query({ active: true, currentWindow: true });
  const tab = tabs && tabs[0];
  if (!tab || !tab.id) return;
  const ready = await ensureContent(tab.id);
  if (!ready) return;
  await tellContent(tab.id, { type: 'WBQR_SCAN_AND_SHOW' });
});
