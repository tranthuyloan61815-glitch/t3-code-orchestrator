import { createHash } from 'node:crypto'

// 所有时间和编号均由实例持有。模拟目录不能充当真实路由、计量证明。
const managed = { providerInstanceId: 'codex', model: 'gpt-6.3-astra', options: { reasoningEffort: ['ultra'] } }
const defaults = {
  revision: 1, targets: [managed, { providerInstanceId: 'mock', model: 'mock-placeholder', options: {} }],
  permissionCeiling: ['mock'], crossProvider: true, completionNotifications: true,
  routeEvidence: false, meteringEvidence: false,
}
const failures = new Set(['HTTP_400', 'HTTP_403', 'TRANSPORT', 'TIMEOUT', 'DISPATCH', 'CONTINUATION', 'SCHEDULE'])
const blocked = new Set(['gap', 'truncated', 'unknown_origin'])
const success = value => ({ ok: true, value })
const failure = category => ({ ok: false, category, retry: false })
const text = value => typeof value === 'string' && value.trim().length > 0
const positive = n => Number.isSafeInteger(n) && n > 0
const key = (...parts) => JSON.stringify(parts)
const origin = r => key(r.projectId, r.parentThreadId)
const attempt = r => key(r.projectId, r.cycleId, r.laneId, r.attemptId)
const identity = ({ cycleId, actionId, effectKind, clientRequestId, revision, holderId, fence }) =>
  ({ cycleId, actionId, effectKind, clientRequestId, revision, holderId, fence })
const binding = ({ laneId, attemptId, deadline }) => ({ laneId, attemptId, deadline })
const iso = ms => new Date(ms).toISOString()
const timestamp = s => text(s) && /(?:Z|[+-]\d\d:\d\d)$/u.test(s) ? Date.parse(s) : NaN

// 只保留规范摘要以比较重用请求；回放记录不含任务正文、消息正文或许可引用。
function digest(request) {
  const canonical = JSON.stringify(request, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value)
  return createHash('sha256').update(canonical).digest('hex')
}

function validIntent(r, kind) {
  return r.effectKind === kind && [r.projectId, r.parentThreadId, r.cycleId, r.actionId, r.clientRequestId,
    r.holderId, r.permitRef, r.authorizationRef].every(text) && Number.isSafeInteger(r.revision) &&
    r.revision >= 0 && Number.isSafeInteger(r.fence) && r.fence >= 0
}

function supports(target, catalog) {
  return target?.options && catalog.some(t => t.providerInstanceId === target.providerInstanceId &&
    t.model === target.model && Object.entries(target.options).every(([k, v]) => t.options[k]?.includes?.(v)))
}

function canDelegate(r, catalog) {
  if (r.mode !== 'async' || !['shared', 'worktree'].includes(r.isolation) ||
      ![r.task, r.laneId, r.attemptId, r.reservationRef].every(text) || !supports(r.target, catalog)) return false
  if (r.profile === 'general') {
    return r.pirtenGuard?.mode === 'non-pirten' && ['design', 'implementation', 'review'].includes(r.role)
  }
  return r.profile === 'pirten-autopilot-v1' && r.pirtenGuard?.mode === 'enforce' &&
    r.role === 'implementation' && supports(r.target, [managed]) && r.target.options.reasoningEffort === 'ultra'
}

function summary(thread) {
  const { projectId, parentThreadId, task, status, cancel } = thread
  const pendingRequestIds = status === 'running' ? [task.clientRequestId] : []
  if (cancel) pendingRequestIds.push(cancel.clientRequestId)
  return { projectId, parentThreadId, ...task, writable: status === 'completed', status, pendingRequestIds }
}

function itemPage(items, after, limit) {
  const page = items.slice(after + 1, after + 1 + limit)
  const nextPosition = after + page.length
  return { items: page, nextPosition, hasMore: nextPosition + 1 < items.length }
}

// 按指定时区的本地分钟匹配，跳过夏令时缺口；最多跨两个星期，不依赖主机时区。
function nextTime(schedule, now) {
  if (schedule.kind === 'watchdog') {
    const { intervalMs, bindToCurrentThread, freshSession, sendMode } = schedule
    if (!positive(intervalMs) || intervalMs < 60000 || bindToCurrentThread !== true ||
        freshSession !== false || sendMode !== 'queue') return null
    return now + intervalMs
  }
  const { timing, timeZone } = schedule
  if (!text(timeZone) || !text(schedule.blueprintId) || !timing) return null
  let format
  try {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    })
  } catch {
    return null
  }
  if (timing.type === 'interval' && positive(timing.everyMs)) return now + timing.everyMs
  if (timing.type === 'once') return timestamp(timing.runAt)
  if (timing.type !== 'fixed_time' || !Array.isArray(timing.weekdays)) return null
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  const allowed = new Set(timing.weekdays.map(day => days[day]))
  for (let t = (Math.floor(now / 60000) + 1) * 60000; t <= now + 14 * 86400000; t += 60000) {
    const parts = Object.fromEntries(format.formatToParts(t).map(({ type, value }) => [type, value]))
    if (allowed.has(parts.weekday) && parts.hour + ':' + parts.minute === timing.timeOfDay) return t
  }
  return null
}

export function createMockBridge({ startAt = '2026-01-01T00:00:00.000Z', targets = defaults.targets,
  schedulePageSize = 50, beforeSend } = {}) {
  let now = timestamp(startAt)
  if (!Number.isFinite(now) || !positive(schedulePageSize)) throw new RangeError('模拟起始时间或分页大小无效')
  const catalog = structuredClone(targets)
  let sequence = 0
  const id = kind => 'mock-' + kind + '-' + ++sequence
  const subscriptions = new Map()
  const tapes = new Map()
  const faults = new Map()
  const requests = new Map()
  const permits = new Set()
  const attempts = new Map()
  const tasks = new Map()
  const schedules = new Map()
  const cursors = new Map()
  const claims = new Map()
  const claimRefs = new Set()


  function record(scope, entry) {
    if (!tapes.has(scope)) tapes.set(scope, [])
    tapes.get(scope).push(structuredClone({ at: iso(now), ...entry }))
  }

  function publish(scope, fields, delivery = 'once') {
    const event = { ...fields, source: 'mock', occurredAt: iso(now),
      correlationId: fields.actionId, evidenceRef: id('evidence') }
    if (delivery === 'lost') {
      record(scope, { kind: 'lost', event })
      return
    }
    for (let n = 0; n < (delivery === 'duplicate' ? 2 : 1); n++) {
      record(scope, { kind: 'notification', event })
      for (const receiver of [...(subscriptions.get(scope) ?? [])]) receiver(structuredClone(event))
    }
  }

  function append(thread, kind, messageId = null) {
    const message = kind === 'agent' || kind === 'assistant'
    const itemId = id('item')
    const item = { kind, itemId, runId: thread.task.runId, messageId: message ? itemId : messageId,
      evidenceRef: id('evidence') }
    thread[message ? 'messages' : 'activity'].push(item)
    return item.messageId
  }

  function start(r, fault, thread = {
    projectId: r.projectId, parentThreadId: r.parentThreadId, messages: [], activity: [],
    childThreadId: id('thread'), sessionRef: id('session'),
  }) {
    const task = { clientRequestId: r.clientRequestId, taskId: id('task'), childThreadId: thread.childThreadId,
      sessionRef: thread.sessionRef, runId: id('run') }
    Object.assign(thread, binding(r), { task, intent: identity(r), status: 'running', cancel: null })
    attempts.set(attempt(r), thread)
    tasks.set(task.taskId, thread)
    append(thread, 'delivery', append(thread, 'agent'))
    return success({ ...task, next: fault === 'yield' ? 'yield' : 'continue' })
  }

  // 终态由测试驱动显式送达；取消受理和停止确认是不同动作。
  function complete(taskId, type = 'completed', delivery = 'once') {
    const thread = tasks.get(taskId)
    if (!thread || thread.task.taskId !== taskId || thread.status !== 'running') {
      throw new Error('只能向当前运行中的模拟任务发送通知')
    }
    if (!['once', 'lost', 'duplicate'].includes(delivery) ||
        !['completed', 'failed', 'cancelled', 'write', 'budget', 'blocked'].includes(type)) {
      throw new Error('模拟通知类型或送达方式无效')
    }
    const { task, cancel, intent, laneId, attemptId } = thread
    const fields = { ...task, ...intent, laneId, attemptId, type }
    if (type === 'cancelled' && cancel) {
      Object.assign(fields, cancel, { taskClientRequestId: task.clientRequestId })
    }
    if (['completed', 'failed', 'cancelled'].includes(type)) {
      thread.status = type
      thread.cancel = null
      append(thread, 'terminal', append(thread, 'assistant'))
    } else {
      append(thread, 'tool')
    }
    publish(origin(thread), fields, delivery)
  }

  function dispatch(r, fault) {
    if (!canDelegate(r, catalog)) return failure('POLICY')
    if (attempts.has(attempt(r))) return failure('DISPATCH')
    return start(r, fault)
  }

  function send(r, fault) {
    const thread = attempts.get(attempt(r))
    if (!thread || origin(thread) !== origin(r) || thread.status !== 'completed' ||
        thread.childThreadId !== r.threadId || thread.sessionRef !== r.sessionRef ||
        thread.task.runId !== r.previousRunId || thread.task.taskId !== r.previousTaskId ||
        r.completed !== true || r.writable !== true || r.retired !== false || r.pendingTasks !== 0 ||
        r.mode !== 'auto' || r.freshContext !== false || !['retest', 'correction'].includes(r.reason) ||
        !text(r.message)) return failure('CONTINUATION')
    const result = start(r, fault, thread)
    return success({ ...result.value, delivery: 'started', continuity: 'verified' })
  }

  function cancel(r) {
    const thread = attempts.get(attempt(r))
    if (!thread || origin(thread) !== origin(r) || thread.status !== 'running' || thread.cancel ||
        thread.task.taskId !== r.taskId || thread.task.clientRequestId !== r.taskClientRequestId ||
        r.localPermitRevoked !== true) return failure('STATE')
    thread.cancel = identity(r)
    return success({ taskId: r.taskId, status: 'cancelPending' })
  }

  // 分页令牌只指向首次列举时的有序快照，不能跨项目、父线程或对账资格挪用。
  function page(r, scope, limit, values) {
    let rest = values
    if (r.cursor !== null) {
      const cursor = cursors.get(r.cursor)
      if (cursor?.scope !== scope || cursor.pageNumber !== r.pageNumber) return null
      rest = cursor.rest
    }
    const nextCursor = rest.length > limit ? id('cursor') : null
    if (nextCursor) cursors.set(nextCursor, { scope, pageNumber: r.pageNumber && r.pageNumber + 1,
      rest: rest.slice(limit) })
    return { rows: rest.slice(0, limit), nextCursor }
  }


  function list(r, claim) {
    if (r.includeChildren !== true || (claim && r.cursor !== claim.cursor) ||
        (!claim && (r.cursor === null) !== (r.pageNumber === 1))) return failure('STATE')
    const scope = key(origin(r), r.cycleId, r.deadline, r.pageLimit, claim?.ref)
    const threads = [...attempts.values()].filter(t => origin(t) === origin(r) && t.intent.cycleId === r.cycleId)
    const result = page(r, scope, r.limit, threads.map(summary))
    if (!result) return failure('STATE')
    if (claim) claim.cursor = result.nextCursor
    return success({ threads: result.rows, nextCursor: result.nextCursor })
  }

  function read(r, thread, claim, fault) {
    const intent = r.readIntent
    if (r.pendingRead !== true || origin(intent) !== origin(r) || intent.cycleId !== r.cycleId ||
        intent.deadline !== r.deadline || r.threadId !== thread.childThreadId ||
        r.clientRequestId === intent.clientRequestId) return failure('STATE')
    const m = r.messages?.afterPosition
    const a = r.activity?.afterPosition
    const valid = (n, items) => Number.isSafeInteger(n) && n >= -1 && n < items.length
    if (!valid(m, thread.messages) || !valid(a, thread.activity) ||
        (claim.positions && (m !== claim.positions[0] || a !== claim.positions[1]))) {
      return success({ state: 'blocked', reason: 'gap' })
    }
    if (blocked.has(fault)) return success({ state: 'blocked', reason: fault })
    const messages = itemPage(thread.messages, m, r.limit)
    const activity = itemPage(thread.activity, a, r.limit)
    claim.positions = [messages.nextPosition, activity.nextPosition]
    return success({ state: 'complete', thread: summary(thread), messages, activity })
  }

  // 存储端负责签发和归并；这里模拟远端看到的单次领取与连续扣页，重启不清账。
  function reconcile(r, fault, reading) {
    if (!(timestamp(r.deadline) > now)) return failure('TIMEOUT')
    if (!positive(r.limit) || !positive(r.pageNumber) || !positive(r.pageLimit) ||
        r.pageNumber > r.pageLimit || !text(r.cycleId)) return failure('STATE')
    if (!reading && r.reason === 'initialize') {
      return failures.has(fault) ? failure(fault) : list(r)
    }
    const thread = attempts.get(attempt(r))
    if (!thread || origin(thread) !== origin(r) || thread.deadline !== r.deadline ||
        thread.task.clientRequestId !== r.clientRequestId || !text(r.claimRef) ||
        !(['restart', 'missing_callback', 'orphan_intent'].includes(r.reason) ||
          (reading && r.reason === 'verify_terminal'))) return failure('STATE')
    const claimKey = key(attempt(r), r.deadline)
    const refKey = key(r.projectId, r.claimRef)
    let claim = claims.get(claimKey)
    if (!claim) {
      if (claimRefs.has(refKey) || r.pageNumber !== 1) return failure('STATE')
      claim = { ref: r.claimRef, clientRequestId: r.clientRequestId, limit: r.pageLimit,
        next: 1, cursor: null, positions: null, stopped: false }
      claims.set(claimKey, claim)
      claimRefs.add(refKey)
    }
    if (claim.ref !== r.claimRef || claim.clientRequestId !== r.clientRequestId ||
        claim.limit !== r.pageLimit || claim.next !== r.pageNumber || claim.stopped) return failure('STATE')
    claim.next++
    const result = failures.has(fault) ? failure(fault) :
      reading ? read(r, thread, claim, fault) : list(r, claim)
    if (!result.ok || result.value.state === 'blocked') claim.stopped = true
    return result
  }

  function scheduleEvent(entry, action) {
    publish(entry.scope, { ...action, type: 'schedule', scheduledTaskId: entry.value.scheduledTaskId })
  }

  function confirmPause(scheduledTaskId) {
    const entry = schedules.get(scheduledTaskId)
    if (!entry?.pause || !entry.value.enabled) throw new Error('计划没有待确认的暂停操作')
    entry.value = { ...entry.value, enabled: false, nextRunAt: null }
    scheduleEvent(entry, entry.pause)
  }

  function schedule(r, fault) {
    const scope = origin(r)
    if (r.effectKind === 'PAUSE') {
      const entry = schedules.get(r.scheduledTaskId)
      if (!entry || entry.scope !== scope || entry.intent.cycleId !== r.cycleId || entry.pause ||
          entry.value.kind !== r.kind || !entry.value.enabled || r.enabled !== false ||
          r.dispatchBlocked !== true) return failure('SCHEDULE')
      entry.pause = identity(r)
      if (fault !== 'pausePending') confirmPause(r.scheduledTaskId)
      return success({ state: fault === 'pausePending' ? 'pausePending' : 'paused', scheduledTaskId: r.scheduledTaskId })
    }
    if (r.enabled !== true || !['watchdog', 'trigger'].includes(r.kind)) return failure('SCHEDULE')
    if (r.kind === 'watchdog' && [...schedules.values()].some(e =>
      e.scope === scope && e.value.enabled && e.value.kind === 'watchdog')) return failure('SCHEDULE')
    const config = r.kind === 'watchdog'
      ? { kind: r.kind, intervalMs: r.intervalMs ?? 900000, bindToCurrentThread: r.bindToCurrentThread,
          freshSession: r.freshSession, sendMode: r.sendMode }
      : { kind: r.kind, blueprintId: r.blueprintId, blueprintRevision: r.blueprintRevision,
          timeZone: r.timeZone, timing: structuredClone(r.timing) }
    const time = nextTime(config, now)
    if (!Number.isFinite(time) || time <= now || !Number.isFinite(new Date(time).getTime())) return failure('SCHEDULE')
    const value = { ...config, scheduledTaskId: id('schedule'), threadId: r.parentThreadId,
      enabled: true, nextRunAt: iso(time) }
    schedules.set(value.scheduledTaskId, { scope, value, intent: identity(r), pause: null })
    return success({ state: 'registered', schedule: value })
  }


  function listSchedules(r) {
    const entries = [...schedules.values()].filter(e => e.scope === origin(r))
    let selected = entries
    if (r.reason === 'verify_pause') {
      selected = entries.filter(e => e.value.scheduledTaskId === r.scheduledTaskId && e.pause &&
        r.pause && digest(e.pause) === digest(identity(r.pause)))
      if (selected.length !== 1) return failure('SCHEDULE')
    } else if (r.reason !== 'initialize') return failure('SCHEDULE')
    const result = page(r, key(origin(r), r.reason, r.scheduledTaskId), schedulePageSize, selected.map(e => e.value))
    return result ? success({ schedules: result.rows, nextCursor: result.nextCursor }) : failure('STATE')
  }

  // 一次推进内，每个已到期的计划只排队唤醒一次；不读取线程，不启动后台定时器。
  function advance(ms) {
    if (!Number.isSafeInteger(ms) || ms < 0 || !Number.isFinite(new Date(now + ms).getTime())) {
      throw new RangeError('模拟时间只能向前推进有效的毫秒数')
    }
    now += ms
    const due = [...schedules.values()].filter(e => e.value.enabled && timestamp(e.value.nextRunAt) <= now)
      .sort((a, b) => timestamp(a.value.nextRunAt) - timestamp(b.value.nextRunAt))
    for (const entry of due) {
      const { value } = entry
      if (!value.enabled) continue
      const interval = value.intervalMs ?? value.timing.everyMs
      const next = interval ? now + interval - (now - timestamp(value.nextRunAt)) % interval : nextTime(value, now)
      entry.value = { ...value, enabled: next > now, nextRunAt: next > now ? iso(next) : null }
      scheduleEvent(entry, entry.intent)
    }
    return iso(now)
  }

  const handlers = {
    orchestrator_capabilities: r => ['initial', 'error', 'user_changed_provider'].includes(r.reason)
      ? success({ ...defaults, tools: Object.keys(handlers), targets: catalog }) : failure('POLICY'),
    delegate_task: dispatch,
    t3_thread_list: (r, fault) => reconcile(r, fault, false),
    t3_thread_read: (r, fault) => reconcile(r, fault, true),
    t3_thread_send: send,
    task_cancel: cancel,
    schedule_task: schedule,
    list_scheduled_tasks: listSchedules,
  }
  const effects = { delegate_task: 'DISPATCH', t3_thread_send: 'SEND', t3_thread_read: 'READ',
    task_cancel: 'CANCEL', schedule_task: 'SCHEDULE' }

  function injectOnce(tool, fault) {
    const allowed = failures.has(fault) || (tool === 't3_thread_read' && blocked.has(fault)) ||
      (fault === 'yield' && ['delegate_task', 't3_thread_send'].includes(tool)) ||
      (tool === 'schedule_task' && fault === 'pausePending')
    if (!Object.hasOwn(handlers, tool) || !allowed) throw new Error('不支持该工具或模拟故障类型')
    if (!faults.has(tool)) faults.set(tool, [])
    faults.get(tool).push(fault)
  }

  function execute(tool, r, intent) {
    if (!text(r.projectId) || !text(r.parentThreadId)) return failure('SCOPE')
    const reading = tool === 't3_thread_read'
    const kind = tool === 'schedule_task' && r.effectKind === 'PAUSE' ? 'PAUSE' : effects[tool]
    let requestKey, hash
    if (kind) {
      if (!intent || !validIntent(intent, kind) || origin(intent) !== origin(r)) return failure('POLICY')
      requestKey = key(intent.projectId, intent.clientRequestId)
      hash = digest(r)
      const previous = requests.get(requestKey)
      if (previous) return !reading && previous.hash === hash ? previous.result : failure('STATE')
      if (!(timestamp(intent.deadline) > now)) return failure('TIMEOUT')
      const permit = key(intent.projectId, intent.permitRef)
      if (permits.has(permit)) return failure('POLICY')
      // 租约、预算和熔断由调用侧掌握；可注入同步复核，交接点到消费之间不让出执行权。
      if (beforeSend && beforeSend(tool, structuredClone(r)) !== true) return failure('POLICY')
      permits.add(permit)
    }
    const fault = faults.get(tool)?.shift()
    const result = failures.has(fault) && !reading && tool !== 't3_thread_list'
      ? failure(fault) : handlers[tool](r, fault)
    if (kind) requests.set(requestKey, { hash, result })
    return result
  }

  async function invoke(tool, r) {
    const intent = tool === 't3_thread_read' ? r.readIntent : effects[tool] ? r : undefined
    const reply = { source: 'mock', ...(intent && identity(intent)), ...execute(tool, r, intent) }
    record(origin(r), { kind: 'reply', tool, reply })
    return structuredClone(reply)
  }

  function subscribe(scope, receive) {
    const k = origin(scope)
    if (!subscriptions.has(k)) subscriptions.set(k, new Set())
    const receivers = subscriptions.get(k)
    receivers.add(receive)
    return () => receivers.delete(receive)
  }

  function restart() {
    subscriptions.clear()
    for (const scope of tapes.keys()) record(scope, { kind: 'restart' })
  }

  // 回放与实时订阅完全隔离；只输出记录副本，绝不重新执行派发、取消或计划动作。
  function replay(scope, visit) {
    const history = structuredClone(tapes.get(origin(scope)) ?? [])
    if (visit) history.forEach(entry => visit(entry))
    return history
  }

  const methods = Object.fromEntries(Object.keys(handlers).map(tool => [tool, r => invoke(tool, r)]))
  return Object.freeze({ source: 'mock', ...methods, subscribe, complete, advance, restart, replay, injectOnce, confirmPause })
}

export default createMockBridge
