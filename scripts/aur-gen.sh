#!/usr/bin/env bash
# 生成 AUR（Arch Linux 用户软件仓库）上 kojoomail-bin 这个包要的两个文件：PKGBUILD 和 .SRCINFO。
#   bash scripts/aur-gen.sh <版本号> <这一版的 .deb 文件> <输出目录>
# 包的做法：直接用 GitHub 发布页上现成的 .deb，解开放到系统目录里，不重新编译。
# .SRCINFO 本该由 Arch 上的 makepkg 生成；这里手写一份（发版在 Windows 上做，没有 makepkg），
# GitHub 上打 Linux 包时会在真 Arch 里用 makepkg 再生成一遍对比（build-linux.yml 的 aur-check），两份不一样就报错。
# 所以：改这里的任何一项（依赖、说明……）PKGBUILD 和 .SRCINFO 两段要一起改
set -euo pipefail
VER="$1"; DEB="$2"; OUT="$3"
[ -s "$DEB" ] || { echo "找不到 $DEB"; exit 1; }
SHA=$(sha256sum "$DEB" | cut -c1-64)
DESC="Multi-account desktop email client with built-in AI (bring your own API key)"
URL="https://github.com/ekoouu/kojoomail"
SRC="kojoomail-${VER}.deb::${URL}/releases/download/v${VER}/KojooMail_${VER}_amd64.deb"
mkdir -p "$OUT"

cat > "$OUT/PKGBUILD" <<EOF
# Maintainer: ekoouu <https://github.com/ekoouu>
pkgname=kojoomail-bin
pkgver=${VER}
pkgrel=1
pkgdesc="${DESC}"
arch=('x86_64')
url="${URL}"
license=('AGPL-3.0-only')
depends=('webkit2gtk-4.1' 'gtk3' 'libayatana-appindicator' 'openssl' 'hicolor-icon-theme')
optdepends=('gnome-keyring: keeps mail passwords in the system keyring (any Secret Service provider works)'
            'kwallet: Secret Service provider on KDE Plasma')
provides=('kojoomail')
conflicts=('kojoomail')
options=('!strip' '!debug')
source=("kojoomail-\${pkgver}.deb::\${url}/releases/download/v\${pkgver}/KojooMail_\${pkgver}_amd64.deb")
sha256sums=('${SHA}')

package() {
  bsdtar -xf "\${srcdir}/data.tar.gz" -C "\${pkgdir}"
  # The upstream .deb ships a desktop entry with a space in its file name
  mv "\${pkgdir}/usr/share/applications/Kojoo Mail.desktop" "\${pkgdir}/usr/share/applications/kojoomail.desktop"
  # Tells the app it is managed by pacman, so its built-in updater stays off
  install -Dm644 /dev/null "\${pkgdir}/usr/share/kojoomail/package-managed"
  echo "AUR" > "\${pkgdir}/usr/share/kojoomail/package-managed"
}
EOF

# 缩进必须是制表符
printf '%s\n' \
  "pkgbase = kojoomail-bin" \
  "	pkgdesc = ${DESC}" \
  "	pkgver = ${VER}" \
  "	pkgrel = 1" \
  "	url = ${URL}" \
  "	arch = x86_64" \
  "	license = AGPL-3.0-only" \
  "	depends = webkit2gtk-4.1" \
  "	depends = gtk3" \
  "	depends = libayatana-appindicator" \
  "	depends = openssl" \
  "	depends = hicolor-icon-theme" \
  "	optdepends = gnome-keyring: keeps mail passwords in the system keyring (any Secret Service provider works)" \
  "	optdepends = kwallet: Secret Service provider on KDE Plasma" \
  "	provides = kojoomail" \
  "	conflicts = kojoomail" \
  "	options = !strip" \
  "	options = !debug" \
  "	source = ${SRC}" \
  "	sha256sums = ${SHA}" \
  "" \
  "pkgname = kojoomail-bin" > "$OUT/.SRCINFO"
echo "已生成 $OUT/PKGBUILD 和 .SRCINFO（${VER}，sha256 ${SHA:0:12}…）"
