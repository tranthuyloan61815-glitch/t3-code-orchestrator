import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import {
  createEventBus, createEventConsumer, createEventEnvelope, EVENT_TYPES, formatSseFrame,
} from '../src/index.mjs'

const ref = 'mock-placeholder'
const date = '2026-12-30T12:00:00Z'
const scope = { projectId: ref, cycleId: ref, fence: 1, mode: 'mock' }
const initial = { ...scope, after: 0 }
const nextScope = { ...scope, fence: 2 }
const payloads = {
  'phase.changed': { from: 'IDLE', to: 'PLANNING' },
  'budget.sampled': { stage: 'UNKNOWN', calls: 0, assistantTurns: 1, inputTokens: null, measuredAt: null },
  'scope.reserved': { scopeDigest: ref, pathCount: 1 },
  'dispatch.confirmed': { actionId: ref, kind: 'RELAY' },
  'progress.updated': { completedSteps: 1, totalSteps: null },
  'write.checked': { path: ref, movedFrom: ref, added: 0, removed: 1, inScope: false },
  'approval.requested': {
    approvalId: ref, nodeId: ref, attemptId: null, actionDigest: ref, scopeDigest: ref, expiresAt: date, revision: 7,
  },
  'approval.resolved': { approvalId: ref, outcome: 'invalidated' },
  'test.completed': { testRef: ref, passed: 2, failed: 0, skipped: 1, uncovered: [], durationMs: 1, evidenceDigest: ref },
  'handoff.recorded': {
    predecessorId: null, sectionsVerified: [true, true, true, true, true], oldStopped: true, reportDigest: ref,
  },
  'attempt.terminated': { outcome: 'retired', engineering: 'PASS', sessionVerdict: 'NEED_SECOND_TURN' },
  'dispatch.blocked': { reason: 'SCOPE' },
  'circuit.opened': { incidentId: ref, reason: 'STATE', manualResetRequired: true },
  'schedule.paused': { kind: 'watchdog', pausePending: true },
  'scheduling.changed': { state: 'pausing', inFlight: 1 },
  'action.settled': { actionId: ref, status: 'completed' },
}

function event(seq, type = 'progress.updated', changes = {}) {
  return {
    eventId: `${ref}-event-${seq}`, seq, cycleId: ref, revision: 3, fence: 1, type, occurredAt: date,
    source: 'mock', correlationId: `${ref}-link-${seq}`, laneId: ref, payload: payloads[type], ...changes,
  }
}

function resync(reason) {
  return { event: 'resync', reason, next: 'fetch_snapshot' }
}

async function expectEnd(stream, reason) {
  assert.deepEqual(await stream.next(), { value: resync(reason), done: false })
  assert.equal((await stream.next()).done, true)
}

test('全部事件按类型投影，忽略未知字段和序列化钩子，数组独立冻结', () => {
  assert.deepEqual(Object.keys(payloads).sort(), [...EVENT_TYPES].sort())
  for (const type of EVENT_TYPES) {
    const extra = { get privateInput() { throw new Error('不应读取未列出的字段') }, toJSON: () => ref }
    const input = Object.assign(Object.create(extra), event(1, type))
    Object.defineProperty(input, 'other', { enumerable: true, get: () => assert.fail('不应遍历附加属性') })
    input.payload = { ...structuredClone(payloads[type]), other: ref, toJSON: () => ref }
    const projected = createEventEnvelope(input)
    assert.deepEqual(projected, event(1, type))
    assert.ok(Object.isFrozen(projected) && Object.isFrozen(projected.payload))
    for (const [name, value] of Object.entries(projected.payload)) {
      if (Array.isArray(value)) {
        assert.ok(Object.isFrozen(value))
        assert.notEqual(value, input.payload[name])
      }
    }
  }
})

test('无效身份、嵌套对象、缺测冒充正常和不匹配的审批绑定均不能投影', () => {
  const approval = event(1, 'approval.requested', { nodeId: ref })
  assert.equal(createEventEnvelope(approval).payload.revision, 7)
  for (const bad of [
    { seq: 0 }, { revision: -1 }, { fence: NaN }, { occurredAt: ref }, { type: 'constructor' },
    { eventId: '' }, { correlationId: {} }, { cycleId: null }, { source: 'other' }, { nodeId: ref + 1 }, { attemptId: ref },
  ]) assert.throws(() => createEventEnvelope({ ...approval, ...bad }), TypeError)
  for (const [type, invalid] of [
    ['budget.sampled', { stage: 'NORMAL' }], ['test.completed', { uncovered: [{}] }],
    ['handoff.recorded', { sectionsVerified: [true] }], ['circuit.opened', { manualResetRequired: false }],
    ['progress.updated', { totalSteps: {} }], ['write.checked', { path: {} }],
  ]) assert.throws(() => createEventEnvelope(event(1, type, { payload: { ...payloads[type], ...invalid } })), TypeError)
})

test('SSE 只使用十进制序号作为编号，控制帧不推进游标', () => {
  const data = event(10, 'write.checked', { nodeId: 'mock-placeholder\nid: 88' })
  const frame = { event: 'event', id: '10', data: { ...data, other: ref } }
  assert.equal(formatSseFrame(frame), `id: 10\nevent: event\ndata: ${JSON.stringify(createEventEnvelope(data))}\n\n`)
  assert.throws(() => formatSseFrame({ ...frame, id: '11' }))
  assert.equal(formatSseFrame({ event: 'heartbeat', occurredAt: date }), `event: heartbeat\ndata: {"occurredAt":"${date}"}\n\n`)
  assert.equal(formatSseFrame(resync('log_gap')), 'event: resync\ndata: {"reason":"log_gap","next":"fetch_snapshot"}\n\n')
})

test('消费先验范围和序号，跨来源业务重复只推进一次，缺口不污染身份集合', () => {
  const { accept } = createEventConsumer()
  const real = { ...scope, mode: 'real' }
  const first = event(1, 'dispatch.confirmed', { source: 'mcp' })
  assert.deepEqual(accept(real, 0, first), { kind: 'apply', confirmedSeq: 1 })
  for (const [reason, change] of [['cycle', { cycleId: ref + 1 }], ['fence', { fence: 2 }], ['source', { source: 'mock' }]]) {
    assert.deepEqual(accept(real, 1, { ...first, ...change }), { kind: 'reject', reason })
  }
  const next = event(2, first.type, { source: 'acp', correlationId: first.correlationId })
  assert.deepEqual(accept(real, 1, { ...next, seq: 3 }), { kind: 'replay', after: 1 })
  assert.deepEqual(accept(real, 1, next), { kind: 'duplicate', by: 'correlationId', confirmedSeq: 2 })
  assert.deepEqual(accept(real, 2, { ...next, seq: 3 }), { kind: 'duplicate', by: 'eventId', confirmedSeq: 3 })
  assert.deepEqual(accept(real, 3, first), { kind: 'duplicate', by: 'seq', confirmedSeq: 3 })
  assert.equal(accept({ ...real, projectId: ref + 1 }, 0, first).kind, 'apply')
  assert.equal(accept(nextScope, 0, event(1, first.type, { fence: 2 })).kind, 'apply')
})

test('开路后仍可归并保护动作，完成后拒绝新变化', () => {
  const { accept } = createEventConsumer()
  assert.equal(accept(scope, 0, event(1, 'circuit.opened')).kind, 'apply')
  assert.equal(accept(scope, 1, event(2, 'schedule.paused')).kind, 'apply')
  const done = event(1, 'phase.changed', { payload: { from: 'LOCAL_COMMIT', to: 'CYCLE_DONE' } })
  const other = { ...scope, projectId: ref + 1 }
  assert.equal(accept(other, 0, done).kind, 'apply')
  assert.deepEqual(accept(other, 1, event(2)), { kind: 'reject', reason: 'terminal' })
})

test('提交后按项目、周期、代号和来源投递，重复发布幂等，退订有效', async () => {
  const bus = createEventBus()
  const seen = []
  const stop = bus.subscribe(scope, item => seen.push(item.seq))
  await bus.publishCommitted(ref + 1, event(1))
  await bus.publishCommitted(ref, { ...event(1), cycleId: ref + 1 })
  await bus.publishCommitted(ref, event(1))
  await bus.publishCommitted(ref, event(1))
  await assert.rejects(bus.publishCommitted(ref, event(1, 'approval.requested')), /同一序号/)
  await assert.rejects(bus.publishCommitted(ref, { ...event(2), source: 'local' }), /来源/)
  stop()
  stop()
  await bus.publishCommitted(ref, event(2))
  assert.deepEqual(seen, [1])
  assert.deepEqual((await bus.replay(initial, 2)).events, [event(1), event(2)])
})

test('单个订阅处理失败不影响其他订阅，发布方能看到失败，事件可补放', async () => {
  const bus = createEventBus()
  bus.subscribe(scope, () => { throw new Error(ref) })
  let received
  bus.subscribe(scope, value => { received = value })
  await assert.rejects(bus.publishCommitted(ref, event(1)), /订阅处理失败/)
  assert.deepEqual(received, event(1))
  assert.deepEqual((await bus.replay(initial, 1)).events, [event(1)])
})

test('固定首批高水位；重连只补放最后确认序号之后的事件', async () => {
  const bus = createEventBus()
  for (const seq of [1, 2, 3]) await bus.publishCommitted(ref, event(seq))
  const page = await bus.replay(initial, 2)
  assert.deepEqual(page, { event: 'replay', events: [event(1), event(2)], highWaterSeq: 3, nextAfter: 2, hasMore: true })
  await bus.publishCommitted(ref, event(4))
  assert.deepEqual(await bus.replay({ ...scope, after: page.nextAfter }, 2, page.highWaterSeq), {
    event: 'replay', events: [event(3)], highWaterSeq: 3, nextAfter: 3, hasMore: false,
  })
  const stream = bus.stream({ ...scope, 'Last-Event-ID': '3' })
  assert.deepEqual((await stream.next()).value, { event: 'event', id: '4', data: event(4) })
  await stream.return()
})

test('不接受缺失、歧义或越界游标；过时代号优先于非法序号和高水位', async () => {
  const bus = createEventBus()
  assert.deepEqual(await bus.replay(initial, 1), resync('invalid_cursor'))
  bus.setSnapshot(scope, 0)
  for (const bad of [
    scope, { ...initial, 'Last-Event-ID': '0' }, { ...initial, after: 1 }, { ...initial, fence: undefined },
    { ...initial, after: '0' }, { ...initial, after: -1 }, { ...initial, mode: 'real' },
    ...['', ' 0', '-1', '0.1', '00', '0e1', '9007199254740992'].map(id => ({ ...scope, 'Last-Event-ID': id })),
  ]) assert.deepEqual(await bus.replay(bad, 1), resync('invalid_cursor'))
  bus.setSnapshot(nextScope, 0)
  assert.deepEqual(await bus.replay({ ...initial, after: -1 }, 0, 9), resync('fence_changed'))
  await expectEnd(bus.stream(initial), 'fence_changed')
  await expectEnd(bus.stream({ ...scope, 'Last-Event-ID': '0' }), 'fence_changed')
  await assert.rejects(bus.publishCommitted(ref, event(1)), /旧代号/)
})

test('慢连接跨页期间合并唤醒，连续交付进度、审批、阻断和终态', async () => {
  const bus = createEventBus({ pageSize: 2, retention: 8 })
  await bus.publishCommitted(ref, event(1))
  await bus.publishCommitted(ref, event(2))
  await bus.publishCommitted(ref, event(3))
  const stream = bus.stream(initial)
  assert.equal((await stream.next()).value.id, '1')
  const types = ['approval.requested', 'approval.resolved', 'dispatch.blocked', 'attempt.terminated', 'circuit.opened']
  for (const [index, type] of types.entries()) await bus.publishCommitted(ref, event(index + 4, type))
  for (let seq = 2; seq <= 8; seq++) {
    const frame = (await stream.next()).value
    assert.deepEqual(frame.data, event(seq, types[seq - 4]))
  }
  const waiting = stream.next()
  await setImmediate()
  await bus.publishCommitted(ref, event(9, 'schedule.paused'))
  assert.equal((await waiting).value.id, '9')
  await stream.return()
})

test('保留窗口溢出不静默跨过审批；窗口边界仍可补放', async () => {
  const bus = createEventBus({ retention: 2, pageSize: 1 })
  await bus.publishCommitted(ref, event(1))
  const stream = bus.stream(initial)
  assert.equal((await stream.next()).value.id, '1')
  await bus.publishCommitted(ref, event(2, 'approval.requested'))
  await bus.publishCommitted(ref, event(3))
  await bus.publishCommitted(ref, event(4))
  await expectEnd(stream, 'outside_retention')
  assert.deepEqual((await bus.replay({ ...scope, after: 2 }, 2)).events, [event(3), event(4)])
})

test('实时缺口不能越过，日志补齐后可从最后确认处重连', async () => {
  const bus = createEventBus()
  bus.setSnapshot(scope, 0)
  const stream = bus.stream(initial)
  const first = stream.next()
  await setImmediate()
  await bus.publishCommitted(ref, event(2, 'dispatch.blocked'))
  assert.deepEqual((await first).value, resync('log_gap'))
  assert.equal((await stream.next()).done, true)
  await bus.publishCommitted(ref, event(1))
  assert.deepEqual((await bus.replay({ ...scope, 'Last-Event-ID': '0' }, 2)).events,
    [event(1), event(2, 'dispatch.blocked')])
})

test('换代丢弃未发出的旧页和缓冲，空批次也能唤醒空闲连接', async () => {
  const bus = createEventBus()
  for (const seq of [1, 2]) await bus.publishCommitted(ref, event(seq))
  const idle = bus.stream({ ...scope, after: 2 })
  const waiting = idle.next()
  const busy = bus.stream(initial)
  assert.equal((await busy.next()).value.id, '1')
  bus.setSnapshot(nextScope, 2)
  assert.deepEqual((await waiting).value, resync('fence_changed'))
  assert.ok((await idle.next()).done)
  await expectEnd(busy, 'fence_changed')
  assert.deepEqual((await bus.replay({ ...nextScope, after: 2 }, 1)).events, [])
})

test('换代事件不能复用旧序号，拒绝后旧读点仍可用', async () => {
  const bus = createEventBus()
  await bus.publishCommitted(ref, event(1))
  await assert.rejects(bus.publishCommitted(ref, { ...event(1), fence: 2 }), /序号/)
  assert.deepEqual((await bus.replay(initial, 1)).events, [event(1)])
})

test('先订阅再读取：存储在首读期间新增事件且漏发一条，仍能从原上界后连续追平', async () => {
  const journal = createEventBus()
  for (const seq of [1, 2]) await journal.publishCommitted(ref, event(seq))
  const reads = []
  const store = {
    async readEvents(cursor, limit, highWaterSeq) {
      reads.push({ cursor, limit, highWaterSeq })
      const page = await journal.replay(cursor, limit, highWaterSeq)
      if (reads.length === 1) {
        await journal.publishCommitted(ref, event(3, 'approval.requested'))
        await journal.publishCommitted(ref, event(4, 'dispatch.blocked'))
        await bus.publishCommitted(ref, event(4, 'dispatch.blocked'))
      }
      return { ...page, events: page.events.map(item => ({ ...item, other: ref })) }
    },
  }
  const bus = createEventBus({ store, pageSize: 1 })
  const reconnect = { ...scope, 'Last-Event-ID': '0' }
  const stream = bus.stream(reconnect)
  for (const item of [event(1), event(2), event(3, 'approval.requested'), event(4, 'dispatch.blocked')]) {
    assert.deepEqual((await stream.next()).value.data, item)
  }
  await stream.return()
  assert.deepEqual(reads[0].cursor, reconnect)
  assert.deepEqual(reads.map(read => read.highWaterSeq), [undefined, 2, undefined, 4])
})

test('存储在翻页或转实时读点换代，旧流只报告重同步', async () => {
  for (const count of [1, 2]) {
    const journal = createEventBus()
    for (let seq = 1; seq <= count; seq++) await journal.publishCommitted(ref, event(seq))
    const bus = createEventBus({ pageSize: 1, store: { readEvents: journal.replay } })
    const stream = bus.stream(initial)
    assert.equal((await stream.next()).value.id, '1')
    journal.setSnapshot(nextScope, count)
    await expectEnd(stream, 'fence_changed')
  }
})

test('存储返回缺页、越界或无进展时不前移游标，持久层停止不回退本地缓存', async () => {
  const page = { event: 'replay', events: [event(1)], nextAfter: 1, highWaterSeq: 1, hasMore: false }
  for (const patch of [
    { events: [event(2)] }, { events: [{ ...event(1), source: 'mcp' }] }, { events: [{ ...event(1), fence: 2 }] },
    { events: [{ ...event(1), cycleId: ref + 1 }] }, { events: [], nextAfter: 0, hasMore: true },
    { nextAfter: 2 }, { highWaterSeq: 0 }, { highWaterSeq: 2 },
  ]) {
    const bus = createEventBus({ store: { readEvents: async () => ({ ...page, ...patch }) } })
    await expectEnd(bus.stream(initial), 'log_gap')
  }
  const bus = createEventBus({ store: { readEvents: async () => ({ status: 'STOPPED', reason: 'CORRUPTION' }) } })
  await bus.publishCommitted(ref, event(1))
  await assert.rejects(bus.stream(initial).next(), /存储已停止/)
})
