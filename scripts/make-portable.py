"""打 Windows 便携版（免安装）的压缩包：程序本身 + 一个叫 portable 的记号文件 + 说明。
用法：py scripts/make-portable.py <kojoomail.exe> <版本号> <输出的 .zip>
程序看到旁边有 portable 这个文件，就把数据放在旁边的 data 文件夹里、不自己装更新（src-tauri/src/portable.rs）。
build-installer.sh 打完安装包后会调；Scoop 装的也是这个压缩包（publish-github.sh 生成 bucket/kojoomail.json）。
"""
import os
import sys
import zipfile

exe, ver, out = sys.argv[1], sys.argv[2], sys.argv[3]

MARK = """This file marks the folder as a portable copy of Kojoo Mail. Do not delete it.
With it, the app keeps its data in the "data" folder next to it and does not install updates by itself.

这个文件表示这是 Kojoo Mail 的便携版，不要删。
有它在，程序把数据放在旁边的 data 文件夹里，也不会自己安装更新。
"""

README = f"""Kojoo Mail {ver} 便携版 / portable

【中文】
- 解压到任意文件夹，双击 kojoomail.exe 就能用，不用安装。
- 邮件、设置、待办都在旁边的 data 文件夹里。更新时下载新的压缩包解压覆盖，data 文件夹别删。
  用 Scoop 装的：scoop update kojoomail
- 邮箱密码、登录授权、AI 密钥不在这个文件夹里，在这台电脑的「凭据管理器」里（由系统加密保管）。
  所以把文件夹拷到另一台电脑、或者在这台电脑上挪到别的位置，邮件和设置都在，密码要重新填一次。
- 便携版不设开机自启（和安装版在系统里是同一个启动项，会互相改掉）。
- 需要系统自带的 WebView2（Windows 11 自带；Windows 10 一般也有，没有的话到微软官网装「WebView2 运行时」）。
- 可以和安装版同时开，两边的数据各放各的。同一个便携文件夹同一时间只能开一个。

[English]
- Extract anywhere and run kojoomail.exe. Nothing is installed.
- Mail, settings and to-dos live in the "data" folder next to the app. To update, extract a newer zip over
  these files and keep the data folder. Installed with Scoop: scoop update kojoomail
- Mail passwords, sign-in tokens and AI keys are NOT in this folder. They stay in this computer's
  Credential Manager (encrypted by Windows). Copy the folder to another PC and your mail and settings come
  along, but passwords must be entered once again. The same applies after moving the folder on this PC.
- The portable build has no start-at-login option (it would share one startup entry with the installed version).
- Needs the WebView2 runtime (built into Windows 11, usually present on Windows 10; otherwise install
  "WebView2 Runtime" from Microsoft).
- It can run next to the installed version; each keeps its own data. One portable folder runs one copy at a time.

https://github.com/ekoouu/kojoomail
"""

# 先写到临时文件，查过没问题再换成正式的名字：打到一半断了不会留下一个半截的包被当成正式的发出去
tmp = out + ".tmp"
with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    z.write(exe, "kojoomail.exe")
    z.writestr("portable", MARK)
    z.writestr("README.txt", README.replace("\n", "\r\n"))
with zipfile.ZipFile(tmp) as z:
    bad = z.testzip()
    names = sorted(z.namelist())
    size = z.getinfo("kojoomail.exe").file_size
if bad or names != ["README.txt", "kojoomail.exe", "portable"] or size != os.path.getsize(exe):
    os.remove(tmp)
    sys.exit(f"便携版压缩包不对（坏文件 {bad}，内容 {names}），没有生成")
os.replace(tmp, out)
print("便携版：", out)
