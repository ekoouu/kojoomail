// 侧栏 / 邮件列表的宽度：用户拖分隔线调的，记在本机（localStorage），双击分隔线恢复默认
export type Pane = 'side' | 'list'

export const LIMITS: Record<Pane, { def: number; min: number; max: number }> = {
  side: { def: 220, min: 180, max: 360 },
  list: { def: 380, min: 300, max: 640 },
}

// 读信区至少留多宽：和改之前最窄窗口（960 - 220 - 380）一样，工具栏放得下。styles.css 里 .side / .list 的 max-width 用的是同样的数
export const READER_MIN = 360
// 拖某一栏时，它的父元素里还要给别的栏留多少：侧栏要给列表最窄 300 + 读信区；列表只给读信区
export const RESERVE: Record<Pane, number> = { side: LIMITS.list.min + READER_MIN, list: READER_MIN }

const KEY: Record<Pane, string> = { side: 'kjm.pane.side', list: 'kjm.pane.list' }
const VAR: Record<Pane, string> = { side: '--side-w', list: '--list-w' }

/** 按上下限取整夹住；room 是此刻窗口里最多能给它多宽（拖动时传，存下的就是看得到的宽度） */
export function clamp(p: Pane, w: number, room = Infinity): number {
  const { min, max } = LIMITS[p]
  return Math.round(Math.max(min, Math.min(max, room, w)))
}

export function applyPane(p: Pane, w: number) {
  document.documentElement.style.setProperty(VAR[p], w + 'px')
}

export function savePane(p: Pane, w: number) {
  try { localStorage.setItem(KEY[p], String(w)) } catch { /* 存不下就只在这次有效 */ }
}

export function resetPane(p: Pane) {
  document.documentElement.style.removeProperty(VAR[p])
  try { localStorage.removeItem(KEY[p]) } catch { /* 存不下就只在这次有效 */ }
}

export function loadPanes() {
  try {
    for (const p of ['side', 'list'] as Pane[]) {
      const v = parseInt(localStorage.getItem(KEY[p]) || '', 10)
      if (Number.isFinite(v)) applyPane(p, clamp(p, v))
    }
  } catch { /* 读不到就用默认宽度 */ }
}

// 模块加载时就生效，免得先按默认宽度闪一下
loadPanes()
