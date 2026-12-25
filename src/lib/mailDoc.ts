// 读信与打印的 HTML 邮件清洗包装及 iframe 真实高度测量
import DOMPurify from 'dompurify'

export const MAIL_MIN_HEIGHT = 60
export const MAIL_MAX_HEIGHT = 40000

const FORBID_TAGS = ['script', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'textarea', 'select', 'link', 'meta', 'base', 'frame', 'frameset']
const VH_HEIGHT_RE = /(^|[;{]\s*)(min-height|max-height|height)\s*:\s*[^;{}]*?(?:\d+\.?\d*|\.\d+)[dsl]?vh\b[^;{}]*/gi
const ROOT_LOCK_RE = /(^|;)\s*(?:(?:min-|max-)?height|overflow(?:-y)?)\s*:[^;]*/gi
const ROOT_UNLOCK_STYLE = 'height:auto!important;min-height:0!important;max-height:none!important;overflow:visible!important'

/** 自适应高度的 iframe 没有独立视口：把样式里锁死或循环撑高的 vh/dvh/svh/lvh 高度改成自然高度（不碰正文文字） */
export function stripViewportHeights(css: string): string {
  return css.replace(VH_HEIGHT_RE, (_, lead: string, prop: string) => {
    const p = prop.toLowerCase()
    return `${lead}${p}:${p === 'min-height' ? '0' : p === 'max-height' ? 'none' : 'auto'}`
  })
}

function stripRootHeightLocks(css: string): string {
  return css.replace(ROOT_LOCK_RE, '').replace(/^[\s;]+|[\s;]+$/g, '')
}

/** 邮件 HTML 清洗后包成独立标准模式文档：去脚本和表单，CSP 拦远程资源（allowRemote 时放行图片），解除企业模板的 100% 高度自锁 */
export function mailDoc(html: string, allowRemote: boolean, head = ''): string {
  const root = DOMPurify.sanitize(html, {
    WHOLE_DOCUMENT: true,
    RETURN_DOM: true,
    FORBID_TAGS,
    FORBID_ATTR: ['srcset'],
    ADD_ATTR: ['target'],
  }) as HTMLElement
  const doc = root.ownerDocument ?? document
  let headEl = root.querySelector('head')
  if (!headEl) {
    headEl = doc.createElement('head')
    root.insertBefore(headEl, root.firstChild)
  }
  let bodyEl = root.querySelector('body')
  if (!bodyEl) {
    bodyEl = doc.createElement('body')
    root.appendChild(bodyEl)
  }

  root.querySelectorAll('style').forEach((s) => {
    if (s.textContent) s.textContent = stripViewportHeights(s.textContent)
  })
  root.querySelectorAll('[style]').forEach((el) => {
    const st = el.getAttribute('style')
    if (!st) return
    const next = stripViewportHeights(st)
    if (next !== st) el.setAttribute('style', next)
  })

  // 不少企业邮件模板写 html,body{height:100%!important;overflow:auto/hidden}：
  // 在初始 80px 的 iframe 里会把根容器锁死在 80px 形成内滚动细条。直接用行内 !important 压过任意选择器的样式表规则
  for (const el of [root, bodyEl]) {
    el.removeAttribute('height')
    const clean = stripRootHeightLocks(el.getAttribute('style') || '')
    el.setAttribute('style', clean ? `${clean};${ROOT_UNLOCK_STYLE}` : ROOT_UNLOCK_STYLE)
  }

  const img = allowRemote ? 'data: https: http:' : 'data:'
  const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${img}; style-src 'unsafe-inline'; font-src data:">`
  const base = `<style>html,body{margin:0;padding:0;background:#fff;color:#1F2A37;font:14px/1.6 -apple-system,'Segoe UI','Microsoft YaHei',sans-serif;word-break:break-word}body{display:flow-root;position:relative}img{max-width:100%;height:auto}a{color:#1B4A80}table{max-width:100%}pre{white-space:pre-wrap}</style>`
  headEl.insertAdjacentHTML('afterbegin', csp + base)
  if (head) bodyEl.insertAdjacentHTML('afterbegin', head)
  bodyEl.insertAdjacentHTML('beforeend', `<style data-kjm="1">html,body{${ROOT_UNLOCK_STYLE}}</style>`)
  return '<!DOCTYPE html>' + root.outerHTML
}

const isHtmlEl = (n: Element): n is HTMLElement =>
  n.namespaceURI === 'http://www.w3.org/1999/xhtml' && 'style' in n

/** 解除个别模板把整封邮件包在 fixed/absolute 全屏滚动层里导致的高度塌陷（仅在正文整体塌在 <=120px 时介入） */
export function unlockMailScrollTraps(d: Document) {
  const body = d.body
  const win = d.defaultView
  if (!body || !win) return
  if (Math.max(d.documentElement?.offsetHeight ?? 0, body.offsetHeight) > 120) return
  const queue = Array.from(body.children).filter((ch): ch is HTMLElement => isHtmlEl(ch) && ch.tagName !== 'STYLE')
  let visited = 0
  while (queue.length && visited < 12) {
    const el = queue.shift()!
    visited++
    const cs = win.getComputedStyle(el)
    const pos = cs.position
    const oy = cs.overflowY
    const trapsScroll = (oy === 'auto' || oy === 'scroll' || oy === 'hidden') && el.scrollHeight > el.clientHeight + 4
    if ((pos === 'fixed' || pos === 'absolute') && (trapsScroll || el.scrollHeight > 120)) {
      el.style.setProperty('position', 'relative', 'important')
      el.style.setProperty('inset', 'auto', 'important')
      el.style.setProperty('height', 'auto', 'important')
      el.style.setProperty('max-height', 'none', 'important')
      if (trapsScroll) el.style.setProperty('overflow', 'visible', 'important')
    } else if (trapsScroll && el.clientHeight <= 120) {
      el.style.setProperty('height', 'auto', 'important')
      el.style.setProperty('max-height', 'none', 'important')
      el.style.setProperty('overflow', 'visible', 'important')
    }
    if (el.children.length <= 3) {
      for (const sub of Array.from(el.children)) {
        if (isHtmlEl(sub) && sub.tagName !== 'STYLE') queue.push(sub)
      }
    }
  }
}

/** 计算邮件正文 iframe 的真实内容高度：兼顾撑高、窗口拉宽后回缩、顶层绝对定位块及横向滚动条占高 */
export function measureMailHeight(d: Document, frameEl?: HTMLIFrameElement | null): number {
  const docEl = d.documentElement
  if (!docEl) return MAIL_MIN_HEIGHT
  unlockMailScrollTraps(d)
  const body = d.body
  const boxH = Math.max(docEl.offsetHeight, body?.scrollHeight ?? 0, body?.offsetHeight ?? 0)
  let h = docEl.scrollHeight > docEl.clientHeight ? Math.max(docEl.scrollHeight, boxH) : boxH
  if (body) {
    const baseTop = docEl.getBoundingClientRect().top
    for (const el of Array.from(body.children)) {
      if (el.tagName === 'STYLE') continue
      const bottom = Math.ceil(el.getBoundingClientRect().bottom - baseTop)
      if (bottom > h) h = bottom
    }
  }
  if (frameEl && frameEl.offsetHeight > 0 && docEl.scrollWidth > docEl.clientWidth) {
    h += Math.max(0, frameEl.offsetHeight - docEl.clientHeight)
  }
  return Math.max(MAIL_MIN_HEIGHT, Math.min(Math.ceil(h), MAIL_MAX_HEIGHT))
}
