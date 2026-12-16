import { useEffect, useRef, useState } from 'react'
import { ask } from '../lib/ask'
import { Icon } from '../icons'
import { useApp } from '../store'
import { api, errText, on, type AiService, type AiServiceState } from '../lib/api'
import { ago } from '../lib/format'
import { Switch } from '../ui'
import { L } from '../lib/i18n'

// 设置 → AI 与模型 →「模型服务」：可以配好几家，排在前面的优先用，一家不行时这一次自动换下一家（后端 ai.rs 的 run）。
// 每家各有自己的地址、密钥、三个模型；停用只是先不用它，配置和密钥都留着。

// 常用的 OpenAI 兼容服务。模型名各家常改：这里只是建议值，保存密钥后输入框会列出这家实际提供的模型
const AI_PRESETS: { id: string; name: string; base: string; models: [string, string, string]; keyUrl?: string; note: string }[] = [
  { id: 'deepseek', name: 'DeepSeek', base: 'https://api.deepseek.com/v1', models: ['deepseek-v4-flash', 'deepseek-v4-pro', ''], keyUrl: 'https://platform.deepseek.com/api_keys', note: L('国内直连，按用量付费，价格低，日常分析够用', 'Pay as you go, low cost; plenty for everyday analysis') },
  { id: 'qwen', name: L('通义千问（阿里云百炼）', 'Qwen (Alibaba Cloud Model Studio)'), base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: ['qwen-flash', 'qwen-plus', ''], keyUrl: 'https://bailian.console.aliyun.com/?tab=model#/api-key', note: L('国内直连，新账号有免费额度', 'Works in mainland China; new accounts get free quota') },
  { id: 'kimi', name: L('Kimi（月之暗面）', 'Kimi (Moonshot AI)'), base: 'https://api.moonshot.cn/v1', models: ['', '', ''], keyUrl: 'https://platform.moonshot.cn/console/api-keys', note: L('国内直连；保存密钥后在下面选模型', 'Works in mainland China; after saving the key, choose models below') },
  { id: 'openai', name: 'OpenAI', base: 'https://api.openai.com/v1', models: ['gpt-4.1-mini', 'gpt-4.1', ''], keyUrl: 'https://platform.openai.com/api-keys', note: L('国内需要系统代理才能连上', 'Needs a system proxy in mainland China') },
  { id: 'newapi', name: L('New API / One API 网关', 'New API / One API gateway'), base: '', models: ['', '', ''], note: L('自建或中转站的 New API：填站点地址（会自动补 /v1），令牌在站点「令牌」页创建；保存后在下面选模型', 'Self-hosted or relay New API: enter the site address (/v1 is added automatically), create a token on its Tokens page, then pick models below') },
  { id: 'custom', name: L('其他（OpenAI 兼容接口）', 'Other (OpenAI-compatible)'), base: '', models: ['', '', ''], note: L('填服务商给的接口地址（通常以 /v1 结尾）和模型名', "Enter the provider's API address (usually ending in /v1) and model names") },
]
const CUSTOM = AI_PRESETS[AI_PRESETS.length - 1]
/** 最多配几家（和后端 settings.rs 的 AI_MAX_SERVICES 一致） */
const MAX = 8

/** AI 页右侧控件统一宽度：选择框、地址、密钥、模型名上下对齐 */
const CTRL = 320
// 窄窗口时一起缩（盖掉 .field.inset 默认的 max-width: 46%，否则输入框和选择框宽度不一样）
export const COL = { width: CTRL, maxWidth: '50%', flex: 'none' } as const

const hostOf = (u: string) => { try { return new URL(u).host.toLowerCase() } catch { return u.trim().toLowerCase() } }
// 这个接口是谁：协议 + 主机 + 端口。密钥跟着它走（和后端 settings.rs 的 origin_of 一个意思）
const originOf = (u: string) => { try { return new URL(u.trim()).origin.toLowerCase() } catch { return u.trim().toLowerCase() } }
// New API 的 OpenAI 兼容接口在 /v1 下；用户常只填站点首页地址
const withV1 = (u: string) => { try { const x = new URL(u); return x.pathname === '/' || x.pathname === '' ? `${x.origin}/v1` : u.replace(/\/+$/, '') } catch { return u } }
const presetOf = (x: AiService) => AI_PRESETS.find((p) => p.id === x.provider) ?? AI_PRESETS.find((p) => p.base && p.base === x.base) ?? (x.base ? CUSTOM : undefined)
/** 列表里怎么叫这一家：自己起的名字 → 服务商名 → 主机名 */
const titleOf = (x: AiService) => x.name || (presetOf(x) && presetOf(x) !== CUSTOM ? presetOf(x)!.name : '') || hostOf(x.base) || L('新的模型服务', 'New AI service')
/** 这一家现在能不能用：后端说了算（开着、地址和「日常分析」模型填了、密钥对得上） */
const usable = (_x: AiService, st?: AiServiceState) => !!st?.ready
const newId = () => { const a = new Uint8Array(8); crypto.getRandomValues(a); return Array.from(a, (n) => 'abcdefghijklmnopqrstuvwxyz0123456789'[n % 36]).join('') }

const current = () => useApp.getState().settings?.aiServices ?? []

export function AiServices() {
  const s = useApp()
  const list = s.settings!.aiServices ?? []
  const [states, setStates] = useState<Record<string, AiServiceState> | null>(null)
  const [open, setOpen] = useState<Record<string, boolean>>({})
  // 每家的情况（密钥在不在、上次用下来怎么样）重新取一遍，顺带更新全局的「AI 配好了没有」
  const reload = async () => {
    try {
      const m = Object.fromEntries((await api.aiStatus()).map((x) => [x.id, x]))
      setStates(m)
      useApp.setState({ aiConfigured: current().some((x) => usable(x, m[x.id])) })
    } catch { /* 取不到就保持原样 */ }
  }
  useEffect(() => {
    reload()
    // 用着用着某一家出错 / 恢复了：后端说一声，这里跟着变（不轮询）
    const u = on('ai-health', () => { reload() })
    return () => { u.then((f) => f()) }
  }, [])
  // 有哪家刚失败过、正排在后面：到点再取一次，「先用后面的」那句提示自己消失（只定这一次，不是轮询）
  const coolEnd = Math.min(...Object.values(states ?? {}).map((x) => x.coolUntil ?? Infinity))
  useEffect(() => {
    if (!Number.isFinite(coolEnd)) return
    const t = setTimeout(reload, Math.max(1000, coolEnd * 1000 - Date.now() + 500))
    return () => clearTimeout(t)
  }, [coolEnd])
  // 哪几家默认展开，第一次拿到情况时定下来就不再变：只有一家、或者这家还没配好。
  // 要是每次现算，正填着的那家一配齐就会自己收起来，输入框当场消失
  useEffect(() => {
    if (!states) return
    setOpen((o) => ({ ...Object.fromEntries(current().map((x) => [x.id, current().length === 1 || (x.enabled && !usable(x, states[x.id]))])), ...o }))
  }, [!states])
  // 改动一个接一个存：每次都拿最新的列表来改，连着点几下不会互相盖掉
  const queue = useRef<Promise<unknown>>(Promise.resolve())
  const change = (fn: (cur: AiService[]) => AiService[]) => {
    const p = queue.current.then(async () => { await s.saveSettings({ aiServices: fn(current()) }); await reload() })
    queue.current = p.catch(() => {})
    return p
  }
  const patch = (id: string, p: Partial<AiService>) => change((cur) => cur.map((x) => (x.id === id ? { ...x, ...p } : x)))
  const move = (i: number, d: -1 | 1) => change((cur) => {
    const j = i + d
    if (j < 0 || j >= cur.length) return cur
    const next = [...cur]
    ;[next[i], next[j]] = [next[j], next[i]]
    return next
  })
  const add = () => {
    const id = newId()
    change((cur) => {
      // 已经有一家空白的（刚加的还没填）：展开它就行，连点两下不会加出两家
      const blank = cur.find((x) => !x.provider && !x.base)
      setOpen((o) => ({ ...o, [blank?.id ?? id]: true }))
      return blank || cur.length >= MAX ? cur : [...cur, { id, provider: '', name: '', base: '', model: '', modelFine: '', modelBackup: '', enabled: true, keyOrigin: '' }]
    })
  }
  const remove = async (x: AiService) => {
    if (!await ask(L(`删除「${titleOf(x)}」？它的地址、模型和保存的密钥都会从这台电脑上删掉。只是暂时不想用的话，关掉右边的开关就行。`, `Remove "${titleOf(x)}"? Its address, models and saved key are deleted from this computer. To stop using it for now, just turn off its switch.`))) return
    change((cur) => cur.filter((y) => y.id !== x.id))
  }
  const many = list.length > 1
  // 用着的第一家（开着、配齐了的里面排最前的）
  const firstUsable = list.find((x) => usable(x, states?.[x.id]))?.id
  return (
    <section>
      <h2 className="gh">{L('模型服务', 'AI services')}</h2>
      {list.length > 0 && (
        <div className="group sq acct-list">
          {list.map((x, i) => {
            const st = states?.[x.id]
            const opened = open[x.id] ?? false
            // 排在它前面的里面有没有能用的：有，它才是「前面不行时才轮到」
            const behind = list.slice(0, i).some((y) => usable(y, states?.[y.id]))
            return <ServiceCard key={x.id} x={x} st={st} loaded={!!states} many={many} primary={x.id === firstUsable} second={behind}
              open={opened} onToggle={() => setOpen({ ...open, [x.id]: !opened })}
              onUp={many && i > 0 ? () => move(i, -1) : undefined} onDown={many && i < list.length - 1 ? () => move(i, 1) : undefined}
              patch={(p) => patch(x.id, p)} remove={() => remove(x)} reload={reload} />
          })}
        </div>
      )}
      <div className="row" style={{ marginTop: list.length ? 10 : 0, gap: 12, alignItems: 'flex-start' }}>
        <button className={`btn sq${list.length ? '' : ' primary'}`} style={{ flex: 'none' }} disabled={list.length >= MAX} onClick={add}><Icon name="plus" size={15} />{list.length ? L('再加一家', 'Add another') : L('添加模型服务', 'Add an AI service')}</button>
        <div className="hint" style={{ marginTop: 0 }}>
          {list.length === 0 ? L('不添加就不用 AI，只按本地规则分类。', 'Without one, AI is off and mail is sorted by local rules.')
            : L('可以配好几家：排在前面的优先用；它连不上或报错时，这一次自动换下一家，之后 5 分钟也先用后面的，过后再回来试。邮件内容只会发给这里开着的服务。', 'You can set up several: the one listed first is used first. If it is unreachable or returns an error, that request moves to the next one, which also stays first for the next 5 minutes before the original is tried again. Email content is only sent to services that are switched on here.')}
        </div>
      </div>
    </section>
  )
}

function ServiceCard({ x, st, loaded, many, primary, second, open, onToggle, onUp, onDown, patch, remove, reload }: {
  x: AiService; st?: AiServiceState; loaded: boolean; many: boolean; primary: boolean; second: boolean; open: boolean; onToggle: () => void
  onUp?: () => void; onDown?: () => void; patch: (p: Partial<AiService>) => Promise<unknown>; remove: () => void; reload: () => Promise<void>
}) {
  const s = useApp()
  const app = s.settings!
  const [key, setKey] = useState('')
  const [show, setShow] = useState(false)
  // 「测试连接」的结果：'' 没测过 / 测试中 / 成功的说明 / 失败的说明
  const [test, setTest] = useState<{ kind: 'run' | 'ok' | 'err'; text: string } | null>(null)
  const [name, setName] = useState(x.name)
  const [base, setBase] = useState(x.base)
  const [models, setModels] = useState({ model: x.model, modelFine: x.modelFine, modelBackup: x.modelBackup })
  const [choices, setChoices] = useState<string[]>([])
  // 别处改了（换服务商、导入备份）：输入框跟着变
  useEffect(() => { setBase(x.base) }, [x.base])
  useEffect(() => { setName(x.name) }, [x.name])
  useEffect(() => { setModels({ model: x.model, modelFine: x.modelFine, modelBackup: x.modelBackup }) }, [x.model, x.modelFine, x.modelBackup])
  const hasKey = !!st?.hasKey
  const preset = presetOf(x)
  const loadChoices = () => api.aiModels(x.id).then(setChoices).catch(() => setChoices([]))
  // 展开时才去问这家有哪些模型（收着的、停用的不发请求：停用就是不想再碰它）
  useEffect(() => { if (open && hasKey && x.base && x.enabled) loadChoices(); else if (!hasKey) setChoices([]) }, [open, hasKey, x.base, x.enabled])
  const runTest = async () => {
    setTest({ kind: 'run', text: L('测试中…', 'Testing…') })
    try { const r = await api.aiTest(x.id); setTest({ kind: 'ok', text: L(`已连接 · ${r.model} · ${r.ms} ms`, `Connected · ${r.model} · ${r.ms} ms`) }) } catch (e) { setTest({ kind: 'err', text: L(`失败：${errText(e)}`, `Failed: ${errText(e)}`) }) }
    reload()
  }
  // 换了接口的主机：原来的密钥是给上一个地址的，后端会一并清掉——先问一声
  const okToMove = async (to: string) => !hasKey || originOf(to) === originOf(x.base) || await ask(L(`接口地址换成了 ${hostOf(to) || '空'}，保存的密钥是给原来那个地址的，会一并清除，需要重新填。继续吗？`, `The API address changes to ${hostOf(to) || '(empty)'}. The saved key belongs to the old address and will be removed; you'll need to enter it again. Continue?`))
  const pick = async (id: string) => {
    const p = AI_PRESETS.find((y) => y.id === id)!
    if (p.id === preset?.id) return
    if (!await okToMove(p.base)) return
    setTest(null)
    await patch({ provider: p.id, base: p.base, model: p.models[0], modelFine: p.models[1], modelBackup: p.models[2] })
  }
  const saveBase = async () => {
    const b = preset?.id === 'newapi' && base.trim() ? withV1(base.trim()) : base.trim()
    setBase(b)
    if (b === x.base) return
    if (!await okToMove(b)) { setBase(x.base); return }
    setTest(null)
    await patch({ base: b })
  }
  const saveKey = async () => {
    if (!x.base.trim()) { s.toast(L('先填接口地址', 'Enter the API address first'), { kind: 'err' }); return }
    if (!hasKey) {
      const n = s.accounts.filter((a) => a.aiAllowed).length
      const auto = app.aiAuto && app.aiScope !== 'important'
      const scope = auto ? L(`新到的邮件（${app.aiScope === 'all' ? '全部' : '跳过通知和广告'}）会自动`, `new mail (${app.aiScope === 'all' ? 'all of it' : 'skipping notifications and ads'}) is automatically sent`) : L('你手动点「让 AI 分析」、起草回复时会', 'when you click Analyze with AI or draft a reply, the email is sent')
      const when = !x.enabled ? L('\n· 这一家现在是停用的：打开右边的开关后才会用它', '\n· This service is switched off: it is used only after you turn its switch on')
        : second ? L('\n· 这一家排在后面：前面的服务连不上或报错时才轮到它', '\n· This service is not first in the list: it is used only when the ones above are unreachable or return an error') : ''
      const ok = await ask(L(`保存后 AI 可以用这一家：\n\n· ${scope}把发件人、主题和正文发到 ${hostOf(x.base)}，生成摘要、分类和待办${when}\n· 涉及 ${n} 个邮箱，每天最多 ${app.aiDailyLimit} 封；可在本页「隐私与安全」里按邮箱关闭\n· 费用按这家服务的价格从你的账户扣，Kojoo Mail 不经手\n\n确定保存吗？`, `Once saved, AI can use this service:\n\n· The sender, subject and body of ${scope} to ${hostOf(x.base)} to create summaries, categories and to-dos${when}\n· Covers ${n} mailbox${n === 1 ? '' : 'es'}, up to ${app.aiDailyLimit} emails a day; turn it off per mailbox under Privacy & security on this page\n· Usage is billed to your account at this provider's prices; Kojoo Mail never handles payment\n\nSave?`))
      if (!ok) return
    }
    try {
      await api.setAiKey(x.id, key)
      setKey(''); s.toast(L('密钥已保存', 'Key saved'))
      await reload()
      // 停用着的只存不连：停用就是不想再碰它，要测自己点「测试连接」
      if (x.enabled) loadChoices()
      if (x.enabled && x.model.trim()) runTest()
    } catch (e) { s.toast(L(`密钥没保存上：${errText(e)}`, `Couldn't save the key: ${errText(e)}`), { kind: 'err' }) }
  }
  const clearKey = async () => {
    if (!await ask(L(`清除「${titleOf(x)}」的密钥？清除后不再用这一家。`, `Remove the key for "${titleOf(x)}"? This service will no longer be used.`))) return
    try { await api.setAiKey(x.id, ''); setChoices([]); setTest(null); await reload() } catch (e) { s.toast(errText(e), { kind: 'err' }) }
  }
  // 一行里右边那句状态
  const missing = !preset ? L('还没选服务商', 'No provider chosen') : !x.base.trim() ? L('还没填接口地址', 'No API address') : !hasKey ? L('还没填密钥', 'No key yet') : !x.model.trim() ? L('还没选模型', 'No model chosen') : ''
  const last = st?.last
  const state: { cls: '' | 'ok' | 'bad'; text: string } = !loaded ? { cls: '', text: '' }
    : !x.enabled ? { cls: '', text: L('已停用', 'Off') }
    : missing ? { cls: 'bad', text: missing }
    : last && !last.ok ? { cls: 'bad', text: L(`出错（${ago(last.at)}）：${last.msg}`, `Error (${ago(last.at)}): ${last.msg}`) }
    : last ? { cls: 'ok', text: L(`正常 · ${ago(last.at)}用过`, `Working · used ${ago(last.at)}`) }
    : { cls: 'ok', text: many ? (primary ? L('优先使用', 'Used first') : L('备用', 'Standby')) : L('已配置', 'Configured') }
  const id = (k: string) => `ai-${k}-${x.id}`
  return (
    <div className={`acct${open ? ' open' : ''}`}>
      <div className="acct-row">
        <button className="acct-head" aria-expanded={open} onClick={onToggle}>
          <span className={`chev${open ? ' open' : ''}`}><Icon name="right" size={13} /></span>
          <span className="acct-name" style={x.enabled ? undefined : { opacity: .55 }}>
            <span className="truncate">{titleOf(x)}</span>
            {hostOf(x.base) && hostOf(x.base) !== titleOf(x) && <span className="truncate sub mono">{hostOf(x.base)}</span>}
          </span>
          <span className={`acct-state ${state.cls}`} title={state.text}>{state.text && <i />}<span className="truncate">{state.text}</span></span>
        </button>
        <span className="acct-move" style={{ gap: 6 }}>
          {many && <span className="row" style={{ gap: 2 }}>
            <button className="tb" disabled={!onUp} onClick={onUp} aria-label={L('上移（更优先）', 'Move up (higher priority)')} title={L('上移（更优先）', 'Move up (higher priority)')}><Icon name="up" size={15} /></button>
            <button className="tb" disabled={!onDown} onClick={onDown} aria-label={L('下移', 'Move down')} title={L('下移', 'Move down')}><Icon name="down" size={15} /></button>
          </span>}
          <Switch label={L(`使用 ${titleOf(x)}`, `Use ${titleOf(x)}`)} on={x.enabled} onChange={(v) => patch({ enabled: v })} />
        </span>
      </div>
      {open && <div className="acct-body" style={{ paddingLeft: 0 }}>
        {st?.cooling && x.enabled && <div className="gr"><div className="sub" style={{ padding: '8px 0', color: 'var(--accent-text)' }}>{L('这一家刚才没用成，这几分钟先用排在后面的；过后会自动再试它。点「测试连接」通了就马上恢复。', 'This service just failed, so the ones after it are used first for a few minutes; it will be tried again automatically. If Test connection succeeds, it is back right away.')}</div></div>}
        <div className="gr" style={{ minHeight: 52 }}>
          <div>
            <label className="lbl" htmlFor={id('pv')}>{L('服务商', 'Provider')}</label>
            {preset && <div className="sub">{preset.note}{preset.keyUrl && <> · <button className="btn link sm" style={{ height: 'auto', padding: 0, fontSize: 'inherit', verticalAlign: 'baseline', color: 'var(--navy)' }} onClick={() => api.openUrl(preset.keyUrl!)}>{L('获取密钥 ↗', 'Get a key ↗')}</button></>}</div>}
          </div>
          <select id={id('pv')} className="field" style={{ ...COL, height: 28, fontSize: 12.5 }} disabled={!loaded} value={preset?.id ?? ''} onChange={(e) => pick(e.target.value)}>
            {!preset && <option value="" disabled>{L('请选择', 'Choose…')}</option>}
            {AI_PRESETS.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </div>
        {preset && <>
          <div className="gr"><label className="lbl" htmlFor={id('base')}>{L('接口地址', 'API address')}</label>
            <input id={id('base')} autoCapitalize="off" autoCorrect="off" spellCheck={false} className="field inset mono" style={{ ...COL }} placeholder={preset.id === 'newapi' ? L('https://你的站点域名', 'https://your-site.example') : 'https://…/v1'} value={base} onChange={(e) => setBase(e.target.value)} onBlur={saveBase} />
          </div>
          <div className="gr" style={{ minHeight: 52 }}>
            <div><label className="lbl" htmlFor={id('key')}>{L('API 密钥', 'API key')}</label><div className="sub row" style={{ gap: 4 }}><Icon name="lock" size={12} />{hasKey ? L('已用系统加密保存在本机', 'Stored encrypted on this computer') : L('还没填', 'Not set')}</div></div>
            <div className="row" style={{ gap: 6, ...COL }}>
              {/* 显示 / 隐藏按钮放在输入框里，整组和上下的输入框一样宽 */}
              <div style={{ position: 'relative', flex: 1, minWidth: 0 }}>
                <input id={id('key')} autoCapitalize="off" autoCorrect="off" spellCheck={false} type={show ? 'text' : 'password'} className="field inset mono" style={{ width: '100%', maxWidth: 'none', paddingRight: 30 }} placeholder={hasKey ? L('已保存，输入新的可替换', 'Saved; type a new one to replace') : 'sk-…'} value={key} onChange={(e) => setKey(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && key.trim()) saveKey() }} />
                <button className="tb" style={{ position: 'absolute', right: 2, top: 2, width: 24, height: 24 }} aria-label={show ? L('隐藏', 'Hide') : L('显示', 'Show')} onClick={() => setShow(!show)}><Icon name="eye" size={15} /></button>
              </div>
              <button className="btn sm sq" disabled={!key.trim()} onClick={saveKey}>{L('保存', 'Save')}</button>
              {hasKey && <button className="btn sm sq" onClick={clearKey}>{L('清除', 'Remove')}</button>}
            </div>
          </div>
          {([['model', L('日常分析用的模型', 'Everyday model'), L('每封新邮件的摘要、分类、待办', 'Summary, category and to-dos for each new email')], ['modelFine', L('精细处理用的模型', 'Careful model'), L('起草回复、点「重新生成」时；空着就用日常分析的', 'Drafting replies and Regenerate; uses the everyday model if empty')], ['modelBackup', L('备用模型', 'Backup model'), L('这一家里上面的模型不行时换它，可以空着', "Used when this service's models above fail; optional")]] as const).map(([k, label, sub]) => (
            <div className="gr" key={k} style={{ minHeight: 52 }}><div><label className="lbl" htmlFor={id(k)}>{label}</label><div className="sub">{sub}</div></div>
              <input id={id(k)} className="field inset mono" list={id('models')} autoCapitalize="off" autoCorrect="off" spellCheck={false} style={{ ...COL }} placeholder={choices.length ? L('点击选择或输入', 'Pick or type') : L('模型名', 'Model name')} value={models[k]} onChange={(e) => setModels({ ...models, [k]: e.target.value })} onBlur={() => { if (models[k].trim() !== x[k]) { setTest(null); patch({ [k]: models[k].trim() }) } }} />
            </div>
          ))}
          <div className="gr">
            <span className="dot" style={{ background: test?.kind === 'ok' ? 'var(--green)' : test?.kind === 'err' ? 'var(--accent)' : 'var(--ter)' }} />
            <span style={{ fontSize: 12.5, color: test?.kind === 'err' ? 'var(--accent-text)' : 'var(--sec)' }} className="grow truncate" title={test?.text}>{test?.text || L('用「日常分析」的模型真发一次最小的请求', 'Sends one tiny real request with the everyday model')}</span>
            <button className="btn sm sq" disabled={!hasKey || !x.model.trim() || test?.kind === 'run'} onClick={runTest}>{L('测试连接', 'Test connection')}</button>
          </div>
          <div className="gr"><div><label className="lbl" htmlFor={id('name')}>{L('名称', 'Name')}</label><div className="sub">{L('可以不填；同一家配了两份时起个名字好区分', 'Optional; handy for telling two entries of the same provider apart')}</div></div>
            <input id={id('name')} className="field inset" style={{ ...COL }} maxLength={40} placeholder={preset !== CUSTOM ? preset.name : hostOf(x.base)} value={name} onChange={(e) => setName(e.target.value)} onBlur={() => { if (name.trim() !== x.name) patch({ name: name.trim() }) }} />
          </div>
        </>}
        <div className="gr"><span className="lbl" style={{ color: 'var(--accent-text)' }}>{L('删除这个模型服务', 'Remove this AI service')}</span>
          <button className="btn sm sq danger" onClick={remove}>{L('删除', 'Remove')}</button>
        </div>
        <datalist id={id('models')}>{choices.map((m) => <option key={m} value={m} />)}</datalist>
      </div>}
    </div>
  )
}
