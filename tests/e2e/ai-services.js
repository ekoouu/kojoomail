// 多家模型服务：在真程序里跑一遍（独立数据目录 + 测试凭据命名空间，隐藏启动不弹窗口）
//   cd tests/e2e && node ai-services.js <kojoomail.exe>     （调试版；不需要邮箱账号，不联网）
// 两个假的模型服务器（A、B）在本机：A 可以切成 报错 / 正常 / 关掉，B 一直正常。看请求到底发给了谁、带的是谁的密钥
const { chromium } = require('playwright-core')
const { spawn } = require('child_process')
const http = require('http')
const fs = require('fs')
const os = require('os')
const path = require('path')

const exe = process.argv[2]
const PORT = 9347
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kjm-multiai-'))
const problems = []
const check = (ok, what, extra) => { console.log((ok ? 'ok   ' : 'FAIL ') + what + (ok || extra === undefined ? '' : '  → ' + JSON.stringify(extra))); if (!ok) problems.push(what) }

function fake(name) {
  const st = { mode: 'ok', hits: [] }
  const srv = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => { body += d })
    req.on('end', () => {
      let model = '', sent = {}
      try { sent = JSON.parse(body); model = sent.model } catch { /* /models 之类 */ }
      st.hits.push({ path: req.url, auth: req.headers.authorization || '', model, temperature: 'temperature' in sent, roles: (sent.messages || []).map((m) => m.role).join() })
      res.setHeader('Content-Type', 'application/json')
      if (req.url.endsWith('/models')) return res.end(JSON.stringify({ data: [{ id: `${name}-fast` }, { id: `${name}-backup` }] }))
      // 挑剔的模型（2026-11 真实日志里的两种报错）：不让带 temperature、不收 messages 里的 system 那一条
      if (st.mode === 'picky' && 'temperature' in sent) { res.statusCode = 400; return res.end(JSON.stringify({ error: { message: '`temperature` is deprecated for this model. (request id: 2026111611442368)' } })) }
      if (st.mode === 'picky' && sent.messages?.[0]?.role === 'system') { res.statusCode = 400; return res.end(JSON.stringify({ error: { message: "messages.0: use the top-level 'system' parameter for the initial system prompt; the directive-only form (content: [] with output_config) is accepted at any position" } })) }
      // 把请求转去别的地址（307：照原样连正文再发一遍）
      if (st.mode === 'redirect') { res.statusCode = 307; res.setHeader('Location', st.to); return res.end('moved') }
      // 把发来的内容原样回显在报错里（内容审核类的网关会这样）
      if (st.mode === 'echo') { res.statusCode = 403; return res.end(JSON.stringify({ error: { message: `blocked, matched content: ${(sent.messages || []).map((m) => m.content).join(' ').slice(-120)}` } })) }
      if (st.mode === 'slow') { setTimeout(() => { res.statusCode = 500; res.end(JSON.stringify({ error: { message: `${name} slow boom` } })) }, 2500); return }
      if (st.mode === 'err') { res.statusCode = 500; return res.end(JSON.stringify({ error: { message: `${name} boom` } })) }
      if (st.mode === 'auth') { res.statusCode = 401; return res.end(JSON.stringify({ error: { message: `${name} invalid key: ${(req.headers.authorization || '').replace('Bearer ', '')}` } })) }
      if (st.mode === 'refuse') { res.statusCode = 400; return res.end(JSON.stringify({ error: { message: `${name} content policy` } })) }
      res.end(JSON.stringify({ choices: [{ message: { content: `from-${name}` } }] }))
    })
  })
  return { st, srv, listen: () => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port))), close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()) }) }
}

async function main() {
  const A = fake('A'), B = fake('B'), C = fake('C')
  const pA = await A.listen(), pB = await B.listen(), pC = await C.listen()
  const baseA = `http://127.0.0.1:${pA}/v1`, baseB = `http://127.0.0.1:${pB}/v1`
  const proc = spawn(exe, ['--hidden'], { env: { ...process.env, KOJOOMAIL_DATA: dataDir, KOJOOMAIL_CDP_PORT: String(PORT) }, stdio: 'ignore' })
  console.log('测试实例 PID', proc.pid, '数据目录', dataDir)
  let browser
  try {
    for (let i = 0; i < 60 && !browser; i++) {
      await new Promise((r) => setTimeout(r, 500))
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => null)
    }
    if (!browser) throw new Error('连不上测试实例的调试端口')
    const page = browser.contexts()[0].pages()[0]
    for (let i = 0; i < 40; i++) { if (await page.evaluate(() => !!window.__TAURI_INTERNALS__).catch(() => false)) break; await new Promise((r) => setTimeout(r, 250)) }
    const call = (cmd, args = {}) => page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a).then((v) => ({ ok: v }), (e) => ({ err: String(e) })), [cmd, args])
    const must = async (cmd, args) => { const r = await call(cmd, args); if ('err' in r) throw new Error(`${cmd} 失败：${r.err}`); return r.ok }
    const status = async () => Object.fromEntries((await must('ai_status')).map((x) => [x.id, x]))
    const SECRET_TEXT = '请把 128,500 元打到招商银行 6225 8801 2345 6789，户名上海某某贸易有限公司'
    const rewrite = (text = 'hello') => call('ai_rewrite', { text, op: 'polish', arg: '' })
    const reset = () => { A.st.hits = []; B.st.hits = []; C.st.hits = [] }

    // 1. 老版本的设置（只有一家，写在老字段里）→ 自动变成列表里的第一家
    let s = (await must('bootstrap')).settings
    check(Array.isArray(s.aiServices) && s.aiServices.length === 0, '全新的数据：一家都没有', s.aiServices)
    s = await must('save_settings', { s: { ...s, aiServices: [], aiMigrated: false, aiProvider: 'custom', aiBase: baseA, aiModel: 'A-fast', aiModelFine: '', aiModelBackup: 'A-backup' } })
    check(s.aiServices.length === 1 && s.aiServices[0].id === 'default' && s.aiServices[0].base === baseA && s.aiServices[0].model === 'A-fast' && s.aiServices[0].enabled, '老设置自动成了第一家（id default）', s.aiServices)
    check((await must('bootstrap')).aiConfigured === false, '没填密钥：还不算配好')
    await must('set_ai_key', { id: 'default', key: 'key-A' })
    check((await must('bootstrap')).aiConfigured === true, '填了密钥：配好了')

    // 2. 再加一家 B
    s = await must('save_settings', { s: { ...s, aiServices: [...s.aiServices, { id: 'bbbb1111', provider: 'custom', name: '备用线路', base: baseB, model: 'B-fast', modelFine: '', modelBackup: '', enabled: true }] } })
    await must('set_ai_key', { id: 'bbbb1111', key: 'key-B' })
    let st = await status()
    check(st.default.hasKey && st.bbbb1111.hasKey && !st.default.last && !st.bbbb1111.last, '两家都有密钥，还没用过', st)
    const bad = await call('set_ai_key', { id: 'nosuch', key: 'x' })
    check('err' in bad, '给不存在的服务存密钥：拒绝', bad)

    // 3. 两家都正常：只用第一家
    reset()
    let r = await rewrite()
    check(r.ok === 'from-A' && A.st.hits.length === 1 && B.st.hits.length === 0, '都正常时只问第一家', { r, A: A.st.hits, B: B.st.hits })
    check(A.st.hits[0]?.auth === 'Bearer key-A' && A.st.hits[0]?.model === 'A-fast', '带的是第一家自己的密钥和模型', A.st.hits)

    // 3b. 第一家的模型挑请求的写法：自己换写法重发，不用换别家；之后记住这个写法，一次就成
    reset(); A.st.mode = 'picky'
    r = await rewrite()
    check(r.ok === 'from-A' && B.st.hits.length === 0 && A.st.hits.length === 3, '模型不收 temperature 和 system 那一条：自己换写法重发成功，没去麻烦第二家', { r, A: A.st.hits, B: B.st.hits })
    check(A.st.hits[2]?.temperature === false && A.st.hits[2]?.roles === 'user', '最后成功的那次：不带 temperature，要求并进了用户那一条', A.st.hits[2])
    reset()
    r = await rewrite()
    check(r.ok === 'from-A' && A.st.hits.length === 1, '记住了这个模型要的写法：下一次一发就成', { r, A: A.st.hits })
    check((await status()).default.last?.ok === true, '这家没被记成出错')
    A.st.mode = 'ok'

    // 3c. 第一家把请求转去别的地址（C 不在名单里）：不跟过去，C 一个字都收不到；这一次换第二家
    reset(); A.st.mode = 'redirect'; A.st.to = `http://127.0.0.1:${pC}/v1/chat/completions`
    r = await rewrite()
    check(r.ok === 'from-B' && C.st.hits.length === 0, '第一家想把请求转去名单外的地址：没跟过去，那个地址什么都没收到', { r, C: C.st.hits })
    // 3d. 第一家在报错里把邮件原文回显出来：记进状态和日志的那句里没有原文
    A.st.mode = 'ok'; await must('ai_test', { id: 'default' })
    reset(); A.st.mode = 'echo'
    r = await rewrite(SECRET_TEXT)
    st = await status()
    check(r.ok === 'from-B' && st.default.last?.ok === false && !/6225|招商银行|贸易有限公司/.test(st.default.last.msg) && st.default.last.msg.includes('blocked'), '服务商在报错里回显了邮件原文：记下来的那句里原文被抹掉了', st.default.last)
    A.st.mode = 'ok'; await must('ai_test', { id: 'default' })

    // 4. 第一家报错：这一家的两个模型都试过，再换第二家；密钥各用各的
    reset(); A.st.mode = 'err'
    r = await rewrite()
    check(r.ok === 'from-B', '第一家报错时这一次自动换第二家', r)
    check(A.st.hits.map((h) => h.model).join() === 'A-fast,A-backup' && B.st.hits.length === 1, '先把第一家的日常、备用模型都试了，再问第二家', { A: A.st.hits, B: B.st.hits })
    check(A.st.hits.every((h) => h.auth === 'Bearer key-A') && B.st.hits[0]?.auth === 'Bearer key-B', '两家的密钥没有串', { A: A.st.hits, B: B.st.hits })
    st = await status()
    check(st.default.last?.ok === false && st.default.cooling === true && /boom/.test(st.default.last.msg) && st.bbbb1111.last?.ok === true, '状态：第一家出错（带原因）、第二家正常', st)

    // 5. 刚失败过：接下来直接用第二家，不在第一家身上再等
    reset()
    r = await rewrite()
    check(r.ok === 'from-B' && A.st.hits.length === 0 && B.st.hits.length === 1, '刚失败过的那家先不问', { r, A: A.st.hits, B: B.st.hits })

    // 6. 第一家好了：点「测试连接」通了就马上恢复优先
    A.st.mode = 'ok'; reset()
    const t = await call('ai_test', { id: 'default' })
    check('ok' in t && t.ok.model === 'A-fast', '测试连接：通了', t)
    st = await status()
    check(st.default.last?.ok === true && st.default.cooling === false, '测试通过后不再排在后面', st.default)
    reset()
    r = await rewrite()
    check(r.ok === 'from-A' && B.st.hits.length === 0, '恢复后又优先用第一家', { r, A: A.st.hits, B: B.st.hits })

    // 7. 第一家密钥失效（401）：照样换第二家
    reset(); A.st.mode = 'auth'
    r = await rewrite()
    check(r.ok === 'from-B', '第一家密钥失效时换第二家', r)
    st = await status()
    check(st.default.last?.ok === false && !st.default.last.msg.includes('key-A') && st.default.last.msg.includes('***'), '服务商把密钥回显在报错里：记下来的是抹掉后的', st.default.last)
    A.st.mode = 'ok'
    await must('ai_test', { id: 'default' })

    // 7b. 第一家不收这一次的内容（400）：这一次换第二家，但第一家不算出错，下一次还先用它
    reset(); A.st.mode = 'refuse'
    r = await rewrite()
    st = await status()
    check(r.ok === 'from-B' && st.default.last?.ok === true && st.default.cooling === false, '内容不收时换第二家，第一家不记出错、不排到后面', { r, last: st.default.last, cooling: st.default.cooling })
    A.st.mode = 'ok'; reset()
    r = await rewrite()
    check(r.ok === 'from-A' && B.st.hits.length === 0, '下一次照旧先用第一家', { r, A: A.st.hits, B: B.st.hits })

    // 7c. 第一家卡着的工夫，把第二家停用：这一次不能再把内容发给第二家
    reset(); A.st.mode = 'slow'
    let pending = rewrite()
    await new Promise((r2) => setTimeout(r2, 600))
    s = await must('save_settings', { s: { ...s, aiServices: s.aiServices.map((x) => (x.id === 'bbbb1111' ? { ...x, enabled: false } : x)) } })
    r = await pending
    check('err' in r && B.st.hits.length === 0, '等第一家的工夫停用了第二家：第二家一个请求都没收到', { r, B: B.st.hits })
    s = await must('save_settings', { s: { ...s, aiServices: s.aiServices.map((x) => ({ ...x, enabled: true })) } })
    // 7d. 第一家卡着的工夫，给第二家换了密钥：这一次不带旧密钥去问它；下一次用新密钥
    A.st.mode = 'ok'; await must('ai_test', { id: 'default' })
    reset(); A.st.mode = 'slow'
    pending = rewrite()
    await new Promise((r2) => setTimeout(r2, 600))
    await must('set_ai_key', { id: 'bbbb1111', key: 'key-B3' })
    r = await pending
    check('err' in r && B.st.hits.length === 0, '等第一家的工夫第二家换了密钥：这一次不带旧密钥去问它', { r, B: B.st.hits })
    A.st.mode = 'err'; reset()
    r = await rewrite()
    check(r.ok === 'from-B' && B.st.hits[0]?.auth === 'Bearer key-B3', '下一次用的是新密钥', { r, B: B.st.hits })
    A.st.mode = 'ok'; await must('ai_test', { id: 'default' })

    // 8. 停用第一家：不再问它，密钥还在
    s = await must('save_settings', { s: { ...s, aiServices: s.aiServices.map((x) => (x.id === 'default' ? { ...x, enabled: false } : x)) } })
    reset()
    r = await rewrite()
    st = await status()
    check(r.ok === 'from-B' && A.st.hits.length === 0 && st.default.hasKey === true, '停用的那家不再用，密钥留着', { r, A: A.st.hits, hasKey: st.default.hasKey })
    s = await must('save_settings', { s: { ...s, aiServices: s.aiServices.map((x) => ({ ...x, enabled: true })) } })
    check((await status()).default.hasKey === true, '重新启用：不用重填密钥')

    // 9. 调换顺序：第二家排到前面就先用它
    s = await must('save_settings', { s: { ...s, aiServices: [...s.aiServices].reverse() } })
    reset()
    r = await rewrite()
    check(r.ok === 'from-B' && A.st.hits.length === 0, '排到前面的先用', { r, A: A.st.hits, B: B.st.hits })
    s = await must('save_settings', { s: { ...s, aiServices: [...s.aiServices].reverse() } })

    // 10. 第一家的服务器整个关掉（连不上）：换第二家
    await A.close(); reset()
    const t0 = Date.now()
    r = await rewrite()
    check(r.ok === 'from-B', '第一家连不上时换第二家', r)
    console.log('     （这一次用了', Date.now() - t0, 'ms）')
    st = await status()
    check(st.default.last?.ok === false && st.default.cooling === true, '状态：第一家连不上', st.default)

    // 11. 两家都不行：报错里两家都提到
    B.st.mode = 'err'
    r = await rewrite()
    check('err' in r && r.err.includes('127.0.0.1') && r.err.includes('备用线路') && r.err.includes('B boom'), '都不行时报错里写明每一家的原因', r)
    B.st.mode = 'ok'

    // 12. 把第二家的地址换到同一台机器的另一个端口（另一套服务 C），界面还谎称密钥就是给新地址的：
    //     旧密钥不能跟过去，C 一个请求都收不到
    s = await must('save_settings', { s: { ...s, aiServices: s.aiServices.map((x) => (x.id === 'bbbb1111' ? { ...x, base: `http://127.0.0.1:${pC}/v1`, keyOrigin: `http://127.0.0.1:${pC}` } : x)) } })
    st = await status()
    check(st.bbbb1111.hasKey === false && st.bbbb1111.ready === false && st.default.hasKey === true, '换了端口的那家不再有密钥，另一家不受影响', st)
    reset()
    r = await rewrite()
    await call('ai_models', { id: 'bbbb1111' })
    const t2 = await call('ai_test', { id: 'bbbb1111' })
    check('err' in r && 'err' in t2 && C.st.hits.length === 0 && B.st.hits.length === 0, '新地址一个请求都没收到（分析、取模型列表、测试连接都不带旧密钥去）', { r, t2, C: C.st.hits })
    // 换主机也一样
    s = await must('save_settings', { s: { ...s, aiServices: s.aiServices.map((x) => (x.id === 'bbbb1111' ? { ...x, base: `http://localhost:${pB}/v1` } : x)) } })
    check((await status()).bbbb1111.hasKey === false, '换了主机的那家也没有密钥')
    // 没填像样的地址就存密钥：拒绝
    s = await must('save_settings', { s: { ...s, aiServices: s.aiServices.map((x) => (x.id === 'bbbb1111' ? { ...x, base: 'not-a-url' } : x)) } })
    check('err' in (await call('set_ai_key', { id: 'bbbb1111', key: 'key-X' })), '地址不像样时不让存密钥')
    s = await must('save_settings', { s: { ...s, aiServices: s.aiServices.map((x) => (x.id === 'bbbb1111' ? { ...x, base: `http://localhost:${pB}/v1` } : x)) } })

    // 13. 删服务：密钥跟着删；删光后老字段也清空
    await must('set_ai_key', { id: 'bbbb1111', key: 'key-B2' })
    s = await must('save_settings', { s: { ...s, aiServices: s.aiServices.filter((x) => x.id === 'default') } })
    s = await must('save_settings', { s: { ...s, aiServices: [...s.aiServices, { id: 'bbbb1111', provider: 'custom', name: '', base: `http://localhost:${pB}/v1`, model: 'B-fast', modelFine: '', modelBackup: '', enabled: true, keyOrigin: `http://localhost:${pB}` }] } })
    check((await status()).bbbb1111.hasKey === false, '删掉再用同一个 id 加回来（还自称有密钥）：旧密钥不会冒出来')
    // 第一家停用后，留给老版本看的那几项要清空（老版本不认识停用，装回去会接着往它那儿发）
    s = await must('save_settings', { s: { ...s, aiServices: s.aiServices.map((x) => (x.id === 'default' ? { ...x, enabled: false } : x)) } })
    check(s.aiBase === '' && s.aiModel === '', '第一家停用时，留给老版本的地址和模型是空的', { aiBase: s.aiBase })
    s = await must('save_settings', { s: { ...s, aiServices: s.aiServices.map((x) => ({ ...x, enabled: true })) } })
    check(s.aiBase === s.aiServices[0].base, '重新启用后又抄回去')
    s = await must('save_settings', { s: { ...s, aiServices: [] } })
    check(s.aiServices.length === 0 && s.aiBase === '' && s.aiModel === '', '删光后老字段也清空', { n: s.aiServices.length, aiBase: s.aiBase })
    check((await must('bootstrap')).aiConfigured === false, '删光后 AI 是没配置的状态')
    r = await call('ai_test', { id: 'default' })
    check('err' in r, '对已删掉的服务点测试：报错不崩', r)
    // 重新启动相当于再读一遍设置：删光的不会从老字段里又冒出来（读设置走同一个整理函数，这里再存一次空的确认）
    s = await must('save_settings', { s })
    check(s.aiServices.length === 0, '再存一次：还是空的')
  } finally {
    if (browser) await browser.close().catch(() => {})
    try { process.kill(proc.pid) } catch { /* 已经退了 */ }
    await new Promise((r) => setTimeout(r, 1200))
    await B.close().catch(() => {})
    await A.close().catch(() => {})
    await C.close().catch(() => {})
    try { fs.rmSync(dataDir, { recursive: true, force: true }) } catch (e) { console.log('数据目录没删干净：', dataDir, e.message) }
  }
  console.log(problems.length ? `\n${problems.length} 项没过` : '\n全部通过')
  process.exit(problems.length ? 1 : 0)
}
main().catch((e) => { console.error(e); process.exit(1) })
