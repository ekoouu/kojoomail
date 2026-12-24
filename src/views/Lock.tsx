import { useEffect, useRef, useState } from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { Icon } from '../icons'
import { api, errText, on } from '../lib/api'
import { composeSaver } from '../store'
import { IS_MAC, IS_WIN } from '../lib/platform'
import { L } from '../lib/i18n'
import { ask } from '../lib/ask'
import iconSmall from '../assets/app-icon-22@2x.png'

/** 锁着时的整个画面（「打开时验证密码」）。这时主界面没有挂载，后台也只放行解锁相关的几个命令（lock.rs 的白名单） */
export function LockScreen({ theme, dataDir, boot, onUnlocked }: { theme: string; dataDir: string; /** 程序刚启动就锁着（要负责把窗口显示出来）；运行中锁上的不用，窗口这时多半刚关到托盘 */ boot: boolean; onUnlocked: () => void }) {
  const [pw, setPw] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [help, setHelp] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const win = getCurrentWindow()

  useEffect(() => {
    // 这时拿不到设置，深浅色由后端随锁的状态一起给
    const root = document.documentElement
    const apply = () => { root.dataset.theme = theme === 'dark' || (theme !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light' }
    apply()
    const mq = matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener('change', apply)
    // 页面准备好再显示窗口；开机静默启动时后端忽略这次请求。运行中锁上的不调：窗口刚被关到托盘，一调又弹回来了
    if (boot) api.showMain(true).catch(() => {})
    input.current?.focus()
    // 又锁了一次（输了密码还没提交 / 验证到一半就把窗口关了）：输入框里的密码清掉，别留给下一个打开窗口的人
    const un = on('app-lock', () => { setPw(''); setErr('') })
    return () => { mq.removeEventListener('change', apply); un.then((f) => f()) }
  }, [])

  const submit = async () => {
    if (busy || !pw) return
    setBusy(true)
    setErr('')
    try {
      await api.lockUnlock(pw)
      onUnlocked()
    } catch (e) {
      setErr(errText(e))
      setPw('')
      setBusy(false)
      setTimeout(() => input.current?.focus(), 0)
    }
  }

  return (
    <div className="app">
      <div className={`titlebar${IS_MAC ? ' mac' : ''}`} data-tauri-drag-region>
        <img className="logo" src={iconSmall} alt="" data-tauri-drag-region />
        <div className="name" data-tauri-drag-region>Kojoo Mail</div>
        <div style={{ flex: 1, alignSelf: 'stretch' }} data-tauri-drag-region />
        {IS_WIN && (
          <div className="winbtns">
            <button aria-label={L('最小化', 'Minimize')} onClick={() => win.minimize()}><Icon name="minus" /></button>
            <button aria-label={L('关闭', 'Close')} className="close" onClick={() => win.close()}><Icon name="x" /></button>
          </div>
        )}
      </div>
      <div className="body" style={{ alignItems: 'center', justifyContent: 'center', background: 'var(--paper)' }}>
        <form className="lockbox" onSubmit={(e) => { e.preventDefault(); submit() }} style={{ width: 300, display: 'flex', flexDirection: 'column', gap: 12, alignItems: 'stretch', textAlign: 'center' }}>
          <div style={{ fontSize: 17, fontWeight: 600 }}>{L('已锁定', 'Locked')}</div>
          <div style={{ fontSize: 13, color: 'var(--sec)' }}>{L('输入密码查看邮件', 'Enter your password to see your mail')}</div>
          <input ref={input} className="field" type="password" autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} value={pw} disabled={busy}
            aria-label={L('密码', 'Password')} placeholder={L('密码', 'Password')} onChange={(e) => { setPw(e.target.value); setErr('') }} style={{ height: 34, textAlign: 'center' }} />
          <button type="submit" className="btn primary" disabled={busy || !pw}>{busy ? L('正在验证…', 'Checking…') : L('解锁', 'Unlock')}</button>
          <div role="alert" style={{ minHeight: 18, fontSize: 12.5, color: 'var(--accent-text)' }}>{err}</div>
          <button type="button" className="btn link sm" onClick={() => setHelp(!help)}>{L('忘了密码？', 'Forgot the password?')}</button>
          {help && (
            <div style={{ fontSize: 12.5, color: 'var(--sec)', textAlign: 'left', lineHeight: 1.6 }}>
              {L(
                '密码没法找回，但可以去掉这把锁：先退出 Kojoo Mail，在下面这个文件夹里新建一个文本文档，名字改成 reset-lock，再打开程序。邮件和账号不受影响。',
                "The password can't be recovered, but the lock can be removed: quit Kojoo Mail, create a new text file named reset-lock in the folder below, then start the app again. Your mail and accounts aren't affected.",
              )}
              {dataDir && <div className="mono" style={{ marginTop: 6, userSelect: 'text', wordBreak: 'break-all' }}>{dataDir}</div>}
              <div style={{ marginTop: 8 }}>
                <button type="button" className="btn sm sq" onClick={async () => { if (await ask(L('退出 Kojoo Mail？退出后不再收新邮件。', 'Quit Kojoo Mail? It will stop receiving new mail.'))) api.quit().catch(() => {}) }}>{L('退出 Kojoo Mail', 'Quit Kojoo Mail')}</button>
              </div>
            </div>
          )}
        </form>
      </div>
    </div>
  )
}

/** 设置页里「打开时验证密码」那一块：开启、改密码、关闭、立即锁定 */
export function LockSettings() {
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [mode, setMode] = useState<'' | 'on' | 'change' | 'off'>('')
  const [cur, setCur] = useState('')
  const [a, setA] = useState('')
  const [b, setB] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  useEffect(() => { api.lockStatus().then((x) => setEnabled(x.enabled)).catch(() => setEnabled(false)) }, [])
  const reset = () => { setMode(''); setCur(''); setA(''); setB(''); setErr('') }
  const save = async () => {
    if (busy) return
    if (mode !== 'off') {
      if (a.length < 4) { setErr(L('密码至少 4 个字', 'The password needs at least 4 characters')); return }
      if (a !== b) { setErr(L('两次输入的不一样', "The two entries don't match")); return }
    }
    setBusy(true)
    setErr('')
    try {
      setEnabled(await api.lockSet(mode === 'on' ? null : cur, mode === 'off' ? null : a))
      reset()
    } catch (e) { setErr(errText(e)) } finally { setBusy(false) }
  }
  const pwField = (label: string, v: string, set: (s: string) => void, focus = false) => (
    <input className="field" type="password" autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} autoFocus={focus} value={v} aria-label={label} placeholder={label}
      onChange={(e) => { set(e.target.value); setErr('') }} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) save() }} style={{ width: 190, height: 28, fontSize: 12.5 }} />
  )
  return (
    <section>
      <h2 className="gh">{L('打开时验证密码', 'Password on open')}</h2>
      <div className="group sq">
        <div className="gr set-gr">
          <span className={`set-row-ico sq${enabled ? ' on' : ''}`}><Icon name="lock" size={16} /></span>
          <div className="grow">
            <div className="lbl row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <span>{L('打开 Kojoo Mail 要先输密码', 'Ask for a password when Kojoo Mail opens')}</span>
              {enabled !== null && (
                <span className={`mcp-pill${enabled ? ' on' : ''}`}>{enabled ? L('已开启', 'Enabled') : L('未开启', 'Off')}</span>
              )}
            </div>
            <div className="sub">
              {L(
                '启动或从托盘重新打开时验证密码，锁着时新邮件通知自动隐藏发件人与主题。防别人顺手点开，不等同于磁盘加密，也不限制已开启的 MCP。',
                'Require a password on launch or when reopening from tray; hides notification content while locked. Prevents casual snooping (not disk encryption; does not restrict enabled MCP).',
              )}
            </div>
          </div>
          {enabled === null ? null : !mode && (
            enabled
              ? <div style={{ display: 'flex', gap: 6, flex: 'none' }}>
                  <button className="btn sm sq" onClick={async () => { await composeSaver.fn?.(true).catch(() => {}); api.lockNow().catch(() => {}) }}>{L('立即锁定', 'Lock now')}</button>
                  <button className="btn sm sq" onClick={() => setMode('change')}>{L('改密码', 'Change')}</button>
                  <button className="btn sm sq" onClick={() => setMode('off')}>{L('关闭', 'Turn off')}</button>
                </div>
              : <button className="btn sm sq" style={{ flex: 'none' }} onClick={() => setMode('on')}>{L('设置密码', 'Set a password')}</button>
          )}
        </div>
        {mode && (
          <div className="gr set-gr" style={{ alignItems: 'flex-start', paddingLeft: 58 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {mode !== 'on' && pwField(L('现在的密码', 'Current password'), cur, setCur, true)}
              {mode !== 'off' && pwField(L('新密码（至少 4 个字）', 'New password (4+ characters)'), a, setA, mode === 'on')}
              {mode !== 'off' && pwField(L('再输一次', 'Repeat it'), b, setB)}
              {mode !== 'off' && <div className="sub">{L('忘了没法找回，只能照锁定画面上「忘了密码？」里的办法把锁去掉。', 'It can\'t be recovered if forgotten; "Forgot the password?" on the lock screen explains how to remove the lock.')}</div>}
              {err && <div role="alert" style={{ fontSize: 12.5, color: 'var(--accent-text)' }}>{err}</div>}
            </div>
            <div style={{ display: 'flex', gap: 6, flex: 'none' }}>
              <button className="btn sm sq" onClick={reset} disabled={busy}>{L('取消', 'Cancel')}</button>
              <button className="btn sm sq primary" onClick={save} disabled={busy}>{mode === 'off' ? L('关闭', 'Turn off') : L('保存', 'Save')}</button>
            </div>
          </div>
        )}
      </div>
    </section>
  )
}
