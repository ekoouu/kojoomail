import { api, errText, type Todo } from './api'
import { ask, askChoice } from './ask'
import { L } from './i18n'

/** 计算主任务的完整子任务统计（结合后端 childTotal/childDone，避免筛选或读信页隐藏部分子任务时误判） */
export function todoParentStats(t: Todo, visibleKids: Todo[] = []) {
  const total = Math.max(t.childTotal ?? 0, visibleKids.length)
  const done = Math.max(t.childDone ?? 0, visibleKids.filter((k) => k.done).length)
  const hidden = Math.max(0, total - visibleKids.length)
  const visibleOpen = visibleKids.filter((k) => !k.done).length
  const totalOpen = Math.max(0, total - done)
  const hiddenOpen = Math.max(0, totalOpen - visibleOpen)
  return { kids: visibleKids, total, done, hidden, totalOpen, hiddenOpen }
}

/** 勾选或重新打开待办：主任务涉及隐藏未完成子任务、或全部已完成子任务将一并重新打开时，先明确确认 */
export async function toggleTodoDone(
  t: Todo,
  nextDone: boolean,
  opts?: { visibleKids?: Todo[]; onError?: (msg: string) => void },
): Promise<boolean> {
  const stats = todoParentStats(t, opts?.visibleKids ?? [])
  try {
    if (stats.total > 0) {
      const impact = await api.todoImpact(t.id)
      const visOpen = (opts?.visibleKids ?? []).filter((k) => !k.done).length
      const hiddenOpen = Math.max(0, impact.open - visOpen)
      if (nextDone && hiddenOpen > 0) {
        const ok = await ask(L(
          `这个主任务还有 ${hiddenOpen} 个未完成的子任务不在当前列表里，勾选完成会一并把全部 ${impact.total} 个子任务标为已完成。继续吗？`,
          `This parent task has ${hiddenOpen} more open ${hiddenOpen === 1 ? 'subtask' : 'subtasks'} not shown here. Marking it done will complete all ${impact.total} subtasks. Continue?`,
        ), { title: L('完成主任务及全部子任务？', 'Complete parent and all subtasks?'), ok: L('全部完成', 'Complete all') })
        if (!ok) return false
      } else if (!nextDone && impact.total > 0 && impact.open === 0) {
        const ok = await ask(L(
          `重新打开这个主任务会一并把底下的 ${impact.total} 个已完成子任务恢复为未完成。继续吗？`,
          `Reopening this parent task will also reopen all ${impact.total} completed ${impact.total === 1 ? 'subtask' : 'subtasks'} underneath. Continue?`,
        ), { title: L('重新打开主任务？', 'Reopen parent task?'), ok: L('一起重新打开', 'Reopen all') })
        if (!ok) return false
      }
    }
    await api.todoSet(t.id, { done: nextDone })
    return true
  } catch (e) {
    opts?.onError?.(errText(e))
    return false
  }
}

/** 修改待办截止时间：若主任务底下还有未完成子任务，让用户明确选「仅改主任务」还是「一并改所有未完成子任务」（默认绝不静默覆盖子任务日期） */
export async function changeTodoDue(
  t: Todo,
  due: number | null,
  opts?: { visibleKids?: Todo[]; onError?: (msg: string) => void },
): Promise<boolean> {
  const stats = todoParentStats(t, opts?.visibleKids ?? [])
  try {
    let dueScope: 'self' | 'all_open_children' = 'self'
    if (stats.total > 0) {
      const impact = await api.todoImpact(t.id)
      if (impact.open > 0) {
        const actionDesc = due === null
          ? L('清除这个主任务的截止时间', 'clearing the due date on this parent task')
          : L('修改这个主任务的截止时间', 'changing the due date on this parent task')
        const subHint = impact.openWithDue > 0
          ? L(`其中 ${impact.openWithDue} 个已经设了各自的截止日期。`, `${impact.openWithDue} of them already have their own due dates.`)
          : L('你可以只改主任务，或一并套用到所有未完成子任务。', 'You can update just the parent task, or apply it to all open subtasks too.')
        const choice = await askChoice(
          L(
            `底下还有 ${impact.open} 个未完成的子任务，${subHint}\n\n请问${actionDesc}时要怎么处理子任务？`,
            `There ${impact.open === 1 ? 'is' : 'are'} ${impact.open} open ${impact.open === 1 ? 'subtask' : 'subtasks'} underneath. ${subHint}\n\nHow should subtasks be handled when ${actionDesc}?`,
          ),
          {
            title: due === null ? L('清除截止时间', 'Clear due date') : L('修改截止时间', 'Update due date'),
            ok: L('仅改主任务', 'Parent only'),
            alt: L(`一并改 ${impact.open} 个子任务`, `Update ${impact.open} subtasks too`),
            cancel: L('取消', 'Cancel'),
            tone: 'default',
            icon: 'info',
          },
        )
        if (choice === 'cancel') return false
        dueScope = choice === 'alt' ? 'all_open_children' : 'self'
      }
    }
    await api.todoSet(t.id, { due, dueScope })
    return true
  } catch (e) {
    opts?.onError?.(errText(e))
    return false
  }
}

/** 删除待办：若是主任务，先查真实子任务数量并明确确认 */
export async function deleteTodoWithConfirm(
  t: Todo,
  opts?: { visibleKids?: Todo[]; onError?: (msg: string) => void },
): Promise<boolean> {
  const stats = todoParentStats(t, opts?.visibleKids ?? [])
  try {
    if (stats.total > 0) {
      const impact = await api.todoImpact(t.id)
      const hidden = Math.max(0, impact.total - (opts?.visibleKids?.length ?? 0))
      const msg = hidden > 0
        ? L(
          `删除这个主任务会连同底下的全部 ${impact.total} 个子任务一起永久删除（其中 ${hidden} 个不在当前筛选视图中），删后找不回来。继续吗？`,
          `Deleting this parent task will permanently delete all ${impact.total} subtasks (${hidden} hidden by the current filter). This can't be undone. Continue?`,
        )
        : L(
          `删除这个主任务会连同底下的全部 ${impact.total} 个子任务一起永久删除，删后找不回来。继续吗？`,
          `Deleting this parent task will permanently delete its ${impact.total} ${impact.total === 1 ? 'subtask' : 'subtasks'} as well. This can't be undone. Continue?`,
        )
      if (!await ask(msg, { tone: 'danger', ok: L('删除', 'Delete') })) return false
    }
    await api.todoDelete(t.id)
    return true
  } catch (e) {
    opts?.onError?.(errText(e))
    return false
  }
}
