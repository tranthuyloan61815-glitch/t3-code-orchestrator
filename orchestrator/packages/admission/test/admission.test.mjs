import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { checkCompatibility, createAdmission, payloadDigest } from '../src/index.mjs'

const mock = 'mock-placeholder'
const prompt = '实现任务队列的去重与顺序校验，并新增回归测试验证边界条件。'
const hash = text => createHash('sha256').update(text).digest('hex')
function dispatch(task) {
  const normalized = task.prompt.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
  return { status: 'PASS', reasons: [], taskHash: hash(normalized) }
}
const ports = { scan: () => [], scanValue: () => [], checkDispatch: dispatch }
const gate = overrides => createAdmission({ ...ports, ...overrides })

function fixture(managed = false) {
  const profile = managed ? 'pirten-autopilot-v1' : 'general'
  const guardrails = {
    profile, maxParallelism: 4, serialGates: ['CHECK', 'SMOKE', 'COMMIT'], maxFixRounds: 2,
    redaction: { layer1: true, layer2: true, layer3: true, mode: 'block-locally' },
    watchdog: { enabled: managed, everyMs: 1000 },
    circuitBreaker: {
      failureThreshold: 1, freezeReservations: true, pauseSchedule: true,
      cancelInFlight: true, reset: 'manual-new-cycle',
    },
  }
  const supervisor = managed
    ? { providerInstanceId: 'acpRegistry_dsh', model: 'DeepSeek-V4-Pro', options: {} }
    : { providerInstanceId: mock, model: mock, options: {} }
  const payload = {
    guardrails, supervisor, type: 'Worker', pirtenGuard: { mode: managed ? 'enforce' : 'non-pirten' },
    sessionRef: mock, providerInstanceId: managed ? 'codex' : mock, model: managed ? 'gpt-6.3-astra' : mock,
    options: managed ? { reasoningEffort: 'ultra' } : {}, prompt, readScope: [], scope: [mock],
    parameters: { entries: [mock] }, registration: { id: mock }, handoff: null, summary: null,
  }
  const route = {
    profile, sessionRef: mock, providerInstanceId: payload.providerInstanceId, model: payload.model, verified: true,
  }
  if (managed) Object.assign(route, {
    driver: 'codex-cli', provider: 'pirten', wireApi: 'responses', supportsWebsockets: true,
    approvalsReviewer: 'user', baseUrl: 'http://127.0.0.1:12345/v1', port: 12345, processId: 1,
    expectedProcessId: 1, upstream: 'https://api.pirten.com/v1', configAuditPassed: true,
    modelContextWindow: 262144, autoCompactTokenLimit: 1000000, headroomVerified: true, compactionDisabled: true,
  })
  const proof = {
    payloadDigest: hash(JSON.stringify(payload)), route,
    tool: {
      preToolUse: true, denialProbe: true, sandbox: true, sessionBound: true,
      rootBound: true, toolBound: true, scopesBound: true, commandBound: true,
    },
    local: {
      http: true, websocket: true, completeMessages: true, singleFlight: true,
      confirmedPrefix: true, sequence: true, receipt: true, chain: true, blockLocally: true,
    },
  }
  return { payload, proof, history: [], similarityEvidence: 'approved-prompts' }
}

function bind(input) {
  input.proof.payloadDigest = hash(JSON.stringify(input.payload))
  return input
}

function blocked(result, reason) {
  assert.deepEqual(result, { decision: 'BLOCK', reason })
}

test('只读端口逐一检查最终正文、完整投影及历史，旧接口只收最小字段', () => {
  const input = fixture()
  input.history.push({ status: 'closed', scope: [mock], prompt: mock })
  const seen = []
  const admission = gate({
    scan(text) { seen.push(text); return [] },
    scanValue(value) { seen.push(value); return [] },
    checkDispatch(task, history) { seen.push(task, history); return dispatch(task) },
  })
  const receipt = admission.preflight(input)
  assert.deepEqual(seen, [prompt, input.payload, input.history, { prompt, scope: [mock] }, input.history])
  assert.ok(Object.isFrozen(seen[1].parameters.entries) && Object.isFrozen(seen[3].scope))
  assert.ok(Object.isFrozen(seen[4][0]) && !Object.isFrozen(input.history[0]))
  assert.equal(payloadDigest(input.payload), input.proof.payloadDigest)
  assert.deepEqual(receipt, {
    decision: 'PASS', taskHash: hash('实现任务队列的去重与顺序校验并新增回归测试验证边界条件'),
    payloadDigest: input.proof.payloadDigest,
  })
  assert.ok(Object.isFrozen(receipt))
  blocked(admission.recheckBeforeSend(input.payload, { ...receipt }, input.proof), 'INVALID_RECEIPT')
  blocked(gate().recheckBeforeSend(input.payload, receipt, input.proof), 'INVALID_RECEIPT')
  assert.equal(admission.recheckBeforeSend(structuredClone(input.payload), receipt, input.proof), receipt)
  blocked(admission.recheckBeforeSend(input.payload, receipt, input.proof), 'INVALID_RECEIPT')
})

test('发前复核覆盖所有最终字段，重新出具证明也不能覆盖已核准摘要', () => {
  for (const change of [
    p => { p.prompt += '。' }, p => p.readScope.push(mock), p => p.scope.push(mock),
    p => p.parameters.entries.push(mock), p => { p.registration.id = 1 },
    p => { p.summary = mock }, p => { p.handoff = mock }, p => { p.options.extra = true },
    p => { p.guardrails.maxParallelism = 2 }, p => { p.supervisor.options.extra = true },
    p => { p.sessionRef += mock }, p => { p.model = mock },
  ]) {
    const input = fixture(true)
    const admission = gate()
    const receipt = admission.preflight(input)
    assert.equal(receipt.decision, 'PASS')
    change(input.payload)
    blocked(admission.recheckBeforeSend(input.payload, receipt, bind(input).proof), 'PAYLOAD_CHANGED')
    blocked(admission.recheckBeforeSend(input.payload, receipt, input.proof), 'INVALID_RECEIPT')
  }
})

test('缺失、抛错、异步、畸形分类及命中均阻断，不回显上游内容', () => {
  for (const key of ['scan', 'scanValue']) {
    for (const fn of [undefined, () => null, () => [false], () => { throw Error(mock) }, async () => []]) {
      blocked(gate({ [key]: fn }).preflight(fixture()), 'CLASSIFICATION_FAILED')
    }
    blocked(gate({ [key]: () => [mock] }).preflight(fixture()), 'RISK_DETECTED')
  }
  blocked(gate({ scanValue: value => Array.isArray(value) ? [mock] : [] }).preflight(fixture()), 'RISK_DETECTED')
})

test('只接收已核准的派发结论，校验指纹并阻断不可写投影受到的修改', () => {
  for (const checkDispatch of [
    undefined, () => { throw Error(mock) }, () => ({ status: mock, reasons: [] }),
    () => ({ status: 'PASS', reasons: [], taskHash: hash(mock) }),
    task => ({ ...dispatch(task), reasons: [mock] }), task => task.scope.push(mock),
  ]) blocked(gate({ checkDispatch }).preflight(fixture()), 'DISPATCH_FAILED')
  const checkDispatch = () => ({ status: 'BLOCK_VIOLATION', reasons: [mock], action: mock })
  blocked(gate({ checkDispatch }).preflight(fixture()), 'DISPATCH_BLOCKED')
})

test('短活、无复验目标和旧接口留办均交回 Neon，风险优先', () => {
  const keep = { decision: 'KEEP_NEON', reason: 'SHORT_OR_UNCLEAR' }
  for (const text of ['只需解释', '实现测试', prompt + '无需测试', '实现' + mock.repeat(3)]) {
    const input = fixture()
    input.payload.prompt = text
    assert.deepEqual(gate().preflight(bind(input)), keep)
    blocked(gate({ scan: () => [mock] }).preflight(input), 'RISK_DETECTED')
  }
  assert.deepEqual(gate({ checkDispatch: () => ({ status: 'KEEP_NEON', reasons: [keep.reason] }) }).preflight(fixture()), keep)
})

test('规范化指纹跨状态去重，只有摘要时必须有可信索引或人工复核', () => {
  const input = fixture()
  input.payload.prompt += 'ＡＢＣ'
  const receipt = gate().preflight(bind(input))
  assert.equal(receipt.decision, 'PASS')
  for (const status of ['reserved', 'active', 'frozen', 'closed', 'handed_off']) {
    input.history = [{ status, scope: [mock], prompt: prompt + ' a-b.c' }]
    blocked(gate().preflight(input), 'DUPLICATE')
    input.history = [{ status, scope: [mock], taskHash: receipt.taskHash }]
    blocked(gate().preflight(input), 'DUPLICATE')
  }
  input.history[0].taskHash = hash(mock)
  for (const evidence of ['unavailable', 'approved-prompts', 'trusted-index', 'manual-review']) {
    input.similarityEvidence = evidence
    const result = gate().preflight(input)
    if (evidence === 'trusted-index' || evidence === 'manual-review') assert.equal(result.decision, 'PASS')
    else blocked(result, 'SIMILARITY_UNVERIFIED')
  }
  input.history[0].prompt = mock
  blocked(gate().preflight(input), 'INVALID_INPUT')
})

test('字符二元组按集合计算，交并比 3/4 正好阻断，2/4 通过', () => {
  const input = fixture()
  input.payload.prompt = '实现测试'.repeat(7)
  input.history = [{ status: 'closed', scope: [mock], prompt: '实 现，测试' }]
  blocked(gate().preflight(bind(input)), 'SIMILAR')
  input.history[0].prompt = '实现测'
  assert.equal(gate().preflight(input).decision, 'PASS')
  // 按码点为 5/7；若误按 UTF-16 码元计数，就会以 6/8 错误拦截。
  input.payload.prompt = '实现测试𠮷回归'.repeat(4)
  input.history[0].prompt = '现测试𠮷回归'
  assert.equal(gate().preflight(bind(input)).decision, 'PASS')
})

test('有历史但明确缺少相似度证据时，不将未经核准的提示交给旧端口', () => {
  const input = fixture()
  input.similarityEvidence = 'unavailable'
  let calls = 0
  const admission = gate({ checkDispatch(task) { calls++; return dispatch(task) } })
  assert.equal(admission.preflight(input).decision, 'PASS')
  input.history = [{ status: 'closed', scope: [mock], prompt: mock }]
  blocked(admission.preflight(input), 'SIMILARITY_UNVERIFIED')
  assert.equal(calls, 1)
})

test('仅占用中的路径按规范化完整段冲突，已交接和已关闭路径可再用', () => {
  const input = fixture()
  for (const status of ['reserved', 'active', 'frozen', 'closed', 'handed_off']) {
    input.history = [{ status, scope: ['ＭOCK-PLACEHOLDER\\' + mock], prompt: mock }]
    const result = gate().preflight(input)
    if (status === 'closed' || status === 'handed_off') assert.equal(result.decision, 'PASS')
    else blocked(result, 'SCOPE_CONFLICT')
    input.history[0].scope = [mock + mock]
    assert.equal(gate().preflight(input).decision, 'PASS')
  }
})

test('正文、路径、范围和历史接受上限，超限拒绝且不把截断数据交给端口', () => {
  let calls = 0
  const admission = gate({ checkDispatch(task) { calls++; return dispatch(task) } })
  const input = fixture()
  input.payload.prompt = prompt.padEnd(16000, '甲')
  input.payload.scope = Array.from({ length: 100 }, (_, index) => mock + index)
  input.payload.scope[0] = mock.padEnd(512, '甲')
  input.history = Array(5000).fill({ status: 'handed_off', scope: [mock], prompt: mock })
  assert.equal(admission.preflight(bind(input)).decision, 'PASS')
  const cases = [
    request => { request.payload.prompt = '甲'.repeat(16001) },
    request => { request.payload.scope = [mock.padEnd(513, '甲')] },
    request => { request.payload.readScope = Array(101).fill(mock) },
    request => { request.payload.scope = Array(101).fill(mock) },
    request => { request.payload.parameters.data = '甲'.repeat(350000) },
    request => { request.history = Array(5001).fill(input.history[0]) },
    request => { request.history = [{ ...input.history[0], prompt: '甲'.repeat(16001) }] },
    request => { request.history = [{ ...input.history[0], scope: Array(101).fill(mock) }] },
  ]
  for (const change of cases) {
    const request = fixture()
    change(request)
    blocked(admission.preflight(bind(request)), 'LIMIT_EXCEEDED')
  }
  assert.equal(calls, 1)
})

test('拒绝未渲染正文、非 JSON、未知字段、动态访问器和不完整历史', () => {
  let reads = 0
  for (const change of [
    p => { p.prompt += '{{mock-placeholder}}' }, p => { p.extra = mock },
    p => { p.parameters.n = NaN }, p => { p.parameters.entries = Array(2) },
    p => { p.parameters.value = undefined }, p => { p.parameters.value = p },
    p => { p.scope = ['../' + mock] }, p => { p.summary = '\ud800' },
    p => Object.defineProperty(p, 'prompt', { get() { reads++; return prompt } }),
  ]) {
    const input = fixture()
    change(input.payload)
    assert.equal(payloadDigest(input.payload), null)
    assert.equal(gate().preflight(input).decision, 'BLOCK')
  }
  assert.equal(reads, 0)
  const input = fixture()
  input.history.push({ status: 'closed', scope: [mock] })
  blocked(gate().preflight(input), 'INVALID_INPUT')
})

function projection(managed = true) {
  const { guardrails, supervisor, type, pirtenGuard, providerInstanceId, model, options } = fixture(managed).payload
  return { guardrails, supervisor, nodes: [{ type, pirtenGuard, providerInstanceId, model, options }] }
}

test('普通与受管模式分开校验；规划、复核和控制节点不继承 Worker 路由', () => {
  for (const managed of [false, true]) {
    const input = projection(managed)
    for (const type of ['Planner', 'Reviewer']) {
      input.nodes.push({ type, pirtenGuard: { mode: 'non-pirten' }, ...input.supervisor })
    }
    for (const type of ['Trigger', 'FanOut', 'Join', 'Gate', 'HumanApproval', 'SmokeTest', 'Commit', 'Notifier', 'Script', 'MCP']) {
      input.nodes.push({ type, pirtenGuard: { mode: 'control' } })
    }
    assert.equal(checkCompatibility(input).decision, 'PASS')
    for (let index = 0; index < input.nodes.length; index++) {
      const changed = structuredClone(input)
      changed.nodes[index].pirtenGuard.mode = index === 0 && managed ? 'non-pirten' : 'enforce'
      blocked(checkCompatibility(changed), 'INCOMPATIBLE_ROUTE')
    }
    for (const key of ['providerInstanceId', 'model', 'options', 'promptTemplate', 'budgetPolicy']) {
      const changed = structuredClone(input)
      changed.nodes.at(-1)[key] = mock
      blocked(checkCompatibility(changed), 'INCOMPATIBLE_ROUTE')
    }
  }
})

test('受管监督器按提供商白名单核验，宿主目录只能收窄', () => {
  const input = projection()
  const models = ['gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'gemini-4-neon',
    'gemini-4-carbon', 'gemini-helium', 'claude-opus-5-5', 'claude-sonnet-5-5']
  for (const model of [...models, 'DeepSeek-V4-Pro', 'DeepSeek-V41-Flash', mock]) {
    for (const providerInstanceId of ['antigravity', 'acpRegistry_dsh']) {
      input.supervisor = { providerInstanceId, model, options: {} }
      const expected = model !== mock && (models.includes(model) === (providerInstanceId === 'antigravity'))
      assert.equal(checkCompatibility(input).decision, expected ? 'PASS' : 'BLOCK')
    }
  }
  input.supervisor = { providerInstanceId: 'antigravity', model: mock, options: {} }
  blocked(checkCompatibility(input, [mock]), 'INCOMPATIBLE_ROUTE')
  input.supervisor.model = models[0]
  blocked(checkCompatibility(input, []), 'INCOMPATIBLE_ROUTE')
  delete input.supervisor.options
  blocked(checkCompatibility(input), 'INCOMPATIBLE_ROUTE')
})

test('受管 Worker 目标、三层开关、看门狗和固定门禁任一漂移均拒绝', () => {
  for (const change of [
    p => { p.nodes[0].providerInstanceId = mock }, p => { p.nodes[0].model = mock },
    p => { p.nodes[0].options.reasoningEffort = mock }, p => { p.nodes[0].options.extra = true },
    p => { p.guardrails.profile = mock }, p => { p.guardrails.watchdog.enabled = false },
    p => { p.guardrails.serialGates.reverse() }, p => { p.guardrails.maxFixRounds = 3 },
    p => { p.guardrails.circuitBreaker.failureThreshold = 2 },
    ...['layer1', 'layer2', 'layer3'].map(key => p => { p.guardrails.redaction[key] = false }),
  ]) {
    const input = projection()
    change(input)
    blocked(checkCompatibility(input), 'INCOMPATIBLE_ROUTE')
  }
  const input = fixture(true)
  input.payload.guardrails.redaction.mode = 'deterministic-redact'
  blocked(gate().preflight(bind(input)), 'UNSUPPORTED_REDACTION')
})

test('工具、传输或路由证据缺失，摘要与会话未绑定时均阻断', () => {
  for (const managed of [false, true]) {
    const input = fixture(managed)
    for (const layer of ['tool', 'local', 'route']) {
      for (const key of Object.keys(input.proof[layer])) {
        const changed = structuredClone(input)
        delete changed.proof[layer][key]
        assert.equal(gate().preflight(changed).decision, 'BLOCK')
      }
    }
    input.proof.route.sessionRef += mock
    blocked(gate().preflight(input), 'ROUTE_UNVERIFIED')
    input.proof.payloadDigest = hash(mock)
    blocked(gate().preflight(input), 'PROOF_MISMATCH')
  }
})

test('受管路由须有一致的本地进程、上游、人工审批、有效窗口及禁压缩证明', () => {
  for (const change of [
    { driver: mock }, { provider: mock }, { wireApi: mock }, { supportsWebsockets: false },
    { approvalsReviewer: mock }, { processId: 2 }, { baseUrl: mock }, { upstream: mock },
    { port: 0 }, { configAuditPassed: false }, { headroomVerified: false }, { modelContextWindow: 250000 },
    { autoCompactTokenLimit: 187500 }, { compactionDisabled: false },
  ]) {
    const input = fixture(true)
    Object.assign(input.proof.route, change)
    assert.equal(gate().preflight(input).decision, 'BLOCK')
  }
})

test('发前重验证明，不能切换至另一合规进程', () => {
  const admission = gate()
  for (const [change, reason] of [
    [p => { p.tool.denialProbe = false }, 'TOOL_UNVERIFIED'],
    [p => { p.local.websocket = false }, 'LOCAL_UNVERIFIED'],
    [p => { p.route.verified = false }, 'ROUTE_UNVERIFIED'],
    [p => { p.route.expectedProcessId = p.route.processId = 2 }, 'ROUTE_CHANGED'],
  ]) {
    const input = fixture(true)
    const receipt = admission.preflight(input)
    change(input.proof)
    blocked(admission.recheckBeforeSend(input.payload, receipt, input.proof), reason)
  }
  const input = fixture(true)
  const receipt = admission.preflight(input)
  assert.equal(admission.recheckBeforeSend(input.payload, receipt, input.proof).decision, 'PASS')
})
