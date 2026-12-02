# 网页二维码扫描器 · Firefox / Zen 版

一键扫描网页里的二维码：识别出链接、百度网盘地址，并**自动补齐提取码**。纯本地解码（jsQR），不联网、不上传任何数据。

这个仓库是 **Firefox / Zen 专用扩展**，和 Chrome 扩展 / 篡改猴脚本分开发布：

| 形态 | 仓库 |
| --- | --- |
| Chrome / Edge 扩展 + 篡改猴脚本 | [whandwh1/web-qr-scanner](https://github.com/whandwh1/web-qr-scanner) |
| **Firefox / Zen 扩展（本仓）** | `web-qr-scanner-firefox` |

做成独立扩展的原因很简单：**篡改猴没法往 Firefox/Zen 的原生右键菜单里加项**（那是 WebExtension `menus` API 的能力），只能在 `Tampermonkey →` 子菜单里点二级菜单。这个扩展把「扫描此图片中的二维码」直接放进右键菜单第一层。

## 安装

### 方式一：临时载入（最快，重启浏览器失效）

1. 地址栏打开 `about:debugging#/runtime/this-firefox`
2. 点 **临时载入附加组件 / Load Temporary Add-on**
3. 选本目录的 `manifest.json`，或 `dist/web-qr-scanner-firefox-1.0.0.xpi`

立即生效，重启 Zen 后要重新载入一次。

### 方式二：持久安装（需要签名）

Firefox / Zen 正式版只装已签名的扩展，两条路：

**A. 直接装已签名的包（省事）**

本仓 release 里已有一份签好的包：

```
https://github.com/whandwh1/web-qr-scanner-firefox/releases/download/v1.0.0/web-qr-scanner-firefox-1.0.0-signed.xpi
```

下载后 `about:addons` → 齿轮 → **从文件安装附加组件** → 选这个 xpi。已签名，重启浏览器后依然保留。

**B. 自己重新签（改了代码之后）**

凭据放在仓库外，脚本不会把密钥写进日志：

```bash
# 1) 在 https://addons.mozilla.org/developers/addon/api/key/ 生成一对凭据
# 2) 写入 ~/.workbuddy/.secrets/amo.env
#    AMO_JWT_ISSUER=user:1234567:123
#    AMO_JWT_SECRET=<64 位十六进制>
bash tools/sign.sh          # 或 npm run sign
```

签名成功的 `.xpi` 在 `dist/`（文件名是 AMO 分配的 ID 前缀）。unlisted 渠道不会公开上架，只有你手里的 xpi 能装。

> **注意：** 一个版本号只能签一次。改完代码要把 `manifest.json` 的 `version` 加一（1.0.0 → 1.0.1），否则 AMO 会拒绝。

> **名称里为什么没有「Firefox」：** AMO 不允许扩展名包含 Mozilla / Firefox 商标（会被拒 `Add-on names cannot contain the Mozilla or Firefox trademarks`），所以清单里的 `name` 是「网页二维码扫描器 · WB QR Scanner」；仓库名和文档照旧写 Firefox / Zen。

**B. 关掉签名校验（仅部分构建有效）**

`about:config` 里把 `xpinstall.signatures.required` 设为 `false`，再拖 `.xpi` 进 `about:addons`。
Firefox 正式版会忽略这个开关，Zen / 开发者版通常有效，自行验证。

## 右键菜单（本版重点）

| 菜单项 | 出现位置 | 作用 |
| --- | --- | --- |
| **扫描此图片中的二维码** | 右键图片 | 只识别这一张（跨域图也能取像素） |
| 扫描本页所有二维码 | 右键页面 / 选区 | 遍历 `<img>`、CSS 背景图、`<canvas>`、`<svg><image>` |
| 截屏识别可见区域二维码 | 右键页面 | 对可见区域截图解码，搞定视频帧、WebGL 画布 |

## 其它用法

- **工具栏图标** → 弹窗自动扫描，列出结果 + 提取码，可设置「打开弹窗时自动扫描」「首条自动复制」
- **快捷键** `Alt+Shift+Q` → 扫描整页（Chrome 版是 `Ctrl+Shift+Q`，Firefox 这个组合容易和系统/浏览器快捷键冲突，所以改了）
- **页内面板**：可拖动、复制单条 / 全部、Esc 关闭

## 与 Chrome 版的实现差异

| 项目 | Chrome | Firefox / Zen |
| --- | --- | --- |
| 后台 | `service_worker` + `importScripts` | `background.scripts` 数组，由 manifest 按序加载 |
| API 命名空间 | `chrome.*`（MV3 支持 Promise） | `browser.*` Promise（代码里用 `browser ?? chrome` 自动选择） |
| 右键菜单 | `contextMenus` 三项 | 同左，另外在 `onStartup` 重建一次（FF 重启后不保证保留） |
| 快捷键 | `Ctrl+Shift+Q` | `Alt+Shift+Q` |
| 消息发送 | 直接 `sendMessage` | 包了一层 `tellContent()`，收不到就当没发生，避免未捕获的 rejection |

## 目录结构

```
web-qr-scanner-firefox/
├── manifest.json        MV3 清单（browser_specific_settings.gecko 必填）
├── background.js        后台：跨域取图、截屏解码、右键菜单、快捷键
├── content.js           页内注入：候选收集 + 解码 + Shadow DOM 浮窗面板
├── popup.html/css/js    工具栏弹窗
├── lib/jsQR.js          jsQR 1.4.0（本地内置，离线可用）
├── lib/qr-core.js       解码核心，三端共用
├── icons/               16/32/48/128 图标
├── demo/index.html      演示页（不打包进 xpi）
├── tools/build-xpi.mjs  打 .xpi（手写 zip + node:zlib，无第三方依赖，可复现）
└── dist/                打包产物（gitignore）
```

## 开发 / 打包

```bash
npm run build     # 生成 dist/web-qr-scanner-firefox-<version>.xpi
npx web-ext lint --source-dir . --ignore-files "dist/**" "tools/**" "demo/**"
```

`build-xpi.mjs` 用固定时间戳（1980-01-01）+ deflate，同样的源码打出来的字节一致，方便对比。

## 已知限制

- jsQR 一张图只返回**一个**二维码；一张图里多个码请逐图右键。
- 跨域 SVG、`<video>` 画面、WebGL `<canvas>` 拿不到像素，请用「截屏识别」。
- `about:`、`chrome://`、扩展商店等内置页面不允许注入脚本。
- 整页扫描默认最多处理 80 张跨域图片，可调 `content.js` 里的 `MAX_REMOTE`。
- `web-ext lint` 会对 `content.js` 里给 Shadow DOM 赋静态模板的那行 `innerHTML` 报 UNSAFE_VAR_ASSIGNMENT；内容是常量、不含任何用户数据，属于误报。

## 许可

MIT
