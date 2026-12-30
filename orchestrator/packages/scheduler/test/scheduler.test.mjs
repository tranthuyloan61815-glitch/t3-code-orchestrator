import test from 'node:test'
import assert from 'node:assert/strict'
import { createScheduler, fromBridge } from '../src/index.mjs'

const node = (id, type = 'Worker', params = {}) => ({ id, type, params })
const edge = (source, target, op = 'always') => ({
  id: source + '-' + target, source, target, condition: { op },
})
const completed = nodeId => ({ type: 'completed', nodeId })
const choice = (nodeId, selectedEdgeIds, skippedEdgeIds) => ({
  type: 'choice', choice: { nodeId, selectedEdgeIds, skippedEdgeIds },
})
const issued = result => result.dispatches.map(item => item.nodeId)

// 模拟图编译投影。特意打乱蓝图存放顺序，调度必须遵照计划拓扑。
function plan(nodes, edges, maxParallelism = 16) {
  const workers = nodes.filter(item => item.type === 'Worker')
  return {
    version: { blueprint: { nodes: nodes.toReversed(), edges, guardrails: { maxParallelism } } },
    topologicalOrder: nodes.map(item => item.id),
    slotsByNode: Object.fromEntries(workers.map(({ id }, i) => [id, 'slot-' + String(i + 1).padStart(2, '0')])),
  }
}

function fan(count, capacity = 16, limit = capacity) {
  const workers = Array.from({ length: count }, (_, i) => node('w' + String(i + 1).padStart(2, '0')))
  return plan([
    node('start', 'Trigger'), node('fan', 'FanOut', { limit, joinId: 'join' }),
    ...workers, node('join', 'Join', { fanOutId: 'fan', waitFor: 'all-selected' }), node('end', 'Reviewer'),
  ], [
    edge('start', 'fan'), ...workers.flatMap(({ id }) => [edge('fan', id), edge(id, 'join')]), edge('join', 'end'),
  ], capacity)
}

for (const limit of [1, 4, 16]) {
  test(limit + ' 路：批量乱序完成与跨批重复不超限、不重派、只汇合一次', () => {
    const input = fan(37, limit)
    const scheduler = createScheduler(input)
    let result = scheduler.wake()
    const seen = new Set()
    const running = new Set()
    let previous = []
    for (let round = 0; round < 37; round++) {
      for (const { nodeId, slotId } of result.dispatches) {
        assert.equal(seen.has(nodeId), false)
        assert.equal(slotId, input.slotsByNode[nodeId])
        seen.add(nodeId)
        running.add(nodeId)
      }
      assert.equal(running.size, Math.min(limit, 37 - round * limit))
      assert.deepEqual(new Set(result.inFlight), running)
      assert.equal(result.states.join, 'pending')
      const finished = [...running].reverse().map(completed)
      running.clear()
      result = scheduler.wake([...previous, ...finished, ...finished])
      previous = finished
      if (result.states.join === 'succeeded') break
    }
    assert.equal(seen.size, 37)
    assert.deepEqual(issued(result), ['end'])
    assert.deepEqual(scheduler.wake(previous).dispatches, [])
    assert.equal(scheduler.wake([completed('end')]).status, 'COMPLETED')
  })
}

test('每次只补空出的一个名额，项目、隔离与分流额度分别生效', () => {
  for (const [limit, options] of [[16, { projectLimit: 3 }], [16, { isolationLimit: 3 }], [3, {}]]) {
    const scheduler = createScheduler(fan(6, 16, limit), options)
    assert.deepEqual(issued(scheduler.wake()), ['w01', 'w02', 'w03'])
    assert.deepEqual(issued(scheduler.wake([completed('w02'), completed('w02')])), ['w04'])
    assert.deepEqual(scheduler.snapshot().inFlight, ['w01', 'w03', 'w04'])
  }
})

test('等待已确认选择，整条未选路径跳过且不消耗分流名额', () => {
  const input = fan(3, 2)
  for (const link of input.version.blueprint.edges) {
    if (link.source === 'fan') link.condition.op = link.target === 'w03' ? 'otherwise' : 'all'
  }
  const scheduler = createScheduler(input)
  const start = scheduler.wake()
  assert.deepEqual(start.awaitingChoice, ['fan'])
  assert.deepEqual(start.inFlight, [])
  const selected = choice('fan', ['fan-w01', 'fan-w02'], ['fan-w03'])
  const first = scheduler.wake([selected, selected])
  assert.deepEqual(first.skippedNodeIds, ['w03'])
  assert.deepEqual(issued(first), ['w01', 'w02'])
  assert.deepEqual(issued(scheduler.wake([completed('w02')])), [])
  assert.deepEqual(issued(scheduler.wake([completed('w01')])), ['end'])
  const fallback = createScheduler(input).wake([choice('fan', ['fan-w03'], ['fan-w01', 'fan-w02'])])
  assert.deepEqual(issued(fallback), ['w03'])
})

for (const type of ['failed', 'cancelled']) {
  test(type + ' 终态阻断汇合；其他在途任务仍可结算', () => {
    const scheduler = createScheduler(fan(3))
    scheduler.wake()
    const failure = { type, nodeId: 'w02' }
    const early = scheduler.wake([failure, completed('w03')])
    assert.deepEqual(early.inFlight, ['w01'])
    const result = scheduler.wake([completed('w01'), failure])
    assert.equal(result.status, 'BLOCKED')
    assert.equal(result.states.join, 'blocked')
    assert.equal(result.states.end, 'blocked')
    assert.deepEqual(result.dispatches, [])
    assert.deepEqual(result.inFlight, [])
  })
}

test('内层上限只约束子树，外层上限同时覆盖内层与兄弟分支', () => {
  const input = plan([
    node('start', 'Trigger'), node('outer', 'FanOut', { limit: 2, joinId: 'out' }),
    node('inner', 'FanOut', { limit: 1, joinId: 'in' }), node('a'), node('b'), node('c'), node('d'),
    node('in', 'Join', { fanOutId: 'inner', waitFor: 'all-selected' }),
    node('out', 'Join', { fanOutId: 'outer', waitFor: 'all-selected' }), node('end'),
  ], [
    edge('start', 'outer'), edge('outer', 'inner'), edge('outer', 'c'), edge('outer', 'd'),
    edge('inner', 'a'), edge('inner', 'b'), edge('a', 'in'), edge('b', 'in'),
    edge('in', 'out'), edge('c', 'out'), edge('d', 'out'), edge('out', 'end'),
  ])
  const scheduler = createScheduler(input)
  assert.deepEqual(issued(scheduler.wake()), ['a', 'c'])
  assert.deepEqual(issued(scheduler.wake([completed('c')])), ['d'])
  assert.deepEqual(issued(scheduler.wake([completed('a')])), ['b'])
  assert.deepEqual(issued(scheduler.wake([completed('b')])), [])
  assert.deepEqual(issued(scheduler.wake([completed('d')])), ['end'])
})

test('同批硬故障先于预算与终态，先禁派再收尾且永不覆盖首因', () => {
  const scheduler = createScheduler(fan(4, 2))
  scheduler.wake()
  const result = scheduler.wake([
    completed('w01'), { type: 'budget', action: 'FREEZE_AND_TRIP' },
    { type: 'fault', reason: 'HTTP_403' }, { type: 'fault', reason: 'TRANSPORT' },
  ])
  assert.equal(result.status, 'CIRCUIT_OPEN')
  assert.equal(result.dispatchBlocked, true)
  assert.deepEqual(result.circuitBreaker, { open: true, reason: 'HTTP_403', manualResetRequired: true })
  assert.deepEqual(result.dispatches, [])
  assert.deepEqual(result.inFlight, ['w02'])
  const late = scheduler.wake([completed('w02'), { ok: false, category: 'HTTP_400', retry: false }])
  assert.deepEqual(late.inFlight, [])
  assert.deepEqual(late.dispatches, [])
  assert.deepEqual(late.circuitBreaker, result.circuitBreaker)
  assert.deepEqual(scheduler.wake().dispatches, [])
})

test('单次桥接失败可在首个占位前熔断', () => {
  const scheduler = createScheduler(fan(2))
  const result = scheduler.wake([{ ok: false, category: 'HTTP_403', retry: false }])
  assert.deepEqual(result.dispatches, [])
  assert.equal(result.circuitBreaker.reason, 'HTTP_403')
  assert.equal(scheduler.snapshot().dispatchBlocked, true)
})

test('检查点允许继续，预警和交接冻结补位，滞后预算不能解冻', () => {
  const scheduler = createScheduler(fan(4, 1))
  assert.deepEqual(issued(scheduler.wake([{ type: 'budget', action: 'CHECKPOINT' }])), ['w01'])
  const paused = scheduler.wake([completed('w01'), { type: 'budget', action: 'CLOSE_ONLY' }])
  assert.equal(paused.status, 'BUDGET_BLOCKED')
  assert.deepEqual(paused.dispatches, [])
  assert.deepEqual(paused.inFlight, [])
  const stopped = scheduler.wake([
    { type: 'budget', action: 'STOP_AND_RELAY' }, { type: 'budget', action: 'CONTINUE' },
  ])
  assert.equal(stopped.budgetAction, 'STOP_AND_RELAY')
  assert.deepEqual(stopped.dispatches, [])
  assert.equal(scheduler.wake([{ type: 'budget', action: 'VIOLATION_AND_TRIP' }]).circuitBreaker.reason, 'POLICY')
})

test('同批互斥终态冻结核验，不能把先到的成功当成汇合凭据', () => {
  const scheduler = createScheduler(fan(2))
  scheduler.wake()
  const result = scheduler.wake([completed('w02'), completed('w01'), { type: 'cancelled', nodeId: 'w01' }])
  assert.equal(result.circuitBreaker.reason, 'STATE')
  assert.notEqual(result.states.join, 'succeeded')
  assert.deepEqual(result.dispatches, [])
})

test('条件决策先到或后到都等待前驱，冲突决策禁止改道', () => {
  const input = plan([node('start', 'Trigger'), node('a'), node('b'), node('c'), node('d')], [
    edge('start', 'a'), edge('a', 'b', 'any'), edge('a', 'c', 'otherwise'), edge('c', 'd'),
  ])
  const left = choice('a', ['a-b'], ['a-c'])
  const right = choice('a', ['a-c'], ['a-b'])
  for (const [first, second] of [[left, completed('a')], [completed('a'), left]]) {
    const scheduler = createScheduler(input)
    assert.deepEqual(issued(scheduler.wake()), ['a'])
    assert.deepEqual(issued(scheduler.wake([first])), [])
    const selected = scheduler.wake([second])
    assert.deepEqual(issued(selected), ['b'])
    assert.deepEqual(selected.skippedNodeIds, ['c', 'd'])
    const conflict = scheduler.wake([right])
    assert.equal(conflict.circuitBreaker.reason, 'ROUTE')
    assert.deepEqual(conflict.dispatches, [])
  }
})

test('错误范围、重复槽、逆向边及错误分流在派发前被拒绝', () => {
  for (const invalid of [0, -1, 1.5, 17, '4']) {
    assert.throws(() => createScheduler(fan(2), { projectLimit: invalid }), RangeError)
  }
  const slots = fan(2)
  slots.slotsByNode.w02 = slots.slotsByNode.w01
  assert.throws(() => createScheduler(slots), /工程槽/)
  const reversed = fan(2)
  reversed.version.blueprint.edges.push(edge('end', 'fan'))
  assert.throws(() => createScheduler(reversed), /拓扑/)
  const badFan = fan(2)
  badFan.version.blueprint.nodes.find(item => item.id === 'fan').params.joinId = 'end'
  assert.throws(() => createScheduler(badFan), /配对/)
})

const placeholder = 'mock-placeholder'
const identity = {
  source: 'mock', cycleId: placeholder, actionId: placeholder, effectKind: 'DISPATCH',
  clientRequestId: placeholder, revision: 1, holderId: placeholder, fence: 2, laneId: placeholder,
  attemptId: placeholder, taskId: placeholder, childThreadId: placeholder, runId: placeholder, sessionRef: placeholder,
}
const binding = { ...identity, nodeId: 'w01' }
const notification = {
  ...identity, correlationId: placeholder, evidenceRef: placeholder,
  occurredAt: '2026-12-30T00:00:00Z', type: 'completed',
}

test('桥接通知按已确认绑定归并；相同终态重送只释放一次', () => {
  const scheduler = createScheduler(fan(3, 1))
  scheduler.wake()
  const event = fromBridge(binding, notification)
  assert.deepEqual(event, completed('w01'))
  assert.deepEqual(issued(scheduler.wake([event])), ['w02'])
  assert.deepEqual(issued(scheduler.wake([fromBridge(binding, notification)])), [])
  assert.deepEqual(scheduler.snapshot().inFlight, ['w02'])
})

test('原意图版本、来源、尝试或任务不匹配，冻结占位且不自动重派', () => {
  for (const patch of [{ revision: 2 }, { fence: 0 }, { source: 'mcp' }, { attemptId: null }, { taskId: null }]) {
    const scheduler = createScheduler(fan(2, 1))
    scheduler.wake()
    const result = scheduler.wake([fromBridge(binding, { ...notification, ...patch })])
    assert.equal(result.circuitBreaker.reason, 'EVIDENCE')
    assert.deepEqual(result.inFlight, ['w01'])
    assert.deepEqual(result.dispatches, [])
  }
})

test('预算通知要求独立裁决，取消终态需另核原任务请求号', () => {
  const sample = { ...notification, type: 'budget' }
  assert.deepEqual(fromBridge(binding, sample), { type: 'fault', reason: 'EVIDENCE' })
  assert.deepEqual(fromBridge(binding, sample, { action: 'CLOSE_ONLY' }), { type: 'budget', action: 'CLOSE_ONLY' })
  const cancel = { effectKind: 'CANCEL', clientRequestId: placeholder + '-2', taskClientRequestId: placeholder }
  const intent = { ...binding, ...cancel }
  const receipt = { ...notification, ...cancel, type: 'cancelled' }
  assert.deepEqual(fromBridge(intent, receipt), { type: 'cancelled', nodeId: 'w01' })
  assert.equal(fromBridge(intent, { ...receipt, taskClientRequestId: cancel.clientRequestId }).reason, 'EVIDENCE')
})

test('查询和重复唤醒不会重发，调用方修改返回值不影响内部占位', () => {
  const scheduler = createScheduler(fan(2, 1))
  const first = scheduler.wake()
  first.inFlight.length = 0
  first.dispatches[0].nodeId = 'w02'
  first.states.w01 = 'succeeded'
  const before = scheduler.snapshot()
  assert.deepEqual(before.inFlight, ['w01'])
  assert.deepEqual(scheduler.wake(), { ...before, dispatches: [] })
  assert.deepEqual(scheduler.snapshot(), before)
})
