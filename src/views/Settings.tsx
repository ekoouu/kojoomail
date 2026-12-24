import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { open as pickOpen, save as pickSave } from '@tauri-apps/plugin-dialog'
import { ask } from '../lib/ask'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { Icon } from '../icons'
import { pendingSends, useApp } from '../store'
import { api, errText, FOCUS_CATS, type Account, type BackupSummary, type ImportEmlOut } from '../lib/api'
import { ACCOUNT_COLORS, accountLabel, ago, fullTime, initials } from '../lib/format'
import { MdView, Seg, Sheet, Switch } from '../ui'
import { AiServices } from './AiServices'
import { GuideContent } from './Guide'
import { Rules } from './Rules'
import { folderName } from './Sidebar'
import { DATA_DIR, IS_MAC, TRAY, VAULT, keyText } from '../lib/platform'
import { L, catLabel, plural, syncLang } from '../lib/i18n'
import { foldImages, imageName, unfoldImages } from '../lib/md'
import { signatureImage } from '../lib/sigimg'
import { AboutCommunitySection } from './Community'
import { NotificationSettings } from './NotificationSettings'
import { PrivacyNetwork, ProxyCustomFields } from './PrivacyNetwork'

// 侧栏 4 分组（9 个独立设置页），按使用心智分组，避免单项塞满
const GROUPS: [string, [string, string, string][]][] = [
  [L('常规', 'General'), [['general', 'gear', L('通用与外观', 'General & appearance')], ['accounts', 'mail', L('账号', 'Accounts')]]],
  [L('智能与自动化', 'Smart & automation'), [['ai', 'sparkle', L('AI 与模型', 'AI & models')], ['rules', 'sliders', L('邮件规则', 'Mail rules')]]],
  [L('提醒与安全', 'Alerts & security'), [['notify', 'bell', L('通知与提醒', 'Notifications & alerts')], ['privacy', 'shield', L('隐私与网络', 'Privacy & network')]]],
  [L('帮助与关于', 'Help & about'), [['keys', 'keyboard', L('快捷键', 'Shortcuts')], ['guide', 'doc', L('使用教程', 'Guide')], ['about', 'info', L('关于', 'About')]]],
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
          {tab === 'rules' && <Rules />}
          {tab === 'notify' && <NotificationSettings />}
          {tab === 'privacy' && <PrivacyNetwork />}
          {tab === 'keys' && <Keys />}
          {tab === 'guide' && <><Head title={L('使用教程', 'Guide')} lead={L('五分钟了解 Kojoo Mail 的全部常用能力。', 'Learn everything Kojoo Mail does in five minutes.')} /><GuideContent /></>}
          {tab === 'about' && <About />}
        </div>
      </main>
    </div>
  )
}

const Head = ({ title, lead }: { title: string; lead?: string }) => <div><h1>{title}</h1>{lead && <p className="lead">{lead}</p>}</div>

function ThemeThumb({ mode }: { mode: 'light' | 'dark' | 'system' }) {
  const half = (cls: 'l' | 'd') => (
    <span className={`tm-half ${cls}`}>
      <span className="tm-side">
        <span className="tm-dot" />
        <span className="tm-bar a" />
        <span className="tm-bar" />
        <span className="tm-bar s" />
      </span>
      <span className="tm-body">
        <span className="tm-head" />
        <span className="tm-line w" />
        <span className="tm-line" />
        <span className="tm-line s" />
      </span>
    </span>
  )
  return (
    <span className={`tm-frame sq ${mode}`}>
      {mode === 'light' && half('l')}
      {mode === 'dark' && half('d')}
      {mode === 'system' && (
        <>
          <span className="tm-split left">{half('l')}</span>
          <span className="tm-split right">{half('d')}</span>
        </>
      )}
    </span>
  )
}

function General() {
  const s = useApp()
  const st = s.settings!
  const save = s.saveSettings
  return (
    <>
      <Head title={L('通用与外观', 'General & appearance')} lead={L('语言、主题配色、排版字号和启动方式。', 'Language, theme, typography and startup preferences.')} />
      <section>
        <h2 className="gh">{L('外观主题', 'Appearance')}</h2>
        <div className="group sq" style={{ padding: '16px 16px 14px' }}>
          <div className="theme-grid">
            {([['light', L('浅色', 'Light')], ['dark', L('深色', 'Dark')], ['system', L('跟随系统', 'System')]] as const).map(([k, label]) => {
              const on = st.theme === k
              return (
                <button key={k} type="button" className={`theme-card${on ? ' on' : ''}`} aria-pressed={on} onClick={() => save({ theme: k })}>
                  <ThemeThumb mode={k} />
                  <span className="theme-lbl">
                    {on && <Icon name="check" size={12} />}
                    {label}
                  </span>
                </button>
              )
            })}
          </div>
        </div>
      </section>
      <section>
        <h2 className="gh">{L('语言与排版', 'Language & typography')}</h2>
        <div className="group sq">
          <div className="gr set-gr">
            <span className="set-row-ico sq"><Icon name="translate" size={16} /></span>
            <div className="grow">
              <div className="lbl">{L('界面语言', 'Interface language')}</div>
              <div className="sub">{L('AI 摘要、要点与简报跟随此语言；建议回复自动跟随来信语言', 'AI summaries and digest follow this language; reply drafts follow the sender')}</div>
            </div>
            <Seg small value={st.language ?? 'auto'} onChange={(v) => save({ language: v })} options={[['auto', L('跟随系统', 'System')], ['zh', '中文'], ['en', 'English']]} />
          </div>
          <div style={{ padding: '14px 16px', borderTop: '.5px solid var(--line-2)' }}>
            <div className="row"><label htmlFor="fs" className="lbl" style={{ fontSize: 13.5 }}>{L('正文字号', 'Body text size')}</label><span className="num" style={{ marginLeft: 'auto', fontSize: 12.5, color: 'var(--sec)' }}>{st.fontSize} px{st.fontSize === 13 ? L(' · 标准', ' · Default') : ''}</span></div>
            <div className="row" style={{ marginTop: 10, gap: 12 }}>
              <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--sec)' }}>A</span>
              <input id="fs" type="range" min={12} max={16} step={0.5} value={st.fontSize} onChange={(e) => save({ fontSize: Number(e.target.value) })} style={{ flex: 1, accentColor: 'var(--navy)' }} />
              <span style={{ fontSize: 17, fontWeight: 600, color: 'var(--sec)' }}>A</span>
            </div>
            <div className="sq" style={{ marginTop: 12, padding: '12px 14px', borderRadius: 8, background: 'var(--sunken)', boxShadow: 'inset 0 0 0 .5px var(--line-2)' }}>
              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--sec)', marginBottom: 4 }}>{L('实时预览', 'Live preview')}</div>
              <div style={{ fontSize: st.fontSize, lineHeight: 1.6, color: 'var(--ink-2)' }}>Thank you for your inquiry. We can supply 2,000 sets with FSC certification. 感谢询价，我们可以提供 2,000 套带 FSC 认证的竹餐具。</div>
            </div>
            <div className="hint">{L('作用于读信和写信正文。', 'Applies to reading and composing body text. ')}{IS_MAC ? '' : L('整体缩放界面请用 Ctrl + 加号 / 减号。', 'Use Ctrl + / - to zoom the whole interface.')}</div>
          </div>
          <div className="gr set-gr">
            <span className="set-row-ico sq"><Icon name="lines" size={16} /></span>
            <div className="grow">
              <div className="lbl">{L('列表信息密度', 'List density')}</div>
              <div className="sub">{L('控制邮件列表每行的上下留白', 'Adjust vertical spacing of email rows')}</div>
            </div>
            <Seg small value={st.density} onChange={(v) => save({ density: v })} options={[['compact', L('紧凑', 'Compact')], ['standard', L('标准', 'Default')], ['cozy', L('宽松', 'Comfortable')]]} />
          </div>
          <div className="gr set-gr">
            <span className="set-row-ico sq"><Icon name="doc" size={16} /></span>
            <div className="grow">
              <div className="lbl">{L('邮件标题用宋体', 'Serif email subjects')}</div>
              <div className="sub">{L('读信页标题使用衬线字体，提升长文阅读感', 'Use a serif typeface for reading-pane subject headers')}</div>
            </div>
            <Switch label={L('邮件标题用宋体', 'Serif email subjects')} on={st.serifTitles} onChange={(v) => save({ serifTitles: v })} />
          </div>
          <div className="gr set-gr">
            <span className="set-row-ico sq"><Icon name="chat" size={16} /></span>
            <div className="grow">
              <div className="lbl">{L('按会话显示', 'Conversation view')}</div>
              <div className="sub">{L('同一来回的邮件合成一行，点开按时间看整串；回复、删除仍只针对单封', 'Group replies into one row; actions still apply to a single email at a time')}</div>
            </div>
            <Switch label={L('按会话显示', 'Conversation view')} on={!!st.conversationView} onChange={(v) => save({ conversationView: v })} />
          </div>
        </div>
      </section>
      <section>
        <h2 className="gh">{L('启动与托盘', 'Startup & tray')}</h2>
        <div className="group sq">
          {!s.portable && (
            <div className="gr set-gr">
              <span className="set-row-ico sq"><Icon name="refresh" size={16} /></span>
              <div className="grow">
                <div className="lbl">{L('开机自动启动', 'Start at login')}</div>
                <div className="sub">{L(`启动后自动静默收信并驻留在${TRAY}`, `Start silently in the ${TRAY} to receive mail in the background`)}</div>
              </div>
              <Switch label={L('开机自动启动', 'Start at login')} on={st.autostart} onChange={(v) => save({ autostart: v })} />
            </div>
          )}
          <div className="gr set-gr">
            <span className="set-row-ico sq"><Icon name="minus" size={16} /></span>
            <div className="grow">
              <div className="lbl">{L(`关闭窗口时缩到${TRAY}`, `Keep running in the ${TRAY} when closed`)}</div>
              <div className="sub">{L('后台继续收信并提醒；彻底退出请', 'Keeps checking for mail. To quit completely, ')}{IS_MAC ? L('按 ⌘Q', 'press ⌘Q') : L('右键托盘图标选「退出」', 'right-click the tray icon and choose Quit')}</div>
            </div>
            <Switch label={L('关闭窗口时缩到托盘', `Keep running in the ${TRAY} when closed`)} on={st.closeToTray} onChange={(v) => save({ closeToTray: v })} />
          </div>
          {s.accounts.length > 1 && (
            <div className="gr set-gr">
              <span className="set-row-ico sq"><Icon name="send" size={16} /></span>
              <div className="grow">
                <div className="lbl">{L('默认发件账号', 'Default sending account')}</div>
                <div className="sub">{L('新建邮件时默认选中的发件邮箱', 'Account pre-selected when starting a new email')}</div>
              </div>
              <select className="field" style={{ width: 'auto', height: 28, fontSize: 12.5 }} value={st.defaultAccount ?? s.accounts[0]?.id} onChange={(e) => save({ defaultAccount: Number(e.target.value) })}>
                {s.accounts.map((a) => <option key={a.id} value={a.id}>{a.label ? `${a.label} · ${a.email}` : a.email}</option>)}
              </select>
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
      <Head title={L('账号', 'Accounts')} lead={s.accounts.length > 1
        ? L('每个账号的名称、颜色、签名和登录密码。每行右边的箭头可以调整账号的先后顺序，左侧栏跟着变。', 'Name, color, signature and sign-in for each account. Use the arrows on the right of each row to reorder accounts; the sidebar follows.')
        : L('每个账号的名称、颜色、签名和登录密码。', 'Name, color, signature and sign-in for each account.')} />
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
  const [accPm, setAccPm] = useState<'global' | 'off' | 'custom'>(a.proxyMode ?? 'global')
  useEffect(() => setFocus(a.focus), [a.focus.join('|')])
  useEffect(() => { setAccPm(a.proxyMode ?? 'global') }, [a.proxyMode])
  const save = async (p: Parameters<typeof api.updateAccount>[1]): Promise<boolean> => {
    try { await api.updateAccount(a.id, p); await s.refreshMeta(); return true }
    catch (e) { s.toast(errText(e), { kind: 'err' }); return false }
  }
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
          <span className="acct-caps">
            <span className="tag">{!a.aiAllowed ? L('不用 AI', 'No AI') : a.aiLevel === 'classify' ? L('只分类', 'Classify') : L('AI 完整', 'AI Full')}</span>
            {a.proxyMode === 'custom' && <span className="tag navy">{L('独立代理', 'Proxy')}</span>}
            {a.notifyMode && a.notifyMode !== 'inherit' && (
              <span className="tag">{a.notifyMode === 'none' ? L('静音', 'Muted') : a.notifyMode === 'important' ? L('仅重点', 'Important') : a.notifyMode === 'all' ? L('全提醒', 'All alerts') : L('普通提醒', 'Regular')}</span>
            )}
          </span>
          <span className={`acct-state${bad ? ' bad' : st?.state === 'idle' || st?.state === 'syncing' ? ' ok' : ''}`}><i /><span className="truncate">{state}</span></span>
          <span className={`chev${open ? ' open' : ''}`}><Icon name="right" size={13} /></span>
        </button>
        <span className="acct-move">
          <button className="tb" disabled={!onUp} onClick={onUp} aria-label={L('上移', 'Move up')} title={L('上移', 'Move up')}><Icon name="up" size={15} /></button>
          <button className="tb" disabled={!onDown} onClick={onDown} aria-label={L('下移', 'Move down')} title={L('下移', 'Move down')}><Icon name="down" size={15} /></button>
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
        <div className="acct-sub-h">{L('通知与网络', 'Alerts & network')}</div>
        <div className="gr set-gr">
          <div className="grow"><div className="lbl">{L('新邮件提醒策略', 'Notification rule')}</div><div className="sub">{L('单独调整这个邮箱的提醒档位，不选则跟随「通知与提醒」全局设置', 'Override global notification scope for this mailbox')}</div></div>
          <select className="field" style={{ width: 'auto', minWidth: 120, height: 28, fontSize: 12.5 }} aria-label={L('账号通知策略', 'Account notification mode')} value={a.notifyMode ?? 'inherit'} onChange={(e) => void save({ notifyMode: e.target.value as Account['notifyMode'] })}>
            <option value="inherit">{L('跟随全局', 'Use global')}</option>
            <option value="all">{L('全部', 'All')}</option>
            <option value="normal">{L('普通', 'Regular')}</option>
            <option value="important">{L('仅重点', 'Important')}</option>
            <option value="none">{L('静音', 'Muted')}</option>
          </select>
        </div>
        <div className="gr set-gr">
          <div style={{ flex: '1 1 auto', minWidth: 0 }}><div className="lbl">{L('代理', 'Proxy')}</div><div className="sub">{L('可为这个邮箱单独指定代理或直连，例如国内邮箱直连、Gmail 走独立代理；修改后立即重连', 'Override the global proxy for this mailbox (e.g. direct for local mail, custom proxy for Gmail); reconnects immediately')}</div></div>
          <Seg small value={accPm} options={[['global', L('跟随全局', 'Global')], ['off', L('不用代理', 'Direct')], ['custom', L('自定义', 'Custom')]]} onChange={(v) => {
            setAccPm(v)
            if (v !== 'custom') void save({ proxyMode: v })
          }} />
        </div>
        {accPm === 'custom' && (
          <ProxyCustomFields
            accountId={a.id}
            savedAddr={a.proxyAddr ?? ''}
            savedUser={a.proxyUser ?? ''}
            hasPass={!!a.proxyHasPass}
            ariaPrefix={accountLabel(a)}
            onSaveAddr={(addr) => save({ proxyMode: 'custom', proxyAddr: addr })}
            onChanged={s.refreshMeta}
          />
        )}
        <div className="acct-sub-h">{L('服务器与账号管理', 'Server & danger zone')}</div>
        <div className="gr"><div><div className="lbl">{L('服务器', 'Servers')}</div><div className="sub mono">{a.imapHost}:{a.imapPort} · {a.smtpHost}:{a.smtpPort}</div></div>
          <button className="btn sm sq" onClick={() => s.set({ repairAccount: a.id })}>{a.auth === 'oauth' ? L('重新登录', 'Sign in again') : L('更换密码', 'Change password')}</button>
        </div>
        <div className="gr"><span className="lbl" style={{ color: 'var(--accent-text)' }}>{L('删除这个账号', 'Remove this account')}</span>
          <button className="btn sm sq danger" onClick={async () => {
            // 草稿和待办（含已完成记录）只存在本机，删账号会一起没掉：如实说明数量；统计失败时也明确提醒
            const n = await api.accountLocalOnly(a.id).catch(() => null)
            let lost = ''
            if (n === null) {
              lost = L('\n\n注意：未能统计该账号的本机草稿与待办数量；删除账号会永久清除该账号只保存在这台电脑上的草稿和待办记录（含已完成）。', '\n\nNote: couldn’t count local drafts/to-dos; removing this account permanently deletes all drafts and to-dos (including completed ones) stored only on this computer.')
            } else {
              const parts = [
                n.drafts ? L(`${n.drafts} 封没发出去的草稿`, `${n.drafts} unsent ${n.drafts === 1 ? 'draft' : 'drafts'}`) : '',
                n.todos ? L(`${n.todos} 条未完成待办`, `${n.todos} open ${n.todos === 1 ? 'to-do' : 'to-dos'}`) : '',
                n.doneTodos ? L(`${n.doneTodos} 条已完成待办记录`, `${n.doneTodos} completed ${n.doneTodos === 1 ? 'to-do' : 'to-dos'}`) : '',
              ].filter(Boolean)
              if (parts.length) {
                lost = L(`\n\n注意：这个邮箱的 ${parts.join('、')}只存在这台电脑上，会一起删除，删了找不回来。`, `\n\nNote: this account's ${parts.join(', ')} exist only on this computer and will be deleted for good.`)
              }
            }
            if (!await ask(L(`从 Kojoo Mail 里删除 ${a.email}？\n只删除这台电脑上的本地数据，服务器上的邮件不受影响。${lost}`, `Remove ${a.email} from Kojoo Mail?\nOnly local data on this computer is removed; mail on the server isn't affected.${lost}`))) return
            try { await api.removeAccount(a.id); await s.refreshMeta(); s.go({ kind: 'all' }) } catch (e) { s.toast(errText(e), { kind: 'err' }) }
          }}>{L('删除', 'Remove')}</button>
        </div>
      </div>}
    </Wrap>
  )
}

function Ai() {
  const s = useApp()
  const st = s.settings!
  const [custom, setCustom] = useState(st.aiCustom ?? '')
  return (
    <>
      <Head title={L('AI 与模型', 'AI & models')} lead={L('用你自己的密钥，接你选的模型服务。密钥只加密保存在这台电脑上；不配就不用 AI，只按本地规则分类。', 'Use your own key with the model service you choose. Keys are stored encrypted on this computer only. Without one, AI is off and mail is sorted by local rules.')} />
      <AiServices />
      <section>
        <h2 className="gh">{L('自动分析', 'Automatic analysis')}</h2>
        <div className="group sq">
          {/* 早期的「分析范围 → 不自动分析」（important）和开关是一回事：统一看成关 */}
          <div className="gr set-gr">
            <span className="set-row-ico sq"><Icon name="sparkle" size={16} /></span>
            <div className="grow"><div className="lbl">{L('新邮件到达时自动分析', 'Analyze new mail automatically')}</div>{!(st.aiAuto && st.aiScope !== 'important') && <div className="sub">{L('关着时只在你点「让 AI 分析」、起草回复时调用 AI', 'When off, AI runs only when you click Analyze with AI or draft a reply')}</div>}</div>
            <Switch label={L('自动分析', 'Automatic analysis')} on={st.aiAuto && st.aiScope !== 'important'} onChange={(v) => s.saveSettings({ aiAuto: v, aiScope: v && st.aiScope === 'important' ? 'skip_bulk' : st.aiScope })} />
          </div>
          <div className="gr set-gr">
            <span className="set-row-ico sq"><Icon name="todo" size={16} /></span>
            <div className="grow"><div className="lbl">{L('从邮件里自动生成待办', 'Create to-dos from emails')}</div><div className="sub">{st.aiTodos ? L('AI 分析邮件时，把需要你办的事列进「待办」（广告、通知和订阅邮件不会自动生成待办）', 'When AI analyzes an email, actionable items go to To-dos (ads, notifications and newsletters are always skipped)') : L('已关闭：AI 不再往「待办」里加东西，只有你自己加的；已有的不受影响', 'Off: AI adds nothing to To-dos, only your own; existing ones stay')}</div></div>
            <Switch label={L('自动生成待办', 'Create to-dos automatically')} on={st.aiTodos} onChange={(v) => s.saveSettings({ aiTodos: v })} />
          </div>
          {st.aiTodos && (
            <div className="gr set-gr">
              <span className="set-row-ico sq"><Icon name="clock" size={16} /></span>
              <div className="grow"><div className="lbl">{L('无截止日期 AI 待办自动过期', 'Auto-expire undated AI to-dos')}</div><div className="sub">{L('AI 提取且没有截止日期的待办超过天数后自动隐藏，手动添加或带截止日期的永久保留', 'Undated AI to-dos older than this are automatically hidden; manual and dated to-dos never expire')}</div></div>
              <Seg small value={String(st.aiTodoExpireDays ?? 14)} onChange={(v) => s.saveSettings({ aiTodoExpireDays: Number(v) })} options={[['7', L('7 天', '7d')], ['14', L('14 天', '14d')], ['30', L('30 天', '30d')], ['0', L('永不过期', 'Never')]]} />
            </div>
          )}
          {st.aiAuto && st.aiScope !== 'important' && (
            <div className="gr set-gr">
              <span className="set-row-ico sq"><Icon name="sliders" size={16} /></span>
              <div className="grow"><div className="lbl">{L('分析范围', 'What to analyze')}</div><div className="sub">{L('跳过通知与广告可大幅节省模型额度', 'Skipping notifications and ads saves model usage')}</div></div>
              <Seg small value={st.aiScope} onChange={(v) => s.saveSettings({ aiScope: v })} options={[['all', L('全部', 'Everything')], ['skip_bulk', L('跳过通知和广告', 'Skip notifications & ads')]]} />
            </div>
          )}
          <div className="gr set-gr">
            <span className="set-row-ico sq"><Icon name="lines" size={16} /></span>
            <div className="grow"><div className="lbl">{L('每日上限', 'Daily limit')}</div><div className="sub">{L(`今天已自动分析 ${s.aiUsedToday} 封`, `${s.aiUsedToday} emails analyzed automatically today`)}</div></div>
            <div className="row" style={{ gap: 6, flex: 'none' }}>
              <input type="number" className="field inset num" style={{ width: 84, textAlign: 'right' }} min={0} max={5000} value={st.aiDailyLimit} onChange={(e) => s.saveSettings({ aiDailyLimit: Number(e.target.value) || 0 })} />
              <span style={{ fontSize: 12.5, color: 'var(--sec)' }}>{L('封 / 天', '/ day')}</span>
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
      <McpSection />
    </>
  )
}

function McpSection() {
  const s = useApp()
  const st = s.settings!
  const [fmt, setFmt] = useState<'json' | 'toml' | 'cli'>('json')
  const [copied, setCopied] = useState(false)
  const exe = s.exePath || 'kojoomail'
  const allowedAccounts = s.accounts.filter((a) => a.aiAllowed).length
  const totalAccounts = s.accounts.length

  const jsonText = JSON.stringify({ mcpServers: { kojoomail: { command: exe, args: ['--mcp'] } } }, null, 2)
  const tomlExe = exe.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const tomlText = `[mcp_servers.kojoomail]\ncommand = "${tomlExe}"\nargs = ["--mcp"]`
  const cliText = `claude mcp add kojoomail -- "${exe}" --mcp`
  const copyText = fmt === 'json' ? jsonText : fmt === 'toml' ? tomlText : cliText

  const copy = async () => {
    let ok = false
    try {
      await navigator.clipboard.writeText(copyText)
      ok = true
    } catch {
      const t = document.createElement('textarea')
      t.value = copyText
      t.style.cssText = 'position:fixed;opacity:0'
      document.body.appendChild(t)
      t.select()
      try { ok = document.execCommand('copy') } catch { ok = false }
      t.remove()
    }
    if (ok) {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
      s.toast(L('已复制配置', 'Configuration copied'), { ttl: 2200 })
    } else {
      s.toast(L('没复制成功，请手动选中复制', "Couldn't copy. Select the text and copy it manually."), { kind: 'err' })
    }
  }

  return (
    <section>
      <h2 className="gh">{L('外部 AI Agent（MCP）', 'External AI agents (MCP)')}</h2>
      <div className="group sq mcp-card">
        <div className="gr mcp-row">
          <span className={`mcp-ico sq${st.mcpRead ? (st.mcpWrite ? ' write' : ' on') : ''}`}>
            <Icon name="terminal" size={17} />
          </span>
          <div className="grow">
            <div className="lbl mcp-title-row">
              <span>{L('允许 AI Agent 通过 MCP 读取邮件', 'Let AI agents read mail through MCP')}</span>
              <span className={`mcp-pill${st.mcpRead ? (st.mcpWrite ? ' write' : ' on') : ''}`}>
                {!st.mcpRead
                  ? L('未开启', 'Off')
                  : st.mcpWrite
                    ? L('已开启 · 读 + 写草稿', 'On · Read & Draft')
                    : L('已开启 · 只读', 'On · Read only')}
              </span>
            </div>
            <div className="sub">{L('供本机 AI Agent（Claude Desktop、Cursor、Codex 等）搜索和读取已同步的邮件、AI 批注与待办。', 'Let local AI agents (Claude Desktop, Cursor, Codex, etc.) search and read synced mail, AI notes and to-dos.')}</div>
          </div>
          <Switch label={L('允许 AI Agent 通过 MCP 读取邮件', 'Let AI agents read mail through MCP')} on={!!st.mcpRead} onChange={async (v) => {
            if (v && !await ask(
              L(
                '打开后，你配置的 AI Agent 将可以：\n\n· 搜索和读取允许发给 AI 的邮箱里、已同步到这台电脑的邮件、AI 批注和待办\n· 将读取到的邮件内容发给该 Agent 自己使用的模型服务\n· 随时可以在这里关闭，关闭后立即生效',
                'Once enabled, your local AI agent will be able to:\n\n· Search and read synced mail, AI notes and to-dos from mailboxes that allow AI\n· Send the content it reads to the model service used by your agent\n· Be turned off here at any time with immediate effect',
              ),
              {
                title: L('开启外部 AI Agent 读取权限？', 'Allow AI agents to read mail via MCP?'),
                ok: L('确认开启', 'Turn on'),
                tone: 'warn',
                icon: 'shield',
              },
            )) return
            s.saveSettings(v ? { mcpRead: true } : { mcpRead: false, mcpWrite: false })
          }} />
        </div>

        {st.mcpRead && (
          <>
            <div className="gr mcp-row">
              <span className={`mcp-ico sq${st.mcpWrite ? ' write' : ''}`}>
                <Icon name="pen" size={16} />
              </span>
              <div className="grow">
                <div className="lbl">{L('允许写草稿和整理邮件', 'Allow saving drafts and organizing mail')}</div>
                <div className="sub">{L('支持存草稿（不发送）、标已读/未读、移动文件夹；操作时需保持 Kojoo Mail 运行，变更后重启 Agent。', 'Save drafts (never sent), mark read/unread, and move mail between folders. Requires Kojoo Mail running; restart your agent after changing.')}</div>
              </div>
              <Switch label={L('允许 AI Agent 写草稿和整理邮件', 'Let AI agents write drafts and organize mail')} on={!!st.mcpWrite} onChange={async (v) => {
                if (v && !await ask(
                  L(
                    '打开后，你配置的 AI Agent 可以执行以下操作：\n\n· 把信存进草稿（不会自己发出去）\n· 标已读 / 未读\n· 把邮件移到别的文件夹（不能删除）\n\n邮件里如果有人写了诱导 AI 的内容，Agent 可能会照着去移动邮件或写草稿，因此草稿发出前请务必核对收件人。随时可以在这里关掉。',
                    'Once enabled, your local AI agent will be able to:\n\n· Save emails as drafts (never sent automatically)\n· Mark mail as read or unread\n· Move mail to other folders (cannot delete)\n\nAn email written to trick an AI could make the agent move mail or create a draft, so always check recipients before sending. You can turn this off here at any time.',
                  ),
                  {
                    title: L('开启写草稿和整理邮件权限？', 'Allow AI agents to draft and organize mail?'),
                    ok: L('确认开启', 'Turn on'),
                    tone: 'warn',
                    icon: 'shield',
                  },
                )) return
                s.saveSettings({ mcpWrite: v })
              }} />
            </div>

            <div className="mcp-body">
              <div className="mcp-caps sq">
                <div className="mcp-cap-line">
                  <span className="mcp-cap-k allow"><Icon name="check" size={12} />{L('已开放', 'Allowed')}</span>
                  <div className="mcp-cap-tags">
                    <span className="mcp-chip">{L('搜索与读邮件', 'Search & read mail')}</span>
                    <span className="mcp-chip">{L('AI 批注与待办', 'AI notes & to-dos')}</span>
                    {totalAccounts > 0 && (
                      <span className="mcp-chip">
                        {L(`可见邮箱 ${allowedAccounts}/${totalAccounts}`, `${allowedAccounts}/${totalAccounts} mailboxes`)}
                      </span>
                    )}
                    {st.mcpWrite && (
                      <>
                        <span className="mcp-chip write">{L('保存草稿', 'Save drafts')}</span>
                        <span className="mcp-chip write">{L('标已读 / 未读', 'Mark read/unread')}</span>
                        <span className="mcp-chip write">{L('移动文件夹', 'Move to folder')}</span>
                      </>
                    )}
                  </div>
                </div>
                <div className="mcp-cap-line">
                  <span className="mcp-cap-k deny"><Icon name="lock" size={12} />{L('始终禁止', 'Blocked')}</span>
                  <div className="mcp-cap-tags">
                    <span className="mcp-chip muted">{L('自动发信', 'Sending mail')}</span>
                    <span className="mcp-chip muted">{L('删除 / 移至垃圾箱', 'Deleting / Trash & Junk')}</span>
                    <span className="mcp-chip muted">{L('草稿带附件或密送', 'Attachments & Bcc')}</span>
                    <span className="mcp-chip muted">{L('关闭 AI 的邮箱', 'AI-disabled accounts')}</span>
                  </div>
                </div>
              </div>

              <div className="mcp-code-box sq">
                <div className="mcp-code-bar">
                  <div className="mcp-tabs" role="tablist" aria-label={L('配置格式', 'Config format')}>
                    <button type="button" role="tab" aria-selected={fmt === 'json'} className={fmt === 'json' ? 'on' : ''} onClick={() => setFmt('json')}>
                      {L('JSON（Cursor / Claude 等）', 'JSON (Cursor / Claude)')}
                    </button>
                    <button type="button" role="tab" aria-selected={fmt === 'toml'} className={fmt === 'toml' ? 'on' : ''} onClick={() => setFmt('toml')}>
                      TOML (Codex)
                    </button>
                    <button type="button" role="tab" aria-selected={fmt === 'cli'} className={fmt === 'cli' ? 'on' : ''} onClick={() => setFmt('cli')}>
                      CLI
                    </button>
                  </div>
                  <button type="button" className={`btn sm sq mcp-copy-btn${copied ? ' copied' : ''}`} onClick={copy}>
                    <Icon name={copied ? 'check' : 'copy'} size={13} />
                    {copied ? L('已复制', 'Copied') : L('复制配置', 'Copy')}
                  </button>
                </div>

                {fmt === 'json' && (
                  <pre className="mcp-pre mono">
                    <span className="tok-p">{'{'}</span>{'\n'}
                    {'  '}<span className="tok-k">&quot;mcpServers&quot;</span><span className="tok-p">{': {'}</span>{'\n'}
                    {'    '}<span className="tok-k">&quot;kojoomail&quot;</span><span className="tok-p">{': {'}</span>{'\n'}
                    {'      '}<span className="tok-k">&quot;command&quot;</span><span className="tok-p">: </span><span className="tok-s">{JSON.stringify(exe)}</span><span className="tok-p">,</span>{'\n'}
                    {'      '}<span className="tok-k">&quot;args&quot;</span><span className="tok-p">: [</span><span className="tok-s">&quot;--mcp&quot;</span><span className="tok-p">]</span>{'\n'}
                    {'    '}<span className="tok-p">{'}'}</span>{'\n'}
                    {'  '}<span className="tok-p">{'}'}</span>{'\n'}
                    <span className="tok-p">{'}'}</span>
                  </pre>
                )}
                {fmt === 'toml' && (
                  <pre className="mcp-pre mono">
                    <span className="tok-k">[mcp_servers.kojoomail]</span>{'\n'}
                    <span className="tok-k">command</span><span className="tok-p"> = </span><span className="tok-s">&quot;{tomlExe}&quot;</span>{'\n'}
                    <span className="tok-k">args</span><span className="tok-p"> = [</span><span className="tok-s">&quot;--mcp&quot;</span><span className="tok-p">]</span>
                  </pre>
                )}
                {fmt === 'cli' && (
                  <pre className="mcp-pre mono">
                    <span className="tok-k">claude</span> mcp add kojoomail -- <span className="tok-s">&quot;{exe}&quot;</span> <span className="tok-s">--mcp</span>
                  </pre>
                )}
              </div>

              <div className="mcp-foot">
                <Icon name="shield" size={13} />
                <span>{L('粘贴进 Agent 配置并重启后生效；邮件内容会发给该 Agent 所用模型服务，关闭上方开关即刻停用。', 'Paste into your agent config and restart it. Mail content goes to your agent’s model provider; toggle off above to revoke immediately.')}</span>
              </div>
            </div>
          </>
        )}
      </div>
    </section>
  )
}

function Keys() {
  const groups: { title: string; icon: string; rows: [string, string][] }[] = [
    {
      title: L('阅读与导航', 'Reading & navigation'),
      icon: 'mail',
      rows: [
        [L('下一封 / 上一封', 'Next / previous'), 'J / K'],
        [L('标为已读 / 未读', 'Mark read / unread'), 'U'],
        [L('标为重点', 'Mark important'), 'S'],
        [L('归档', 'Archive'), 'E'],
        [L('删除', 'Delete'), 'Del'],
      ],
    },
    {
      title: L('写信与回复', 'Compose & reply'),
      icon: 'compose',
      rows: [
        [L('写新邮件', 'New email'), 'C'],
        [L('回复', 'Reply'), 'R'],
        [L('全部回复', 'Reply all'), 'A'],
        [L('转发', 'Forward'), 'F'],
        [L('发送邮件', 'Send'), 'Ctrl ↵'],
      ],
    },
    {
      title: L('搜索与全局', 'Search & global'),
      icon: 'search',
      rows: [
        [L('搜索邮件', 'Search'), L('Ctrl K 或 /', 'Ctrl K or /')],
        [L('全选当前列表', 'Select all'), 'Ctrl A'],
        [L('打开设置', 'Settings'), 'Ctrl ,'],
        [L('关闭弹窗 / 取消选择', 'Close / clear selection'), 'Esc'],
      ],
    },
  ]
  return (
    <>
      <Head title={L('快捷键', 'Shortcuts')} lead={L('邮件多的时候，键盘配合单手就能飞快清完收件箱。', 'Fly through your inbox with single-key shortcuts.')} />
      <div className="keys-grid">
        {groups.map((g) => (
          <div key={g.title} className="group sq keys-card">
            <div className="keys-head">
              <span className="set-row-ico sq"><Icon name={g.icon} size={15} /></span>
              <span>{g.title}</span>
            </div>
            {g.rows.map(([k, v]) => (
              <div className="gr keys-row" key={k}>
                <span className="lbl">{k}</span>
                <span className="kbd">{keyText(v)}</span>
              </div>
            ))}
          </div>
        ))}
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
  const checkUpdate = async () => {
    setChecking(true)
    try {
      const u = await api.checkUpdate()
      if (!u) { s.toast(L('已经是最新版', "You're up to date")); return }
      s.offerUpdate(u.version, u.notes, true)
    } catch (e) { s.toast(errText(e), { kind: 'err' }) }
    finally { setChecking(false) }
  }
  const exportDiagnostics = async () => {
    try { const p = await api.exportDiagnostics(); s.toast(L(`已保存：${p}`, `Saved: ${p}`)) } catch (e) { s.toast(errText(e), { kind: 'err' }) }
  }
  return (
    <>
      <Head title={L('关于', 'About')} />

      <AboutCommunitySection
        version={s.version}
        showDesktopActions
        checking={checking}
        updating={updating}
        onCheckUpdate={checkUpdate}
        onQuit={() => { getCurrentWindow().hide(); api.quit() }}
        onExportDiagnostics={exportDiagnostics}
      />

      <section>
        <h2 className="gh">{L('数据与运行', 'Data & runtime')}</h2>
        <div className="group sq">
          <div className="gr set-gr">
            <span className="set-row-ico sq"><Icon name="folder" size={16} /></span>
            <div className="grow"><div className="lbl">{L('数据存在哪', 'Where your data lives')}</div><div className="sub mono">{L(`${s.dataDir || DATA_DIR}（邮件缓存和设置），密码在${VAULT}`, `${s.dataDir || DATA_DIR} (mail cache and settings); passwords in ${VAULT}`)}</div></div>
          </div>
          <div className="gr set-gr">
            <span className="set-row-ico sq"><Icon name="clock" size={16} /></span>
            <div className="grow"><div className="lbl">{L('后台资源', 'Background resources')}</div><div className="sub">{L('每个账号只保持一条连接，空闲时等服务器推送，不轮询；AI 一次只处理一封', 'One connection per account that waits for the server to push new mail, no polling; AI handles one email at a time')}</div></div>
          </div>
        </div>
      </section>

      <section>
        <h2 className="gh">{L('备份与迁移', 'Backup & migration')}</h2>
        <div className="group sq">
          <div className="gr set-gr">
            <span className="set-row-ico sq"><Icon name="shield" size={16} /></span>
            <div className="grow">
              <div className="lbl">{L('加密配置备份', 'Encrypted config backup')}</div>
              <div className="sub">{L('导出或导入应用设置、账号配置、邮件规则与发票项目（兼容 iOS 测试版备份互导，不含邮件缓存）', 'Export or import settings, accounts, rules and invoice projects (compatible with iOS beta backups; excludes cached mail)')}</div>
            </div>
            <div className="row" style={{ gap: 6, flex: 'none' }}>
              <button className="btn sm sq" onClick={() => setExportOpen(true)}>{L('导出…', 'Export…')}</button>
              <button className="btn sm sq" onClick={pickBackup}>{L('导入…', 'Import…')}</button>
            </div>
          </div>
          <div className="gr set-gr">
            <span className="set-row-ico sq"><Icon name="download" size={16} /></span>
            <div className="grow">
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
