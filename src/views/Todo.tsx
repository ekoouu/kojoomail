import { Fragment, useEffect, useMemo, useState } from 'react'
import { Icon } from '../icons'
import { ask } from '../lib/ask'
import { useApp } from '../store'
import { api, errText, on, type Todo } from '../lib/api'
import { changeTodoDue, deleteTodoWithConfirm, todoParentStats, toggleTodoDone } from '../lib/todoActions'
import { dueLabel } from '../lib/format'
import { Empty, Seg, useMenu } from '../ui'
import { L, plural } from '../lib/i18n'

function bucket(t: Todo) {
  if (t.done) return '已完成'
  if (!t.due) return '以后'
  const d = new Date(t.due * 1000)
  const now = new Date()
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const diff = Math.round((day(d) - day(now)) / 86400000)
  if (diff < 0) return '逾期'
  if (diff === 0) return '今天'
  if (diff < 7) return '本周'
  return '以后'
}
const ORDER = ['逾期', '今天', '本周', '以后', '已完成']
/** 分组标识是中文，显示时按语言换 */
const BUCKET_EN: Record<string, string> = { 逾期: 'Overdue', 今天: 'Today', 本周: 'This week', 以后: 'Later', 已完成: 'Done' }
const bucketLabel = (b: string) => L(b, BUCKET_EN[b] ?? b)

const dueAt = (days: number) => { const d = new Date(); d.setDate(d.getDate() + days); d.setHours(18, 0, 0, 0); return Math.floor(d.getTime() / 1000) }

const GROUP_KEY = 'kjm.todo.group'

export default function TodoPage() {
  const s = useApp()
  const [filter, setFilter] = useState('all')
  const [groupBy, setGroupByRaw] = useState<'time' | 'mail'>(() => {
    try { return localStorage.getItem(GROUP_KEY) === 'mail' ? 'mail' : 'time' } catch { return 'time' }
  })
  const setGroupBy = (v: 'time' | 'mail') => {
    setGroupByRaw(v)
    try { localStorage.setItem(GROUP_KEY, v) } catch { /* ignore */ }
  }
  const [list, setList] = useState<Todo[] | null>(null)
  const [sel, setSel] = useState<number | null>(null)
  const [newText, setNewText] = useState('')
  const [subText, setSubText] = useState('')
  const [collapsed, setCollapsed] = useState<Record<number, boolean>>({})
  const menu = useMenu()

  const load = () => api.todos(filter).then((v) => { setList(v); if (sel && !v.some((t) => t.id === sel)) setSel(null) }).catch((e) => s.toast(errText(e), { kind: 'err' }))
  useEffect(() => { load() }, [filter])
  useEffect(() => { const u = on('mail-changed', () => load()); const u2 = on('ai-state', () => load()); return () => { u.then((f) => f()); u2.then((f) => f()) } }, [filter])
  useEffect(() => { setSubText('') }, [sel])

  const todo = list?.find((t) => t.id === sel) || null
  const set = async (id: number, p: Parameters<typeof api.todoSet>[1]) => {
    try {
      await api.todoSet(id, p)
      load()
      s.refreshMeta()
    } catch (e) { s.toast(errText(e), { kind: 'err' }) }
  }

  // 构建主任务 / 子任务树（最多两级）
  const { roots, childrenByParent, topCandidates, leafList } = useMemo(() => {
    const all = list || []
    const byId = new Map<number, Todo>(all.map((t) => [t.id, t]))
    const byParent = new Map<number, Todo[]>()
    const top: Todo[] = []
    for (const t of all) {
      if (t.parentId != null && byId.has(t.parentId)) {
        const arr = byParent.get(t.parentId) ?? []
        arr.push(t)
        byParent.set(t.parentId, arr)
      } else {
        top.push(t)
      }
    }
    for (const arr of byParent.values()) {
      arr.sort((a, b) => Number(a.done) - Number(b.done) || a.id - b.id)
    }
    const parentIds = new Set<number>([
      ...byParent.keys(),
      ...all.filter((t) => (t.childTotal ?? 0) > 0).map((t) => t.id),
    ])
    const leaves = all.filter((t) => !parentIds.has(t.id))
    const candidates = all.filter((t) => t.parentId == null)
    return { roots: top, childrenByParent: byParent, topCandidates: candidates, leafList: leaves }
  }, [list])

  const open = leafList.filter((t) => !t.done).length
  const overdue = leafList.filter((t) => bucket(t) === '逾期').length

  /** 计算主任务的完整子任务统计（结合后端 childTotal/childDone，避免筛选视图隐藏部分子任务时误判） */
  const parentStats = (t: Todo) => todoParentStats(t, childrenByParent.get(t.id) ?? [])

  /** 主任务的分组桶按自身或未完成子任务里最紧急的算 */
  const effectiveBucket = (t: Todo) => {
    const kids = childrenByParent.get(t.id)
    if (!kids || !kids.length) return bucket(t)
    const openKids = kids.filter((k) => !k.done)
    if (!openKids.length) return t.done ? '已完成' : bucket(t)
    const buckets = openKids.map(bucket)
    if (t.due && !t.done) buckets.push(bucket(t))
    return buckets.sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b))[0]
  }

  const sortedByTime = useMemo(
    () => [...roots].sort((a, b) => ORDER.indexOf(effectiveBucket(a)) - ORDER.indexOf(effectiveBucket(b))),
    [roots, childrenByParent],
  )

  const mailGroups = useMemo(() => {
    const groups = new Map<string, { key: string; msgId: number | null; accountId: number | null; subject: string; from: string; items: Todo[] }>()
    for (const t of sortedByTime) {
      const key = t.msgId != null ? `m:${t.msgId}` : 'manual'
      let g = groups.get(key)
      if (!g) {
        g = { key, msgId: t.msgId, accountId: t.accountId, subject: t.srcSubject, from: t.srcFrom, items: [] }
        groups.set(key, g)
      }
      g.items.push(t)
    }
    return [...groups.values()].sort((a, b) => {
      if (a.msgId === null && b.msgId !== null) return 1
      if (a.msgId !== null && b.msgId === null) return -1
      const aOpen = a.items.some((x) => !x.done) ? 0 : 1
      const bOpen = b.items.some((x) => !x.done) ? 0 : 1
      return aOpen - bOpen
    })
  }, [sortedByTime])

  const openSourceMail = async (msgId: number) => {
    s.set({ page: 'mail', view: { kind: 'all' }, filter: 'all', search: '' })
    await s.loadList()
    s.select(msgId)
  }

  // 一键清除：先问一句再清（清掉的找不回来）
  const clear = async (scope: 'done' | 'ai' | 'stale' | 'all', what: string) => {
    if (!await ask(L(`清除${what}？不管现在看的是哪个页签，都按全部待办算。清掉后找不回来。`, `Clear ${what}? This covers all to-dos, whichever tab you're on, and can't be undone.`))) return
    try { const n = await api.todoClear(scope); setSel(null); load(); s.refreshMeta(); s.toast(n ? L(`已清除 ${n} 项待办`, `${plural(n, '', 'to-do')} cleared`) : L('没有可清除的', 'Nothing to clear')) } catch (e) { s.toast(errText(e), { kind: 'err' }) }
  }
  const expDays = s.settings?.aiTodoExpireDays ?? 14
  const clearMenu = (el: HTMLElement) => menu.openBelow(el, [
    { label: L('清除已完成的', 'Clear completed'), run: () => clear('done', L('全部已完成的待办', 'all completed to-dos')) },
    ...(expDays > 0 ? [{
      label: L(`清除超过 ${expDays} 天的无截止日 AI 待办`, `Clear undated AI to-dos older than ${expDays}d`),
      run: () => clear('stale', L(`超过 ${expDays} 天、未手动修改且无截止日期的 AI 待办（保留手动添加、已编辑和带截止日期的待办）`, `unedited, undated AI to-dos older than ${expDays} days (manual, edited and dated to-dos stay)`)),
    }] : []),
    { label: L('清除 AI 自动生成的', 'Clear AI-generated'), run: () => clear('ai', L('AI 自动生成、还没办的待办（自己加的不动）', 'the open to-dos AI generated (your own stay)')) },
    'sep',
    { label: L('清除全部待办', 'Clear all to-dos'), run: () => clear('all', L('全部待办（包括没办完的和自己加的）', 'all to-dos, including open ones and your own')) },
  ])

  const toggleDone = async (t: Todo, nextDone: boolean) => {
    const ok = await toggleTodoDone(t, nextDone, {
      visibleKids: childrenByParent.get(t.id) ?? [],
      onError: (msg) => s.toast(msg, { kind: 'err' }),
    })
    if (ok) {
      load()
      s.refreshMeta()
    }
  }

  const changeDue = async (t: Todo, due: number | null) => {
    const ok = await changeTodoDue(t, due, {
      visibleKids: childrenByParent.get(t.id) ?? [],
      onError: (msg) => s.toast(msg, { kind: 'err' }),
    })
    if (ok) {
      load()
      s.refreshMeta()
    }
  }

  const deleteTodo = async (t: Todo) => {
    const ok = await deleteTodoWithConfirm(t, {
      visibleKids: childrenByParent.get(t.id) ?? [],
      onError: (msg) => s.toast(msg, { kind: 'err' }),
    })
    if (ok) {
      if (sel === t.id) setSel(null)
      load()
      s.refreshMeta()
    }
  }

  const dueMenu = (el: HTMLElement, t: Todo) => menu.openBelow(el, [
    { label: L('今天', 'Today'), run: () => void changeDue(t, dueAt(0)) },
    { label: L('明天', 'Tomorrow'), run: () => void changeDue(t, dueAt(1)) },
    { label: L('下周一', 'Next Monday'), run: () => { const d = new Date(); void changeDue(t, dueAt(((8 - d.getDay()) % 7) || 7)) } },
    'sep',
    { label: L('不设截止', 'No due date'), run: () => void changeDue(t, null) },
  ])

  const renderRow = (t: Todo, hideSrc: boolean) => {
    const { kids, total: totalKids, done: doneKids, hidden: hiddenKids } = parentStats(t)
    const hasVisibleKids = kids.length > 0
    const isParent = totalKids > 0
    const isCollapsed = !!collapsed[t.id]
    const acc = s.accounts.find((a) => a.id === t.accountId)
    const b = effectiveBucket(t)
    return (
      <Fragment key={t.id}>
        <div className={`trow${sel === t.id ? ' sel' : ''}${t.done ? ' done' : ''}${isParent ? ' parent' : ''}`} onClick={() => setSel(t.id)}>
          <input type="checkbox" className="check" checked={t.done} onClick={(e) => e.stopPropagation()} onChange={(e) => void toggleDone(t, e.target.checked)} aria-label={L('完成', 'Done')} style={{ marginTop: 1 }} />
          <div style={{ minWidth: 0 }}>
            <div className="row" style={{ gap: 4, alignItems: 'center' }}>
              {hasVisibleKids && (
                <button
                  type="button"
                  className="trow-chev"
                  aria-label={isCollapsed ? L('展开子任务', 'Expand subtasks') : L('收起子任务', 'Collapse subtasks')}
                  onClick={(e) => { e.stopPropagation(); setCollapsed((m) => ({ ...m, [t.id]: !m[t.id] })) }}
                >
                  <Icon name={isCollapsed ? 'right' : 'down'} size={12} />
                </button>
              )}
              <span className="t" style={isParent ? { fontWeight: 600 } : undefined}>{t.text}</span>
            </div>
            {!hideSrc && (t.srcSubject || t.srcFrom) && (
              <div className="src"><span className="dot" style={{ background: acc?.color || 'var(--ter)' }} /><span className="truncate">{[t.srcFrom, t.srcSubject].filter(Boolean).join(' · ')}</span></div>
            )}
          </div>
          <span className="row" style={{ gap: 6 }}>
            {isParent && (
              <span
                className={`tag${doneKids === totalKids ? '' : ' num'}`}
                title={hiddenKids > 0 ? L(`共 ${totalKids} 个子任务，其中 ${hiddenKids} 个未在当前筛选视图显示`, `${totalKids} subtasks total (${hiddenKids} outside current filter)`) : undefined}
              >
                {doneKids}/{totalKids}
              </span>
            )}
            {t.source === 'ai' && <span className="tag"><Icon name="sparkle" />AI</span>}
            {t.due && !t.done && <span className={`tag${b === '逾期' ? ' hot' : ''}`}>{dueLabel(t.due)}</span>}
          </span>
        </div>
        {hasVisibleKids && !isCollapsed && kids.map((k) => {
          const kb = bucket(k)
          const diffSrc = k.msgId != null && k.msgId !== t.msgId && (k.srcSubject || k.srcFrom)
          return (
            <div key={k.id} className={`trow sub${sel === k.id ? ' sel' : ''}${k.done ? ' done' : ''}`} onClick={() => setSel(k.id)}>
              <input type="checkbox" className="check" checked={k.done} onClick={(e) => e.stopPropagation()} onChange={(e) => set(k.id, { done: e.target.checked })} aria-label={L('完成', 'Done')} style={{ marginTop: 1 }} />
              <div style={{ minWidth: 0 }}>
                <div className="t">{k.text}</div>
                {diffSrc && (
                  <div className="src"><span className="truncate">{[k.srcFrom, k.srcSubject].filter(Boolean).join(' · ')}</span></div>
                )}
              </div>
              <span className="row" style={{ gap: 6 }}>
                {k.due && !k.done && <span className={`tag${kb === '逾期' ? ' hot' : ''}`}>{dueLabel(k.due)}</span>}
              </span>
            </div>
          )
        })}
      </Fragment>
    )
  }

  const selStats = todo ? parentStats(todo) : null
  const selKids = selStats?.kids ?? []
  const selParent = todo?.parentId ? list?.find((x) => x.id === todo.parentId) ?? null : null
  const addSubtask = async (parentId: number, msgId: number | null) => {
    const txt = subText.trim()
    if (!txt) return
    try {
      await api.todoAdd(txt, null, msgId, parentId)
      setSubText('')
      setCollapsed((m) => ({ ...m, [parentId]: false }))
      load()
      s.refreshMeta()
    } catch (e) { s.toast(errText(e), { kind: 'err' }) }
  }

  return (
    <div className="todo-page">
      <section className="todo-list">
        <div className="list-head" style={{ padding: '16px 20px 10px' }}>
          <div className="row" style={{ alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
            <h1>{L('待办', 'To-dos')}</h1>
            <span style={{ fontSize: 12.5, color: 'var(--ter)' }}>{L(`${open} 项未完成`, `${open} open`)}{overdue ? L(` · ${overdue} 项逾期`, ` · ${overdue} overdue`) : ''}</span>
            <div style={{ marginLeft: 'auto' }}>
              <Seg small value={groupBy} onChange={setGroupBy} options={[['time', L('按时间', 'By time')], ['mail', L('按邮件', 'By email')]]} />
            </div>
          </div>
          <div className="row" style={{ marginTop: 12, gap: 10, flexWrap: 'wrap' }}>
            <div style={{ width: 320, maxWidth: '100%' }}><Seg value={filter} onChange={setFilter} options={[['all', L('全部', 'All')], ['today', L('今天', 'Today')], ['week', L('本周', 'This week')], ['done', L('已完成', 'Done')]]} /></div>
            <form className="row" style={{ marginLeft: 'auto', gap: 6 }} onSubmit={async (e) => {
              e.preventDefault()
              if (!newText.trim()) return
              try { await api.todoAdd(newText, null, null, null); setNewText(''); load(); s.refreshMeta() } catch (er) { s.toast(errText(er), { kind: 'err' }) }
            }}>
              <input className="field inset" style={{ width: 220, maxWidth: '100%' }} placeholder={L('新建待办，回车添加', 'New to-do, press Enter to add')} value={newText} onChange={(e) => setNewText(e.target.value)} aria-label={L('新建待办', 'New to-do')} />
              <button type="button" className="btn sq" onClick={(e) => clearMenu(e.currentTarget)}><Icon name="trash" size={15} />{L('清除', 'Clear')}</button>
            </form>
          </div>
        </div>
        <div className="rows" style={{ padding: '0 12px 20px' }}>
          {list && list.length === 0 ? (
            <Empty icon="todo" title={filter === 'done' ? L('还没有完成的待办', 'No completed to-dos yet') : L('没有待办', 'No to-dos')} sub={!s.aiConfigured ? <>{L('可以在上面直接新建。', 'Add one above.')}<br />{L('设置 AI 后，还会从邮件里自动提取', 'Set up AI and they\'ll also be pulled from your email')}</>
              : s.settings?.aiTodos === false ? <>{L('可以在上面直接新建。', 'Add one above.')}<br />{L('「从邮件里自动生成待办」已关闭，可以在 设置 → AI 与模型 里打开', '"Create to-dos from emails" is off; turn it on under Settings → AI & models')}</>
              : <>{L('AI 会从需要你处理的邮件里自动提取，', 'AI pulls them from emails that need your action,')}<br />{L('也可以在上面直接新建', 'or add one above')}</>}>
              {!s.aiConfigured && <button className="btn sm sq" onClick={s.openAiSettings}>{L('去设置 AI', 'Set up AI')}</button>}
              {s.aiConfigured && s.settings?.aiTodos === false && <button className="btn sm sq" onClick={s.openAiSettings}>{L('去设置', 'Open settings')}</button>}
            </Empty>
          ) : groupBy === 'time' ? (
            sortedByTime.map((t, i) => {
              const b = effectiveBucket(t)
              const showH = i === 0 || effectiveBucket(sortedByTime[i - 1]) !== b
              return (
                <Fragment key={t.id}>
                  {showH && <div className="group-h" style={{ color: b === '逾期' ? 'var(--accent-text)' : undefined, padding: '12px 12px 6px' }}>{bucketLabel(b)}</div>}
                  {renderRow(t, false)}
                </Fragment>
              )
            })
          ) : (
            mailGroups.map((g) => {
              const acc = s.accounts.find((a) => a.id === g.accountId)
              const gOpen = g.items.reduce((n, t) => {
                const kids = childrenByParent.get(t.id)
                if (kids && kids.length) return n + kids.filter((k) => !k.done).length
                return n + (t.done ? 0 : 1)
              }, 0)
              return (
                <div key={g.key} className="todo-mail-group">
                  <div className="todo-mail-head">
                    {g.msgId !== null ? (
                      <>
                        <span className="dot" style={{ background: acc?.color || 'var(--ter)' }} />
                        <span className="truncate grow">
                          <b>{g.subject || L('（无主题）', '(No subject)')}</b>
                          {g.from && <span style={{ color: 'var(--ter)', fontWeight: 400 }}> · {g.from}</span>}
                        </span>
                        {gOpen > 0 && <span className="num" style={{ fontSize: 11.5, color: 'var(--ter)' }}>{gOpen}</span>}
                        <button type="button" className="btn link sm" onClick={() => openSourceMail(g.msgId!)}>{L('打开邮件 →', 'Open email →')}</button>
                      </>
                    ) : (
                      <>
                        <Icon name="todo" size={13} style={{ color: 'var(--ter)' }} />
                        <span className="grow"><b>{L('手动待办', 'Manual to-dos')}</b></span>
                        {gOpen > 0 && <span className="num" style={{ fontSize: 11.5, color: 'var(--ter)' }}>{gOpen}</span>}
                      </>
                    )}
                  </div>
                  {g.items.map((t) => renderRow(t, true))}
                </div>
              )
            })
          )}
        </div>
      </section>

      <aside className="todo-detail">
        {!todo ? <Empty icon="todo" title={L('选一项待办', 'Select a to-do')} sub={L('可以拆分或归属子任务、改截止时间，或者直接跳到来源邮件处理', 'Manage subtasks, change due dates, or jump to the source email')} /> : (
          <>
            <div className="row" style={{ alignItems: 'flex-start', gap: 12 }}>
              <input type="checkbox" className="check" style={{ width: 20, height: 20, marginTop: 4 }} checked={todo.done} onChange={(e) => void toggleDone(todo, e.target.checked)} aria-label={L('完成', 'Done')} />
              <textarea defaultValue={todo.text} key={todo.id} aria-label={L('待办内容', 'To-do text')} rows={2}
                style={{ flex: 1, border: 0, outline: 0, background: 'transparent', resize: 'none', font: '600 17px/1.4 var(--sans)', color: 'var(--ink)' }}
                onBlur={(e) => { if (e.target.value.trim() && e.target.value !== todo.text) set(todo.id, { text: e.target.value }) }} />
            </div>
            <div className="group sq">
              <div className="gr"><span style={{ color: 'var(--sec)', fontSize: 13 }}>{L('截止', 'Due')}</span><button className="btn sm sq" onClick={(e) => dueMenu(e.currentTarget, todo)}>{todo.due ? dueLabel(todo.due) : L('不设', 'None')}<Icon name="down" size={12} /></button></div>
              <div className="gr"><span style={{ color: 'var(--sec)', fontSize: 13 }}>{L('优先级', 'Priority')}</span>
                <Seg small value={todo.priority === 'high' ? 'high' : 'normal'} onChange={(v) => set(todo.id, { priority: v })} options={[['normal', L('普通', 'Normal')], ['high', L('高', 'High')]]} />
              </div>
              {(selStats?.total ?? 0) === 0 && (
                <div className="gr">
                  <span style={{ color: 'var(--sec)', fontSize: 13 }}>{L('归属主任务', 'Parent task')}</span>
                  <select
                    className="field"
                    style={{ width: 'auto', maxWidth: 190, height: 28, fontSize: 12.5 }}
                    value={todo.parentId ?? ''}
                    aria-label={L('归属主任务', 'Parent task')}
                    onChange={(e) => {
                      const v = e.target.value
                      set(todo.id, { parentId: v ? Number(v) : null })
                    }}
                  >
                    <option value="">{L('无（独立任务）', 'None (top-level)')}</option>
                    {topCandidates
                      .filter((c) => c.id !== todo.id && (todo.msgId == null || c.msgId == null || c.msgId === todo.msgId))
                      .map((c) => (
                        <option key={c.id} value={c.id}>{c.text.slice(0, 36)}</option>
                      ))}
                  </select>
                </div>
              )}
              {selParent && (
                <div className="gr">
                  <span style={{ color: 'var(--sec)', fontSize: 13 }}>{L('所属主任务', 'Under parent')}</span>
                  <button type="button" className="btn link sm truncate" style={{ maxWidth: 190 }} onClick={() => setSel(selParent.id)}>{selParent.text}</button>
                </div>
              )}
              <div className="gr"><span style={{ color: 'var(--sec)', fontSize: 13 }}>{L('来源', 'Source')}</span><span style={{ fontSize: 13 }}>{todo.source === 'ai' ? L('AI 从邮件里提取', 'Extracted by AI from an email') : L('手动添加', 'Added manually')}</span></div>
            </div>
            {todo.parentId == null && (
              <div>
                <div className="row" style={{ margin: '0 0 6px 2px', alignItems: 'center' }}>
                  <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--ter)' }}>{L('子任务', 'Subtasks')}</span>
                  {(selStats?.total ?? 0) > 0 && <span className="num" style={{ fontSize: 11, color: 'var(--ter)', marginLeft: 6 }}>{selStats!.done}/{selStats!.total}</span>}
                </div>
                <div className="group sq" style={{ padding: '6px 10px' }}>
                  {selKids.map((k) => (
                    <div key={k.id} className="row" style={{ gap: 8, padding: '6px 2px', borderBottom: '.5px solid var(--line-2)' }}>
                      <input type="checkbox" className="check" checked={k.done} onChange={(e) => set(k.id, { done: e.target.checked })} aria-label={L('完成', 'Done')} />
                      <button type="button" className="btn link sm grow truncate" style={{ textAlign: 'left', color: k.done ? 'var(--ter)' : 'var(--ink)', textDecoration: k.done ? 'line-through' : undefined }} onClick={() => setSel(k.id)}>{k.text}</button>
                      <button type="button" className="tb" style={{ width: 24, height: 24 }} aria-label={L('删除子任务', 'Delete subtask')} onClick={async () => { await api.todoDelete(k.id); load(); s.refreshMeta() }}><Icon name="x" size={13} /></button>
                    </div>
                  ))}
                  {(selStats?.hidden ?? 0) > 0 && (
                    <div className="row" style={{ fontSize: 11.5, color: 'var(--ter)', padding: '6px 2px 2px', gap: 6 }}>
                      <span className="grow">{L(`另有 ${selStats!.hidden} 个子任务不在当前筛选视图中`, `${selStats!.hidden} more ${selStats!.hidden === 1 ? 'subtask' : 'subtasks'} hidden by filter`)}</span>
                      <button type="button" className="btn link sm" onClick={() => setFilter('all')}>{L('查看全部', 'Show all')}</button>
                    </div>
                  )}
                  <form className="row" style={{ gap: 6, paddingTop: selKids.length || (selStats?.hidden ?? 0) > 0 ? 6 : 2 }} onSubmit={(e) => { e.preventDefault(); addSubtask(todo.id, todo.msgId) }}>
                    <input className="field inset grow" style={{ height: 28, fontSize: 12.5 }} placeholder={L('+ 添加子任务，回车创建', '+ Add subtask, press Enter')} value={subText} onChange={(e) => setSubText(e.target.value)} aria-label={L('添加子任务', 'Add subtask')} />
                    <button type="submit" className="btn sm sq" disabled={!subText.trim()}>{L('添加', 'Add')}</button>
                  </form>
                </div>
              </div>
            )}
            {todo.msgId && (
              <div>
                <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--ter)', margin: '0 0 6px 2px' }}>{L('来源邮件', 'Source email')}</div>
                <button className="group sq" style={{ width: '100%', textAlign: 'left', border: 0, padding: 12, cursor: 'pointer', color: 'var(--ink)' }}
                  onClick={() => openSourceMail(todo.msgId!)}>
                  <div style={{ fontSize: 12, color: 'var(--sec)' }}>{todo.srcFrom}</div>
                  <div style={{ fontFamily: 'var(--serif)', fontSize: 14, fontWeight: 600, marginTop: 3 }}>{todo.srcSubject || L('（无主题）', '(No subject)')}</div>
                  <div style={{ fontSize: 12, color: 'var(--navy)', marginTop: 6 }}>{L('打开邮件 →', 'Open email →')}</div>
                </button>
              </div>
            )}
            <div className="row" style={{ gap: 8 }}>
              {todo.msgId && s.aiConfigured && (
                <button className="btn primary sq grow" onClick={async () => {
                  try { const m = await api.get(todo.msgId!); s.toast(L('正在起草…', 'Drafting…'), { ttl: 2500 }); const t = await api.aiDraft(m.id, 'pro', m.ai?.replyLang || 'auto', `重点完成这件事：${todo.text}`); s.openCompose('reply', m, { prefill: { body: t } }) } catch (e) { s.toast(errText(e), { kind: 'err' }) }
                }}>{L('起草回复', 'Draft reply')}</button>
              )}
              <button className="btn sq" onClick={() => void changeDue(todo, dueAt(1))}>{L('推迟到明天', 'Move to tomorrow')}</button>
              <button className="tb" aria-label={L('删除待办', 'Delete to-do')} data-tip={L('删除', 'Delete')} onClick={() => void deleteTodo(todo)}><Icon name="trash" /></button>
            </div>
          </>
        )}
      </aside>
      {menu.node}
    </div>
  )
}
