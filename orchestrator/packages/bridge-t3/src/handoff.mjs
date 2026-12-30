import { attemptKey, check, delegation, equal, id, integer, key, origin, pick, validTime } from './protocol.mjs'
import { preparePage } from './pages.mjs'

const effects = {
  delegate_task: 'DISPATCH', t3_thread_read: 'READ', t3_thread_send: 'SEND', task_cancel: 'CANCEL',
}

export function effectFor(tool, r) {
  if (tool === 'schedule_task') return r.enabled === false ? 'PAUSE' : 'SCHEDULE'
  return effects[tool]
}

function verifyIntent(r, intent, kind, view, now, open) {
  check(intent?.effectKind === kind && equal(origin(r), origin(intent))
    && r.cycleId === intent.cycleId && r.deadline === intent.deadline
    && [intent.cycleId, intent.actionId, intent.clientRequestId, intent.holderId,
      intent.permitRef, intent.authorizationRef].every(id)
    && integer(intent.revision) && integer(intent.fence), 'AUTHORIZATION')
  // 每页读取的已提交请求包括外层资格和两个游标。版本只比原意图，不拿当前版本回填。
  check(equal(view.committedRequest, r) && view.unused === true && view.budgetAllowed === true, 'AUTHORIZATION')
  const lease = view.lease
  check(lease?.ownerThreadId === intent.holderId && lease.fence === intent.fence
    && validTime(lease.expiresAt) && Date.parse(lease.expiresAt) > now, 'STATE')
  if (open || kind === 'CANCEL' || kind === 'PAUSE') check(view.protective === true, 'AUTHORIZATION')
}

function continuation(r, view) {
  const previous = view.task
  check(r.completed === true && r.retired === false && r.writable === true && r.pendingTasks === 0
    && view.remainingWork === true && view.retired === false && previous?.status === 'completed'
    && previous.writable === true && previous.pendingRequestIds?.length === 0 && id(previous.clientRequestId)
    && previous.clientRequestId !== r.clientRequestId && r.threadId === previous.childThreadId
    && r.sessionRef === previous.sessionRef && r.previousRunId === previous.runId
    && r.previousTaskId === previous.taskId && r.mode === 'auto' && r.freshContext === false
    && ['retest', 'correction'].includes(r.reason)
    && [r.threadId, r.sessionRef, r.previousRunId, r.previousTaskId, r.message].every(id), 'CONTINUATION')
  return pick(r, ['threadId', 'message', 'mode', 'freshContext', 'clientRequestId'])
}

function cancel(r, view) {
  check(r.localPermitRevoked === true && view.localPermitRevoked === true
    && ['queued', 'running'].includes(view.task?.status) && id(r.taskId) && id(r.taskClientRequestId)
    && r.taskClientRequestId !== r.clientRequestId && r.taskId === view.task.taskId
    && r.taskClientRequestId === view.task.clientRequestId, 'AUTHORIZATION')
  return { taskId: r.taskId }
}

export function prepare(op, view, state, now) {
  const { request: r, tool } = op
  const kind = effectFor(tool, r)
  const intent = kind === 'READ' ? r.readIntent : r
  const open = state.tripped.has(r.projectId) || view.open
  check(typeof view.open === 'boolean' && view.allowed === true, 'AUTHORIZATION')
  const claimedList = tool === 't3_thread_list' && r.reason !== 'initialize'
  const verifyPause = tool === 'list_scheduled_tasks' && r.reason === 'verify_pause'
  check(!open || ['PAUSE', 'CANCEL', 'READ'].includes(kind) || claimedList || verifyPause, 'POLICY')
  if (kind || tool === 't3_thread_list') {
    check(validTime(r.deadline) && Date.parse(r.deadline) > now, 'TIMEOUT')
  }
  if (kind) {
    verifyIntent(r, intent, kind, view, now, open)
    check(!state.used.has(key(r.projectId, intent.permitRef)), 'AUTHORIZATION')
  }
  if (kind && !['PAUSE', 'SCHEDULE'].includes(kind) || claimedList) {
    check(id(r.laneId) && id(r.attemptId) && view.laneId === r.laneId && view.attemptId === r.attemptId, 'STATE')
  }
  if (kind === 'DISPATCH' || kind === 'SEND') {
    check(id(view.turnId) && !state.yielded.has(key(r.projectId, r.parentThreadId, view.turnId)), 'POLICY')
    check(!view.dispatchBlocked && !state.stopped.has(key(r.projectId, r.cycleId)), 'POLICY')
    if (kind === 'DISPATCH') check(!state.dispatched.has(attemptKey(r)), 'DISPATCH')
    return { turnId: view.turnId, args: kind === 'DISPATCH'
      ? delegation(r, state.catalog(r), view) : continuation(r, view) }
  }
  if (kind === 'CANCEL') {
    check(!state.cancelled.has(key(r.projectId, r.taskId)), 'POLICY')
    return { args: cancel(r, view) }
  }
  if (kind === 'READ' || tool === 't3_thread_list') {
    return preparePage(state.pages, r, view, kind === 'READ')
  }
  if (tool === 'orchestrator_capabilities') {
    check(['initial', 'error', 'user_changed_provider'].includes(r.reason), 'POLICY')
    return { args: {} }
  }
  return state.schedules.prepare(r, view, tool)
}

// 回调只做同步决策。控制端在同一项目事务内核销、登记在途并解锁，然后才允许发出调用。
export function handoff(control, op, state, now) {
  let result
  let checks = 0
  let active = true
  try {
    const status = control.handoff(op, view => {
      check(active && ++checks === 1, 'STATE')
      result = prepare(op, structuredClone(view), state, now())
      return true
    })
    check(status === 'IN_FLIGHT' && checks === 1 && result, 'AUTHORIZATION')
    return result
  } finally {
    active = false
  }
}
