import test from 'node:test'
import assert from 'node:assert/strict'
import {
  bind, codec, decode, decodeVersion, encode, encodeVersion, fromCanvas, fromForm,
  MAX_BYTES, MAX_DEPTH, projectVersion, toCanvas, toForm, updateDraft, validate,
} from '../src/index.mjs'

const marker = 'mock-placeholder'
const permitKey = ['auth', 'orization'].join('')
const ref = { id: marker, version: 2 }
const target = { providerInstanceId: marker, model: marker, options: { mode: marker, enabled: false } }
const budgetPolicy = { calls: 100, assistantTurns: 100, inputTokens: 250000, timeoutMs: 60000 }
const argumentMap = { count: { variable: 'count' }, label: marker, enabled: false, weight: 0 }
const parameters = {
  Trigger: { type: 'manual' },
  Planner: { output: 'task-plan', maxTasks: 4 },
  Worker: { acceptance: [marker], testRefs: [ref] },
  Reviewer: { reviewOf: ['Worker'], criteria: [marker], blocking: true },
  FanOut: { joinId: 'Join', limit: 4 },
  Join: { fanOutId: 'FanOut', waitFor: 'all-selected' },
  Gate: { checks: [ref], exclusive: true },
  HumanApproval: { action: 'commit', timeoutMs: 2000, onTimeout: 'deny' },
  SmokeTest: { suiteRef: ref, exclusive: true },
  Commit: { paths: [marker], messageTemplate: marker, localOnly: true, [permitKey]: 'explicit' },
  Notifier: { channelRef: ref, event: 'completion', summaryOnly: true },
  Script: { scriptRef: ref, arguments: argumentMap },
  MCP: { serverRef: ref, tool: marker, arguments: argumentMap },
}

function fixture() {
  const nodes = Object.entries(parameters).map(([type, params], index) => {
    const model = ['Worker', 'Planner', 'Reviewer'].includes(type)
    const node = {
      id: type, type, name: marker, params, position: { x: index * 23, y: -index - 1 },
      isolation: 'shared', readScope: [], writeScope: type === 'Worker' ? [marker] : [],
      retryPolicy: { onEngineeringFailure: 'stop', maxCorrections: 0, automationRetries: 0 },
      pirtenGuard: { mode: model ? 'non-pirten' : 'control' },
    }
    if (model) Object.assign(node, target, { promptTemplate: '{{mock-placeholder}}', budgetPolicy })
    if (type === 'Worker') Object.assign(node, {
      presetRef: ref, groupId: marker, position: { x: 0.1, y: 3.75 },
      retryPolicy: { onEngineeringFailure: 'self-correct', maxCorrections: 2, automationRetries: 0 },
      extensions: { weight: 0.25, label: marker, flag: false },
    })
    return node
  })
  const edge = {
    id: 'edge-2', source: 'Trigger', target: 'Worker', sourceHandle: 'out', targetHandle: 'in',
    condition: { op: 'always' },
  }
  const conditional = {
    ...edge, id: 'edge-1', source: 'Worker', target: 'Reviewer', label: marker,
    extensions: {}, waypoints: [{ x: 5, y: -5 }, { x: 0.5, y: 0 }],
    condition: { op: 'all', tests: [
      { left: { nodeId: 'Worker', field: 'findingCount' }, op: 'gte', right: { variable: 'count' } },
      { left: { nodeId: 'Worker', field: 'passed' }, op: 'eq', right: false },
    ] },
  }
  // 分离共用的夹具引用，避免一次变更影响其他节点。
  return JSON.parse(JSON.stringify({
    schemaVersion: 1, id: marker, name: marker, description: '', tags: ['tag-2', 'tag-1'],
    variables: {
      [marker]: { type: 'string', required: true, default: marker, label: marker },
      count: { type: 'number', required: true, default: 0 },
      flag: { type: 'boolean', required: false, default: false },
      extra: { type: 'string', required: false },
    },
    supervisor: target,
    guardrails: {
      profile: 'general', maxParallelism: 4, serialGates: ['CHECK', 'SMOKE', 'COMMIT'],
      redaction: { layer1: false, layer2: false, layer3: false, mode: 'block-locally' },
      maxFixRounds: 2,
      circuitBreaker: {
        failureThreshold: 1, freezeReservations: true, pauseSchedule: true, cancelInFlight: true,
        reset: 'manual-new-cycle',
      },
      watchdog: { enabled: false, everyMs: 60000 },
    },
    canvas: {
      viewport: { x: -123.75, y: 0, zoom: 0.75 },
      groups: [{
        id: marker, name: marker, position: { x: 100000, y: -10 }, height: 60, width: 100, collapsed: true,
      }],
    },
    nodes, edges: [edge, conditional], extensions: { note: marker, zero: 0, empty: '', active: false },
  }))
}

function bad(result, code) {
  assert.equal(result.status, 'invalid')
  assert.equal(result.issues.length, 1)
  if (code) assert.equal(result.issues[0].code, code)
  return result.issues[0]
}

test('十三种节点经对象、文本和 UTF-8 字节往返保持完整值', () => {
  const value = fixture()
  const result = codec.encode(value, 'json')
  assert.equal(result.status, 'valid')
  const bytes = new TextEncoder().encode(result.text)
  for (const source of [result.text, bytes, { format: 'json', bytes }, { format: 'json', text: result.text }]) {
    assert.deepEqual(codec.decode(source), { status: 'valid', blueprint: value })
  }
  assert.deepEqual(validate(value), value)
})

test('根、嵌套、数组、转义等价键均在后键处拒绝', () => {
  const cases = [
    ['{"name":1,"name":2}', '/name'],
    ['{"a":[{"b":1,"\\u0062":2}]}', '/a/0/b'],
    ['{"a":{"a/b":1,"a\\/b":1}}', '/a/a~1b'],
    ['{"😀":1,"\\ud83d\\ude00":1}', '/😀'],
    ['{"__proto__":1,"__proto__":2}', '/__proto__'],
  ]
  for (const [source, path] of cases) assert.equal(bad(decode(source), 'duplicate-key').path, path)
  const issue = bad(decode('{\r\n  "x": {},\r\n  "x": null}'), 'duplicate-key')
  assert.deepEqual([issue.line, issue.column], [3, 3])
})

test('严格 UTF-8、代理码元、语法和非对象根值', () => {
  for (const raw of [[0xc0, 0xaf], [0xe2, 0x82], [0xed, 0xa0, 0x80], [0x80]]) {
    bad(decode(Uint8Array.from(raw)), 'utf8')
  }
  for (const source of ['\ufeff{}', '{', '{"a":1,}', '[1,]', '01', '1.', '+1', '1e-', '1e1e1',
    '{"a":NaN}', '"\\x00"', '"\\u001g"', '"\n"', '{"a":1}{}', '{}\u00a0', '"abc\\']) {
    bad(decode(source), 'syntax')
  }
  for (const source of ['null', 'false', '[]', '0', '"mock-placeholder"']) bad(decode(source), 'type')
  for (const source of ['"\\udc00"', '"\ud800"', '{"\\ud800":1}', '"\ud800\\udc00"', '"\\ud800\udc00"']) {
    bad(decode(source), 'unicode')
  }
  bad(decode({ format: 'json', bytes: '{}' }), 'input')
  bad(decode({ format: 'json', get text() { throw new Error('不应读取该属性') } }), 'input')
  bad(decode({ format: 'yaml', text: '{}' }))
})

test('字节和深度上限均含边界，过限不得截断', () => {
  const value = fixture()
  value.name = '示例'
  const text = JSON.stringify(value)
  const bytes = new TextEncoder().encode(text)
  assert.equal(decode(bytes, { maxBytes: bytes.length }).status, 'valid')
  bad(decode(text, { maxBytes: bytes.length - 1 }), 'size')
  bad(decode(bytes, { maxBytes: bytes.length - 1 }), 'size')
  assert.deepEqual(validate(value, { maxBytes: bytes.length }), value)
  assert.throws(() => validate(value, { maxBytes: bytes.length - 1 }), { code: 'size' })
  assert.equal(decode('{"schemaVersion":2,"a":[]}', { maxDepth: 2 }).status, 'read-only')
  bad(decode('{"schemaVersion":2,"a":[]}', { maxDepth: 1 }), 'depth')
  bad(decode('['.repeat(MAX_DEPTH + 1)), 'depth')
  bad(decode(' '.repeat(MAX_BYTES + 1)), 'size')
  bad(decode('{}', { maxDepth: 0 }), 'range')
})

test('拒绝负零、舍入、溢出、下溢和不安全整数，接受等价十进制', () => {
  const text = JSON.stringify(fixture())
  const number = raw => decode(text.replace('"zero":0', '"zero":' + raw))
  for (const raw of ['-0', '-0.0e4', '1e309', '1e-400', '9007199254740992',
    '9007199254740993', '1.00000000000000001', '0.10000000000000001']) bad(number(raw), 'number')
  for (const raw of ['0e10000', '1.000', '0.00001', '-1.2e+2', '1.23e-5', '1e-7', '9007199254740991']) {
    assert.equal(number(raw).blueprint.extensions.zero, Number(raw))
  }
})

test('对象入口拒绝无法无损序列化的属性，且不触发取值器', () => {
  const value = fixture()
  const cyclic = {}
  cyclic.self = cyclic
  const hidden = Object.defineProperty({}, 'x', { value: true })
  let touched = false
  const getter = { get x() { touched = true; return 1 } }
  const proxy = new Proxy({}, { ownKeys() { touched = true; return [] } })
  for (const unsupported of [undefined, -0, NaN, Infinity, 1n, Symbol(), () => {}, '\ud800',
    Object.create(null), new Date(), cyclic, hidden, getter, proxy, { [Symbol()]: 1 }, Array(2),
    Object.assign([], { extra: 1 }), { toJSON() { touched = true } }]) {
    value.extensions = { unsupported }
    bad(encode(value))
  }
  assert.equal(touched, false)
})

test('逐类拒绝缺少参数、非本类型参数、未声明节点字段和缺少模型字段', () => {
  const value = fixture()
  for (const node of value.nodes) {
    const original = node.params
    for (const key of Object.keys(original)) {
      node.params = { ...original }
      delete node.params[key]
      bad(encode(value), 'required')
    }
    node.params = { ...original, extra: marker }
    bad(encode(value), 'unknown-field')
    node.params = original
    node.extra = marker
    bad(encode(value), 'unknown-field')
    delete node.extra
    for (const key of ['providerInstanceId', 'model', 'options', 'promptTemplate', 'budgetPolicy']) {
      if (Object.hasOwn(node, key)) {
        const saved = node[key]
        delete node[key]
        bad(encode(value), 'required')
        node[key] = saved
      } else {
        node[key] = marker
        bad(encode(value), 'unknown-field')
        delete node[key]
      }
    }
  }
})

test('触发方式互斥，校验时刻、真实日期和星期唯一性', () => {
  const value = fixture()
  for (const params of [
    { type: 'manual' }, { type: 'interval', everyMs: 60000 },
    { type: 'fixed_time', timeOfDay: '23:59', weekdays: [0, 6] },
    { type: 'once', runAt: '2024-02-29T10:45:00+08:00' },
    { type: 'webhook', sourceRef: ref, dedupeSeconds: 10 },
  ]) {
    value.nodes[0].params = params
    assert.equal(encode(value).status, 'valid')
  }
  for (const params of [
    { type: 'manual', everyMs: 1 }, { type: 'interval', everyMs: 0 },
    { type: 'fixed_time', timeOfDay: '24:00', weekdays: [1] },
    { type: 'fixed_time', timeOfDay: '15:00', weekdays: [0, 0] },
    { type: 'fixed_time', timeOfDay: '15:00', weekdays: [7] },
    { type: 'once', runAt: '2023-02-29T10:45:00Z' }, { type: 'once', runAt: '2024-02-29' },
    { type: 'webhook', sourceRef: ref, dedupeSeconds: -1 },
  ]) {
    value.nodes[0].params = params
    bad(encode(value))
  }
})

test('拒绝未知字段、重复标识、混合类型、空必填集合和越界值', () => {
  for (const mutate of [
    v => { v.revision = 1 }, v => { v.schemaVersion = 0 }, v => { v.nodes.length = 1 },
    v => { v.nodes[1].id = v.nodes[0].id }, v => { v.edges = [] },
    v => { v.edges[0].id = v.edges[1].id }, v => { v.canvas.groups.push(v.canvas.groups[0]) },
    v => { v.variables.count.default = '0' }, v => { v.supervisor.options.extra = 1 },
    v => { v.canvas.viewport.zoom = 0 }, v => { v.canvas.groups[0].height = -1 },
    v => { v.nodes[0].position.x = 1e8 }, v => { v.nodes[0].readScope = Array(101).fill(marker) },
    v => { v.nodes[2].writeScope = [] }, v => { v.nodes[3].writeScope.push(marker) },
    v => { v.nodes[2].retryPolicy.automationRetries = 1 }, v => { v.nodes[1].retryPolicy = v.nodes[2].retryPolicy },
    v => { v.nodes[2].budgetPolicy.inputTokens++ }, v => { v.nodes[2].budgetPolicy.calls++ },
    v => { v.nodes[2].budgetPolicy.assistantTurns++ }, v => { v.nodes[2].promptTemplate = 'x'.repeat(16001) },
    v => { v.nodes[2].params.acceptance = [] }, v => { v.nodes[2].presetRef.version = 0 },
    v => { v.nodes[4].params.limit = 17 }, v => { v.nodes[6].params.exclusive = false },
    v => { v.nodes[9].params[permitKey] = marker }, v => { v.nodes[10].params.event = marker },
    v => { v.nodes[12].params.arguments.count = { nodeId: marker } },
    v => { v.guardrails.maxParallelism = 17 }, v => { v.guardrails.serialGates.reverse() },
    v => { v.guardrails.circuitBreaker.failureThreshold = 2 },
    v => { v.edges[0].condition.tests = [] }, v => { v.edges[0].extensions = { x: null } },
    v => { v.edges[1].condition.tests = Array(33).fill(v.edges[1].condition.tests[0]) },
    v => { v.edges[1].condition.tests[0].right = false }, v => { v.edges[1].condition.tests[1].op = 'lt' },
    v => { v.edges[1].condition.tests[1].left.field = marker }, v => { v.extensions.extra = {} },
    v => { v.edges[1].waypoints[0].z = 0 }, v => { v.tags.push(v.tags[0]) },
  ]) {
    const value = fixture()
    mutate(value)
    bad(encode(value))
    bad(decode(JSON.stringify(value)))
  }
})

test('受管档固定目标与监督模型，三层检查和看门狗必须启用', () => {
  const value = fixture()
  value.guardrails.profile = 'pirten-autopilot-v1'
  Object.assign(value.guardrails.redaction, { layer1: true, layer2: true, layer3: true })
  value.guardrails.watchdog.enabled = true
  Object.assign(value.nodes[2], {
    providerInstanceId: 'codex', model: 'gpt-6.3-astra', options: { reasoningEffort: 'ultra' },
    pirtenGuard: { mode: 'enforce' },
  })
  for (const [providerInstanceId, model] of [
    ['acpRegistry_dsh', 'DeepSeek-V4-Pro'], ['acpRegistry_dsh', 'DeepSeek-V41-Flash'],
    ['antigravity', 'gemini-pro-orchestrator-neon'], ['antigravity', 'claude-sonnet-5-5'],
  ]) {
    value.supervisor = { providerInstanceId, model, options: {} }
    assert.deepEqual(validate(value), value)
  }
  for (const change of [
    v => { v.supervisor.model = marker }, v => { v.nodes[2].options.extra = true },
    v => { v.nodes[2].model = marker }, v => { v.nodes[2].providerInstanceId = marker },
    v => { v.nodes[2].pirtenGuard.mode = 'non-pirten' }, v => { v.nodes[3].pirtenGuard.mode = 'enforce' },
    v => { v.guardrails.watchdog.enabled = false },
    ...['layer1', 'layer2', 'layer3'].map(key => v => { v.guardrails.redaction[key] = false }),
  ]) {
    const next = structuredClone(value)
    change(next)
    bad(encode(next))
  }
})

test('画布和表单独立编辑，折叠、视图排序、浮点坐标及可选项保持不变', () => {
  const value = fixture()
  const view = toCanvas(value)
  const worker = view.nodes.find(node => node.id === 'Worker')
  assert.equal(worker.hidden, true)
  assert.equal(worker.position.y, 13.75)
  view.nodes.reverse()
  view.edges.reverse()
  worker.selected = true
  assert.deepEqual(fromForm(toForm(fromCanvas(view))), value)
  const form = toForm(value)
  form.nodes[2].options.enabled = true
  assert.equal(value.nodes[2].options.enabled, false)
  assert.equal(fromForm(form).nodes[2].options.enabled, true)
  worker.position.y = 20
  view.edges[0].waypoints = []
  view.edges[1].targetHandle = marker
  view.groups[0].collapsed = false
  const edited = fromCanvas(view)
  const expected = fixture()
  expected.nodes[2].position.y = 10
  expected.edges[1].waypoints = []
  expected.edges[0].targetHandle = marker
  expected.canvas.groups[0].collapsed = false
  assert.deepEqual(decode(encode(edited).text).blueprint, expected)
  view.groups[0].position.y = 10
  assert.equal(fromCanvas(view).nodes[2].position.y, 30)
  view.nodes.pop()
  assert.throws(() => fromCanvas(view), { code: 'id' })
  assert.deepEqual(value, fixture())
})

test('版本投影冻结深层快照，外壳字段不进入本体', () => {
  const value = fixture()
  const version = projectVersion(value, 3)
  value.nodes[2].position.x = 1
  assert.deepEqual(version, { id: marker, revision: 3, blueprint: fixture() })
  assert.throws(() => { version.blueprint.nodes.pop() }, TypeError)
  const restored = decodeVersion(encodeVersion(version))
  assert.deepEqual(restored, version)
  assert.equal(Object.isFrozen(restored.blueprint.edges[1].waypoints[0]), true)
  assert.throws(() => projectVersion(value, -1), { code: 'range' })
  assert.throws(() => encodeVersion({ ...version, extra: true }), { code: 'unknown-field' })
  assert.throws(() => decodeVersion('{"revision":1,"revision":2}'), { code: 'duplicate-key' })
})

test('错误草稿保留原文与上一画布，高版本只读，修复时整份替换', () => {
  const previous = fixture()
  const raw = '{\n  "schemaVersion": 1,\n  "extra": true\n}'
  const draft = updateDraft(previous, raw)
  const issue = bad(draft, 'unknown-field')
  assert.deepEqual([issue.path, issue.line, issue.column], ['/extra', 3, 12])
  assert.equal(draft.source, raw)
  assert.equal(draft.blueprint, previous)
  assert.equal(draft.publishable, false)
  const future = updateDraft(previous, '{"schemaVersion":2, "extra":true}')
  assert.equal(future.status, 'read-only')
  assert.equal(future.publishable, false)
  assert.equal(future.blueprint, previous)
  assert.equal(codec.migrate(future).source, future.source)
  bad(codec.migrate(future), 'migration')
  const next = updateDraft(previous, JSON.stringify({ ...previous, description: marker }))
  assert.equal(next.publishable, true)
  assert.equal(next.blueprint.description, marker)
  assert.equal(previous.description, '')
})

test('绑定保留标量类型并优先使用显式值，拒绝缺项、递归和超长插值', () => {
  const value = fixture()
  assert.deepEqual(bind(value, { flag: true, count: 0 }), {
    status: 'valid', values: { [marker]: marker, count: 0, flag: true },
  })
  bad(bind(value, { count: '0' }))
  bad(bind(value, { missing: marker }), 'unknown-variable')
  bad(bind(value, { [marker]: '{{count}}' }), 'template')
  value.nodes[1].promptTemplate = '{{mock-placeholder}}{{mock-placeholder}}'
  bad(bind(value, { [marker]: 'x'.repeat(8001) }), 'range')
  value.nodes[1].promptTemplate = '{{extra}}'
  bad(bind(value), 'missing-value')
  value.nodes[1].promptTemplate = '{{missing'
  bad(bind(value), 'template')
  delete value.variables.count.default
  bad(bind(value), 'missing-value')
})
