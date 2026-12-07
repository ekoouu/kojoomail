import { open as pickDir } from '@tauri-apps/plugin-dialog'
import { useApp } from '../store'
import { api, errText, on } from './api'
import { L } from './i18n'

let running = false

/** 「导出到本地」：选一个文件夹，把邮件导出成一封一个 .eml 文件（ids 和 folderId 二选一） */
export async function exportMail(target: { ids?: number[]; folderId?: number }) {
  const s = useApp.getState()
  if (running) { s.toast(L('已经有一个导出在进行', 'An export is already running')); return }
  const picked = await pickDir({ directory: true, title: L('选择导出到哪个文件夹', 'Choose where to export') }).catch(() => null)
  const dir = Array.isArray(picked) ? picked[0] : picked
  if (!dir) return
  running = true
  let stopping = false
  const cancel = { label: L('取消', 'Cancel'), run: () => { stopping = true; api.exportCancel().catch(() => {}) } }
  let tid = s.toast(L('正在导出…', 'Exporting…'), { ttl: 600000, action: cancel })
  const off = await on<{ done: number; missing: number; total: number }>('export-progress', ({ done, missing, total }) => {
    const st = useApp.getState()
    st.drop(tid)
    // 点了取消后手上这一批还会做完：只显示进度，不再给取消按钮
    tid = st.toast(L(`正在导出 ${done + missing} / ${total}…`, `Exporting ${done + missing} / ${total}…`), { ttl: 600000, ...(stopping ? {} : { action: cancel }) })
  })
  try {
    const r = await api.exportMail({ ...target, dir })
    const text = r.cancelled
      ? L(`已取消，导出了 ${r.done} 封`, `Cancelled. ${r.done} exported`)
      : r.missing > 0
        ? L(`已导出 ${r.done} 封，有 ${r.missing} 封没取到原文`, `Exported ${r.done}; ${r.missing} could not be downloaded`)
        : L(`已导出 ${r.done} 封`, `Exported ${r.done}`)
    useApp.getState().toast(text, { ttl: 8000 })
  } catch (e) {
    useApp.getState().toast(errText(e), { kind: 'err' })
  } finally {
    off()
    useApp.getState().drop(tid)
    running = false
  }
}
