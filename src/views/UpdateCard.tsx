import { useApp } from '../store'
import { api, errText } from '../lib/api'
import { EN, L } from '../lib/i18n'
import { Icon } from '../icons'
import { GITHUB_REPO, openQQGroupSheet } from './Community'

const RELEASES = 'https://github.com/ekoouu/kojoomail/releases'
/** 卡片里最多列几条改动，其余的去发布页看 */
const SHOW = 3

/** 更新说明是用「；」连起来的一句话：拆成一条一条 */
export function splitNotes(notes: string): string[] {
  return notes
    .split(/[；;\n]+/)
    .map((x) => {
      const t = x.trim()
      return t.endsWith('...') ? t : t.replace(/[。.]$/, '')
    })
    .filter(Boolean)
}

/** 右下角的更新卡片：有新版本时出现，不自己消失。「更新并重启」在后台下载、装好自动重启；「以后再说」收起，不影响使用 */
export default function UpdateCard() {
  const u = useApp((s) => s.update)
  const install = useApp((s) => s.installUpdate)
  const later = useApp((s) => s.dismissUpdate)
  const toast = useApp((s) => s.toast)
  const portable = useApp((s) => s.portable)
  if (!u) return null
  const items = splitNotes(u.notes)
  const busy = u.phase === 'downloading' || u.phase === 'installing'
  const pct = u.total > 0 ? Math.min(100, Math.floor((u.done / u.total) * 100)) : 0
  return (
    <aside className="upd" role="region" aria-label={L('有新版本', 'Update available')}>
      <div className="upd-top">
        <span className="upd-tag">{L('有新版本', 'Update available')}</span>
        {!busy && <button className="upd-x" aria-label={L('以后再说', 'Later')} title={L('以后再说', 'Later')} onClick={later}><Icon name="x" size={14} /></button>}
      </div>
      <div className="upd-title"><span className="upd-name">Kojoo Mail</span><span className="upd-ver">{u.version}</span></div>
      {items.length > 0 && (
        <ul className="upd-notes">
          {items.slice(0, SHOW).map((t, i) => <li key={i}>{t}</li>)}
        </ul>
      )}
      <button className="upd-more" onClick={() => api.openUrl(RELEASES).catch((e) => toast(errText(e), { kind: 'err' }))}>
        {items.length > SHOW ? L(`还有 ${items.length - SHOW} 项改动，查看全部`, `${items.length - SHOW} more changes. See all`) : L('查看完整更新说明', 'See full release notes')}
        <Icon name="external" size={12} />
      </button>
      {busy ? (
        <div className="upd-prog" aria-live="polite">
          <div className="upd-bar"><i className={u.phase === 'installing' || !u.total ? 'run' : ''} style={u.phase === 'downloading' && u.total ? { width: `${pct}%` } : undefined} /></div>
          <div className="upd-stat">
            <span>{u.phase === 'installing' ? L('正在安装，马上自动重启…', 'Installing. The app will restart shortly…') : L('正在下载，可以继续用', 'Downloading. Keep working')}</span>
            {u.phase === 'downloading' && u.total > 0 && <span className="upd-pct">{pct}%</span>}
          </div>
        </div>
      ) : (
        <>
          {u.phase === 'error' && <div className="upd-err">{u.error}</div>}
          <div className="upd-foot">
            <button className="btn" onClick={later}>{L('以后再说', 'Later')}</button>
            <button className="btn primary" onClick={() => install(u.version)}>{portable ? L('去下载', 'Get it') : u.phase === 'error' ? L('再试一次', 'Try again') : L('更新并重启', 'Update and restart')}</button>
          </div>
          <div className="upd-comm">
            <span>{L('觉得好用？', 'Enjoying it?')}</span>
            <button type="button" onClick={() => api.openUrl(GITHUB_REPO).catch((e) => toast(errText(e), { kind: 'err' }))}>
              <Icon name="star" size={12} />{L('点颗 Star', 'Star on GitHub')}
            </button>
            {!EN && (
              <>
                <span className="upd-sep">·</span>
                <button type="button" onClick={openQQGroupSheet}>QQ 交流群</button>
              </>
            )}
          </div>
        </>
      )}
    </aside>
  )
}
