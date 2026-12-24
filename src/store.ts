import { create } from 'zustand'
import { ask } from './lib/ask'
import { api, errText, type Account, type AskOut, type CatCount, type Counts, type Folder, type MsgFull, type MsgLite, type NotificationPatch, type Settings, type Status, type DraftIn } from './lib/api'
import { EN, L, syncLang } from './lib/i18n'

/** 点了发送、还在可撤销倒计时里的邮件数：这时不能重新加载界面（换语言） */
export const pendingSends = { n: 0 }
/** 点了发送、还没发完的草稿（撤销倒计时里的、正在交给服务器的）。这期间不能再从草稿箱打开它：
 *  再点一次发送就是两封；改了内容的话，第一次发成功会按编号把草稿连刚改的一起删掉 */
export const sendingDrafts = new Set<number>()
/** 写信窗口当前活跃时的自动存草稿钩子：最小化/开新邮件/更新前先替用户保存上一封 */
export const composeSaver: { fn: null | ((silent?: boolean) => Promise<void>); /** 写信窗口此刻的内容（锁定时留一份在内存里，解锁后原样打开） */ snap: null | (() => { draft: DraftIn; draftId: number | null; base: MsgFull | null }) } = { fn: null, snap: null }

export type View =
  | { kind: 'all'; accountId?: number }
  | { kind: 'important' }
  | { kind: 'later' }
  | { kind: 'bills' }
  | { kind: 'followup' }
  | { kind: 'sent' }
  | { kind: 'drafts' }
  | { kind: 'folder'; folderId: number; accountId: number }

export type ComposeMode = 'new' | 'reply' | 'replyAll' | 'forward' | 'draft'
export type Compose = {
  key: number; mode: ComposeMode; base?: MsgFull | null; draftId?: number | null
  prefill?: { to?: string; subject?: string; body?: string; accountId?: number }
  /** 重新打开草稿 / 撤销发送：整封恢复（抄送、密送、附件、回复关系） */
  draft?: DraftIn
  /** 「重新编辑」已发送的邮件：原邮件有几个附件没带过来，写信窗口提示一句 */
  attNote?: number
  /** 打开的这份内容还没存进草稿（锁定时留在内存里的那份）：一打开就当成改过的，马上存一次，直接关窗口也不会丢 */
  dirty?: boolean
}
/** 右下角更新卡片的状态。ready 等用户点；downloading / installing 是点了「更新并重启」之后；error 可以再试 */
export type UpdateState = { version: string; notes: string; phase: 'ready' | 'downloading' | 'installing' | 'error'; done: number; total: number; error: string }
export type Toast = { id: number; text: string; kind?: 'err'; action?: { label: string; run: () => void }; ttl?: number }
export type Page = 'mail' | 'todo' | 'digest' | 'settings' | 'invoices'
export type SearchOpts = { hasAtt: boolean; onlyUnread: boolean; days: number | null; accountId: number | null; serverIds: number[] }
const EMPTY_SEARCH_OPTS: SearchOpts = { hasAtt: false, onlyUnread: false, days: null, accountId: null, serverIds: [] }

const PAGE = 80
let seq = 0
let listRequestSeq = 0
let openComposeSeq = 0

type S = {
  ready: boolean
  accounts: Account[]
  folders: Folder[]
  settings: Settings | null
  status: Record<number, Status>
  counts: Counts
  aiConfigured: boolean
  aiUsedToday: number
  version: string
  /** 程序自己的完整路径（设置页 MCP 配置片段用） */
  exePath: string
  /** 便携版（免安装）：不显示开机自启，更新卡片改成去下载 */
  portable: boolean
  /** 数据实际放在哪个文件夹 */
  dataDir: string
  /** 这个版本能用的一键登录 */
  oauth: string[]
  /** 用户自备的 Google OAuth 客户端 ID 是否已保存对应的客户端密钥 */
  googleOauthHasSecret: boolean
  /** 全局自定义代理已保存的用户名与是否有密码（密码永不传给前端） */
  proxyUser: string
  proxyHasPass: boolean
  page: Page
  settingsTab: string
  view: View
  filter: string
  /** 当前视图里各 AI 分类的封数（分类页签、整理用） */
  cats: CatCount[]
  search: string
  searchOpts: SearchOpts
  /** 问邮箱：搜索框里的问题交给 AI 回答 */
  ask: { q: string; busy: boolean; out?: AskOut; err?: string } | null
  /** 从简报、问邮箱出处打开的、不在当前列表里的那封：列表刷新时别把它关掉 */
  pinned: number | null
  items: MsgLite[]
  total: number
  loading: boolean
  loadingMore: boolean
  selected: number | null
  checked: Set<number>
  /** 「移动到…」选择框：要移动的邮件（同一个账号） */
  movePick: { ids: number[]; accountId: number } | null
  open: MsgFull | null
  /** 按会话显示：正在看的这一串（按时间从早到晚；只有一封时为空） */
  thread: MsgLite[]
  /** 这一串里除了当前这封之外展开着的邮件 */
  expanded: Record<number, MsgFull>
  /** 正在看的会话（账号:会话编号）：列表里据此高亮那一行 */
  threadKey: string | null
  openLoading: boolean
  openError: string
  compose: Compose | null
  /** 写信窗口最小化停靠在底部（方便边翻老邮件边写信） */
  composeMin: boolean
  addAccount: false | string
  repairAccount: number | null
  /** 教程弹窗（欢迎页用；有账号后在设置里看） */
  guide: boolean
  toasts: Toast[]
  update: UpdateState | null

  set: (p: Partial<S>) => void
  boot: (opts?: { skipLangReload?: boolean }) => Promise<boolean>
  refreshMeta: () => Promise<void>
  go: (v: View) => void
  setFilter: (f: string) => void
  doSearch: (q: string) => void
  setSearchOpts: (p: Partial<SearchOpts>, silent?: boolean) => void
  loadList: (silent?: boolean) => Promise<void>
  loadMore: () => Promise<void>
  select: (id: number | null) => Promise<void>
  reloadOpen: () => Promise<void>
  /** 取当前这封所在的整串会话；auto：顺便把没读的展开并标为已读（刚点开时） */
  loadThread: (auto: boolean) => Promise<void>
  /** 会话里点另一封：把它设为当前邮件（回复、删除等操作针对它） */
  focusMsg: (id: number) => Promise<void>
  toggleCheck: (id: number) => void
  selectAllView: () => Promise<void>
  mark: (ids: number[], p: { seen?: boolean; flagged?: boolean }) => Promise<void>
  /** 一键已读：当前列表（视图、账号、页签、搜索）里的未读全部标为已读，可撤销 */
  markAllRead: () => Promise<void>
  /** 整理：当前视图里的通知、订阅全部标为已读，可撤销 */
  tidy: () => Promise<void>
  loadCats: () => Promise<void>
  askAi: (q: string) => Promise<void>
  /** 打开某封邮件（从简报、问邮箱的出处跳过来）：不在当前列表里就先回到全部收件箱 */
  openMsg: (id: number, view?: View) => Promise<void>
  /** 整理：把当前视图里符合条件的邮件全部归档（先确认，可撤销） */
  bulkArchive: (over: { filter: string; view?: 'all'; accountId?: null }, what: string) => Promise<void>
  move: (ids: number[], target: string, label: string) => Promise<void>
  removeForever: (ids: number[]) => Promise<void>
  later: (ids: number[], until: number | null) => Promise<void>
  openCompose: (mode: ComposeMode, base?: MsgFull | null, extra?: Partial<Compose>) => void
  /** 去「设置 → AI 与模型」 */
  openAiSettings: () => void
  /** 下载并安装新版本（装完自动重启） */
  installUpdate: (version: string) => Promise<void>
  /** 有新版本：亮出更新卡片。force = 用户自己点的「检查更新」，不管之前点没点过「以后再说」 */
  offerUpdate: (version: string, notes: string, force?: boolean) => void
  dismissUpdate: () => void
  updateProgress: (p: { version?: string; notes?: string; done?: number; total?: number | null; installing?: boolean }) => void
  toast: (text: string, opt?: Partial<Toast>) => number
  drop: (id: number) => void
  saveSettings: (p: Partial<Settings>) => Promise<boolean>
  saveNotificationSettings: (p: NotificationPatch) => Promise<boolean>
}

/** 点了「以后再说」的版本和时间：同一个版本 3 天内不再自己弹出来（「检查更新」不受这个限制） */
const UPDATE_LATER = 'kjm.update.later'
let updateAsking = false
function updateSnoozed(version: string): boolean {
  try {
    const [v, at] = (localStorage.getItem(UPDATE_LATER) || '').split('|')
    const diff = Date.now() - Number(at)
    return v === version && diff >= 0 && diff < 3 * 86400_000
  } catch { return false }
}
const updateBusy = (u: UpdateState | null) => !!u && (u.phase === 'downloading' || u.phase === 'installing')

const NO_THREAD = { thread: [] as MsgLite[], expanded: {} as Record<number, MsgFull>, threadKey: null as string | null }
/** 现在的列表是不是按会话显示（搜索结果和重点、稍后处理等视图仍按单封） */
export const threadsOn = (s: Pick<S, 'settings' | 'view' | 'search'>) => !!s.settings?.conversationView && !s.search && (s.view.kind === 'all' || s.view.kind === 'folder' || s.view.kind === 'sent')
export const rowKey = (m: MsgLite) => (m.thread ? `${m.accountId}:${m.thread.id}` : null)
/** 当前邮件在列表里是第几行（按会话显示时，当前邮件可能是那一行会话里较早的一封） */
export const curRow = (s: Pick<S, 'items' | 'selected' | 'threadKey'>) => s.items.findIndex((m) => m.id === s.selected || (!!s.threadKey && rowKey(m) === s.threadKey))
/** 「未读」页签里正在看的那一行：交给后端按同一视图条件校验，还属于当前视图才留着，移走/删除则自动消失（#20） */
const keepIdFor = (s: Pick<S, 'filter' | 'selected' | 'pinned' | 'items' | 'threadKey'>) => {
  if (s.filter !== 'unread' || !s.selected || s.selected === s.pinned) return null
  const at = curRow(s)
  return at >= 0 ? s.items[at].id : s.selected
}
const unreadIn = (list: MsgLite[]) => list.filter((x) => !x.seen && x.role !== 'sent' && x.role !== 'drafts').length

const queryFor = (s: Pick<S, 'view' | 'filter' | 'search' | 'searchOpts' | 'settings'>, offset: number, limit: number) => {
  const v = s.view
  const searching = !!s.search.trim()
  return {
    threads: !!s.settings?.conversationView,
    view: (v.kind === 'drafts' ? 'all' : v.kind === 'folder' ? 'folder' : v.kind) as 'all' | 'important' | 'later' | 'bills' | 'followup' | 'sent' | 'folder',
    accountId: searching ? s.searchOpts.accountId : v.kind === 'all' ? v.accountId ?? null : v.kind === 'folder' ? v.accountId : null,
    folderId: v.kind === 'folder' ? v.folderId : null,
    // 搜索时分类/未读页签已隐藏，改由搜索筛选胶囊全权控制，避免旧页签暗中过滤搜索结果
    filter: searching ? undefined : s.filter,
    search: s.search,
    hasAtt: searching && s.searchOpts.hasAtt ? true : undefined,
    onlyUnread: searching && s.searchOpts.onlyUnread ? true : undefined,
    days: searching && s.searchOpts.days ? s.searchOpts.days : null,
    includeIds: searching && s.searchOpts.serverIds.length ? s.searchOpts.serverIds : undefined,
    offset,
    limit,
  }
}

let markingAll = false
// 问号、「吗/呢」结尾才算提问；疑问词开头的还要够长，免得「哪吒汽车」「几何」这种搜索也去调模型
const isQuestion = (t: string) => /[?？]\s*$|[吗呢]\s*$/.test(t) || (t.length >= 8 && /^(多少|哪|什么|谁|是否|有没有|几|怎么|为什么|何时|上次|最近一次)/.test(t))
  // 英文：what/when/how 这类疑问词开头且至少 4 个词才算提问；「do not reply」「can opener」这种搜索不算
  || (/^(what|when|where|who|which|how|why)\b/i.test(t) && t.trim().split(/\s+/).length >= 4)
/** 一键已读之后又点开看过的邮件：撤销时不要把它们改回未读 */
const openedSince = new Set<number>()
const BULK_CONFIRM = 50

/** 一键已读 / 整理：按当前列表（可覆盖筛选）把未读标为已读，可撤销 */
async function bulkRead(over: Partial<ReturnType<typeof queryFor>>, emptyText: string, doneText: (n: number) => string, confirmText: (n: number) => string) {
  if (markingAll) return // 连点两下只标一次
  markingAll = true
  const s = useApp.getState()
  try {
    // 只标列表画出来时已有的邮件，刚到、还没显示的新信不动
    const maxId = s.items.reduce((m, x) => Math.max(m, x.id), 0)
    const q = { ...queryFor(s, 0, 1), ...over, maxId: maxId || null }
    // 封数多（多半包括没加载出来的）先确认，免得误点一下把几千封都标了
    const pre = await api.markViewRead(q, true)
    if (!pre.length) { s.toast(emptyText); return }
    if (pre.length > BULK_CONFIRM && !await ask(confirmText(pre.length))) return
    const ids = await api.markViewRead(q)
    if (!ids.length) { s.toast(emptyText); return }
    openedSince.clear()
    const hit = new Set(ids)
    useApp.setState({ items: useApp.getState().items.map((m) => (hit.has(m.id) ? { ...m, seen: true } : m)) })
    s.toast(doneText(ids.length), { action: { label: L('撤销', 'Undo'), run: () => s.mark(ids.filter((id) => !openedSince.has(id)), { seen: false }) }, ttl: 6000 })
  } catch (e) { s.toast(errText(e), { kind: 'err' }) } finally { markingAll = false }
}

export const useApp = create<S>((set, get) => ({
  ready: false,
  accounts: [],
  folders: [],
  settings: null,
  status: {},
  counts: { inboxUnread: 0, important: 0, todos: 0, later: 0, drafts: 0, bills: 0, followups: 0 },
  aiConfigured: false,
  aiUsedToday: 0,
  version: '',
  exePath: '',
  portable: false,
  dataDir: '',
  oauth: [],
  googleOauthHasSecret: false,
  proxyUser: '',
  proxyHasPass: false,
  page: 'mail',
  settingsTab: 'general',
  view: { kind: 'all' },
  filter: 'all',
  cats: [],
  search: '',
  searchOpts: { ...EMPTY_SEARCH_OPTS },
  ask: null,
  pinned: null,
  items: [],
  total: 0,
  loading: true,
  loadingMore: false,
  selected: null,
  checked: new Set(),
  movePick: null,
  open: null,
  ...NO_THREAD,
  openLoading: false,
  openError: '',
  compose: null,
  composeMin: false,
  addAccount: false,
  repairAccount: null,
  guide: false,
  toasts: [],
  update: null,

  set: (p) => set(p),

  boot: async (opts) => {
    const b = await api.bootstrap()
    const langChanged = b.lang !== (EN ? 'en' : 'zh')
    // 设置里的语言和当前显示的不一样（换了系统语言、或在别处改过）：重新加载成对的语言（导入备份时可跳过强刷，以免打断发信/草稿/提示条）
    if (!opts?.skipLangReload && syncLang(b.lang)) return true
    const status: Record<number, Status> = {}
    for (const s of b.status) status[s.accountId] = s
    set({ accounts: b.accounts, folders: b.folders, settings: b.settings, status, counts: b.counts, aiConfigured: b.aiConfigured, aiUsedToday: b.aiUsedToday, version: b.version, portable: b.portable, dataDir: b.dataDir, exePath: b.exePath ?? '', oauth: b.oauth, googleOauthHasSecret: !!b.googleOauthHasSecret, proxyUser: b.proxyUser ?? '', proxyHasPass: !!b.proxyHasPass, ready: true })
    if (b.accounts.length) await get().loadList()
    return langChanged
  },

  refreshMeta: async () => {
    try {
      const b = await api.bootstrap()
      set({ accounts: b.accounts, folders: b.folders, counts: b.counts, aiConfigured: b.aiConfigured, aiUsedToday: b.aiUsedToday, googleOauthHasSecret: !!b.googleOauthHasSecret, proxyUser: b.proxyUser ?? '', proxyHasPass: !!b.proxyHasPass })
    } catch { /* 后台刷新失败不打扰 */ }
  },

  go: (v) => {
    set({ pinned: null, page: 'mail', view: v, filter: 'all', cats: [], search: '', searchOpts: { ...EMPTY_SEARCH_OPTS }, selected: null, open: null, ...NO_THREAD, checked: new Set(), items: [], loading: true })
    if (v.kind === 'folder') api.openFolder(v.folderId).catch(() => {})
    if (v.kind !== 'drafts') get().loadList()
    else set({ loading: false })
  },

  setFilter: (f) => {
    set({ pinned: null, filter: f, selected: null, open: null, ...NO_THREAD, checked: new Set(), items: [], loading: true })
    get().loadList()
  },

  doSearch: (q) => {
    const t = q.trim()
    const cur = get()
    const v = cur.view
    const viewAcc = v.kind === 'all' ? v.accountId ?? null : v.kind === 'folder' ? v.accountId : null
    const nextOpts: SearchOpts = !t
      ? { ...EMPTY_SEARCH_OPTS }
      : cur.search
        ? { ...cur.searchOpts, serverIds: [] }
        : { ...EMPTY_SEARCH_OPTS, accountId: viewAcc }
    set({ pinned: null, page: 'mail', search: t, searchOpts: nextOpts, ask: null, selected: null, open: null, ...NO_THREAD, checked: new Set(), items: [], loading: true })
    get().loadList()
    // 像是在提问（问号结尾、疑问词开头）就直接问 AI，结果显示在搜索结果上方
    if (t && get().aiConfigured && isQuestion(t)) get().askAi(t)
  },

  setSearchOpts: (p, silent) => {
    const next = { ...get().searchOpts, ...p }
    if (silent) {
      set({ searchOpts: next })
      get().loadList(true)
      return
    }
    set({ pinned: null, searchOpts: next, selected: null, open: null, ...NO_THREAD, checked: new Set(), items: [], loading: true })
    get().loadList()
  },

  askAi: async (q) => {
    set({ ask: { q, busy: true } })
    try {
      const out = await api.aiAsk(q)
      if (get().ask?.q === q) set({ ask: { q, busy: false, out } })
    } catch (e) {
      if (get().ask?.q === q) set({ ask: { q, busy: false, err: errText(e) } })
    }
  },

  openMsg: async (id, view) => {
    // 指定了视图（待跟进、账单发票）就切过去；否则留在原地（问邮箱的答案、搜索结果都还在），信不在列表里也照样打开
    if (view) {
      set({ page: 'mail', view, filter: 'all', cats: [], search: '', searchOpts: { ...EMPTY_SEARCH_OPTS }, ask: null, ...NO_THREAD, checked: new Set() })
      await get().loadList()
    } else if (get().page !== 'mail') {
      set({ page: 'mail' })
      if (!get().items.length) await get().loadList()
    }
    set({ pinned: get().items.some((m) => m.id === id) ? null : id })
    await get().select(id)
  },

  bulkArchive: async (over, what) => {
    const s = get()
    try {
      // 封数是确认框里给用户看过的；这里不用当前列表的 maxId（换了筛选、视图时它对不上）
      const v = s.view
      const viewAcc = v.kind === 'all' ? v.accountId ?? null : v.kind === 'folder' ? v.accountId : null
      const ids = await api.viewIds({ ...queryFor(s, 0, 1), accountId: viewAcc, search: '', hasAtt: undefined, onlyUnread: undefined, days: null, includeIds: undefined, ...over, maxId: null })
      if (!ids.length) { s.toast(L(`没有要归档的${what}`, `No ${what} to archive`)); return }
      if (!await ask(L(`把 ${ids.length} 封${what}都归档？归档后可以在「归档」文件夹里找到，弹出的提示里也能撤销。`, `Archive ${ids.length} ${what}? You'll find them in the Archive folder, and you can undo from the notice that appears.`))) return
      await get().move(ids, 'archive', L('归档', 'archived'))
    } catch (e) { s.toast(errText(e), { kind: 'err' }) }
  },

  loadList: async (silent = false) => {
    const s = get()
    if (s.view.kind === 'drafts') return
    const request = ++listRequestSeq
    if (!silent) set({ loading: true })
    const key = JSON.stringify(queryFor(s, 0, 0))
    try {
      const keepId = keepIdFor(s)
      const r = await api.list({ ...queryFor(s, 0, Math.max(PAGE, silent ? s.items.length : 0)), ...(keepId != null ? { keepId } : {}) })
      if (request !== listRequestSeq || JSON.stringify(queryFor(get(), 0, 0)) !== key) return // 期间又发起了更新的列表请求，或切换了视图
      const items = r.items
      set({ items, total: r.total })
      get().loadCats()
      // 选中的邮件被移走了：自动选下一封
      const sel = get().selected
      // 按会话显示时，正在看的可能是那一行里较早的一封：那一串还在列表里就不关，顺便把串更新一下（来了新回复）
      const tk = get().threadKey
      const rowStill = !!tk && items.some((m) => rowKey(m) === tk)
      if (sel && sel !== get().pinned && !items.some((m) => m.id === sel) && !rowStill) set({ selected: null, open: null, ...NO_THREAD })
      else if (sel && tk) get().loadThread(false)
    } catch (e) {
      if (request === listRequestSeq) get().toast(errText(e), { kind: 'err' })
    } finally {
      if (request === listRequestSeq && JSON.stringify(queryFor(get(), 0, 0)) === key) set({ loading: false })
    }
  },

  loadMore: async () => {
    const s = get()
    if (s.loadingMore || s.items.length >= s.total) return
    set({ loadingMore: true })
    const key = JSON.stringify(queryFor(s, 0, 0))
    const request = listRequestSeq
    try {
      const keepId = keepIdFor(s)
      const r = await api.list({ ...queryFor(s, s.items.length, PAGE), ...(keepId != null ? { keepId } : {}) })
      if (request !== listRequestSeq || JSON.stringify(queryFor(get(), 0, 0)) !== key) return
      const have = new Set(get().items.map((m) => m.id))
      set({ items: [...get().items, ...r.items.filter((m) => !have.has(m.id))], total: r.total })
    } finally {
      set({ loadingMore: false })
    }
  },

  select: async (id) => {
    // 换到同一串会话里的另一封时，串留着；其余情况先清掉
    set({ selected: id, openError: '', ...(id !== get().pinned ? { pinned: null } : {}), ...(id != null && get().thread.some((x) => x.id === id) ? {} : NO_THREAD) })
    if (id == null) { set({ open: null }); return }
    openedSince.add(id)
    const lite = get().items.find((m) => m.id === id)
    set({ openLoading: true, open: get().open?.id === id ? get().open : null })
    try {
      const full = await api.get(id)
      if (get().selected !== id) return
      set({ open: full })
      // 不在列表里的（从简报、问邮箱打开）按完整邮件判断
      const st = lite ?? full
      if (!st.seen && st.role !== 'drafts') get().mark([id], { seen: true })
      if (threadsOn(get()) && id !== get().pinned) await get().loadThread(true)
    } catch (e) {
      if (get().selected === id) set({ openError: errText(e) })
    } finally {
      if (get().selected === id) set({ openLoading: false })
    }
  },

  reloadOpen: async () => {
    const id = get().selected
    if (!id) return
    try {
      const full = await api.get(id)
      if (get().selected === id) set({ open: full })
    } catch { /* ignore */ }
  },

  loadThread: async (auto) => {
    const id = get().selected
    if (!id) return
    try {
      const r = await api.thread(id)
      if (get().selected !== id) return
      const key = r.id ? `${r.accountId}:${r.id}` : null
      if (r.items.length <= 1) { set({ thread: [], expanded: {}, threadKey: key }); return }
      const inChain = new Set(r.items.map((x) => x.id))
      set({ thread: r.items, threadKey: key, expanded: Object.fromEntries(Object.entries(get().expanded).filter(([k]) => inChain.has(Number(k)))) })
      if (!auto) return
      // 刚点开：串里没读过的也展开（最多最近 10 封，免得一下子下载太多正文），展开了就算读过
      const fresh = r.items.filter((x) => x.id !== id && !x.seen && x.role !== 'sent' && x.role !== 'drafts').slice(-10)
      const shown: number[] = []
      for (const x of fresh) {
        try {
          const full = await api.get(x.id)
          if (get().selected !== id) break
          set({ expanded: { ...get().expanded, [x.id]: full } })
          shown.push(x.id)
        } catch { /* 这封取不到正文就先折叠着 */ }
      }
      if (shown.length) {
        shown.forEach((x) => openedSince.add(x))
        get().mark(shown, { seen: true })
      }
    } catch { /* 取不到整串就按单封显示 */ }
  },

  focusMsg: async (id) => {
    let full = get().expanded[id]
    if (!full) {
      try { full = await api.get(id) } catch (e) { get().toast(errText(e), { kind: 'err' }); return }
    }
    if (!get().thread.some((x) => x.id === id)) return // 期间换了别的邮件
    set({ selected: id, open: full, openError: '' })
    openedSince.add(id)
    if (!full.seen && full.role !== 'drafts') get().mark([id], { seen: true })
  },

  toggleCheck: (id) => {
    const c = new Set(get().checked)
    if (c.has(id)) c.delete(id)
    else c.add(id)
    set({ checked: c })
  },

  selectAllView: async () => {
    const s = get()
    try {
      const ids = await api.viewIds({ ...queryFor(s, 0, 1), maxId: null })
      // 等的时候切到别的文件夹 / 页签 / 搜索了，或者用户自己又改了勾选：这批结果不用
      const now = get()
      if (now.view !== s.view || now.filter !== s.filter || now.search !== s.search || now.page !== 'mail' || now.checked !== s.checked) return
      set({ checked: new Set(ids) })
      if (!ids.length) get().toast(L('当前视图没有可选择的邮件', 'There are no selectable emails in this view'))
      else if (ids.length >= 5000 && s.total > ids.length) get().toast(L(`已选择前 ${ids.length} 封（当前视图共 ${s.total} 封）`, `Selected the first ${ids.length} of ${s.total} emails in this view`), { ttl: 6000 })
    } catch (e) { get().toast(errText(e), { kind: 'err' }) }
  },

  markAllRead: () => bulkRead({}, L('这里没有未读邮件', 'No unread emails here'), (n) => L(`已把 ${n} 封标为已读`, `Marked ${n} as read`), (n) => L(`把这里的 ${n} 封未读邮件都标为已读？`, `Mark all ${n} unread emails here as read?`)),
  tidy: () => bulkRead({ filter: 'bulk', search: '' }, L('通知和订阅都已经读过了', 'All notifications and newsletters are already read'), (n) => L(`已把 ${n} 封通知和订阅标为已读`, `Marked ${n} notifications and newsletters as read`), (n) => L(`把 ${n} 封没读的通知和订阅都标为已读？`, `Mark ${n} unread notifications and newsletters as read?`)),
  loadCats: async () => {
    const s = get()
    const k = s.view.kind
    if (k !== 'all' && k !== 'folder') { if (s.cats.length) set({ cats: [] }); return }
    const key = JSON.stringify(queryFor(s, 0, 0))
    try {
      const cats = await api.categoryCounts({ ...queryFor(s, 0, 0), filter: '', search: '' })
      if (JSON.stringify(queryFor(get(), 0, 0)) === key) set({ cats })
    } catch { /* 页签数字拿不到就不显示 */ }
  },
  mark: async (ids, p) => {
    if (!ids.length) return
    const hit = new Set(ids)
    // 先改界面
    const upd = <T extends MsgLite>(m: T): T => (hit.has(m.id) ? { ...m, ...(p.seen != null ? { seen: p.seen } : {}), ...(p.flagged != null ? { flagged: p.flagged } : {}) } : m)
    // 按会话显示：正在看的这一串里的邮件、列表里那一行的未读数也跟着改
    const thread = get().thread.map(upd)
    const tk = thread.length && p.seen != null ? get().threadKey : null
    set({
      items: get().items.map((m) => {
        const x = upd(m)
        return tk && x.thread && rowKey(x) === tk ? { ...x, thread: { ...x.thread, unread: unreadIn(thread) } } : x
      }),
      open: get().open ? upd(get().open!) : get().open,
      ...(thread.length ? { thread, expanded: Object.fromEntries(Object.entries(get().expanded).map(([k, v]) => [k, upd(v)])) } : {}),
    })
    try {
      await api.mark(ids, p) // 后端会发 mail-changed，计数随之刷新
    } catch (e) {
      get().toast(errText(e), { kind: 'err' })
      get().loadList(true)
    }
  },

  move: async (ids, target, label) => {
    const s = get()
    const idSet = new Set(ids)
    const picked = s.items.filter((m) => idSet.has(m.id))
    const view = s.view
    const inTrash = view.kind === 'folder' && !s.search && s.folders.find((f) => f.id === view.folderId)?.role === 'trash'
    if (target === 'trash' && ids.length > 0 && picked.every((m) => m.role === 'trash') && (picked.length === ids.length || inTrash)) {
      if (await ask(L(`彻底删除这 ${ids.length} 封邮件？删除后不能恢复。`, `Permanently delete ${ids.length === 1 ? 'this email' : `these ${ids.length} emails`}? This can't be undone.`))) await get().removeForever(ids)
      return
    }
    const idx = s.selected ? curRow(s) : -1
    const rest = s.items.filter((m) => !idSet.has(m.id))
    let next: number | null = s.selected
    if (s.selected && idSet.has(s.selected)) {
      // 按会话显示：这一串里还有别的邮件就留在这一串，看剩下的最新一封
      const remain = s.thread.filter((x) => !idSet.has(x.id))
      next = remain.length ? remain[remain.length - 1].id : rest[Math.min(idx, rest.length - 1)]?.id ?? null
    }
    set({ items: rest, total: Math.max(0, s.total - picked.length), checked: new Set() })
    if (next !== s.selected) get().select(next)
    try {
      const token = await api.move(ids, target)
      // 撤销窗口从这里就开始算了：提示马上出，不等列表刷新（大邮箱刷新慢时，等它出来可能已经撤销不了）
      // label 中文是动作（归档），英文是过去分词（archived）
      get().toast(L(`${ids.length > 1 ? ids.length + ' 封邮件' : '邮件'}已${label}`, `${ids.length > 1 ? ids.length + ' emails' : 'Email'} ${label}`), {
        action: { label: L('撤销', 'Undo'), run: async () => {
          try { if (!await api.undoMove(token)) get().toast(L('已经过了撤销时间，邮件已移走', 'Too late to undo; the email has already been moved'), { kind: 'err' }) }
          catch (e) { get().toast(errText(e), { kind: 'err' }) }
          get().loadList(true); get().refreshMeta()
        } },
        ttl: (get().settings?.undoSendSecs || 5) * 1000,
      })
      // 后端已经把邮件标成 moving；用一次更新后的列表压过可能仍在途中的旧刷新，避免右键删除后邮件重新出现（按会话显示时那一行的封数、代表的那一封也在这里更新）
      get().loadList(true)
      get().refreshMeta()
    } catch (e) {
      get().toast(errText(e), { kind: 'err' })
      get().loadList(true)
    }
  },

  removeForever: async (ids) => {
    const gone = new Set(ids)
    set({ items: get().items.filter((m) => !gone.has(m.id)), checked: new Set() })
    if (get().selected && gone.has(get().selected!)) set({ selected: null, open: null, ...NO_THREAD })
    try {
      await api.deleteForever(ids)
      await get().loadList(true)
      get().toast(L(`已彻底删除 ${ids.length} 封邮件`, ids.length === 1 ? 'Email permanently deleted' : `${ids.length} emails permanently deleted`))
      get().refreshMeta()
    } catch (e) {
      get().toast(errText(e), { kind: 'err' })
      get().loadList(true)
    }
  },

  later: async (ids, until) => {
    await api.snooze(ids, until)
    if (until) {
      const gone = new Set(ids)
      set({ items: get().items.filter((m) => !gone.has(m.id) || get().view.kind === 'later'), checked: new Set() })
      if (get().selected && ids.includes(get().selected!) && get().view.kind !== 'later') set({ selected: null, open: null, ...NO_THREAD })
      get().toast(L('已放到「稍后处理」', 'Snoozed'))
    }
    get().refreshMeta()
  },

  openCompose: (mode, base = null, extra = {}) => {
    if (mode === 'draft' && extra.draftId != null && sendingDrafts.has(extra.draftId)) {
      get().toast(L('这封邮件正在发送。还在倒计时的话，点「撤销」可以拿回来改', 'This email is being sent. If the countdown is still running, click Undo to get it back'))
      return
    }
    const prev = get().compose
    const ticket = ++openComposeSeq
    const open = () => {
      if (ticket !== openComposeSeq) return
      set({ compose: { key: ++seq, mode, base, ...extra }, composeMin: false })
    }
    if (prev && composeSaver.fn) {
      const save = composeSaver.fn
      save(false).catch(() => {}).finally(open)
      return
    }
    open()
  },
  openAiSettings: () => set({ page: 'settings', settingsTab: 'ai' }),
  installUpdate: async (version) => {
    // 已经在确认 / 下载 / 安装：连点两下不再开第二次
    if (updateAsking || updateBusy(get().update)) return
    // 便携版不能自己装（更新包是安装程序）：带用户去发布页下载新的压缩包
    if (get().portable) {
      api.openUrl('https://github.com/ekoouu/kojoomail/releases/latest').catch(() => {})
      get().toast(L('便携版：下载新的 portable 压缩包，退出程序后解压覆盖（data 文件夹别删）。用 Scoop 装的运行 scoop update kojoomail', 'Portable build: download the new portable zip, quit the app, then extract it over the current files (keep the data folder). Installed with Scoop: scoop update kojoomail'), { ttl: 15000 })
      return
    }
    if (pendingSends.n > 0) {
      get().toast(L('有邮件正在发送，请等几秒发送完成后再更新', 'An email is still being sent. Wait a few seconds before updating'), { kind: 'err' })
      return
    }
    if (get().compose) {
      updateAsking = true
      let ok = false
      try {
        ok = await ask(L('写信窗口还开着，更新会关闭程序（草稿会自动保存）。继续吗？', "You're still writing an email. Updating will close the app (your draft is saved automatically). Continue?"))
      } finally {
        updateAsking = false
      }
      if (!ok) return
      await composeSaver.fn?.(true).catch(() => {})
    }
    // 确认弹框期间可能已经开始更新，或刚点了发送
    const cur = get().update
    if (updateBusy(cur)) return
    if (pendingSends.n > 0) {
      get().toast(L('有邮件正在发送，请等几秒发送完成后再更新', 'An email is still being sent. Wait a few seconds before updating'), { kind: 'err' })
      return
    }
    set({ update: { version: cur?.version ?? version, notes: cur?.notes ?? '', phase: 'downloading', done: 0, total: 0, error: '' } })
    try {
      const started = await api.installUpdate()
      if (!started) {
        set({ update: null })
        get().toast(L('已经是最新版', "You're up to date"))
        return
      }
      // 装好后正常由后端重启，若意外返回则提示用户手动重启
      const u = get().update
      if (u) set({ update: { ...u, phase: 'error', error: L('更新已下载，请手动重启 Kojoo Mail 完成安装', 'Update downloaded. Please restart Kojoo Mail to finish installing.') } })
    } catch (e) {
      const u = get().update
      if (u) set({ update: { ...u, phase: 'error', error: errText(e) } })
    }
  },
  offerUpdate: (version, notes, force = false) => {
    if (updateBusy(get().update)) return
    if (!force && updateSnoozed(version)) return
    set({ update: { version, notes, phase: 'ready', done: 0, total: 0, error: '' } })
  },
  dismissUpdate: () => {
    const u = get().update
    if (!u || updateBusy(u)) return
    try { localStorage.setItem(UPDATE_LATER, `${u.version}|${Date.now()}`) } catch { /* 存不上就下次再提醒 */ }
    set({ update: null })
  },
  updateProgress: (p) => {
    const u = get().update
    if (!u || !updateBusy(u)) return
    const next: UpdateState = {
      ...u,
      ...(p.version ? { version: p.version } : {}),
      ...(p.notes !== undefined ? { notes: p.notes } : {}),
    }
    if (p.installing) set({ update: { ...next, phase: 'installing' } })
    else set({ update: { ...next, done: p.done ?? next.done, total: p.total ?? next.total } })
  },

  toast: (text, opt = {}) => {
    const id = ++seq
    set({ toasts: [...get().toasts.slice(-2), { id, text, ...opt }] })
    setTimeout(() => get().drop(id), opt.ttl ?? (opt.kind === 'err' ? 5000 : 3200))
    return id
  },
  drop: (id) => set({ toasts: get().toasts.filter((t) => t.id !== id) }),

  saveSettings: async (p) => {
    const cur = get().settings
    if (!cur) return false
    // 换语言要重新加载界面：写信窗口开着、刚点了发送还在可撤销的那几秒、或正在下载安装更新时不能重载
    if (p.language !== undefined && p.language !== cur.language && (get().compose || pendingSends.n > 0 || updateBusy(get().update))) {
      get().toast(L('先关闭写信窗口、等发送或更新完成，再切换语言', 'Close the compose window and wait for sending or updating to finish before switching language'), { kind: 'err' })
      return false
    }
    const next = { ...cur, ...p }
    set({ settings: next })
    try {
      const saved = await api.saveSettings(next)
      set({ settings: saved })
      // 开关「按会话显示」：列表重新取一遍
      if (p.conversationView !== undefined && p.conversationView !== cur.conversationView) {
        set({ selected: null, open: null, checked: new Set(), ...NO_THREAD })
        get().loadList()
      }
      // 代理或待办/待跟进规则变动：刷新代理认证状态与侧栏角标计数
      if (
        p.proxyMode !== undefined
        || p.proxyAddr !== undefined
        || p.aiTodoExpireDays !== undefined
        || p.followupDays !== undefined
        || p.followupSkipForward !== undefined
        || p.followupIgnore !== undefined
      ) {
        get().refreshMeta()
      }
      // 保存期间可能打开了写信窗口或点了发送：那就先不重新加载，下次启动生效
      if (p.language !== undefined) {
        const lang = await api.uiLang()
        if (get().compose || pendingSends.n > 0 || updateBusy(get().update)) get().toast(L('语言已保存，下次启动时生效', 'Language saved. It takes effect the next time Kojoo Mail starts'))
        else syncLang(lang)
      }
      return true
    } catch (e) {
      set({ settings: cur })
      get().toast(errText(e), { kind: 'err' })
      return false
    }
  },

  saveNotificationSettings: async (p) => {
    const cur = get().settings
    if (!cur) return false
    set({ settings: { ...cur, ...p } })
    try {
      const saved = await api.saveNotificationSettings(p)
      set({ settings: saved })
      return true
    } catch (e) {
      set({ settings: cur })
      get().toast(errText(e), { kind: 'err' })
      return false
    }
  },
}))
