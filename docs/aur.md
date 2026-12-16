# AUR（Arch Linux 用户软件仓库）

Arch / Manjaro / EndeavourOS 这类发行版的用户习惯用 AUR 装软件：`yay -S kojoomail-bin`（或 `paru -S kojoomail-bin`），之后跟着系统一起更新。

AUR 上放的不是安装包，是一份说明书（`PKGBUILD`）：去 GitHub 发布页下载这一版的 `.deb`，解开放进系统目录。两个文件由 `scripts/aur-gen.sh` 生成。

## 和程序自带的更新怎么配合

AUR 装的这一份会多一个记号文件 `/usr/share/kojoomail/package-managed`（里面写着 `AUR`）。程序看到它就不再自己查更新、不弹更新卡片，设置里点「检查更新」会告诉用户用系统的包管理器更新（`src-tauri/src/update.rs` 的 `managed_by`）。

不这样做的话：程序认为自己是 `.deb` 装的，会去调 Arch 上没有的 `dpkg`，或者和 pacman 记的文件对不上。

别的发行版的打包者想让程序别自己更新，放同一个文件就行，内容写包管理器的名字。

## 每次发版

`publish-linux.sh` 发完 Linux 包后会提醒。手工跑：

```bash
bash scripts/publish-aur.sh           # 只生成，看一眼
bash scripts/publish-aur.sh --push    # 推到 AUR（公开发布，先问过维护者）
```

GitHub 上打 Linux 包时（`build-linux.yml` 的 `aur-check`）会在真的 Arch 里把这个包装一遍：依赖的包名对不对、程序缺不缺库、手写的 `.SRCINFO` 和 Arch 自己生成的一不一样。

## 第一次要做的（只做一次）

1. 在 <https://aur.archlinux.org/register> 注册账号。
2. 本机生成一把专用密钥：`ssh-keygen -t ed25519 -f ~/.ssh/aur -C aur`，把 `~/.ssh/aur.pub` 的内容贴到 AUR 账号的「SSH Public Key」里。
3. `bash scripts/publish-aur.sh --push`。AUR 上还没有这个包名时，第一次推就是创建。

## 改依赖

`depends` 里是 Arch 的包名（`webkit2gtk-4.1`、`gtk3`、`libayatana-appindicator`、`openssl`）。程序新用到别的系统库时，`aur-gen.sh` 里 PKGBUILD 和 .SRCINFO 两段一起改；漏了 `aur-check` 会报「缺库」。
