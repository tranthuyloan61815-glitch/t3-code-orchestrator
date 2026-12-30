import { types } from 'node:util'

export const MAX_BYTES = 1024 * 1024
export const MAX_DEPTH = 64
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const child = (path, key) => path + '/' + String(key).replaceAll('~', '~0').replaceAll('/', '~1')

export class BlueprintError extends Error {
  constructor(code, message, path = '') {
    super(message)
    this.name = 'BlueprintError'
    this.code = code
    this.path = path
  }
}

function fail(code, message, path) {
  throw new BlueprintError(code, message, path)
}

function locate(error, text, offset) {
  const lines = text.slice(0, offset).split(/\r\n?|\n/u)
  error.line = lines.length
  error.column = lines.at(-1).length + 1
  return error
}

function readText(input, maxBytes) {
  if (typeof input === 'string') {
    if (input.length > maxBytes || encoder.encode(input).length > maxBytes) {
      fail('size', '输入超过字节上限')
    }
    // 先验原文，避免孤立码元和相邻的转义序列在解码后恰好组成一对。
    if (!input.isWellFormed()) {
      throw locate(new BlueprintError('unicode', '原文含有未配对的代理码元'),
        input, input.search(/[\ud800-\udfff]/u))
    }
    return input
  }
  if (!types.isUint8Array(input)) fail('input', '输入必须为 JSON 文本或 UTF-8 字节序列')
  if (input.byteLength > maxBytes) fail('size', '输入超过字节上限')
  try {
    return decoder.decode(input)
  } catch {
    fail('utf8', '输入不是有效的 UTF-8 字节序列')
  }
}

function checkNumber(value, path) {
  if (!Number.isFinite(value) || Object.is(value, -0) ||
      (Number.isInteger(value) && !Number.isSafeInteger(value))) {
    fail('number', '数值必须有限、可安全表示且不能是负零', path)
  }
}

// 比较十进制有效数字和小数点位置，允许 1.0、10e-1 等等价写法。
function decimal(value) {
  const [mantissa, exponent = '0'] = value.split(/[Ee]/u)
  const [whole, fraction = ''] = mantissa.split('.')
  const digits = (whole + fraction).replace(/^-?0*/u, '')
  if (!digits) return '0'
  const power = Number(exponent) - fraction.length + digits.length
  let end = digits.length
  while (digits[end - 1] === '0') end--
  return digits.slice(0, end) + 'e' + power
}

function checkString(value, path) {
  if (!value.isWellFormed()) fail('unicode', '字符串含有未配对的代理码元', path)
}

// 在写入对象之前比较解转义后的键，记录每个值的位置供结构校验复用。
function parseText(text, locations, maxDepth) {
  let offset = 0
  const numeric = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y
  const space = () => {
    while (/[ \t\r\n]/u.test(text[offset])) offset++
  }
  function string(path) {
    const start = offset++
    while (offset < text.length) {
      const current = text[offset]
      if (current === '"') {
        const value = JSON.parse(text.slice(start, ++offset))
        checkString(value, path)
        return value
      }
      if (current === '\\') {
        offset++
        if (text[offset] === 'u') {
          for (let i = 0; i < 4; i++) {
            offset++
            if (offset >= text.length || !/[0-9a-f]/iu.test(text[offset])) {
              fail('syntax', '无效的 Unicode 转义', path)
            }
          }
        } else if (offset >= text.length || !'"\\/bfnrt'.includes(text[offset])) {
          fail('syntax', '无效的字符串转义', path)
        }
      } else if (text.charCodeAt(offset) < 32) {
        fail('syntax', '字符串内的控制字符必须转义', path)
      }
      offset++
    }
    fail('syntax', '字符串缺少结束引号', path)
  }
  function read(path, depth) {
    space()
    locations.set(path, offset)
    const token = text[offset]
    if (token === '"') return string(path)
    if (token === '{' || token === '[') {
      if (depth >= maxDepth) fail('depth', '嵌套层数超过上限', path)
      const array = token === '['
      const end = array ? ']' : '}'
      const result = array ? [] : {}
      offset++
      space()
      if (text[offset] !== end) {
        for (;;) {
          if (array) {
            result.push(read(child(path, result.length), depth + 1))
          } else {
            if (text[offset] !== '"') fail('syntax', '对象键必须用双引号包围', path)
            const start = offset
            const key = string(path)
            const next = child(path, key)
            if (Object.hasOwn(result, key)) {
              offset = start
              fail('duplicate-key', '对象含有重复键', next)
            }
            space()
            if (text[offset] !== ':') fail('syntax', '对象键后缺少冒号', next)
            offset++
            Object.defineProperty(result, key, {
              value: read(next, depth + 1), writable: true, configurable: true, enumerable: true,
            })
          }
          space()
          if (text[offset] === end) break
          if (text[offset] !== ',') fail('syntax', '缺少分隔符或结束符', path)
          offset++
          space()
        }
      }
      offset++
      return result
    }
    for (const literal of ['true', 'false', 'null']) {
      if (text.startsWith(literal, offset)) {
        offset += literal.length
        return JSON.parse(literal)
      }
    }
    numeric.lastIndex = offset
    const raw = numeric.exec(text)?.[0]
    if (!raw) fail('syntax', '缺少有效的 JSON 值', path)
    const number = Number(raw)
    checkNumber(number, path)
    if (decimal(raw) !== decimal(String(number))) fail('number', '数值转换会损失精度', path)
    offset += raw.length
    return number
  }
  try {
    const value = read('', 0)
    space()
    if (offset !== text.length) fail('syntax', '根值后有多余内容')
    return value
  } catch (error) {
    throw locate(error, text, offset)
  }
}

// 对象输入单独检查数据描述符，不调用取值器、转换钩子或代理。
function copyJson(input, { maxBytes = MAX_BYTES, maxDepth = MAX_DEPTH } = {}) {
  const ancestors = new Set()
  let remaining = maxBytes
  function charge(count, path) {
    remaining -= count
    if (remaining < 0) fail('size', '输入超过字节上限', path)
  }
  function measure(value, path) {
    if (typeof value === 'string') {
      if (value.length > remaining) fail('size', '输入超过字节上限', path)
      checkString(value, path)
    }
    charge(encoder.encode(JSON.stringify(value)).length, path)
  }
  function copy(value, path, depth) {
    if (value === null || typeof value !== 'object') {
      if (typeof value === 'number') checkNumber(value, path)
      else if (value !== null && typeof value !== 'string' && typeof value !== 'boolean') {
        fail('value', '存在 JSON 无法表示的值', path)
      }
      measure(value, path)
      return value
    }
    if (depth >= maxDepth) fail('depth', '嵌套层数超过上限', path)
    if (ancestors.has(value)) fail('cycle', '不能序列化循环引用', path)
    if (types.isProxy(value)) fail('value', '不能序列化代理对象', path)
    const array = Array.isArray(value)
    if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype)) {
      fail('value', '只接受普通对象和数组', path)
    }
    const keys = Reflect.ownKeys(value)
    if (array && keys.length !== value.length + 1) fail('value', '数组不可缺项或附带属性', path)
    ancestors.add(value)
    const result = array ? [] : {}
    charge(2, path)
    let index = 0
    for (const key of keys) {
      if (array && key === 'length') continue
      if (typeof key !== 'string' || (array && key !== String(index))) {
        fail('value', '存在不能序列化的键或数组缺项', path)
      }
      if (index++) charge(1, path)
      if (!array) {
        measure(key, path)
        charge(1, path)
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      const next = child(path, key)
      if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
        fail('value', '必须为可枚举的数据字段', next)
      }
      Object.defineProperty(result, key, {
        value: copy(descriptor.value, next, depth + 1), writable: true, configurable: true, enumerable: true,
      })
    }
    ancestors.delete(value)
    return result
  }
  return copy(input, '', 0)
}

function object(value, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('type', '需要对象', path)
}

function record(required, optional = {}) {
  return (value, path) => {
    object(value, path)
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(required, key) && !Object.hasOwn(optional, key)) {
        fail('unknown-field', '存在未声明的字段', child(path, key))
      }
    }
    for (const [key, check] of Object.entries(required)) {
      if (!Object.hasOwn(value, key)) fail('required', '缺少必填字段', child(path, key))
      check(value[key], child(path, key))
    }
    for (const [key, check] of Object.entries(optional)) {
      if (Object.hasOwn(value, key)) check(value[key], child(path, key))
    }
  }
}

const oneOf = (...allowed) => (value, path) => {
  if (value === undefined) fail('required', '缺少必填字段', path)
  if (!allowed.includes(value)) fail('enum', '字段取值不在允许范围内', path)
}
const bool = oneOf(true, false)
const bounded = (min, max, integer = true) => (value, path) => {
  if (!Number.isFinite(value) || (integer && !Number.isSafeInteger(value)) || value < min || value > max) {
    fail('range', '数值类型或范围不符合要求', path)
  }
}
const stringOf = (max, min = 1, pattern) => (value, path) => {
  if (typeof value !== 'string' || value.length > max * 2 || (min && !value.trim())) {
    fail('string', '需要长度符合要求的字符串', path)
  }
  const size = Array.from(value).length
  if (size < min || size > max || (pattern && !pattern.test(value))) {
    fail('string', '字符串长度或格式不符合要求', path)
  }
}
const list = (item, min, max, unique = false) => (value, path) => {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    fail('array', '数组类型或长度不符合要求', path)
  }
  const seen = new Set()
  value.forEach((entry, index) => {
    const next = child(path, index)
    item(entry, next)
    if (unique) {
      const key = typeof entry === 'object' ? JSON.stringify([entry.id, entry.version]) : entry
      if (seen.has(key)) fail('duplicate', '数组元素重复', next)
      seen.add(key)
    }
  })
}
const dictionary = (item, max, keyCheck) => (value, path) => {
  object(value, path)
  if (Object.keys(value).length > max) fail('range', '键数量超出上限', path)
  for (const [key, entry] of Object.entries(value)) {
    keyCheck(key, child(path, key))
    item(entry, child(path, key))
  }
}

const id = stringOf(128, 1, /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u)
const variableKey = stringOf(64, 1, /^[A-Za-z_][A-Za-z0-9_-]*$/u)
const title = stringOf(160)
const positive = bounded(1, Number.MAX_SAFE_INTEGER)
const duration = bounded(1, 86_400_000)
const ref = record({ id, version: positive })
const variableRef = record({ variable: variableKey })
const coordinate = bounded(-1_000_000, 1_000_000, false)
const point = record({ x: coordinate, y: coordinate })
const dimension = bounded(1, 1_000_000, false)
const group = record({ id, name: title, position: point, width: dimension, height: dimension, collapsed: bool })
const canvas = record({
  viewport: record({ x: coordinate, y: coordinate, zoom: bounded(0.01, 100, false) }),
  groups: list(group, 0, 256, true),
})
const scalars = {
  string: stringOf(16000, 0),
  number: bounded(-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, false),
  boolean: bool,
}
function scalar(value, path) {
  if (!Object.hasOwn(scalars, typeof value)) fail('type', '仅允许字符串、数字或布尔值', path)
  scalars[typeof value](value, path)
}
const extensions = dictionary((value, path) => {
  if (typeof value === 'string') stringOf(1024, 0)(value, path)
  else scalar(value, path)
}, 64, id)
function variable(value, path) {
  object(value, path)
  const kind = oneOf(...Object.keys(scalars))
  kind(value.type, child(path, 'type'))
  record({ type: kind, required: bool }, { label: title, default: scalars[value.type] })(value, path)
}
const args = dictionary((value, path) => {
  if (typeof value === 'object') variableRef(value, path)
  else scalar(value, path)
}, 64, variableKey)
const outputTypes = { status: 'string', findingCount: 'number', passed: 'boolean', approved: 'boolean' }
const outputRef = record({ nodeId: id, field: oneOf(...Object.keys(outputTypes)) })
function operand(value, path) {
  object(value, path)
  if (Object.hasOwn(value, 'variable')) variableRef(value, path)
  else outputRef(value, path)
}
function predicate(value, path) {
  record({
    left: operand, op: oneOf('eq', 'ne', 'gt', 'gte', 'lt', 'lte'),
    right: (right, next) => typeof right === 'object' ? operand(right, next) : scalar(right, next),
  })(value, path)
  // 变量类型交给图检查；已知输出与字面量在此即可确认。
  const left = outputTypes[value.left.field]
  const right = typeof value.right === 'object' ? outputTypes[value.right.field] : typeof value.right
  if ((left && right && left !== right) ||
      (!['eq', 'ne'].includes(value.op) && [left, right].some(kind => kind && kind !== 'number'))) {
    fail('type', '谓词运算符与操作数类型不匹配', path)
  }
}
function condition(value, path) {
  object(value, path)
  if (value.op === 'all' || value.op === 'any') {
    record({ op: oneOf('all', 'any'), tests: list(predicate, 1, 32) })(value, path)
  } else record({ op: oneOf('always', 'otherwise') })(value, path)
}
const edge = record({
  id, source: id, target: id, sourceHandle: id, targetHandle: id, condition,
}, { label: title, waypoints: list(point, 0, 256), extensions })

function timestamp(value, path) {
  const pattern = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])[Tt](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u
  stringOf(64, 1, pattern)(value, path)
  const [, year, month, day] = value.match(pattern).map(Number)
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  if (day > [0, 31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month]) {
    fail('date', '日期不存在', path)
  }
}
const triggers = {
  manual: {},
  interval: { everyMs: bounded(1000, 31_536_000_000) },
  fixed_time: {
    timeOfDay: stringOf(5, 5, /^(?:[01]\d|2[0-3]):[0-5]\d$/u),
    weekdays: list(bounded(0, 6), 1, 7, true),
  },
  once: { runAt: timestamp },
  webhook: { sourceRef: ref, dedupeSeconds: bounded(1, 86400) },
}
function trigger(value, path) {
  object(value, path)
  const kind = oneOf(...Object.keys(triggers))
  kind(value.type, child(path, 'type'))
  record({ type: kind, ...triggers[value.type] })(value, path)
}

const pathEntry = stringOf(1024, 1, /^(?!.*\{\{)[^\u0000-\u001f]+$/u)
const scope = min => list(pathEntry, min, 100, true)
const descriptions = list(stringOf(2000), 1, 100, true)
const references = list(ref, 1, 100, true)
const permitKey = ['auth', 'orization'].join('')
const params = {
  Trigger: trigger,
  Planner: record({ output: oneOf('task-plan', 'scope-review'), maxTasks: bounded(1, 16) }),
  Worker: record({ acceptance: descriptions, testRefs: references }),
  Reviewer: record({ reviewOf: list(id, 1, 100, true), criteria: descriptions, blocking: bool }),
  FanOut: record({ joinId: id, limit: bounded(1, 16) }),
  Join: record({ fanOutId: id, waitFor: oneOf('all-selected') }),
  Gate: record({ checks: references, exclusive: oneOf(true) }),
  HumanApproval: record({
    action: oneOf('dispatch', 'continue', 'commit', 'extension'),
    timeoutMs: duration, onTimeout: oneOf('deny'),
  }),
  SmokeTest: record({ suiteRef: ref, exclusive: oneOf(true) }),
  Commit: record({
    paths: scope(1), messageTemplate: stringOf(2000), localOnly: oneOf(true), [permitKey]: oneOf('explicit'),
  }),
  Notifier: record({
    channelRef: ref, event: oneOf('completion', 'approval', 'handoff', 'circuit'), summaryOnly: oneOf(true),
  }),
  Script: record({ scriptRef: ref, arguments: args }),
  MCP: record({ serverRef: ref, tool: id, arguments: args }),
}

const option = (value, path) => typeof value === 'boolean' ? bool(value, path) : stringOf(1024, 0)(value, path)
const modelFields = {
  providerInstanceId: id, model: stringOf(256), options: dictionary(option, 64, id),
}
const modelTarget = record(modelFields)
const managedTarget = {
  providerInstanceId: oneOf('codex'), model: oneOf('gpt-6.3-astra'),
  options: record({ reasoningEffort: oneOf('ultra') }),
}
const defaultRetry = record({
  onEngineeringFailure: oneOf('stop', 'request-rework'), maxCorrections: oneOf(0), automationRetries: oneOf(0),
})
const selfCorrect = record({
  onEngineeringFailure: oneOf('self-correct'), maxCorrections: oneOf(1, 2), automationRetries: oneOf(0),
})
function workerRetry(value, path) {
  if (value?.onEngineeringFailure === 'self-correct') selfCorrect(value, path)
  else defaultRetry(value, path)
}
function serialGates(value, path) {
  const order = ['CHECK', 'SMOKE', 'COMMIT']
  if (!Array.isArray(value) || value.length !== order.length || value.some((gate, i) => gate !== order[i])) {
    fail('enum', '串行门禁的顺序必须为检查、冒烟、提交', path)
  }
}
function guardrails(value, path) {
  object(value, path)
  const enabled = value.profile === 'pirten-autopilot-v1' ? oneOf(true) : bool
  record({
    profile: oneOf('general', 'pirten-autopilot-v1'), maxParallelism: bounded(1, 16), serialGates,
    redaction: record({
      layer1: enabled, layer2: enabled, layer3: enabled, mode: oneOf('block-locally', 'deterministic-redact'),
    }),
    maxFixRounds: oneOf(2),
    circuitBreaker: record({
      failureThreshold: oneOf(1), freezeReservations: oneOf(true), pauseSchedule: oneOf(true),
      cancelInFlight: oneOf(true), reset: oneOf('manual-new-cycle'),
    }),
    watchdog: record({ enabled, everyMs: duration }),
  })(value, path)
}

const antigravityModels = [
  'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'gemini-4-neon', 'gemini-4-carbon',
  'gemini-helium', 'claude-opus-5-5', 'claude-sonnet-5-5',
]
function checkSupervisor(value, path, managed) {
  modelTarget(value, path)
  if (!managed) return
  if (value.providerInstanceId === 'acpRegistry_dsh') {
    oneOf('DeepSeek-V4-Pro', 'DeepSeek-V41-Flash')(value.model, child(path, 'model'))
    return
  }
  if (value.providerInstanceId !== 'antigravity' || !antigravityModels.includes(value.model)) {
    fail('supervisor', '监督模型未通过受管目录核验', path)
  }
}

const budgetPolicy = record({
  calls: bounded(1, 100), assistantTurns: bounded(1, 100), inputTokens: bounded(1, 250000), timeoutMs: duration,
})
function node(managed) {
  return (value, path) => {
    object(value, path)
    const kind = oneOf(...Object.keys(params))
    kind(value.type, child(path, 'type'))
    const worker = value.type === 'Worker'
    const model = worker || value.type === 'Planner' || value.type === 'Reviewer'
    const enforced = managed && worker
    const writable = worker || value.type === 'Script' || value.type === 'MCP'
    const fields = {
      id, type: kind, name: title, position: point, readScope: scope(0),
      writeScope: writable ? scope(worker ? 1 : 0) : list(pathEntry, 0, 0),
      isolation: oneOf('shared', 'worktree'), retryPolicy: worker ? workerRetry : defaultRetry,
      pirtenGuard: record({ mode: oneOf(enforced ? 'enforce' : model ? 'non-pirten' : 'control') }),
      params: params[value.type],
    }
    if (model) Object.assign(fields, enforced ? managedTarget : modelFields, {
      promptTemplate: stringOf(16000), budgetPolicy,
    })
    record(fields, { groupId: id, presetRef: ref, extensions })(value, path)
  }
}

function checkBlueprint(value, path) {
  object(value, path)
  const managed = value.guardrails?.profile === 'pirten-autopilot-v1'
  record({
    schemaVersion: oneOf(1), id, name: title, tags: list(stringOf(64), 0, 64, true),
    variables: dictionary(variable, 128, variableKey),
    supervisor: (target, next) => checkSupervisor(target, next, managed),
    guardrails, canvas, nodes: list(node(managed), 2, 512, true), edges: list(edge, 1, 2048, true),
  }, { description: stringOf(4096, 0), extensions })(value, path)
}

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) freeze(entry)
    Object.freeze(value)
  }
  return value
}

function byId(items, path) {
  if (!Array.isArray(items)) fail('array', '视图缺少实体列表', path)
  const result = new Map()
  for (const item of items) {
    if (!item || typeof item.id !== 'string' || result.has(item.id)) fail('id', '视图标识缺失或重复', path)
    result.set(item.id, item)
  }
  return result
}

function origin(node, groups) {
  if (!Object.hasOwn(node, 'groupId')) return { x: 0, y: 0 }
  const group = groups.get(node.groupId)
  if (!group) fail('group', '视图中找不到所属分组', '/canvas/groups')
  return group.position
}

export function toCanvas(blueprint, options) {
  const source = freeze(validate(blueprint, options))
  const { viewport, groups } = structuredClone(source.canvas)
  const index = byId(groups, '/canvas/groups')
  const nodes = source.nodes.map(node => {
    const base = origin(node, index)
    const position = { x: node.position.x - base.x, y: node.position.y - base.y }
    const view = { id: node.id, position, hidden: index.get(node.groupId)?.collapsed ?? false }
    if (Object.hasOwn(node, 'groupId')) view.groupId = node.groupId
    return view
  })
  const edges = source.edges.map(edge => {
    const { id, source, target, sourceHandle, targetHandle, waypoints } = edge
    const view = { id, source, target, sourceHandle, targetHandle }
    if (waypoints !== undefined) view.waypoints = structuredClone(waypoints)
    return view
  })
  return { source, viewport, groups, nodes, edges }
}

// 视图可以自行排序。按原文档的稳定标识回写，只更新画布拥有的字段。
function ordered(original, changes, path, update) {
  const index = byId(changes, path)
  if (index.size !== original.length) fail('id', '视图实体数量已改变', path)
  return original.map(item => {
    if (!index.has(item.id)) fail('id', '视图与源文档的标识不匹配', path)
    return update(item, index.get(item.id))
  })
}
function optionalField(target, view, key) {
  if (Object.hasOwn(view, key)) target[key] = view[key]
  else delete target[key]
}

export function fromCanvas(view, options) {
  const result = validate(view.source, options)
  const oldGroups = byId(result.canvas.groups, '/canvas/groups')
  result.canvas.viewport = view.viewport
  result.canvas.groups = ordered(result.canvas.groups, view.groups, '/canvas/groups', (_, item) => item)
  const newGroups = byId(result.canvas.groups, '/canvas/groups')
  result.nodes = ordered(result.nodes, view.nodes, '/nodes', (node, change) => {
    const before = origin(node, oldGroups)
    const after = origin(change, newGroups)
    optionalField(node, change, 'groupId')
    for (const axis of ['x', 'y']) {
      const local = change.position?.[axis]
      if (!Number.isFinite(local)) fail('range', '节点坐标无效', '/nodes')
      // 未编辑的轴直接保留世界坐标，避免浮点数相减再相加产生漂移。
      if (before[axis] !== after[axis] || local !== node.position[axis] - before[axis]) {
        node.position[axis] = local + after[axis]
      }
    }
    return node
  })
  result.edges = ordered(result.edges, view.edges, '/edges', (edge, change) => {
    for (const key of ['source', 'target', 'sourceHandle', 'targetHandle']) edge[key] = change[key]
    optionalField(edge, change, 'waypoints')
    return edge
  })
  return validate(result, options)
}

// 表单直接编辑独立的规范文档副本，提交时统一校验。
export const toForm = validate
export const fromForm = validate

const limitsSchema = record({}, { maxBytes: bounded(1, MAX_BYTES), maxDepth: bounded(1, MAX_DEPTH) })
function limitsOf(options = {}) {
  limitsSchema(options, '')
  return { maxBytes: options.maxBytes ?? MAX_BYTES, maxDepth: options.maxDepth ?? MAX_DEPTH }
}

export function validate(blueprint, options) {
  const copy = copyJson(blueprint, limitsOf(options))
  checkBlueprint(copy, '')
  return copy
}

function invalid(error) {
  if (!(error instanceof BlueprintError)) throw error
  const { code, message, path, line, column } = error
  const issue = { code, path, message }
  if (line !== undefined) Object.assign(issue, { line, column })
  return { status: 'invalid', issues: [issue] }
}

function unpack(source) {
  if (typeof source === 'string' || types.isUint8Array(source)) return source
  if (types.isProxy(source)) fail('input', '来源必须是普通对象')
  object(source, '')
  if (Object.getPrototypeOf(source) !== Object.prototype) fail('input', '来源必须是普通对象')
  for (const key of Reflect.ownKeys(source)) {
    const descriptor = Object.getOwnPropertyDescriptor(source, key)
    if (typeof key !== 'string' || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
      fail('input', '来源必须使用可枚举的数据字段')
    }
  }
  const key = Object.hasOwn(source, 'bytes') ? 'bytes' : 'text'
  record({
    format: oneOf('json'),
    [key]: value => {
      if (key === 'bytes' ? !types.isUint8Array(value) : typeof value !== 'string') {
        fail('input', '来源字段与输入类型不符', child('', key))
      }
    },
  })(source, '')
  return source[key]
}

// 结构错误定位到具体字段；缺项定位到该字段的父对象。
function parseDocument(source, options, check) {
  const { maxBytes, maxDepth } = limitsOf(options)
  const text = readText(unpack(source), maxBytes)
  const locations = new Map()
  const value = parseText(text, locations, maxDepth)
  try {
    return check(value)
  } catch (error) {
    let path = error.path
    while (path && !locations.has(path)) path = path.slice(0, path.lastIndexOf('/'))
    throw locate(error, text, locations.get(path) ?? 0)
  }
}

export function decode(source, options) {
  try {
    return parseDocument(source, options, value => {
      object(value, '')
      if (Number.isSafeInteger(value.schemaVersion) && value.schemaVersion > 1) {
        return { status: 'read-only', schemaVersion: value.schemaVersion, source }
      }
      checkBlueprint(value, '')
      return { status: 'valid', blueprint: value }
    })
  } catch (error) {
    return { ...invalid(error), source }
  }
}

export function encode(blueprint, format = 'json') {
  try {
    oneOf('json')(format, '/format')
    return { status: 'valid', text: JSON.stringify(validate(blueprint)) }
  } catch (error) {
    return invalid(error)
  }
}

export function migrate(future) {
  // 尚无从更高版本到版本一的无损转换；绝不直接改写版本号。
  return {
    ...invalid(new BlueprintError('migration', '尚未登记该版本的无损迁移规则', '/schemaVersion')),
    source: future.source,
  }
}

export function updateDraft(previous, source, options) {
  const result = decode(source, options)
  if (result.status === 'valid') return { ...result, source, publishable: true }
  return { ...result, blueprint: previous, publishable: false }
}

export function projectVersion(blueprint, revision) {
  const snapshot = validate(blueprint)
  positive(revision, '/revision')
  return freeze({ id: snapshot.id, revision, blueprint: snapshot })
}

function checkVersion(value) {
  record({ id, revision: positive, blueprint: checkBlueprint })(value, '')
  if (value.id !== value.blueprint.id) fail('id', '版本标识与蓝图不一致', '/id')
  return freeze(value)
}

export function decodeVersion(source, options) {
  return parseDocument(source, options, checkVersion)
}

export function encodeVersion(version) {
  return JSON.stringify(checkVersion(copyJson(version)))
}

function requireValue(values, key, path) {
  if (!Object.hasOwn(values, key)) fail('missing-value', '引用的变量未声明或未提供值', path)
  return values[key]
}

function checkTemplate(template, values, path, max) {
  let position = 0
  let count = 0
  for (const match of template.matchAll(/\{\{([^{}]+)\}\}/gu)) {
    const literal = template.slice(position, match.index)
    if (/\{\{|\}\}/u.test(literal) || literal.endsWith('{')) fail('template', '变量占位格式错误', path)
    const key = match[1]
    variableKey(key, path)
    const replacement = String(requireValue(values, key, path))
    if (/\{\{|\}\}/u.test(replacement)) fail('template', '禁止递归插值', path)
    count += Array.from(literal).length + Array.from(replacement).length
    if (count > max) fail('range', '变量替换后正文超过长度上限', path)
    position = match.index + match[0].length
    if (template[position] === '}') fail('template', '变量占位格式错误', path)
  }
  const rest = template.slice(position)
  if (/\{\{|\}\}/u.test(rest)) fail('template', '变量占位未解析', path)
  if (count + Array.from(rest).length > max) fail('range', '变量替换后正文超过长度上限', path)
}

export function bind(blueprint, supplied = {}) {
  try {
    const { variables, nodes } = validate(blueprint)
    const input = copyJson(supplied)
    object(input, '')
    for (const key of Object.keys(input)) {
      if (!Object.hasOwn(variables, key)) fail('unknown-variable', '提供了未声明的变量', child('', key))
    }
    const pairs = []
    for (const [key, definition] of Object.entries(variables)) {
      const path = child('/variables', key)
      const value = Object.hasOwn(input, key) ? input[key] : definition.default
      if (value === undefined) {
        if (definition.required) fail('missing-value', '缺少必需的变量值', path)
        continue
      }
      scalars[definition.type](value, path)
      pairs.push([key, value])
    }
    const values = Object.fromEntries(pairs)
    nodes.forEach((node, index) => {
      const path = child('/nodes', index)
      if (Object.hasOwn(node, 'promptTemplate')) {
        checkTemplate(node.promptTemplate, values, path + '/promptTemplate', 16000)
      }
      if (node.type === 'Commit') {
        checkTemplate(node.params.messageTemplate, values, path + '/params/messageTemplate', 2000)
      }
      if (node.type === 'MCP' || node.type === 'Script') {
        for (const [key, arg] of Object.entries(node.params.arguments)) {
          if (typeof arg === 'object') requireValue(values, arg.variable, child(path + '/params/arguments', key))
        }
      }
    })
    return { status: 'valid', values }
  } catch (error) {
    return invalid(error)
  }
}

export const codec = Object.freeze({ decode, encode, migrate, bind })
