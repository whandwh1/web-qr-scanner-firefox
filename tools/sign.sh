#!/usr/bin/env bash
# 用 AMO 的 JWT 凭据做 unlisted 自签名，产物落在 dist/。
#
# 凭据来源（按优先级）：
#   1. 环境变量 AMO_JWT_ISSUER / AMO_JWT_SECRET
#   2. $AMO_ENV_FILE，默认 ~/.workbuddy/.secrets/amo.env
#
# issuer 在这里拿：https://addons.mozilla.org/developers/addon/api/key/
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="${AMO_ENV_FILE:-$HOME/.workbuddy/.secrets/amo.env}"

if [ -z "${AMO_JWT_ISSUER:-}" ] && [ -f "$ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
fi

if [ -z "${AMO_JWT_ISSUER:-}" ] || [ -z "${AMO_JWT_SECRET:-}" ]; then
  cat >&2 <<'MSG'
缺少凭据。需要两个值：
  AMO_JWT_ISSUER  形如 user:1234567:123
  AMO_JWT_SECRET  64 位十六进制
在 https://addons.mozilla.org/developers/addon/api/key/ 生成后，写进
  ~/.workbuddy/.secrets/amo.env
或直接 export 成环境变量。
MSG
  exit 2
fi

# 只打印长度和前后各 3 位，别把凭据打到日志里
mask() { printf '%s…%s(%d)' "${1:0:3}" "${1: -3}" "${#1}"; }
echo "issuer : $(mask "$AMO_JWT_ISSUER")"
echo "secret : $(mask "$AMO_JWT_SECRET")"

cd "$ROOT"

WEB_EXT_API_KEY="$AMO_JWT_ISSUER" \
WEB_EXT_API_SECRET="$AMO_JWT_SECRET" \
npx --yes web-ext@8 sign \
  --channel unlisted \
  --artifacts-dir dist \
  --ignore-files "dist/**" "tools/**" "demo/**" "package.json" "package-lock.json" "README.md" ".gitattributes" ".gitignore" "node_modules/**"

echo
echo "签名产物："
ls -1 dist/*.xpi 2>/dev/null || true
