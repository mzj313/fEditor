#!/usr/bin/env bash
# macOS 打包入口：只构建 release 应用并生成 DMG。
# 不安装到 /Applications，也不修改默认打开方式等系统设置。
set -euo pipefail

cd "$(dirname "$0")/.."

export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/Library/pnpm:$PATH"

BRAND="fEditor"
VERSION="$(python3 -c 'import json; print(json.load(open("src-tauri/tauri.conf.json"))["version"])')"
APP="src-tauri/target/release/bundle/macos/${BRAND}.app"
OUT="dist-build"
DMG="${OUT}/${BRAND}-${VERSION}.dmg"

echo "[1/2] 构建 release 应用 ..."
pnpm tauri build --bundles app

if [ ! -d "$APP" ]; then
  echo "未找到构建产物：$APP" >&2
  exit 1
fi

echo "[2/2] 生成 DMG ..."
mkdir -p "$OUT"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
ditto "$APP" "${STAGE}/${BRAND}.app"
ln -s /Applications "${STAGE}/Applications"
# -ov 已表示覆盖，这里不再先 rm：部分环境的 rm 包装器对不存在的文件会返回非零，
# 在 set -e 下会让脚本在打印「生成 DMG」后静默退出
hdiutil create -volname "$BRAND" -srcfolder "$STAGE" -ov -format UDZO -quiet "$DMG"

echo
echo "完成：$DMG"
