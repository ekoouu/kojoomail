import { useEffect, useState } from 'react'
import { Icon } from '../icons'
import { useApp } from '../store'
import { api, errText } from '../lib/api'
import { VAULT } from '../lib/platform'
import { L } from '../lib/i18n'
import { Seg } from '../ui'
import { LockSettings } from './Lock'

/** 若用户在代理地址框粘贴了 user:pass@host:port 或 http://user:pass@host:port，自动拆出地址与账密。
 * 仅支持 HTTP 代理，严禁把 https:// 或 socks*:// 静默降级为明文 HTTP。 */
export function parseProxyInput(raw: string): { addr: string; user?: string; pass?: string; err?: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { addr: '' }
  if (/^https:\/\//i.test(trimmed)) {
    return {
      addr: trimmed,
      err: L(
        '暂不支持 HTTPS 代理，不会自动降级为明文 HTTP；请填写 HTTP 代理地址（如 127.0.0.1:7890）',
        'HTTPS proxies are not supported and will not be downgraded to plaintext HTTP. Enter an HTTP proxy (e.g. 127.0.0.1:7890)',
      ),
    }
  }
  const scheme = trimmed.match(/^([a-z][a-z0-9+.-]*):\/\//i)
  if (scheme && scheme[1].toLowerCase() !== 'http') {
    return {
      addr: trimmed,
      err: L(
        `暂不支持 ${scheme[1].toUpperCase()} 代理，请填写 HTTP 代理地址（如 127.0.0.1:7890）`,
        `${scheme[1].toUpperCase()} proxies are not supported. Enter an HTTP proxy (e.g. 127.0.0.1:7890)`,
      ),
    }
  }
  const t = trimmed.replace(/^http:\/\//i, '').replace(/\/+$/, '')
  const at = t.lastIndexOf('@')
  if (at <= 0) return { addr: t }
  const cred = t.slice(0, at)
  const addr = t.slice(at + 1)
  const colon = cred.indexOf(':')
  if (colon >= 0) return { addr, user: cred.slice(0, colon), pass: cred.slice(colon + 1) }
  return { addr, user: cred }
}

/** 统一的自定义 HTTP 代理地址 + 凭据编辑器（全局与分账号共用）：
 * 地址与账密在一次「保存代理设置」里顺序落盘，并将已保存的目标地址作为 expectedAddr 传给 saveProxyAuth，
 * 彻底杜绝「地址保存失败或被改后把新密码误绑到旧代理」。 */
export function ProxyCustomFields({
  accountId,
  savedAddr,
  savedUser,
  hasPass,
  onSaveAddr,
  onChanged,
  ariaPrefix,
}: {
  accountId: number | null
  savedAddr: string
  savedUser: string
  hasPass: boolean
  onSaveAddr: (addr: string) => Promise<boolean>
  onChanged: () => Promise<void> | void
  ariaPrefix: string
}) {
  const s = useApp()
  const [addr, setAddr] = useState(savedAddr)
  const [user, setUser] = useState(savedUser)
  const [pass, setPass] = useState('')
  const [userAutoCleared, setUserAutoCleared] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  useEffect(() => { setAddr(savedAddr); setUserAutoCleared(false) }, [savedAddr])
  useEffect(() => { setUser(savedUser); setUserAutoCleared(false) }, [savedUser])

  const hasSavedAuth = !!(savedUser || hasPass)
  const normAddr = (raw: string) => {
    const p = parseProxyInput(raw)
    return (p.err ? raw.trim() : p.addr.trim()).toLowerCase()
  }

  const handleAddrChange = (v: string) => {
    setErr('')
    const parsed = parseProxyInput(v)
    if (!parsed.err && parsed.user !== undefined) {
      setAddr(parsed.addr)
      setUser(parsed.user)
      setPass(parsed.pass ?? '')
      setUserAutoCleared(false)
      s.toast(L('已自动拆出代理地址和账密，点「保存代理设置」一并生效', 'Split proxy address and credentials — click Save proxy to apply'))
      return
    }
    // 仅在规范化后的目标代理地址真正改变时清空未提交密码草稿和旧代理用户名；
    // 若用户只是换了写法（例如重新粘贴带 http:// 前缀的同一代理地址），绝不误清空或删除已保存认证
    const prevNorm = normAddr(addr)
    const nextNorm = normAddr(v)
    const savedNorm = normAddr(savedAddr)
    if (nextNorm !== prevNorm) {
      if (pass) setPass('')
    }
    if (savedNorm && nextNorm !== savedNorm) {
      if (savedUser && user === savedUser) {
        setUser('')
        setUserAutoCleared(true)
      }
    } else if (savedNorm && nextNorm === savedNorm && userAutoCleared && !user) {
      setUser(savedUser)
      setUserAutoCleared(false)
    }
    setAddr(v)
  }

  const saveAll = async () => {
    if (busy) return
    setErr('')
    const parsed = parseProxyInput(addr)
    if (parsed.err) {
      setErr(parsed.err)
      s.toast(parsed.err, { kind: 'err' })
      return
    }
    const cleanAddr = parsed.addr.trim()
    if (!cleanAddr) {
      const m = L('请填写 HTTP 代理地址（主机:端口，例如 127.0.0.1:7890）', 'Enter an HTTP proxy address (host:port, e.g. 127.0.0.1:7890)')
      setErr(m)
      s.toast(m, { kind: 'err' })
      return
    }
    const sameSavedAddr = !!savedAddr && cleanAddr.toLowerCase() === savedAddr.trim().toLowerCase()
    const nextUser = (parsed.user ?? (sameSavedAddr && userAutoCleared && !user ? savedUser : user)).trim()
    const nextPass = parsed.pass ?? pass
    if (nextPass && !nextUser) {
      const m = L('填写代理密码时必须同时填写用户名', 'Enter a proxy username alongside the password')
      setErr(m)
      s.toast(m, { kind: 'err' })
      return
    }

    setBusy(true)
    try {
      const addrOk = await onSaveAddr(cleanAddr)
      if (!addrOk) {
        // 地址保存失败：清空尚未提交的密码草稿，绝不继续写凭据
        setPass('')
        return
      }
      setAddr(cleanAddr)

      const authTouched = nextUser !== savedUser || !!nextPass
      if (nextUser) {
        if (authTouched || !sameSavedAddr) {
          const r = await api.saveProxyAuth(accountId, nextUser, nextPass ? nextPass : null, false, cleanAddr)
          setUser(r.user)
          setPass('')
        }
      } else if (hasSavedAuth && (!sameSavedAddr || !userAutoCleared)) {
        await api.saveProxyAuth(accountId, '', null, true, cleanAddr)
        setUser('')
        setPass('')
      }
      setUserAutoCleared(false)
      await onChanged()
      s.toast(nextUser
        ? L('代理地址与认证已保存（密码仅存系统凭据库）', 'Proxy address and credentials saved')
        : L('代理地址已保存', 'Proxy address saved'))
    } catch (e) {
      const m = errText(e)
      setErr(m)
      s.toast(m, { kind: 'err' })
    } finally {
      setBusy(false)
    }
  }

  const clearAuth = async () => {
    if (busy) return
    setBusy(true)
    setErr('')
    try {
      await api.saveProxyAuth(accountId, '', null, true, savedAddr || addr || null)
      setUser('')
      setPass('')
      await onChanged()
      s.toast(L('已清除代理认证信息', 'Proxy credentials cleared'))
    } catch (e) {
      s.toast(errText(e), { kind: 'err' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="proxy-box">
      <div className="proxy-grid">
        <div className="proxy-field">
          <label className="proxy-lbl">{L('HTTP 代理地址（主机:端口）', 'HTTP proxy address (host:port)')}</label>
          <input
            className="field mono"
            style={{ height: 30, fontSize: 12.5 }}
            placeholder="127.0.0.1:7890"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            aria-label={`${ariaPrefix} ${L('代理地址', 'proxy address')}`}
            value={addr}
            onChange={(e) => handleAddrChange(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void saveAll() }}
          />
        </div>
        <div className="proxy-field">
          <label className="proxy-lbl row" style={{ gap: 6 }}>
            <span>{L('用户名（可选）', 'Username (optional)')}</span>
            {hasSavedAuth && <span className="tag">{hasPass ? L('已存密码', 'Saved') : L('已存', 'Saved')}</span>}
          </label>
          <input
            className="field"
            style={{ height: 30, fontSize: 12.5 }}
            placeholder={L('无认证可留空', 'Optional')}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            aria-label={`${ariaPrefix} ${L('代理用户名', 'proxy username')}`}
            value={user}
            onChange={(e) => { setUser(e.target.value); setUserAutoCleared(false) }}
          />
        </div>
        <div className="proxy-field">
          <label className="proxy-lbl">{L('密码（可选）', 'Password (optional)')}</label>
          <input
            className="field"
            type="password"
            style={{ height: 30, fontSize: 12.5 }}
            placeholder={hasPass ? L('留空保持原密码', 'Leave blank to keep') : L('无认证可留空', 'Optional')}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            aria-label={`${ariaPrefix} ${L('代理密码', 'proxy password')}`}
            value={pass}
            onChange={(e) => setPass(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void saveAll() }}
          />
        </div>
      </div>

      <div className="row" style={{ marginTop: 10, gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <div className="sub grow" style={{ lineHeight: 1.5 }}>
          {L(`仅支持 HTTP 代理（不支持 HTTPS / SOCKS），可直接粘贴 http://user:pass@host:port；密码仅加密存进 ${VAULT} 并严格绑定当前地址，换地址自动失效。`, `HTTP proxy only (HTTPS / SOCKS not supported). Paste http://user:pass@host:port to split automatically; credentials live encrypted in ${VAULT} bound to this address.`)}
        </div>
        <div className="row" style={{ gap: 6, flex: 'none' }}>
          {hasSavedAuth && <button type="button" className="btn sm sq" disabled={busy} onClick={clearAuth}>{L('清除认证', 'Clear auth')}</button>}
          <button type="button" className="btn sm primary sq" disabled={busy} onClick={saveAll}>{busy ? L('保存中…', 'Saving…') : L('保存代理设置', 'Save proxy')}</button>
        </div>
      </div>
      {err && <div className="err" style={{ marginTop: 6 }}>{err}</div>}
    </div>
  )
}

export function PrivacyNetwork() {
  const s = useApp()
  const st = s.settings!
  const save = s.saveSettings
  const [pm, setPm] = useState<'system' | 'off' | 'custom'>(st.proxyMode ?? 'system')
  useEffect(() => { setPm(st.proxyMode ?? 'system') }, [st.proxyMode])

  return (
    <>
      <div>
        <h1>{L('隐私与网络', 'Privacy & network')}</h1>
        <p className="lead">{L('应用打开密码、远程追踪图片、撤销发送窗口，以及全局网络代理配置。', 'App open lock, remote tracking images, undo-send delay, and global network proxy.')}</p>
      </div>

      <LockSettings />

      <section>
        <h2 className="gh">{L('阅读与发信安全', 'Reading & sending safety')}</h2>
        <div className="group sq">
          <div className="gr set-gr">
            <span className="set-row-ico sq"><Icon name="image" size={16} /></span>
            <div className="grow">
              <div className="lbl">{L('邮件里的网络图片', 'Remote images in emails')}</div>
              <div className="sub">{L('默认拦截外链图片，防止发件人通过隐藏像素追踪你何时打开邮件', 'Block external images by default to prevent read-tracking pixels')}</div>
            </div>
            <Seg small value={st.remoteImages} onChange={(v) => save({ remoteImages: v })} options={[['ask', L('每次手动显示', 'Ask each time')], ['always', L('总是显示', 'Always show')]]} />
          </div>
          <div className="gr set-gr">
            <span className="set-row-ico sq"><Icon name="undo" size={16} /></span>
            <div className="grow">
              <div className="lbl">{L('发送前撤销窗口', 'Undo send delay')}</div>
              <div className="sub">{L('点击发送后停留几秒，发现收件人或附件有误可一键撤回', 'Hold outgoing mail briefly so you can cancel if you spot a mistake')}</div>
            </div>
            <Seg small value={String(st.undoSendSecs)} onChange={(v) => save({ undoSendSecs: Number(v) })} options={[['0', L('不等待', 'Off')], ['5', L('5 秒', '5 sec')], ['10', L('10 秒', '10 sec')]]} />
          </div>
        </div>
      </section>

      <section>
        <h2 className="gh">{L('全局网络代理', 'Global proxy')}</h2>
        <div className="group sq">
          <div className="gr set-gr">
            <span className="set-row-ico sq"><Icon name="globe" size={16} /></span>
            <div className="grow">
              <div className="lbl">{L('连接方式', 'Proxy mode')}</div>
              <div className="sub">{L('收发邮件与 AI 连接走哪条路；也可以在「账号」里给单个邮箱单独覆盖代理', 'Used for mail and AI connections; individual accounts can override this under Accounts')}</div>
            </div>
            <Seg
              small
              value={pm}
              options={[['system', L('跟随系统', 'System')], ['off', L('不用代理', 'Direct')], ['custom', L('自定义', 'Custom')]]}
              onChange={(v) => {
                setPm(v)
                if (v !== 'custom') void save({ proxyMode: v })
              }}
            />
          </div>
          {pm === 'custom' && (
            <ProxyCustomFields
              accountId={null}
              savedAddr={st.proxyAddr ?? ''}
              savedUser={s.proxyUser}
              hasPass={s.proxyHasPass}
              ariaPrefix={L('全局', 'Global')}
              onSaveAddr={(addr) => save({ proxyMode: 'custom', proxyAddr: addr })}
              onChanged={s.refreshMeta}
            />
          )}
        </div>
      </section>
    </>
  )
}
