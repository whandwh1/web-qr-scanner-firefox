/*!
 * popup.js — 工具栏弹窗
 */
'use strict';

// Firefox 用 browser.* 的 Promise API，Chrome 用 ext.*
const ext = typeof browser !== 'undefined' ? browser : chrome;

const $ = (sel) => document.querySelector(sel);

const KIND_LABEL = { baidu: '网盘', link: '链接', text: '文本' };
const RESTRICTED = /^(chrome|edge|about|devtools|chrome-extension|view-source|file):/i;

const state = {
  tab: null,
  results: [],
  busy: false,
  settings: { autoScan: true, autoCopy: false }
};

/* ------------------------------- 初始化 ------------------------------- */

(async function init() {
  state.settings = await ext.storage.local.get({ autoScan: true, autoCopy: false });
  $('#autoScan').checked = !!state.settings.autoScan;
  $('#autoCopy').checked = !!state.settings.autoCopy;

  bindEvents();

  const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
  state.tab = tab;

  const url = (tab && tab.url) || '';
  if (!tab) {
    setStatus('未获取到当前标签页', 'warn');
    $('#btnScan').disabled = true;
    $('#btnPanel').disabled = true;
    return;
  }
  if (url && !/^https?:|^file:/i.test(url)) {
    setStatus('当前页面不支持脚本注入（浏览器内置页），请切换到普通网页后重试', 'warn');
    $('#btnScan').disabled = true;
    $('#btnPanel').disabled = true;
    return;
  }

  if (state.settings.autoScan) scanPage(true);
})();

function bindEvents() {
  $('#btnScan').addEventListener('click', () => scanPage(false));
  $('#btnShot').addEventListener('click', () => scanViewport());
  $('#btnPanel').addEventListener('click', openInPage);
  $('#autoCopy').addEventListener('change', (e) => {
    state.settings.autoCopy = e.target.checked;
    ext.storage.local.set({ autoCopy: state.settings.autoCopy });
  });
  $('#autoScan').addEventListener('change', (e) => {
    state.settings.autoScan = e.target.checked;
    ext.storage.local.set({ autoScan: state.settings.autoScan });
  });
}

/* ------------------------------- 交互动作 ------------------------------- */

async function ensureContent(tabId) {
  try {
    const r = await ext.tabs.sendMessage(tabId, { type: 'WBQR_PING' });
    if (r && r.ok) return true;
  } catch (e) {
    /* 未注入 */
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

function setBusy(busy) {
  state.busy = busy;
  ['#btnScan', '#btnShot', '#btnPanel'].forEach((sel) => {
    const el = $(sel);
    if (el) el.disabled = busy;
  });
}

function setStatus(text, tone) {
  const el = $('#status');
  el.textContent = text;
  el.className = 'status' + (tone ? ' ' + tone : '');
}

async function scanPage(silent) {
  if (state.busy || !state.tab) return;
  setBusy(true);
  setStatus(silent ? '自动扫描中…' : '正在扫描页面中的二维码…');

  try {
    const ready = await ensureContent(state.tab.id);
    if (!ready) {
      setStatus('无法注入脚本，请刷新页面后重试（或使用「截屏识别」）', 'warn');
      return;
    }
    const res = await ext.tabs.sendMessage(state.tab.id, { type: 'WBQR_SCAN' });
    if (!res || !res.ok) throw new Error((res && res.error) || '扫描失败');
    applyResults(res.results, res.stats, 'page');
  } catch (e) {
    setStatus('扫描失败：' + (e.message || e), 'err');
  } finally {
    setBusy(false);
  }
}

async function scanViewport() {
  if (state.busy || !state.tab) return;
  setBusy(true);
  setStatus('正在截屏识别…');

  try {
    const dataURL = await ext.tabs.captureVisibleTab(state.tab.windowId, { format: 'png' });
    const res = await ext.runtime.sendMessage({ type: 'WBQR_DECODE_DATAURL', dataURL });
    if (!res || !res.ok) throw new Error((res && res.error) || '解码失败');
    applyResults(res.results, res.stats, 'screenshot');
  } catch (e) {
    setStatus('截屏识别失败：' + (e.message || e), 'err');
  } finally {
    setBusy(false);
  }
}

async function openInPage() {
  if (state.busy || !state.tab) return;
  const ready = await ensureContent(state.tab.id);
  if (!ready) return setStatus('无法注入脚本，请刷新页面后重试', 'warn');

  try {
    if (state.results.length) {
      await ext.tabs.sendMessage(state.tab.id, {
        type: 'WBQR_SHOW_PANEL',
        payload: { results: state.results, stats: null }
      });
    } else {
      await ext.tabs.sendMessage(state.tab.id, { type: 'WBQR_SCAN_AND_SHOW' });
    }
    window.close();
  } catch (e) {
    setStatus('面板打开失败：' + (e.message || e), 'err');
  }
}

/* ------------------------------- 结果处理 ------------------------------- */

function applyResults(list, stats, source) {
  const incoming = Array.isArray(list) ? list : [];
  const seen = new Set(state.results.map((r) => r.text));

  incoming.forEach((r) => {
    if (!r || !r.text || seen.has(r.text)) return;
    seen.add(r.text);
    state.results.push(Object.assign({ source: source || r.source }, r));
  });

  render();

  const ms = stats && typeof stats.ms === 'number' ? stats.ms : null;
  const scanned = stats && stats.scanned != null ? stats.scanned : null;

  if (!state.results.length) {
    setStatus(
      '未发现二维码' + (scanned != null ? `（已检查 ${scanned} 处图像）` : '') + '，可尝试「截屏识别」',
      'warn'
    );
    return;
  }

  setStatus(
    `识别到 ${state.results.length} 个二维码` +
      (scanned != null ? ` · 检查 ${scanned} 处` : '') +
      (ms != null ? ` · 耗时 ${ms}ms` : ''),
    'ok'
  );

  if (state.settings.autoCopy && state.results.length) {
    copyText(state.results[0].url || state.results[0].text).then((ok) => {
      if (ok) setStatus($('#status').textContent + ' · 首条已复制', 'ok');
    });
  }
}

function render() {
  const ul = $('#results');
  ul.textContent = '';

  state.results.forEach((r, idx) => {
    const li = document.createElement('li');
    li.className = 'item';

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
    li.appendChild(row);

    const txt = document.createElement('div');
    txt.className = 'txt';
    txt.textContent = r.text;
    li.appendChild(txt);

    const ops = document.createElement('div');
    ops.className = 'ops';

    const copyBtn = document.createElement('button');
    copyBtn.className = 'mini pri';
    copyBtn.textContent = r.url ? '复制链接' : '复制';
    copyBtn.addEventListener('click', () => {
      copyText(r.url || r.text).then((ok) => {
        copyBtn.textContent = ok ? '已复制' : '复制失败';
        setTimeout(() => {
          copyBtn.textContent = r.url ? '复制链接' : '复制';
        }, 1200);
      });
    });
    ops.appendChild(copyBtn);

    if (r.url) {
      const openBtn = document.createElement('button');
      openBtn.className = 'mini';
      openBtn.textContent = '打开';
      openBtn.addEventListener('click', () => {
        ext.tabs.create({ url: r.url });
      });
      ops.appendChild(openBtn);
    }
    li.appendChild(ops);

    ul.appendChild(li);
  });
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    return false;
  }
}
