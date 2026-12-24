// 界面语言要最先确定：别的模块里有按语言生成的常量
import './lib/i18n'
import React, { useEffect, useRef, useState } from 'react'
import ReactDOM from 'react-dom/client'
import './styles.css'
import { api, on, type Status, type DraftIn, type MsgFull } from './lib/api'
import { curRow, useApp, composeSaver } from './store'
import { ConfirmHost, Loader, Splitter, Toasts, isTyping } from './ui'
import { IS_MAC } from './lib/platform'
import TitleBar from './views/TitleBar'
import Sidebar from './views/Sidebar'
import MailList, { MovePicker } from './views/MailList'
import Reader from './views/Reader'
import Compose from './views/Compose'
import TodoPage from './views/Todo'
import InvoicesPage from './views/Invoices'
import DigestPage from './views/Digest'
import SettingsPage from './views/Settings'
import Welcome from './views/Welcome'
import { AddAccount, RepairAccount } from './views/AccountSheets'
import { GuideSheet } from './views/Guide'
import UpdateCard from './views/UpdateCard'
import { CommunityPromptCard, QQGroupHost } from './views/Community'
import { LockScreen } from './views/Lock'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { L } from './lib/i18n'

// 后端开了磨砂玻璃（Windows 11 亚克力）时设的标记：样式据此把窗口底换成透明
if ((window as { __KJM_GLASS__?: boolean }).__KJM_GLASS__) document.documentElement.dataset.glass = '1'

function useTheme() {
  const st = useApp((s) => s.settings)
  useEffect(() => {
    if (!st) return
    const root = document.documentElement
    const apply = () => {
      const dark = st.theme === 'dark' || (st.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches)
      root.dataset.theme = dark ? 'dark' : 'light'
    }
    // 磨砂玻璃的深浅跟窗口主题走：软件里选了深色/浅色时要告诉窗口，否则跟系统
    if (root.dataset.glass) getCurrentWindow().setTheme(st.theme === 'system' ? null : st.theme).catch(() => {})
    apply()
    root.dataset.density = st.density
    root.dataset.serif = st.serifTitles ? '1' : '0'
    root.style.setProperty('--body-size', `${st.fontSize}px`)
    const mq = matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener('change', apply)
    return () => mq.removeEventListener('change', apply)
  }, [st?.theme, st?.density, st?.serifTitles, st?.fontSize])
}

function useBackendEvents() {
  useEffect(() => {
    // 邮件变化、AI 出结果：合并 400ms 内的多次通知，只刷新一次列表和计数
    let t: ReturnType<typeof setTimeout> | null = null
    let reopen = false
    const refresh = () => {
      if (t) clearTimeout(t)
      t = setTimeout(() => {
        const s = useApp.getState()
        if (reopen) s.reloadOpen()
        reopen = false
        s.loadList(true)
        s.refreshMeta()
      }, 400)
    }
    const sameStatus = (a: Status | undefined, b: Status) =>
      !!a && a.state === b.state && a.error === b.error && a.progressDone === b.progressDone && a.progressTotal === b.progressTotal && a.fails === b.fails && a.log.length === b.log.length && a.log[a.log.length - 1] === b.log[b.log.length - 1]
    const subs = [
      on('mail-changed', refresh),
      // 同步状态：没变化就不更新，免得整棵界面跟着重绘
      on<Status>('account-status', (st) => {
        const cur = useApp.getState().status
        if (sameStatus(cur[st.accountId], st)) return
        useApp.setState({ status: { ...cur, [st.accountId]: st } })
      }),
      on<{ msgId: number; state: string; error?: string }>('ai-state', (p) => {
        if (p.state === 'running') return
        // 正在看的这封重新分析失败（原批注保留着）：提示一下
        if (p.state === 'failed' && useApp.getState().selected === p.msgId && useApp.getState().open?.ai?.state !== 2) useApp.getState().toast(L(`AI 分析没成功：${(p.error || '').slice(0, 80)}`, `AI analysis failed: ${(p.error || '').slice(0, 80)}`), { kind: 'err' })
        if (useApp.getState().selected === p.msgId) reopen = true
        refresh()
      }),
      on<{ version: string; notes: string }>('update-available', (u) => useApp.getState().offerUpdate(u.version, u.notes)),
      on<{ version?: string; notes?: string; done?: number; total?: number | null; installing?: boolean }>('update-progress', (p) => useApp.getState().updateProgress(p)),
      on('tray-compose', () => { const s = useApp.getState(); if (s.accounts.length) s.openCompose('new') }),
      on<number>('open-mail', (id) => {
        const s = useApp.getState()
        if (!s.accounts.length) return
        const patch: Partial<typeof s> = {}
        if (s.compose && !s.composeMin) patch.composeMin = true
        if (s.guide) patch.guide = false
        if (s.movePick) patch.movePick = null
        if (Object.keys(patch).length) s.set(patch)
        s.openMsg(id, { kind: 'all' })
      }),
    ]
    return () => { subs.forEach((p) => p.then((f) => f())) }
  }, [])
}

function useShortcuts(searchRef: React.RefObject<HTMLInputElement>) {
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const s = useApp.getState()
      if (document.querySelector('.lightbox')) return
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); searchRef.current?.focus(); return }
      if ((e.ctrlKey || e.metaKey) && e.key === ',') { e.preventDefault(); s.set({ page: 'settings' }); return }
      // Ctrl+A：选中列表里已加载的全部邮件（输入框里照常全选文字）
      const composeModal = !!s.compose && !s.composeMin
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a' && !isTyping(e) && s.page === 'mail' && !composeModal && !s.addAccount && !s.repairAccount && !s.movePick && !s.guide && s.view.kind !== 'drafts' && s.items.length && !document.querySelector('.sheet, .menu, .lightbox')) {
        e.preventDefault(); s.set({ checked: new Set(s.items.map((m) => m.id)) }); return
      }
      if (isTyping(e) || e.ctrlKey || e.metaKey || e.altKey || composeModal || s.addAccount || s.repairAccount || s.movePick || s.guide || document.querySelector('.menu, .sheet, .lightbox')) return
      if (!s.accounts.length) return
      const idx = curRow(s)
      const cur = s.open
      const targets = s.checked.size ? [...s.checked] : s.selected ? [s.selected] : []
      switch (e.key) {
        case 'c': e.preventDefault(); s.openCompose('new'); break
        case '/': e.preventDefault(); searchRef.current?.focus(); break
        case 'j': case 'ArrowDown': if (s.page === 'mail' && s.items.length) { e.preventDefault(); s.select(s.items[Math.min(s.items.length - 1, idx + 1)]?.id ?? s.items[0].id) } break
        case 'k': case 'ArrowUp': if (s.page === 'mail' && idx > 0) { e.preventDefault(); s.select(s.items[idx - 1].id) } break
        case 'e': if (targets.length && s.page === 'mail') s.move(targets, 'archive', L('归档', 'archived')); break
        // Mac 键盘上的 delete 键发的是 Backspace
        case 'Backspace': if (!IS_MAC) break
        // falls through
        case 'Delete': case '#': if (targets.length && s.page === 'mail') s.move(targets, 'trash', L('删除', 'deleted')); break
        case 's': if (targets.length) { const m = s.items.find((x) => x.id === targets[0]); s.mark(targets, { flagged: !m?.flagged }) } break
        case 'u': if (targets.length) { const m = s.items.find((x) => x.id === targets[0]); s.mark(targets, { seen: !m?.seen }) } break
        case 'r': if (cur) { e.preventDefault(); s.openCompose('reply', cur) } break
        case 'a': if (cur) { e.preventDefault(); s.openCompose('replyAll', cur) } break
        case 'f': if (cur) { e.preventDefault(); s.openCompose('forward', cur) } break
        case 'Escape': if (s.checked.size) s.set({ checked: new Set() }); else if (s.page !== 'mail') s.set({ page: 'mail' }); else if (s.selected) s.select(null); break
      }
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [])
}

function App() {
  const s = useApp()
  const searchRef = useRef<HTMLInputElement>(null)
  useTheme()
  useBackendEvents()
  useShortcuts(searchRef)

  useEffect(() => {
    s.boot().catch(() => {}).finally(() => {
      // 页面准备好再显示窗口，避免启动时白屏闪一下；开机静默启动时后端忽略这次请求
      api.showMain(true).catch(() => {})
    })
    // 右键菜单只在邮件列表等处自定义，别的地方屏蔽浏览器默认菜单
    const ctx = (e: MouseEvent) => { if (!isEditable(e.target)) e.preventDefault() }
    window.addEventListener('contextmenu', ctx)
    return () => window.removeEventListener('contextmenu', ctx)
  }, [])

  if (!s.ready) return <div className="app"><TitleBar /><div className="body"><Loader text="" width={180} /></div></div>

  return (
    <div className="app">
      <TitleBar searchRef={searchRef} />
      <div className="body">
        {s.accounts.length === 0 && s.page !== 'settings' ? <Welcome /> : (
          <>
            {s.page !== 'settings' && <><Sidebar /><Splitter pane="side" /></>}
            {s.page === 'mail' && <div className="panel"><MailList /><Splitter pane="list" /><Reader /></div>}
            {s.page === 'todo' && <div className="panel"><TodoPage /></div>}
            {s.page === 'invoices' && <div className="panel"><InvoicesPage /></div>}
            {s.page === 'digest' && <div className="panel"><DigestPage /></div>}
            {s.page === 'settings' && <SettingsPage />}
          </>
        )}
      </div>
      {s.compose && <Compose key={s.compose.key} />}
      {s.movePick && <MovePicker />}
      {s.addAccount && <AddAccount />}
      {s.repairAccount && <RepairAccount />}
      <GuideSheet />
      <UpdateCard />
      <CommunityPromptCard />
      <QQGroupHost />
      <ConfirmHost />
      <Toasts />
    </div>
  )
}

const isEditable = (t: EventTarget | null) => {
  const el = t as HTMLElement | null
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)
}

type Held = { draft: DraftIn; draftId: number | null; base: MsgFull | null }

/** 最外层：先问后台锁没锁（「打开时验证密码」）。锁着只画输密码的画面，主界面整个不挂载——
 *  不是盖一层：邮件内容不在页面里，后台这时也拒掉除解锁以外的请求。解锁后主界面重新挂载、重新取数据 */
function Root() {
  const [lock, setLock] = useState<{ locked: boolean; theme: string; dataDir: string; boot: boolean } | null>(null)
  const locked = useRef(false)
  // 锁上那一刻写到一半的邮件：留一份在内存里，解锁后原样打开（不指望那一刻的存草稿一定成功）
  const held = useRef<Held | null>(null)
  // 锁着的时候后台发来、主界面不在所以没人接的：解锁后补上
  const missed = useRef<{ update?: { version: string; notes: string }; open?: number; compose?: boolean }>({})
  useEffect(() => {
    api.lockStatus()
      .then((x) => { locked.current = x.locked; setLock({ locked: x.locked, theme: x.theme, dataDir: x.dataDir, boot: true }) })
      .catch(() => setLock({ locked: false, theme: 'system', dataDir: '', boot: true }))
    const subs = [
      // 窗口刚关到托盘、后台准备锁：趁还没锁把写到一半的邮件存成草稿，存完告诉后台可以锁了（它最多等 3 秒）
      on('app-lock-request', () => {
        const save = composeSaver.fn
        ;(save ? save(true).catch(() => {}) : Promise.resolve()).finally(() => api.lockNow().catch(() => {}))
      }),
      // 锁上了：马上收起主界面，不等任何东西
      on('app-lock', () => {
        const s = useApp.getState()
        if (!locked.current) held.current = composeSaver.snap?.() ?? null
        locked.current = true
        const theme = s.settings?.theme ?? 'system'
        s.set({ compose: null, composeMin: false, movePick: null, addAccount: false, repairAccount: null, guide: false, open: null, selected: null })
        setLock((l) => ({ locked: true, theme, dataDir: l?.dataDir ?? '', boot: false }))
      }),
      on<{ version: string; notes: string }>('update-available', (u) => { if (locked.current) missed.current.update = u }),
      on<number>('open-mail', (id) => { if (locked.current) missed.current.open = id }),
      on('tray-compose', () => { if (locked.current) missed.current.compose = true }),
    ]
    return () => { subs.forEach((p) => p.then((f) => f())) }
  }, [])
  const unlocked = () => {
    locked.current = false
    setLock((l) => l && { ...l, locked: false })
    const replay = () => {
      const s = useApp.getState()
      const m = missed.current
      const h = held.current
      missed.current = {}
      held.current = null
      if (m.update) s.offerUpdate(m.update.version, m.update.notes)
      // 原邮件一起带回去：转发时「会带上原邮件的几个附件」那句提示靠它；dirty = 这份内容可能还没存进草稿，打开就存
      if (h) s.openCompose('draft', h.base, { draftId: h.draftId ?? undefined, draft: { ...h.draft, id: h.draftId }, dirty: true })
      else if (m.compose && s.accounts.length) s.openCompose('new')
      if (m.open != null && s.accounts.length) s.openMsg(m.open, { kind: 'all' })
    }
    // 主界面的数据取回来之后再补（启动时就锁着的话，这时账号还没读出来）
    if (useApp.getState().ready) setTimeout(replay, 0)
    else { const un = useApp.subscribe((s) => { if (s.ready) { un(); setTimeout(replay, 0) } }) }
  }
  if (!lock) return <div className="app" />
  if (lock.locked) return <LockScreen theme={lock.theme} dataDir={lock.dataDir} boot={lock.boot} onUnlocked={unlocked} />
  return <App />
}

ReactDOM.createRoot(document.getElementById('root')!).render(<React.StrictMode><Root /></React.StrictMode>)
