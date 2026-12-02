#!/usr/bin/env bash
# 为 whandwh1/web-qr-scanner-firefox 建 v1.0.0 发行版并附上 xpi（token 取自本机 git 凭据，不落盘）
set -euo pipefail

OWNER=whandwh1
REPO=web-qr-scanner-firefox
TAG=v1.0.0
XPI="D:/web-qr-scanner-firefox/dist/web-qr-scanner-firefox-1.0.0.xpi"
PROXY=http://127.0.0.1:7890

TOKEN=$(printf "protocol=https\nhost=github.com\n\n" | GIT_TERMINAL_PROMPT=0 git credential fill 2>/dev/null | sed -n 's/^password=//p')
[ -n "$TOKEN" ] || { echo "未取到 token"; exit 1; }
[ -f "$XPI" ] || { echo "找不到 $XPI"; exit 1; }

BODY=$(cat <<'JSON'
{
  "tag_name": "v1.0.0",
  "target_commitish": "main",
  "name": "v1.0.0 · Firefox / Zen 扩展",
  "body": "首个 Firefox / Zen 版本。\n\n右键菜单（原生第一层）：\n- 扫描此图片中的二维码\n- 扫描本页所有二维码\n- 截屏识别可见区域二维码\n\n快捷键 Alt+Shift+Q。纯本地 jsQR 解码，不联网。\n\n安装：about:debugging#/runtime/this-firefox → 临时载入附加组件 → 选本 xpi。重启后失效；要持久安装需自行签名（见 README）。",
  "draft": false,
  "prerelease": false
}
JSON
)

echo "== 建发行版 =="
CODE=$(curl -sS -o /tmp/rel2.json -w "%{http_code}" -m 30 -x "$PROXY" \
  -X POST -H "Authorization: token $TOKEN" -H "Accept: application/vnd.github+json" \
  "https://api.github.com/repos/$OWNER/$REPO/releases" -d "$BODY")
echo "HTTP $CODE"
REL_ID=$(grep -oE '"id": *[0-9]+' /tmp/rel2.json | head -1 | grep -oE '[0-9]+')
[ -n "${REL_ID:-}" ] || { head -c 300 /tmp/rel2.json; exit 1; }
echo "release id: $REL_ID"

echo "== 上传 xpi =="
NAME=$(basename "$XPI")
CODE=$(curl -sS -o /tmp/asset2.json -w "%{http_code}" -m 180 -x "$PROXY" \
  -X POST -H "Authorization: token $TOKEN" \
  -H "Content-Type: application/x-xpinstall" \
  --data-binary @"$XPI" \
  "https://uploads.github.com/repos/$OWNER/$REPO/releases/$REL_ID/assets?name=$NAME")
echo "HTTP $CODE"
grep -oE '"(name|size|browser_download_url)": *("[^"]*"|[0-9]+)' /tmp/asset2.json | head -4
