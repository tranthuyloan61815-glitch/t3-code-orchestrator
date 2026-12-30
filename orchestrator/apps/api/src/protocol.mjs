import { createHash, randomUUID } from 'node:crypto'
import { API_ROUTES } from '../../../spec/api.ts'
import { EVENT_TYPES } from '../../../spec/events.ts'

const failures = {
  forbidden: [403, '请核对本机来源和当前项目权限。'],
  state_conflict: [409, '请刷新资源，确认当前状态允许该操作。'],
  request_id_conflict: [409, '请求号已用于其他内容，请为新命令使用新请求号。'],
  stale_version: [412, '请重新读取资源或集合首页，使用对应版本和实体标签。'],
  invalid_structure: [422, '请检查请求字段、类型、格式与大小。'],
  invalid_semantics: [422, '请核对提交内容、引用版本与约束。'],
}

class Rejection extends Error {
  constructor(category, pointer) {
    super(failures[category][1])
    this.category = category
    this.pointer = pointer
  }
}

export function requireThat(ok, category = 'invalid_structure', pointer = null) {
  if (!ok) throw new Rejection(category, pointer)
}

// 异常消息、请求内容与客户端提供的字段名均不进入错误响应。
export function errorResponse(error) {
  const known = error instanceof Rejection
  const category = known ? error.category : 'state_conflict'
  const [status, suggestion] = failures[category]
  return { status, body: {
    category, pointer: known ? error.pointer : null,
    visibleNodeIds: [], suggestion, correlationId: randomUUID(),
  } }
}

export const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
export const nonempty = value => typeof value === 'string' && value.trim().length > 0
export const natural = value => Number.isSafeInteger(value) && value >= 0
export const strings = value => Array.isArray(value) && value.every(nonempty)
export const oneOf = (...values) => value => values.includes(value)
export const select = (value, keys) => Object.fromEntries(
  keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]),
)

export function fields(value, rules, prefix = '') {
  requireThat(isRecord(value) && Object.keys(value).every(key => Object.hasOwn(rules, key)))
  for (const [name, test] of Object.entries(rules)) {
    requireThat(Object.hasOwn(value, name) && test(value[name]), 'invalid_structure', prefix + '/' + name)
  }
}

const resource = value => {
  fields(value, { id: nonempty, revision: natural }, '/blueprint')
  return true
}
const format = oneOf('json', 'yaml')
const role = oneOf('Planner', 'Worker', 'Reviewer')
const scalar = value => value === null || ['boolean', 'string'].includes(typeof value) || Number.isFinite(value)
const bindings = value => isRecord(value) && Object.values(value).every(scalar)
const check = { blueprint: isRecord, draftSeq: natural, bindings, baseRevision: nonempty }
const commands = {
  createBlueprint: { blueprint: isRecord },
  updateBlueprint: { blueprint: isRecord },
  archive: {},
  draft: { goal: nonempty, authorizationRef: nonempty },
  publish: { draftRevision: natural },
  createTemplate: { blueprint: value => {
    fields(value, { id: nonempty, revision: natural, blueprint: isRecord }, '/blueprint')
    return true
  } },
  createPreset: { preset: value => {
    fields(value, {
      name: nonempty, tags: strings, role,
      promptTemplate: item => nonempty(item) || isRecord(item),
      budgetPolicy: item => isRecord(item) && Object.keys(item).length > 0,
      goal: nonempty, acceptance: items => strings(items) && items.length > 0,
    }, '/preset')
    return true
  } },
  start: { blueprint: resource, baseRevision: nonempty, bindings, mode: oneOf('mock', 'real'), authorizationRef: nonempty },
  pause: { reason: oneOf('manual', 'maintenance', 'investigation') },
  resume: { reason: oneOf('manual', 'maintenance_complete', 'reviewed') },
  cancel: { attemptId: nonempty },
  rework: { attemptId: nonempty, defectEvidenceRef: nonempty, independentScope: value => strings(value) && value.length > 0 },
  decision: {
    nodeId: nonempty, attemptId: value => value === null || nonempty(value),
    actionDigest: nonempty, scopeDigest: nonempty, approvalRevision: natural,
    decision: oneOf('approve', 'deny'),
  },
  reset: { incidentId: nonempty, manualReviewRef: nonempty, newBaseRevision: nonempty },
}

const page = { cursor: nonempty, limit: natural }
const catalog = { ...page, cacheRevision: natural, type: nonempty, tags: strings }
const queries = {
  blueprints: {
    ...page, tags: strings, role, model: nonempty, parallelism: natural, risk: nonempty,
    state: oneOf('draft', 'published', 'archived'),
  },
  document: { revision: natural },
  export: { revision: natural, format },
  capabilities: catalog, templates: catalog, presets: catalog, cycles: page,
  events: { after: natural, fence: natural },
  diagnosis: { incidentId: nonempty },
  audit: { after: natural, through: natural, limit: natural, category: oneOf(...EVENT_TYPES), laneId: nonempty },
}

// 只读冻结契约中的路径；启动时核对所有路由都有且仅有一个操作。
const operations = {
  'GET /blueprints': 'blueprints',
  'POST /blueprints': 'createBlueprint',
  'GET /blueprints/:id': 'document',
  'PUT /blueprints/:id': 'updateBlueprint',
  'DELETE /blueprints/:id': 'archive',
  'POST /blueprints/import': 'import',
  'GET /blueprints/:id/export': 'export',
  'POST /blueprints/draft': 'draft',
  'POST /blueprints/:id/publish': 'publish',
  'POST /validate': 'validate',
  'POST /scopes/check': 'checkScopes',
  'GET /capabilities': 'capabilities',
  'GET /templates': 'templates',
  'GET /presets': 'presets',
  'POST /templates': 'createTemplate',
  'POST /presets': 'createPreset',
  'GET /cycles': 'cycles',
  'POST /cycles': 'start',
  'GET /cycles/:id': 'snapshot',
  'POST /cycles/:id/pause': 'pause',
  'POST /cycles/:id/resume': 'resume',
  'POST /cycles/:id/lanes/:lane/cancel': 'cancel',
  'POST /cycles/:id/rework': 'rework',
  'GET /cycles/:id/events': 'events',
  'POST /cycles/:id/approvals/:approval/decision': 'decision',
  'GET /cycles/:id/diagnosis': 'diagnosis',
  'POST /cycles/:id/reset': 'reset',
  'GET /cycles/:id/audit': 'audit',
}

const routes = API_ROUTES.map(route => {
  const [method, path] = route.split(' ')
  const parts = path.split('/')
  const operation = operations[route.replace('/api/v1', '')]
  if (!operation) throw new Error('缺少接口处理器')
  const permission = method === 'GET' ? 'observer' : operation === 'decision' ? 'approver'
    : parts[3] === 'cycles' ? 'operator' : 'editor'
  return { method, parts, operation, permission, route, command: Object.hasOwn(commands, operation) }
})

export function resolve(method, path) {
  requireThat(typeof path === 'string' && !path.includes('#'))
  const index = path.indexOf('?')
  const parts = (index < 0 ? path : path.slice(0, index)).split('/')
  for (const item of routes) {
    if (item.method !== method || item.parts.length !== parts.length) continue
    if (!item.parts.every((part, i) => part.startsWith(':') || part === parts[i])) continue
    const params = {}
    item.parts.forEach((part, i) => {
      if (!part.startsWith(':')) return
      let value
      try { value = decodeURIComponent(parts[i]) } catch { requireThat(false) }
      requireThat(nonempty(value) && !/[/\\\x00-\x1f]/u.test(value) && !['.', '..'].includes(value))
      params[part.slice(1)] = value
      parts[i] = value
    })
    const rawQuery = new URLSearchParams(index < 0 ? '' : path.slice(index + 1))
    const query = Object.fromEntries([...new Set(rawQuery.keys())].map(key => [key, rawQuery.getAll(key)]))
    return { ...item, params, resolvedPath: parts.join('/'), query, collection: parts[3] }
  }
  requireThat(false)
}

const decimal = value => /^(0|[1-9]\d*)$/.test(value) && natural(Number(value))

export function validateRequest({ operation, query, method, command }, body, lastEventId) {
  const schema = queries[operation] ?? {}
  for (const [name, values] of Object.entries(query)) {
    requireThat(Object.hasOwn(schema, name))
    const test = schema[name]
    requireThat(test === strings || values.length === 1)
    const value = test === strings ? values : values[0]
    if (test === natural) requireThat(decimal(value))
    query[name] = test === natural ? Number(value) : value
    requireThat(test(query[name]), 'invalid_structure', '/' + name)
  }
  requireThat(query.limit === undefined || (query.limit > 0 && query.limit <= 1000))
  if (operation === 'export') requireThat(natural(query.revision) && format(query.format))
  if (operation === 'diagnosis') requireThat(nonempty(query.incidentId))
  if (operation === 'audit') requireThat(natural(query.after) && (query.through === undefined || query.through >= query.after))
  if (operation === 'events') {
    requireThat(natural(query.fence) && (lastEventId === undefined
      ? natural(query.after) : query.after === undefined && typeof lastEventId === 'string' && decimal(lastEventId)))
  }
  if (method === 'GET') return requireThat(body === undefined)
  if (command) return fields(body, { clientRequestId: nonempty, expectedRevision: natural, ...commands[operation] })
  if (operation === 'import') {
    const compare = Object.hasOwn(body, 'compareTo') ? { compareTo: resource } : {}
    return fields(body, { input: nonempty, format, ...compare })
  }
  fields(body, check)
}

// 排序仅作用于对象，保留数组次序与缺省字段；不用拼接业务标识充当复合键。
export function canonical(value, depth = 0) {
  requireThat(depth <= 100)
  if (Array.isArray(value)) return '[' + value.map(item => canonical(item, depth + 1)).join(',') + ']'
  if (isRecord(value)) {
    return '{' + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ':' + canonical(value[key], depth + 1)).join(',') + '}'
  }
  requireThat(scalar(value))
  return JSON.stringify(value)
}

export function digest(value) {
  return createHash('sha256').update(canonical(value)).digest('hex')
}

export function entityTag(projectId, collection, id, revision) {
  return '"' + digest([projectId, collection, id, revision]) + '"'
}
