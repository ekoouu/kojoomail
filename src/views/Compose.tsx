import { useEffect, useMemo, useRef, useState } from 'react'
import { ask, isConfirmOpen } from '../lib/ask'
import { open as pickFiles } from '@tauri-apps/plugin-dialog'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { Icon } from '../icons'
import { useApp, pendingSends, sendingDrafts, composeSaver } from '../store'
import { api, errText, type Addr, type DraftIn } from '../lib/api'
import { parseAddrs, validEmail, fullTime } from '../lib/format'
import { mailHtml, previewHtml, quoteText, textWithSig } from '../lib/md'
import { MdView, Seg, Sheet, useMenu } from '../ui'
import { keyText } from '../lib/platform'
import { L, EN } from '../lib/i18n'

type Field = 'to' | 'cc' | 'bcc'

export default function Compose() {
  const s = useApp()
  const c = s.compose!
  const base = c.base || null
  const me = (id: number) => s.accounts.find((a) => a.id === id)

  const initial = useMemo(() => {
    const accountId = c.prefill?.accountId ?? base?.accountId ?? s.settings?.defaultAccount ?? s.accounts[0]?.id
    const self = new Set(s.accounts.map((a) => a.email.toLowerCase()))
    let to: Addr[] = [], cc: Addr[] = [], subject = '', quote = ''
    if (base && (c.mode === 'reply' || c.mode === 'replyAll')) {
      to = [base.replyTo ? { name: '', email: base.replyTo } : { name: base.fromName, email: base.fromAddr }]
      // 回复的是自己发出去的信（在「已发送」里点回复，多半是想接着跟对方说）：收件人是当时的收件人，不是自己
      const others = base.to.filter((a) => !self.has(a.email.toLowerCase()))
      if (self.has((base.fromAddr || '').toLowerCase()) && others.length) to = others
      if (c.mode === 'replyAll') {
        const seen = new Set(to.map((a) => a.email.toLowerCase()))
        cc = [...base.to, ...base.cc].filter((a) => { const k = a.email.toLowerCase(); if (self.has(k) || seen.has(k)) return false; seen.add(k); return true })
      }
      subject = /^re:/i.test(base.subject) ? base.subject : `Re: ${base.subject}`
      quote = quoteText(base.text, EN ? `On ${fullTime(base.date)}, ${base.fromName ? `${base.fromName} <${base.fromAddr}>` : base.fromAddr} wrote:` : `在 ${fullTime(base.date)}，${base.fromName || base.fromAddr} 写道：`)
    } else if (base && c.mode === 'forward') {
      subject = /^(fwd?|转发):/i.test(base.subject) ? base.subject : `Fwd: ${base.subject}`
      quote = EN
        ? `\n\n---------- Forwarded message ----------\nFrom: ${base.fromName} <${base.fromAddr}>\nDate: ${fullTime(base.date)}\nSubject: ${base.subject}\n\n${base.text}`
        : `\n\n---------- 转发的邮件 ----------\n发件人：${base.fromName} <${base.fromAddr}>\n时间：${fullTime(base.date)}\n主题：${base.subject}\n\n${base.text}`
    }
    if (c.prefill?.to) to = parseAddrs(c.prefill.to)
    if (c.prefill?.subject != null) subject = c.prefill.subject
    const d = c.draft
    if (d) {
      // 草稿里正文、引用、带不带签名是分开存的，照原样恢复。
      // sig 为 0 是签名改成单独显示之前存的草稿里，升级时没对上的那些（见 store.rs 数据版本 8）：签名多半还在正文里（回复时夹在正文和引用之间），
      // 也可能用户改过签名、自己删过。正文正好以现在的签名结尾的拿掉、交给下面那块显示；其余一律当「这封不带」，正文是什么样就什么样，不自动再加一份
      const sig = me(d.accountId || accountId)?.signature || ''
      let body = d.body
      let noSig = d.sig !== 1
      if (!d.sig && sig && body.endsWith(`\n\n${sig}`)) { body = body.slice(0, -sig.length - 2); noSig = false }
      return { accountId: d.accountId || accountId, to: d.to, cc: d.cc, bcc: d.bcc, subject: d.subject, body, quote: d.quote || '', noSig, files: d.attachments || [], replyMsg: d.replyMsg ?? null, mode: d.mode || 'new' }
    }
    return { accountId, to, cc, bcc: [] as Addr[], subject, body: c.prefill?.body ?? '', quote, noSig: false, files: [] as string[], replyMsg: base?.id ?? null, mode: c.mode === 'draft' ? 'new' : c.mode }
  }, [c.key])

  const [accountId, setAccountId] = useState<number>(initial.accountId!)
  const [rc, setRc] = useState<Record<Field, Addr[]>>({ to: initial.to, cc: initial.cc, bcc: initial.bcc })
  const [showCc, setShowCc] = useState(initial.cc.length > 0 || initial.bcc.length > 0)
  const [subject, setSubject] = useState(initial.subject)
  const [body, setBody] = useState(initial.body)
  const [noSig, setNoSig] = useState(initial.noSig)
  const [showQuote, setShowQuote] = useState(false)
  const [mode, setMode] = useState<'edit' | 'preview'>('edit')
  const [rcInput, setRcInput] = useState({ to: '', cc: '', bcc: '' })
  const [files, setFiles] = useState<string[]>(initial.files)
  const [dragging, setDragging] = useState(false)
  const [draftId, setDraftId] = useState<number | null>(c.draftId ?? null)
  const draftIdRef = useRef<number | null>(c.draftId ?? null)
  const [savedAt, setSavedAt] = useState<number | null>(null)
  const [aiOpen, setAiOpen] = useState(s.aiConfigured)
  const [aiBusy, setAiBusy] = useState('')
  const [tone, setTone] = useState('pro')
  const dirtyVer = useRef(0)
  const savedVer = useRef(0)
  const saveChain = useRef<Promise<void>>(Promise.resolve())
  const discarded = useRef(false)
  const closing = useRef(false)
  const sending = useRef(false)
  const bodyRef = useRef<HTMLTextAreaElement>(null)
  const menu = useMenu()

  // 签名不进编辑框：正文下面单独排好版显示，发送和预览时才接在正文后面。换发件账号签名跟着换；某一封可以不带
  const accSig = me(accountId)?.signature || ''
  const sig = noSig ? '' : accSig
  const withSig = textWithSig(body, sig, !initial.quote.trim())
  const preview = useMemo(() => mode === 'preview' ? previewHtml(body, sig) : '', [mode, body, sig])

  const mergePending = (list: Addr[], raw: string) => {
    const t = raw.trim()
    if (!t) return list
    const extra = parseAddrs(t).filter((x) => !list.some((y) => y.email.toLowerCase() === x.email.toLowerCase()))
    return extra.length ? [...list, ...extra] : list
  }

  // 草稿里正文、引用、带不带签名分开存（不把签名写进正文：之后改了签名、换了账号，打开草稿用的是新的）
  const draft = (): DraftIn => ({
    id: draftIdRef.current ?? draftId,
    accountId,
    to: mergePending(rc.to, rcInput.to),
    cc: mergePending(rc.cc, rcInput.cc),
    bcc: mergePending(rc.bcc, rcInput.bcc),
    subject,
    body,
    quote: initial.quote,
    sig: noSig ? 2 : 1,
    html: '',
    replyMsg: initial.replyMsg,
    mode: initial.mode,
    attachments: files,
  })
  const touch = () => { dirtyVer.current++ }
  /** 右键把某个地址移到另一栏：原栏去掉，目标栏已有同一地址就不再加 */
  const moveRc = (from: Field, to: Field, a: Addr) => {
    const same = (x: Addr) => x.email.toLowerCase() === a.email.toLowerCase()
    setRc((r) => ({ ...r, [from]: r[from].filter((x) => !same(x)), [to]: r[to].some(same) ? r[to] : [...r[to], a] }))
    setShowCc(true)
    touch()
  }

  const saveNow = (silent = true): Promise<void> => {
    const run = async () => {
      if (discarded.current) return
      const snap = dirtyVer.current
      if (snap <= savedVer.current) return
      const d = draft()
      if (!(d.body.trim() || d.subject.trim() || d.to.length || d.cc.length || d.bcc.length || d.attachments.length)) return
      try {
        const id = await api.saveDraft(d)
        if (discarded.current) {
          await api.deleteDraft(id).catch(() => {})
          return
        }
        draftIdRef.current = id
        setDraftId(id)
        setSavedAt(Date.now())
        // 仅推进到发起保存时的版本；保存期间如有新输入（dirtyVer > snap），保持脏状态
        if (snap > savedVer.current) savedVer.current = snap
        if (!silent) useApp.getState().toast(L('已存为草稿', 'Saved as draft'))
      } catch { /* */ }
    }
    const next = saveChain.current.then(run, run)
    saveChain.current = next
    return next
  }
  const saveRef = useRef(saveNow)
  saveRef.current = saveNow

  // 自动存草稿：停止输入 2 秒后（走串行队列，避免与最小化/关闭/发送并发重复建草稿）
  useEffect(() => {
    if (dirtyVer.current <= savedVer.current) return
    const t = setTimeout(() => { saveRef.current(true) }, 2000)
    return () => clearTimeout(t)
  }, [rc, rcInput, subject, body, accountId, files, noSig])

  // 拖文件进窗口 = 添加附件（最小化停靠时不拦截，避免误塞进后台草稿）
  useEffect(() => {
    let un: (() => void) | undefined
    getCurrentWebview().onDragDropEvent((e) => {
      if (useApp.getState().composeMin) return
      if (e.payload.type === 'enter' || e.payload.type === 'over') setDragging(true)
      else if (e.payload.type === 'leave') setDragging(false)
      else if (e.payload.type === 'drop') {
        const paths: string[] = e.payload.paths
        setDragging(false)
        setFiles((f) => {
          const added = paths.filter((p) => !f.includes(p))
          if (added.length) touch()
          return added.length ? [...f, ...added] : f
        })
      }
    }).then((f) => { un = f })
    return () => un?.()
  }, [])

  useEffect(() => { setTimeout(() => (rc.to.length ? bodyRef.current : document.getElementById('c-to'))?.focus(), 50) }, [])

  const snapRef = useRef(() => ({ draft: draft(), draftId: draftIdRef.current, base }))
  snapRef.current = () => ({ draft: draft(), draftId: draftIdRef.current, base })
  useEffect(() => {
    // 锁定时留在内存里的那份：还没存进草稿，一打开就存一次
    if (c.dirty) { touch(); saveRef.current(true).catch(() => {}) }
  }, [])
  useEffect(() => {
    composeSaver.fn = async (silent = false) => { await saveRef.current(silent); useApp.getState().refreshMeta() }
    composeSaver.snap = () => snapRef.current()
    return () => { composeSaver.fn = null; composeSaver.snap = null }
  }, [])

  // 不论点最小化按钮还是点击系统通知自动最小化，都清掉拖放遮罩并静默存草稿
  useEffect(() => {
    if (!s.composeMin) return
    setDragging(false)
    saveRef.current(true).then(() => useApp.getState().refreshMeta())
  }, [s.composeMin])

  const minimize = () => {
    setDragging(false)
    s.set({ composeMin: true })
  }
  const restore = () => {
    s.set({ composeMin: false })
    setTimeout(() => bodyRef.current?.focus(), 40)
  }

  const close = async () => {
    if (closing.current) return
    closing.current = true
    try {
      await saveRef.current(false)
      s.set({ compose: null, composeMin: false })
      s.refreshMeta()
    } finally {
      closing.current = false
    }
  }
  // 格式按钮：在光标处插 Markdown 标记（发送时排版）。改完把光标放回去
  const edit = (next: string, a: number, b: number) => {
    setBody(next); touch()
    requestAnimationFrame(() => { const t = bodyRef.current; if (t) { t.focus(); t.setSelectionRange(a, b) } })
  }
  const wrap = (l: string, r: string, ph: string) => {
    const t = bodyRef.current
    if (!t) return
    const [a, b] = [t.selectionStart, t.selectionEnd]
    const sel = body.slice(a, b) || ph
    edit(body.slice(0, a) + l + sel + r + body.slice(b), a + l.length, a + l.length + sel.length)
  }
  const prefix = (p: string) => {
    const t = bodyRef.current
    if (!t) return
    const [a, b] = [t.selectionStart, t.selectionEnd]
    const start = a === 0 ? 0 : body.lastIndexOf('\n', a - 1) + 1
    const lines = body.slice(start, b).split('\n')
    const out = lines.map((x, i) => (p === '1. ' ? `${i + 1}. ` : p) + x).join('\n')
    edit(body.slice(0, start) + out + body.slice(b), start + out.length, start + out.length)
  }
  // 提示条里的按钮可能几秒后才点：那时要用最新的 close（存最新的草稿）
  const closeRef = useRef(close)
  closeRef.current = close
  const discard = async () => {
    discarded.current = true
    await saveChain.current.catch(() => {})
    const id = draftIdRef.current ?? draftId
    if (id) await api.deleteDraft(id).catch(() => {})
    s.set({ compose: null, composeMin: false })
    s.refreshMeta()
  }

  // 没填的占位：[日期] 这种。Markdown 的链接、图片 [文字](网址) 不算（签名里常有）；链接按钮插的 (https://) 还没填网址，照样提醒
  const placeholders = (withSig.match(/\[[^\]\n]{1,30}\](?!\((?:https?:\/\/|mailto:|tel:)[^\s)])/gi) || []).filter((p) => !/^\[[xX ]\]$/.test(p))
  const facts = base?.ai?.facts || []

  const send = async () => {
    if (sending.current) return // 防止连按两次 Ctrl+Enter 发两封
    sending.current = true
    try { await doSend() } finally { sending.current = false }
  }
  const doSend = async () => {
    // 更新包正在下载 / 安装：装完会自动重启，这时点发送可能发到一半程序就关了
    if (s.update && (s.update.phase === 'downloading' || s.update.phase === 'installing')) { s.toast(L('正在更新，装完会自动重启。请等更新完成后再发送（内容已自动存成草稿）', 'An update is being installed and the app will restart. Send after it finishes (your draft is saved)'), { kind: 'err', ttl: 7000 }); return }
    const toList = mergePending(rc.to, rcInput.to)
    const ccList = mergePending(rc.cc, rcInput.cc)
    const bccList = mergePending(rc.bcc, rcInput.bcc)
    const all = [...toList, ...ccList, ...bccList]
    if (!toList.length) { s.toast(L('请填写收件人', 'Add a recipient'), { kind: 'err' }); return }
    const bad = all.find((a) => !validEmail(a.email))
    if (bad) { s.toast(L(`收件地址不对：${bad.email}`, `Invalid address: ${bad.email}`), { kind: 'err' }); return }
    if (placeholders.length && !await ask(L(`正文里还有 ${placeholders.length} 处没填的占位，比如 ${placeholders[0]}。确定发送吗？`, `The message still has ${placeholders.length} unfilled ${placeholders.length === 1 ? 'placeholder' : 'placeholders'}, such as ${placeholders[0]}. Send anyway?`))) return
    if (!subject.trim() && !await ask(L('没有主题，确定发送吗？', 'No subject. Send anyway?'))) return
    // 等在途自动存草稿完成，拿到同一个 draftId 避免重复建草稿
    await saveChain.current.catch(() => {})
    const d = draft()
    // 真正发出去的：纯文字版和排版好的 HTML 都是 正文 + 签名 + 引用的原邮件
    const out: DraftIn = { ...d, body: withSig + initial.quote, html: mailHtml(body, sig, initial.quote) }
    let pre
    try { pre = await api.precheckSend(out) } catch (e) { s.toast(errText(e), { kind: 'err', ttl: 8000 }); return }
    if (pre?.fwdAttsMissing) {
      if (!await ask(L('原邮件已经不在这台电脑上了（可能被删除或移走了），它的附件这次带不上。\n不带原邮件的附件，仍然发送吗？', "The original email is no longer on this computer (it may have been deleted or moved), so its attachments can't be included.\nSend without them?"))) return
      out.noOrigAtts = true
    }
    // 先存草稿：发送失败或撤销时内容不会丢
    try { d.id = await api.saveDraft(d); draftIdRef.current = d.id } catch { /* */ }
    out.id = d.id
    // 倒计时那几秒里窗口被关到托盘、程序锁上了（打开时验证密码），这一封照样要发得出去：先给它记一张许可
    await api.sendTicket(out).catch(() => {})
    const did = d.id ?? 0
    if (did) sendingDrafts.add(did)
    s.set({ compose: null, composeMin: false })
    const secs = s.settings?.undoSendSecs ?? 5
    let cancelled = false
    // 倒计时走完、已经交给服务器之后再点「撤销」不算数：以前最后那个按钮比计时多留 0.1 秒，点到了界面把草稿重新打开，信其实照发
    let committed = false
    let left = secs
    let lastToast = 0
    const reopen = () => s.openCompose('draft', null, { draftId: d.id, draft: d })
    const undo = () => { if (committed) return; cancelled = true; if (did) sendingDrafts.delete(did); api.sendTicketCancel(out).catch(() => {}); reopen() }
    const show = () => { if (lastToast) s.drop(lastToast); lastToast = s.toast(L(`正在发送… `, `Sending… `), { action: { label: L(`撤销 ${left}`, `Undo ${left}`), run: undo }, ttl: 1100 }) }
    if (secs > 0) {
      // 倒计时期间不能重新加载界面（换语言），否则信就停在草稿里发不出去
      pendingSends.n++
      try {
        show()
        for (; left > 1; ) {
          await new Promise((r) => setTimeout(r, 1000))
          if (cancelled) return
          left--
          show()
        }
        await new Promise((r) => setTimeout(r, 1000))
        if (cancelled) return
      } finally { pendingSends.n-- }
    }
    committed = true
    if (lastToast) s.drop(lastToast)
    pendingSends.n++
    try {
      await api.send(out)
      s.toast(L('已发送', 'Sent'))
      s.refreshMeta()
    } catch (e) {
      s.toast(L(`发送失败，已存回草稿：${errText(e)}`, `Couldn't send. Saved back to drafts: ${errText(e)}`), { kind: 'err', ttl: 8000, action: { label: L('打开', 'Open'), run: reopen } })
    } finally { pendingSends.n--; if (did) sendingDrafts.delete(did) }
  }

  const rewrite = async (op: string, arg = '') => {
    if (!body.trim()) { s.toast(L('先写点内容', 'Write something first')); return }
    setAiBusy(op)
    try { const t = await api.aiRewrite(body, op, arg, accountId); if (await keepTyped(body)) return; setBody(t); touch() } catch (e) { s.toast(errText(e), { kind: 'err' }) } finally { setAiBusy('') }
  }
  // 等 AI 的工夫（换模型、换服务时可能要等一两分钟）用户又接着写了：先问，别悄悄拿 AI 按旧内容写的结果盖掉刚写的
  const keepTyped = async (sent: string) => {
    const now = bodyRef.current?.value ?? sent
    return now !== sent && !await ask(L('等 AI 的时候你又改了正文。用 AI 的结果替换现在的正文吗？\n（AI 是按你点的时候的内容写的，替换后刚才改的就没有了）', 'You edited the message while AI was working. Replace the current text with the AI result?\n(AI worked from the text as it was when you clicked; your later edits would be lost.)'))
  }
  const aiDraft = async () => {
    if (!base) return
    setAiBusy('draft')
    try { const t = await api.aiDraft(base.id, tone, base.ai?.replyLang || 'auto', body.trim() ? `参考我已经写的内容：${body.slice(0, 500)}` : '', accountId); if (await keepTyped(body)) return; setBody(t); touch() } catch (e) { s.toast(errText(e), { kind: 'err' }) } finally { setAiBusy('') }
  }

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (s.composeMin || isConfirmOpen()) return
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); send() }
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  })

  const title = c.mode === 'reply' || c.mode === 'replyAll' ? L(`回复 ${base?.fromName || base?.fromAddr || ''}`, `Reply to ${base?.fromName || base?.fromAddr || ''}`) : c.mode === 'forward' ? L('转发', 'Forward') : L('新邮件', 'New email')

  if (s.composeMin) {
    const label = subject.trim() || title
    const toHint = rc.to.length ? rc.to.map((a) => a.name || a.email).join(L('、', ', ')) : L('草稿（可边看邮件边继续写）', 'Draft (browse mail while writing)')
    return (
      <div className={`compose-dock${s.update ? ' shifted' : ''}`} role="region" aria-label={L('最小化的写信草稿', 'Minimized draft')}>
        <button type="button" className="cd-main" onClick={restore} title={L('点击恢复写信窗口', 'Click to restore compose window')}>
          <Icon name="compose" size={15} />
          <span className="cd-text">
            <span className="cd-title truncate">{label}</span>
            <span className="cd-sub truncate">{toHint}</span>
          </span>
        </button>
        <button type="button" className="tb" aria-label={L('展开', 'Restore')} data-tip={L('继续写信', 'Resume writing')} data-tip-pos="up" onClick={restore}><Icon name="up" size={14} /></button>
        <button type="button" className="tb" aria-label={L('关闭（自动存草稿）', 'Close (saves draft)')} data-tip={L('关闭并存草稿', 'Close and save draft')} data-tip-pos="up" onClick={close}><Icon name="x" size={14} /></button>
      </div>
    )
  }

  return (
    <Sheet onClose={close} className="compose" label={title} pinned>
      <div className="c-bar" data-tauri-drag-region>
        <button className="btn primary sq" onClick={send}><Icon name="send" size={15} />{L('发送', 'Send')}</button>
        <span style={{ width: .5, height: 18, background: 'var(--line)', margin: '0 6px' }} />
        <button className="tb" aria-label={L('添加附件', 'Attach files')} data-tip={L('添加附件', 'Attach files')} onClick={async () => {
          const r = await pickFiles({ multiple: true, title: L('选择附件', 'Choose attachments') }).catch(() => null)
          if (r) {
            const picked = Array.isArray(r) ? r : [r]
            setFiles((f) => {
              const added = picked.filter((p) => !f.includes(p))
              if (added.length) touch()
              return added.length ? [...f, ...added] : f
            })
          }
        }}><Icon name="clip" /></button>
        <button className="tb" aria-label={L('舍弃草稿', 'Discard draft')} data-tip={L('舍弃草稿', 'Discard draft')} onClick={async () => { if (!body.trim() || await ask(L('舍弃这封草稿？', 'Discard this draft?'))) discard() }}><Icon name="trash" /></button>
        <div className="grow truncate" data-tauri-drag-region style={{ textAlign: 'center', fontSize: 13, fontWeight: 600 }}>{title}</div>
        {s.aiConfigured ? (
          <button className="btn sm sq" style={{ background: aiOpen ? 'var(--sel)' : 'transparent', boxShadow: 'none' }} aria-pressed={aiOpen} onClick={() => setAiOpen(!aiOpen)}><Icon name="sparkle" size={15} />{L('AI 助手', 'AI assistant')}</button>
        ) : (
          <button className="btn sm sq" style={{ background: 'transparent', boxShadow: 'none', color: 'var(--sec)' }} data-tip={L('改写、翻译、核对要点要先设置 AI', 'Set up AI to rewrite, translate and fact check')} onClick={() => s.toast(L('还没设置 AI', "AI isn't set up yet"), { action: { label: L('存草稿并去设置', 'Save draft and set up'), run: async () => { if (useApp.getState().compose?.key === c.key) await closeRef.current(); s.openAiSettings() } }, ttl: 6000 })}><Icon name="sparkle" size={15} />{L('AI 助手', 'AI assistant')}</button>
        )}
        <button className="tb" aria-label={L('最小化到底部', 'Minimize to dock')} data-tip={L('最小化（边看邮件边写）', 'Minimize to browse mail')} onClick={minimize}><Icon name="minus" /></button>
        <button className="tb" aria-label={L('关闭（自动存草稿）', 'Close (saves draft)')} data-tip={L('关闭，自动存草稿', 'Close and save draft')} onClick={close}><Icon name="x" /></button>
      </div>
      <div className="c-main">
        <div className="c-edit" style={{ position: 'relative' }}>
          <div className="c-field">
            <span className="k">{L('发件人', 'From')}</span>
            <select value={accountId} onChange={(e) => { setAccountId(Number(e.target.value)); touch() }} className="field" style={{ width: 'auto', height: 28, fontSize: 13, padding: '0 8px', maxWidth: '100%' }} aria-label={L('发件账号', 'Sending account')}>
              {s.accounts.map((a) => <option key={a.id} value={a.id}>{(a.label ? `${a.label} · ` : '') + a.email}</option>)}
            </select>
          </div>
          <Recipients id="c-to" label={L('收件人', 'To')} list={rc.to} onChange={(v) => { setRc({ ...rc, to: v }); touch() }} query={rcInput.to} onQueryChange={(v) => { setRcInput((x) => ({ ...x, to: v })); touch() }} extra={!showCc && <button className="btn link sm" onClick={() => setShowCc(true)}>{L('抄送 · 密送', 'Cc · Bcc')}</button>}
            moveTo={[{ label: L('移到抄送', 'Move to Cc'), run: (a) => moveRc('to', 'cc', a) }, { label: L('移到密送', 'Move to Bcc'), run: (a) => moveRc('to', 'bcc', a) }]} />
          {showCc && <Recipients label={L('抄送', 'Cc')} list={rc.cc} onChange={(v) => { setRc({ ...rc, cc: v }); touch() }} query={rcInput.cc} onQueryChange={(v) => { setRcInput((x) => ({ ...x, cc: v })); touch() }}
            moveTo={[{ label: L('移到收件人', 'Move to To'), run: (a) => moveRc('cc', 'to', a) }, { label: L('移到密送', 'Move to Bcc'), run: (a) => moveRc('cc', 'bcc', a) }]} />}
          {showCc && <Recipients label={L('密送', 'Bcc')} list={rc.bcc} onChange={(v) => { setRc({ ...rc, bcc: v }); touch() }} query={rcInput.bcc} onQueryChange={(v) => { setRcInput((x) => ({ ...x, bcc: v })); touch() }}
            moveTo={[{ label: L('移到收件人', 'Move to To'), run: (a) => moveRc('bcc', 'to', a) }, { label: L('移到抄送', 'Move to Cc'), run: (a) => moveRc('bcc', 'cc', a) }]} />}
          <div className="c-field"><span className="k">{L('主题', 'Subject')}</span><input value={subject} onChange={(e) => { setSubject(e.target.value); touch() }} aria-label={L('主题', 'Subject')} style={{ fontWeight: 500 }} /></div>
          <div className="row" style={{ padding: '10px 24px 0', gap: 10 }}>
            <Seg small value={mode} onChange={setMode} options={[['edit', L('编辑', 'Edit')], ['preview', L('预览', 'Preview')]]} />
            <span className="row" style={{ gap: 5, fontSize: 12, color: 'var(--sec)' }}><Icon name="markdown" size={16} />{L('支持 Markdown，发送时自动排版', 'Markdown supported, formatted when sent')}</span>
            {mode === 'edit' && (
              <span className="row" style={{ marginLeft: 'auto', gap: 2 }}>
                {([['B', L('粗体', 'Bold'), () => wrap('**', '**', L('粗体', 'bold'))], ['I', L('斜体', 'Italic'), () => wrap('*', '*', L('斜体', 'italic'))], ['•', L('列表', 'Bulleted list'), () => prefix('- ')], ['1.', L('编号', 'Numbered list'), () => prefix('1. ')], ['❝', L('引用', 'Quote'), () => prefix('> ')], ['🔗', L('链接', 'Link'), () => wrap('[', '](https://)', L('链接文字', 'link text'))]] as [string, string, () => void][]).map(([t, tip, run]) => (
                  <button key={tip} className="tb" style={{ width: 26, height: 26, fontSize: 12.5, fontWeight: t === 'B' ? 700 : 500, fontStyle: t === 'I' ? 'italic' : undefined }} aria-label={tip} data-tip={tip} onMouseDown={(e) => e.preventDefault()} onClick={run}>{t}</button>
                ))}
              </span>
            )}
          </div>
          {mode === 'edit' ? (
            <>
              <textarea ref={bodyRef} value={body} onChange={(e) => { setBody(e.target.value); touch() }} placeholder={L('写点什么…', 'Write something…')} aria-label={L('正文', 'Message body')} spellCheck={false} />
              {accSig && (noSig ? (
                <div className="c-sig off">
                  <div className="head"><span className="k">{L('这封不带签名', 'No signature on this email')}</span><button className="btn link sm" onClick={() => { setNoSig(false); touch() }}>{L('加上签名', 'Add it back')}</button></div>
                </div>
              ) : (
                <div className="c-sig">
                  <div className="head"><span className="k">{L('签名（发送时自动加在正文后面）', 'Signature (added after your message when sent)')}</span><button className="btn link sm" onClick={() => { setNoSig(true); touch() }}>{L('这封不带', 'Leave it off this email')}</button></div>
                  <MdView className="sig-preview" md={accSig} />
                </div>
              ))}
            </>
          ) : (
            <MdView className="preview" html={preview} />
          )}
          {initial.quote && (
            <div style={{ padding: '0 24px 8px' }}>
              <button className="btn sm sq" style={{ background: 'var(--well)', boxShadow: 'none', color: 'var(--sec)' }} onClick={() => setShowQuote(!showQuote)}>
                {showQuote ? L('收起引用的原邮件', 'Hide original email') : L(`··· 显示${c.mode === 'forward' ? '转发' : '引用'}的原邮件`, `··· Show ${c.mode === 'forward' ? 'forwarded' : 'quoted'} email`)}
              </button>
              {showQuote && <pre style={{ margin: '8px 0 0', maxHeight: 160, overflow: 'auto', fontFamily: 'var(--sans)', fontSize: 12.5, color: 'var(--sec)', whiteSpace: 'pre-wrap', borderLeft: '2px solid var(--line)', paddingLeft: 10 }}>{initial.quote.trim()}</pre>}
            </div>
          )}
          <div className="c-foot">
            {files.map((f) => {
              const name = f.split(/[\\/]/).pop() || f
              return (
                <span key={f} className="att sq" style={{ cursor: 'default' }}>
                  <span className="ext">{(name.split('.').pop() || 'FILE').slice(0, 4).toUpperCase()}</span>
                  <span className="truncate" style={{ maxWidth: 200 }}>{name}</span>
                  <button className="tb" style={{ width: 20, height: 20 }} aria-label={L(`移除 ${name}`, `Remove ${name}`)} onClick={() => { setFiles(files.filter((x) => x !== f)); touch() }}><Icon name="x" size={12} /></button>
                </span>
              )
            })}
            {!base && initial.mode === 'forward' && initial.replyMsg != null && <span style={{ fontSize: 12, color: 'var(--sec)' }}>{L('这是一封转发：原邮件如果有附件，发送时会一起带上', 'This is a forward: attachments from the original email, if any, are included when you send')}</span>}
            {base && initial.mode === 'forward' && base.atts.length > 0 && <span style={{ fontSize: 12, color: 'var(--sec)' }}>{L(`会带上原邮件的 ${base.atts.length} 个附件`, `Includes ${base.atts.length} ${base.atts.length === 1 ? 'attachment' : 'attachments'} from the original`)}</span>}
            {!!c.attNote && <span style={{ fontSize: 12, color: 'var(--sec)' }}>{L('原邮件的附件没有带过来，需要的话请重新添加', "Attachments from the original aren't included. Add them again if needed")}</span>}
            <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--ter)' }}>
              {savedAt ? L(`草稿已保存 ${new Date(savedAt).toTimeString().slice(0, 5)}　·　`, `Draft saved ${new Date(savedAt).toTimeString().slice(0, 5)}  ·  `) : ''}<span className="mono">{keyText('Ctrl ↵')}</span> {L('发送', 'to send')}
            </span>
          </div>
          {dragging && <div className="drop"><Icon name="clip" size={24} /><b>{L('松开即可添加附件', 'Drop to attach')}</b><span style={{ fontSize: 12 }}>{me(accountId)?.provider === 'outlook' && me(accountId)?.auth === 'oauth' ? L('Outlook 单封附件最多约 2 MB', 'Outlook allows about 2 MB of attachments per email') : L('单封邮件附件最多 25 MB', 'Up to 25 MB of attachments per email')}</span></div>}
        </div>

        {aiOpen && s.aiConfigured && (
          <aside className="ai-side">
            {base && (
              <div>
                <div className="h" style={{ fontSize: 11, fontWeight: 600, color: 'var(--ter)', margin: '0 0 8px 4px' }}>{L('语气', 'Tone')}</div>
                <Seg value={tone} onChange={setTone} options={[['pro', L('专业', 'Professional')], ['friendly', L('友好', 'Friendly')], ['brief', L('简洁', 'Concise')]]} />
                <button className="btn sq" style={{ width: '100%', marginTop: 8 }} disabled={!!aiBusy} onClick={aiDraft}>{aiBusy === 'draft' ? L('正在起草…', 'Drafting…') : body.trim() ? L('按这个语气重写回复', 'Rewrite reply in this tone') : L('起草回复', 'Draft reply')}</button>
              </div>
            )}
            <div>
              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--ter)', margin: '0 0 4px 4px' }}>{L('改写', 'Rewrite')}</div>
              <button className="act sq" disabled={!!aiBusy} onClick={() => rewrite('polish')}><Icon name="pen" style={{ color: 'var(--sec)' }} />{aiBusy === 'polish' ? L('正在润色…', 'Polishing…') : L('润色全文', 'Polish')}</button>
              <button className="act sq" disabled={!!aiBusy} onClick={(e) => menu.openBelow(e.currentTarget, TRANSLATE_TO.map(([l, en]) => ({ label: L(l, en), run: () => rewrite('translate', l) })))}>
                <Icon name="translate" style={{ color: 'var(--sec)' }} />{aiBusy === 'translate' ? L('正在翻译…', 'Translating…') : L('翻译成…', 'Translate to…')}
              </button>
              <button className="act sq" disabled={!!aiBusy} onClick={() => rewrite('shorten')}><Icon name="lines" style={{ color: 'var(--sec)' }} />{aiBusy === 'shorten' ? L('正在缩短…', 'Shortening…') : L('缩短一半', 'Shorten')}</button>
              {!base && <button className="act sq" disabled={!!aiBusy} onClick={() => rewrite('tone', tone)}><Icon name="sparkle" style={{ color: 'var(--sec)' }} />{L(`改成${tone === 'friendly' ? '友好' : tone === 'brief' ? '简洁' : '专业'}语气`, `Make it ${tone === 'friendly' ? 'friendly' : tone === 'brief' ? 'concise' : 'professional'}`)}</button>}
            </div>
            {(facts.length > 0 || placeholders.length > 0) && (
              <div>
                <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--ter)', margin: '0 0 8px 4px' }}>{L('要点核对', 'Fact check')}</div>
                <div className="group sq" style={{ padding: '4px 12px', fontSize: 12.5 }}>
                  {facts.map((f, i) => {
                    const ok = body.toLowerCase().includes(f.v.toLowerCase().replace(/\s+sets?$/, '').split(/[,，\s]/)[0]?.toLowerCase() || '###')
                    return (
                      <div key={i} className="row" style={{ minHeight: 32, borderTop: i ? '.5px solid var(--line-2)' : undefined, color: ok ? undefined : 'var(--sec)' }}>
                        <Icon name={ok ? 'check' : 'info'} size={15} style={{ color: ok ? 'var(--green-text)' : 'var(--ter)' }} />{f.k}{L('：', ': ')}{f.v}
                      </div>
                    )
                  })}
                  {placeholders.length > 0 && (
                    <div className="row" style={{ minHeight: 32, borderTop: facts.length ? '.5px solid var(--line-2)' : undefined, color: 'var(--amber-text)' }}>
                      <Icon name="alert" size={15} />{L(`还有 ${placeholders.length} 处占位没填：`, `${placeholders.length} unfilled ${placeholders.length === 1 ? 'placeholder' : 'placeholders'}: `)}{placeholders.slice(0, 2).join(' ')}
                    </div>
                  )}
                </div>
              </div>
            )}
            <div className="row" style={{ marginTop: 'auto', gap: 8, fontSize: 11.5, color: 'var(--sec)', alignItems: 'flex-start', padding: '0 4px' }}>
              <Icon name="lock" size={14} style={{ marginTop: 2 }} />{L('AI 只改草稿，不会替你发送。', 'AI only edits the draft. It never sends for you.')}
            </div>
          </aside>
        )}
      </div>
      {menu.node}
    </Sheet>
  )
}

/** 翻译目标语言：传给 AI 的是中文名，菜单按界面语言显示 */
const TRANSLATE_TO: [string, string][] = [['英文', 'English'], ['中文', 'Chinese'], ['意大利语', 'Italian'], ['德语', 'German'], ['法语', 'French'], ['西班牙语', 'Spanish'], ['日语', 'Japanese'], ['韩语', 'Korean'], ['俄语', 'Russian'], ['阿拉伯语', 'Arabic']]

function Recipients({ id, label, list, onChange, query, onQueryChange, extra, moveTo }: { id?: string; label: string; list: Addr[]; onChange: (v: Addr[]) => void; query: string; onQueryChange: (v: string) => void; extra?: React.ReactNode; moveTo?: { label: string; run: (a: Addr) => void }[] }) {
  // 右键地址移到别的栏（页面里的拖放在 Windows 上不触发，见 CLAUDE.md）
  const menu = useMenu()
  const movable = !!moveTo && moveTo.length > 0
  const q = query
  const setQ = onQueryChange
  const [sug, setSug] = useState<Addr[]>([])
  // 这批建议是按哪次输入查出来的。建议晚 0.12 秒才到：这期间按回车 / Tab，下拉里还是上一次输入的建议，不能拿来用
  const [sugFor, setSugFor] = useState('')
  const [hi, setHi] = useState(0)
  // 用没用方向键挑过：没挑过、又已经打完一个完整地址，就认用户打的，不拿排第一的建议顶掉（打 ann@a.co 不能变成 ann@a.com）
  const nav = useRef(false)
  useEffect(() => {
    nav.current = false
    if (!q.trim()) { setSug([]); return }
    let live = true
    const t = setTimeout(() => api.contacts(q).then((r) => { if (!live) return; setSug(r.filter((a) => !list.some((x) => x.email.toLowerCase() === a.email.toLowerCase()))); setSugFor(q); setHi(0) }).catch(() => {}), 120)
    return () => { live = false; clearTimeout(t) }
  }, [q])
  const picked = (): Addr | null => {
    if (!sug[hi] || sugFor !== q) return null
    const typed = q.trim()
    if (!nav.current && validEmail(typed)) return sug.find((a) => a.email.toLowerCase() === typed.toLowerCase()) ?? null
    return sug[hi]
  }
  const add = (a: Addr[]) => { onChange([...list, ...a.filter((x) => !list.some((y) => y.email.toLowerCase() === x.email.toLowerCase()))]); setQ(''); setSug([]) }
  const commit = () => { if (q.trim()) add(parseAddrs(q)) }
  return (
    <div className="c-field" style={{ position: 'relative', flexWrap: 'wrap', paddingTop: 4, paddingBottom: 4 }}>
      <span className="k">{label}</span>
      {list.map((a, i) => (
        <span key={i} className={`chip${validEmail(a.email) ? '' : ' bad'}${movable ? ' movable' : ''}`}
          title={movable ? L(`${a.email}（右键可移到别的栏）`, `${a.email} (right-click to move)`) : a.email}
          onContextMenu={movable ? (e) => { e.preventDefault(); menu.openAt(e.clientX, e.clientY, moveTo!.map((m) => ({ label: m.label, run: () => m.run(a) }))) } : undefined}>
          {a.name || a.email}
          <button aria-label={L(`移除 ${a.email}`, `Remove ${a.email}`)} onClick={() => onChange(list.filter((_, j) => j !== i))}><Icon name="x" size={10} /></button>
        </span>
      ))}
      <input id={id} autoCapitalize="off" autoCorrect="off" spellCheck={false} value={q} aria-label={label} style={{ minWidth: 140, height: 32 }}
        onChange={(e) => { const v = e.target.value; if (/[,;，；]$/.test(v)) { add(parseAddrs(v)) } else setQ(v) }}
        onBlur={() => setTimeout(commit, 150)}
        onPaste={(e) => { const t = e.clipboardData.getData('text'); if (/[,;\n]/.test(t)) { e.preventDefault(); add(parseAddrs(t)) } }}
        onKeyDown={(e) => {
          // 中文输入法选词时的回车不算提交
          if (e.nativeEvent.isComposing) return
          if (e.key === 'ArrowDown' && sug.length) { e.preventDefault(); nav.current = true; setHi((hi + 1) % sug.length) }
          else if (e.key === 'ArrowUp' && sug.length) { e.preventDefault(); nav.current = true; setHi((hi - 1 + sug.length) % sug.length) }
          else if (e.key === 'Enter' || e.key === 'Tab') { const p = picked(); if (p) { e.preventDefault(); add([p]) } else if (q.trim()) { e.preventDefault(); commit() } }
          else if (e.key === 'Backspace' && !q && list.length) onChange(list.slice(0, -1))
        }} />
      {extra && <span style={{ marginLeft: 'auto' }}>{extra}</span>}
      {sug.length > 0 && (
        <div className="menu sq" style={{ position: 'absolute', top: '100%', left: 64, minWidth: 300 }}>
          {sug.map((a, i) => (
            <button key={a.email} onMouseDown={(e) => { e.preventDefault(); add([a]) }} style={i === hi ? { background: 'var(--sel)' } : undefined}>
              <span className="grow truncate">{a.name || a.email}</span><span style={{ fontSize: 12, color: 'var(--sec)' }}>{a.name ? a.email : ''}</span>
            </button>
          ))}
        </div>
      )}
      {menu.node}
    </div>
  )
}
