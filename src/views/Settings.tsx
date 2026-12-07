import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { open as pickOpen, save as pickSave } from '@tauri-apps/plugin-dialog'
import { ask } from '../lib/ask'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { Icon } from '../icons'
import { pendingSends, useApp } from '../store'
import { api, errText, FOCUS_CATS, type Account, type BackupSummary, type ImportEmlOut } from '../lib/api'
import { ACCOUNT_COLORS, accountLabel, ago, fullTime, initials } from '../lib/format'
import { MdView, Seg, Sheet, Switch } from '../ui'
import { GuideContent } from './Guide'
import { Rules } from './Rules'
import { folderName } from './Sidebar'
import { DATA_DIR, IS_MAC, TRAY, VAULT, keyText } from '../lib/platform'
import { L, catLabel, plural, syncLang } from '../lib/i18n'
import { foldImages, imageName, unfoldImages } from '../lib/md'
import { signatureImage } from '../lib/sigimg'

// 侧栏分组，和主界面侧栏一样带小标题
const GROUPS: [string, [string, string, string][]][] = [
  [L('基本', 'Basics'), [['general', 'gear', L('通用', 'General')], ['accounts', 'mail', L('账号', 'Accounts')], ['ai', 'sparkle', L('AI 与模型', 'AI & models')]]],
  [L('提醒与操作', 'Alerts & controls'), [['notify', 'bell', L('通知与隐私', 'Notifications & privacy')], ['rules', 'sliders', L('邮件规则', 'Mail rules')], ['keys', 'keyboard', L('快捷键', 'Shortcuts')]]],
  [L('帮助', 'Help'), [['guide', 'doc', L('使用教程', 'Guide')], ['about', 'info', L('关于', 'About')]]],
]

export default function SettingsPage() {
  const s = useApp()
  const tab = s.settingsTab
  return (
    <div className="settings">
      <nav className="set-nav" aria-label={L('设置分类', 'Settings sections')}>
        <div className="row" style={{ height: 30, marginBottom: 12 }}>
          <button className="tb" aria-label={L('返回邮件', 'Back to mail')} onClick={() => s.set({ page: 'mail' })}><Icon name="left" /></button>
          <span style={{ fontSize: 13, fontWeight: 600 }}>{L('设置', 'Settings')}</span>
        </div>
        {GROUPS.map(([title, tabs], gi) => (
          <div key={title} role="group" aria-label={title}>
            <div className={`h${gi ? ' gap' : ''}`}>{title}</div>
            {tabs.map(([k, icon, label]) => (
              <button key={k} className={`nav sq${tab === k ? ' on' : ''}`} onClick={() => s.set({ settingsTab: k })}><Icon name={icon} />{label}</button>
            ))}
          </div>
        ))}
        <div style={{ marginTop: 'auto', padding: '8px 10px', fontSize: 11, color: 'var(--ter)' }}>{L('版本', 'Version')} {s.version}</div>
      </nav>
      <main className="set-main">
        <div className="inner">
          {tab === 'general' && <General />}
          {tab === 'accounts' && <Accounts />}
          {tab === 'ai' && <Ai />}
          {tab === 'notify' && <NotifyPrivacy />}
          {tab === 'rules' && <Rules />}
          {tab === 'keys' && <Keys />}
          {tab === 'guide' && <><Head title={L('使用教程', 'Guide')} lead={L('五分钟了解 Kojoo Mail 怎么用。', 'Learn Kojoo Mail in five minutes.')} /><GuideContent /></>}
          {tab === 'about' && <About />}
        </div>
      </main>
    </div>
  )
}

const Head = ({ title, lead }: { title: string; lead: string }) => <div><h1>{title}</h1><p className="lead">{lead}</p></div>

function General() {
  const s = useApp()
  const st = s.settings!
  const save = s.saveSettings
  const [pm, setPm] = useState(st.proxyMode ?? 'system')
  const [pa, setPa] = useState(st.proxyAddr ?? '')
  const commit = () => {
    const a = pa.trim()
    if (a && (st.proxyMode !== 'custom' || a !== st.proxyAddr)) save({ proxyMode: 'custom', proxyAddr: a })
  }
  return (
    <>
      <Head title={L('通用', 'General')} lead={L('语言、外观、字号和启动方式。', 'Language, appearance, text size and startup.')} />
      <section>
        <h2 className="gh">{L('语言', 'Language')}</h2>
        <div className="group sq">
          <div className="gr" style={{ minHeight: 52 }}><div><div className="lbl">{L('界面语言', 'Interface language')}</div><div className="sub">{L('AI 写的摘要、要点和简报也用这个语言（已有的批注不重写）；建议回复跟着来信的语言', 'AI summaries, key facts and the digest use this language too (existing notes stay as they are); suggested replies follow the sender')}</div></div>
            <Seg small value={st.language ?? 'auto'} onChange={(v) => save({ language: v })} options={[['auto', '跟随系统 / System'], ['zh', '中文'], ['en', 'English']]} />
          </div>
        </div>
      </section>
      <section>
        <h2 className="gh">{L('外观', 'Appearance')}</h2>
        <div className="group sq" style={{ padding: '16px 14px 14px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 14 }}>
            {([['light', L('浅色', 'Light')], ['dark', L('深色', 'Dark')], ['system', L('跟随系统', 'System')]] as const).map(([k, label]) => (
              <button key={k} onClick={() => save({ theme: k })} style={{ border: 0, background: 'transparent', padding: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, cursor: 'pointer', color: 'var(--ink)', fontSize: 12.5, fontWeight: st.theme === k ? 600 : 400 }}>
                <span className="sq" style={{
                  width: '100%', height: 64, borderRadius: 8, display: 'block',
                  background: k === 'light' ? '#F7F7F5' : k === 'dark' ? '#14181E' : 'linear-gradient(105deg, #F7F7F5 0 50%, #14181E 50% 100%)',
                  boxShadow: st.theme === k ? '0 0 0 2px var(--navy), 0 0 0 4.5px var(--navy-soft)' : '0 0 0 .5px var(--line)',
                }} />
                {label}
              </button>
            ))}
          </div>
        </div>
      </section>
      <section>
        <h2 className="gh">{L('文字与布局', 'Text & layout')}</h2>
        <div className="group sq">
          <div style={{ padding: '12px 14px 14px' }}>
            <div className="row"><label htmlFor="fs" className="lbl" style={{ fontSize: 13.5 }}>{L('正文字号', 'Body text size')}</label><span className="num" style={{ marginLeft: 'auto', fontSize: 12.5, color: 'var(--sec)' }}>{st.fontSize}{st.fontSize === 13 ? L(' · 标准', ' · Default') : ''}</span></div>
            <div className="row" style={{ marginTop: 10, gap: 12 }}>
              <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--sec)' }}>A</span>
              <input id="fs" type="range" min={12} max={16} step={0.5} value={st.fontSize} onChange={(e) => save({ fontSize: Number(e.target.value) })} style={{ flex: 1, accentColor: 'var(--navy)' }} />
              <span style={{ fontSize: 17, fontWeight: 600, color: 'var(--sec)' }}>A</span>
            </div>
            <div className="sq" style={{ marginTop: 12, padding: '12px 14px', borderRadius: 8, background: 'var(--sunken)', boxShadow: 'inset 0 0 0 .5px var(--line-2)' }}>
              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--sec)', marginBottom: 4 }}>{L('预览', 'Preview')}</div>
              <div style={{ fontSize: st.fontSize, lineHeight: 1.6, color: 'var(--ink-2)' }}>Thank you for your inquiry. We can supply 2,000 sets with FSC certification. 感谢询价，我们可以提供 2,000 套带 FSC 认证的竹餐具。</div>
            </div>
            <div className="hint">{L('影响读信和写信的正文。', 'Applies to the body of emails you read and write. ')}{IS_MAC ? '' : L('要整体放大界面，用 Ctrl + 加号。', 'To zoom the whole interface, press Ctrl + plus.')}</div>
          </div>
          <div className="gr"><span className="lbl">{L('信息密度', 'Density')}</span><Seg small value={st.density} onChange={(v) => save({ density: v })} options={[['compact', L('紧凑', 'Compact')], ['standard', L('标准', 'Default')], ['cozy', L('宽松', 'Comfortable')]]} /></div>
          <div className="gr"><div><div className="lbl">{L('邮件标题用宋体', 'Serif email subjects')}</div><div className="sub">{L('读信时的标题更有阅读感', 'A more bookish look for subjects when reading')}</div></div><Switch label={L('邮件标题用宋体', 'Serif email subjects')} on={st.serifTitles} onChange={(v) => save({ serifTitles: v })} /></div>
          <div className="gr"><div><div className="lbl">{L('按会话显示', 'Conversation view')}</div><div className="sub">{L('同一来回的邮件在列表里合成一行，点开按时间看整串；回复、删除等仍只针对单封', 'Replies in the same conversation share one row in the list; open it to read the whole exchange in order. Reply, delete and other actions still apply to one email at a time')}</div></div><Switch label={L('按会话显示', 'Conversation view')} on={!!st.conversationView} onChange={(v) => save({ conversationView: v })} /></div>
        </div>
      </section>
      <section>
        <h2 className="gh">{L('启动与默认', 'Startup & defaults')}</h2>
        <div className="group sq">
          <div className="gr"><div><div className="lbl">{L('开机自动启动', 'Start at login')}</div><div className="sub">{L(`启动后在${TRAY}里收信，不弹窗口`, `Receives mail in the ${TRAY} without opening a window`)}</div></div><Switch label={L('开机自动启动', 'Start at login')} on={st.autostart} onChange={(v) => save({ autostart: v })} /></div>
          <div className="gr"><div><div className="lbl">{L(`关闭窗口时缩到${TRAY}`, `Keep running in the ${TRAY} when closed`)}</div><div className="sub">{L('继续收新邮件；要彻底退出，', 'Keeps receiving new mail. To quit completely, ')}{IS_MAC ? L('按 ⌘Q', 'press ⌘Q') : L('右键托盘图标选「退出」', 'right-click the tray icon and choose Quit')}</div></div><Switch label={L('关闭窗口时缩到托盘', `Keep running in the ${TRAY} when closed`)} on={st.closeToTray} onChange={(v) => save({ closeToTray: v })} /></div>
          {s.accounts.length > 1 && (
            <div className="gr"><span className="lbl">{L('默认发件账号', 'Default sending account')}</span>
              <select className="field" style={{ width: 'auto', height: 28, fontSize: 12.5 }} value={st.defaultAccount ?? s.accounts[0]?.id} onChange={(e) => save({ defaultAccount: Number(e.target.value) })}>
                {s.accounts.map((a) => <option key={a.id} value={a.id}>{a.label ? `${a.label} · ${a.email}` : a.email}</option>)}
              </select>
            </div>
          )}
        </div>
      </section>
      <section>
        <h2 className="gh">{L('网络', 'Network')}</h2>
        <div className="group sq">
          <div className="gr"><div><div className="lbl">{L('代理', 'Proxy')}</div><div className="sub">{L('收发邮件和 AI 连接走哪条路；国内用 Gmail 或 OpenAI 需要代理。已连上的账号下次重新连接时生效', 'How mail and AI connections are made; Gmail or OpenAI in mainland China needs a proxy. Accounts already connected pick this up the next time they reconnect')}</div></div>
            <Seg small value={pm} options={[['system', L('跟随系统', 'System')], ['off', L('不用代理', 'None')], ['custom', L('自定义', 'Custom')]]} onChange={(v) => {
              if (v === 'custom') {
                setPm('custom')
                if (pa.trim()) save({ proxyMode: 'custom', proxyAddr: pa.trim() })
              } else {
                setPm(v)
                save({ proxyMode: v })
              }
            }} />
          </div>
          {pm === 'custom' && (
            <div className="gr"><div><div className="lbl">{L('代理地址', 'Proxy address')}</div><div className="sub">{L('HTTP 代理的 主机:端口，比如 Clash 的 127.0.0.1:7890；不支持 SOCKS。代理连不上时会直接提示，不会自动改成直连', 'host:port of an HTTP proxy, e.g. 127.0.0.1:7890 for Clash; SOCKS is not supported. If the proxy is unreachable you get an error instead of a silent direct connection')}</div></div>
              <input className="field" style={{ width: 190, height: 28, fontSize: 12.5 }} placeholder="127.0.0.1:7890" spellCheck={false} autoCapitalize="off" autoCorrect="off" aria-label={L('代理地址', 'Proxy address')} value={pa} onChange={(e) => setPa(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()} />
            </div>
          )}
        </div>
      </section>
    </>
  )
}

function Accounts() {
  const s = useApp()
  // 每个账号卡片展开没有（2026-11：账号多了一页要滑很久）。记在这台电脑上，下次打开设置还是这个样子
  const [open, setOpenRaw] = useState<Record<number, boolean>>(() => { try { return JSON.parse(localStorage.getItem('kjm.settings.accountsOpen') || '{}') } catch { return {} } })
  const setOpen = (v: Record<number, boolean>) => { setOpenRaw(v); try { localStorage.setItem('kjm.settings.accountsOpen', JSON.stringify(v)) } catch { /* 存不下就只在这次有效 */ } }
  // 上移 / 下移：和相邻的换位置，侧栏等各处跟着变
  const move = async (i: number, d: -1 | 1) => {
    const j = i + d
    if (j < 0 || j >= s.accounts.length) return
    const ids = s.accounts.map((a) => a.id)
    ;[ids[i], ids[j]] = [ids[j], ids[i]]
    try { await api.accountOrder(ids); await s.refreshMeta() } catch (e) { s.toast(errText(e), { kind: 'err' }) }
  }
  return (
    <>
      <Head title={L('账号', 'Accounts')} lead={L('每个账号的名称、颜色、签名和登录密码。', 'Name, color, signature and sign-in for each account.')} />
      {s.accounts.length === 1 && <AccountCard a={s.accounts[0]} />}
      {s.accounts.length > 1 && (
        <section>
          <div className="gh row" style={{ marginRight: 14 }}>
            <span>{L(`${s.accounts.length} 个账号`, `${s.accounts.length} accounts`)}</span>
            <span className="row" style={{ marginLeft: 'auto', gap: 2, fontWeight: 400 }}>
              <button className="btn link sm" onClick={() => setOpen(Object.fromEntries(s.accounts.map((a) => [a.id, true])))}>{L('全部展开', 'Expand all')}</button>
              <span style={{ color: 'var(--ter)' }}>·</span>
              <button className="btn link sm" onClick={() => setOpen(Object.fromEntries(s.accounts.map((a) => [a.id, false])))}>{L('全部收起', 'Collapse all')}</button>
            </span>
          </div>
          {/* 多个账号：一张卡片里一行一个，点一行展开它的设置；连不上的那个默认展开（要去修） */}
          <div className="group sq acct-list">
            {s.accounts.map((a, i) => {
              const err = ['error', 'offline'].includes(s.status[a.id]?.state ?? '')
              const opened = open[a.id] ?? err
              return <AccountCard key={a.id} a={a} open={opened} onToggle={() => setOpen({ ...open, [a.id]: !opened })}
                onUp={i > 0 ? () => move(i, -1) : undefined} onDown={i < s.accounts.length - 1 ? () => move(i, 1) : undefined} />
            })}
          </div>
        </section>
      )}
      <div><button className="btn primary sq" onClick={() => s.set({ addAccount: 'pick' })}><Icon name="plus" size={15} />{L('添加账号', 'Add account')}</button></div>
    </>
  )
}

function AccountCard({ a, open = true, onToggle, onUp, onDown }: { a: Account; open?: boolean; onToggle?: () => void; onUp?: () => void; onDown?: () => void }) {
  const s = useApp()
  const st = s.status[a.id]
  const [label, setLabel] = useState(a.label)
  const [name, setName] = useState(a.displayName)
  const [sig, setSig] = useState(a.signature)
  const [sigMode, setSigMode] = useState<'edit' | 'preview'>('edit')
  // 常用分类：本地先变（连点几个不会互相覆盖），保存后以后端为准
  const [focus, setFocus] = useState(a.focus)
  useEffect(() => setFocus(a.focus), [a.focus.join('|')])
  const save = async (p: Parameters<typeof api.updateAccount>[1]) => { try { await api.updateAccount(a.id, p); s.refreshMeta() } catch (e) { s.toast(errText(e), { kind: 'err' }) } }
  // 签名里的图片存的是一长串字符，输入框里换成短名字（sig-image-…）显示，见 md.ts 的 foldImages
  const sigBox = useRef<HTMLTextAreaElement>(null)
  // 签名的保存一个接一个做：点「插入图片」时输入框先失去焦点存一次旧的，紧接着存带图片的，后一次不能被前一次盖掉
  const sigQueue = useRef<Promise<unknown>>(Promise.resolve())
  const saveSig = (v: string) => { sigQueue.current = sigQueue.current.then(() => save({ signature: v })) }
  const sigPick = useRef<HTMLInputElement>(null)
  const sigShown = useMemo(() => foldImages(sig), [sig])
  const addSigImage = async (file: File) => {
    try {
      const { uri, width } = await signatureImage(file)
      // 插在光标那里，自己成一段（前后各空一行）：图片紧挨着下一行文字的话，Markdown 会把后面几行都当成 HTML 原样输出，换行和链接就都不排了
      const at = Math.min(sigBox.current?.selectionStart ?? sigShown.length, sigShown.length)
      const [before, after] = [sigShown.slice(0, at).replace(/\n+$/, ''), sigShown.slice(at).replace(/^\n+/, '')]
      const next = before + (before ? '\n\n' : '') + `<img src="${imageName(uri)}" width="${width}" alt="">` + (after ? '\n\n' : '') + after
      const real = unfoldImages(next)
      setSig(real)
      saveSig(real)
    } catch (e) { s.toast(errText(e), { kind: 'err' }) }
  }
  const state = !st ? L('等待连接', 'Waiting to connect') : st.state === 'idle' ? L(`已同步 · ${st.lastOk ? ago(st.lastOk) : ''}`, `Synced · ${st.lastOk ? ago(st.lastOk) : ''}`) : st.state === 'syncing' ? L('正在同步', 'Syncing') : st.state === 'connecting' ? L('正在连接', 'Connecting') : st.state === 'error' ? st.error : L(`离线：${st.error}`, `Offline: ${st.error}`)
  const bad = st?.state === 'error' || st?.state === 'offline'
  const Wrap = onToggle ? 'div' : 'section'
  return (
    <Wrap className={onToggle ? `acct${open ? ' open' : ''}` : undefined}>
      {onToggle ? (
        <div className="acct-row">
        <button className="acct-head" aria-expanded={open} onClick={onToggle}>
          <span className="acct-chip" style={{ '--ac': a.color } as CSSProperties}>{initials(a.label, a.email)}</span>
          <span className="acct-name">
            <span className="truncate">{accountLabel(a)}</span>
            {a.label && <span className="truncate sub">{a.email}</span>}
          </span>
          <span className={`acct-state${bad ? ' bad' : st?.state === 'idle' || st?.state === 'syncing' ? ' ok' : ''}`}><i /><span className="truncate">{state}</span></span>
          <span className={`chev${open ? ' open' : ''}`}><Icon name="right" size={13} /></span>
        </button>
        <span className="acct-move">
          <button className="btn link sm" disabled={!onUp} onClick={onUp} aria-label={L('上移', 'Move up')} title={L('上移', 'Move up')}><Icon name="up" size={13} /></button>
          <button className="btn link sm" disabled={!onDown} onClick={onDown} aria-label={L('下移', 'Move down')} title={L('下移', 'Move down')}><Icon name="down" size={13} /></button>
        </span>
        </div>
      ) : <h2 className="gh row" style={{ gap: 6 }}><span className="dot" style={{ background: a.color }} />{a.email}</h2>}
      {open && <div className={onToggle ? 'acct-body' : 'group sq'}>
        <div className="gr"><span className="lbl">{L('状态', 'Status')}</span><span style={{ fontSize: 12.5, color: st?.state === 'error' ? 'var(--accent-text)' : 'var(--sec)', maxWidth: 420, textAlign: 'right' }} className="truncate">{state}</span>
          {st?.state === 'error' && <button className="btn sm sq" onClick={() => s.set({ repairAccount: a.id })}>{L('修复', 'Fix')}</button>}
        </div>
        <div className="gr"><span className="lbl">{L('显示名称', 'Display name')}</span><input className="field inset" style={{ width: 240, textAlign: 'right' }} value={label} placeholder={L('比如 外贸 · Gmail', 'e.g. Sales · Gmail')} onChange={(e) => setLabel(e.target.value)} onBlur={() => label !== a.label && save({ label })} /></div>
        <div className="gr"><span className="lbl">{L('发件人名字', 'Sender name')}</span><input className="field inset" style={{ width: 240, textAlign: 'right' }} value={name} placeholder={L('收件人看到的名字', 'The name recipients see')} onChange={(e) => setName(e.target.value)} onBlur={() => name !== a.displayName && save({ displayName: name })} /></div>
        <div className="gr"><span className="lbl">{L('颜色', 'Color')}</span>
          <div className="row" style={{ gap: 8 }}>
            {ACCOUNT_COLORS.map((c) => <button key={c} aria-label={L(`颜色 ${c}`, `Color ${c}`)} onClick={() => save({ color: c })} style={{ width: 18, height: 18, borderRadius: '50%', border: 0, padding: 0, background: c, cursor: 'pointer', boxShadow: a.color === c ? `0 0 0 2px var(--card), 0 0 0 3.5px ${c}` : 'none' }} />)}
          </div>
        </div>
        <div style={{ padding: '10px 14px 12px', borderTop: '.5px solid var(--line-2)' }}>
          <div className="row" style={{ marginBottom: 6, gap: 10 }}>
            <span className="lbl" style={{ flex: 'none' }}>{L('签名', 'Signature')}</span>
            <span className="row" style={{ gap: 5, fontSize: 12, color: 'var(--sec)' }}><Icon name="markdown" size={16} />{L('支持 Markdown、HTML', 'Supports Markdown and HTML')}</span>
            <button className="btn link sm" style={{ flex: 'none' }} onClick={() => sigPick.current?.click()}>{L('插入图片', 'Insert image')}</button>
            <input ref={sigPick} type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) addSigImage(f) }} />
            <div style={{ marginLeft: 'auto', flex: 'none' }}><Seg small value={sigMode} onChange={setSigMode} options={[['edit', L('编辑', 'Edit')], ['preview', L('预览', 'Preview')]]} /></div>
          </div>
          {/* 预览时输入框只是藏起来：切回编辑，拖过的高度和撤销记录都还在 */}
          <textarea ref={sigBox} className="field" rows={3} style={{ height: 'auto', padding: '8px 12px', resize: 'vertical', lineHeight: 1.5, display: sigMode === 'edit' ? undefined : 'none' }} value={sigShown} onChange={(e) => setSig(unfoldImages(e.target.value))} onBlur={() => sig !== a.signature && saveSig(sig)} spellCheck={false} autoCapitalize="off" autoCorrect="off" placeholder={L('写新邮件时自动加在末尾', 'Added to the end of new emails')} aria-label={L('签名', 'Signature')} />
          {sigMode === 'preview' && <MdView className="sig-preview" md={sig} />}
        </div>
        <div className="gr" style={{ alignItems: 'flex-start', paddingTop: 10, paddingBottom: 10 }}>
          <div style={{ flex: '1 1 auto', minWidth: 0 }}><div className="lbl">{L('常用分类', 'Category tabs')}</div><div className="sub">{L('邮件列表上方的筛选页签。分类由 AI 判断；没配 AI 时只能自动认出「通知」「订阅」', 'Filter tabs above the mail list. Categories come from AI; without AI only Notifications and Newsletters are detected')}</div></div>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end', flex: 'none', maxWidth: 380 }}>
            {FOCUS_CATS.map((c) => {
              const on = focus.includes(c)
              return <button key={c} className={`btn sm sq${on ? ' primary' : ''}`} aria-pressed={on} onClick={() => { const next = on ? focus.filter((x) => x !== c) : [...focus, c]; setFocus(next); save({ focus: next }) }}>{catLabel(c)}</button>
            })}
          </div>
        </div>
        <div className="gr" style={{ alignItems: 'flex-start', paddingTop: 10, paddingBottom: 10 }}>
          <div style={{ flex: '1 1 auto', minWidth: 0 }}><div className="lbl">{L('AI 处理', 'AI processing')}</div><div className="sub">{!a.aiAllowed ? L('这个账号的邮件不发给 AI，只用本地规则认出通知和订阅', 'Mail from this account is never sent to AI; local rules still detect notifications and newsletters') : a.aiLevel === 'classify' ? L('只判断类别和轻重，不写摘要、要点和回复，省用量；需要时在邮件里点「完整分析」', 'Only category and priority, no summary, facts or reply, to save usage. Click Full analysis on an email when needed') : L('每封新邮件写摘要、要点、待办和建议回复', 'Summary, key facts, to-dos and a suggested reply for every new email')}</div></div>
          <Seg small value={!a.aiAllowed ? 'off' : a.aiLevel} onChange={(v) => save(v === 'off' ? { aiAllowed: false } : { aiAllowed: true, aiLevel: v as 'full' | 'classify' })} options={[['full', L('完整', 'Full')], ['classify', L('只分类', 'Classify only')], ['off', L('不用 AI', 'Off')]]} />
        </div>
        <div className="gr" style={{ alignItems: 'flex-start', paddingTop: 10, paddingBottom: 10 }}>
          <div style={{ flex: '1 1 auto', minWidth: 0 }}><div className="lbl">{L('历史邮件', 'Mail history')}</div><div className="sub">{L('下载多久以前的邮件到这台电脑，下载了才看得到、搜得到。只多下载发件人、标题这些信息，正文点开才取。范围越大占的空间越多，第一次补齐要一些时间；改小不会删掉已经下载的', 'How far back to download mail to this computer. Only downloaded mail can be seen and searched. Just senders and subjects are fetched; bodies load when you open an email. A longer range uses more space and takes a while to catch up the first time; a shorter range keeps mail already downloaded')}</div></div>
          <Seg small value={String(a.history ?? 60)} onChange={(v) => save({ history: Number(v) })} options={[['60', L('60 天', '60 days')], ['180', L('半年', '6 months')], ['365', L('一年', '1 year')], ['0', L('全部', 'All')]]} />
        </div>
        <div className="gr"><div><div className="lbl">{L('服务器', 'Servers')}</div><div className="sub mono">{a.imapHost}:{a.imapPort} · {a.smtpHost}:{a.smtpPort}</div></div>
          <button className="btn sm sq" onClick={() => s.set({ repairAccount: a.id })}>{a.auth === 'oauth' ? L('重新登录', 'Sign in again') : L('更换密码', 'Change password')}</button>
        </div>
        <div className="gr"><span className="lbl" style={{ color: 'var(--accent-text)' }}>{L('删除这个账号', 'Remove this account')}</span>
          <button className="btn sm sq danger" onClick={async () => {
            if (!await ask(L(`从 Kojoo Mail 里删除 ${a.email}？\n只删除这台电脑上的缓存，服务器上的邮件不受影响。`, `Remove ${a.email} from Kojoo Mail?\nOnly the copy on this computer is removed; mail on the server isn't affected.`))) return
            try { await api.removeAccount(a.id); await s.refreshMeta(); s.go({ kind: 'all' }) } catch (e) { s.toast(errText(e), { kind: 'err' }) }
          }}>{L('删除', 'Remove')}</button>
        </div>
      </div>}
    </Wrap>
  )
}

// 常用的 OpenAI 兼容服务。模型名各家常改：这里只是建议值，保存密钥后输入框会列出这家实际提供的模型
const AI_PRESETS: { id: string; name: string; base: string; models: [string, string, string]; keyUrl?: string; note: string }[] = [
  { id: 'deepseek', name: 'DeepSeek', base: 'https://api.deepseek.com/v1', models: ['deepseek-v4-flash', 'deepseek-v4-pro', ''], keyUrl: 'https://platform.deepseek.com/api_keys', note: L('国内直连，按用量付费，价格低，日常分析够用', 'Pay as you go, low cost; plenty for everyday analysis') },
  { id: 'qwen', name: L('通义千问（阿里云百炼）', 'Qwen (Alibaba Cloud Model Studio)'), base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: ['qwen-flash', 'qwen-plus', ''], keyUrl: 'https://bailian.console.aliyun.com/?tab=model#/api-key', note: L('国内直连，新账号有免费额度', 'Works in mainland China; new accounts get free quota') },
  { id: 'kimi', name: L('Kimi（月之暗面）', 'Kimi (Moonshot AI)'), base: 'https://api.moonshot.cn/v1', models: ['', '', ''], keyUrl: 'https://platform.moonshot.cn/console/api-keys', note: L('国内直连；保存密钥后在下面「模型分工」里选模型', 'Works in mainland China; after saving the key, choose models under Model roles below') },
  { id: 'openai', name: 'OpenAI', base: 'https://api.openai.com/v1', models: ['gpt-4.1-mini', 'gpt-4.1', ''], keyUrl: 'https://platform.openai.com/api-keys', note: L('国内需要系统代理才能连上', 'Needs a system proxy in mainland China') },
  { id: 'newapi', name: L('New API / One API 网关', 'New API / One API gateway'), base: '', models: ['', '', ''], note: L('自建或中转站的 New API：填站点地址（会自动补 /v1），令牌在站点「令牌」页创建；保存后在下面选模型', 'Self-hosted or relay New API: enter the site address (/v1 is added automatically), create a token on its Tokens page, then pick models below') },
  { id: 'custom', name: L('其他（OpenAI 兼容接口）', 'Other (OpenAI-compatible)'), base: '', models: ['', '', ''], note: L('填服务商给的接口地址（通常以 /v1 结尾）和模型名', "Enter the provider's API address (usually ending in /v1) and model names") },
]
const CUSTOM = AI_PRESETS[AI_PRESETS.length - 1]
// 连接测试结果的前缀：显示颜色按它判断
const TEST_OK = L('已连接', 'Connected')
const TEST_FAIL = L('失败', 'Failed')

/** AI 页右侧控件统一宽度：选择框、地址、密钥、模型名上下对齐 */
const CTRL = 320
// 窄窗口时一起缩（盖掉 .field.inset 默认的 max-width: 46%，否则输入框和选择框宽度不一样）
const COL = { width: CTRL, maxWidth: '50%', flex: 'none' } as const

const hostOf = (u: string) => { try { return new URL(u).host } catch { return u } }
// New API 的 OpenAI 兼容接口在 /v1 下；用户常只填站点首页地址
const withV1 = (u: string) => { try { const x = new URL(u); return x.pathname === '/' || x.pathname === '' ? `${x.origin}/v1` : u.replace(/\/+$/, '') } catch { return u } }

function Ai() {
  const s = useApp()
  const st = s.settings!
  const [key, setKey] = useState('')
  const [hasKey, setHasKey] = useState<boolean | null>(null)
  const [show, setShow] = useState(false)
  const [test, setTest] = useState<string>('')
  const [base, setBase] = useState(st.aiBase)
  const [models, setModels] = useState({ aiModel: st.aiModel, aiModelFine: st.aiModelFine, aiModelBackup: st.aiModelBackup })
  const [custom, setCustom] = useState(st.aiCustom ?? '')
  const [choices, setChoices] = useState<string[]>([])
  // 以存下来的选择为准；早期没存选择的按地址猜
  const preset = AI_PRESETS.find((p) => p.id === st.aiProvider) ?? AI_PRESETS.find((p) => p.base && p.base === st.aiBase) ?? (st.aiBase ? CUSTOM : undefined)
  const loadChoices = () => api.aiModels().then(setChoices).catch(() => setChoices([]))
  useEffect(() => { api.hasAiKey().then((k) => { setHasKey(k); if (k) loadChoices() }) }, [])
  // 地址、模型、密钥齐了才算配好（和后端 ai::configured 一致）
  const recheck = (k: boolean, b: string, m: string) => s.set({ aiConfigured: k && !!b.trim() && !!m.trim() })
  const runTest = async () => {
    setTest(L('测试中…', 'Testing…'))
    try { const r = await api.aiTest(); setTest(`${TEST_OK} · ${r.model} · ${r.ms} ms`) } catch (e) { setTest(L(`失败：${errText(e)}`, `Failed: ${errText(e)}`)) }
  }
  const pick = async (id: string) => {
    const p = AI_PRESETS.find((x) => x.id === id)!
    if (p.id === preset?.id) return
    // 换服务商：旧密钥是上一家的，不能发给新的一家
    if (hasKey && !await ask(L(`换成 ${p.name}？之前保存的密钥是上一家服务商的，会一并清除，需要填这家的新密钥。`, `Switch to ${p.name}? The saved key belongs to the previous provider and will be removed; you'll need a key from this one.`))) return
    if (hasKey) { await api.setAiKey(''); setHasKey(false); setChoices([]) }
    const m = { aiModel: p.models[0], aiModelFine: p.models[1], aiModelBackup: p.models[2] }
    setBase(p.base); setModels(m); setTest('')
    await s.saveSettings({ aiProvider: p.id, aiBase: p.base, ...m })
    recheck(false, p.base, m.aiModel)
  }
  const saveKey = async () => {
    if (!base.trim()) { s.toast(L('先填接口地址', 'Enter the API address first'), { kind: 'err' }); return }
    if (!hasKey) {
      const n = s.accounts.filter((a) => a.aiAllowed).length
      const auto = st.aiAuto && st.aiScope !== 'important'
      const scope = auto ? L(`新到的邮件（${st.aiScope === 'all' ? '全部' : '跳过通知和广告'}）会自动`, `new mail (${st.aiScope === 'all' ? 'all of it' : 'skipping notifications and ads'}) is automatically sent`) : L('你手动点「让 AI 分析」、起草回复时会', 'when you click Analyze with AI or draft a reply, the email is sent')
      const ok = await ask(L(`保存后 AI 开始工作：\n\n· ${scope}把发件人、主题和正文发到 ${hostOf(base)}，生成摘要、分类和待办\n· 涉及 ${n} 个邮箱，每天最多 ${st.aiDailyLimit} 封；可在本页「隐私与安全」里按邮箱关闭\n· 费用按这家服务的价格从你的账户扣，Kojoo Mail 不经手\n\n确定保存吗？`, `AI starts working once you save:\n\n· The sender, subject and body of ${scope} to ${hostOf(base)} to create summaries, categories and to-dos\n· Covers ${n} mailbox${n === 1 ? '' : 'es'}, up to ${st.aiDailyLimit} emails a day; turn it off per mailbox under Privacy & security on this page\n· Usage is billed to your account at this provider's prices; Kojoo Mail never handles payment\n\nSave?`))
      if (!ok) return
    }
    try {
      const ok = await api.setAiKey(key)
      setKey(''); setHasKey(true); s.set({ aiConfigured: ok }); s.toast(L('密钥已保存', 'Key saved')); loadChoices(); runTest()
    } catch (e) { s.toast(L(`密钥没保存上：${errText(e)}`, `Couldn't save the key: ${errText(e)}`), { kind: 'err' }) }
  }
  // 改了接口地址（换了主机）：旧密钥不能发给新地址，先问再清掉
  const saveBase = async () => {
    const b = preset?.id === 'newapi' ? withV1(base.trim()) : base.trim()
    setBase(b)
    if (b === st.aiBase) return
    if (hasKey && hostOf(b) !== hostOf(st.aiBase)) {
      if (!await ask(L(`接口地址换成了 ${hostOf(b) || '空'}，原来的密钥是上一个地址的，会一并清除，需要重新填。继续吗？`, `The API address changed to ${hostOf(b) || '(empty)'}. The saved key belongs to the old address and will be removed; you'll need to enter it again. Continue?`))) { setBase(st.aiBase); return }
      await api.setAiKey(''); setHasKey(false); setChoices([]); setTest('')
    }
    await s.saveSettings({ aiBase: b })
    recheck(hasKey === true && hostOf(b) === hostOf(st.aiBase), b, models.aiModel)
  }
  return (
    <>
      <Head title={L('AI 与模型', 'AI & models')} lead={L('用你自己的密钥，接你选的模型服务。密钥只加密保存在这台电脑上；不填就不用 AI，只按本地规则分类。', 'Use your own key with the model service you choose. The key is stored encrypted on this computer only. Without one, AI is off and mail is sorted by local rules.')} />
      <section>
        <h2 className="gh">{L('模型服务', 'Model service')}</h2>
        <div className="group sq">
          <div className="gr" style={{ minHeight: 52 }}>
            <div>
              <label className="lbl" htmlFor="ai-pv">{L('服务商', 'Provider')}</label>
              {preset && <div className="sub">{preset.note}{preset.keyUrl && <> · <button className="btn link sm" style={{ height: 'auto', padding: 0, fontSize: 'inherit', verticalAlign: 'baseline', color: 'var(--navy)' }} onClick={() => api.openUrl(preset.keyUrl!)}>{L('获取密钥 ↗', 'Get a key ↗')}</button></>}</div>}
            </div>
            <select id="ai-pv" className="field" style={{ ...COL, height: 28, fontSize: 12.5 }} disabled={hasKey === null} value={preset?.id ?? ''} onChange={(e) => pick(e.target.value)}>
              {!preset && <option value="" disabled>{L('请选择', 'Choose…')}</option>}
              {AI_PRESETS.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>
          {preset && (
            <div className="gr"><label className="lbl" htmlFor="ai-base">{L('接口地址', 'API address')}</label>
              <input id="ai-base" autoCapitalize="off" autoCorrect="off" spellCheck={false} className="field inset mono" style={{ ...COL }} placeholder={preset.id === 'newapi' ? L('https://你的站点域名', 'https://your-site.example') : 'https://…/v1'} value={base} onChange={(e) => setBase(e.target.value)} onBlur={saveBase} />
            </div>
          )}
          {preset && (
            <div className="gr" style={{ minHeight: 52 }}>
              <div><label className="lbl" htmlFor="ai-key">{L('API 密钥', 'API key')}</label><div className="sub row" style={{ gap: 4 }}><Icon name="lock" size={12} />{hasKey ? L('已用系统加密保存在本机', 'Stored encrypted on this computer') : L('还没填', 'Not set')}</div></div>
              <div className="row" style={{ gap: 6, ...COL }}>
                {/* 显示 / 隐藏按钮放在输入框里，整组和上下的输入框一样宽 */}
                <div style={{ position: 'relative', flex: 1, minWidth: 0 }}>
                  <input id="ai-key" autoCapitalize="off" autoCorrect="off" spellCheck={false} type={show ? 'text' : 'password'} className="field inset mono" style={{ width: '100%', maxWidth: 'none', paddingRight: 30 }} placeholder={hasKey ? L('已保存，输入新的可替换', 'Saved; type a new one to replace') : 'sk-…'} value={key} onChange={(e) => setKey(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && key.trim() && saveKey()} />
                  <button className="tb" style={{ position: 'absolute', right: 2, top: 2, width: 24, height: 24 }} aria-label={show ? L('隐藏', 'Hide') : L('显示', 'Show')} onClick={() => setShow(!show)}><Icon name="eye" size={15} /></button>
                </div>
                <button className="btn sm sq" disabled={!key.trim()} onClick={saveKey}>{L('保存', 'Save')}</button>
                {hasKey && <button className="btn sm sq" onClick={async () => { if (!await ask(L('清除密钥？清除后不再调用 AI，只按本地规则分类。', 'Remove the key? AI will stop and mail will be sorted by local rules only.'))) return; await api.setAiKey(''); setHasKey(false); setChoices([]); setTest(''); recheck(false, base, models.aiModel) }}>{L('清除', 'Remove')}</button>}
              </div>
            </div>
          )}
          {preset && (
            <div className="gr">
              <span className="dot" style={{ background: test.startsWith(TEST_OK) ? 'var(--green)' : test.startsWith(TEST_FAIL) ? 'var(--accent)' : 'var(--ter)' }} />
              <span style={{ fontSize: 12.5, color: test.startsWith(TEST_FAIL) ? 'var(--accent-text)' : 'var(--sec)' }} className="grow truncate" title={test}>{test || (s.aiConfigured ? L('已配置', 'Configured') : L('未配置', 'Not configured'))}</span>
              <button className="btn sm sq" disabled={!hasKey} onClick={runTest}>{L('测试连接', 'Test connection')}</button>
            </div>
          )}
        </div>
      </section>
      <section>
        <h2 className="gh">{L('模型分工', 'Model roles')}</h2>
        <datalist id="ai-model-list">{choices.map((m) => <option key={m} value={m} />)}</datalist>
        <div className="group sq">
          {([['aiModel', L('日常分析', 'Everyday'), L('每封新邮件的摘要、分类、待办', 'Summary, category and to-dos for each new email')], ['aiModelFine', L('精细处理', 'Careful'), L('起草回复、点「重新生成」时；空着就用日常分析的', 'Drafting replies and Regenerate; uses the everyday model if empty')], ['aiModelBackup', L('备用', 'Backup'), L('上面的模型连不上时自动切换，可以空着', 'Used automatically when the models above are unreachable; optional')]] as const).map(([k, label, sub]) => (
            <div className="gr" key={k} style={{ minHeight: 52 }}><div><div className="lbl">{label}</div><div className="sub">{sub}</div></div>
              <input className="field inset mono" list="ai-model-list" autoCapitalize="off" autoCorrect="off" spellCheck={false} style={{ ...COL }} placeholder={choices.length ? L('点击选择或输入', 'Pick or type') : L('模型名', 'Model name')} value={models[k]} onChange={(e) => setModels({ ...models, [k]: e.target.value })} onBlur={() => { if (models[k] !== st[k]) { s.saveSettings({ [k]: models[k].trim() }); if (k === 'aiModel') recheck(!!hasKey, base, models.aiModel) } }} />
            </div>
          ))}
        </div>
      </section>
      <section>
        <h2 className="gh">{L('自动分析', 'Automatic analysis')}</h2>
        <div className="group sq">
          {/* 早期的「分析范围 → 不自动分析」（important）和开关是一回事：统一看成关 */}
          <div className="gr"><div><div className="lbl">{L('新邮件到达时自动分析', 'Analyze new mail automatically')}</div>{!(st.aiAuto && st.aiScope !== 'important') && <div className="sub">{L('关着时只在你点「让 AI 分析」、起草回复时调用 AI', 'When off, AI runs only when you click Analyze with AI or draft a reply')}</div>}</div>
            <Switch label={L('自动分析', 'Automatic analysis')} on={st.aiAuto && st.aiScope !== 'important'} onChange={(v) => s.saveSettings({ aiAuto: v, aiScope: v && st.aiScope === 'important' ? 'skip_bulk' : st.aiScope })} />
          </div>
          <div className="gr"><div><div className="lbl">{L('从邮件里自动生成待办', 'Create to-dos from emails')}</div><div className="sub">{st.aiTodos ? L('AI 分析邮件时，把需要你办的事列进「待办」', 'When AI analyzes an email, things you need to do go to To-dos') : L('已关闭：AI 不再往「待办」里加东西，只有你自己加的；已有的不受影响', 'Off: AI adds nothing to To-dos, only your own; existing ones stay')}</div></div>
            <Switch label={L('自动生成待办', 'Create to-dos automatically')} on={st.aiTodos} onChange={(v) => s.saveSettings({ aiTodos: v })} />
          </div>
          {st.aiAuto && st.aiScope !== 'important' && (
            <div className="gr"><span className="lbl">{L('分析范围', 'What to analyze')}</span><Seg small value={st.aiScope} onChange={(v) => s.saveSettings({ aiScope: v })} options={[['all', L('全部', 'Everything')], ['skip_bulk', L('跳过通知和广告', 'Skip notifications & ads')]]} /></div>
          )}
          <div className="gr"><span className="lbl">{L('每日上限', 'Daily limit')}</span>
            <div className="row" style={{ gap: 8, ...COL }}>
              <input type="number" className="field inset num" style={{ width: 90, textAlign: 'right' }} min={0} max={5000} value={st.aiDailyLimit} onChange={(e) => s.saveSettings({ aiDailyLimit: Number(e.target.value) || 0 })} />
              <span style={{ fontSize: 12.5, color: 'var(--sec)' }}>{L(`封 · 今天已用 ${s.aiUsedToday}`, `emails · ${s.aiUsedToday} used today`)}</span>
            </div>
          </div>
        </div>
      </section>
      <section>
        <h2 className="gh">{L('自定义要求', 'Custom instructions')}</h2>
        <div className="group sq">
          <div style={{ padding: '10px 14px 12px' }}>
            <div className="sub" style={{ marginBottom: 8 }}>{L('写下你的偏好，比如回复的语气、称呼习惯、更关注哪类信息。AI 写批注、起草回复和跟进邮件时会参考；空着就和原来一样。对之后分析的邮件生效，已有批注点「重新生成」才会更新。', 'Describe your preferences, such as reply tone, how to address people, or what to pay attention to. AI uses them when writing notes, drafting replies and follow-ups; leave empty to keep the default behavior. Applies to mail analyzed from now on; click Regenerate to update existing notes.')}</div>
            <textarea className="field" rows={4} maxLength={500} aria-label={L('自定义要求', 'Custom instructions')} style={{ height: 'auto', padding: '8px 12px', resize: 'vertical', lineHeight: 1.5, width: '100%' }} value={custom} onChange={(e) => setCustom(e.target.value)} onBlur={() => { if (custom.trim() !== (st.aiCustom ?? '')) s.saveSettings({ aiCustom: custom.trim() }) }} placeholder={L('例如：回复尽量简短，称呼对方用「您」；摘要里把金额和截止日期写在最前面', 'Example: keep replies short and polite; put amounts and deadlines first in the summary')} />
            <div className="sub" style={{ marginTop: 6, textAlign: 'right' }}>{custom.length} / 500</div>
          </div>
        </div>
      </section>
      <section>
        <h2 className="gh">{L('隐私与安全', 'Privacy & security')}</h2>
        <div className="group sq">
          {s.accounts.map((a) => (
            <div className="gr" key={a.id}>
              <span className="dot" style={{ background: a.color }} />
              <div className="grow"><div className="lbl">{L(`${a.label || a.email} 允许发给 AI`, `Allow AI for ${a.label || a.email}`)}</div>{!a.aiAllowed && <div className="sub">{L('已关闭：只用本地规则分类，内容不出这台电脑', 'Off: sorted by local rules only; content never leaves this computer')}</div>}</div>
              <Switch label={L(`${a.email} 允许发给 AI`, `Allow AI for ${a.email}`)} on={a.aiAllowed} onChange={async (v) => { await api.updateAccount(a.id, { aiAllowed: v }); s.refreshMeta() }} />
            </div>
          ))}
          <div className="gr" style={{ minHeight: 52 }}>
            <Icon name="lock" style={{ color: 'var(--sec)' }} />
            <div className="grow"><div className="lbl">{L('AI 只能起草，不能自动发送', 'AI can only draft, never send')}</div><div className="sub">{L('防止来信里夹带指令让 AI 代你发信，这一项不能关闭', "Stops instructions hidden in incoming mail from making AI send email for you. This can't be turned off")}</div></div>
            <span className="tag">{L('始终开启', 'Always on')}</span>
          </div>
        </div>
      </section>
      <section>
        <h2 className="gh">{L('外部 AI Agent（MCP）', 'External AI agents (MCP)')}</h2>
        <div className="group sq">
          <div className="gr" style={{ minHeight: 52 }}>
            <div className="grow"><div className="lbl">{L('允许 AI Agent 通过 MCP 读取邮件', 'Let AI agents read mail through MCP')}</div><div className="sub">{L('打开后，你在自己电脑上配置的 AI Agent（Claude Desktop、Cursor 等）可以搜索和读取这台电脑上已同步的邮件、AI 批注和待办。默认只能读；上面关了「允许发给 AI」的邮箱读不到。邮件内容会交给你的 Agent 所用的模型服务', 'When on, AI agents you set up on this computer (Claude Desktop, Cursor, etc.) can search and read synced mail, AI notes and to-dos here. Read only by default; mailboxes with “Allow AI” turned off above stay hidden. Mail content is passed to the model service your agent uses')}</div></div>
            <Switch label={L('允许 AI Agent 通过 MCP 读取邮件', 'Let AI agents read mail through MCP')} on={!!st.mcpRead} onChange={async (v) => {
              if (v && !await ask(L('打开后：\n\n· 你配置的 AI Agent 能读到允许发给 AI 的邮箱里、已同步到这台电脑的邮件、AI 批注和待办\n· 邮件内容会发给这个 Agent 自己用的模型服务\n· 随时可以在这里关掉，关掉后立刻生效\n\n确定打开吗？', 'Once on:\n\n· AI agents you set up can read the synced mail, AI notes and to-dos of mailboxes that allow AI\n· Mail content is sent to the model service the agent itself uses\n· You can turn this off here at any time; it takes effect immediately\n\nTurn it on?'))) return
              s.saveSettings(v ? { mcpRead: true } : { mcpRead: false, mcpWrite: false })
            }} />
          </div>
          {st.mcpRead && (
            <div className="gr" style={{ minHeight: 52 }}>
              <div className="grow"><div className="lbl">{L('允许 AI Agent 写草稿和整理邮件', 'Let AI agents write drafts and organize mail')}</div><div className="sub">{L('打开后，Agent 还可以把写好的信存进草稿（不会发出，要你在写信窗口看过后自己点发送）、标已读 / 未读、把邮件移到别的文件夹。不能发信、不能删除、不能移到「已删除」和「垃圾邮件」，草稿不能带附件和密送。要 Kojoo Mail 开着才办得了；打开或关掉后重启一下 Agent', 'When on, agents can also save emails as drafts (never sent: you review and send them yourself in the compose window), mark mail read or unread, and move mail to other folders. They can’t send, delete, or move mail to Trash or Junk, and drafts can’t carry attachments or Bcc. Kojoo Mail has to be running; restart your agent after changing this')}</div></div>
              <Switch label={L('允许 AI Agent 写草稿和整理邮件', 'Let AI agents write drafts and organize mail')} on={!!st.mcpWrite} onChange={async (v) => {
                if (v && !await ask(L('打开后，你配置的 AI Agent 可以：\n\n· 把信存进草稿（不会自己发出去）\n· 标已读 / 未读\n· 把邮件移到别的文件夹（不能删除）\n\n邮件里如果有人写了骗 AI 的话，Agent 可能会照着去移动邮件或写草稿，所以草稿发出前请看一眼收件人。随时可以在这里关掉。\n\n确定打开吗？', 'Once on, AI agents you set up can:\n\n· save emails as drafts (never send them)\n· mark mail read or unread\n· move mail to other folders (never delete)\n\nAn email written to trick an AI could make the agent move mail or write a draft, so check the recipients before you send a draft. You can turn this off here at any time.\n\nTurn it on?'))) return
                s.saveSettings({ mcpWrite: v })
              }} />
            </div>
          )}
          {st.mcpRead && <McpConfig />}
        </div>
      </section>
    </>
  )
}

function McpConfig() {
  const s = useApp()
  const text = JSON.stringify({ mcpServers: { kojoomail: { command: s.exePath || 'kojoomail', args: ['--mcp'] } } }, null, 2)
  const copy = async () => {
    let ok = false
    try {
      await navigator.clipboard.writeText(text)
      ok = true
    } catch {
      // 剪贴板接口用不了时退回老办法
      const t = document.createElement('textarea')
      t.value = text
      t.style.cssText = 'position:fixed;opacity:0'
      document.body.appendChild(t)
      t.select()
      try { ok = document.execCommand('copy') } catch { ok = false }
      t.remove()
    }
    if (ok) s.toast(L('已复制', 'Copied'), { ttl: 2500 })
    else s.toast(L('没复制成功，请手动选中复制', "Couldn't copy. Select the text and copy it manually."), { kind: 'err' })
  }
  return (
    <div style={{ padding: '10px 14px 12px' }}>
      <div className="row" style={{ gap: 8, marginBottom: 8 }}>
        <div className="sub grow">{L('把下面这段加进 Agent 的 MCP 配置里，然后重启 Agent', 'Add this to your agent MCP configuration, then restart the agent')}</div>
        <button className="btn sm sq" onClick={copy}>{L('复制', 'Copy')}</button>
      </div>
      <pre className="mono" style={{ margin: 0, background: 'var(--sunken)', padding: '8px 10px', borderRadius: 6, fontSize: 12, userSelect: 'text', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{text}</pre>
    </div>
  )
}

function NotifyPrivacy() {
  const s = useApp()
  const st = s.settings!
  return (
    <>
      <Head title={L('通知与隐私', 'Notifications & privacy')} lead={L('什么时候打扰你，以及邮件里的追踪图片。', 'When to interrupt you, and tracking images in email.')} />
      <section>
        <h2 className="gh">{L('新邮件通知', 'New mail notifications')}</h2>
        <div className="group sq">
          <div className="gr" style={{ minHeight: 56 }}><div><div className="lbl">{L('提醒哪些邮件', 'Notify me about')}</div><div className="sub">{L('「重点」= AI 判断要尽快处理的、询盘；没开 AI 时提醒所有非广告邮件', 'Important = inquiries and mail AI thinks needs attention soon. Without AI, all non-promotional mail')}</div></div>
            <Seg small value={st.notify} onChange={(v) => s.saveSettings({ notify: v })} options={[['important', L('只提醒重点', 'Important only')], ['all', L('全部', 'All')], ['none', L('不提醒', 'None')]]} />
          </div>
          {st.notify !== 'none' && (
            <div className="gr" style={{ minHeight: 56 }}><div><div className="lbl">{L('通知里显示主题和摘要', 'Show subject and summary')}</div><div className="sub">{L('关掉后只显示发件人，锁屏或共享屏幕时别人看不到邮件内容', 'When off, only the sender is shown, so nothing leaks on a lock screen or shared screen')}</div></div>
              <Switch label={L('通知里显示主题和摘要', 'Show subject and summary')} on={st.notifyPreview} onChange={(v) => s.saveSettings({ notifyPreview: v })} />
            </div>
          )}
          {IS_MAC && st.notify !== 'none' && (
            <div className="gr" style={{ minHeight: 56 }}><div><div className="lbl">{L('新邮件提示音', 'New mail sound')}</div><div className="sub">{L('来新邮件通知时响一声系统提示音', 'Play the system alert sound with new mail notifications')}</div></div>
              <Switch label={L('新邮件提示音', 'New mail sound')} on={st.notifySound} onChange={(v) => s.saveSettings({ notifySound: v })} />
            </div>
          )}
        </div>
      </section>
      <section>
        <h2 className="gh">{L('远程图片', 'Remote images')}</h2>
        <div className="group sq">
          <div className="gr" style={{ minHeight: 56 }}><div><div className="lbl">{L('邮件里的网络图片', 'Images from the web')}</div><div className="sub">{L('发件人可以通过图片知道你什么时候读了信', 'Senders can use images to see when you read their email')}</div></div>
            <Seg small value={st.remoteImages} onChange={(v) => s.saveSettings({ remoteImages: v })} options={[['ask', L('每次手动显示', 'Ask each time')], ['always', L('总是显示', 'Always show')]]} />
          </div>
          <div className="gr"><div><div className="lbl">{L('撤销时间', 'Undo window')}</div><div className="sub">{L('发送、归档、删除后多少秒内可以撤销', 'How long you can undo after sending, archiving or deleting')}</div></div>
            <Seg small value={String(st.undoSendSecs)} onChange={(v) => s.saveSettings({ undoSendSecs: Number(v) })} options={[['0', L('不等待', 'Off')], ['5', L('5 秒', '5 sec')], ['10', L('10 秒', '10 sec')]]} />
          </div>
        </div>
      </section>
    </>
  )
}

function Keys() {
  const rows: [string, string][] = [
    [L('写邮件', 'New email'), 'C'], [L('搜索', 'Search'), L('Ctrl K 或 /', 'Ctrl K or /')], [L('全选列表', 'Select all'), 'Ctrl A'], [L('下一封 / 上一封', 'Next / previous'), 'J / K'], [L('回复', 'Reply'), 'R'], [L('全部回复', 'Reply all'), 'A'], [L('转发', 'Forward'), 'F'],
    [L('归档', 'Archive'), 'E'], [L('删除', 'Delete'), 'Del'], [L('标为重点', 'Mark important'), 'S'], [L('标为已读 / 未读', 'Mark read / unread'), 'U'], [L('发送', 'Send'), 'Ctrl ↵'], [L('设置', 'Settings'), 'Ctrl ,'], [L('关闭弹窗 / 取消选择', 'Close / clear selection'), 'Esc'],
  ]
  return (
    <>
      <Head title={L('快捷键', 'Shortcuts')} lead={L('邮件多的时候，用键盘最快。', 'With lots of mail, the keyboard is fastest.')} />
      <div className="group sq">
        {rows.map(([k, v]) => <div className="gr" key={k}><span className="lbl">{k}</span><span className="kbd">{keyText(v)}</span></div>)}
      </div>
    </>
  )
}

function About() {
  const s = useApp()
  const [checking, setChecking] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [importPath, setImportPath] = useState<string | null>(null)
  const [emlOpen, setEmlOpen] = useState(false)
  const updating = s.update?.phase === 'downloading' || s.update?.phase === 'installing'
  const pickBackup = async () => {
    const picked = await pickOpen({
      title: L('选择配置备份文件', 'Choose backup file'),
      filters: [{ name: 'Kojoo Mail Backup', extensions: ['kjm-backup'] }],
    }).catch(() => null)
    const p = Array.isArray(picked) ? picked[0] : picked
    if (p) setImportPath(p)
  }
  return (
    <>
      <Head title={L('关于', 'About')} lead={L('Kojoo Mail：所有邮箱，一个收件箱。', 'Kojoo Mail: all your mailboxes, one inbox.')} />
      <div className="group sq">
        <div className="gr"><span className="lbl">{L('版本', 'Version')}</span>
          <div className="row" style={{ gap: 8 }}>
            <span className="mono" style={{ fontSize: 12.5 }}>{s.version}</span>
            <button className="btn sm sq" disabled={checking || updating} onClick={async () => {
              setChecking(true)
              try {
                const u = await api.checkUpdate()
                if (!u) { s.toast(L('已经是最新版', "You're up to date")); return }
                s.offerUpdate(u.version, u.notes, true)
              } catch (e) { s.toast(errText(e), { kind: 'err' }) }
              finally { setChecking(false) }
            }}>{updating ? L('正在更新…', 'Updating…') : checking ? L('检查中…', 'Checking…') : L('检查更新', 'Check for updates')}</button>
          </div>
        </div>
        <div className="gr"><div><div className="lbl">{L('数据存在哪', 'Where your data lives')}</div><div className="sub mono">{L(`${DATA_DIR}（邮件缓存和设置），密码在${VAULT}`, `${DATA_DIR} (mail cache and settings); passwords in ${VAULT}`)}</div></div></div>
        <div className="gr"><div><div className="lbl">{L('后台资源', 'Background resources')}</div><div className="sub">{L('每个账号只保持一条连接，空闲时等服务器推送，不轮询；AI 一次只处理一封', 'One connection per account that waits for the server to push new mail, no polling; AI handles one email at a time')}</div></div></div>
        <div className="gr" style={{ minHeight: 52 }}>
          <div><div className="lbl">{L('遇到问题', 'Having trouble?')}</div><div className="sub">{L('导出连接、同步、发信的记录发给开发者。邮箱地址会打码，不含密码和邮件内容', 'Export connection, sync and sending logs to send to the developer. Addresses are masked; no passwords or mail content')}</div></div>
          <button className="btn sm sq" onClick={async () => { try { const p = await api.exportDiagnostics(); s.toast(L(`已保存：${p}`, `Saved: ${p}`)) } catch (e) { s.toast(errText(e), { kind: 'err' }) } }}>{L('导出诊断信息', 'Export diagnostics')}</button>
        </div>
        <div className="gr"><span className="lbl">{L('彻底退出', 'Quit completely')}</span><button className="btn sm sq" onClick={() => { getCurrentWindow().hide(); api.quit() }}>{L('退出 Kojoo Mail', 'Quit Kojoo Mail')}</button></div>
      </div>

      <section>
        <h2 className="gh">{L('备份与迁移', 'Backup & migration')}</h2>
        <div className="group sq">
          <div className="gr" style={{ minHeight: 56 }}>
            <div>
              <div className="lbl">{L('加密配置备份', 'Encrypted config backup')}</div>
              <div className="sub">{L('导出或导入应用设置、账号配置、邮件规则与发票项目（用自定义密码加密，不含邮件缓存）', 'Export or import settings, accounts, rules and invoice projects (encrypted with your password; excludes cached mail)')}</div>
            </div>
            <div className="row" style={{ gap: 6, flex: 'none' }}>
              <button className="btn sm sq" onClick={() => setExportOpen(true)}>{L('导出…', 'Export…')}</button>
              <button className="btn sm sq" onClick={pickBackup}>{L('导入…', 'Import…')}</button>
            </div>
          </div>
          <div className="gr" style={{ minHeight: 56 }}>
            <div>
              <div className="lbl">{L('导入 .eml 邮件', 'Import .eml emails')}</div>
              <div className="sub">{L('把本地 .eml 文件（或整个文件夹）通过 IMAP 上传到指定邮箱文件夹，并自动同步回来', 'Upload local .eml files (or a folder) to an account folder via IMAP and sync them back')}</div>
            </div>
            <button className="btn sm sq" disabled={!s.accounts.length} onClick={() => setEmlOpen(true)}>{L('导入 .eml…', 'Import .eml…')}</button>
          </div>
        </div>
      </section>

      {exportOpen && <ExportBackupSheet onClose={() => setExportOpen(false)} />}
      {importPath && <ImportBackupSheet path={importPath} onClose={() => setImportPath(null)} />}
      {emlOpen && <ImportEmlSheet onClose={() => setEmlOpen(false)} />}
    </>
  )
}

function ExportBackupSheet({ onClose }: { onClose: () => void }) {
  const s = useApp()
  const [pwd, setPwd] = useState('')
  const [pwd2, setPwd2] = useState('')
  const [includeSecrets, setIncludeSecrets] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const run = async () => {
    if (busy) return
    if ([...pwd].length < 6) { setErr(L('密码至少需要 6 个字符', 'Password must be at least 6 characters')); return }
    if (pwd !== pwd2) { setErr(L('两次输入的密码不一致', 'Passwords do not match')); return }
    setErr('')
    setBusy(true)
    try {
      const stamp = new Date().toISOString().slice(0, 10)
      const dest = await pickSave({
        title: L('保存加密配置备份', 'Save encrypted backup'),
        defaultPath: `KojooMail-backup-${stamp}.kjm-backup`,
        filters: [{ name: 'Kojoo Mail Backup', extensions: ['kjm-backup'] }],
      }).catch(() => null)
      if (!dest) return
      const sum = await api.exportBackup(dest, pwd, includeSecrets)
      s.toast(L(
        `已导出备份：${sum.accounts} 个账号、${sum.rules} 条规则、${sum.invoiceProjects} 个发票项目${sum.hasSecrets ? '（含密码/密钥）' : ''}`,
        `Backup exported: ${sum.accounts} accounts, ${sum.rules} rules, ${sum.invoiceProjects} invoice projects${sum.hasSecrets ? ' (with secrets)' : ''}`,
      ), { ttl: 6000 })
      onClose()
    } catch (e) {
      setErr(errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Sheet onClose={() => { if (!busy) onClose() }} label={L('导出加密配置', 'Export encrypted backup')} className="narrow">
      <div className="sh-head">
        <div className="grow"><h1>{L('导出加密配置', 'Export encrypted backup')}</h1></div>
        <button className="tb" aria-label={L('关闭', 'Close')} disabled={busy} onClick={onClose}><Icon name="x" /></button>
      </div>
      <div className="sh-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <p className="hint" style={{ margin: 0 }}>{L('文件使用 AES-256 + HMAC-SHA256 加密。请牢记这个密码，忘记后无法恢复备份内容。', 'Encrypted with AES-256 + HMAC-SHA256. Keep this password safe — it cannot be recovered.')}</p>
        <div>
          <label className="label">{L('备份密码（至少 6 位）', 'Backup password (at least 6 characters)')}</label>
          <input className="field" type="password" autoFocus value={pwd} onChange={(e) => setPwd(e.target.value)} autoCapitalize="off" autoCorrect="off" spellCheck={false} />
        </div>
        <div>
          <label className="label">{L('确认密码', 'Confirm password')}</label>
          <input className="field" type="password" value={pwd2} onChange={(e) => setPwd2(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) run() }} autoCapitalize="off" autoCorrect="off" spellCheck={false} />
        </div>
        <div className="group sq">
          <div className="gr" style={{ minHeight: 54 }}>
            <div>
              <div className="lbl">{L('包含密码、授权与 AI 密钥', 'Include passwords, tokens & AI key')}</div>
              <div className="sub">{L('换机免重填；不勾选时导入后需逐个重新填密码/重新登录', 'Skip re-entering on a new device; leave off for extra safety')}</div>
            </div>
            <Switch label={L('包含密码与密钥', 'Include secrets')} on={includeSecrets} onChange={setIncludeSecrets} />
          </div>
        </div>
        {err && <div className="err">{err}</div>}
      </div>
      <div className="sh-foot">
        <span className="grow" />
        <button className="btn sq" disabled={busy} onClick={onClose}>{L('取消', 'Cancel')}</button>
        <button className="btn primary sq" disabled={busy || !pwd} onClick={run}>{busy ? L('正在加密…', 'Encrypting…') : L('选择位置并导出', 'Choose file & export')}</button>
      </div>
    </Sheet>
  )
}

function ImportBackupSheet({ path, onClose }: { path: string; onClose: () => void }) {
  const s = useApp()
  const [pwd, setPwd] = useState('')
  const [summary, setSummary] = useState<BackupSummary | null>(null)
  const [applySettings, setApplySettings] = useState(true)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const baseName = path.split(/[\\/]/).pop() || path

  const peek = async () => {
    if (busy || !pwd) return
    setBusy(true)
    setErr('')
    try {
      setSummary(await api.peekBackup(path, pwd))
    } catch (e) {
      setErr(errText(e))
    } finally {
      setBusy(false)
    }
  }

  const doImport = async () => {
    if (busy || !summary) return
    setBusy(true)
    setErr('')
    try {
      const r = await api.importBackup(path, pwd, applySettings)
      // 跳过 boot 的自动强刷：避免打断最小化写信草稿、撤销发送倒计时或更新下载，也避免吞掉导入完成提示
      const langChanged = await s.boot({ skipLangReload: true })
      const warn = r.secretWarnings > 0 ? L(`（有 ${r.secretWarnings} 条凭据未写入系统凭据库，请手动重填）`, ` (${r.secretWarnings} credentials failed to save)`) : ''
      const cur = useApp.getState()
      const updating = cur.update?.phase === 'downloading' || cur.update?.phase === 'installing'
      const canReloadNow = langChanged && !cur.compose && pendingSends.n === 0 && !updating
      const langNote = langChanged ? (canReloadNow ? '' : L('；界面语言将在下次启动时生效', '; language takes effect on next launch')) : ''
      s.toast(L(
        `导入完成：新增 ${r.accountsAdded} 个账号（跳过已有 ${r.accountsSkipped}）、${r.rulesAdded} 条规则、${r.invoiceProjectsAdded} 个发票项目${r.secretsRestored ? `、恢复 ${r.secretsRestored} 条凭据` : ''}${warn}${langNote}`,
        `Imported: ${r.accountsAdded} accounts (${r.accountsSkipped} skipped), ${r.rulesAdded} rules, ${r.invoiceProjectsAdded} invoice projects${r.secretsRestored ? `, ${r.secretsRestored} credentials` : ''}${warn}${langNote}`,
      ), {
        ttl: 9000,
        ...(canReloadNow ? {
          action: {
            label: L('切换语言', 'Reload language'),
            run: async () => {
              const st = useApp.getState()
              if (st.compose || pendingSends.n > 0 || st.update?.phase === 'downloading' || st.update?.phase === 'installing') {
                st.toast(L('语言已保存，下次启动时生效', 'Language saved. Takes effect on next launch'))
                return
              }
              syncLang(await api.uiLang())
            },
          },
        } : {}),
      })
      onClose()
    } catch (e) {
      setErr(errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Sheet onClose={() => { if (!busy) onClose() }} label={L('导入配置备份', 'Import config backup')} className="narrow">
      <div className="sh-head">
        <div className="grow"><h1>{L('导入配置备份', 'Import config backup')}</h1><p className="hint mono truncate" style={{ margin: '4px 0 0' }}>{baseName}</p></div>
        <button className="tb" aria-label={L('关闭', 'Close')} disabled={busy} onClick={onClose}><Icon name="x" /></button>
      </div>
      <div className="sh-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {!summary ? (
          <>
            <div>
              <label className="label">{L('备份密码', 'Backup password')}</label>
              <input className="field" type="password" autoFocus value={pwd} onChange={(e) => setPwd(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) peek() }} autoCapitalize="off" autoCorrect="off" spellCheck={false} />
            </div>
            <p className="hint" style={{ margin: 0 }}>{L('先验证并预览备份里的内容，确认后才会写入。已存在的同邮箱账号会自动跳过，不会覆盖。', 'We will preview what is inside before writing anything. Existing accounts with the same email are skipped, never overwritten.')}</p>
          </>
        ) : (
          <>
            <div className="group sq">
              <div className="gr"><span className="lbl">{L('导出时间', 'Exported')}</span><span className="mono" style={{ fontSize: 12, color: 'var(--sec)' }}>{fullTime(summary.exportedAt)}{summary.appVersion ? ` · v${summary.appVersion}` : ''}</span></div>
              <div className="gr"><span className="lbl">{L('邮箱账号', 'Accounts')}</span><span style={{ fontSize: 12.5, color: 'var(--sec)' }}>{L(`共 ${summary.accounts} 个（新增 ${Math.max(0, summary.accounts - summary.existingAccounts)}，跳过已有 ${summary.existingAccounts}）`, `${summary.accounts} total (${Math.max(0, summary.accounts - summary.existingAccounts)} new, ${summary.existingAccounts} existing skipped)`)}</span></div>
              <div className="gr"><span className="lbl">{L('邮件规则', 'Mail rules')}</span><span className="mono" style={{ fontSize: 12.5 }}>{summary.rules}</span></div>
              <div className="gr"><span className="lbl">{L('发票项目', 'Invoice projects')}</span><span className="mono" style={{ fontSize: 12.5 }}>{summary.invoiceProjects}</span></div>
              <div className="gr"><span className="lbl">{L('密码与密钥', 'Secrets')}</span><span style={{ fontSize: 12.5, color: 'var(--sec)' }}>{summary.hasSecrets ? L('包含（只写入新增账号及 AI 密钥）', 'Included (new accounts & AI key)') : L('不包含（导入后需手动填密码）', 'Not included')}</span></div>
            </div>
            {summary.hasSettings && (
              <div className="group sq">
                <div className="gr" style={{ minHeight: 50 }}>
                  <div>
                    <div className="lbl">{L('同时覆盖应用设置', 'Overwrite app settings')}</div>
                    <div className="sub">{L('主题、字体、通知、代理、AI 模型配置等', 'Theme, font size, notifications, proxy, AI model settings')}</div>
                  </div>
                  <Switch label={L('同时覆盖应用设置', 'Overwrite app settings')} on={applySettings} onChange={setApplySettings} />
                </div>
              </div>
            )}
          </>
        )}
        {err && <div className="err">{err}</div>}
      </div>
      <div className="sh-foot">
        <span className="grow" />
        <button className="btn sq" disabled={busy} onClick={onClose}>{L('取消', 'Cancel')}</button>
        {!summary ? (
          <button className="btn primary sq" disabled={busy || !pwd} onClick={peek}>{busy ? L('正在解密…', 'Decrypting…') : L('下一步', 'Next')}</button>
        ) : (
          <button className="btn primary sq" disabled={busy} onClick={doImport}>{busy ? L('正在导入…', 'Importing…') : L('确认导入', 'Import now')}</button>
        )}
      </div>
    </Sheet>
  )
}

function ImportEmlSheet({ onClose }: { onClose: () => void }) {
  const s = useApp()
  const [accountId, setAccountId] = useState<number>(s.accounts[0]?.id ?? 0)
  const folders = useMemo(
    () => s.folders.filter((f) => f.accountId === accountId && f.role !== 'drafts'),
    [s.folders, accountId],
  )
  const [folderId, setFolderId] = useState<number>(0)
  const [paths, setPaths] = useState<string[]>([])
  const [markRead, setMarkRead] = useState(true)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [out, setOut] = useState<ImportEmlOut | null>(null)

  useEffect(() => {
    if (!folders.some((f) => f.id === folderId)) {
      const def = folders.find((f) => f.role === 'inbox') ?? folders[0]
      setFolderId(def?.id ?? 0)
    }
  }, [folders, folderId])

  const pickFiles = async () => {
    const r = await pickOpen({
      multiple: true,
      title: L('选择 .eml 邮件文件', 'Choose .eml files'),
      filters: [{ name: 'Email (.eml)', extensions: ['eml'] }],
    }).catch(() => null)
    if (!r) return
    const list = Array.isArray(r) ? r : [r]
    setPaths((prev) => [...new Set([...prev, ...list])])
    setOut(null)
    setErr('')
  }

  const pickFolder = async () => {
    const r = await pickOpen({
      directory: true,
      title: L('选择包含 .eml 的文件夹', 'Choose a folder containing .eml files'),
    }).catch(() => null)
    const dir = Array.isArray(r) ? r[0] : r
    if (!dir) return
    setPaths((prev) => [...new Set([...prev, dir])])
    setOut(null)
    setErr('')
  }

  const run = async () => {
    if (busy || !accountId || !folderId || !paths.length) return
    setBusy(true)
    setErr('')
    setOut(null)
    try {
      const res = await api.importEml(accountId, folderId, paths, markRead)
      setOut(res)
      const truncNote = res.truncated ? L('（超过 500 封上限，本次仅处理前 500 封）', ' (reached 500-email batch limit; remaining files were skipped)') : ''
      if (res.imported > 0) {
        s.toast(L(
          `已导入 ${res.imported} 封邮件${res.failed ? `（${res.failed} 封失败）` : ''}${truncNote}，正在同步该文件夹`,
          `Imported ${plural(res.imported, '', 'email')}${res.failed ? ` (${res.failed} failed)` : ''}${truncNote}. Syncing folder…`,
        ), { ttl: 8000 })
      }
      // 部分失败时仅保留失败文件路径，避免用户点重试时重复上传已成功的邮件
      if (res.failed > 0 && res.failedPaths.length > 0) {
        setPaths(res.failedPaths)
      }
      if (res.failed === 0 && !res.truncated) onClose()
    } catch (e) {
      setErr(errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Sheet onClose={() => { if (!busy) onClose() }} label={L('导入 .eml 邮件', 'Import .eml emails')} className="narrow">
      <div className="sh-head">
        <div className="grow"><h1>{L('导入 .eml 邮件', 'Import .eml emails')}</h1></div>
        <button className="tb" aria-label={L('关闭', 'Close')} disabled={busy} onClick={onClose}><Icon name="x" /></button>
      </div>
      <div className="sh-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div>
          <label className="label">{L('目标邮箱', 'Target account')}</label>
          <select className="field" disabled={busy} value={accountId} onChange={(e) => setAccountId(Number(e.target.value))}>
            {s.accounts.map((a) => <option key={a.id} value={a.id}>{accountLabel(a)} ({a.email})</option>)}
          </select>
        </div>
        <div>
          <label className="label">{L('目标文件夹', 'Target folder')}</label>
          <select className="field" disabled={busy || !folders.length} value={folderId} onChange={(e) => setFolderId(Number(e.target.value))}>
            {folders.length === 0
              ? <option value={0}>{L('该邮箱尚未同步文件夹', 'No synced folders yet')}</option>
              : folders.map((f) => <option key={f.id} value={f.id}>{folderName(f)}{f.path !== f.name ? ` (${f.path})` : ''}</option>)}
          </select>
        </div>
        <div className="group sq">
          <div className="gr" style={{ minHeight: 46 }}>
            <span className="lbl">{L('导入后标为已读', 'Mark imported as read')}</span>
            <Switch label={L('导入后标为已读', 'Mark imported as read')} on={markRead} onChange={setMarkRead} />
          </div>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <button type="button" className="btn sm sq" disabled={busy} onClick={pickFiles}>{L('选择 .eml 文件…', 'Pick .eml files…')}</button>
          <button type="button" className="btn sm sq" disabled={busy} onClick={pickFolder}>{L('选择文件夹…', 'Pick folder…')}</button>
          {paths.length > 0 && <button type="button" className="btn link sm" disabled={busy} onClick={() => { setPaths([]); setOut(null) }}>{L('清空', 'Clear')}</button>}
        </div>
        {paths.length > 0 && (
          <div className="hint mono" style={{ margin: 0, maxHeight: 110, overflowY: 'auto', background: 'var(--sunken)', padding: '8px 10px', borderRadius: 8 }}>
            {paths.map((p) => <div key={p} className="truncate" title={p}>{p}</div>)}
          </div>
        )}
        <p className="hint" style={{ margin: 0 }}>{L('单次最多导入 500 封、单封上限 50 MB。会上传到服务器对应文件夹，其他设备也能看到。', 'Up to 500 emails per batch (50 MB each). Messages are uploaded to the server folder via IMAP so other devices see them too.')}</p>
        {err && <div className="err">{err}</div>}
        {out && out.truncated && (
          <div className="hint" style={{ margin: 0, color: 'var(--amber-text)' }}>
            {L('所选范围超过 500 封上限，本次仅处理了前 500 封，其余请分批选择导入。', 'Selection exceeded 500 emails. Only the first 500 were processed; import the rest in another batch.')}
          </div>
        )}
        {out && out.failed > 0 && (
          <div className="err" style={{ maxHeight: 110, overflowY: 'auto' }}>
            <div>{L(`成功 ${out.imported} 封，失败 ${out.failed} 封（列表已自动只保留失败项，可直接重试）：`, `${out.imported} imported, ${out.failed} failed (list updated to failed files only):`)}</div>
            {out.errors.map((m, i) => <div key={i} className="mono" style={{ fontSize: 11.5 }}>{m}</div>)}
          </div>
        )}
      </div>
      <div className="sh-foot">
        <span className="grow" />
        <button className="btn sq" disabled={busy} onClick={onClose}>{L('关闭', 'Close')}</button>
        <button className="btn primary sq" disabled={busy || !folderId || !paths.length} onClick={run}>{busy ? L('正在上传…', 'Uploading…') : L('开始导入', 'Start import')}</button>
      </div>
    </Sheet>
  )
}
