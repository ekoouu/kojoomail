// 「收信同步」几处修复拿真邮箱、真程序跑一遍（独立数据目录，隐藏启动不弹窗口；用临时测试号，别用自己的邮箱）
//   先放邮件：py tests/seed_sync.py <IMAP 服务器> <邮箱> <密码>
//   再跑：    cd tests/e2e && node sync-real.js <调试版 kojoomail.exe> <IMAP / SMTP 服务器> <邮箱> <密码>
// 查的是：正文只预取收件箱最新 40 封；在还没同步过的文件夹里做服务器搜索不会让它从此缺信；移动 / 标已读照常；
// 移动没办完就退出、原处又多出一行重复时，程序还能打开，信回到原处且只有一份
const { chromium } = require('playwright-core')
const { spawn } = require('child_process')
const { DatabaseSync } = require('node:sqlite')
const fs = require('fs')
const os = require('os')
const path = require('path')

const [exe, host, user, pass] = process.argv.slice(2)
const PORT = 9351
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kjm-syncreal-'))
const problems = []
const check = (ok, what, extra) => { console.log((ok ? 'ok   ' : 'FAIL ') + what + (ok || extra === undefined ? '' : '  → ' + JSON.stringify(extra))); if (!ok) problems.push(what) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function launch() {
  const proc = spawn(exe, ['--hidden'], { env: { ...process.env, KOJOOMAIL_DATA: dataDir, KOJOOMAIL_CDP_PORT: String(PORT) }, stdio: 'ignore' })
  let browser
  for (let i = 0; i < 60 && !browser; i++) { await sleep(500); browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => null) }
  if (!browser) { try { process.kill(proc.pid) } catch { /* */ } throw new Error('连不上测试实例的调试端口（程序没起来）') }
  const page = browser.contexts()[0].pages()[0]
  for (let i = 0; i < 40; i++) { if (await page.evaluate(() => !!window.__TAURI_INTERNALS__).catch(() => false)) break; await sleep(250) }
  const call = (cmd, args = {}) => page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a).then((v) => ({ ok: v }), (e) => ({ err: String(e) })), [cmd, args])
  const must = async (cmd, args) => { const r = await call(cmd, args); if ('err' in r) throw new Error(`${cmd} 失败：${r.err}`); return r.ok }
  const stop = async () => { await browser.close().catch(() => {}); try { process.kill(proc.pid) } catch { /* */ } await sleep(1500) }
  return { proc, call, must, stop }
}

const db = () => { const d = new DatabaseSync(path.join(dataDir, 'kojoomail.db')); d.exec('PRAGMA busy_timeout=5000'); return d }
const q = (sql, ...a) => { const d = db(); try { return d.prepare(sql).all(...a) } finally { d.close() } }
const one = (sql, ...a) => q(sql, ...a)[0]
const until = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await sleep(700) } return fn() }

async function main() {
  let app = await launch()
  console.log('测试实例 PID', app.proc.pid, '数据目录', dataDir)
  try {
    await app.must('add_account', { input: { email: user, password: pass, provider: 'kojoo', displayName: 'Sync Test', label: '', color: '#1B4A80', imapHost: host, imapPort: 993, smtpHost: host, smtpPort: 465, smtpTls: true, saveSent: true } })
    const inbox = () => one("SELECT id FROM folders WHERE role='inbox'")?.id
    const synced = await until(() => inbox() && one('SELECT COUNT(*) n FROM messages WHERE folder_id=?', inbox()).n >= 55, 90000)
    check(synced, '加上账号，收件箱同步下来了', one('SELECT COUNT(*) n FROM messages').n)

    // 1. 正文预取：只取收件箱最新 40 封。多同步几轮也不往回多取
    await until(() => one('SELECT COUNT(*) n FROM messages WHERE folder_id=? AND has_body=1', inbox()).n >= 40, 90000)
    for (let i = 0; i < 3; i++) { await app.must('sync_now'); await sleep(9000) }
    const bodies = one('SELECT COUNT(*) n FROM messages WHERE folder_id=? AND has_body=1', inbox()).n
    const total = one('SELECT COUNT(*) n FROM messages WHERE folder_id=?', inbox()).n
    check(bodies === 40, `收件箱 ${total} 封，同步了好几轮，下载了正文的还是最新 40 封（实际 ${bodies}）`)
    const newest = q('SELECT has_body FROM messages WHERE folder_id=? ORDER BY date DESC LIMIT 40', inbox())
    check(newest.every((r) => r.has_body === 1), '有正文的正是最新的那 40 封')

    // 2. 更早的一封点开时才取正文
    const old = one('SELECT id FROM messages WHERE folder_id=? AND has_body=0 ORDER BY date LIMIT 1', inbox())
    const opened = old ? await app.call('get_message', { id: old.id }) : { err: '没有「没预取」的邮件可试' }
    check('ok' in opened && one('SELECT has_body FROM messages WHERE id=?', old.id).has_body === 1, '没预取的旧邮件，点开时取到了正文', opened.err)

    // 3. 在还没同步过的文件夹里做服务器搜索：以前只放进搜到的那一封，这个文件夹以后就一直缺别的信
    const sf = one("SELECT id, last_sync FROM folders WHERE path='KjmSearch'")
    check(sf && sf.last_sync === 0 && one('SELECT COUNT(*) n FROM messages WHERE folder_id=?', sf.id).n === 0, '自建文件夹 KjmSearch 还没同步过，本机一封都没有', sf)
    const acc = one('SELECT id FROM accounts').id
    const found = await app.call('search_server', { query: 'zebraword', accountId: acc, folderId: sf.id, role: null })
    const inFolder = q('SELECT subject FROM messages WHERE folder_id=? ORDER BY subject', sf.id).map((r) => r.subject)
    check('ok' in found && found.ok.ids.length === 1, '服务器搜索搜到了那一封', found)
    check(inFolder.length === 6, `搜索之后这个文件夹 6 封都在本机，没有只剩搜到的那一封（实际 ${inFolder.length} 封）`, inFolder)
    await app.must('open_folder', { folderId: sf.id }); await sleep(5000)
    check(one('SELECT COUNT(*) n FROM messages WHERE folder_id=?', sf.id).n === 6, '再打开这个文件夹同步一次，还是 6 封，没有重复')

    // 4. 标已读、移动照常（每条服务器命令现在都限时了，确认没碰坏）
    const unread = one('SELECT id, msgid FROM messages WHERE folder_id=? AND seen=0 ORDER BY date DESC LIMIT 1', inbox())
    await app.must('mark', { ids: [unread.id], seen: true, flagged: null })
    await sleep(2500); await app.must('sync_now'); await sleep(9000)
    check(one('SELECT seen FROM messages WHERE id=?', unread.id).seen === 1, '标了已读，和服务器对过一轮之后还是已读')
    const mv = one('SELECT id, msgid FROM messages WHERE folder_id=? AND has_body=1 ORDER BY date DESC LIMIT 1 OFFSET 2', inbox())
    await app.must('move_to', { ids: [mv.id], target: 'trash' })
    const trash = one("SELECT id FROM folders WHERE role='trash'").id
    const moved = await until(() => { const r = one('SELECT folder_id, uid FROM messages WHERE id=?', mv.id); return r && r.folder_id === trash && r.uid > 0 }, 60000)
    const after = one('SELECT folder_id, uid, has_body FROM messages WHERE id=?', mv.id)
    check(moved && after.has_body === 1, '移到「已删除」：服务器办完后本机那一行对上了新编号，正文还在', after)
    await app.must('sync_now'); await sleep(9000)
    check(one('SELECT COUNT(*) n FROM messages WHERE msgid=?', mv.msgid).n === 1, '移动之后再同步，这封信在本机只有一份')

    // 4b. 清空「已删除」：现在只清到点清空那一刻为止（按编号范围），确认照样清得干净
    const inTrash = one('SELECT COUNT(*) n FROM messages WHERE folder_id=? AND uid>0', trash).n
    await app.must('empty_folder', { folderId: trash })
    await sleep(4000); await app.must('sync_now'); await sleep(9000)
    check(inTrash > 0 && one('SELECT COUNT(*) n FROM messages WHERE folder_id=?', trash).n === 0, `清空「已删除」（原有 ${inTrash} 封）：服务器上也清掉了，再同步没有拉回来`, one('SELECT COUNT(*) n FROM messages WHERE folder_id=?', trash).n)
    check(one('SELECT COUNT(*) n FROM messages WHERE folder_id=?', inbox()).n >= 50, '清空没有碰别的文件夹')

    // 5. 移动没办完就退出，而且原处又多出一行重复（旧版本会这样）：以前下次启动直接打不开
    await app.stop()
    const d = db()
    const x = d.prepare('SELECT id, uid, msgid FROM messages WHERE folder_id=? AND has_body=1 ORDER BY date DESC LIMIT 1').get(inbox())
    d.prepare('UPDATE messages SET orig_folder=folder_id, orig_uid=uid, folder_id=?, uid=? WHERE id=?').run(trash, -x.id, x.id)
    d.prepare("INSERT INTO messages(account_id, folder_id, uid, msgid, subject, date) VALUES(?, ?, ?, ?, 'duplicate header', 0)").run(acc, inbox(), x.uid, x.msgid)
    d.close()
    let started = true
    try { app = await launch() } catch (e) { started = false; console.log('     ', e.message) }
    check(started, '库里留着没办完的移动 + 原处一行重复：程序照样能打开')
    if (started) {
      console.log('     重启了（PID', app.proc.pid, '）')
      const boot = await app.call('bootstrap')
      check('ok' in boot, '打开后界面拿得到数据', boot.err)
      const back = one('SELECT folder_id, uid, has_body, orig_folder FROM messages WHERE id=?', x.id)
      check(back.folder_id === inbox() && back.uid === x.uid && back.has_body === 1 && back.orig_folder === null, '那封信回到了收件箱原来的位置，正文还在', back)
      check(one('SELECT COUNT(*) n FROM messages WHERE folder_id=? AND uid=?', inbox(), x.uid).n === 1 && one('SELECT COUNT(*) n FROM messages WHERE uid<0').n === 0, '重复的那一行没了，也没有留下占位')
      await sleep(15000)
      check(one('SELECT COUNT(*) n FROM messages WHERE msgid=?', x.msgid).n === 1 && one('SELECT id FROM messages WHERE msgid=?', x.msgid).id === x.id, '重启后同步过一轮，这封信还是只有原来那一份')
      const st = (await app.must('bootstrap'))
      const status = JSON.stringify(st.statuses ?? st.status ?? '')
      check(!/"state":"(error|offline)"/.test(status), '账号状态正常（没有报错 / 离线）', status.slice(0, 300))
    }
  } finally {
    await app.stop()
    try { fs.rmSync(dataDir, { recursive: true, force: true }) } catch (e) { console.log('数据目录没删干净：', dataDir, e.message) }
  }
  console.log(problems.length ? `\n${problems.length} 项没过` : '\n全部通过')
  process.exit(problems.length ? 1 : 0)
}
main().catch((e) => { console.error(e); process.exit(1) })
