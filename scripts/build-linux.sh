#!/usr/bin/env bash
# 在 Linux 上打包（AppImage / DEB / RPM）：前端构建 + Rust release + Tauri bundle。
#   bash scripts/build-linux.sh [bundles]
# 默认打 appimage,deb,rpm；可传参数只打某几种，例如：bash scripts/build-linux.sh appimage,deb
# 需要 Ubuntu 22.04 或相近 glibc 环境的 Linux 机器（保证 AppImage 兼容主流发行版）。
set -euo pipefail
cd "$(dirname "$0")/.."

BUNDLES="${1:-appimage,deb,rpm}"
if [ -f .local/oauth.env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.local/oauth.env
  set +a
  echo "一键登录：已读取 .local/oauth.env"
fi

[ -d node_modules ] || npm ci
node node_modules/typescript/bin/tsc --noEmit
node node_modules/vite/bin/vite.js build

# 没配置更新包签名私钥时关掉 createUpdaterArtifacts，避免 tauri build 因缺私钥中止
EXTRA_ARGS=()
if [ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then
  EXTRA_ARGS+=(--config '{"bundle":{"createUpdaterArtifacts":false}}')
fi

# AppImage 在容器/CI 环境下（无 FUSE / 新版 binutils）需要开启这两个环境变量，避免 linuxdeploy 报错
export NO_STRIP="${NO_STRIP:-true}"
export APPIMAGE_EXTRACT_AND_RUN="${APPIMAGE_EXTRACT_AND_RUN:-1}"
node node_modules/@tauri-apps/cli/tauri.js build --bundles "$BUNDLES" "${EXTRA_ARGS[@]}"

VER=$(node -p "require('./src-tauri/tauri.conf.json').version")
TARGET_DIR="${CARGO_TARGET_DIR:-src-tauri/target}"
BUNDLE_DIR="$TARGET_DIR/release/bundle"
OUT_DIR="$BUNDLE_DIR/linux-dist"
rm -rf "$OUT_DIR" && mkdir -p "$OUT_DIR"

shopt -s nullglob
for f in "$BUNDLE_DIR"/appimage/*.AppImage; do
  arch="${f##*_}"
  cp "$f" "$OUT_DIR/KojooMail_${VER}_${arch}"
done
for f in "$BUNDLE_DIR"/deb/*.deb; do
  arch="${f##*_}"
  cp "$f" "$OUT_DIR/KojooMail_${VER}_${arch}"
done
for f in "$BUNDLE_DIR"/rpm/*.rpm; do
  base="$(basename "$f")"
  # Kojoo Mail-0.3.6-1.x86_64.rpm -> KojooMail_0.3.6_x86_64.rpm
  arch="${base%.rpm}"
  arch="${arch##*.}"
  cp "$f" "$OUT_DIR/KojooMail_${VER}_${arch}.rpm"
done
shopt -u nullglob

echo "Linux 产物目录：$OUT_DIR"
ls -la "$OUT_DIR"
