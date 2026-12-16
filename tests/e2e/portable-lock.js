// 「便携版」和「打开时验证密码」在真程序里跑一遍（隐藏启动不弹窗口，不需要邮箱、不联网；只在 Windows 上跑）
//   cd tests/e2e && node portable-lock.js <调试版 kojoomail.exe>
// 做法：把程序拷到一个临时文件夹，旁边放上 portable 记号文件，就是一份便携版——数据应该都落在这个文件夹的 data 里。
// 它不参加「全机只开一个」，所以正式版开着也能跑，不会把正式版的窗口调出来。
// 不碰系统凭据管理器（锁的校验信息存在这份便携版自己的邮件库里），跑完整个临时文件夹删掉
const { chromium } = require('playwright-core')
const { spawn } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const src = process.argv[2]
const PORT = 9359
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kjm-portable-'))
const exe = path.join(home, 'kojoomail.exe')
const data = path.join(home, 'data')
const problems = []
const check = (ok, what, extra) => { console.log((ok ? 'ok   ' : 'FAIL ') + what + (ok || extra === undefined ? '' : '  → ' + JSON.stringify(extra))); if (!ok) problems.push(what) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function launch() {
  // 故意不设 KOJOOMAIL_DATA：要验的就是「靠旁边的记号文件自己认出是便携版」
  const env = { ...process.env, KOJOOMAIL_CDP_PORT: String(PORT) }
  delete env.KOJOOMAIL_DATA
  const proc = spawn(exe, ['--hidden'], { env, stdio: 'ignore' })
  let browser
  for (let i = 0; i < 60 && !browser; i++) { await sleep(500); browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => null) }
  if (!browser) { try { process.kill(proc.pid) } catch { /* */ } throw new Error('连不上测试实例的调试端口') }
  const page = browser.contexts()[0].pages()[0]
  for (let i = 0; i < 40; i++) { if (await page.evaluate(() => !!window.__TAURI_INTERNALS__).catch(() => false)) break; await sleep(250) }
  const call = (cmd, args = {}) => page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a).then((v) => ({ ok: v }), (e) => ({ err: String(e) })), [cmd, args])
  const stop = async () => { await browser.close().catch(() => {}); try { process.kill(proc.pid) } catch { /* */ } await sleep(1500) }
  return { proc, page, call, stop }
}

async function main() {
  fs.copyFileSync(src, exe)
  fs.writeFileSync(path.join(home, 'portable'), 'portable\n')
  let app = await launch()
  console.log('测试实例 PID', app.proc.pid, '便携文件夹', home)
  try {
    // ---- 便携版：数据都在程序旁边
    const boot = await app.call('bootstrap')
    check('ok' in boot, '便携版能启动、界面拿得到数据', boot.err)
    check(boot.ok?.portable === true && path.resolve(boot.ok.dataDir) === path.resolve(data), '程序知道自己是便携版，告诉界面的数据位置就是旁边的 data', { portable: boot.ok?.portable, dataDir: boot.ok?.dataDir })
    check(fs.existsSync(path.join(data, 'kojoomail.db')), '邮件库在程序旁边的 data 文件夹里')
    check(fs.existsSync(path.join(data, 'webview')), '界面组件的缓存也在 data 里，不往系统的用户目录写')
    let busy = false
    try { fs.rmSync(path.join(data, 'running.lock')) } catch (e) { busy = e.code === 'EBUSY' || e.code === 'EPERM' }
    check(busy, '运行时占着 data/running.lock：同一个文件夹开不了第二个')
    const up = await app.call('install_update')
    check('err' in up && /便携版|portable/.test(up.err), '便携版不自己装更新，点更新时告诉用户怎么换', up)

    // ---- 打开时验证密码
    let st = await app.call('lock_status')
    check(st.ok && !st.ok.enabled && !st.ok.locked, '一开始没开锁')
    check('err' in await app.call('lock_set', { current: null, password: 'ab' }), '太短的密码不让设')
    check((await app.call('lock_set', { current: null, password: 'pass-1234' })).ok === true, '设上密码')
    check('err' in await app.call('lock_set', { current: 'wrong', password: null }), '关闭 / 改密码要给对现在的密码')
    await app.page.waitForSelector('.welcome', { timeout: 15000 })
    // 用户点了发送（这时没锁）：给这一封记一张许可
    const mail = { accountId: 999, to: [{ name: '', email: 'bob@example.com' }], cc: [], bcc: [], subject: 'ticketed', body: 'x', html: '', replyMsg: null, mode: 'new', attachments: [] }
    check('ok' in await app.call('send_ticket', { d: mail }), '点发送时给这封信记了一张发信许可')
    await app.call('lock_now')
    await app.page.waitForSelector('text=已锁定', { timeout: 5000 })
    check((await app.page.locator('.welcome, .side').count()) === 0, '锁上后主界面整个收起，只剩输密码的画面')
    const denied = []
    for (const [cmd, args] of [['bootstrap', {}], ['list_messages', { q: { view: 'all', offset: 0, limit: 10 } }], ['get_message', { id: 1 }], ['list_drafts', {}], ['export_diagnostics', {}], ['lock_set', { current: 'pass-1234', password: null }],
      ['save_draft', { d: mail }], ['send_ticket', { d: mail }], ['send_mail', { d: { ...mail, to: [{ name: '', email: 'someone-else@example.com' }] } }], ['send_mail', { d: { ...mail, attachments: ['C:/Windows/win.ini'] } }]]) {
      const r = await app.call(cmd, args)
      if (!('err' in r) || !/已锁定|Locked/.test(r.err)) denied.push([cmd, r])
    }
    check(denied.length === 0, '锁着的时候后台拒掉读邮件、读草稿、存草稿、导出、改锁，也拒掉换了收件人 / 加了附件的发信（不只是盖一层画面）', denied)
    const send = await app.call('send_mail', { d: mail })
    check('err' in send && !/已锁定|Locked/.test(send.err), '锁上之前点过发送的那一封、内容一字不差：不被锁拦（这里因为没有这个账号发不出去，是另一回事）', send)
    const again = await app.call('send_mail', { d: mail })
    check('err' in again && /已锁定|Locked/.test(again.err), '许可只能用一次：同一封再来一遍就被拦了', again)
    await app.page.fill('input[type=password]', 'nope')
    await app.page.click('button:has-text("解锁")')
    await app.page.waitForSelector('text=密码不对', { timeout: 15000 })
    check((await app.call('lock_status')).ok.locked === true, '输错密码：还锁着，提示密码不对')
    await app.page.fill('input[type=password]', 'pass-1234')
    await app.page.click('button:has-text("解锁")')
    await app.page.waitForSelector('.welcome', { timeout: 15000 })
    check((await app.call('lock_status')).ok.locked === false, '输对密码：回到主界面')

    // 关窗口（缩到托盘）就锁上
    await app.page.evaluate(() => window.__TAURI_INTERNALS__.invoke('plugin:window|close', { label: 'main' }).catch(() => {}))
    await sleep(4500)
    st = await app.call('lock_status')
    check(st.ok && st.ok.locked === true, '把窗口关到托盘：自动锁上', st)

    // 重启：一打开就是锁着的
    await app.stop()
    app = await launch()
    st = await app.call('lock_status')
    check(st.ok && st.ok.enabled && st.ok.locked, '重新打开程序：一上来就是锁着的', st)
    check('err' in await app.call('bootstrap'), '没解锁之前拿不到任何数据')
    await app.page.waitForSelector('text=已锁定', { timeout: 10000 })
    // 连着输错：越来越慢
    let last
    for (let i = 0; i < 6; i++) last = await app.call('lock_unlock', { password: 'bad' + i })
    check('err' in last && /等|seconds/.test(last.err), '连着输错 5 次之后要等一会儿才能再试', last)
    const right = await app.call('lock_unlock', { password: 'pass-1234' })
    check('err' in right, '等待期间就算输对也不放行（不能靠不停地试）', right)
    // 关掉重开也接着等：输错的次数记在库里，不是重启就清零
    await app.stop()
    app = await launch()
    const afterRestart = await app.call('lock_unlock', { password: 'pass-1234' })
    check('err' in afterRestart && /等|seconds/.test(afterRestart.err), '退出重开也绕不过等待', afterRestart)

    // 忘了密码：数据文件夹里放 reset-lock（Windows 上新建文本文档改名，实际会带 .txt，也认），再打开就没有锁了
    await app.stop()
    fs.writeFileSync(path.join(data, 'reset-lock.txt'), '')
    app = await launch()
    st = await app.call('lock_status')
    check(st.ok && !st.ok.enabled && !st.ok.locked, '数据文件夹里放了 reset-lock 再打开：锁去掉了', st)
    check(!fs.existsSync(path.join(data, 'reset-lock.txt')), '用过的 reset-lock 被删掉了')
    check('ok' in await app.call('bootstrap'), '去掉锁之后照常能用')
  } finally {
    await app.stop()
    try { fs.rmSync(home, { recursive: true, force: true }) } catch (e) { console.log('临时文件夹没删干净：', home, e.message) }
  }
  console.log(problems.length ? `\n${problems.length} 项没过` : '\n全部通过')
  process.exit(problems.length ? 1 : 0)
}
main().catch((e) => { console.error(e); process.exit(1) })
