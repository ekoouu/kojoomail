import { useEffect, useState } from 'react'
import { Icon } from '../icons'
import { useApp } from '../store'
import {
  api,
  errText,
  type NotificationDiagEntry,
  type NotificationStatus,
  type NotifyAccountMode,
  type NotifyPreviewMode,
  type NotifyScope,
} from '../lib/api'
import { accountLabel, fullTime } from '../lib/format'
import { IS_WIN } from '../lib/platform'
import { L } from '../lib/i18n'
import { Seg, Switch } from '../ui'

const minsToTime = (m: number) => {
  const clamped = Math.max(0, Math.min(1439, Math.round(m)))
  const hh = String(Math.floor(clamped / 60)).padStart(2, '0')
  const mm = String(clamped % 60).padStart(2, '0')
  return `${hh}:${mm}`
}

const timeToMins = (s: string): number | null => {
  const m = s.trim().match(/^(\d{1,2}):(\d{2})$/)
  if (!m) return null
  const hh = Number(m[1])
  const mm = Number(m[2])
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null
  return hh * 60 + mm
}

const SCOPE_OPTS: { id: NotifyScope; title: string; sub: string }[] = [
  { id: 'all', title: L('全部邮件', 'All mail'), sub: L('收件箱里每一封未读新邮件都立即提醒', 'Alert immediately for every unread inbox email') },
  { id: 'normal', title: L('普通邮件（推荐）', 'Regular mail (Recommended)'), sub: L('自动跳过订阅、广告和群发通知，其余立即提醒', 'Skip newsletters and ads; alert immediately for the rest') },
  { id: 'important', title: L('只提醒重点', 'Important only'), sub: L('星标、客户询盘和高优先邮件；等待 AI 最长 60 秒', 'Starred, inquiries and high priority (waits up to 60s for AI)') },
  { id: 'none', title: L('全部关闭', 'Off'), sub: L('不弹桌面通知，静默收信', 'No desktop alerts; receive mail silently') },
]

const ACCOUNT_MODE_OPTS: [NotifyAccountMode, string][] = [
  ['inherit', L('跟随全局', 'Use global')],
  ['all', L('全部', 'All')],
  ['normal', L('普通', 'Regular')],
  ['important', L('仅重点', 'Important')],
  ['none', L('静音', 'Muted')],
]

export function NotificationSettings() {
  const s = useApp()
  const st = s.settings!
  const saveNotify = s.saveNotificationSettings

  const [status, setStatus] = useState<NotificationStatus | null>(null)
  const [diagOpen, setDiagOpen] = useState(false)
  const [diag, setDiag] = useState<NotificationDiagEntry[]>([])
  const [testing, setTesting] = useState(false)
  const [regBusy, setRegBusy] = useState(false)

  // 待跟进规则本地草稿
  const [fDays, setFDays] = useState(String(st.followupDays ?? 3))
  const [fIgnore, setFIgnore] = useState((st.followupIgnore ?? []).join('\n'))
  useEffect(() => {
    setFDays(String(st.followupDays ?? 3))
    setFIgnore((st.followupIgnore ?? []).join('\n'))
  }, [st.followupDays, (st.followupIgnore ?? []).join('|')])

  const refreshStatus = async () => {
    try {
      const r = await api.notificationStatus()
      setStatus(r)
    } catch { /* 预览模式下忽略 */ }
  }
  const loadDiag = async () => {
    try {
      setDiag(await api.notificationDiagnostics())
    } catch { /* ignore */ }
  }
  useEffect(() => { void refreshStatus() }, [])
  useEffect(() => { if (diagOpen) void loadDiag() }, [diagOpen])

  const previewMode: NotifyPreviewMode = st.notifyPreviewMode ?? (st.notifyPreview ? 'full' : 'sender')
  const showCode = st.notifyShowCode ?? true
  const dndOn = !!st.notifyDndEnabled
  const dndStart = st.notifyDndStart ?? 22 * 60
  const dndEnd = st.notifyDndEnd ?? 8 * 60
  const [dndStartDraft, setDndStartDraft] = useState(minsToTime(dndStart))
  const [dndEndDraft, setDndEndDraft] = useState(minsToTime(dndEnd))
  useEffect(() => { setDndStartDraft(minsToTime(dndStart)) }, [dndStart])
  useEffect(() => { setDndEndDraft(minsToTime(dndEnd)) }, [dndEnd])
  const dndStartMins = timeToMins(dndStartDraft) ?? dndStart
  const dndEndMins = timeToMins(dndEndDraft) ?? dndEnd
  const dndSame = dndStartMins === dndEndMins
  const crossMidnight = dndStartMins > dndEndMins
  const suppressFg = !!st.notifySuppressForeground
  const commitDndRange = (nextStartStr: string, nextEndStr: string) => {
    const sMin = timeToMins(nextStartStr)
    const eMin = timeToMins(nextEndStr)
    if (sMin === null || eMin === null || sMin === eMin) return
    void saveNotify({ notifyDndStart: sMin, notifyDndEnd: eMin })
  }

  const runTest = async () => {
    if (testing) return
    setTesting(true)
    try {
      const r = await api.notificationTest()
      s.toast(r.message, { kind: r.ok ? undefined : 'err', ttl: r.ok ? 4000 : 7000 })
      await refreshStatus()
      if (diagOpen) await loadDiag()
    } catch (e) {
      s.toast(errText(e), { kind: 'err' })
    } finally {
      setTesting(false)
    }
  }

  const switchChannel = async (ch: 'system' | 'portable') => {
    if (regBusy) return
    setRegBusy(true)
    try {
      const next = await api.notificationSetChannel(ch)
      setStatus(next)
      s.toast(ch === 'system'
        ? L('已切换为 Windows 系统原生通知', 'Switched to Windows native notifications')
        : L('已切换为右下角轻量卡片通知', 'Switched to lightweight corner popup'))
    } catch (e) {
      s.toast(errText(e), { kind: 'err' })
    } finally {
      setRegBusy(false)
    }
  }

  const togglePortableReg = async (register: boolean) => {
    if (regBusy) return
    setRegBusy(true)
    try {
      const next = register ? await api.notificationRegisterWindows() : await api.notificationUnregisterWindows()
      setStatus(next)
      s.toast(register
        ? L('已为本便携副本登记 Windows 系统通知', 'Registered this portable copy for Windows notifications')
        : L('已移除本便携副本的 Windows 通知注册项，并切回轻量卡片', 'Removed Windows notification registration for this portable copy'))
    } catch (e) {
      s.toast(errText(e), { kind: 'err' })
    } finally {
      setRegBusy(false)
    }
  }

  const commitDays = () => {
    const n = Math.min(30, Math.max(1, Math.round(Number(fDays) || 3)))
    setFDays(String(n))
    if (n !== (st.followupDays ?? 3)) s.saveSettings({ followupDays: n })
  }
  const commitIgnore = () => {
    const next = [...new Set(fIgnore.split(/[\n,;，；\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean))].slice(0, 50)
    setFIgnore(next.join('\n'))
    if (next.join('|') !== (st.followupIgnore ?? []).join('|')) s.saveSettings({ followupIgnore: next })
  }

  // 顶部健康状态推导
  const osDisabled = status?.systemEnabled === false || status?.appEnabled === false
  const focusBlocked = status?.focusAssist === 'quiet' || status?.focusAssist === 'busy'
  const healthTone: 'ok' | 'warn' | 'err' =
    st.notify === 'none' ? 'warn'
    : osDisabled ? 'err'
    : (status?.quietHoursActive || focusBlocked) ? 'warn'
    : 'ok'
  const healthLabel =
    st.notify === 'none' ? L('应用内通知已关闭', 'Notifications turned off')
    : status?.systemEnabled === false ? L('Windows 系统通知总开关已关闭', 'Windows notifications are turned off')
    : status?.appEnabled === false ? L('Windows 已禁用 Kojoo Mail 通知', 'Kojoo Mail notifications are disabled in Windows')
    : status?.quietHoursActive ? L('当前处于免打扰时段', 'Quiet hours active')
    : status?.focusAssist === 'quiet' ? L('Windows 专注助手已开启', 'Windows Focus Assist is on')
    : status?.focusAssist === 'busy' ? L('当前处于全屏 / 演示模式', 'Full-screen / presentation mode active')
    : status?.channel === 'portable' ? L('轻量右下角卡片就绪', 'Lightweight corner popup ready')
    : L('系统通知通道正常', 'System notification channel ready')

  const healthSub =
    osDisabled
      ? L('Kojoo Mail 尊重你的系统设置，不会绕过已关闭的 Windows 开关。请前往 Windows 通知设置重新开启。', 'Kojoo Mail respects your OS settings and will not bypass disabled Windows switches. Re-enable them in Windows Settings.')
      : status?.channel === 'portable'
        ? L('便携版默认使用独立轻量卡片，零注册表残留；缩到托盘也能正常弹出提醒。', 'Portable build uses a standalone corner card with zero registry writes, even while minimized to tray.')
        : IS_WIN
          ? L('安装版与 Scoop 版自动登记 Windows 通知身份，并显式播放邮件提示音。', 'Installed and Scoop builds register Windows notification identity automatically with explicit mail sound.')
          : L('通过系统原生通知中心推送提醒，点击通知可直达对应邮件。', 'Delivered through your OS notification center; click a notification to open the email directly.')

  return (
    <>
      <div>
        <h1>{L('通知与提醒', 'Notifications & alerts')}</h1>
        <p className="lead">{L('控制新邮件提醒范围、声音、预览隐私、免打扰时段，以及已发送邮件的待跟进规则。', 'Control new-mail alerts, sound, privacy previews, quiet hours, and sent follow-up rules.')}</p>
      </div>

      {/* 顶部实时状态与自测卡 */}
      <div className={`set-banner sq ${healthTone}`}>
        <div className="set-banner-main">
          <span className={`set-ico sq ${healthTone}`}>
            <Icon name={healthTone === 'err' ? 'alert' : 'bell'} size={17} />
          </span>
          <div className="grow">
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <span className="set-banner-title">{healthLabel}</span>
              {status && (
                <span className="set-pill">
                  {status.channel === 'portable' ? L('轻量卡片', 'Corner popup') : L('系统原生', 'OS native')}
                </span>
              )}
              {status?.installKind === 'portable' && (
                <span className="set-pill">{status.portableRegistered ? L('便携版 · 已登记系统通知', 'Portable · Registered') : L('便携版 · 零注册表', 'Portable · Zero-registry')}</span>
              )}
              {status?.installKind === 'scoop' && <span className="set-pill">Scoop</span>}
            </div>
            <div className="set-banner-sub">{healthSub}</div>
          </div>
          <div className="row" style={{ gap: 6, flex: 'none', flexWrap: 'wrap' }}>
            <button type="button" className="btn sm primary sq" disabled={testing} onClick={runTest}>
              <Icon name="bell" size={13} />
              {testing ? L('发送中…', 'Sending…') : L('发送测试通知', 'Send test')}
            </button>
            {status?.canOpenOsSettings && (
              <button type="button" className="btn sm sq" onClick={() => api.notificationOpenSettings().catch((e) => s.toast(errText(e), { kind: 'err' }))}>
                <Icon name="external" size={13} />
                {IS_WIN ? L('Windows 通知设置', 'Windows settings') : L('系统通知设置', 'System settings')}
              </button>
            )}
          </div>
        </div>
        <div className="set-banner-foot">
          <button type="button" className="btn link sm" onClick={() => { setDiagOpen(!diagOpen); if (!diagOpen) void loadDiag() }}>
            {diagOpen ? L('收起诊断日志', 'Hide diagnostics') : L('查看近期投递诊断（不含邮件内容）', 'View redacted delivery log')}
          </button>
          {status?.lastError && <span className="truncate" style={{ color: 'var(--accent-text)', fontSize: 11.5 }}>{status.lastError}</span>}
        </div>
        {diagOpen && (
          <div className="notify-diag sq">
            {diag.length === 0 ? (
              <div className="faint" style={{ fontSize: 12 }}>{L('本次运行还没有通知投递记录，可点上方「发送测试通知」立即验证。', 'No delivery records yet in this session. Click "Send test" above to verify.')}</div>
            ) : (
              diag.slice(0, 12).map((d, idx) => (
                <div key={`${d.at}-${idx}`} className="notify-diag-row mono">
                  <span className="faint">{fullTime(d.at)}</span>
                  <span className={`notify-diag-res ${d.result.startsWith('sent') ? 'ok' : d.result === 'error' || d.result === 'suppressed_os_disabled' ? 'err' : ''}`}>{d.result}</span>
                  <span className="truncate muted">{d.event}{d.detail ? ` · ${d.detail}` : ''}</span>
                </div>
              ))
            )}
          </div>
        )}
      </div>

      {/* 提醒范围与方式 */}
      <section>
        <h2 className="gh">{L('新邮件提醒', 'New mail alerts')}</h2>
        <div className="group sq">
          <div style={{ padding: '14px 16px' }}>
            <div className="lbl" style={{ marginBottom: 10 }}>{L('提醒范围', 'Notification scope')}</div>
            <div className="scope-grid">
              {SCOPE_OPTS.map((opt) => {
                const active = (st.notify || 'normal') === opt.id
                return (
                  <button
                    key={opt.id}
                    type="button"
                    className={`scope-card sq${active ? ' on' : ''}`}
                    aria-pressed={active}
                    onClick={() => void saveNotify({ notify: opt.id })}
                  >
                    <div className="row" style={{ gap: 6 }}>
                      <span className="scope-dot" />
                      <span className="scope-title">{opt.title}</span>
                    </div>
                    <div className="scope-sub">{opt.sub}</div>
                  </button>
                )
              })}
            </div>
          </div>

          {st.notify !== 'none' && (
            <>
              <div className="gr set-gr">
                <span className="set-row-ico sq"><Icon name="volume" size={16} /></span>
                <div className="grow">
                  <div className="lbl">{L('新邮件提示音', 'New mail sound')}</div>
                  <div className="sub">{L('收到新邮件提醒时播放系统邮件提示音；关闭则保持静默卡片', 'Play the system mail sound on new alerts; turn off for silent banners')}</div>
                </div>
                <Switch label={L('新邮件提示音', 'New mail sound')} on={st.notifySound} onChange={(v) => void saveNotify({ notifySound: v })} />
              </div>

              {IS_WIN && status && (
                <div className="gr set-gr">
                  <span className="set-row-ico sq"><Icon name="bell" size={16} /></span>
                  <div className="grow">
                    <div className="lbl">{L('Windows 提醒方式', 'Windows alert style')}</div>
                    <div className="sub">
                      {status.installKind === 'portable'
                        ? L('便携版默认使用右下角轻量卡片（不写注册表）；切到「系统通知」会为本副本在当前用户注册表登记独立通知项', 'Portable builds default to the zero-registry corner card; switching to System registers this copy under HKCU')
                        : L('默认走 Windows 系统通知中心；若被系统策略拦截或偏好独立卡片，可切到轻量卡片', 'Uses Windows Notification Center by default; switch to Corner popup if preferred')}
                    </div>
                  </div>
                  <Seg
                    small
                    value={status.channel as 'system' | 'portable'}
                    onChange={(v) => void switchChannel(v)}
                    options={[['system', L('系统通知', 'Windows native')], ['portable', L('轻量卡片', 'Corner popup')]]}
                  />
                </div>
              )}

              {IS_WIN && status?.installKind === 'portable' && (
                <div className="gr set-gr">
                  <span className="set-row-ico sq"><Icon name="gear" size={16} /></span>
                  <div className="grow">
                    <div className="lbl">{L('便携版系统通知注册项', 'Portable Windows registration')}</div>
                    <div className="sub mono" style={{ fontSize: 11.5 }}>
                      {status.portableRegistered
                        ? L(`已登记独立标识 ${status.aumid}，移除便携副本前可在此一键注销`, `Registered as ${status.aumid}. Unregister cleanly here before moving or deleting this copy`)
                        : L('当前零注册表写入；如需接入 Windows 通知中心和专注助手规则，可一键登记', 'Zero registry writes right now. Register with one click to integrate with Windows Notification Center')}
                    </div>
                  </div>
                  {status.portableRegistered ? (
                    <button type="button" className="btn sm sq" disabled={regBusy} onClick={() => void togglePortableReg(false)}>{L('注销注册项', 'Unregister')}</button>
                  ) : (
                    <button type="button" className="btn sm sq" disabled={regBusy} onClick={() => void togglePortableReg(true)}>{L('登记为系统通知', 'Register')}</button>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </section>

      {/* 内容预览与免打扰 */}
      {st.notify !== 'none' && (
        <section>
          <h2 className="gh">{L('内容预览与免打扰', 'Privacy & quiet hours')}</h2>
          <div className="group sq">
            <div className="gr set-gr">
              <span className="set-row-ico sq"><Icon name="eye" size={16} /></span>
              <div className="grow">
                <div className="lbl">{L('通知内容预览', 'Notification preview')}</div>
                <div className="sub">{L('锁屏或应用已密码锁定时，无论选哪一档都会自动隐藏发件人与主题', 'When screen-locked or app-locked, sender and subject are always hidden automatically')}</div>
              </div>
              <Seg
                small
                value={previewMode}
                onChange={(v) => void saveNotify({ notifyPreviewMode: v })}
                options={[['full', L('完整内容', 'Full')], ['sender', L('仅发件人', 'Sender only')], ['hidden', L('全部隐藏', 'Hidden')]]}
              />
            </div>

            {/* 通知卡片实时预览条 */}
            <div className="notify-preview-wrap">
              <div className="notify-mock sq">
                <span className="notify-mock-stripe" />
                <div className="notify-mock-body">
                  <div className="notify-mock-t">
                    {previewMode === 'hidden' ? 'Kojoo Mail' : L('张明 · 工作邮箱', 'Alex Chen · Work')}
                  </div>
                  <div className="notify-mock-l1">
                    {previewMode === 'full'
                      ? (showCode ? L('验证码 482910 · 登录安全验证', 'Code 482910 · Security sign-in') : L('关于 Q3 报价单的最终确认', 'Final confirmation on Q3 quote'))
                      : L('有一封新邮件', 'New email')}
                  </div>
                  {previewMode === 'full' && !showCode && (
                    <div className="notify-mock-l2">{L('对方确认了 2,000 套数量，请今天下午前回复交期。', 'Confirmed 2,000 units; needs lead time by this afternoon.')}</div>
                  )}
                </div>
              </div>
            </div>

            <div className="gr set-gr">
              <span className="set-row-ico sq"><Icon name="lock" size={16} /></span>
              <div className="grow">
                <div className="lbl">{L('优先显示验证码', 'Highlight verification codes')}</div>
                <div className="sub">{previewMode === 'full'
                  ? L('本机规则识别到验证码时放在通知第一行，不用打开邮件就能看到', 'Place locally detected verification codes at the top of the notification')
                  : L('仅在「完整内容」预览档位生效，当前预览模式已隐藏邮件内容', 'Only applies when Preview is set to Full')}</div>
              </div>
              <Switch
                label={L('优先显示验证码', 'Highlight verification codes')}
                on={showCode && previewMode === 'full'}
                onChange={(v) => void saveNotify({ notifyShowCode: v })}
              />
            </div>

            <div className="gr set-gr">
              <span className="set-row-ico sq"><Icon name="moon" size={16} /></span>
              <div className="grow">
                <div className="lbl row" style={{ gap: 6 }}>
                  <span>{L('免打扰时段', 'Quiet hours')}</span>
                  {dndOn && crossMidnight && <span className="tag">{L('跨午夜', 'Overnight')}</span>}
                </div>
                <div className="sub">{L('按本机当地时间静默收信，不弹桌面提醒（如 22:00 至次日 08:00）', 'Silence desktop alerts during these local hours (overnight ranges supported)')}</div>
              </div>
              <Switch label={L('免打扰时段', 'Quiet hours')} on={dndOn} onChange={(v) => void saveNotify({ notifyDndEnabled: v })} />
            </div>

            {dndOn && (
              <div className="gr set-gr" style={{ paddingLeft: 58, flexWrap: 'wrap' }}>
                <span className="lbl" style={{ color: 'var(--sec)', fontSize: 12.5 }}>{L('静默时间段', 'Silence between')}</span>
                <div className="row" style={{ gap: 8 }}>
                  <input
                    type="time"
                    className="field inset mono"
                    style={{ width: 108 }}
                    aria-label={L('免打扰开始时间', 'Quiet hours start')}
                    value={dndStartDraft}
                    onChange={(e) => {
                      const v = e.target.value
                      setDndStartDraft(v)
                      commitDndRange(v, dndEndDraft)
                    }}
                  />
                  <span className="faint">{L('至', 'to')}</span>
                  <input
                    type="time"
                    className="field inset mono"
                    style={{ width: 108 }}
                    aria-label={L('免打扰结束时间', 'Quiet hours end')}
                    value={dndEndDraft}
                    onChange={(e) => {
                      const v = e.target.value
                      setDndEndDraft(v)
                      commitDndRange(dndStartDraft, v)
                    }}
                  />
                </div>
                {dndSame && (
                  <div className="sub" style={{ width: '100%', color: 'var(--amber-text)', marginTop: 4 }}>
                    {L('开始和结束时间相同，免打扰暂不生效，请把其中一个时间调开', 'Start and end are identical — adjust one of them for quiet hours to take effect')}
                  </div>
                )}
              </div>
            )}

            <div className="gr set-gr">
              <span className="set-row-ico sq"><Icon name="mail" size={16} /></span>
              <div className="grow">
                <div className="lbl">{L('正在看邮箱时不弹窗', 'Mute while window is active')}</div>
                <div className="sub">{L('Kojoo Mail 主窗口正显示且处于焦点时，不再额外弹出系统通知', 'Suppress desktop popups while you are actively looking at Kojoo Mail')}</div>
              </div>
              <Switch label={L('正在看邮箱时不弹窗', 'Mute while window is active')} on={suppressFg} onChange={(v) => void saveNotify({ notifySuppressForeground: v })} />
            </div>
          </div>
        </section>
      )}

      {/* 分账号通知策略 */}
      {s.accounts.length > 0 && (
        <section>
          <h2 className="gh">{L('分账号通知策略', 'Per-account alerts')}</h2>
          <div className="group sq">
            {st.notify === 'none' && (
              <div className="gr set-gr">
                <span className="set-row-ico sq"><Icon name="ban" size={15} /></span>
                <div className="sub grow">{L('全局提醒已设为「全部关闭」，所有账号当前均静默不弹窗；重新开启全局提醒后，以下分账号策略自动恢复生效。', 'Global notifications are set to Off, so all accounts stay silent. Your per-account choices below will resume once global alerts are turned back on.')}</div>
              </div>
            )}
            {s.accounts.map((a) => (
              <div className="gr set-gr" key={a.id} style={st.notify === 'none' ? { opacity: 0.55 } : undefined}>
                <span className="dot" style={{ background: a.color }} />
                <div className="grow">
                  <div className="lbl truncate">{accountLabel(a)}</div>
                  {a.label && <div className="sub truncate">{a.email}</div>}
                </div>
                <select
                  className="field"
                  style={{ width: 'auto', minWidth: 120, height: 28, fontSize: 12.5 }}
                  disabled={st.notify === 'none'}
                  aria-label={L(`${a.email} 通知策略`, `Notifications for ${a.email}`)}
                  value={a.notifyMode ?? 'inherit'}
                  onChange={async (e) => {
                    const mode = e.target.value as NotifyAccountMode
                    try {
                      await api.updateAccount(a.id, { notifyMode: mode })
                      await s.refreshMeta()
                    } catch (err) {
                      s.toast(errText(err), { kind: 'err' })
                    }
                  }}
                >
                  {ACCOUNT_MODE_OPTS.map(([val, lbl]) => <option key={val} value={val}>{lbl}</option>)}
                </select>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 待跟进规则（GitHub #30） */}
      <section>
        <h2 className="gh">{L('待跟进提醒', 'Follow-up reminders')}</h2>
        <div className="group sq">
          <div className="gr set-gr">
            <span className="set-row-ico sq"><Icon name="wait" size={16} /></span>
            <div className="grow">
              <div className="lbl">{L('发出几天未回提醒', 'Remind after no reply')}</div>
              <div className="sub">{L('已发送邮件超过设定天数对方未回时列入「待跟进」（1–30 天），也可对单封邮件单独设时间', 'Sent emails with no reply after this many days appear in Follow up (1–30 days), or schedule per email')}</div>
            </div>
            <div className="row" style={{ gap: 6, flex: 'none' }}>
              <input
                type="number"
                className="field inset num"
                style={{ width: 68, textAlign: 'right' }}
                min={1}
                max={30}
                value={fDays}
                onChange={(e) => setFDays(e.target.value)}
                onBlur={commitDays}
                onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                aria-label={L('待跟进天数', 'Follow-up days')}
              />
              <span style={{ fontSize: 12.5, color: 'var(--sec)' }}>{L('天', 'days')}</span>
            </div>
          </div>
          <div className="gr set-gr">
            <span className="set-row-ico sq"><Icon name="forward" size={16} /></span>
            <div className="grow">
              <div className="lbl">{L('自动排除转发邮件', 'Skip forwarded emails')}</div>
              <div className="sub">{L('跳过主题以 Fw: / Fwd: / 转发: 开头的邮件', 'Skip subjects starting with Fw:, Fwd:, or 转发:')}</div>
            </div>
            <Switch label={L('自动排除转发邮件', 'Skip forwarded emails')} on={st.followupSkipForward ?? true} onChange={(v) => s.saveSettings({ followupSkipForward: v })} />
          </div>
          <div style={{ padding: '12px 16px 14px', borderTop: '.5px solid var(--line-2)' }}>
            <div className="lbl">{L('忽略的收件人或域名', 'Ignored recipients or domains')}</div>
            <div className="sub" style={{ marginTop: 2, marginBottom: 8 }}>{L('每行一个，支持完整邮箱（hr@example.com）或域名（@company.com）；仅当全部收件人命中时跳过', 'One per line — email (hr@example.com) or domain (@company.com); skipped only when every recipient matches')}</div>
            <textarea
              className="field mono"
              rows={3}
              style={{ height: 'auto', padding: '8px 12px', resize: 'vertical', lineHeight: 1.5, width: '100%', fontSize: 12.5 }}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              placeholder={'@company.com\nhr@example.com'}
              aria-label={L('忽略的收件人或域名', 'Ignored recipients or domains')}
              value={fIgnore}
              onChange={(e) => setFIgnore(e.target.value)}
              onBlur={commitIgnore}
            />
          </div>
        </div>
      </section>
    </>
  )
}
