/*!
 * qr-core.js — 二维码解码核心（content script / popup / service worker 共用）
 * 依赖：lib/jsQR.js（全局 jsQR）
 * 暴露：globalThis.QRCore
 */
(function (root) {
  'use strict';
  if (!root || root.QRCore) return;

  var DEFAULT_MAX_SIDE = 1200; // 解码前最大边，过大图像先降采样
  var MIN_SIDE = 48;           // 小于此边长的图直接放弃

  /* ------------------------- 基础工具 ------------------------- */

  function isWorkerScope() {
    return typeof document === 'undefined' || typeof document.createElement !== 'function';
  }

  function createCanvas(w, h) {
    if (!isWorkerScope()) {
      var c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      return c;
    }
    return new OffscreenCanvas(w, h);
  }

  function get2d(canvas) {
    var ctx = null;
    try {
      ctx = canvas.getContext('2d', { willReadFrequently: true });
    } catch (e) {
      ctx = null;
    }
    if (!ctx) {
      try {
        ctx = canvas.getContext('2d');
      } catch (e) {
        ctx = null;
      }
    }
    return ctx;
  }

  function readPixels(canvas) {
    var ctx = get2d(canvas);
    if (!ctx) return null;
    try {
      return ctx.getImageData(0, 0, canvas.width, canvas.height);
    } catch (e) {
      var err = new Error('CANVAS_TAINTED');
      err.code = 'TAINTED';
      throw err;
    }
  }

  /** 纯像素解码（可脱离 DOM 单测） */
  function decodeImageData(data, width, height) {
    if (!data || !width || !height || typeof jsQR !== 'function') return null;
    try {
      var res = jsQR(data, width, height, { inversionAttempts: 'attemptBoth' });
      return res && res.data ? String(res.data) : null;
    } catch (e) {
      return null;
    }
  }

  /** 把一个 ImageBitmap / HTMLImageElement / canvas 画到目标尺寸的画布 */
  function sourceToCanvas(source, maxSide) {
    if (!source) return null;
    var w0 = source.naturalWidth || source.videoWidth || source.width || 0;
    var h0 = source.naturalHeight || source.videoHeight || source.height || 0;
    if (!w0 || !h0) return null;
    var limit = maxSide || DEFAULT_MAX_SIDE;
    var ratio = Math.min(1, limit / Math.max(w0, h0));
    var w = Math.max(1, Math.round(w0 * ratio));
    var h = Math.max(1, Math.round(h0 * ratio));
    var canvas = createCanvas(w, h);
    var ctx = get2d(canvas);
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(source, 0, 0, w, h);
    return canvas;
  }

  function scaleCanvas(src, ratio) {
    if (!src || !(ratio > 0)) return null;
    var w = Math.max(1, Math.round(src.width * ratio));
    var h = Math.max(1, Math.round(src.height * ratio));
    var canvas = createCanvas(w, h);
    var ctx = get2d(canvas);
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(src, 0, 0, w, h);
    return canvas;
  }

  /* ------------------------- 解码入口 ------------------------- */

  /** 解码 canvas；失败自动尝试放大（小图/低清二维码） */
  function decodeCanvas(canvas, opts) {
    if (!canvas || !canvas.width || !canvas.height) return null;
    var o = opts || {};
    var maxSide = o.maxSide || DEFAULT_MAX_SIDE;
    var src = canvas;

    var longSide = Math.max(canvas.width, canvas.height);
    if (longSide > maxSide) {
      src = scaleCanvas(canvas, maxSide / longSide);
      if (!src) return null;
    }
    if (Math.min(src.width, src.height) < MIN_SIDE) return null;

    var pixels = readPixels(src);
    if (!pixels) return null;
    var text = decodeImageData(pixels.data, src.width, src.height);
    if (text) return text;

    // 小图放大 2~3 倍重试，显著提升网页小图标二维码的识别率
    var long = Math.max(src.width, src.height);
    if (long < 800) {
      var up = scaleCanvas(src, Math.min(3, 1000 / long));
      if (up && (up.width !== src.width || up.height !== src.height)) {
        var px2 = readPixels(up);
        if (px2) {
          text = decodeImageData(px2.data, up.width, up.height);
          if (text) return text;
        }
      }
    }
    return null;
  }

  /** 分块扫描：一张大图里可能有多个/很小的二维码（截图场景） */
  function decodeCanvasTiled(canvas, grid) {
    if (!canvas) return null;
    var n = Math.max(2, Math.min(4, grid || 2));
    var tileW = Math.ceil(canvas.width / n);
    var tileH = Math.ceil(canvas.height / n);
    var overlap = 0.3;
    for (var gy = 0; gy < n; gy++) {
      for (var gx = 0; gx < n; gx++) {
        var sx = Math.max(0, Math.floor(gx * tileW - tileW * overlap));
        var sy = Math.max(0, Math.floor(gy * tileH - tileH * overlap));
        var sw = Math.min(canvas.width - sx, Math.ceil(tileW * (1 + overlap * 2)));
        var sh = Math.min(canvas.height - sy, Math.ceil(tileH * (1 + overlap * 2)));
        if (sw < 80 || sh < 80) continue;

        var tile = createCanvas(sw, sh);
        var ctx = get2d(tile);
        if (!ctx) continue;
        ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);

        var pixels;
        try {
          pixels = readPixels(tile);
        } catch (e) {
          continue;
        }
        if (!pixels) continue;
        var text = decodeImageData(pixels.data, sw, sh);
        if (text) return text;
      }
    }
    return null;
  }

  function loadImageElement(src) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.decoding = 'sync';
      img.onload = function () {
        resolve(img);
      };
      img.onerror = function () {
        reject(new Error('IMAGE_LOAD_FAILED'));
      };
      img.src = src;
    });
  }

  /** dataURL / blob URL → 文本 */
  function decodeDataURL(dataURL, opts) {
    if (!dataURL) return Promise.resolve(null);
    return fetch(dataURL)
      .then(function (res) {
        return res.blob();
      })
      .then(function (blob) {
        return decodeBlob(blob, opts);
      })
      .catch(function () {
        // SW 环境无 Image 时兜底
        if (typeof createImageBitmap !== 'function') return null;
        return null;
      });
  }

  /** Blob → 文本 */
  function decodeBlob(blob, opts) {
    var o = opts || {};
    if (typeof createImageBitmap === 'function') {
      return createImageBitmap(blob)
        .then(function (bmp) {
          var canvas = sourceToCanvas(bmp, o.maxSide || DEFAULT_MAX_SIDE);
          if (bmp.close) {
            try {
              bmp.close();
            } catch (e) {
              /* ignore */
            }
          }
          return canvas ? decodeCanvas(canvas, o) : null;
        })
        .catch(function () {
          return null;
        });
    }
    var url = URL.createObjectURL(blob);
    return loadImageElement(url)
      .then(function (img) {
        var canvas = sourceToCanvas(img, o.maxSide || DEFAULT_MAX_SIDE);
        return canvas ? decodeCanvas(canvas, o) : null;
      })
      .catch(function () {
        return null;
      })
      .then(function (text) {
        URL.revokeObjectURL(url);
        return text;
      });
  }

  /* ------------------------- 内容识别 ------------------------- */

  var PWD_RE = /(?:提取码|访问码|提取密码|访问密码|网盘密码|密码)\s*[:：=＝]?\s*([0-9a-zA-Z]{4})(?![0-9a-zA-Z])/i;
  var URL_PWD_RE = /[?&](?:pwd|password|code)=([0-9a-zA-Z]{4})(?![0-9a-zA-Z])/i;

  function extractPwd(text) {
    if (!text) return null;
    var m = URL_PWD_RE.exec(text);
    if (m) return m[1];
    var m2 = PWD_RE.exec(text);
    return m2 ? m2[1] : null;
  }

  function classify(text) {
    var t = String(text || '').trim();
    if (!t) return 'text';
    if (/pan\.baidu\.com|yun\.baidu\.com|eyun\.baidu\.com/i.test(t)) return 'baidu';
    if (/^https?:\/\//i.test(t) || /^www\.[\w.-]+/i.test(t)) return 'link';
    if (/^[\w.-]+\.(com|cn|net|org|io|me|top|cc|xyz|vip|tv|info|site)\b/i.test(t)) return 'link';
    if (/^[A-Za-z0-9+/=]{16,}$/.test(t)) return 'text';
    return 'text';
  }

  /** 统一结果结构：{ text, kind, pwd, url, source } */
  function enrich(raw, pageText) {
    var text = String(raw == null ? '' : raw).trim();
    var kind = classify(text);
    var pwd = extractPwd(text);
    if (!pwd && pageText) pwd = extractPwd(pageText);

    var url = '';
    if (kind === 'link' || kind === 'baidu') {
      url = /^https?:\/\//i.test(text) ? text : 'https://' + text;
      if (pwd && !URL_PWD_RE.test(url)) {
        url += (url.indexOf('?') >= 0 ? '&' : '?') + 'pwd=' + pwd;
      }
    }
    return { text: text, kind: kind, pwd: pwd || null, url: url, source: '' };
  }

  root.QRCore = {
    version: '1.0.0',
    decodeImageData: decodeImageData,
    decodeCanvas: decodeCanvas,
    decodeCanvasTiled: decodeCanvasTiled,
    decodeDataURL: decodeDataURL,
    decodeBlob: decodeBlob,
    sourceToCanvas: sourceToCanvas,
    scaleCanvas: scaleCanvas,
    readPixels: readPixels,
    createCanvas: createCanvas,
    extractPwd: extractPwd,
    classify: classify,
    enrich: enrich
  };
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this);
