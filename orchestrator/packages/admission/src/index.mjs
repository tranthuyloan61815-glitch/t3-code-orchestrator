import { createHash } from 'node:crypto'
import { types } from 'node:util'

// 与 M00 的范围预检及旧派发入口一致。旧入口只通过宿主注入。
const statuses = ['reserved', 'active', 'frozen', 'closed', 'handed_off']
const profiles = ['general', 'pirten-autopilot-v1']
const maxBytes = 1024 * 1024
const sha256 = value => createHash('sha256').update(value, 'utf8').digest('hex')
const nonempty = value => typeof value === 'string' && value.trim().length > 0
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const block = reason => Object.freeze({ decision: 'BLOCK', reason })
const keep = Object.freeze({ decision: 'KEEP_NEON', reason: 'SHORT_OR_UNCLEAR' })

class Rejection extends Error {}
function requireThat(condition, reason = 'INVALID_INPUT') {
  if (!condition) throw new Rejection(reason)
}

function fields(value, names) {
  return record(value) && Object.keys(value).length === names.length &&
    names.every(name => Object.hasOwn(value, name))
}

// 固定普通 JSON 的自有数据属性，拒绝访问器、稀疏数组和序列化时会丢失或变形的值。
// 按实际 UTF-8 编码累计体积，在越界处停止，不把截断的投影交给分类器。
function snapshot(input) {
  let remaining = maxBytes
  function count(size) {
    remaining -= size
    requireThat(remaining >= 0, 'LIMIT_EXCEEDED')
  }
  function copy(value, depth) {
    requireThat(depth <= 64, 'LIMIT_EXCEEDED')
    if (value === null || typeof value !== 'object') {
      if (typeof value === 'string') {
        requireThat(value.length <= remaining, 'LIMIT_EXCEEDED')
        requireThat(value.isWellFormed())
      } else {
        requireThat(value === null || typeof value === 'boolean' ||
          (Number.isFinite(value) && !Object.is(value, -0)))
      }
      count(Buffer.byteLength(JSON.stringify(value)))
      return value
    }
    requireThat(!types.isProxy(value))
    const array = Array.isArray(value)
    const proto = Object.getPrototypeOf(value)
    requireThat(array ? proto === Array.prototype : proto === Object.prototype || proto === null)
    const keys = Reflect.ownKeys(value)
    if (array) requireThat(keys.pop() === 'length' && keys.length === value.length)
    count(2 + Math.max(0, keys.length - 1))
    const result = array ? [] : {}
    for (const key of keys) {
      requireThat(typeof key === 'string' && key.isWellFormed())
      const property = Object.getOwnPropertyDescriptor(value, key)
      requireThat(property.enumerable && Object.hasOwn(property, 'value'))
      if (array) {
        requireThat(key === String(result.length))
        result.push(copy(property.value, depth + 1))
      } else {
        count(Buffer.byteLength(JSON.stringify(key)) + 1)
        Object.defineProperty(result, key, { value: copy(property.value, depth + 1), enumerable: true })
      }
    }
    return Object.freeze(result)
  }
  return copy(input, 0)
}

function normalize(prompt) {
  requireThat(nonempty(prompt))
  requireThat(prompt.length <= 16000, 'LIMIT_EXCEEDED')
  const text = prompt.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
  requireThat(text.length > 0)
  return text
}

function paths(scope, allowEmpty = false) {
  requireThat(Array.isArray(scope) && (allowEmpty || scope.length > 0))
  requireThat(scope.length <= 100, 'LIMIT_EXCEEDED')
  return scope.map(path => {
    requireThat(nonempty(path))
    requireThat(path.length <= 512, 'LIMIT_EXCEEDED')
    const name = path.normalize('NFKC').toLowerCase().replaceAll('\\', '/').replace(/\/$/, '')
    requireThat(!/[:*?"<>|\x00-\x1f]/.test(name) &&
      name.split('/').every(part => part && part.trim() === part && !part.endsWith('.')))
    return name
  })
}

const controls = ['Trigger', 'FanOut', 'Join', 'Gate', 'HumanApproval', 'SmokeTest', 'Commit', 'Notifier', 'Script', 'MCP']
const antigravity = ['gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'gemini-4-neon',
  'gemini-4-carbon', 'gemini-helium', 'claude-opus-5-5', 'claude-sonnet-5-5']
const modelFields = ['providerInstanceId', 'model', 'options', 'promptTemplate', 'budgetPolicy']
const optionsValid = options => record(options) &&
  Object.values(options).every(item => typeof item === 'boolean' || typeof item === 'string')
const targetValid = target => record(target) && nonempty(target.providerInstanceId) && nonempty(target.model)

function compatible({ guardrails, supervisor, nodes }, catalog) {
  const { profile, redaction, watchdog, serialGates, circuitBreaker } = guardrails
  const managed = profile === 'pirten-autopilot-v1'
  if (!profiles.includes(profile) || !targetValid(supervisor) || !optionsValid(supervisor.options) ||
      !Array.isArray(nodes) || !nodes.length ||
      !Number.isSafeInteger(guardrails.maxParallelism) || guardrails.maxParallelism < 1 ||
      guardrails.maxFixRounds !== 2 || !Array.isArray(serialGates) || serialGates.length !== 3 ||
      !['CHECK', 'SMOKE', 'COMMIT'].every((gate, index) => serialGates[index] === gate) ||
      circuitBreaker.failureThreshold !== 1 || circuitBreaker.freezeReservations !== true ||
      circuitBreaker.pauseSchedule !== true || circuitBreaker.cancelInFlight !== true ||
      circuitBreaker.reset !== 'manual-new-cycle' || !Number.isSafeInteger(watchdog.everyMs) || watchdog.everyMs <= 0 ||
      ![redaction.layer1, redaction.layer2, redaction.layer3, watchdog.enabled].every(flag =>
        typeof flag === 'boolean' && (!managed || flag)) ||
      !['block-locally', 'deterministic-redact'].includes(redaction.mode)) return false
  if (managed) {
    const allowed = supervisor.providerInstanceId === 'antigravity'
      ? antigravity.includes(supervisor.model) && Array.isArray(catalog) && catalog.includes(supervisor.model)
      : supervisor.providerInstanceId === 'acpRegistry_dsh' &&
        ['DeepSeek-V4-Pro', 'DeepSeek-V41-Flash'].includes(supervisor.model)
    if (!allowed) return false
  }
  return nodes.every(node => {
    const mode = node.pirtenGuard?.mode
    if (controls.includes(node.type)) return mode === 'control' && !modelFields.some(key => Object.hasOwn(node, key))
    if (!targetValid(node) || !optionsValid(node.options)) return false
    if (node.type === 'Planner' || node.type === 'Reviewer') return mode === 'non-pirten'
    if (node.type !== 'Worker') return false
    if (!managed) return mode === 'non-pirten'
    return mode === 'enforce' && node.providerInstanceId === 'codex' && node.model === 'gpt-6.3-astra' &&
      fields(node.options, ['reasoningEffort']) && node.options.reasoningEffort === 'ultra'
  })
}

// 仅检查脱敏的路由投影，不能用兼容结论代替单次派发证明。
export function checkCompatibility(input, antigravityModels = antigravity) {
  try {
    if (compatible(snapshot(input), snapshot(antigravityModels))) return Object.freeze({ decision: 'PASS' })
  } catch {
    // 丢弃输入异常，避免透传外部文本。
  }
  return block('INCOMPATIBLE_ROUTE')
}

function validatePayload(payload) {
  requireThat(fields(payload, ['guardrails', 'supervisor', 'type', 'pirtenGuard', 'sessionRef',
    'providerInstanceId', 'model', 'options', 'prompt',
    'readScope', 'scope', 'parameters', 'registration', 'handoff', 'summary']))
  requireThat(payload.type === 'Worker' && record(payload.guardrails) && record(payload.supervisor) &&
    fields(payload.pirtenGuard, ['mode']) && optionsValid(payload.options) &&
    [payload.sessionRef, payload.providerInstanceId, payload.model].every(nonempty) &&
    record(payload.parameters) && record(payload.registration) &&
    [payload.handoff, payload.summary].every(value => value === null || nonempty(value)))
  const text = normalize(payload.prompt)
  requireThat(!/\{\{|\}\}/.test(payload.prompt), 'UNRENDERED_PROMPT')
  paths(payload.readScope, true)
  return { text, scope: paths(payload.scope), digest: sha256(JSON.stringify(payload)) }
}

// 摘要覆盖最终投影的完整 JSON 字节（含键序）；任务指纹则只覆盖规范化正文。
export function payloadDigest(payload) {
  try {
    return validatePayload(snapshot(payload)).digest
  } catch {
    return null
  }
}

function bigrams(text) {
  const pairs = new Set()
  let previous
  for (const char of text) {
    if (previous !== undefined) pairs.add(previous + char)
    previous = char
  }
  return pairs
}

function similar(left, right) {
  let common = 0
  for (const pair of right) if (left.has(pair)) common++
  const union = left.size + right.size - common
  return union > 0 && common / union >= 0.75
}

function checkHistory(history, evidence, text, taskHash, scope) {
  requireThat(Array.isArray(history))
  requireThat(history.length <= 5000, 'LIMIT_EXCEEDED')
  requireThat(['approved-prompts', 'trusted-index', 'manual-review', 'unavailable'].includes(evidence))
  requireThat(history.length === 0 || evidence !== 'unavailable', 'SIMILARITY_UNVERIFIED')
  const pairs = bigrams(text)
  for (const entry of history) {
    const hasPrompt = fields(entry, ['status', 'scope', 'prompt'])
    requireThat((hasPrompt || fields(entry, ['status', 'scope', 'taskHash'])) && statuses.includes(entry.status))
    const prior = paths(entry.scope)
    if (hasPrompt) {
      const other = normalize(entry.prompt)
      requireThat(sha256(other) !== taskHash, 'DUPLICATE')
      requireThat(!similar(pairs, bigrams(other)), 'SIMILAR')
    } else {
      requireThat(typeof entry.taskHash === 'string' && /^[a-f0-9]{64}$/.test(entry.taskHash))
      requireThat(entry.taskHash !== taskHash, 'DUPLICATE')
      requireThat(evidence === 'trusted-index' || evidence === 'manual-review', 'SIMILARITY_UNVERIFIED')
    }
    if (entry.status !== 'closed' && entry.status !== 'handed_off') {
      requireThat(!scope.some(a => prior.some(b =>
        a === b || a.startsWith(b + '/') || b.startsWith(a + '/'))), 'SCOPE_CONFLICT')
    }
  }
}

function proven(evidence, checks) {
  return fields(evidence, checks) && checks.every(check => evidence[check] === true)
}

function checkProof(payload, digest, proof, catalog) {
  const { guardrails, supervisor, sessionRef, providerInstanceId, model } = payload
  requireThat(compatible({ guardrails, supervisor, nodes: [payload] }, catalog), 'INCOMPATIBLE_ROUTE')
  requireThat(guardrails.redaction.mode === 'block-locally', 'UNSUPPORTED_REDACTION')
  requireThat(fields(proof, ['payloadDigest', 'tool', 'local', 'route']) &&
    proof.payloadDigest === digest, 'PROOF_MISMATCH')
  requireThat(proven(proof.tool, ['preToolUse', 'denialProbe', 'sandbox', 'sessionBound',
    'rootBound', 'toolBound', 'scopesBound', 'commandBound']), 'TOOL_UNVERIFIED')
  requireThat(proven(proof.local, ['http', 'websocket', 'completeMessages', 'singleFlight',
    'confirmedPrefix', 'sequence', 'receipt', 'chain', 'blockLocally']), 'LOCAL_UNVERIFIED')
  const { route } = proof
  const common = ['profile', 'sessionRef', 'providerInstanceId', 'model', 'verified']
  requireThat(record(route) && route.verified === true && route.profile === guardrails.profile &&
    route.sessionRef === sessionRef && route.providerInstanceId === providerInstanceId &&
    route.model === model, 'ROUTE_UNVERIFIED')
  if (guardrails.profile === 'general') {
    requireThat(fields(route, common), 'ROUTE_UNVERIFIED')
  } else {
    requireThat(fields(route, [...common, 'driver', 'provider', 'wireApi', 'supportsWebsockets',
      'approvalsReviewer', 'baseUrl', 'port', 'processId', 'expectedProcessId', 'upstream',
      'configAuditPassed', 'modelContextWindow', 'autoCompactTokenLimit', 'headroomVerified',
      'compactionDisabled']), 'ROUTE_UNVERIFIED')
    requireThat(route.driver === 'codex-cli' && route.provider === 'pirten' &&
      route.wireApi === 'responses' && route.supportsWebsockets === true && route.approvalsReviewer === 'user' &&
      Number.isInteger(route.port) && route.port > 0 && route.port <= 65535 &&
      route.baseUrl === 'http://127.0.0.1:' + route.port + '/v1' &&
      Number.isSafeInteger(route.processId) && route.processId > 0 && route.processId === route.expectedProcessId &&
      route.upstream === 'https://api.pirten.com/v1' && route.configAuditPassed === true, 'ROUTE_UNVERIFIED')
    requireThat(Number.isSafeInteger(route.modelContextWindow) && route.modelContextWindow > 250000 &&
      route.autoCompactTokenLimit === 1000000 && route.headroomVerified === true &&
      route.compactionDisabled === true, 'COMPACTION_RISK')
  }
  // 即使新路由本身合规，也不能在同一次尝试中替换已核准的进程或目标。
  return sha256(JSON.stringify(route, Object.keys(route).sort()))
}

function substantial(prompt, text) {
  const short = /只(?:需|要)?(?:查|看|解释|回答|改一行|修正错别字)|不用(?:改代码|测试|工具)|无需(?:测试|修改)|仅(?:查询|解释|回复)|\b(?:typo|just explain|no tests?)\b/i
  const edit = /修复|实现|重构|修改|改造|开发|新增|迁移|优化|\b(?:fix|implement|refactor|migrate|build)\b/i
  const verify = /测试|验证|回归|断言|复验|补测|\b(?:test[s]?|verify|regression)\b/i
  return text.length >= 24 && !short.test(prompt) && edit.test(prompt) && verify.test(prompt)
}

// 注入端口与旧接口同为同步调用，拒绝缺失、异步或格式异常的结果。
function invoke(fn, args, reason) {
  try {
    const result = fn(...args)
    if (types.isPromise(result)) {
      result.catch(() => {})
      throw new Rejection(reason)
    }
    return snapshot(result)
  } catch {
    throw new Rejection(reason)
  }
}

function classify(fn, input) {
  const categories = invoke(fn, [input], 'CLASSIFICATION_FAILED')
  requireThat(Array.isArray(categories) && categories.every(nonempty), 'CLASSIFICATION_FAILED')
  requireThat(!categories.length, 'RISK_DETECTED')
}

function rejection(error) {
  return block(error instanceof Rejection ? error.message : 'INVALID_INPUT')
}

export function createAdmission({ scan, scanValue, checkDispatch, antigravityModels = antigravity } = {}) {
  const pending = new WeakMap()
  const catalog = snapshot(antigravityModels)

  function preflight(input) {
    try {
      const request = snapshot(input)
      requireThat(fields(request, ['payload', 'history', 'similarityEvidence', 'proof']))
      const { payload, history, similarityEvidence, proof } = request
      const { text, scope, digest } = validatePayload(payload)
      const taskHash = sha256(text)
      const route = checkProof(payload, digest, proof, catalog)
      checkHistory(history, similarityEvidence, text, taskHash, scope)
      classify(scan, payload.prompt)
      classify(scanValue, payload)
      classify(scanValue, history)
      const task = Object.freeze({ prompt: payload.prompt, scope: payload.scope })
      const verdict = invoke(checkDispatch, [task, history], 'DISPATCH_FAILED')
      requireThat(record(verdict) && Array.isArray(verdict.reasons), 'DISPATCH_FAILED')
      if (verdict.status === 'BLOCK_VIOLATION') return block('DISPATCH_BLOCKED')
      if (verdict.status === 'KEEP_NEON' && verdict.reasons.length === 1 &&
          verdict.reasons[0] === 'SHORT_OR_UNCLEAR') return keep
      requireThat(verdict.status === 'PASS' && verdict.reasons.length === 0 &&
        verdict.taskHash === taskHash, 'DISPATCH_FAILED')
      if (!substantial(payload.prompt, text)) return keep
      const receipt = Object.freeze({ decision: 'PASS', taskHash, payloadDigest: digest })
      pending.set(receipt, route)
      return receipt
    } catch (error) {
      return rejection(error)
    }
  }

  function recheckBeforeSend(payload, receipt, proof) {
    if (!pending.has(receipt)) return block('INVALID_RECEIPT')
    const route = pending.get(receipt)
    pending.delete(receipt)
    try {
      const actual = snapshot(payload)
      const digest = sha256(JSON.stringify(actual))
      requireThat(digest === receipt.payloadDigest, 'PAYLOAD_CHANGED')
      requireThat(checkProof(actual, digest, snapshot(proof), catalog) === route, 'ROUTE_CHANGED')
      return receipt
    } catch (error) {
      return rejection(error)
    }
  }

  return Object.freeze({ preflight, recheckBeforeSend })
}
