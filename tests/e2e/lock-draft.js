// 「打开时验证密码」和写信：写到一半把窗口关到托盘 → 马上拒掉读邮件 → 锁上 → 解锁后原样打开、草稿只有一份（隐藏启动不弹窗口，不联网）
//   cd tests/e2e && node lock-draft.js <调试版 kojoomail.exe>
const { chromium } = require('playwright-core'); const { spawn } = require('child_process'); const { DatabaseSync } = require('node:sqlite')
const fs = require('fs'), os = require('os'), path = require('path')
const exe = process.argv[2]; const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kjm-held-')); const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function launch() {
  const proc = spawn(exe, ['--hidden'], { env: { ...process.env, KOJOOMAIL_DATA: dataDir, KOJOOMAIL_CDP_PORT: '9363' }, stdio: 'ignore' })
  let browser; for (let i = 0; i < 60 && !browser; i++) { await sleep(500); browser = await chromium.connectOverCDP('http://127.0.0.1:9363').catch(() => null) }
  const page = browser.contexts()[0].pages()[0]
  for (let i = 0; i < 40; i++) { if (await page.evaluate(() => !!window.__TAURI_INTERNALS__).catch(() => false)) break; await sleep(250) }
  const call = (c, a = {}) => page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a).then((v) => ({ ok: v }), (e) => ({ err: String(e) })), [c, a])
  return { proc, page, call, stop: async () => { await browser.close().catch(() => {}); try { process.kill(proc.pid) } catch {}; await sleep(1500) } }
}
;(async () => {
  let app = await launch(); await app.call('bootstrap'); await app.stop()
  const now = Math.floor(Date.now() / 1000); const d = new DatabaseSync(path.join(dataDir, 'kojoomail.db'))
  d.exec(`INSERT INTO accounts(id, email, username, imap_host, imap_port, smtp_host, smtp_port, created) VALUES(1, 'me@test.invalid', 'me', '127.0.0.1', 1, '127.0.0.1', 1, ${now}); INSERT INTO folders(id, account_id, path, name, role, last_sync) VALUES(1, 1, 'INBOX', 'INBOX', 'inbox', ${now});`); d.close()
  app = await launch(); const { page } = app
  try {
    await page.setViewportSize({ width: 1280, height: 820 }); await page.waitForSelector('.side', { timeout: 20000 })
    console.log('设密码', JSON.stringify(await app.call('lock_set', { current: null, password: 'pass-1234' })))
    await page.click('[aria-label="写邮件"]'); await page.waitForSelector('.compose')
    await page.fill('#c-to', 'bob@example.com'); await page.keyboard.press('Enter')
    await page.fill('.compose input[aria-label="主题"]', 'Half written'); await page.fill('.compose textarea', 'not finished yet')
    await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('plugin:window|close', { label: 'main' }).catch(() => {}))
    await sleep(600)
    const mid = await app.call('list_messages', { q: { view: 'all', offset: 0, limit: 5 } })
    console.log('err' in mid ? 'ok   关窗口后马上读邮件：被拒' : 'FAIL 关窗口后还读得到', JSON.stringify(mid).slice(0, 80))
    await sleep(4000)
    console.log((await app.call('lock_status')).ok.locked ? 'ok   锁上了' : 'FAIL 没锁上')
    console.log((await page.locator('.compose').count()) === 0 && (await page.locator('text=已锁定').count()) > 0 ? 'ok   锁定画面上看不到写信窗口' : 'FAIL 写信窗口还在')
    await page.fill('input[type=password]', 'pass-1234'); await page.click('button:has-text("解锁")')
    await page.waitForSelector('.compose', { timeout: 15000 })
    const subj = await page.inputValue('.compose input[aria-label="主题"]'); const body = await page.inputValue('.compose textarea')
    console.log(subj === 'Half written' && body === 'not finished yet' ? 'ok   解锁后写到一半的邮件原样打开了' : 'FAIL 内容不对 ' + JSON.stringify({ subj, body }))
    await sleep(1500)
    const drafts = (await app.call('list_drafts')).ok || []
    console.log(drafts.length === 1 && drafts[0].subject === 'Half written' ? 'ok   草稿箱里正好一份，没有多存一份' : 'FAIL 草稿 ' + JSON.stringify(drafts.map((x) => x.subject)))
    await app.call('lock_set', { current: 'pass-1234', password: null })
  } finally { await app.stop(); try { fs.rmSync(dataDir, { recursive: true, force: true }) } catch {} }
})().catch((e) => { console.error(e); process.exit(1) })
