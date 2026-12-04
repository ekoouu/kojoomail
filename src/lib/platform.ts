import { L } from './i18n'
// 运行在哪个系统上：Mac 用系统红绿灯按钮和 ⌘，Linux 用系统原生标题栏和 WebKitGTK，Windows 自绘标题栏按钮
export const IS_MAC = /Macintosh|Mac OS X/.test(navigator.userAgent)
export const IS_LINUX = /Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent)
export const IS_WIN = !IS_MAC && !IS_LINUX
/** macOS (WKWebView) 和 Linux (WebKitGTK) 均基于 WebKit 内核，共用正文链接拦截和浏览器打印逻辑 */
export const IS_WEBKIT = IS_MAC || IS_LINUX
/** 把说明文字里的 Ctrl、Del 换成当前系统的按键 */
export const keyText = (t: string) => (IS_MAC ? t.replace(/Ctrl ?/g, '⌘').replace(/\bDel\b/g, '⌫') : t)
/** 程序在后台时图标在哪 */
export const TRAY = IS_MAC ? L('菜单栏', 'menu bar') : L('托盘', 'tray')
/** 密码存在哪 */
export const VAULT = IS_MAC
  ? L('系统钥匙串', 'Keychain')
  : IS_LINUX
    ? L('系统密钥环', 'system keyring')
    : L('Windows 凭据管理器', 'Windows Credential Manager')
export const DATA_DIR = IS_MAC
  ? '~/Library/Application Support/KojooMail'
  : IS_LINUX
    ? '~/.local/share/KojooMail'
    : '%APPDATA%\\KojooMail'
