import { isDeepStrictEqual } from 'node:util'
import { BRIDGE_TOOLS, WATCHDOG_INTERVAL_MS } from '../../../spec/bridge.ts'

// 只让本地创建的分类错误穿过边界；不透传调用桩异常正文。
export class Fault extends Error {
  constructor(category) {
    super('桥接操作被阻断')
    this.category = category
  }
}

export function check(condition, category = 'STATE') {
  if (!condition) throw new Fault(category)
}

export const equal = isDeepStrictEqual
export const id = value => typeof value === 'string' && value.trim().length > 0
export const integer = value => Number.isSafeInteger(value) && value >= 0
export const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
export const pick = (value, fields) => Object.fromEntries(fields.map(key => [key, value[key]]))
export const key = (...parts) => JSON.stringify(parts)
export const origin = r => pick(r, ['projectId', 'parentThreadId'])
export const scopeKey = r => key(r.projectId, r.parentThreadId)
export const attemptKey = r => key(r.projectId, r.cycleId, r.laneId, r.attemptId)
export const identity = r => pick(r, [
  'cycleId', 'actionId', 'effectKind', 'clientRequestId', 'revision', 'holderId', 'fence',
])
export const validTime = value => id(value) && /T.*(?:Z|[+-]\d\d:\d\d)$/.test(value)
  && Number.isFinite(Date.parse(value))

export function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const nested of Object.values(value)) freeze(nested)
  }
  return value
}

export function checkEcho(value, expected) {
  for (const [field, actual] of Object.entries(expected)) {
    if (Object.hasOwn(value, field)) check(equal(value[field], actual), 'HISTORY')
  }
}

export function capabilities(raw) {
  const flags = ['crossProvider', 'completionNotifications', 'routeEvidence', 'meteringEvidence']
  check(integer(raw.revision) && Array.isArray(raw.tools) && Array.isArray(raw.targets)
    && Array.isArray(raw.permissionCeiling) && raw.permissionCeiling.every(id)
    && flags.every(name => typeof raw[name] === 'boolean'), 'EVIDENCE')
  const targets = raw.targets.map(target => {
    check(id(target?.providerInstanceId) && id(target.model) && record(target.options), 'ROUTE')
    for (const [name, values] of Object.entries(target.options)) {
      check(id(name) && Array.isArray(values) && values.every(v => id(v) || typeof v === 'boolean'), 'ROUTE')
    }
    return pick(target, ['providerInstanceId', 'model', 'options'])
  })
  return { ...pick(raw, ['revision', 'permissionCeiling', ...flags]), targets,
    tools: BRIDGE_TOOLS.filter(tool => raw.tools.includes(tool)) }
}

export function delegation(r, catalog, view) {
  check(catalog?.routeEvidence && catalog.completionNotifications && catalog.meteringEvidence, 'EVIDENCE')
  check(BRIDGE_TOOLS.every(tool => catalog.tools.includes(tool)), 'ROUTE')
  check(id(view.providerInstanceId) && Array.isArray(view.requiredPermissions)
    && view.requiredPermissions.every(p => catalog.permissionCeiling.includes(p)), 'AUTHORIZATION')
  check(id(r.task) && id(r.reservationRef) && r.mode === 'async'
    && ['shared', 'worktree'].includes(r.isolation), 'POLICY')
  const target = r.target
  check(record(target?.options) && equal(target, pick(target, ['providerInstanceId', 'model', 'options'])), 'ROUTE')
  check(catalog.crossProvider || target.providerInstanceId === view.providerInstanceId, 'ROUTE')
  const choices = catalog.targets.filter(t =>
    t.providerInstanceId === target.providerInstanceId && t.model === target.model)
  check(choices.length === 1 && Object.entries(target.options).every(([name, value]) =>
    Object.hasOwn(choices[0].options, name) && choices[0].options[name].includes(value)), 'ROUTE')
  if (r.profile === 'pirten-autopilot-v1') {
    check(r.role === 'implementation' && r.pirtenGuard?.mode === 'enforce'
      && target.providerInstanceId === 'codex' && target.model === 'gpt-6.3-astra'
      && target.options.reasoningEffort === 'ultra', 'POLICY')
  } else {
    check(r.profile === 'general' && r.pirtenGuard?.mode === 'non-pirten'
      && ['design', 'implementation', 'review'].includes(r.role), 'POLICY')
  }
  return pick(r, ['clientRequestId', 'task', 'mode', 'role', 'isolation', 'target'])
}

const identifiers = ['taskId', 'childThreadId', 'runId', 'sessionRef']

export function binding(raw, clientRequestId = raw.clientRequestId) {
  check(id(clientRequestId), 'HISTORY')
  const result = { clientRequestId }
  for (const field of identifiers) {
    check(raw[field] == null || id(raw[field]), 'HISTORY')
    result[field] = raw[field] ?? null
  }
  return result
}

export function matches(actual, known) {
  check(actual.clientRequestId === known.clientRequestId
    && identifiers.every(field => known[field] == null || known[field] === actual[field]), 'HISTORY')
}

export function dispatchReceipt(raw, r) {
  check(raw.accepted !== false && !['failed', 'rejected'].includes(raw.status),
    r.effectKind === 'SEND' ? 'CONTINUATION' : 'DISPATCH')
  check(['accepted', 'queued', 'running', 'started'].includes(raw.status) || raw.accepted === true
    || id(raw.taskId) || id(raw.childThreadId) || id(raw.runId), 'EVIDENCE')
  // 除显式继续或未指定外，任何交还指令都结束本轮，不解释远端文本。
  const next = raw.next == null || raw.next === 'continue' ? 'continue' : 'yield'
  const result = { ...binding(raw, r.clientRequestId), next }
  if (r.effectKind === 'DISPATCH') return result
  check(['started', 'queued', 'unknown'].includes(raw.delivery), 'CONTINUATION')
  const mismatch = raw.continuity === 'mismatch' || (result.sessionRef && result.sessionRef !== r.sessionRef)
    || (result.childThreadId && result.childThreadId !== r.threadId)
    || result.runId === r.previousRunId || result.taskId === r.previousTaskId
  const verified = result.sessionRef && result.childThreadId && result.runId && result.taskId
    && raw.delivery !== 'unknown' && raw.continuity !== 'unknown'
  return { ...result, delivery: raw.delivery, continuity: mismatch ? 'mismatch' : verified ? 'verified' : 'unknown' }
}

export function scheduleConfig(r) {
  if (r.kind === 'watchdog') {
    const intervalMs = r.intervalMs === undefined ? WATCHDOG_INTERVAL_MS.default : r.intervalMs
    check(integer(intervalMs) && intervalMs >= WATCHDOG_INTERVAL_MS.minimum
      && r.bindToCurrentThread === true && r.freshSession === false && r.sendMode === 'queue', 'SCHEDULE')
    return { kind: r.kind, intervalMs, bindToCurrentThread: true, freshSession: false, sendMode: 'queue' }
  }
  check(r.kind === 'trigger' && id(r.blueprintId) && integer(r.blueprintRevision)
    && id(r.timeZone) && ['interval', 'fixed_time', 'once'].includes(r.timing?.type), 'SCHEDULE')
  try {
    new Intl.DateTimeFormat('zh-CN', { timeZone: r.timeZone })
  } catch {
    throw new Fault('SCHEDULE')
  }
  return pick(r, ['kind', 'blueprintId', 'blueprintRevision', 'timeZone', 'timing'])
}

export function scheduleRecord(raw, r) {
  check(id(raw?.scheduledTaskId) && raw.threadId === r.parentThreadId && typeof raw.enabled === 'boolean'
    && (raw.nextRunAt === null || validTime(raw.nextRunAt))
    && (raw.kind !== 'watchdog' || integer(raw.intervalMs)), 'SCHEDULE')
  return { ...scheduleConfig(raw), ...pick(raw, ['scheduledTaskId', 'threadId', 'enabled', 'nextRunAt']) }
}
