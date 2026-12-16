// 「写信发信」几处修复在真程序里跑一遍（独立数据目录，隐藏启动不弹窗口，不需要邮箱、不联网：账号和邮件直接放进测试实例的库）
//   cd tests/e2e && node compose-fix.js <调试版 kojoomail.exe>
// 查的是：收件人补全不拿过时的 / 排第一的建议顶掉刚打的地址；回复自己发出去的信收件人不是自己；
// 点了发送还没发完的草稿不能再打开；删账号前如实数出本机独有的草稿和待办；转发时原邮件的附件带不上会说出来
const { chromium } = require('playwright-core')
const { spawn } = require('child_process')
const { DatabaseSync } = require('node:sqlite')
const fs = require('fs')
const os = require('os')
const path = require('path')

const exe = process.argv[2]
const PORT = 9353
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kjm-compose-'))
const problems = []
const check = (ok, what, extra) => { console.log((ok ? 'ok   ' : 'FAIL ') + what + (ok || extra === undefined ? '' : '  → ' + JSON.stringify(extra))); if (!ok) problems.push(what) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function launch() {
  const proc = spawn(exe, ['--hidden'], { env: { ...process.env, KOJOOMAIL_DATA: dataDir, KOJOOMAIL_CDP_PORT: String(PORT) }, stdio: 'ignore' })
  let browser
  for (let i = 0; i < 60 && !browser; i++) { await sleep(500); browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => null) }
  if (!browser) { try { process.kill(proc.pid) } catch { /* */ } throw new Error('连不上测试实例的调试端口') }
  const page = browser.contexts()[0].pages()[0]
  for (let i = 0; i < 40; i++) { if (await page.evaluate(() => !!window.__TAURI_INTERNALS__).catch(() => false)) break; await sleep(250) }
  await page.setViewportSize({ width: 1280, height: 820 }).catch(() => {})
  const call = (cmd, args = {}) => page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a).then((v) => ({ ok: v }), (e) => ({ err: String(e) })), [cmd, args])
  const must = async (cmd, args) => { const r = await call(cmd, args); if ('err' in r) throw new Error(`${cmd} 失败：${r.err}`); return r.ok }
  const stop = async () => { await browser.close().catch(() => {}); try { process.kill(proc.pid) } catch { /* */ } await sleep(1500) }
  return { proc, page, call, must, stop }
}
const db = () => { const d = new DatabaseSync(path.join(dataDir, 'kojoomail.db')); d.exec('PRAGMA busy_timeout=5000'); return d }

async function main() {
  // 先开一次把库建出来，关掉往里放东西，再开
  let app = await launch()
  await app.must('bootstrap')
  await app.stop()
  const now = Math.floor(Date.now() / 1000)
  let d = db()
  d.exec(`INSERT INTO accounts(id, email, username, imap_host, imap_port, smtp_host, smtp_port, created) VALUES(1, 'me@test.invalid', 'me', '127.0.0.1', 1, '127.0.0.1', 1, ${now});
          INSERT INTO folders(id, account_id, path, name, role, last_sync) VALUES(1, 1, 'INBOX', 'INBOX', 'inbox', ${now}), (2, 1, 'Sent', 'Sent', 'sent', ${now});`)
  const msg = d.prepare("INSERT INTO messages(id, account_id, folder_id, uid, from_name, from_addr, to_json, subject, date, seen, has_body, body_text, has_att) VALUES(?, 1, ?, ?, ?, ?, ?, ?, ?, 1, 1, 'Hello there.', ?)")
  const me = JSON.stringify([{ name: 'Me', email: 'me@test.invalid' }])
  msg.run(1, 1, 1, 'Ann Lee', 'ann@a.com', me, 'From Ann', now - 100, 0)
  msg.run(2, 1, 2, 'Annabel', 'ann@a.co.uk', me, 'From Annabel', now - 200, 0)
  msg.run(3, 2, 1, 'Me', 'me@test.invalid', JSON.stringify([{ name: 'Bob', email: 'bob@example.com' }, { name: 'Me', email: 'me@test.invalid' }]), 'Quote sent', now - 300, 0)
  msg.run(4, 1, 4, 'Carl', 'carl@example.com', me, 'Has attachment, file gone', now - 400, 1)
  msg.run(5, 1, 5, 'Dora', 'dora@example.com', me, 'No attachment', now - 500, 0)
  d.exec(`INSERT INTO todos(account_id, text, done, created) VALUES(1, 'open one', 0, ${now}), (1, 'open two', 0, ${now}), (1, 'done one', 1, ${now});`)
  d.close()
  app = await launch()
  const { page } = app
  console.log('测试实例 PID', app.proc.pid, '数据目录', dataDir)
  const chips = () => page.locator('.compose .c-field:has(#c-to) .chip').evaluateAll((els) => els.map((e) => (e.getAttribute('title') || '').replace(/[（(].*$/, '').trim()))
  const closeCompose = async () => { await page.reload(); await page.waitForSelector('.side', { timeout: 20000 }); await sleep(600); for (const id of (await app.must('list_drafts')).map((x) => x.id)) await app.must('delete_draft', { id }) }
  try {
    await page.waitForSelector('.side', { timeout: 20000 })

    // 1. 收件人补全
    await page.click('[aria-label="写邮件"]'); await page.waitForSelector('.compose')
    await page.type('#c-to', 'ann'); await sleep(500)
    await page.keyboard.press('Enter'); await sleep(200)
    check((await chips()).join() === 'ann@a.com', '打了名字的一部分、等建议出来再回车：照常选中建议（Ann Lee）', await chips())
    await page.type('#c-to', 'ann@a.c'); await sleep(500)
    await page.keyboard.type('o'); await page.keyboard.press('Enter'); await sleep(300)
    check((await chips())[1] === 'ann@a.co', '接着打完地址马上回车（下拉里还是上一次的建议）：用的是刚打的 ann@a.co', await chips())
    await page.type('#c-to', 'ann@a.cn'); await sleep(500)
    await page.keyboard.press('Enter'); await sleep(300)
    check((await chips())[2] === 'ann@a.cn', '打完一个完整地址、没用方向键挑：不会被排第一的建议顶掉', await chips())
    await page.type('#c-to', 'anna'); await sleep(500)
    await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowUp'); await page.keyboard.press('Enter'); await sleep(300)
    check((await chips())[3] === 'ann@a.co.uk', '用方向键挑了建议再回车：选中挑的那个', await chips())
    await closeCompose()

    // 2. 回复自己发出去的信
    await page.click('.side .nav:has-text("已发送")'); await page.waitForSelector('.mrow[data-id="3"]', { timeout: 10000 })
    await page.click('.mrow[data-id="3"]'); await page.waitForSelector('.reader h2', { timeout: 10000 })
    await page.click('[aria-label="回复"]'); await page.waitForSelector('.compose')
    check((await chips()).join() === 'bob@example.com', '在「已发送」里回复自己发的信：收件人是当时的收件人 Bob，不是自己', await chips())
    await closeCompose()
    await page.click('.side .nav:has-text("全部收件箱")'); await page.waitForSelector('.mrow[data-id="1"]', { timeout: 10000 })
    await page.click('.mrow[data-id="1"]'); await page.waitForSelector('.reader h2', { timeout: 10000 })
    await page.click('[aria-label="回复"]'); await page.waitForSelector('.compose')
    check((await chips()).join() === 'ann@a.com', '回复别人来的信：收件人照旧是对方', await chips())
    await closeCompose()

    // 3. 点了发送、还没发完的草稿不能再打开
    await page.click('[aria-label="写邮件"]'); await page.waitForSelector('.compose')
    await page.fill('#c-to', 'bob@example.com'); await page.keyboard.press('Enter')
    await page.fill('.compose input[aria-label="主题"]', 'Guard test')
    await page.fill('.compose textarea', 'body')
    await page.click('.compose .btn.primary')
    await page.waitForSelector('.toast:has-text("撤销")', { timeout: 5000 })
    await page.click('.side .nav:has-text("草稿")'); await page.waitForSelector('.mrow:has-text("Guard test")', { timeout: 5000 })
    await page.click('.mrow:has-text("Guard test")'); await sleep(400)
    check((await page.locator('.compose').count()) === 0 && (await page.locator('.toast:has-text("正在发送")').count()) > 0, '倒计时里从草稿箱点这封：打不开，提示正在发送')
    await page.click('.toast button:has-text("撤销")'); await page.waitForSelector('.compose', { timeout: 5000 })
    check((await page.inputValue('.compose input[aria-label="主题"]')) === 'Guard test', '点「撤销」：草稿拿回来了，可以接着改')
    await sleep(7000)
    check((await page.locator('.toast:has-text("发送失败")').count()) === 0 && (await page.locator('.toast:has-text("已发送")').count()) === 0, '撤销之后没有再偷偷发出去')
    await closeCompose()

    // 4. 删账号前数清本机独有的东西
    const draft = { accountId: 1, to: [], cc: [], bcc: [], subject: 'local draft', body: 'x', html: '', replyMsg: null, mode: 'new', attachments: [] }
    await app.must('save_draft', { d: draft }); await app.must('save_draft', { d: draft })
    const only = await app.must('account_local_only', { id: 1 })
    check(only.drafts === 2 && only.todos === 2, '删账号前数得出本机独有的：2 封草稿、2 条没办的待办（办完的不算）', only)

    // 5. 转发：原邮件的附件带不上要说出来
    const fwd = (rid, extra = {}) => app.call('precheck_send', { d: { ...draft, to: [{ name: '', email: 'bob@example.com' }], mode: 'forward', replyMsg: rid, ...extra } })
    const a = await fwd(4), b = await fwd(5), c = await fwd(999), e = await fwd(4, { noOrigAtts: true })
    check(a.ok?.fwdAttsMissing === true, '转发一封有附件、但原文已经不在本机的信：查出来附件带不上', a)
    check(b.ok?.fwdAttsMissing === false, '转发一封本来就没附件的信：不提示', b)
    check(c.ok?.fwdAttsMissing === true, '原邮件整封都不在了：也提示（不知道它有没有附件）', c)
    check(e.ok?.fwdAttsMissing === false, '用户确认「不带也发」之后：不再拦', e)
    const sent = await app.call('send_mail', { d: { ...draft, to: [{ name: '', email: 'bob@example.com' }], mode: 'forward', replyMsg: 4 } })
    check('err' in sent, '没确认就直接发这封转发：不会少带附件发出去', sent)

    // 6. 删账号：邮件、草稿、待办一起没，库里不留半截
    await app.must('remove_account', { id: 1 })
    d = db()
    const left = d.prepare('SELECT (SELECT COUNT(*) FROM accounts) a, (SELECT COUNT(*) FROM messages) m, (SELECT COUNT(*) FROM drafts) d, (SELECT COUNT(*) FROM todos) t').get()
    d.close()
    check(left.a === 0 && left.m === 0 && left.d === 0 && left.t === 0, '删掉账号：邮件、草稿、待办都清干净了', left)
  } finally {
    await app.stop()
    try { fs.rmSync(dataDir, { recursive: true, force: true }) } catch (e) { console.log('数据目录没删干净：', dataDir, e.message) }
  }
  console.log(problems.length ? `\n${problems.length} 项没过` : '\n全部通过')
  process.exit(problems.length ? 1 : 0)
}
main().catch((e) => { console.error(e); process.exit(1) })
