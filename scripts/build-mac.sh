#!/usr/bin/env bash
# macOS 打包入口：构建 release 应用、按需签名并生成 DMG。
# 不安装到 /Applications，也不修改默认打开方式等系统设置。
# 首次运行会自动创建专用签名钥匙串与本地代码签名证书，避免每次重新打包后
# 录屏权限失效；不想自动创建时可用 FEDITOR_SIGN_IDENTITY 指定已有证书。
set -euo pipefail

cd "$(dirname "$0")/.."

export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/Library/pnpm:$PATH"

BRAND="fEditor"
SIGN_CN="fEditor Local Signing"
# 注意：不要放在 ~/Library/Keychains 下，codesign 读取那里自建钥匙串的私钥会
# 报 errSecInternalComponent；放在应用自己的目录里可以正常非交互签名。
SIGN_KC="$HOME/Library/Application Support/fEditor/signing.keychain-db"
SIGN_PASS_FILE="$HOME/Library/Application Support/fEditor/signing-keychain.pass"
# 必须用系统 LibreSSL：Homebrew 的 OpenSSL 3 默认生成 PKCS#8 私钥，
# security import 只认传统的 RSA PRIVATE KEY 格式
OPENSSL_BIN="/usr/bin/openssl"
[ -x "$OPENSSL_BIN" ] || OPENSSL_BIN="openssl"
VERSION="$(python3 -c 'import json; print(json.load(open("src-tauri/tauri.conf.json"))["version"])')"
APP="src-tauri/target/release/bundle/macos/${BRAND}.app"
OUT="dist-build"
DMG="${OUT}/${BRAND}-${VERSION}.dmg"

WORK="$(mktemp -d)"
trap 'case "$WORK" in ""|/) ;; *) rm -rf -- "$WORK" ;; esac' EXIT

# 钥匙串密码只在首次创建时随机生成并保存，用于免交互解锁签名钥匙串
signing_pass() {
  if [ -f "$SIGN_PASS_FILE" ]; then
    cat "$SIGN_PASS_FILE"
    return 0
  fi
  local pass
  pass="$("$OPENSSL_BIN" rand -hex 32)" || return 1
  mkdir -p "$(dirname "$SIGN_PASS_FILE")" || return 1
  (umask 077 && printf '%s' "$pass" > "$SIGN_PASS_FILE") || return 1
  printf '%s' "$pass"
}

find_identity() {
  security find-identity -v -p codesigning "$SIGN_KC" 2>/dev/null |
    awk -F'"' -v pat="fEditor" 'index($2, pat) { print $2; exit }'
}

# 创建/解锁专用签名钥匙串。用独立钥匙串是为了绕开登录钥匙串的访问控制，
# 让 codesign 能非交互使用私钥；证书本身的信任记录仍然是用户级的。
prepare_signing_keychain() {
  local pass dir old
  pass="$(signing_pass)" || return 1

  if [ ! -f "$SIGN_KC" ]; then
    echo "      创建专用签名钥匙串：${SIGN_KC}"
    security create-keychain -p "$pass" "$SIGN_KC" >/dev/null || return 1
    # 新钥匙串默认是锁定的，不先解锁，import 会弹 GUI 密码框
    security unlock-keychain -p "$pass" "$SIGN_KC" >/dev/null || return 1

    dir="$WORK/cert"
    mkdir -p "$dir"
    cat > "$dir/openssl.cnf" <<'CNF'
[req]
distinguished_name = dn
x509_extensions = v3
prompt = no
[dn]
CN = fEditor Local Signing
[v3]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
CNF
    # 传统 RSA 私钥格式（BEGIN RSA PRIVATE KEY），security import 只认这种
    if ! "$OPENSSL_BIN" genrsa -out "$dir/key.pem" 2048 2>/dev/null ||
      ! "$OPENSSL_BIN" req -x509 -new -key "$dir/key.pem" -sha256 -days 3650 \
        -config "$dir/openssl.cnf" -out "$dir/cert.pem" 2>/dev/null; then
      echo "      生成证书失败：请确认系统 openssl 可用" >&2
      return 1
    fi
    # -A 允许任意程序使用私钥，配合分区列表保证 codesign 免弹窗
    if ! security import "$dir/key.pem" -k "$SIGN_KC" -f openssl -t priv -A >/dev/null; then
      echo "      导入私钥失败" >&2
      return 1
    fi
    if ! security import "$dir/cert.pem" -k "$SIGN_KC" -f pemseq -t cert -A >/dev/null; then
      echo "      导入证书失败" >&2
      return 1
    fi
    if ! security set-key-partition-list -S apple-tool:,apple: -s \
      -k "$pass" "$SIGN_KC" >/dev/null 2>&1; then
      echo "      设置私钥访问权限失败" >&2
      return 1
    fi
    if ! security add-trusted-cert -r trustRoot -p codeSign -k "$SIGN_KC" \
      "$dir/cert.pem" >/dev/null; then
      echo "      设置证书信任失败" >&2
      return 1
    fi
  fi

  security unlock-keychain -p "$pass" "$SIGN_KC" >/dev/null || return 1

  # codesign 按名称查找身份时需要钥匙串在用户的搜索列表里
  if ! security list-keychains -d user | grep -qF "$SIGN_KC"; then
    old="$(security list-keychains -d user 2>/dev/null | tr -d '"')" || old=""
    # shellcheck disable=SC2086
    security list-keychains -d user -s "$SIGN_KC" $old >/dev/null || return 1
  fi

  # 信任记录可能被系统重置：身份失效时对已有证书补一次信任设置
  if [ -z "$(find_identity)" ] &&
    security find-certificate -c "$SIGN_CN" "$SIGN_KC" >/dev/null 2>&1; then
    mkdir -p "$WORK/cert"
    security find-certificate -c "$SIGN_CN" -p "$SIGN_KC" > "$WORK/cert/existing.pem" || return 1
    security add-trusted-cert -r trustRoot -p codeSign -k "$SIGN_KC" \
      "$WORK/cert/existing.pem" >/dev/null || return 1
  fi
  return 0
}

echo "[1/4] 构建 release 应用 ..."
pnpm tauri build --bundles app

if [ ! -d "$APP" ]; then
  echo "未找到构建产物：$APP" >&2
  exit 1
fi

# 稳定签名：ad-hoc 签名的 TCC 授权按 cdhash 记录，每次重新打包都会让
# 屏幕录制权限失效并重新弹窗；固定证书后授权才能跨构建保留。
SIGN_IDENTITY="${FEDITOR_SIGN_IDENTITY:-}"
if [ -z "$SIGN_IDENTITY" ]; then
  echo "[2/4] 准备本地签名证书 ..."
  if prepare_signing_keychain; then
    SIGN_IDENTITY="$(find_identity)"
  fi
fi

if [ -n "$SIGN_IDENTITY" ]; then
  echo "[2/4] 使用证书签名：${SIGN_IDENTITY}"
  if ! codesign --force --deep --sign "$SIGN_IDENTITY" "$APP"; then
    echo "签名失败：请用 FEDITOR_SIGN_IDENTITY 指定其他证书后重试。" >&2
    exit 1
  fi
  codesign --verify --deep --strict "$APP"
  echo "      签名校验通过"
else
  echo "[2/4] 自动准备签名证书失败，继续使用 ad-hoc 签名"
  echo "      注意：每次重新打包后 macOS 会重新询问录屏权限。"
  echo "      可手动在「钥匙串访问 → 证书助理 → 创建证书」创建"
  echo "      名为 ${SIGN_CN} 的「代码签名」自签名证书后重试。"
fi

echo "[3/4] 生成安装说明 ..."
mkdir -p "$OUT"
README="${OUT}/安装说明.txt"
cat > "$README" <<'DOC'
fEditor macOS 安装说明
======================

一、安装
  1. 打开 DMG 安装包。
  2. 把 fEditor.app 拖到旁边的 Applications 文件夹（或「应用程序」目录）。

二、首次打开（重要）
  本应用没有 Apple 开发者证书，也没有经过 Apple 公证，macOS 会提示
  「无法验证开发者」或「已损坏」。这是正常的，任选一种方式放行：

  方式一：右键 fEditor.app →「打开」→ 在弹窗里再点「打开」
  方式二：打开「系统设置 → 隐私与安全性」，在页面下方找到 fEditor，
          点「仍要打开」，再输入管理员密码
  方式三：打开「终端」，执行：
          xattr -dr com.apple.quarantine /Applications/fEditor.app
          然后正常双击 app

  放行只需要做一次，之后可以像普通应用一样双击启动。

三、屏幕录制权限（区域截图功能需要）
  1. 第一次使用「工具 → 区域截图」时，系统会请求录屏权限，请选择允许。
  2. 允许后请退出 fEditor（Cmd+Q）再重新打开，权限才会生效。
  3. 如果误点了拒绝，可到「系统设置 → 隐私与安全性 → 录屏与系统录音」
     里打开 fEditor 的开关。
  4. 不授权也可以正常使用 fEditor 的其他功能，只是无法截图；
     从「工具 → 区域截图」触发时会弹出授权提示，不会影响编辑、预览等操作。
  5. 如果系统设置里 fEditor 的开关已经是打开状态，截图时仍然弹窗：
     这是旧版本签名留下的授权记录，开关无法直接复用到新版本。
     请在「录屏与系统录音」列表里选中 fEditor，点列表下方的「−」删除，
     然后用本应用重新触发截图，按系统提示允许，最后退出并重开 fEditor。

四、更新版本
  下载新的 DMG 后，把 fEditor.app 覆盖到 Applications 即可。
  由于没有正式签名，更新后可能需要按「二」再放行一次；
  录屏权限也可能需要重新确认一次。

五、其他说明
  - 本安装包为个人/内部使用构建，未经 Apple 公证。
  - 首次启动后建议在「系统设置 → 隐私与安全性」确认 fEditor 的各项权限。
DOC

# 把架构信息写在说明末尾，避免说明与实际构建不匹配
case "$(uname -m)" in
  arm64) ARCH_DESC="Apple 芯片（arm64）" ;;
  x86_64) ARCH_DESC="Intel（x86_64）" ;;
  *) ARCH_DESC="$(uname -m)" ;;
esac
printf '\n当前安装包架构：%s\n' "$ARCH_DESC" >> "$README"

echo "[4/4] 生成 DMG ..."
STAGE="$WORK/dmg"
mkdir -p "$STAGE"
ditto "$APP" "${STAGE}/${BRAND}.app"
ln -s /Applications "${STAGE}/Applications"
cp "$README" "${STAGE}/安装说明.txt"
# -ov 已表示覆盖，这里不再先 rm：部分环境的 rm 包装器对不存在的文件会返回非零，
# 在 set -e 下会让脚本在打印「生成 DMG」后静默退出
hdiutil create -volname "$BRAND" -srcfolder "$STAGE" -ov -format UDZO -quiet "$DMG"

echo
echo "完成：$DMG"
echo "说明：$README"
