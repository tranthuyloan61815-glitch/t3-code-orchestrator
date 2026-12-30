import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createT3Bridge } from '../src/index.mjs'

const SCOPE = { projectId: 'proj-1', parentThreadId: 'parent-1' }
const FUTURE_LEASE = '2026-12-31T23:59:59Z'
const DEADLINE = '2026-12-31T12:00:00Z'
const NOW = Date.parse('2026-12-31T00:00:00Z')
const ALL_TOOLS = [
  'orchestrator_capabilities', 'delegate_task', 't3_thread_list', 't3_thread_read',
  't3_thread_send', 'task_cancel', 'schedule_task', 'list_scheduled_tasks',
]

function makeCapabilities(overrides = {}) {
  return {
    revision: 1,
    tools: [...ALL_TOOLS],
    targets: [
      {
        providerInstanceId: 'codex',
        model: 'gpt-6.3-astra',
        options: { reasoningEffort: ['ultra', 'high'] },
      },
      {
        providerInstanceId: 'anthropic',
        model: 'claude-4',
        options: { thinking: [true, false] },
      },
    ],
    permissionCeiling: ['read', 'write', 'delegate'],
    crossProvider: true,
    completionNotifications: true,
    routeEvidence: true,
    meteringEvidence: true,
    ...overrides,
  }
}

function makeIntent(effectKind, reqId, overrides = {}) {
  return {
    ...SCOPE,
    cycleId: 'cycle-1',
    actionId: `act-${reqId}`,
    effectKind,
    clientRequestId: reqId,
    revision: 1,
    holderId: 'parent-1',
    fence: 1,
    permitRef: `permit-${reqId}`,
    authorizationRef: `auth-${reqId}`,
    deadline: DEADLINE,
    ...overrides,
  }
}

function makeDelegation(reqId = 'req-d1', overrides = {}) {
  return {
    ...makeIntent('DISPATCH', reqId),
    laneId: 'lane-1',
    attemptId: 'att-1',
    task: 'implement module',
    mode: 'async',
    isolation: 'worktree',
    reservationRef: 'res-1',
    profile: 'pirten-autopilot-v1',
    role: 'implementation',
    target: {
      providerInstanceId: 'codex',
      model: 'gpt-6.3-astra',
      options: { reasoningEffort: 'ultra' },
    },
    pirtenGuard: { mode: 'enforce' },
    ...overrides,
  }
}

function makeHarness({
  source = 'mcp',
  callImpl,
  viewFor,
  mergePageImpl,
  subscribeImpl,
  resolveImpl,
  now = () => NOW,
  timeoutMs = 5000,
} = {}) {
  const calls = []
  const trips = []
  const merges = []
  const usedPermits = new Set()
  const harness = { calls, trips, merges, usedPermits }
  const control = {
    handoff(op, check) {
      const view = typeof viewFor === 'function' ? viewFor(op, harness) : defaultView(op, harness)
      check(view)
      const kind = op.tool === 'schedule_task'
        ? (op.request.enabled === false ? 'PAUSE' : 'SCHEDULE')
        : ({ delegate_task: 'DISPATCH', t3_thread_read: 'READ', t3_thread_send: 'SEND', task_cancel: 'CANCEL' }[op.tool])
      if (kind) {
        const intent = kind === 'READ' ? op.request.readIntent : op.request
        usedPermits.add(intent.permitRef)
      }
      return 'IN_FLIGHT'
    },
    mergePage(page) {
      merges.push(page)
      return mergePageImpl ? mergePageImpl(page, harness) : 'MERGED'
    },
    trip(incident) {
      trips.push(incident)
    },
    ...(resolveImpl ? { resolve: resolveImpl } : {}),
  }
  const bridge = createT3Bridge({
    source,
    control,
    now,
    timeoutMs,
    async call(tool, args, ctx) {
      calls.push({ tool, args, signal: ctx.signal })
      return callImpl ? callImpl(tool, args, ctx, calls.length) : defaultCall(tool, args, source)
    },
    subscribe: subscribeImpl ?? (() => () => {}),
  })
  return { bridge, control, calls, trips, merges, usedPermits }
}

function defaultView(op, harness) {
  const r = op.request
  const kind = op.tool === 'schedule_task'
    ? (r.enabled === false ? 'PAUSE' : 'SCHEDULE')
    : ({ delegate_task: 'DISPATCH', t3_thread_read: 'READ', t3_thread_send: 'SEND', task_cancel: 'CANCEL' }[op.tool])
  const intent = kind === 'READ' ? r.readIntent : r
  return {
    allowed: true,
    open: harness.trips.length > 0,
    ...(kind ? {
      committedRequest: structuredClone(r),
      unused: !harness.usedPermits.has(intent.permitRef),
      budgetAllowed: true,
      lease: { ownerThreadId: 'parent-1', fence: 1, expiresAt: FUTURE_LEASE },
    } : {}),
    laneId: r.laneId ?? 'lane-1',
    attemptId: r.attemptId ?? 'att-1',
    turnId: 'turn-1',
    dispatchBlocked: harness.trips.length > 0,
    providerInstanceId: 'codex',
    requiredPermissions: ['read', 'write'],
    schedule: null,
  }
}

function mcpOk(value, source = 'mcp') {
  return { structuredContent: { ok: true, source, value } }
}

function defaultCall(tool, _args, source) {
  if (tool === 'orchestrator_capabilities') {
    const val = makeCapabilities()
    return source === 'mcp' ? mcpOk(val, source) : val
  }
  return source === 'mcp' ? mcpOk({}, source) : {}
}

function makeSummary(overrides = {}) {
  return {
    ...SCOPE,
    clientRequestId: 'req-d1',
    taskId: 'task-1',
    childThreadId: 'child-1',
    runId: 'run-1',
    sessionRef: 'sess-1',
    writable: true,
    pendingRequestIds: [],
    status: 'completed',
    ...overrides,
  }
}

test('orchestrator_capabilities 首次发现缓存，错误或换提供商重新发现并过滤工具名', async () => {
  const { bridge, calls } = makeHarness({
    source: 'mcp',
    callImpl: (_tool, _args, _ctx, n) => mcpOk(makeCapabilities({
      revision: n,
      tools: [...ALL_TOOLS, 'unknown_tool'],
    })),
  })

  const first = await bridge.orchestrator_capabilities({ ...SCOPE, reason: 'initial' })
  assert.equal(first.ok, true)
  assert.equal(first.source, 'mcp')
  assert.equal(first.value.revision, 1)
  assert.deepEqual(first.value.tools, ALL_TOOLS)

  const cached = await bridge.orchestrator_capabilities({ ...SCOPE, reason: 'initial' })
  assert.equal(cached.ok, true)
  assert.equal(cached.value.revision, 1)
  assert.equal(calls.length, 1)

  const onError = await bridge.orchestrator_capabilities({ ...SCOPE, reason: 'error' })
  assert.equal(onError.value.revision, 2)
  assert.equal(calls.length, 2)

  const onSwitch = await bridge.orchestrator_capabilities({ ...SCOPE, reason: 'user_changed_provider' })
  assert.equal(onSwitch.value.revision, 3)
  assert.equal(calls.length, 3)
})

test('delegate_task 单次派发、幂等去重、遵循 next yield 结束本轮且禁重派', async () => {
  let turnId = 'turn-1'
  const { bridge, calls, trips } = makeHarness({
    source: 'acp',
    viewFor: (op, h) => ({ ...defaultView(op, h), turnId }),
    callImpl: (tool, args) => {
      if (tool === 'orchestrator_capabilities') return makeCapabilities()
      return {
        status: 'accepted',
        clientRequestId: args.clientRequestId,
        taskId: 'task-1',
        childThreadId: 'child-1',
        runId: 'run-1',
        sessionRef: 'sess-1',
        next: 'please_wait_for_callback',
      }
    },
  })

  await bridge.orchestrator_capabilities({ ...SCOPE, reason: 'initial' })
  const req1 = makeDelegation('req-d1')
  const res1 = await bridge.delegate_task(req1)
  assert.equal(res1.ok, true)
  assert.equal(res1.actionId, 'act-req-d1')
  assert.equal(res1.effectKind, 'DISPATCH')
  assert.equal(res1.value.next, 'yield')
  assert.equal(res1.value.taskId, 'task-1')
  assert.equal(calls.length, 2)

  // 同请求号同内容复用回执，不重发
  const replay = await bridge.delegate_task(req1)
  assert.deepEqual(replay, res1)
  assert.equal(calls.length, 2)

  // 同请求号异内容拒绝
  const conflict = await bridge.delegate_task(makeDelegation('req-d1', { task: 'other task' }))
  assert.equal(conflict.ok, false)
  assert.equal(conflict.category, 'STATE')
  assert.equal(conflict.retry, false)
  assert.equal(calls.length, 2)

  // 本轮已 yield，同 turnId 下另一尝试被策略阻断（不轮询/不继续派发）
  const req2 = makeDelegation('req-d2', { laneId: 'lane-2', attemptId: 'att-2' })
  const blocked = await bridge.delegate_task(req2)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.category, 'POLICY')
  assert.equal(calls.length, 2)

  // 新 turnId 仍禁止同 attempt 重复派发
  turnId = 'turn-2'
  const dupAttempt = await bridge.delegate_task(makeDelegation('req-d3'))
  assert.equal(dupAttempt.ok, false)
  assert.equal(dupAttempt.category, 'DISPATCH')
  assert.equal(trips.length, 1)
  assert.equal(trips[0].category, 'POLICY')
})

test('delegate_task 强制 pirten-autopilot-v1 路由与隔离配置', async () => {
  const { bridge, calls } = makeHarness({
    source: 'acp',
    callImpl: (tool) => tool === 'orchestrator_capabilities' ? makeCapabilities() : {},
  })
  await bridge.orchestrator_capabilities({ ...SCOPE, reason: 'initial' })

  const downgraded = await bridge.delegate_task(makeDelegation('req-bad', {
    target: { providerInstanceId: 'codex', model: 'gpt-6.3-astra', options: { reasoningEffort: 'high' } },
  }))
  assert.equal(downgraded.ok, false)
  assert.equal(downgraded.category, 'POLICY')
  assert.equal(calls.length, 1)
})

test('t3_thread_list 与 t3_thread_read 双游标分页、itemId 去重及阻塞冻结', async () => {
  const task = makeSummary({ status: 'running' })
  const claim = {
    type: 'RECONCILIATION_CLAIM',
    cycleId: 'cycle-1',
    laneId: 'lane-1',
    attemptId: 'att-1',
    deadline: DEADLINE,
    clientRequestId: 'req-d1',
    claimRef: 'claim-1',
    pageLimit: 4,
  }
  let chargedPages = 0
  let positions = { messages: -1, activity: -1 }
  let seenItems = []
  let readCall = 0

  const { bridge, merges, trips } = makeHarness({
    source: 'mcp',
    viewFor: (op, h) => ({
      ...defaultView(op, h),
      task,
      claim: { ...claim, chargedPages, pendingPage: null },
      positions: { ...positions },
      seenItems: [...seenItems],
    }),
    mergePageImpl: (page) => {
      chargedPages += 1
      if (page.tool === 't3_thread_read') {
        positions = {
          messages: page.value.messages.nextPosition,
          activity: page.value.activity.nextPosition,
        }
        seenItems = [...seenItems, ...page.value.messages.items, ...page.value.activity.items]
      }
      return 'MERGED'
    },
    callImpl: (tool, args) => {
      if (tool === 't3_thread_list') {
        if (args.cursor === null) {
          return mcpOk({ threads: [task], nextCursor: null })
        }
        return mcpOk({ threads: [], nextCursor: null })
      }
      readCall += 1
      if (readCall === 1) {
        return mcpOk({
          state: 'complete',
          thread: task,
          messages: {
            items: [
              { itemId: 'm1', runId: 'run-1', messageId: 'msg-1', kind: 'assistant', evidenceRef: 'ev-1' },
              { itemId: 'm1', runId: 'run-1', messageId: 'msg-1', kind: 'assistant', evidenceRef: 'ev-1' },
            ],
            nextPosition: 1,
            hasMore: true,
          },
          activity: {
            items: [{ itemId: 'a1', runId: 'run-1', messageId: null, kind: 'tool', evidenceRef: 'ev-2' }],
            nextPosition: 0,
            hasMore: false,
          },
        })
      }
      if (readCall === 2) {
        return mcpOk({
          state: 'complete',
          thread: { ...task, status: 'completed' },
          messages: {
            items: [
              { itemId: 'm1', runId: 'run-1', messageId: 'msg-1', kind: 'assistant', evidenceRef: 'ev-1' },
              { itemId: 'm2', runId: 'run-1', messageId: 'msg-2', kind: 'assistant', evidenceRef: 'ev-3' },
            ],
            nextPosition: 2,
            hasMore: false,
          },
          activity: { items: [], nextPosition: 0, hasMore: false },
        })
      }
      return mcpOk({ state: 'blocked', reason: 'gap' })
    },
  })

  // 1) initialize 列表不触发 mergePage，也不能带 claimRef
  const badInit = await bridge.t3_thread_list({
    ...SCOPE, cycleId: 'cycle-1', deadline: DEADLINE, limit: 10, pageLimit: 2, pageNumber: 1,
    reason: 'initialize', includeChildren: true, cursor: null, claimRef: 'x',
  })
  assert.equal(badInit.ok, false)
  assert.equal(badInit.category, 'POLICY')

  // 2) 领取后的列表第 1 页找到 childThreadId
  const listRes = await bridge.t3_thread_list({
    ...SCOPE, cycleId: 'cycle-1', laneId: 'lane-1', attemptId: 'att-1', deadline: DEADLINE,
    limit: 10, pageLimit: 4, pageNumber: 1, reason: 'missing_callback',
    clientRequestId: 'req-d1', claimRef: 'claim-1', includeChildren: true, cursor: null,
  })
  assert.equal(listRes.ok, true)
  assert.equal(merges.length, 1)

  // 3) 读取第 2 页：messages 内重复 m1 去重，activity 推进到 0
  const read1 = await bridge.t3_thread_read({
    ...SCOPE, cycleId: 'cycle-1', laneId: 'lane-1', attemptId: 'att-1', deadline: DEADLINE,
    limit: 10, pageLimit: 4, pageNumber: 2, reason: 'missing_callback',
    clientRequestId: 'req-d1', claimRef: 'claim-1',
    threadId: 'child-1', pendingRead: true,
    readIntent: makeIntent('READ', 'req-r1'),
    messages: { afterPosition: -1 },
    activity: { afterPosition: -1 },
  })
  assert.equal(read1.ok, true)
  assert.equal(read1.value.state, 'complete')
  assert.equal(read1.value.messages.items.length, 1)
  assert.equal(read1.value.messages.items[0].itemId, 'm1')
  assert.equal(read1.value.activity.items.length, 1)
  assert.deepEqual(positions, { messages: 1, activity: 0 })

  // 4) 读取第 3 页：跨页重复 m1 去重，只留下 m2
  const read2 = await bridge.t3_thread_read({
    ...SCOPE, cycleId: 'cycle-1', laneId: 'lane-1', attemptId: 'att-1', deadline: DEADLINE,
    limit: 10, pageLimit: 4, pageNumber: 3, reason: 'missing_callback',
    clientRequestId: 'req-d1', claimRef: 'claim-1',
    threadId: 'child-1', pendingRead: true,
    readIntent: makeIntent('READ', 'req-r2'),
    messages: { afterPosition: 1 },
    activity: { afterPosition: 0 },
  })
  assert.equal(read2.ok, true)
  assert.equal(read2.value.messages.items.length, 1)
  assert.equal(read2.value.messages.items[0].itemId, 'm2')
  assert.deepEqual(positions, { messages: 2, activity: 0 })
  assert.equal(trips.length, 0)

  // 5) 另一实例遇 blocked 页：触发 HISTORY 熔断且不调用 mergePage
  const blockedHarness = makeHarness({
    source: 'mcp',
    viewFor: (op, h) => ({
      ...defaultView(op, h),
      task,
      claim: { ...claim, chargedPages: 0, pendingPage: null },
      positions: { messages: -1, activity: -1 },
      seenItems: [],
    }),
    callImpl: () => mcpOk({ state: 'blocked', reason: 'truncated' }),
  })
  const blockedRead = await blockedHarness.bridge.t3_thread_read({
    ...SCOPE, cycleId: 'cycle-1', laneId: 'lane-1', attemptId: 'att-1', deadline: DEADLINE,
    limit: 10, pageLimit: 4, pageNumber: 1, reason: 'verify_terminal',
    clientRequestId: 'req-d1', claimRef: 'claim-1',
    threadId: 'child-1', pendingRead: true,
    readIntent: makeIntent('READ', 'req-rb1'),
    messages: { afterPosition: -1 },
    activity: { afterPosition: -1 },
  })
  assert.equal(blockedRead.ok, true)
  assert.equal(blockedRead.value.state, 'blocked')
  assert.equal(blockedHarness.merges.length, 0)
  assert.equal(blockedHarness.trips.length, 1)
  assert.equal(blockedHarness.trips[0].category, 'HISTORY')
})

test('t3_thread_read 发现同 itemId 内容冲突时熔断且不推进游标', async () => {
  const task = makeSummary({ status: 'running' })
  const { bridge, merges, trips } = makeHarness({
    source: 'mcp',
    viewFor: (op, h) => ({
      ...defaultView(op, h),
      task,
      claim: {
        type: 'RECONCILIATION_CLAIM', cycleId: 'cycle-1', laneId: 'lane-1', attemptId: 'att-1',
        deadline: DEADLINE, clientRequestId: 'req-d1', claimRef: 'claim-1', pageLimit: 2,
        chargedPages: 0, pendingPage: null,
      },
      positions: { messages: -1, activity: -1 },
      seenItems: [{ itemId: 'm1', runId: 'run-1', messageId: 'msg-1', kind: 'assistant', evidenceRef: 'ev-orig' }],
    }),
    callImpl: () => mcpOk({
      state: 'complete',
      thread: task,
      messages: {
        items: [{ itemId: 'm1', runId: 'run-1', messageId: 'msg-1', kind: 'assistant', evidenceRef: 'ev-tampered' }],
        nextPosition: 1,
        hasMore: false,
      },
      activity: { items: [], nextPosition: -1, hasMore: false },
    }),
  })
  const res = await bridge.t3_thread_read({
    ...SCOPE, cycleId: 'cycle-1', laneId: 'lane-1', attemptId: 'att-1', deadline: DEADLINE,
    limit: 10, pageLimit: 2, pageNumber: 1, reason: 'orphan_intent',
    clientRequestId: 'req-d1', claimRef: 'claim-1',
    threadId: 'child-1', pendingRead: true,
    readIntent: makeIntent('READ', 'req-rc1'),
    messages: { afterPosition: -1 },
    activity: { afterPosition: -1 },
  })
  assert.equal(res.ok, false)
  assert.equal(res.category, 'HISTORY')
  assert.equal(merges.length, 0)
  assert.equal(trips[0].category, 'HISTORY')
})

test('t3_thread_send 连续性核验通过与失配熔断', async () => {
  const prev = makeSummary({ status: 'completed', pendingRequestIds: [] })
  let sendReply = {
    status: 'started',
    delivery: 'started',
    taskId: 'task-2',
    childThreadId: 'child-1',
    runId: 'run-2',
    sessionRef: 'sess-1',
  }
  const { bridge, trips } = makeHarness({
    source: 'acp',
    viewFor: (op, h) => ({
      ...defaultView(op, h),
      task: prev,
      remainingWork: true,
      retired: false,
    }),
    callImpl: (_tool, args) => ({ ...sendReply, clientRequestId: args.clientRequestId }),
  })

  const makeSend = (reqId) => ({
    ...makeIntent('SEND', reqId),
    laneId: 'lane-1',
    attemptId: 'att-1',
    threadId: 'child-1',
    sessionRef: 'sess-1',
    previousRunId: 'run-1',
    previousTaskId: 'task-1',
    mode: 'auto',
    freshContext: false,
    reason: 'retest',
    message: 'please rerun tests',
    completed: true,
    writable: true,
    retired: false,
    pendingTasks: 0,
  })

  const okRes = await bridge.t3_thread_send(makeSend('req-s1'))
  assert.equal(okRes.ok, true)
  assert.equal(okRes.value.continuity, 'verified')
  assert.equal(okRes.value.delivery, 'started')
  assert.equal(trips.length, 0)

  sendReply = { ...sendReply, sessionRef: 'sess-different', taskId: 'task-3', runId: 'run-3' }
  const badRes = await bridge.t3_thread_send(makeSend('req-s2'))
  assert.equal(badRes.ok, true)
  assert.equal(badRes.value.continuity, 'mismatch')
  assert.equal(trips.length, 1)
  assert.equal(trips[0].category, 'CONTINUATION')
})

test('task_cancel 返回 cancelPending，熔断后仍可作为保护动作执行且不可重复取消', async () => {
  const { bridge, calls } = makeHarness({
    source: 'mcp',
    viewFor: (op, h) => ({
      ...defaultView(op, h),
      open: true,
      protective: true,
      localPermitRevoked: true,
      task: makeSummary({ status: 'running', taskId: 'task-run', clientRequestId: 'req-d1' }),
    }),
    callImpl: (_tool, args) => mcpOk({ taskId: args.taskId, accepted: true, status: 'cancelling' }),
  })

  const cancelReq = (reqId) => ({
    ...makeIntent('CANCEL', reqId),
    laneId: 'lane-1',
    attemptId: 'att-1',
    taskId: 'task-run',
    taskClientRequestId: 'req-d1',
    localPermitRevoked: true,
  })

  const res = await bridge.task_cancel(cancelReq('req-c1'))
  assert.equal(res.ok, true)
  assert.deepEqual(res.value, { taskId: 'task-run', status: 'cancelPending' })
  assert.equal(calls.length, 1)

  const dup = await bridge.task_cancel(cancelReq('req-c2'))
  assert.equal(dup.ok, false)
  assert.equal(dup.category, 'POLICY')
  assert.equal(calls.length, 1)
})

test('schedule_task 看门狗绑定、唯一性约束以及熔断后暂停与核验', async () => {
  let open = false
  let scheduleView = null
  let listMode = 'empty'
  let pauseState = 'paused'
  const pauseId = {
    cycleId: 'cycle-1',
    actionId: 'act-req-p1',
    effectKind: 'PAUSE',
    clientRequestId: 'req-p1',
    revision: 1,
    holderId: 'parent-1',
    fence: 1,
  }
  const watchdogRecord = {
    scheduledTaskId: 'wd-1',
    threadId: 'parent-1',
    kind: 'watchdog',
    intervalMs: 900000,
    bindToCurrentThread: true,
    freshSession: false,
    sendMode: 'queue',
    enabled: true,
    nextRunAt: FUTURE_LEASE,
  }

  const { bridge } = makeHarness({
    source: 'acp',
    viewFor: (op, h) => ({
      ...defaultView(op, h),
      open,
      protective: open,
      dispatchBlocked: open,
      schedule: scheduleView,
      pause: op.tool === 'list_scheduled_tasks' ? pauseId : undefined,
    }),
    callImpl: (tool, args) => {
      if (tool === 'list_scheduled_tasks') {
        if (listMode === 'empty') return { schedules: [], nextCursor: null }
        return { schedules: [{ ...watchdogRecord, enabled: false, nextRunAt: null }], nextCursor: null }
      }
      if (tool === 'schedule_task' && args.enabled === true) {
        return { state: 'registered', schedule: { ...watchdogRecord, ...args } }
      }
      if (tool === 'schedule_task' && args.enabled === false) {
        return { scheduledTaskId: args.scheduledTaskId, accepted: true, state: pauseState }
      }
      return {}
    },
  })

  // 未先执行 initialize 列表时禁止注册看门狗
  const premature = await bridge.schedule_task({
    ...makeIntent('SCHEDULE', 'req-wd0'),
    kind: 'watchdog',
    intervalMs: 900000,
    bindToCurrentThread: true,
    freshSession: false,
    sendMode: 'queue',
    enabled: true,
  })
  assert.equal(premature.ok, false)
  assert.equal(premature.category, 'SCHEDULE')

  // 初始化列出空计划表后可注册唯一看门狗
  const initList = await bridge.list_scheduled_tasks({ ...SCOPE, reason: 'initialize', cursor: null })
  assert.equal(initList.ok, true)
  assert.equal(initList.value.schedules.length, 0)

  const reg = await bridge.schedule_task({
    ...makeIntent('SCHEDULE', 'req-wd1'),
    kind: 'watchdog',
    intervalMs: 900000,
    bindToCurrentThread: true,
    freshSession: false,
    sendMode: 'queue',
    enabled: true,
  })
  assert.equal(reg.ok, true)
  assert.equal(reg.value.state, 'registered')
  assert.equal(reg.value.schedule.scheduledTaskId, 'wd-1')

  // 熔断后执行暂停并核验暂停状态
  open = true
  scheduleView = watchdogRecord
  pauseState = 'paused'
  const paused = await bridge.schedule_task({
    ...makeIntent('PAUSE', 'req-p1'),
    kind: 'watchdog',
    scheduledTaskId: 'wd-1',
    enabled: false,
    dispatchBlocked: true,
  })
  assert.equal(paused.ok, true)
  assert.deepEqual(paused.value, { state: 'paused', scheduledTaskId: 'wd-1' })

  listMode = 'paused'
  const verify = await bridge.list_scheduled_tasks({
    ...SCOPE,
    reason: 'verify_pause',
    cursor: null,
    scheduledTaskId: 'wd-1',
    pause: pauseId,
  })
  assert.equal(verify.ok, true)
  assert.equal(verify.value.schedules.length, 1)
  assert.equal(verify.value.schedules[0].enabled, false)
})

test('400 与 403 故障不重试，立即熔断并缓存失败回执（含 MCP structuredContent.error）', async () => {
  const cases = [
    { name: 'thrown 400', expected: 'HTTP_400', callImpl: async (t) => { if (t === 'orchestrator_capabilities') return makeCapabilities(); throw Object.assign(new Error('bad'), { status: 400 }) } },
    { name: 'thrown 403', expected: 'HTTP_403', callImpl: async (t) => { if (t === 'orchestrator_capabilities') return makeCapabilities(); throw Object.assign(new Error('denied'), { statusCode: 403 }) } },
    { name: 'response error 400', expected: 'HTTP_400', callImpl: async (t) => (t === 'orchestrator_capabilities' ? mcpOk(makeCapabilities()) : { isError: true, error: { status: 400 } }) },
    { name: 'structuredContent error 403', expected: 'HTTP_403', callImpl: async (t) => (t === 'orchestrator_capabilities' ? mcpOk(makeCapabilities()) : { structuredContent: { ok: false, error: { code: 403 } } }) },
  ]
  for (const tc of cases) {
    const source = tc.name.includes('structuredContent') || tc.name.includes('response') ? 'mcp' : 'acp'
    const { bridge, calls, trips } = makeHarness({ source, callImpl: tc.callImpl })
    await bridge.orchestrator_capabilities({ ...SCOPE, reason: 'initial' })
    const req = makeDelegation('req-err-1')
    const res = await bridge.delegate_task(req)
    assert.equal(res.ok, false, tc.name)
    assert.equal(res.category, tc.expected, tc.name)
    assert.equal(res.retry, false, tc.name)
    assert.equal(calls.filter(c => c.tool === 'delegate_task').length, 1, tc.name)
    assert.equal(trips.length, 1, tc.name)
    assert.equal(trips[0].category, tc.expected, tc.name)
    assert.equal(trips[0].manualResetRequired, true, tc.name)

    // 重放同请求号不再调用远端
    const again = await bridge.delegate_task(req)
    assert.deepEqual(again, res, tc.name)
    assert.equal(calls.filter(c => c.tool === 'delegate_task').length, 1, tc.name)

    // 新委派被已熔断状态阻断，不再调用远端
    const next = await bridge.delegate_task(makeDelegation('req-err-2', { laneId: 'lane-2', attemptId: 'att-2' }))
    assert.equal(next.ok, false, tc.name)
    assert.equal(next.category, 'POLICY', tc.name)
    assert.equal(calls.filter(c => c.tool === 'delegate_task').length, 1, tc.name)
  }
})

test('subscribe 按原意图补齐身份、去重关联号，冲突终局触发熔断', async () => {
  let emit
  const { bridge, trips } = makeHarness({
    source: 'acp',
    subscribeImpl: (_scope, receive) => {
      emit = receive
      return () => {}
    },
    callImpl: (tool, args) => (
      tool === 'orchestrator_capabilities'
        ? makeCapabilities()
        : { status: 'accepted', clientRequestId: args.clientRequestId, taskId: 'task-1', childThreadId: 'child-1', runId: 'run-1', sessionRef: 'sess-1' }
    ),
  })
  const received = []
  const unsub = bridge.subscribe(SCOPE, evt => received.push(evt))
  await bridge.orchestrator_capabilities({ ...SCOPE, reason: 'initial' })
  await bridge.delegate_task(makeDelegation('req-n1'))

  emit({
    clientRequestId: 'req-n1',
    correlationId: 'corr-1',
    occurredAt: '2026-12-31T01:00:00Z',
    evidenceRef: 'ev-1',
    type: 'completed',
    taskId: 'task-1',
    childThreadId: 'child-1',
    runId: 'run-1',
    sessionRef: 'sess-1',
  })
  // 重复 correlationId 幂等忽略
  emit({
    clientRequestId: 'req-n1',
    correlationId: 'corr-1',
    occurredAt: '2026-12-31T01:00:01Z',
    evidenceRef: 'ev-1',
    type: 'completed',
    taskId: 'task-1',
    childThreadId: 'child-1',
    runId: 'run-1',
    sessionRef: 'sess-1',
  })
  assert.equal(received.length, 1)
  assert.equal(received[0].actionId, 'act-req-n1')
  assert.equal(received[0].cycleId, 'cycle-1')
  assert.equal(trips.length, 0)

  // 互斥终局触发 HISTORY 熔断
  emit({
    clientRequestId: 'req-n1',
    correlationId: 'corr-2',
    occurredAt: '2026-12-31T01:00:02Z',
    evidenceRef: 'ev-2',
    type: 'failed',
    taskId: 'task-1',
    childThreadId: 'child-1',
    runId: 'run-1',
    sessionRef: 'sess-1',
  })
  assert.equal(received.length, 1)
  assert.equal(trips.length, 1)
  assert.equal(trips[0].category, 'HISTORY')
  unsub()
})
