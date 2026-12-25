// 读信 HTML 包装与高度测量：标准模式 DOCTYPE、解除企业模板 height:100% / 100vh 自锁、高度撑开与回缩
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const { JSDOM } = createRequire(new URL('./e2e/', import.meta.url))('jsdom')

let mailDoc, stripViewportHeights, unlockMailScrollTraps, measureMailHeight, DOMPurify

before(async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>')
  for (const k of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'NodeFilter', 'NamedNodeMap', 'DOMParser', 'HTMLFormElement', 'HTMLTemplateElement', 'DocumentFragment']) {
    globalThis[k] = k === 'window' ? dom.window : dom.window[k]
  }
  ;({ mailDoc, stripViewportHeights, unlockMailScrollTraps, measureMailHeight } = await import('../src/lib/mailDoc.ts'))
  ;({ default: DOMPurify } = await import('dompurify'))
})

test('补回标准模式 DOCTYPE，避免落入怪异模式导致百分比高度沿 80px 视口塌陷', () => {
  const out = mailDoc('<html><head></head><body><p>你好</p></body></html>', false)
  assert.match(out, /^<!DOCTYPE html><html/i)
  const parsed = new JSDOM(out)
  assert.equal(parsed.window.document.compatMode, 'CSS1Compat')
})

test('CSP 与脚本/表单/外链清洗策略保持严格一致', () => {
  const blocked = mailDoc('<script>alert(1)</script><form><input></form><link rel="stylesheet" href="https://evil.example/a.css"><img src="https://img.example/a.png" srcset="https://img.example/2x.png 2x"><a href="https://kojoo.co" target="_blank">官网</a>', false)
  assert.ok(!/<script|<form|<input|<link|srcset=/i.test(blocked))
  assert.match(blocked, /img-src data:;/)
  assert.match(blocked, /target="_blank"/)

  const allowed = mailDoc('<img src="https://img.example/a.png">', true)
  assert.match(allowed, /img-src data: https: http:;/)
})

test('解除 html/body 上的行内 height:100% / overflow 自锁，同时保留背景色和内边距（含 data: 分号图片）', () => {
  const raw = `<html lang="zh" style="height:100% !important;overflow:hidden !important">
    <head><style>html, body, body.edm { height: 100% !important; max-height: 100% !important; overflow-y: auto !important; }</style></head>
    <body class="edm" height="100%" style="background:url('data:image/png;base64,AAAA');height:100% !important;min-height:100%;overflow-y:scroll;padding:24px">
      <div>企业账单正文</div>
    </body>
  </html>`
  const out = mailDoc(raw, false)
  const d = new JSDOM(out).window.document
  assert.equal(d.body.hasAttribute('height'), false)
  assert.match(d.body.getAttribute('style') || '', /data:image\/png;base64,AAAA/)
  assert.match(d.body.getAttribute('style') || '', /padding:24px/)
  for (const el of [d.documentElement, d.body]) {
    assert.equal(el.style.getPropertyValue('height'), 'auto')
    assert.equal(el.style.getPropertyPriority('height'), 'important')
    assert.equal(el.style.getPropertyValue('max-height'), 'none')
    assert.equal(el.style.getPropertyValue('overflow'), 'visible')
  }
})

test('样式表和行内 style 里的 vh/dvh/svh/lvh 高度改写为自然高度，正文里的文字不受影响', () => {
  assert.equal(
    stripViewportHeights('.wrap{height:100vh;min-height:100dvh !important;max-height:calc(100svh - 20px);line-height:100vh;color:#333}'),
    '.wrap{height:auto;min-height:0;max-height:none;line-height:100vh;color:#333}',
  )
  const out = mailDoc('<style>.app{height:100vh;overflow-y:auto}</style><div style="min-height:100lvh;padding:16px">电池容量 100vh；height: 100vh</div>', false)
  const d = new JSDOM(out).window.document
  assert.ok(!/100[dsl]?vh/.test(d.querySelector('style:not([data-kjm])')?.textContent || ''))
  assert.match(d.querySelector('div')?.getAttribute('style') || '', /min-height:0/)
  assert.equal(d.querySelector('div')?.textContent, '电池容量 100vh；height: 100vh')
})

test('打印信头正常插入在 body 顶部，末尾仍保留防塌陷样式', () => {
  const out = mailDoc('<p>正文</p>', false, '<div class="print-head">发件人：a@b.c</div>')
  const d = new JSDOM(out).window.document
  assert.equal(d.body.firstElementChild?.className, 'print-head')
  assert.equal(d.body.lastElementChild?.getAttribute('data-kjm'), '1')
})

test('全屏 fixed/absolute 内滚动包裹层在整体高度塌陷时自动解锁，正常邮件不误伤内部代码块', () => {
  const trapped = new JSDOM(mailDoc('<div id="trap" style="position:fixed;inset:0;overflow-y:auto">长邮件</div>', false)).window.document
  const trap = trapped.getElementById('trap')
  Object.defineProperty(trapped.documentElement, 'offsetHeight', { value: 80, configurable: true })
  Object.defineProperty(trapped.body, 'offsetHeight', { value: 80, configurable: true })
  Object.defineProperty(trap, 'clientHeight', { value: 80, configurable: true })
  Object.defineProperty(trap, 'scrollHeight', { value: 1860, configurable: true })
  unlockMailScrollTraps(trapped)
  assert.equal(trap.style.getPropertyValue('position'), 'relative')
  assert.equal(trap.style.getPropertyValue('height'), 'auto')
  assert.equal(trap.style.getPropertyValue('overflow'), 'visible')

  // 正文已经正常展开（>120px）的邮件，内部带滚动条的代码块保持原样
  const normal = new JSDOM(mailDoc('<div><p>说明</p><pre id="code" style="max-height:200px;overflow-y:auto">code</pre></div>', false)).window.document
  const code = normal.getElementById('code')
  Object.defineProperty(normal.documentElement, 'offsetHeight', { value: 640, configurable: true })
  Object.defineProperty(normal.body, 'offsetHeight', { value: 640, configurable: true })
  Object.defineProperty(code, 'clientHeight', { value: 200, configurable: true })
  Object.defineProperty(code, 'scrollHeight', { value: 900, configurable: true })
  unlockMailScrollTraps(normal)
  assert.equal(code.style.getPropertyValue('max-height'), '200px')
  assert.equal(code.style.getPropertyValue('overflow-y'), 'auto')
})

test('measureMailHeight：初始 80px 撑高、窗口拉宽后回缩、横向滚动条厚度补偿均准确', () => {
  const d = new JSDOM(mailDoc('<div>正文</div>', false)).window.document
  const setMetrics = ({ docClientH, docScrollH, docOffsetH, bodyScrollH, bodyOffsetH, scrollW = 500, clientW = 500 }) => {
    Object.defineProperty(d.documentElement, 'clientHeight', { value: docClientH, configurable: true })
    Object.defineProperty(d.documentElement, 'scrollHeight', { value: docScrollH, configurable: true })
    Object.defineProperty(d.documentElement, 'offsetHeight', { value: docOffsetH, configurable: true })
    Object.defineProperty(d.documentElement, 'scrollWidth', { value: scrollW, configurable: true })
    Object.defineProperty(d.documentElement, 'clientWidth', { value: clientW, configurable: true })
    Object.defineProperty(d.body, 'scrollHeight', { value: bodyScrollH, configurable: true })
    Object.defineProperty(d.body, 'offsetHeight', { value: bodyOffsetH, configurable: true })
  }

  // 1. 刚点开：iframe 视口 80px，实际正文 1420px → 立刻撑到 1420px
  setMetrics({ docClientH: 80, docScrollH: 1420, docOffsetH: 1420, bodyScrollH: 1420, bodyOffsetH: 1420 })
  assert.equal(measureMailHeight(d), 1420)

  // 2. 窗口拉宽后文字重排变矮：docEl.scrollHeight 被当前 1420px 视口托住，但实际盒高已降为 680px → 正常回缩到 680px
  setMetrics({ docClientH: 1420, docScrollH: 1420, docOffsetH: 680, bodyScrollH: 680, bodyOffsetH: 680 })
  assert.equal(measureMailHeight(d), 680)

  // 3. 宽表格撑出 15px 横向滚动条：自动补齐 15px，避免吃掉视口压出纵向内滚动条
  setMetrics({ docClientH: 665, docScrollH: 680, docOffsetH: 680, bodyScrollH: 680, bodyOffsetH: 680, scrollW: 920, clientW: 560 })
  const fakeFrame = { offsetHeight: 680 }
  assert.equal(measureMailHeight(d, fakeFrame), 695)
})

test('默认 DOMPurify 实例未挂载任何全局钩子', () => {
  assert.equal(DOMPurify.sanitize('<div style="position:fixed;top:0">x</div>'), '<div style="position:fixed;top:0">x</div>')
})
