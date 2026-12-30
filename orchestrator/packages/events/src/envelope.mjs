import { EVENT_TYPES } from '../../../spec/events.ts'
import { CYCLE_PHASES, RUNTIME_CIRCUIT_REASONS } from '../../../spec/runtime.ts'

export const isId = value => typeof value === 'string' && value.trim() !== ''
export const isCount = value => Number.isSafeInteger(value) && value >= 0
export const isPositive = value => isCount(value) && value > 0
const isBoolean = value => typeof value === 'boolean'
const oneOf = (...values) => value => values.includes(value)
const nullable = check => value => value === null || check(value)
const phase = oneOf(...CYCLE_PHASES)
const reason = oneOf(...RUNTIME_CIRCUIT_REASONS)
const isDateTime = value => typeof value === 'string'
  && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  && Number.isFinite(Date.parse(value))

const fields = {
  eventId: isId, seq: isPositive, cycleId: isId, revision: isCount, fence: isCount,
  type: oneOf(...EVENT_TYPES), occurredAt: isDateTime,
  source: oneOf('mock', 'local', 'mcp', 'acp'), correlationId: isId,
}

const payloads = {
  'phase.changed': { from: phase, to: phase },
  'budget.sampled': {
    calls: nullable(isCount), assistantTurns: nullable(isCount), inputTokens: nullable(isCount),
    stage: oneOf('NORMAL', 'WARN_75', 'RELAY_85', 'HARD_STOP', 'UNKNOWN'),
    measuredAt: nullable(value => isDateTime(value) && value.endsWith('Z')),
  },
  'scope.reserved': { scopeDigest: isId, pathCount: isCount },
  'dispatch.confirmed': { actionId: isId, kind: oneOf('DISPATCH', 'FOLLOWUP', 'RELAY') },
  'progress.updated': { completedSteps: isCount, totalSteps: nullable(isCount) },
  'write.checked': { path: isId, added: isCount, removed: isCount, inScope: isBoolean },
  'approval.requested': {
    approvalId: isId, nodeId: isId, attemptId: nullable(isId), actionDigest: isId,
    scopeDigest: isId, expiresAt: isDateTime, revision: isCount,
  },
  'approval.resolved': { approvalId: isId, outcome: oneOf('approved', 'denied', 'expired', 'invalidated') },
  'test.completed': {
    testRef: isId, passed: isCount, failed: isCount, skipped: isCount,
    uncovered: nullable(Array.isArray), durationMs: value => Number.isFinite(value) && value >= 0,
    evidenceDigest: isId,
  },
  'handoff.recorded': {
    predecessorId: nullable(isId), sectionsVerified: value => Array.isArray(value) && value.length === 5,
    oldStopped: isBoolean, reportDigest: isId,
  },
  'attempt.terminated': {
    outcome: oneOf('retired', 'cancelled', 'failed', 'handed_off'),
    engineering: oneOf('PENDING', 'PASS', 'FAIL'),
    sessionVerdict: oneOf('PENDING', 'PASS', 'NEED_SECOND_TURN', 'HANDOFF_NOW', 'BLOCK_VIOLATION'),
  },
  'dispatch.blocked': { reason },
  'circuit.opened': { incidentId: isId, reason, manualResetRequired: value => value === true },
  'schedule.paused': { kind: oneOf('watchdog', 'trigger'), pausePending: isBoolean },
  'scheduling.changed': { state: oneOf('pausing', 'paused', 'running'), inFlight: isCount },
  'action.settled': { actionId: isId, status: oneOf('completed', 'rejected', 'failed') },
}

function project(input, schema, optional = []) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('需要事件对象')
  const result = {}
  for (const [name, check] of Object.entries(schema)) {
    const value = Object.hasOwn(input, name) ? input[name] : undefined
    if (!check(value)) throw new TypeError(`事件字段无效：${name}`)
    result[name] = value
  }
  for (const name of optional) {
    if (!Object.hasOwn(input, name)) continue
    const value = input[name]
    if (!isId(value)) throw new TypeError(`事件标识无效：${name}`)
    result[name] = value
  }
  return result
}

function copyList(values, check) {
  const result = []
  for (let index = 0; index < values.length; index++) {
    const item = values[index]
    if (!check(item)) throw new TypeError('事件列表成员无效')
    result.push(item)
  }
  return Object.freeze(result)
}

// 只按已知字段读取，保留存储端签发的身份和序号，不复制外层附带的原始对象。
export function createEventEnvelope(input) {
  const event = project(input, fields, ['nodeId', 'laneId', 'attemptId'])
  const payload = project(input.payload, payloads[event.type], event.type === 'write.checked' ? ['movedFrom'] : [])
  if (event.type === 'approval.requested') {
    for (const field of ['nodeId', 'attemptId']) {
      if (Object.hasOwn(event, field) && event[field] !== payload[field]) throw new TypeError('审批绑定不一致')
    }
  }
  if (event.type === 'budget.sampled' && payload.stage !== 'UNKNOWN' && Object.values(payload).includes(null)) {
    throw new TypeError('预算缺测须标记为未知')
  }
  if (event.type === 'test.completed' && payload.uncovered !== null) {
    payload.uncovered = copyList(payload.uncovered, isId)
  }
  if (event.type === 'handoff.recorded') payload.sectionsVerified = copyList(payload.sectionsVerified, isBoolean)
  return Object.freeze({ ...event, payload: Object.freeze(payload) })
}

export function resync(reason) {
  if (!['outside_retention', 'invalid_cursor', 'fence_changed', 'log_gap'].includes(reason)) {
    throw new TypeError('未知同步原因')
  }
  return Object.freeze({ event: 'resync', reason, next: 'fetch_snapshot' })
}

export function formatSseFrame(frame) {
  if (frame.event === 'event') {
    const event = createEventEnvelope(frame.data)
    if (frame.id !== String(event.seq)) throw new TypeError('事件帧编号与序号不一致')
    return `id: ${event.seq}\nevent: event\ndata: ${JSON.stringify(event)}\n\n`
  }
  if (frame.event === 'heartbeat') {
    const data = project(frame, { occurredAt: isDateTime })
    return `event: heartbeat\ndata: ${JSON.stringify(data)}\n\n`
  }
  if (frame.event === 'resync' && frame.next === 'fetch_snapshot') {
    const { reason, next } = resync(frame.reason)
    return `event: resync\ndata: ${JSON.stringify({ reason, next })}\n\n`
  }
  throw new TypeError('无效的事件流帧')
}
