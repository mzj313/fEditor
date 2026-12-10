#!/usr/bin/env bash
# macOS 右键「打开方式」注册：让 Launch Services 重新扫描 fEditor.app，
# 使其出现在已声明文件类型的「打开方式」菜单里。
#
# 用法：
#   scripts/register-context-menu.command                        自动查找 app
#   scripts/register-context-menu.command /Applications/fEditor.app
#   scripts/register-context-menu.command --remove [app路径]     从 Launch Services 注销
#
# 说明：macOS 不允许脚本往右键菜单添加自定义「用 fEditor 打开」顶层项；
# 文件通过「打开方式」出现，文件夹右键项需要 Finder Sync 扩展，不在本脚本范围。
set -euo pipefail

LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
if [ ! -x "$LSREGISTER" ]; then
  LSREGISTER="$(command -v lsregister || true)"
fi
if [ -z "$LSREGISTER" ] || [ ! -x "$LSREGISTER" ]; then
  echo "[ERROR] 找不到 lsregister，无法注册 Launch Services。" >&2
  exit 1
fi

REMOVE=0
APP=""
for arg in "$@"; do
  case "$arg" in
    --remove|-r)
      REMOVE=1
      ;;
    -h|--help)
      echo "用法："
      echo "  scripts/register-context-menu.command                       自动查找 app"
      echo "  scripts/register-context-menu.command /Applications/fEditor.app"
      echo "  scripts/register-context-menu.command --remove [app路径]    从 Launch Services 注销"
      exit 0
      ;;
    -*)
      echo "[ERROR] 未知参数：$arg" >&2
      exit 1
      ;;
    *)
      APP="$arg"
      ;;
  esac
done

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ -z "$APP" ]; then
  if [ -d "/Applications/fEditor.app" ]; then
    APP="/Applications/fEditor.app"
  elif [ -d "$ROOT/src-tauri/target/release/bundle/macos/fEditor.app" ]; then
    APP="$ROOT/src-tauri/target/release/bundle/macos/fEditor.app"
  else
    echo "[ERROR] 未找到 fEditor.app。" >&2
    echo "请先运行 scripts/build-mac.sh 并安装到 /Applications，" >&2
    echo "或把 app 路径作为参数传入。" >&2
    exit 1
  fi
fi

if [ ! -d "$APP" ]; then
  echo "[ERROR] 路径不是 app bundle：$APP" >&2
  exit 1
fi
APP="$(cd "$(dirname "$APP")" && pwd)/$(basename "$APP")"

if [ ! -f "$APP/Contents/Info.plist" ]; then
  echo "[ERROR] 缺少 Contents/Info.plist，不是有效的 macOS 应用：$APP" >&2
  exit 1
fi

if [ "$REMOVE" = "1" ]; then
  "$LSREGISTER" -u "$APP" >/dev/null 2>&1 || true
  echo "已从 Launch Services 注销：$APP"
  echo "注意：app 文件仍在原位置时，下次启动会被系统重新注册；"
  echo "      要彻底移除请删除 app，或在「打开方式」里改回其他应用。"
  exit 0
fi

# 更新修改时间并强制重新扫描，让系统读取最新的 Info.plist 文件关联声明
touch "$APP"
"$LSREGISTER" -f "$APP" >/dev/null 2>&1 || "$LSREGISTER" -f "$APP"

case "$APP" in
  /Applications/*) ;;
  *)
    echo "[提示] 当前 app 不在 /Applications，文件关联可能不稳定；"
    echo "       建议先拖到 /Applications 再运行本脚本。"
    ;;
esac

if ! /usr/libexec/PlistBuddy -c "Print :CFBundleDocumentTypes" "$APP/Contents/Info.plist" >/dev/null 2>&1; then
  echo "[WARN] 该 app 的 Info.plist 没有 CFBundleDocumentTypes 声明。"
  echo "       请确认打包时已配置 bundle.fileAssociations，并重新构建。" >&2
fi

echo "已注册：$APP"
echo
echo "验证方法："
echo "  1. Finder 里右键一个 .md / .txt / .pdf 等文件 →「打开方式」，应能看到 fEditor"
echo "  2. 若没出现：执行 killall Finder，或重启系统后再试"
echo
echo "说明："
echo "  - 「打开方式」按文件类型列出应用，类型由 app 的 Info.plist 声明"
echo "  - 只出现在菜单里，不会自动抢占默认打开方式"
echo "  - 重新打包或移动 app 后，再运行一次本脚本刷新缓存"
echo "  - 首次启动若被 Gatekeeper 拦截，右键 app → 打开 一次即可"
echo "  - 文件夹右键的「用 fEditor 打开」需要 Finder Sync 扩展，macOS 不支持脚本注册"
