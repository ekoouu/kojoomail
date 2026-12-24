import { useEffect, useRef, useState } from 'react'
import { api, errText } from '../lib/api'
import { EN, L } from '../lib/i18n'
import { useApp } from '../store'
import { Icon } from '../icons'
import { Sheet } from '../ui'
import qqQrUrl from '../assets/qq-group.jpg'
import appIconUrl from '../assets/app-icon@2x.png'

export const WEBSITE_URL = 'https://kojoomail.songxxai.com/'
export const WEBSITE_PRIVACY = 'https://kojoomail.songxxai.com/privacy'
export const WEBSITE_TERMS = 'https://kojoomail.songxxai.com/terms'
export const GITHUB_REPO = 'https://github.com/ekoouu/kojoomail'
export const GITHUB_ISSUES = 'https://github.com/ekoouu/kojoomail/issues'
export const GITHUB_RELEASES = 'https://github.com/ekoouu/kojoomail/releases'
export const GITHUB_LATEST = 'https://github.com/ekoouu/kojoomail/releases/latest'
export const GITHUB_README = 'https://github.com/ekoouu/kojoomail#readme'
export const GITHUB_LICENSE = 'https://github.com/ekoouu/kojoomail/blob/main/LICENSE'
export const QQ_GROUP_NUM = '1135805857'
export const QQ_GROUP_NAME = 'Kojoo mail开发交流群'
export const QQ_ONLINE_URL = 'https://kojoomail.songxxai.com/qq.html'

const LS_FIRST = 'kjm-comm-v1-first'
const LS_OPENS = 'kjm-comm-v1-opens'
const LS_DONE = 'kjm-comm-v1-done'
const MIN_DAYS_MS = 7 * 24 * 60 * 60 * 1000
const MIN_OPENS = 15

let openQQListener: (() => void) | null = null

/** 从设置页、更新卡片或 7 天轻提示任意处打开同一张 QQ 交流群弹层 */
export function openQQGroupSheet() {
  openQQListener?.()
}

export function copyQQGroupNumber() {
  const toast = useApp.getState().toast
  const done = () => toast(`已复制 QQ 群号 ${QQ_GROUP_NUM}`)
  const fallback = () => {
    try {
      const ta = document.createElement('textarea')
      ta.value = QQ_GROUP_NUM
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      document.execCommand('copy')
      document.body.removeChild(ta)
      done()
    } catch {
      toast(`QQ 群号：${QQ_GROUP_NUM}`)
    }
  }
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(QQ_GROUP_NUM).then(done, fallback)
  } else {
    fallback()
  }
}

export function openExternalLink(url: string) {
  const toast = useApp.getState().toast
  api.openUrl(url).catch((e) => toast(errText(e), { kind: 'err' }))
}

/** 挂在主界面顶层的 QQ 交流群二维码弹层宿主 */
export function QQGroupHost() {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    openQQListener = () => setOpen(true)
    return () => { openQQListener = null }
  }, [])
  if (!open) return null
  return (
    <Sheet onClose={() => setOpen(false)} label={QQ_GROUP_NAME} className="narrow">
      <div className="sh-head">
        <div className="grow">
          <h1>{QQ_GROUP_NAME}</h1>
          <p className="hint" style={{ margin: '4px 0 0' }}>使用答疑、功能建议、新版本与 iOS 内测动态都在群里交流</p>
        </div>
        <button className="tb" aria-label="关闭" onClick={() => setOpen(false)}><Icon name="x" /></button>
      </div>
      <div className="sh-body qq-sheet-body">
        <img className="qq-qr-img" src={qqQrUrl} alt={`${QQ_GROUP_NAME}二维码（群号 ${QQ_GROUP_NUM}）`} />
        <div className="qq-num-bar">
          <span className="qq-num-lbl">QQ 群号</span>
          <span className="mono qq-num-val">{QQ_GROUP_NUM}</span>
          <button className="btn primary sm sq" onClick={copyQQGroupNumber}>复制群号</button>
        </div>
        <button className="upd-more" style={{ marginTop: 2 }} onClick={() => openExternalLink(QQ_ONLINE_URL)}>
          如遇群满，点此查看最新交流群
          <Icon name="external" size={12} />
        </button>
      </div>
      <div className="sh-foot">
        <button className="btn sm sq" onClick={() => openExternalLink(GITHUB_REPO)}>
          <Icon name="star" size={14} />去 GitHub 点 Star
        </button>
        <span className="grow" />
        <button className="btn sm sq" onClick={() => setOpen(false)}>关闭</button>
      </div>
    </Sheet>
  )
}

function GitHubMark({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 1.5C6.2 1.5 1.5 6.2 1.5 12c0 4.64 3.01 8.58 7.18 9.97.53.1.72-.23.72-.5 0-.25-.01-.91-.01-1.79-2.92.63-3.54-1.41-3.54-1.41-.48-1.21-1.17-1.54-1.17-1.54-.95-.65.07-.64.07-.64 1.06.07 1.61 1.08 1.61 1.08.94 1.61 2.46 1.14 3.06.87.09-.68.37-1.14.67-1.41-2.33-.26-4.78-1.17-4.78-5.19 0-1.15.41-2.08 1.08-2.82-.11-.26-.47-1.33.1-2.78 0 0 .88-.28 2.89 1.08a10.1 10.1 0 0 1 2.63-.35c.89 0 1.79.12 2.63.35 2.01-1.36 2.89-1.08 2.89-1.08.57 1.45.21 2.52.1 2.78.67.74 1.08 1.67 1.08 2.82 0 4.03-2.46 4.92-4.8 5.18.38.33.71.97.71 1.95 0 1.41-.01 2.55-.01 2.9 0 .28.19.61.73.5A10.51 10.51 0 0 0 22.5 12c0-5.8-4.7-10.5-10.5-10.5Z" />
    </svg>
  )
}

export type AboutOverviewProps = {
  version: string
  showDesktopActions: boolean
  checking: boolean
  updating: boolean
  onCheckUpdate: () => void
  onQuit: () => void
  onExportDiagnostics: () => void
}

/** 设置 → 关于页顶部的身份卡 + 官网/GitHub 双栏高亮卡 + 社区与支持分组 */
export function AboutCommunitySection({
  version,
  showDesktopActions,
  checking,
  updating,
  onCheckUpdate,
  onQuit,
  onExportDiagnostics,
}: AboutOverviewProps) {
  return (
    <>
      <div className="about-hero sq">
        <img className="about-logo sq" src={appIconUrl} alt="" />
        <div className="about-meta">
          <div className="about-title-row">
            <span className="about-name">Kojoo Mail</span>
            <span className="about-ver mono">{version}</span>
            <span className="about-badge">{L('开源免费', 'Open source')}</span>
          </div>
          <div className="about-tagline">{L('所有邮箱，一个收件箱 · 本地优先，可选自带密钥 AI。', 'All your mailboxes, one inbox · Local-first with optional BYOK AI.')}</div>
          <div className="about-license">{L('依据 GNU AGPL-3.0 协议开源 · 纯本地运行，无后端服务器', 'Open source under GNU AGPL-3.0 · Local-only, no backend server')}</div>
        </div>
        {showDesktopActions && (
          <div className="about-hero-actions">
            <button className="btn sm sq" disabled={checking || updating} onClick={onCheckUpdate}>
              <Icon name="refresh" size={14} />
              {updating ? L('正在更新…', 'Updating…') : checking ? L('检查中…', 'Checking…') : L('检查更新', 'Check for updates')}
            </button>
            <button className="btn sm sq" onClick={onQuit}>{L('退出 Kojoo Mail', 'Quit Kojoo Mail')}</button>
          </div>
        )}
      </div>

      <div className="about-cards">
        <div className="about-card site sq">
          <button type="button" className="about-card-head" onClick={() => openExternalLink(WEBSITE_URL)}>
            <span className="about-card-ico site sq"><img src={appIconUrl} alt="" /></span>
            <span className="about-card-info">
              <span className="about-card-title">{L('Kojoo Mail 官网', 'Kojoo Mail Website')}</span>
              <span className="about-card-url">kojoomail.songxxai.com</span>
            </span>
            <Icon name="external" size={15} className="about-card-ext" />
          </button>
          <div className="about-card-links">
            <button type="button" onClick={() => openExternalLink(GITHUB_LATEST)}><Icon name="download" size={13} />{L('下载', 'Download')}</button>
            <button type="button" onClick={() => openExternalLink(GITHUB_README)}><Icon name="doc" size={13} />{L('使用说明', 'Guide')}</button>
            <button type="button" onClick={() => openExternalLink(WEBSITE_PRIVACY)}><Icon name="shield" size={13} />{L('隐私政策', 'Privacy')}</button>
          </div>
        </div>

        <div className="about-card repo sq">
          <div className="about-card-head-wrap">
            <button type="button" className="about-card-head" onClick={() => openExternalLink(GITHUB_REPO)}>
              <span className="about-card-ico repo sq"><GitHubMark size={21} /></span>
              <span className="about-card-info">
                <span className="about-card-title">{L('GitHub 仓库', 'GitHub Repository')}</span>
                <span className="about-card-url">github.com/ekoouu/kojoomail</span>
              </span>
            </button>
            <button type="button" className="btn primary sm sq about-star-btn" onClick={() => openExternalLink(GITHUB_REPO)}>
              <Icon name="star" size={13} />{L('去点 Star', 'Star')}
            </button>
          </div>
          <div className="about-card-links">
            <button type="button" onClick={() => openExternalLink(GITHUB_ISSUES)}><Icon name="alert" size={13} />{L('问题反馈', 'Issues')}</button>
            <button type="button" onClick={() => openExternalLink(GITHUB_RELEASES)}><Icon name="download" size={13} />{L('发行版', 'Releases')}</button>
            <button type="button" onClick={() => openExternalLink(GITHUB_LICENSE)}><Icon name="info" size={13} />AGPL-3.0</button>
          </div>
        </div>
      </div>

      <section>
        <h2 className="gh">{L('社区与支持', 'Community & support')}</h2>
        <div className="group sq">
          {!EN && (
            <div className="gr about-gr" style={{ minHeight: 58 }}>
              <span className="about-row-ico qq sq"><Icon name="chat" size={17} /></span>
              <div className="grow">
                <div className="lbl about-qq-lbl">
                  <span>{QQ_GROUP_NAME}</span>
                  <span className="about-qq-num mono">{QQ_GROUP_NUM}</span>
                </div>
                <div className="sub">使用答疑、功能建议、新版本与 iOS 内测动态都在群里交流</div>
              </div>
              <div className="row" style={{ gap: 8, flex: 'none' }}>
                <button className="btn sm sq" onClick={copyQQGroupNumber}>复制群号</button>
                <button className="btn primary sm sq" onClick={openQQGroupSheet}>扫码加群</button>
              </div>
            </div>
          )}

          <div className="gr about-gr" style={{ minHeight: 58 }}>
            <span className="about-row-ico sq"><Icon name="doc" size={17} /></span>
            <div className="grow">
              <div className="lbl">{L('诊断信息', 'Diagnostics')}</div>
              <div className="sub">{L('导出连接、同步、发信的记录发给开发者。邮箱地址会打码，不含密码和邮件内容', 'Export connection, sync and sending logs for bug reports. Addresses are masked; no passwords or mail content')}</div>
            </div>
            <button className="btn sm sq" onClick={onExportDiagnostics}>{L('导出诊断信息', 'Export diagnostics')}</button>
          </div>
        </div>
      </section>
    </>
  )
}

function markPromptDone() {
  try { localStorage.setItem(LS_DONE, '1') } catch { /* ignore */ }
}

/** 用满 7 天或启动满 15 次后仅出现一次的右下角轻提示（不弹窗、不挡操作，点任一按钮永久不再出现） */
export function CommunityPromptCard() {
  const ready = useApp((s) => s.ready)
  const hasAccounts = useApp((s) => s.accounts.length > 0)
  const hasUpdate = useApp((s) => !!s.update)
  const composeDocked = useApp((s) => !!s.compose && s.composeMin)
  const page = useApp((s) => s.page)
  const modalOpen = useApp((s) => !!s.addAccount || !!s.repairAccount || s.guide)

  const countedRef = useRef(false)
  const [eligible, setEligible] = useState(false)
  const [shown, setShown] = useState(false)

  useEffect(() => {
    if (!ready || !hasAccounts || countedRef.current) return
    countedRef.current = true
    try {
      if (localStorage.getItem(LS_DONE) === '1') return
      const now = Date.now()
      let first = Number(localStorage.getItem(LS_FIRST) || '0')
      if (!Number.isFinite(first) || first <= 0) {
        first = now
        localStorage.setItem(LS_FIRST, String(first))
      }
      const prevOpens = Number(localStorage.getItem(LS_OPENS) || '0')
      const opens = (Number.isFinite(prevOpens) && prevOpens >= 0 ? prevOpens : 0) + 1
      localStorage.setItem(LS_OPENS, String(opens))
      // 确认能可靠写入后再允许展示，防止存储受限时反复弹出
      if (localStorage.getItem(LS_OPENS) !== String(opens)) return
      if (now - first >= MIN_DAYS_MS || opens >= MIN_OPENS) {
        setEligible(true)
      }
    } catch {
      // 存储不可用时宁可不弹
    }
  }, [ready, hasAccounts])

  const blocked = hasUpdate || composeDocked || page === 'settings' || modalOpen
  useEffect(() => {
    if (!eligible || blocked || shown) return
    const timer = window.setTimeout(() => setShown(true), 3500)
    return () => window.clearTimeout(timer)
  }, [eligible, blocked, shown])

  if (!shown || blocked) return null

  const dismiss = () => {
    markPromptDone()
    setEligible(false)
    setShown(false)
  }

  return (
    <aside className="upd comm-card" role="region" aria-label={L('开源社区支持', 'Support Kojoo Mail')}>
      <div className="upd-top">
        <span className="upd-tag">{L('开源 · 免费', 'Open source')}</span>
        <button className="upd-x" aria-label={L('不再提示', 'Dismiss')} title={L('不再提示', 'Dismiss')} onClick={dismiss}>
          <Icon name="x" size={14} />
        </button>
      </div>
      <div className="comm-title">{L('Kojoo Mail 用着还顺手吗？', 'Enjoying Kojoo Mail?')}</div>
      <p className="comm-desc">
        {L(
          '这个客户端免费开源、无广告。如果帮到了你，欢迎去 GitHub 点一颗 Star 支持，或加入 QQ 交流群（1135805857）一起聊。',
          'Kojoo Mail is free, local-first and open source. If it helps your workflow, a Star on GitHub means a lot.',
        )}
      </p>
      <div className="comm-actions">
        <button className="btn primary sm sq" onClick={() => { dismiss(); openExternalLink(GITHUB_REPO) }}>
          <Icon name="star" size={14} />{L('去点 Star', 'Star on GitHub')}
        </button>
        {!EN && (
          <button className="btn sm sq" onClick={() => { dismiss(); openQQGroupSheet() }}>
            <Icon name="chat" size={14} />加 QQ 群
          </button>
        )}
        <button className="btn link sm" onClick={dismiss}>{L('不再提示', 'No thanks')}</button>
      </div>
    </aside>
  )
}
