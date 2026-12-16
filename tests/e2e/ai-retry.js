// 「分析失败的邮件，服务好了以后自己补上」在真程序里跑一遍（独立数据目录，隐藏启动不弹窗口，不需要邮箱、不联网）
//   cd tests/e2e && node ai-retry.js <调试版 kojoomail.exe>
// 做法：一个本机假的模型服务器；往测试实例的库里直接放几封「已经有正文」的假邮件（其中两封标成上次分析失败），
// 然后让假服务器先坏后好，看失败的那两封有没有自己被重新分析；再重启程序，看「上次退出时还没轮到的」有没有补上
const { chromium } = require('playwright-core')
const { spawn } = require('child_process')
const { DatabaseSync } = require('node:sqlite')
const http = require('http')
const fs = require('fs')
const os = require('os')
const path = require('path')

const exe = process.argv[2]
const PORT = 9348
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kjm-airetry-'))
const problems = []
const check = (ok, what, extra) => { console.log((ok ? 'ok   ' : 'FAIL ') + what + (ok || extra === undefined ? '' : '  → ' + JSON.stringify(extra))); if (!ok) problems.push(what) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const st = { mode: 'ok', hits: [] }
const ANSWER = { summary: '对方要 2000 套的报价', category: '询盘', priority: 'high', reason: '客户询价', facts: [{ k: '数量', v: '2000 套' }], todos: [{ text: '回复报价' }], reply: 'Dear Marco, ...', reply_lang: 'en' }
const srv = http.createServer((req, res) => {
  let body = ''
  req.on('data', (d) => { body += d })
  req.on('end', () => {
    let sent = {}
    try { sent = JSON.parse(body) } catch { /* */ }
    const text = (sent.messages || []).map((m) => m.content).join('\n')
    st.hits.push({ model: sent.model, subject: (text.match(/主题：(.*)/) || [])[1] || '' })
    res.setHeader('Content-Type', 'application/json')
    // 这一封不管服务好坏都分析不成
    if (text.includes('Always fails')) { res.statusCode = 503; return res.end(JSON.stringify({ error: { message: 'still broken for this one' } })) }
    if (st.mode === 'err') { res.statusCode = 503; return res.end(JSON.stringify({ error: { message: 'key table is out of date on this node; use the other entry' } })) }
    // 设置页的「测试连接」发的是 ping，别的都当成分析一封邮件
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: text.includes('<email>') ? JSON.stringify(ANSWER) : 'OK' } }] }))
  })
})

async function launch() {
  const proc = spawn(exe, ['--hidden'], { env: { ...process.env, KOJOOMAIL_DATA: dataDir, KOJOOMAIL_CDP_PORT: String(PORT) }, stdio: 'ignore' })
  let browser
  for (let i = 0; i < 60 && !browser; i++) { await sleep(500); browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => null) }
  if (!browser) throw new Error('连不上测试实例的调试端口')
  const page = browser.contexts()[0].pages()[0]
  for (let i = 0; i < 40; i++) { if (await page.evaluate(() => !!window.__TAURI_INTERNALS__).catch(() => false)) break; await sleep(250) }
  const call = (cmd, args = {}) => page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a).then((v) => ({ ok: v }), (e) => ({ err: String(e) })), [cmd, args])
  const must = async (cmd, args) => { const r = await call(cmd, args); if ('err' in r) throw new Error(`${cmd} 失败：${r.err}`); return r.ok }
  const stop = async () => { await browser.close().catch(() => {}); try { process.kill(proc.pid) } catch { /* */ } await sleep(1500) }
  return { proc, call, must, stop }
}

// 直接读写测试实例的库（它开着也行）
const db = () => { const d = new DatabaseSync(path.join(dataDir, 'kojoomail.db')); d.exec('PRAGMA busy_timeout=5000'); return d }
const aiRows = () => { const d = db(); const r = Object.fromEntries(d.prepare('SELECT msg_id, state, summary, error FROM ai').all().map((x) => [x.msg_id, x])); d.close(); return r }
const until = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await sleep(500) } return fn() }

async function main() {
  const port = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)))
  let app = await launch()
  console.log('测试实例 PID', app.proc.pid, '数据目录', dataDir)
  try {
    let s = (await app.must('bootstrap')).settings
    s = await app.must('save_settings', { s: { ...s, aiServices: [{ id: 'svc1', provider: 'custom', name: '', base: `http://127.0.0.1:${port}/v1`, model: 'm-fast', modelFine: 'm-fine', modelBackup: '', enabled: true, keyOrigin: '' }] } })
    await app.must('set_ai_key', { id: 'svc1', key: 'key-1' })

    // 放一个假邮箱、收件箱和四封邮件：1、2 上次分析失败；3 很久以前失败的（超过三天，不补）；4 属于「不用 AI」的邮箱
    const now = Math.floor(Date.now() / 1000)
    let d = db()
    d.exec(`INSERT INTO accounts(id, email, username, imap_host, imap_port, smtp_host, smtp_port, created) VALUES(1, 'a@test.invalid', 'a', '127.0.0.1', 1, '127.0.0.1', 1, ${now});
            INSERT INTO accounts(id, email, username, imap_host, imap_port, smtp_host, smtp_port, ai_allowed, created) VALUES(2, 'b@test.invalid', 'b', '127.0.0.1', 1, '127.0.0.1', 1, 0, ${now});
            INSERT INTO folders(id, account_id, path, name, role) VALUES(1, 1, 'INBOX', 'INBOX', 'inbox'), (2, 2, 'INBOX', 'INBOX', 'inbox');`)
    const msg = d.prepare("INSERT INTO messages(id, account_id, folder_id, uid, from_name, from_addr, subject, date, has_body, body_text) VALUES(?, ?, ?, ?, 'Marco', 'marco@example.com', ?, ?, 1, 'Please quote 2,000 sets of bamboo cutlery.')")
    msg.run(1, 1, 1, 1, 'Inquiry one', now - 3600)
    msg.run(2, 1, 1, 2, 'Inquiry two', now - 7200)
    msg.run(3, 1, 1, 3, 'Old inquiry', now - 5 * 86400)
    msg.run(4, 2, 2, 1, 'Private inquiry', now - 3600)
    const fail = d.prepare("INSERT INTO ai(msg_id, state, error, created) VALUES(?, 2, 'm-fast：503 key table is out of date on this node', ?)")
    for (const id of [1, 2, 3, 4]) fail.run(id, now - 1800)
    d.close()

    // 服务先坏：这时候没有东西会去动那几封
    st.mode = 'err'; st.hits = []
    const t = await app.call('ai_test', { id: 'svc1' })
    check('err' in t, '服务坏着：测试连接失败', t)
    await sleep(1500)
    check(Object.values(aiRows()).every((x) => x.state === 2), '服务坏着的时候，失败的邮件还是失败的')
    const used0 = (await app.must('bootstrap')).aiUsedToday

    // 服务好了（点一次测试连接通了）：最近三天失败的自己补上
    st.mode = 'ok'; st.hits = []
    await app.must('ai_test', { id: 'svc1' })
    const done = await until(() => { const r = aiRows(); return r[1]?.state === 1 && r[2]?.state === 1 }, 20000)
    let rows = aiRows()
    check(done && rows[1].summary === ANSWER.summary && rows[2].summary === ANSWER.summary, '服务恢复后，最近失败的两封自己重新分析好了', rows)
    check(rows[3].state === 2, '三天以前失败的不补（不翻旧账）', rows[3])
    check(rows[4].state === 2 && !st.hits.some((h) => h.subject.includes('Private')), '「不用 AI」的邮箱里那封没有被发出去', { row: rows[4], hits: st.hits })
    const subjects = st.hits.map((h) => h.subject).filter(Boolean).sort()
    check(subjects.join() === 'Inquiry one,Inquiry two' && st.hits.filter((h) => h.subject).every((h) => h.model === 'm-fast'), '只发了该补的两封，用的是日常模型（不是精细模型）', st.hits)
    d = db()
    const todos = d.prepare("SELECT msg_id, text, source FROM todos ORDER BY msg_id").all()
    d.close()
    check(todos.length === 2 && todos.every((x) => x.text === '回复报价' && x.source === 'ai'), '补上的分析照常提取了待办', todos)
    const used1 = (await app.must('bootstrap')).aiUsedToday
    check(used1 - used0 === 2, `每日用量只算分析成了的两封（${used0} → ${used1}）`)

    // 一封怎么都分析不成的：每次运行最多补两次，不会没完没了
    d = db()
    d.exec(`INSERT INTO messages(id, account_id, folder_id, uid, from_addr, subject, date, has_body, body_text) VALUES(5, 1, 1, 5, 'x@example.com', 'Always fails', ${now - 600}, 1, 'hello');
            INSERT INTO ai(msg_id, state, error, created) VALUES(5, 2, 'boom', ${now - 500});`)
    d.close()
    let tries = 0
    for (let i = 0; i < 4; i++) {
      st.mode = 'err'; st.hits = []
      await app.call('ai_test', { id: 'svc1' })
      // 服务每「恢复」一次就会触发一轮补做
      st.mode = 'ok'; await app.must('ai_test', { id: 'svc1' })
      await sleep(2500)
      tries += st.hits.filter((h) => h.subject === 'Always fails').length
    }
    check(tries === 2, `一直失败的那封，这次运行里只补了 2 次（实际 ${tries} 次），没有没完没了`)
    check(aiRows()[5].state === 2, '它还是标着失败，用户可以自己点重试')

    // 重启：上次退出时还没轮到的（有正文、没批注）一分半后补上
    st.mode = 'ok'
    await app.stop()
    d = db()
    d.exec(`INSERT INTO messages(id, account_id, folder_id, uid, from_name, from_addr, subject, date, has_body, body_text) VALUES(6, 1, 1, 6, 'Sarah', 'sarah@example.com', 'Left in queue', ${now - 300}, 1, 'Could you send samples?');`)
    d.close()
    st.hits = []
    app = await launch()
    console.log('     重启了（PID', app.proc.pid, '），等启动后的那次补做（一分半）…')
    const caught = await until(() => aiRows()[6]?.state === 1, 125000)
    check(caught, '重启后，上次没轮到的那封自己分析好了', aiRows()[6])
    check(!st.hits.some((h) => h.subject === 'Old inquiry' || h.subject.includes('Private')), '重启后的补做也没碰三天前的和「不用 AI」邮箱的', st.hits.map((h) => h.subject))
  } finally {
    await app.stop()
    await new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()) })
    try { fs.rmSync(dataDir, { recursive: true, force: true }) } catch (e) { console.log('数据目录没删干净：', dataDir, e.message) }
  }
  console.log(problems.length ? `\n${problems.length} 项没过` : '\n全部通过')
  process.exit(problems.length ? 1 : 0)
}
main().catch((e) => { console.error(e); process.exit(1) })
