import test from 'node:test'
import assert from 'node:assert/strict'
import { createMockBridge } from '../src/index.mjs'

const sample = 'mock-placeholder'
const scope = { projectId: sample, parentThreadId: sample }
const base = { ...scope, cycleId: sample, deadline: '2026-01-01T02:00:00.000Z' }
const lane = n => ({ laneId: 'lane-' + n, attemptId: 'attempt-' + n })

function intent(effectKind, n) {
  const suffix = effectKind + '-' + n
  return { ...base, effectKind, clientRequestId: 'request-' + suffix, actionId: 'action-' + suffix,
    permitRef: 'permit-' + suffix, authorizationRef: sample, revision: 5, holderId: sample, fence: 2 }
}

function dispatch(n) {
  return { ...intent('DISPATCH', n), ...lane(n), task: sample, mode: 'async', isolation: 'shared',
    profile: 'pirten-autopilot-v1', role: 'implementation', pirtenGuard: { mode: 'enforce' },
    reservationRef: sample, target: { providerInstanceId: 'codex', model: 'gpt-6.3-astra',
      options: { reasoningEffort: 'ultra' } } }
}

function value(reply) {
  assert.equal(reply.source, 'mock')
  assert.equal(reply.ok, true, '预期模拟成功，实际类别：' + reply.category)
  return reply.value
}

function denied(reply, category) {
  assert.equal(reply.source, 'mock')
  assert.equal(reply.ok, false)
  assert.equal(reply.category, category)
  assert.equal(reply.retry, false)
}

const initial = { ...base, reason: 'initialize', includeChildren: true, cursor: null,
  limit: 10, pageNumber: 1, pageLimit: 5 }
const claim = { ...base, ...lane(1), reason: 'restart', claimRef: sample,
  clientRequestId: dispatch(1).clientRequestId, pageLimit: 5, limit: 1, pageNumber: 1 }

function read(task, pageNumber, messages = -1, activity = -1) {
  return { ...claim, threadId: task.childThreadId, pageNumber, pendingRead: true,
    readIntent: intent('READ', pageNumber), messages: { afterPosition: messages }, activity: { afterPosition: activity } }
}

test('能力发现与通用派发：目录隔离，未提供真实计量或路由证明，可交回控制权', async () => {
  const b = createMockBridge()
  const discover = async reason => value(await b.orchestrator_capabilities({ ...scope, reason }))
  const caps = await discover('initial')
  assert.equal(caps.tools.length, 8)
  assert.ok(caps.tools.every(name => typeof b[name] === 'function'))
  assert.equal(caps.completionNotifications, true)
  assert.equal(caps.routeEvidence, false)
  assert.equal(caps.meteringEvidence, false)
  caps.targets.length = 0
  assert.equal((await discover('user_changed_provider')).targets.length, 2)
  const bad = dispatch(1)
  bad.target.options.reasoningEffort = 'low'
  denied(await b.delegate_task(bad), 'POLICY')
  b.injectOnce('delegate_task', 'yield')
  const task = value(await b.delegate_task({ ...dispatch(2), profile: 'general', role: 'review',
    pirtenGuard: { mode: 'non-pirten' }, target: { providerInstanceId: 'mock', model: sample, options: {} } }))
  assert.equal(task.next, 'yield')
})

test('四路按 3、1、4、2 完成，重复回调身份不变，重跑与回放完全一致', async () => {
  async function run() {
    const b = createMockBridge()
    const events = []
    const other = { ...scope, parentThreadId: 'mock-other' }
    b.subscribe(other, () => assert.fail('通知越过了父线程'))
    b.subscribe(scope, event => { event.laneId = 'mock-other' })
    const off = b.subscribe(scope, event => events.push(event))
    const tasks = await Promise.all([1, 2, 3, 4].map(n => b.delegate_task(dispatch(n)).then(value)))
    for (const n of [3, 1, 4, 2]) b.complete(tasks[n - 1].taskId, 'completed', n === 4 ? 'duplicate' : 'once')
    assert.deepEqual(events.map(e => e.laneId), [3, 1, 4, 4, 2].map(n => lane(n).laneId))
    assert.deepEqual(events[2], events[3])
    for (const event of events) {
      const task = tasks.find(t => t.taskId === event.taskId)
      assert.equal(event.runId, task.runId)
      assert.equal(event.clientRequestId, task.clientRequestId)
      assert.equal(event.source, 'mock')
      assert.equal(event.correlationId, event.actionId)
      assert.equal(event.fence, 2)
    }
    const replayed = []
    const tape = b.replay(scope, entry => { if (entry.kind === 'notification') replayed.push(entry.event) })
    assert.deepEqual(replayed, events)
    assert.equal(tape.length, 9)
    assert.deepEqual(b.replay(other), [])
    tape[0].reply.value.runId = null
    assert.equal(b.replay(scope)[0].reply.value.runId, tasks[0].runId)
    off()
    b.complete(value(await b.delegate_task(dispatch(5))).taskId)
    assert.equal(events.length, 5)
    return b.replay(scope)
  }
  assert.deepEqual(await run(), await run())
})

test('交接点一次复核、同请求复用原受理、异内容及跨请求重用许可被拒', async () => {
  const checked = []
  const b = createMockBridge({ beforeSend: (tool, r) => {
    checked.push([tool, r.laneId])
    return r.laneId !== lane(3).laneId
  } })
  const request = dispatch(1)
  const first = await b.delegate_task(request)
  const duplicate = await b.delegate_task(Object.fromEntries(Object.entries(request).reverse()))
  assert.deepEqual(value(duplicate), value(first))
  denied(await b.delegate_task({ ...request, revision: 6 }), 'STATE')
  denied(await b.delegate_task({ ...dispatch(2), permitRef: request.permitRef }), 'POLICY')
  denied(await b.delegate_task(dispatch(3)), 'POLICY')
  assert.deepEqual(checked, [['delegate_task', lane(1).laneId], ['delegate_task', lane(3).laneId]])
  assert.equal(value(await b.t3_thread_list(initial)).threads.length, 1)
})


test('一次性 400、403、传输失败和超时：无自动重试，原失败回执可逐条重放', async () => {
  const b = createMockBridge()
  const faults = ['HTTP_400', 'HTTP_403', 'TRANSPORT', 'TIMEOUT']
  for (const [i, fault] of faults.entries()) {
    b.injectOnce('delegate_task', fault)
    const reply = await b.delegate_task(dispatch(i))
    denied(reply, fault)
    assert.equal(reply.actionId, dispatch(i).actionId)
    assert.equal(reply.clientRequestId, dispatch(i).clientRequestId)
  }
  assert.deepEqual(b.replay(scope).map(e => e.reply.category), faults)
  assert.deepEqual(value(await b.t3_thread_list(initial)).threads, [])
  value(await b.delegate_task(dispatch(5)))
  assert.equal(b.replay(scope).length, faults.length + 2)
})

test('重启失联后保留远端终态，原订阅清除，后续可按原资格对账', async () => {
  const b = createMockBridge()
  const events = []
  b.subscribe(scope, e => events.push(e))
  const first = value(await b.delegate_task(dispatch(1)))
  const second = value(await b.delegate_task(dispatch(2)))
  b.restart()
  b.complete(first.taskId)
  b.subscribe(scope, e => events.push(e))
  b.complete(second.taskId, 'failed', 'lost')
  assert.deepEqual(events, [])
  assert.deepEqual(b.replay(scope).map(e => e.kind), ['reply', 'reply', 'restart', 'notification', 'lost'])
  const page = value(await b.t3_thread_list({ ...initial, ...claim, limit: 2 }))
  assert.deepEqual(page.threads.map(t => t.status), ['completed', 'failed'])
  assert.equal(page.threads[0].taskId, first.taskId)
  assert.equal(page.threads[1].writable, false)
})

test('列表游标按父线程隔离，初始化不占用对账资格；列表与双游标读取共用连续页号', async () => {
  const b = createMockBridge()
  const task = value(await b.delegate_task(dispatch(1)))
  value(await b.delegate_task(dispatch(2)))
  b.complete(task.taskId, 'budget')
  b.complete(task.taskId, 'write')
  b.complete(task.taskId)
  const page = value(await b.t3_thread_list({ ...initial, limit: 1 }))
  assert.ok(page.nextCursor)
  const after = { ...initial, cursor: page.nextCursor, pageNumber: 2 }
  denied(await b.t3_thread_list({ ...after, parentThreadId: 'mock-other' }), 'STATE')
  const second = value(await b.t3_thread_list(after))
  assert.equal(second.threads.length, 1)
  assert.equal(second.nextCursor, null)
  assert.notEqual(second.threads[0].taskId, task.taskId)
  const list = { ...initial, ...claim, limit: 2 }
  value(await b.t3_thread_list(list))
  b.restart()
  denied(await b.t3_thread_list({ ...list, reason: 'missing_callback' }), 'STATE')
  denied(await b.t3_thread_list({ ...list, pageNumber: 2, claimRef: 'mock-other' }), 'STATE')
  const items = []
  let m = -1
  let a = -1
  for (const number of [2, 3, 4, 5]) {
    const request = read(task, number, m, a)
    const reply = await b.t3_thread_read(request)
    const result = value(reply)
    assert.equal(reply.actionId, request.readIntent.actionId)
    assert.equal(reply.clientRequestId, request.readIntent.clientRequestId)
    assert.equal(result.state, 'complete')
    assert.equal(result.thread.clientRequestId, claim.clientRequestId)
    items.push(...result.messages.items, ...result.activity.items)
    m = result.messages.nextPosition
    a = result.activity.nextPosition
    assert.equal(result.messages.hasMore, number < 3)
    assert.equal(result.activity.hasMore, number < 5)
    assert.deepEqual([m, a], [Math.min(1, number - 2), number - 2])
  }
  assert.equal(new Set(items.map(i => i.itemId)).size, 6)
  assert.equal(items[0].kind, 'agent')
  assert.equal(items[1].messageId, items[0].messageId)
  assert.ok(items.every(i => i.runId === task.runId))
  denied(await b.t3_thread_read(read(task, 6, m, a)), 'STATE')
})


for (const fault of ['gap', 'truncated', 'unknown_origin', 'TIMEOUT']) {
  test('对账遇到 ' + fault + ' 时冻结，不可借重启或改变原因继续', async () => {
    const b = createMockBridge()
    const task = value(await b.delegate_task(dispatch(1)))
    b.injectOnce('t3_thread_read', fault)
    const reply = await b.t3_thread_read(read(task, 1))
    if (fault === 'TIMEOUT') denied(reply, fault)
    else assert.deepEqual(value(reply), { state: 'blocked', reason: fault })
    b.restart()
    denied(await b.t3_thread_read({ ...read(task, 2), reason: 'verify_terminal' }), 'STATE')
    denied(await b.t3_thread_list({ ...initial, ...claim }), 'STATE')
  })
}

test('同页并发只能成功一次，游标跳跃不返回半页，原期限等号即失效', async () => {
  const b = createMockBridge()
  const task = value(await b.delegate_task(dispatch(1)))
  const p = read(task, 1)
  const replies = await Promise.all([b.t3_thread_read(p), b.t3_thread_read(p)])
  assert.equal(value(replies[0]).state, 'complete')
  denied(replies[1], 'STATE')
  assert.deepEqual(value(await b.t3_thread_read(read(task, 2, 0, -1))), { state: 'blocked', reason: 'gap' })
  b.advance(7200000)
  denied(await b.t3_thread_list(initial), 'TIMEOUT')
  denied(await b.delegate_task(dispatch(2)), 'TIMEOUT')
})

test('续发须完成且同会话，任务与运行换号；取消受理仅待确认，终态带两个请求号', async () => {
  const b = createMockBridge()
  const events = []
  b.subscribe(scope, e => events.push(e))
  const task = value(await b.delegate_task(dispatch(1)))
  const send = n => ({ ...intent('SEND', n), ...lane(1), threadId: task.childThreadId, sessionRef: task.sessionRef,
    previousRunId: task.runId, previousTaskId: task.taskId, mode: 'auto', freshContext: false, reason: 'correction',
    message: sample, completed: true, writable: true, retired: false, pendingTasks: 0 })
  denied(await b.t3_thread_send(send(1)), 'CONTINUATION')
  b.complete(task.taskId)
  denied(await b.t3_thread_send({ ...send(2), sessionRef: 'mock-other' }), 'CONTINUATION')
  denied(await b.t3_thread_send({ ...send(3), retired: true }), 'CONTINUATION')
  const current = value(await b.t3_thread_send(send(4)))
  assert.notEqual(current.runId, task.runId)
  assert.notEqual(current.taskId, task.taskId)
  assert.equal(current.childThreadId, task.childThreadId)
  assert.equal(current.sessionRef, task.sessionRef)
  assert.equal(current.delivery, 'started')
  assert.equal(current.continuity, 'verified')
  assert.throws(() => b.complete(task.taskId), /当前运行/u)
  const cancel = (t, n) => ({ ...intent('CANCEL', n), ...lane(1), taskId: t.taskId,
    taskClientRequestId: t.clientRequestId, localPermitRevoked: true })
  denied(await b.task_cancel(cancel(task, 1)), 'STATE')
  const request = cancel(current, 2)
  assert.equal(value(await b.task_cancel(request)).status, 'cancelPending')
  denied(await b.task_cancel(cancel(current, 3)), 'STATE')
  assert.equal(events.length, 1)
  const pending = value(await b.t3_thread_list(initial)).threads[0]
  assert.equal(pending.status, 'running')
  assert.deepEqual(pending.pendingRequestIds, [current.clientRequestId, request.clientRequestId])
  b.complete(current.taskId, 'cancelled')
  assert.equal(events[1].effectKind, 'CANCEL')
  assert.equal(events[1].clientRequestId, request.clientRequestId)
  assert.equal(events[1].taskClientRequestId, current.clientRequestId)
  assert.equal(events[1].taskId, current.taskId)
  assert.equal(value(await b.t3_thread_list(initial)).threads[0].status, 'cancelled')
})


const watchdog = { ...intent('SCHEDULE', 1), enabled: true, kind: 'watchdog', intervalMs: 900000,
  bindToCurrentThread: true, freshSession: false, sendMode: 'queue' }
const directory = { ...scope, cursor: null, reason: 'initialize' }

test('看门狗唯一绑定，唤醒不读取线程；以原计划和暂停意图核验未确认状态', async () => {
  const b = createMockBridge()
  const events = []
  b.subscribe(scope, e => events.push(e))
  denied(await b.schedule_task({ ...watchdog, ...intent('SCHEDULE', 2), intervalMs: 59999 }), 'SCHEDULE')
  const registered = value(await b.schedule_task(watchdog))
  assert.equal(registered.state, 'registered')
  const { scheduledTaskId, nextRunAt } = registered.schedule
  assert.equal(nextRunAt, '2026-01-01T00:15:00.000Z')
  denied(await b.schedule_task({ ...watchdog, ...intent('SCHEDULE', 3) }), 'SCHEDULE')
  b.advance(899999)
  assert.deepEqual(events, [])
  b.advance(1)
  assert.equal(events.length, 1)
  assert.equal(events[0].scheduledTaskId, scheduledTaskId)
  assert.ok(b.replay(scope).every(entry => !entry.tool?.startsWith('t3_thread_')))
  const pause = { ...intent('PAUSE', 1), scheduledTaskId, kind: 'watchdog', enabled: false, dispatchBlocked: true }
  b.injectOnce('schedule_task', 'pausePending')
  assert.equal(value(await b.schedule_task(pause)).state, 'pausePending')
  const verify = { ...directory, reason: 'verify_pause', scheduledTaskId, pause }
  denied(await b.list_scheduled_tasks({ ...verify, pause: { ...pause, fence: 3 } }), 'SCHEDULE')
  assert.equal(value(await b.list_scheduled_tasks(verify)).schedules[0].enabled, true)
  b.confirmPause(scheduledTaskId)
  assert.equal(events[1].effectKind, 'PAUSE')
  assert.equal(value(await b.list_scheduled_tasks(verify)).schedules[0].nextRunAt, null)
  b.advance(900000)
  assert.equal(events.length, 2)
})

test('业务计划按明确时区计算，目录可增量翻页，一次计划到点即停', async () => {
  const b = createMockBridge({ schedulePageSize: 1 })
  const trigger = { ...intent('SCHEDULE', 1), kind: 'trigger', enabled: true, blueprintId: sample,
    blueprintRevision: 1, timeZone: 'America/New_York', timing: { type: 'fixed_time', timeOfDay: '19:12', weekdays: [3] } }
  denied(await b.schedule_task({ ...trigger, ...intent('SCHEDULE', 2), timeZone: sample }), 'SCHEDULE')
  const first = value(await b.schedule_task(trigger)).schedule
  assert.equal(first.nextRunAt, '2026-01-01T00:12:00.000Z')
  const second = value(await b.schedule_task({ ...trigger, ...intent('SCHEDULE', 3),
    timing: { type: 'once', runAt: '2026-01-01T00:01:00.000Z' } })).schedule
  b.advance(60000)
  const p = value(await b.list_scheduled_tasks(directory))
  assert.deepEqual(p.schedules, [first])
  assert.ok(p.nextCursor)
  const next = value(await b.list_scheduled_tasks({ ...directory, cursor: p.nextCursor }))
  assert.equal(next.nextCursor, null)
  assert.deepEqual(next.schedules, [{ ...second, enabled: false, nextRunAt: null }])
})
