// 确认框。dialog 插件会把 window.confirm 换成异步版本（返回 Promise，同步判断永远为真，点取消也照样执行），
// 所以代码里不要直接用 confirm()，一律 `if (!(await ask(...))) return`。
// 桌面端由 <ConfirmHost /> 渲染成与应用风格一致的弹窗；未挂载时退回系统弹框，保证任何时机调用都有响应。
import { message } from '@tauri-apps/plugin-dialog'
import { L } from './i18n'

export type AskTone = 'default' | 'warn' | 'danger'

export type AskOptions = {
  title?: string
  ok?: string
  alt?: string
  cancel?: string
  tone?: AskTone
  icon?: 'alert' | 'shield' | 'trash' | 'info'
}

export type ConfirmResult = 'ok' | 'alt' | 'cancel'

export type ConfirmBlock =
  | { kind: 'p'; text: string }
  | { kind: 'list'; items: string[] }

export type ConfirmRequest = {
  title: string
  blocks: ConfirmBlock[]
  ok: string
  alt?: string
  cancel: string
  tone: AskTone
  icon: 'alert' | 'shield' | 'trash' | 'info'
  resolve: (res: ConfirmResult) => void
}

type Listener = (req: ConfirmRequest | null) => void

const queue: ConfirmRequest[] = []
let active: ConfirmRequest | null = null
let listener: Listener | null = null

function flush() {
  if (!active && queue.length > 0) {
    active = queue.shift()!
  }
  listener?.(active)
}

export function isConfirmOpen(): boolean {
  return active !== null
}

export function registerConfirmHost(fn: Listener): () => void {
  listener = fn
  flush()
  return () => {
    if (listener === fn) listener = null
    // 主界面卸载（例如进入密码锁屏）时取消全部挂起的确认框，防止跨锁屏残留
    if (active) {
      const r = active
      active = null
      r.resolve('cancel')
    }
    while (queue.length > 0) {
      queue.shift()!.resolve('cancel')
    }
  }
}

export function settleConfirm(res: ConfirmResult | boolean) {
  if (!active) return
  const cur = active
  active = null
  const normalized: ConfirmResult = typeof res === 'boolean' ? (res ? 'ok' : 'cancel') : res
  cur.resolve(normalized)
  flush()
}

const DANGER_RE = /彻底删除|无法恢复|无法撤销|找不回来|钓鱼链接|从服务器删除|delete .*forever|can't be undone|cannot be undone|phishing|removed from the server/i

function parseConfirm(text: string, opts?: AskOptions): Omit<ConfirmRequest, 'resolve'> {
  const tone: AskTone = opts?.tone ?? (DANGER_RE.test(text) ? 'danger' : 'warn')
  const icon = opts?.icon ?? (tone === 'danger' ? 'alert' : tone === 'warn' ? 'shield' : 'info')
  const ok = opts?.ok ?? L('确定', 'OK')
  const cancel = opts?.cancel ?? L('取消', 'Cancel')

  const rawLines = text.replace(/\r/g, '').split('\n')
  const blocks: ConfirmBlock[] = []
  let listBuf: string[] = []
  let pBuf: string[] = []

  const flushP = () => {
    if (pBuf.length) {
      blocks.push({ kind: 'p', text: pBuf.join('\n') })
      pBuf = []
    }
  }
  const flushList = () => {
    if (listBuf.length) {
      blocks.push({ kind: 'list', items: listBuf })
      listBuf = []
    }
  }

  for (const raw of rawLines) {
    const line = raw.trim()
    if (!line) {
      flushP()
      flushList()
      continue
    }
    const bullet = line.match(/^(?:[·•\-*])\s+(.+)$/)
    if (bullet) {
      flushP()
      listBuf.push(bullet[1].trim())
    } else {
      flushList()
      pBuf.push(line)
    }
  }
  flushP()
  flushList()

  let title = opts?.title?.trim() || ''
  if (!title && blocks.length > 0 && blocks[0].kind === 'p') {
    const first = blocks[0].text
    const lines = first.split('\n')
    if (lines.length > 1 && lines[0].length <= 44) {
      title = lines[0]
      blocks[0] = { kind: 'p', text: lines.slice(1).join('\n') }
    } else if (blocks.length > 1 && first.length <= 44) {
      title = first
      blocks.shift()
    } else {
      // 单段如「彻底删除这封邮件？删除后无法恢复。」：按首个问号拆成标题 + 正文
      const q = first.search(/[？?]/)
      if (q > 0 && q <= 40) {
        const head = first.slice(0, q + 1).trim()
        const tail = first.slice(q + 1).trim()
        title = head
        if (tail) blocks[0] = { kind: 'p', text: tail }
        else blocks.shift()
      } else {
        title = L('请确认', 'Please confirm')
      }
    }
  }
  if (!title) title = L('请确认', 'Please confirm')

  return { title, blocks, ok, alt: opts?.alt, cancel, tone, icon }
}

export async function askChoice(text: string, opts?: AskOptions): Promise<ConfirmResult> {
  if (listener) {
    const parsed = parseConfirm(text, opts)
    return new Promise<ConfirmResult>((resolve) => {
      queue.push({ ...parsed, resolve })
      flush()
    })
  }
  const ok = opts?.ok ?? L('确定', 'OK')
  const cancel = opts?.cancel ?? L('取消', 'Cancel')
  const r = await message(text, { title: opts?.title || 'Kojoo Mail', kind: 'warning', buttons: { ok, cancel } })
  return r === ok || r === 'Ok' ? 'ok' : 'cancel'
}

export async function ask(text: string, opts?: AskOptions): Promise<boolean> {
  return (await askChoice(text, opts)) === 'ok'
}
