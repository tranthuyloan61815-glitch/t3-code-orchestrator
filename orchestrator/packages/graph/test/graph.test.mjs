import test from 'node:test'
import assert from 'node:assert/strict'
import graph, { diagnose, compile, select, schedule } from '../src/index.mjs'

const ref = { id: 'mock-placeholder', version: 1 }
const always = { op: 'always' }
const otherwise = { op: 'otherwise' }
const flag = { variable: 'flag' }
const count = { variable: 'count' }
const predicate = (left, op, right) => ({ left, op, right })
const all = (...tests) => ({ op: 'all', tests })
const any = (...tests) => ({ op: 'any', tests })
const positive = all(predicate(count, 'gt', 0))
const node = (id, type, params = {}) => ({
  id, type, params, readScope: [], writeScope: type === 'Worker' ? ['mock-placeholder/' + id] : [],
})
const worker = id => node(id, 'Worker', { acceptance: ['mock-placeholder'], testRefs: [ref] })
const fan = (id, joinId, limit = 2) => node(id, 'FanOut', { joinId, limit })
const join = (id, fanOutId) => node(id, 'Join', { fanOutId, waitFor: 'all-selected' })
const gate = () => node('g', 'Gate', { checks: [ref], exclusive: true })
const edge = (source, target, condition = always, id = source + '-' + target) => ({
  id, source, target, sourceHandle: 'out', targetHandle: 'in', condition,
})

// 本卡仅构造图契约消费的脱敏投影，完整文档解码由上游负责。
function fixture(nodes, edges) {
  const blueprint = {
    nodes: [node('t', 'Trigger', { type: 'manual' }), ...nodes],
    edges, canvas: { groups: [] },
    guardrails: { profile: 'general', maxParallelism: 4 },
    variables: {
      count: { type: 'number', required: true },
      flag: { type: 'boolean', required: false, default: false },
      label: { type: 'string', required: false },
    },
  }
  const context = {
    portsByNode: Object.fromEntries(blueprint.nodes.map(({ id }) => [id, {
      inputs: ['in'], outputs: ['out'], fields: ['status', 'findingCount', 'passed', 'approved'],
    }])),
    references: [ref], requiredNodeIds: [], allowedEffects: ['Commit', 'Script', 'Notifier', 'MCP'],
  }
  const input = {
    version: { id: 'mock-placeholder', revision: 1, blueprint },
    versionDigest: 'mock-placeholder', bindingsDigest: 'mock-placeholder',
    capabilityVersion: 'mock-placeholder', policyVersion: 'mock-placeholder',
    scopesByNode: Object.fromEntries(blueprint.nodes.map(({ id, readScope, writeScope }) => [id, { readScope, writeScope }])),
  }
  return { blueprint, context, input }
}

function ready({ input, context }) {
  const result = compile(input, context)
  assert.equal(result.status, 'ready', JSON.stringify(result.diagnostics))
  return result.plan
}

function rejects(result, ...codes) {
  if (!Array.isArray(result)) assert.equal(result.status, 'blocked')
  const found = (result.diagnostics ?? result).map(item => item.code)
  for (const code of codes) assert.ok(found.includes(code), '预期 ' + code + '，实际 ' + found.join('、'))
}

const decide = (plan, nodeId, variables = {}, completedPredecessors = {}) =>
  select(plan, { nodeId, variables, completedPredecessors })

function split(first = always, second = always, limit = 2) {
  return fixture([fan('f', 'j', limit), worker('b'), worker('a'), join('j', 'f'), gate()], [
    edge('t', 'f'), edge('f', 'b', second), edge('f', 'a', first),
    edge('b', 'j'), edge('a', 'j'), edge('j', 'g'),
  ])
}

function snapshot(plan, done, variables = {}) {
  const states = Object.fromEntries(done.map(id => [id, 'succeeded']))
  const choices = done.map(id => {
    const result = decide(plan, id, variables)
    assert.equal(result.status, 'selected')
    return result.choice
  })
  return { states, choices, projectLimit: 4, isolationLimit: 4, occupiedSlots: [] }
}

test('版本外壳编译为稳定快照，输入顺序不影响拓扑，策略变更影响计划摘要', () => {
  const f = split()
  const plan = ready(f)
  assert.equal(graph.compile, compile)
  assert.deepEqual(plan.topologicalOrder, ['t', 'f', 'a', 'b', 'j', 'g'])
  assert.deepEqual(plan.slotsByNode, { a: 'slot-01', b: 'slot-02' })
  f.blueprint.nodes.reverse()
  f.blueprint.edges.reverse()
  f.input.scopesByNode = Object.fromEntries(Object.entries(f.input.scopesByNode).reverse())
  assert.equal(ready(f).planDigest, plan.planDigest)
  assert.equal(plan.version.blueprint.nodes[0].id, 't')
  assert.ok(Object.isFrozen(plan.version.blueprint.edges))
  f.input.policyVersion = 'mock-placeholder-2'
  assert.notEqual(ready(f).planDigest, plan.planDigest)
  delete f.input.scopesByNode.a
  rejects(compile(f.input, f.context), 'invalid-slot-mapping')
  rejects(compile({ ...f.input, version: {} }, f.context), 'unknown-reference')
})

test('拒绝重复标识、悬空边、错误端口、错误分组和引用版本', () => {
  const { blueprint, context, input } = split()
  blueprint.nodes.push(worker('a'))
  blueprint.edges.push(edge('a', 'j'), edge('b', 'missing'))
  blueprint.nodes[0].groupId = 'missing'
  blueprint.nodes[0].presetRef = { ...ref, version: 2 }
  blueprint.canvas.groups.push({ id: 'k' }, { id: 'k' })
  blueprint.edges[0].sourceHandle = 'in'
  context.portsByNode.j.inputs = ['out']
  const diagnostics = diagnose(blueprint, context)
  rejects(diagnostics, 'duplicate-node', 'duplicate-edge', 'duplicate-group', 'missing-endpoint',
    'unknown-port', 'unknown-group', 'unknown-reference')
  assert.ok(diagnostics.some(d => d.path === 'presetRef' && d.nodeId === 't'))
  assert.ok(diagnostics.some(d => d.edgeId === 'a-j' && d.code === 'unknown-port'))
  rejects(compile(input, context), 'missing-endpoint')
})

test('拒绝缺失或多余入口、不可达节点、入口入边、自环与非自环', () => {
  const f = split()
  f.blueprint.nodes.push(node('extra', 'Trigger'), worker('x'))
  f.blueprint.edges.push(edge('g', 't'), edge('x', 'x'))
  rejects(diagnose(f.blueprint, f.context), 'trigger-count', 'trigger-incoming', 'unreachable', 'cycle', 'self-loop')
  const none = fixture([worker('x')], [edge('x', 't')])
  none.blueprint.nodes.shift()
  rejects(diagnose(none.blueprint, none.context), 'trigger-count', 'unreachable')
  const cycle = split()
  cycle.blueprint.edges.push(edge('g', 'f'))
  rejects(compile(cycle.input, cycle.context), 'cycle')
})

test('拒绝错误互指、越限、提前终止、越支相交和外部闯入', () => {
  const badPair = split(always, always, 5)
  badPair.blueprint.nodes.find(n => n.id === 'j').params.fanOutId = 'a'
  rejects(diagnose(badPair.blueprint, badPair.context), 'unpaired-fanout', 'fanout-limit')
  for (const badEdge of [edge('a', 'b'), edge('t', 'j'), edge('a', 'g')]) {
    const f = split()
    f.blueprint.edges.push(badEdge)
    rejects(compile(f.input, f.context), 'branch-escape')
  }
  const orphan = split()
  orphan.blueprint.edges = orphan.blueprint.edges.filter(e => e.source !== 'b')
  rejects(compile(orphan.input, orphan.context), 'branch-escape')
})

test('引用按版本匹配，副作用和扩展参数受能力及变量声明约束', () => {
  const f = fixture([node('s', 'Script', {
    scriptRef: { ...ref, version: 2 }, arguments: { value: { variable: 'absent' } },
  })], [edge('t', 's')])
  f.context.allowedEffects = []
  rejects(compile(f.input, f.context), 'unsupported-effect', 'unknown-reference', 'unknown-variable')
})

test('审批、审查和门禁必须在受保护操作之前且不可旁路', () => {
  const f = fixture([
    node('h', 'HumanApproval', { action: 'dispatch' }), worker('w'),
    node('r', 'Reviewer', { reviewOf: ['w'], blocking: true }), gate(), node('c', 'Commit'),
  ], [edge('t', 'h'), edge('h', 'w'), edge('w', 'r'), edge('r', 'g'), edge('g', 'c')])
  f.context.requiredNodeIds = ['h', 'r', 'g']
  ready(f)
  f.blueprint.edges.push(edge('t', 'w', positive), edge('w', 'g', positive), edge('r', 'c', positive))
  rejects(compile(f.input, f.context), 'approval-bypass', 'review-bypass', 'gate-bypass')
  f.blueprint.nodes.find(n => n.id === 'r').params.reviewOf = ['g', 'missing']
  rejects(diagnose(f.blueprint, f.context), 'invalid-review-target')
})

test('受管图逐路要求工程和门禁，拒绝零槽、超限和最后一次变更绕过门禁', () => {
  const managed = f => {
    f.blueprint.guardrails.profile = 'pirten-autopilot-v1'
    return compile(f.input, f.context)
  }
  assert.equal(managed(split()).status, 'ready')
  rejects(managed(fixture([gate()], [edge('t', 'g')])), 'missing-engineering-loop', 'invalid-slot-mapping')
  rejects(managed(fixture([worker('w')], [edge('t', 'w')])), 'gate-bypass')
  const many = Array.from({ length: 17 }, (_, i) => worker('w' + i))
  rejects(managed(fixture([...many, gate()], [
    ...many.map(({ id }, i) => edge(many[i - 1]?.id ?? 't', id)), edge('w16', 'g'),
  ])), 'invalid-slot-mapping')
  const bypass = split()
  bypass.blueprint.edges.push(edge('t', 'g', positive))
  rejects(managed(bypass), 'missing-engineering-loop')
})

test('普通分支只在零命中时选兜底，支持变量默认值、数字边界与必经前驱输出', () => {
  const condition = all(
    predicate(flag, 'eq', false), predicate(count, 'gt', -1), predicate(count, 'gte', 0),
    predicate(count, 'lt', 2), predicate(count, 'lte', { nodeId: 't', field: 'findingCount' }),
    predicate({ nodeId: 't', field: 'status' }, 'ne', 'failed'),
  )
  const f = fixture([worker('a'), worker('b'), worker('c')], [
    edge('t', 'a'), edge('a', 'b', condition), edge('a', 'c', otherwise),
  ])
  const plan = ready(f)
  const done = { t: { status: 'succeeded', findingCount: 0 } }
  assert.deepEqual(decide(plan, 'a', { count: 0 }, done).choice, {
    nodeId: 'a', selectedEdgeIds: ['a-b'], skippedEdgeIds: ['a-c'],
  })
  assert.deepEqual(decide(plan, 'a', { count: 0, flag: true }, done).choice.selectedEdgeIds, ['a-c'])
  assert.deepEqual(decide(plan, 'b').choice, { nodeId: 'b', selectedEdgeIds: [], skippedEdgeIds: [] })
  rejects(decide(plan, 'a', { count: 1 }, {}), 'missing-value')
  rejects(decide(plan, 'a', { count: 1 }, { t: { status: 'failed', findingCount: 3 } }), 'no-route')
  rejects(decide(plan, 'a', { count: '0' }, done), 'type-mismatch')
  rejects(decide(plan, 'a', { count: 0 }, { t: { status: 'succeeded', findingCount: false } }), 'type-mismatch')
})

test('任一和全部匹配都不能短路绕过缺测，禁止同型以外的比较与非数字排序', () => {
  const ok = predicate(flag, 'eq', false)
  const missing = predicate(count, 'ne', 0)
  const plan = ready(split(any(ok, missing), otherwise))
  rejects(decide(plan, 'f'), 'missing-value')
  rejects(decide(plan, 'f', { count: NaN }), 'type-mismatch')
  assert.deepEqual(decide(plan, 'f', { count: 0 }).choice.selectedEdgeIds, ['f-a'])
  rejects(decide(ready(split(all(predicate(flag, 'eq', true), missing), otherwise)), 'f'), 'missing-value')
  for (const invalid of [
    all(predicate(count, 'eq', '0')), all(predicate(count, 'ne', flag)),
    all(predicate(flag, 'lt', true)), all(predicate({ variable: 'label' }, 'gte', '')),
    all(predicate(count, 'invalid', 0)), all(), any(...Array(33).fill(ok)), { op: 'invalid' },
  ]) {
    const f = split(invalid)
    rejects(compile(f.input, f.context), 'type-mismatch')
  }
})

test('拒绝未知变量、非必经或自身输出、未开放字段和全局白名单外字段', () => {
  for (const [operand, code] of [
    [{ variable: 'absent' }, 'unknown-variable'],
    [{ nodeId: 'a', field: 'passed' }, 'invalid-predecessor'],
    [{ nodeId: 'j', field: 'passed' }, 'invalid-predecessor'],
    [{ nodeId: 't', field: 'approved' }, 'unknown-output'],
    [{ nodeId: 't', field: 'hidden' }, 'unknown-output'],
  ]) {
    const f = split()
    f.context.portsByNode.t.fields = ['passed', 'hidden']
    f.blueprint.edges.find(e => e.source === 'j').condition = all(predicate(operand, 'eq', true))
    rejects(compile(f.input, f.context), code)
  }
})

test('普通节点多命中、零命中与重复兜底均阻断，分流按稳定标识选择全部命中边', () => {
  const f = fixture([worker('x'), worker('y')], [edge('t', 'y', positive), edge('t', 'x', positive)])
  const plan = ready(f)
  rejects(decide(plan, 't', { count: 1 }), 'ambiguous-branch')
  rejects(decide(plan, 't', { count: 0 }), 'no-route')
  const dup = split(otherwise, otherwise)
  rejects(compile(dup.input, dup.context), 'duplicate-otherwise')
  assert.deepEqual(decide(ready(split(positive, always)), 'f', { count: 1 }).choice.selectedEdgeIds, ['f-a', 'f-b'])
})

test('汇合只等已选分支，未选子树沿边跳过，失败或取消不会被视为成功', () => {
  const f = split(positive, otherwise)
  f.blueprint.nodes.push(worker('x'))
  const extended = fixture(f.blueprint.nodes.slice(1), [
    ...f.blueprint.edges.filter(e => e.id !== 'b-j'), edge('b', 'x'), edge('x', 'j'),
  ])
  const plan = ready(extended)
  const state = snapshot(plan, ['t', 'f'], { count: 1 })
  assert.deepEqual(schedule(plan, state), {
    availableSlots: 2, readyNodeIds: ['a'], skippedNodeIds: ['b', 'x'],
    waitingJoins: [{ joinId: 'j', pendingSelectedIds: ['a'] }],
  })
  for (const fault of ['cancelled', 'failed', 'skipped']) {
    rejects(schedule(plan, { ...state, states: { ...state.states, a: fault } }), 'no-route')
  }
  const done = snapshot(plan, ['t', 'f', 'a'], { count: 1 })
  done.states.b = 'skipped'
  assert.deepEqual(schedule(plan, done).readyNodeIds, ['j'])
  const both = ready(split())
  const waiting = schedule(both, snapshot(both, ['t', 'f', 'a']))
  assert.deepEqual(waiting.waitingJoins, [{ joinId: 'j', pendingSelectedIds: ['b'] }])
  assert.deepEqual(waiting.readyNodeIds, ['b'])
})

test('重放只用已记账的选择，拒绝缺记、重复边、冲突、越序和错误占用', () => {
  const plan = JSON.parse(JSON.stringify(ready(split(positive, otherwise))))
  const state = snapshot(plan, ['t', 'f'], { count: 0 })
  assert.deepEqual(schedule(plan, state).readyNodeIds, ['b'])
  const [t, f] = state.choices
  rejects(schedule(plan, { ...state, choices: [t] }), 'no-route')
  rejects(schedule(plan, { ...state, choices: [t, { ...f, skippedEdgeIds: [] }] }), 'no-route')
  rejects(schedule(plan, { ...state, choices: [t, { ...f, selectedEdgeIds: ['f-b', 'f-b'] }] }), 'no-route')
  rejects(schedule(plan, { ...state, choices: [t, f, decide(plan, 'f', { count: 1 }).choice] }), 'ambiguous-branch')
  rejects(schedule(plan, { ...state, states: { ...state.states, j: 'running' } }), 'no-route')
  rejects(schedule(plan, { ...state, states: { ...state.states, a: 'reserved' } }), 'no-route')
})

test('容量结合项目、隔离、全局、局部和已占位，同一运行槽只扣一次', () => {
  const plan = ready(split())
  const state = snapshot(plan, ['t', 'f'])
  assert.deepEqual(schedule(plan, snapshot(plan, [])).readyNodeIds, ['t'])
  assert.deepEqual(schedule(plan, { ...state, projectLimit: 1 }).readyNodeIds, ['a'])
  assert.deepEqual(schedule(plan, { ...state, isolationLimit: 0 }).readyNodeIds, [])
  assert.equal(schedule(plan, { ...state, occupiedSlots: ['mock-placeholder'] }).availableSlots, 1)
  state.states.a = 'running'
  state.occupiedSlots.push(plan.slotsByNode.a)
  assert.equal(schedule(plan, state).availableSlots, 1)
  assert.deepEqual(schedule(plan, state).readyNodeIds, ['b'])
  assert.deepEqual(schedule(plan, { ...state, projectLimit: 1 }).readyNodeIds, [])
  rejects(schedule(plan, { ...state, isolationLimit: NaN }), 'fanout-limit')
})

test('嵌套分流不饿死兄弟分支，内层汇合仍计入外层，禁止交叉关闭', () => {
  const f = fixture([fan('f', 'j'), fan('i', 'k', 1), worker('a'), worker('b'), worker('z'),
    join('k', 'i'), join('j', 'f')], [
    edge('t', 'f'), edge('f', 'i'), edge('f', 'z'), edge('i', 'a'), edge('i', 'b'),
    edge('a', 'k'), edge('b', 'k'), edge('k', 'j'), edge('z', 'j'),
  ])
  const plan = ready(f)
  const state = snapshot(plan, ['t', 'f', 'i'])
  const result = schedule(plan, state)
  assert.deepEqual(result.readyNodeIds, ['a', 'z'])
  assert.deepEqual(result.waitingJoins, [
    { joinId: 'k', pendingSelectedIds: ['a', 'b'] }, { joinId: 'j', pendingSelectedIds: ['i', 'z'] },
  ])
  state.states.a = 'reserved'
  assert.deepEqual(schedule(plan, state).readyNodeIds, ['z'])
  assert.deepEqual(schedule(plan, snapshot(plan, ['t', 'f', 'i', 'a', 'b'])).readyNodeIds, ['k', 'z'])
  f.blueprint.edges.find(e => e.id === 'b-k').target = 'j'
  rejects(compile(f.input, f.context), 'invalid-nesting')
})

test('重放拒绝被改写的工程槽映射和已跳过分支的残留占位', () => {
  const plan = ready(split(positive, otherwise))
  const state = snapshot(plan, ['t', 'f'], { count: 1 })
  const aliased = { ...plan, slotsByNode: { a: plan.slotsByNode.a, b: plan.slotsByNode.a } }
  rejects(schedule(aliased, state), 'invalid-slot-mapping')
  rejects(schedule(plan, { ...state, occupiedSlots: [plan.slotsByNode.b] }), 'invalid-slot-mapping')
})

test('晚到的派发审批和提交后的门禁不能补齐前置条件', () => {
  const f = fixture([worker('w'), node('h', 'HumanApproval', { action: 'dispatch' }), node('c', 'Commit'), gate()],
    [edge('t', 'w'), edge('w', 'h'), edge('h', 'c'), edge('c', 'g')])
  f.context.requiredNodeIds = ['h', 'g']
  rejects(compile(f.input, f.context), 'approval-bypass', 'gate-bypass')
})
