#!/usr/bin/env bash
# macOS 打包入口：构建 release 应用、按需签名并生成 DMG。
# 不安装到 /Applications，也不修改默认打开方式等系统设置。
set -euo pipefail

cd "$(dirname "$0")/.."

export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/Library/pnpm:$PATH"

BRAND="fEditor"
VERSION="$(python3 -c 'import json; print(json.load(open("src-tauri/tauri.conf.json"))["version"])')"
APP="src-tauri/target/release/bundle/macos/${BRAND}.app"
OUT="dist-build"
DMG="${OUT}/${BRAND}-${VERSION}.dmg"

echo "[1/3] 构建 release 应用 ..."
pnpm tauri build --bundles app

if [ ! -d "$APP" ]; then
  echo "未找到构建产物：$APP" >&2
  exit 1
fi

# 稳定签名：ad-hoc 签名的 TCC 授权按 cdhash 记录，每次重新打包都会让
# 屏幕录制权限失效并重新弹窗；换成固定证书后授权才能跨构建保留。
SIGN_IDENTITY="${FEDITOR_SIGN_IDENTITY:-}"
if [ -z "$SIGN_IDENTITY" ]; then
  SIGN_IDENTITY="$(security find-identity -v -p codesigning 2>/dev/null |
    awk -F'"' '/fEditor/ { print $2; exit }')"
fi

if [ -n "$SIGN_IDENTITY" ]; then
  echo "[2/3] 使用证书签名：${SIGN_IDENTITY}"
  if ! codesign --force --deep --sign "$SIGN_IDENTITY" "$APP"; then
    echo "签名失败：请确认证书有效，或用 FEDITOR_SIGN_IDENTITY 指定其他证书。" >&2
    exit 1
  fi
  codesign --verify --deep --strict "$APP"
  echo "      签名校验通过"
else
  echo "[2/3] 未找到 fEditor 代码签名证书，继续使用 ad-hoc 签名"
  echo "      注意：每次重新打包后 macOS 会重新询问录屏权限。"
  echo "      可在「钥匙串访问 → 证书助理 → 创建证书」创建一个"
  echo "      名为 fEditor Local Signing 的「代码签名」自签名证书，"
  echo "      之后的构建会自动用它签名。"
fi

echo "[3/3] 生成 DMG ..."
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
