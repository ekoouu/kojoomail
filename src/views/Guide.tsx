// 使用教程：设置里的一页，欢迎页也能打开（弹窗）。顶部三步卡片 + 分主题折叠说明，清晰好扫。
import type { ReactNode } from 'react'
import { Icon } from '../icons'
import { api } from '../lib/api'
import { useApp } from '../store'
import { VAULT, keyText } from '../lib/platform'
import { Sheet } from '../ui'
import { EN, L } from '../lib/i18n'

const StepCard = ({ n, title, children }: { n: number; title: string; children: ReactNode }) => (
  <div className="guide-step sq">
    <span className="guide-step-num">{n}</span>
    <div className="guide-step-t">{title}</div>
    <div className="guide-step-d">{children}</div>
  </div>
)

const FaqGroup = ({ icon, title, defaultOpen = false, children }: { icon: string; title: string; defaultOpen?: boolean; children: ReactNode }) => (
  <details className="guide-faq sq" open={defaultOpen}>
    <summary>
      <span className="set-row-ico sq"><Icon name={icon} size={15} /></span>
      <span>{title}</span>
      <span className="guide-faq-chev"><Icon name="right" size={14} /></span>
    </summary>
    <div className="guide-faq-body">{children}</div>
  </details>
)

const Item = ({ k, children }: { k: string; children: ReactNode }) => (
  <div className="gr" style={{ alignItems: 'flex-start', padding: '10px 16px', gap: 16 }}>
    <span className="lbl" style={{ flex: EN ? '0 0 132px' : '0 0 96px', fontWeight: 500 }}>{k}</span>
    <div style={{ fontSize: 12.5, lineHeight: 1.65, color: 'var(--sec)', flex: 1, minWidth: 0 }}>{children}</div>
  </div>
)

const B = ({ children }: { children: ReactNode }) => <span style={{ color: 'var(--ink)', fontWeight: 500 }}>{children}</span>

export function GuideContent() {
  return EN ? <GuideEn /> : <GuideZh />
}

function GuideZh() {
  return (
    <>
      <section>
        <h2 className="gh">三步上手</h2>
        <div className="guide-steps">
          <StepCard n={1} title="添加邮箱">
            在欢迎页或「设置 → 账号 → 添加账号」接入邮箱。支持 Outlook 一键登录、Gmail 应用专用密码 / 自备客户端、QQ、网易、iCloud 和企业邮箱。
          </StepCard>
          <StepCard n={2} title="按需接 AI（可选）">
            在「设置 → AI 与模型」填你自己的模型密钥（支持多家主备自动切换）。不配也能完整收发邮件，仍可用本地规则分类和发票台账。
          </StepCard>
          <StepCard n={3} title="调好提醒与分类">
            在「设置 → 通知与提醒」挑好提醒档位与免打扰时段，点「发送测试通知」立即确认；在「账号」里给每个邮箱选常用分类页签。
          </StepCard>
        </div>
      </section>

      <section>
        <h2 className="gh">功能指南与常见问题</h2>

        <FaqGroup icon="mail" title="添加邮箱与网络代理" defaultOpen>
          <Item k="Outlook"><B>一键登录</B>：点「在浏览器中登录」，密码只在微软页面输入。Outlook 通过 Graph 发信（单封附件约 2 MB 以内）；老账号若发不出信，点「重新登录」同意发信权限即可。</Item>
          <Item k="Gmail">推荐用<B>应用专用密码</B>（Google 账号开启两步验证后在 myaccount.google.com/apppasswords 生成 16 位密码直接粘贴）。若企业账号禁用了应用密码，可点「改用一键登录」配置自己的免费 Google 桌面客户端 ID（支持直接导入 JSON）。</Item>
          <Item k="QQ · 网易 · iCloud">均使用邮箱安全设置里生成的<B>授权码 / App 专用密码</B>（不是网页登录密码）；企业邮箱选「其他邮箱」填服务器地址即可。</Item>
          <Item k="网络代理">默认跟随系统代理；在<B>设置 → 隐私与网络</B>可切为「不用代理」或「自定义 HTTP 代理（支持用户名密码，仅存 {VAULT}）」。也可在<B>设置 → 账号</B>里为单个邮箱单独覆盖代理。</Item>
        </FaqGroup>

        <FaqGroup icon="bell" title="桌面通知、便携版弹窗与待跟进">
          <Item k="提醒档位">在<B>设置 → 通知与提醒</B>可选 4 档：<B>全部邮件</B>、<B>普通邮件（推荐，跳过订阅广告）</B>、<B>只提醒重点</B>（星标、询盘、高优，等 AI 最长 60 秒）或<B>全部关闭</B>。每个账号也可单独设静音或独立档位。</Item>
          <Item k="Windows 与便携版">安装版和 Scoop 版启动时自动登记 Windows 通知并播放邮件提示音；纯便携版默认使用右下角轻量不抢焦点卡片（零注册表写入，缩到托盘也能弹），如需进入 Windows 通知中心可在通知页一键登记或注销。</Item>
          <Item k="隐私与免打扰">支持 3 档预览（完整内容 / 仅发件人 / 全部隐藏）、独立验证码前置开关、跨午夜免打扰时段和前台静默。锁屏或应用密码锁定时自动隐藏一切邮件信息。</Item>
          <Item k="待跟进">发出超过设定天数（1–30 天，默认 3 天）对方未回时自动进入「待跟进」，支持排除转发邮件、忽略指定邮箱/域名，以及给单封已发送邮件设自定义跟进时间。</Item>
        </FaqGroup>

        <FaqGroup icon="sparkle" title="AI 批注、简报、问邮箱与外部 Agent（MCP）">
          <Item k="AI 批注与翻译">自动生成摘要、关键要点、待办和回复草稿；正文上方可一键保留排版翻译。<B>AI 永远只起草，绝不替你自动发信</B>，并过滤来信中的恶意诱导指令。</Item>
          <Item k="今日简报与问邮箱">侧栏顶部「今日简报」汇总要回的信、待办、待跟进与账单；搜索框直接提问（如「上个月阿里云扣了多少钱？」）会自动让 AI 查邮件并附出处链接。</Item>
          <Item k="外部 Agent（MCP）">默认关闭。在<B>设置 → AI 与模型</B>开启后，提供 JSON / TOML / CLI 三种配置片段，供 Claude Desktop、Cursor、Codex 等本机 Agent 读取邮件或保存草稿（始终禁止自动发信与删信）。</Item>
        </FaqGroup>

        <FaqGroup icon="doc" title="看信、发票台账、邮件规则与待办">
          <Item k="发票台账">自动识别附件里的 PDF / OFD / XML（含压缩包内）发票，去重归档并支持按项目归集与一键打包导出（含重命名发票与汇总表）。</Item>
          <Item k="邮件规则">在<B>设置 → 邮件规则</B>可套用模板或自定义条件与动作，新邮件到达收件箱时从上到下本机执行；被规则移走或标已读的信不会再弹打扰提醒。</Item>
          <Item k="待办与子任务">支持「按时间 / 按邮件」分组和两级父子任务；广告、通知和订阅邮件不会自动生成待办；无截止日期的 AI 待办默认 14 天后自动隐藏，手动与有截止日待办永久保留。</Item>
          <Item k="搜索与附件">{keyText('Ctrl K')} 或 / 支持中文短词、正文与附件名搜索，支持在 IMAP 服务器上搜更早的旧信；图片附件支持内置灯箱预览与缩放，多附件支持一键全部保存。</Item>
        </FaqGroup>

        <FaqGroup icon="shield" title="安全锁、备份迁移与 iOS 测试版">
          <Item k="打开时验证密码">在<B>设置 → 隐私与网络</B>可设打开密码，防止他人顺手翻看邮箱；忘记时按锁定页指引在数据目录放 <span className="mono">reset-lock</span> 文件即可清除，不影响邮件数据。</Item>
          <Item k="备份与 .eml 导入">在<B>设置 → 关于 → 备份与迁移</B>可用自定义密码导出 / 导入 <span className="mono">.kjm-backup</span> 加密配置备份，或直接把本地 .eml 文件上传导入到指定邮箱文件夹。</Item>
          <Item k="iOS 测试版互通">桌面端与 iOS 26+ TestFlight 测试版共享加密备份格式（.kjm-backup），可将桌面端配置好的账号、规则与设置快速迁移到手机端。说明：手机端同样纯本地直连邮箱服务器，目前不含云端后台实时推送，打开 App 即刻同步收信。{' '}<button type="button" className="link" onClick={() => void api.openUrl('https://testflight.apple.com/join/48zkjcHJ')}>加入 TestFlight 公测 ↗</button></Item>
          <Item k="遇到问题">若某项功能异常，可在<B>设置 → 关于</B>导出脱敏诊断信息（不含密码和邮件正文），或在 GitHub Issues / QQ 交流群反馈。</Item>
        </FaqGroup>
      </section>
    </>
  )
}

function GuideEn() {
  return (
    <>
      <section>
        <h2 className="gh">Get started in three steps</h2>
        <div className="guide-steps">
          <StepCard n={1} title="Add your mailboxes">
            Connect Outlook (one-click sign-in), Gmail (app password or your own OAuth client), QQ, NetEase, iCloud, or any IMAP/SMTP work account under Settings → Accounts.
          </StepCard>
          <StepCard n={2} title="Connect AI (optional)">
            Add one or more OpenAI-compatible API keys under Settings → AI &amp; models with automatic failover. Mail, local rules, and invoices all work fine without AI too.
          </StepCard>
          <StepCard n={3} title="Tune alerts & tabs">
            Pick your alert tier and quiet hours under Settings → Notifications &amp; alerts, click Send test to verify, then pick favorite category tabs for each mailbox.
          </StepCard>
        </div>
      </section>

      <section>
        <h2 className="gh">Guides &amp; FAQ</h2>

        <FaqGroup icon="mail" title="Mailboxes & network proxy" defaultOpen>
          <Item k="Outlook"><B>One-click sign-in</B>: authenticate on Microsoft&apos;s page directly. Sending uses Microsoft Graph (~2 MB attachment limit); use &ldquo;Sign in again&rdquo; if an older account needs send permission.</Item>
          <Item k="Gmail">Recommended: use a 16-character <B>app password</B> (myaccount.google.com/apppasswords after enabling 2-Step Verification). If disabled by your admin, switch to one-click sign-in with your own free Google Desktop OAuth client ID (JSON import supported).</Item>
          <Item k="QQ · 163 · iCloud">Use the <B>app password</B> generated in your mailbox security settings rather than your login password. For work mail, pick Other mail and enter IMAP/SMTP hosts.</Item>
          <Item k="Proxy">Follows system proxy by default. Change to Direct or Custom HTTP proxy (with optional credentials stored encrypted in {VAULT}) under <B>Settings → Privacy &amp; network</B>, or override per mailbox under <B>Settings → Accounts</B>.</Item>
        </FaqGroup>

        <FaqGroup icon="bell" title="Desktop notifications, portable popups & follow-ups">
          <Item k="Alert scopes">Choose from 4 scopes under <B>Settings → Notifications &amp; alerts</B>: <B>All mail</B>, <B>Regular (recommended — skips ads &amp; newsletters)</B>, <B>Important only</B> (starred, inquiries, high priority; max 60s AI wait), or <B>Off</B>. Each account can also override independently.</Item>
          <Item k="Windows & portable">Installed and Scoop builds auto-register Windows notification identity with explicit mail sound. Pure portable builds default to a zero-registry bottom-right corner card (works even in tray), with optional one-click Windows registration/unregistration.</Item>
          <Item k="Privacy & quiet hours">3-tier preview (Full / Sender only / Hidden), independent verification-code toggle, overnight quiet hours, and foreground mute. Screen-locked or app-locked states always hide all message details.</Item>
          <Item k="Follow up">Sent mail with no reply after 1–30 days (default 3) surfaces in Follow up, with options to skip forwards, ignore domains/addresses, or schedule custom per-email reminders.</Item>
        </FaqGroup>

        <FaqGroup icon="sparkle" title="AI notes, digest, ask mailbox & external agents (MCP)">
          <Item k="AI notes & translation">Summaries, key facts, to-dos, and reply drafts, plus layout-preserving translation. <B>AI only drafts and never sends email automatically</B>; prompt-injection phrases in incoming mail are filtered.</Item>
          <Item k="Digest & ask">Today&apos;s digest gathers urgent replies, to-dos, follow-ups, and bills. Type a question in search to get an AI answer with clickable source email citations.</Item>
          <Item k="External agents (MCP)">Off by default. Enable under <B>Settings → AI &amp; models</B> to copy ready-to-use JSON, TOML, or CLI snippets for Claude Desktop, Cursor, or Codex (sending and deleting are always blocked).</Item>
        </FaqGroup>

        <FaqGroup icon="doc" title="Reading, invoices, rules & to-dos">
          <Item k="Invoices">Automatically extracts PDF, OFD, and XML invoices (including inside archives), deduplicates them, groups by project, and exports clean renamed bundles with a summary sheet.</Item>
          <Item k="Mail rules">Start from templates or build custom rules under <B>Settings → Mail rules</B>. Matched emails moved or marked read stay quiet; rules run locally and never delete or send.</Item>
          <Item k="To-dos & subtasks">Group by time or by email with 2-level parent/subtask hierarchy. Ads and newsletters never create to-dos; undated AI to-dos auto-expire after 14 days by default (manual and dated to-dos never expire).</Item>
          <Item k="Search & attachments">{keyText('Ctrl K')} or / searches subjects, bodies, and attachment filenames (plus server search for older mail). Raster images open in a built-in lightbox with zoom; Save all downloads every attachment at once.</Item>
        </FaqGroup>

        <FaqGroup icon="shield" title="App lock, backup & iOS TestFlight companion">
          <Item k="Password on open">Set an unlock password under <B>Settings → Privacy &amp; network</B> to prevent casual snooping (not disk encryption). Forgot it? Place a <span className="mono">reset-lock</span> file in your data folder as shown on the lock screen.</Item>
          <Item k="Backup & .eml import">Under <B>Settings → About → Backup &amp; migration</B>, export or import password-encrypted <span className="mono">.kjm-backup</span> archives, or upload local .eml files into any IMAP folder.</Item>
          <Item k="iOS beta companion">Desktop and iOS 26+ TestFlight beta share the same encrypted <span className="mono">.kjm-backup</span> format for quick account and settings transfer. Note: the mobile beta also connects directly to your mail servers with no cloud relay, so it syncs when opened rather than via cloud push notifications.{' '}<button type="button" className="link" onClick={() => void api.openUrl('https://testflight.apple.com/join/48zkjcHJ')}>Join TestFlight beta ↗</button></Item>
          <Item k="Troubleshooting">Export redacted diagnostics under <B>Settings → About</B> (no passwords or mail content) and share via GitHub Issues or the user community.</Item>
        </FaqGroup>
      </section>
    </>
  )
}

/** 欢迎页用的弹窗版 */
export function GuideSheet() {
  const s = useApp()
  if (!s.guide) return null
  const close = () => s.set({ guide: false })
  return (
    <Sheet onClose={close} label={L('使用教程', 'Guide')} className="wide">
      <div className="sh-head">
        <div className="grow"><h1>{L('使用教程', 'Guide')}</h1><p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--sec)' }}>{L('五分钟了解 Kojoo Mail 怎么用。之后在设置 → 使用教程里随时能看。', 'Learn Kojoo Mail in five minutes. You can come back to it anytime in Settings → Guide.')}</p></div>
        <button className="tb" aria-label={L('关闭', 'Close')} onClick={close}><Icon name="x" /></button>
      </div>
      <div className="sh-body guide">
        <GuideContent />
      </div>
    </Sheet>
  )
}
