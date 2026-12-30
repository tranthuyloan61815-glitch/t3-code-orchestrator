import { Fault, attemptKey, capabilities, check, checkEcho, dispatchReceipt, equal, freeze, id,
  identity, integer, key, origin, record, scopeKey } from './protocol.mjs'
import { effectFor, handoff } from './handoff.mjs'
import { createSchedules } from './schedules.mjs'
import { createSubscription } from './notifications.mjs'

function failure(error, fallback) {
  if (error instanceof Fault) return error.category
  const status = error?.status ?? error?.statusCode ?? error?.code
  if (status === 400 || status === '400') return 'HTTP_400'
  if (status === 403 || status === '403') return 'HTTP_403'
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return 'TIMEOUT'
  return fallback
}

// MCP 只取结构化块，ACP 接受直接对象。错误文本、调试字段和本地许可均不写入回执。
function unwrap(response, source, fallback) {
  check(record(response), fallback)
  if (response.isError || response.ok === false || response.error || Number(response.status) >= 400) {
    throw new Fault(failure(response.error ?? response, failure(response, fallback)))
  }
  const body = response.structuredContent ?? response
  check(record(body) && (body.source === undefined || body.source === source), 'EVIDENCE')
  if (body.ok === false || body.error) throw new Fault(failure(body.error ?? body, failure(body, fallback)))
  const value = body.ok === true ? body.value : body
  check(record(value), fallback)
  return value
}

async function invoke(call, tool, args, timeout) {
  const controller = new AbortController()
  let timer
  const expiry = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Fault('TIMEOUT'))
      controller.abort()
    }, timeout)
  })
  try {
    return await Promise.race([call(tool, freeze(args), { signal: controller.signal }), expiry])
  } catch (error) {
    throw new Fault(failure(error, 'TRANSPORT'))
  } finally {
    clearTimeout(timer)
  }
}

function slot(tool, r) {
  switch (tool) {
    case 'orchestrator_capabilities': return key('catalog', scopeKey(r))
    case 'delegate_task':
    case 't3_thread_send': return key('turn', scopeKey(r))
    case 't3_thread_list':
    case 't3_thread_read': return key('page', r.reason === 'initialize' ? scopeKey(r) : attemptKey(r))
    case 'list_scheduled_tasks': return key('list', scopeKey(r))
    case 'task_cancel': return key('cancel', r.projectId, r.taskId)
    default: return key('schedule', scopeKey(r), r.scheduledTaskId ?? r.clientRequestId)
  }
}

function parse(tool, raw, r, plan) {
  if (plan.parse) return plan.parse(raw)
  switch (tool) {
    case 'orchestrator_capabilities': return capabilities(raw)
    case 'delegate_task':
    case 't3_thread_send': return dispatchReceipt(raw, r)
    case 'task_cancel':
      check(raw.taskId === r.taskId && raw.accepted !== false && !['failed', 'rejected'].includes(raw.status), 'DISPATCH')
      return { taskId: r.taskId, status: 'cancelPending' }
    default: throw new Fault('STATE')
  }
}

export function createT3Bridge(options) {
  const { source, call, control, now = Date.now, timeoutMs = 30000 } = options
  check(['mcp', 'acp'].includes(source) && typeof call === 'function' && typeof options.subscribe === 'function'
    && ['handoff', 'mergePage', 'trip'].every(name => typeof control?.[name] === 'function')
    && typeof now === 'function' && integer(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2147483647, 'POLICY')

  const catalogs = new Map()
  const actions = new Map()
  const busy = new Set()
  const state = {
    tripped: new Map(), used: new Set(), yielded: new Set(), stopped: new Set(),
    dispatched: new Set(), cancelled: new Set(), pages: new Map(), schedules: createSchedules(),
    catalog: r => catalogs.get(scopeKey(r))?.value,
  }

  function trip(r, category) {
    if (state.tripped.has(r.projectId)) return
    state.tripped.set(r.projectId, category)
    try {
      control.trip(freeze({ ...origin(r), cycleId: r.cycleId ?? null, category, manualResetRequired: true }))
    } catch {
      // 控制端提交失败也保持本实例禁派；不自动复位或重放。
    }
  }

  async function execute(tool, input) {
    let r, action, lock, sent = false
    let context = { source }
    const reject = category => freeze({ ...context, ok: false, category, retry: false })
    try {
      r = freeze(structuredClone(input))
      check(id(r?.projectId) && id(r.parentThreadId), 'SCOPE')
      const kind = effectFor(tool, r)
      const intent = kind === 'READ' ? r.readIntent : r
      const requestKey = kind && key(r.projectId, intent?.clientRequestId)
      const scope = scopeKey(r)
      const discovery = tool === 'orchestrator_capabilities'
      if (kind && intent) context = { ...context, ...identity(intent) }
      if (discovery && r.reason === 'initial' && catalogs.has(scope)) return catalogs.get(scope)
      if (requestKey && actions.has(requestKey)) {
        const prior = actions.get(requestKey)
        if (prior.tool !== tool || !equal(prior.request, r) || kind === 'READ') return reject('STATE')
        return prior.reply ?? reject('STATE')
      }
      const name = slot(tool, r)
      if (busy.has(name)) return reject('STATE')
      lock = name
      busy.add(lock)
      if (discovery) catalogs.delete(scope)
      const op = freeze({ tool, request: r })
      const plan = handoff(control, op, state, now)
      if (kind) {
        state.used.add(key(r.projectId, intent.permitRef))
        action = { tool, request: r }
        actions.set(requestKey, action)
        if (kind === 'DISPATCH') state.dispatched.add(attemptKey(r))
        if (kind === 'CANCEL') state.cancelled.add(key(r.projectId, r.taskId))
        if (kind === 'PAUSE') state.stopped.add(key(r.projectId, r.cycleId))
      }
      plan.start?.()
      const deadline = kind || tool === 't3_thread_list' ? Date.parse(r.deadline) : Infinity
      const remaining = deadline - now()
      check(remaining > 0, 'TIMEOUT')
      sent = true
      const response = await invoke(call, tool, plan.args, Math.min(timeoutMs, remaining))
      check(now() < deadline, 'TIMEOUT')
      const category = kind === 'SEND' ? 'CONTINUATION' : tool.includes('schedule') ? 'SCHEDULE'
        : kind === 'DISPATCH' || kind === 'CANCEL' ? 'DISPATCH' : 'EVIDENCE'
      const raw = unwrap(structuredClone(response), source, category)
      checkEcho(raw, kind ? { ...origin(r), ...identity(intent) } : origin(r))
      const value = freeze(parse(tool, raw, r, plan))
      if (value.state === 'blocked') trip(r, 'HISTORY')
      else if (plan.merged) {
        if (r.reason !== 'initialize') {
          check(control.mergePage({ ...op, value }) === 'MERGED', 'STATE')
        }
        plan.merged()
      }
      if (kind === 'SEND' && value.continuity !== 'verified') trip(r, 'CONTINUATION')
      if (value.next === 'yield') state.yielded.add(key(r.projectId, r.parentThreadId, plan.turnId))
      const reply = freeze({ ...context, ok: true, value })
      if (discovery) catalogs.set(scope, reply)
      if (action) Object.assign(action, { value, reply })
      return reply
    } catch (error) {
      const category = failure(error, 'STATE')
      if (id(r?.projectId) && id(r.parentThreadId) && (sent || !['POLICY', 'STATE'].includes(category))) {
        trip(r, category)
      }
      const reply = reject(category)
      if (action) action.reply = reply
      return reply
    } finally {
      if (lock !== undefined) busy.delete(lock)
    }
  }

  return Object.freeze({
    source,
    orchestrator_capabilities: r => execute('orchestrator_capabilities', r),
    delegate_task: r => execute('delegate_task', r),
    t3_thread_list: r => execute('t3_thread_list', r),
    t3_thread_read: r => execute('t3_thread_read', r),
    t3_thread_send: r => execute('t3_thread_send', r),
    task_cancel: r => execute('task_cancel', r),
    schedule_task: r => execute('schedule_task', r),
    list_scheduled_tasks: r => execute('list_scheduled_tasks', r),
    subscribe: createSubscription(options, actions, trip),
  })
}
