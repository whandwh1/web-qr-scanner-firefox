#!/usr/bin/env bash
# 把签名版 xpi 上传到 v1.0.0 发行版，并移除未签名的那份
# 注意：所有临时 json 都放在 dist/ 下（相对路径），避免 MSYS 的 /tmp 与 Windows 程序解析不一致
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

OWNER=whandwh1
REPO=web-qr-scanner-firefox
TAG=v1.0.0
PROXY="${GHZH_PROXY:-http://127.0.0.1:7890}"
XPI="dist/web-qr-scanner-firefox-1.0.0-signed.xpi"
TMP_REL="dist/_rel.json"
TMP_ASSETS="dist/_assets.json"

TOKEN=$(printf "protocol=https\nhost=github.com\n\n" | GIT_TERMINAL_PROMPT=0 git credential fill 2>/dev/null | sed -n 's/^password=//p')
[ -n "$TOKEN" ] || { echo "未取到 token"; exit 1; }
[ -f "$XPI" ] || { echo "找不到 $XPI"; exit 1; }

echo "== 查发行版 =="
curl -sS -m 30 -x "$PROXY" -H "Authorization: token $TOKEN" \
  "https://api.github.com/repos/$OWNER/$REPO/releases/tags/$TAG" -o "$TMP_REL" -w "HTTP %{http_code}\n"
REL_ID=$(grep -oE '"id": *[0-9]+' "$TMP_REL" | head -1 | grep -oE '[0-9]+')
[ -n "$REL_ID" ] || { echo "未拿到 release id"; head -c 300 "$TMP_REL"; exit 1; }
echo "release id: $REL_ID"

echo "== 列出已有附件 =="
curl -sS -m 30 -x "$PROXY" -H "Authorization: token $TOKEN" \
  "https://api.github.com/repos/$OWNER/$REPO/releases/$REL_ID/assets" -o "$TMP_ASSETS" -w "HTTP %{http_code}\n"
node -e '
const a = require("./dist/_assets.json");
for (const x of a) console.log("  " + x.id + "  " + x.name + "  " + x.size);
'

echo "== 删除未签名附件 =="
node -e '
const a = require("./dist/_assets.json");
for (const x of a) if (!/signed/.test(x.name)) console.log(x.id + " " + x.name);
' > dist/_del.txt
while read -r id name; do
  [ -z "${id:-}" ] && continue
  code=$(curl -sS -o /dev/null -w "%{http_code}" -m 30 -x "$PROXY" -X DELETE \
    -H "Authorization: token $TOKEN" \
    "https://api.github.com/repos/$OWNER/$REPO/releases/assets/$id")
  echo "  delete $name -> HTTP $code"
done < dist/_del.txt

echo "== 上传签名版 =="
NAME=$(basename "$XPI")
code=$(curl -sS -o "dist/_asset.json" -w "%{http_code}" -m 180 -x "$PROXY" \
  -X POST -H "Authorization: token $TOKEN" \
  -H "Content-Type: application/x-xpinstall" \
  --data-binary @"$XPI" \
  "https://uploads.github.com/repos/$OWNER/$REPO/releases/$REL_ID/assets?name=$NAME")
echo "  upload $NAME -> HTTP $code"
node -e '
try {
  const a = require("./dist/_asset.json");
  console.log("  " + a.name + "  " + a.size + " bytes");
  console.log("  " + a.browser_download_url);
} catch (e) { console.log("  解析响应失败"); }
'

echo "== 更新发行说明 =="
BODY='{"body":"首个 Firefox / Zen 版本，已通过 AMO 自签名（unlisted）。\n\n右键菜单（原生第一层）：\n- 扫描此图片中的二维码\n- 扫描本页所有二维码\n- 截屏识别可见区域二维码\n\n快捷键 Alt+Shift+Q，纯本地 jsQR 解码，不联网。\n\n安装：下载 web-qr-scanner-firefox-1.0.0-signed.xpi，在 about:addons → 齿轮 → 从文件安装附加组件。已签名，重启浏览器后依然保留。"}'
code=$(curl -sS -o /dev/null -w "%{http_code}" -m 30 -x "$PROXY" -X PATCH \
  -H "Authorization: token $TOKEN" -H "Accept: application/vnd.github+json" \
  "https://api.github.com/repos/$OWNER/$REPO/releases/$REL_ID" -d "$BODY")
echo "  patch release -> HTTP $code"

rm -f "$TMP_REL" "$TMP_ASSETS" dist/_del.txt dist/_asset.json
