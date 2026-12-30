import { randomUUID } from 'node:crypto'
import { capabilities, invoke, versionAt } from './catalog.mjs'
import { list, lookup, result, save } from './memory.mjs'
import { requireThat, select } from './protocol.mjs'
import { streamResponse } from './events.mjs'

const approvalKeys = [
  'approvalId', 'nodeId', 'attemptId', 'actionDigest', 'scopeDigest', 'expiresAt', 'revision',
  'action', 'paths', 'changeSummary',
]
const metrics = [
  'started', 'running', 'terminated', 'passed', 'passRate', 'missingEvidence', 'hardViolations',
  'relays', 'duplicatesPrevented', 'duplicateDispatches', 'localBlocks', 'redactedFields',
]

function visible(snapshot) {
  return {
    ...select(snapshot, ['cycleId', 'mode', 'baseRevision', 'phase', 'revision', 'seq', 'fence', 'incidentId']),
    blueprint: select(snapshot.blueprint, ['id', 'revision']),
    scheduling: select(snapshot.scheduling, ['state', 'inFlight']),
    approvals: snapshot.approvals.map(item => select(item, approvalKeys)),
    lanes: snapshot.lanes.map(lane => ({
      ...select(lane, ['laneId', 'nodeId', 'attemptId', 'status', 'cancellation']),
      budget: select(lane.budget, ['calls', 'assistantTurns', 'inputTokens', 'stage', 'measuredAt']),
      tests: lane.tests === null ? null : lane.tests.map(test =>
        select(test, ['testRef', 'passed', 'failed', 'skipped', 'uncovered', 'durationMs', 'evidenceDigest'])),
    })),
  }
}

async function admission(scope, snapshot) {
  const granted = await invoke(scope, 'admit', {
    operation: scope.operation, body: scope.body, snapshot,
  })
  requireThat(granted === true, 'forbidden')
}

// 创建与复位只登记意图。执行、事件序号推进和真实终态由运行端回写。
async function start(scope, project, original) {
  const { body } = scope
  const previous = original?.snapshot
  const { blueprint, mode } = previous ?? body
  if (previous) {
    requireThat(previous.phase === 'CIRCUIT_OPEN' && previous.incidentId === body.incidentId
      && previous.baseRevision !== body.newBaseRevision && !original.resetTo, 'state_conflict')
  } else {
    const version = versionAt(project, blueprint.id, blueprint.revision)
    requireThat(version.state === 'published' && lookup(project.blueprints, blueprint.id).state !== 'archived',
      'invalid_semantics', '/blueprint')
  }
  if (mode === 'real') {
    const caps = await capabilities(scope)
    requireThat(['mcp', 'acp'].includes(caps.source) && caps.completionNotifications === true
      && caps.routeEvidence === true && caps.meteringEvidence === true && caps.gaps.length === 0,
    'invalid_semantics', '/mode')
  }
  await admission(scope, previous)
  const cycleId = randomUUID()
  const snapshot = {
    cycleId, mode, blueprint, baseRevision: previous ? body.newBaseRevision : body.baseRevision,
    phase: 'IDLE', revision: 1, seq: 0, fence: 1, scheduling: { state: 'running', inFlight: 0 },
    incidentId: null, approvals: [], lanes: [],
  }
  if (previous) {
    original.resetTo = cycleId
    previous.revision++
  }
  save(project.cycles, cycleId, { snapshot })
  const response = { cycleId, actionId: randomUUID() }
  if (previous) response.originalIncidentPreserved = true
  return result(scope, snapshot.revision, response, 202, cycleId)
}

function consume(scope, record) {
  const { params, body } = scope
  const { approvals } = record.snapshot
  const binding = approvals.find(item => item.approvalId === params.approval)
  const consumed = record.consumed ??= new Set()
  requireThat(binding && !consumed.has(params.approval) && binding.revision === body.approvalRevision
    && Date.parse(binding.expiresAt) > scope.now()
    && ['nodeId', 'attemptId', 'actionDigest', 'scopeDigest'].every(key => binding[key] === body[key]),
  'state_conflict')
  consumed.add(params.approval)
  record.snapshot.approvals = approvals.filter(item => item.approvalId !== params.approval)
  return { consumed: true, receiptId: randomUUID() }
}

async function change(scope, project, record) {
  const { body, operation, params } = scope
  const { snapshot } = record
  const { scheduling, lanes } = snapshot
  requireThat(!['CIRCUIT_OPEN', 'CYCLE_DONE'].includes(snapshot.phase), 'state_conflict')
  let response
  switch (operation) {
    case 'pause':
      requireThat(scheduling.state === 'running', 'state_conflict')
      scheduling.state = scheduling.inFlight ? 'pausing' : 'paused'
      response = select(scheduling, ['state', 'inFlight'])
      break
    case 'resume':
      requireThat(scheduling.state === 'paused', 'state_conflict')
      scheduling.state = 'running'
      response = select(scheduling, ['state', 'inFlight'])
      break
    case 'cancel': {
      const lane = lanes.find(item => item.laneId === params.lane)
      requireThat(lane?.attemptId === body.attemptId && lane.cancellation === 'none' && lane.status !== 'RETIRED',
        'state_conflict')
      lane.cancellation = 'pending'
      response = { cancellation: 'pending', scopeFrozen: true }
      break
    }
    case 'rework':
      requireThat(lanes.some(lane => lane.attemptId === body.attemptId) && (record.fixRounds ?? 0) < 2,
        'state_conflict')
      await admission(scope, snapshot)
      record.fixRounds = (record.fixRounds ?? 0) + 1
      response = { admission: 'pending', fixRounds: record.fixRounds }
      break
    case 'decision':
      response = consume(scope, record)
      break
    default:
      requireThat(false)
  }
  snapshot.revision++
  save(project.cycles, snapshot.cycleId, record)
  if (operation === 'decision') return result(scope, snapshot.revision, response)
  return result(scope, snapshot.revision, { ...response, actionId: randomUUID() }, 202)
}

async function audit(scope, snapshot) {
  // 窗口与会话统计由同一读点的审计端口给出；这里不以尝试行数代替独立会话数。
  const report = await invoke(scope, 'audit', { snapshot, query: scope.query })
  const counts = select(report.counts, metrics)
  if (counts.terminated === 0) counts.passed = 0
  counts.passRate = counts.terminated ? counts.passed / counts.terminated : null
  return result(scope, snapshot.revision, {
    counts,
    attempts: report.attempts.map(item => select(item, [
      'attemptId', 'status', 'engineering', 'sessionVerdict', 'laneId', 'countedAsTerminated', 'countedAsPassed',
    ])),
    evidence: report.evidence.map(item => select(item, ['eventId', 'category', 'digest', 'verifiedAt'])),
    handoffs: report.handoffs.map(item => select(item, [
      'predecessorId', 'sectionsVerified', 'oldStopped', 'reportDigest', 'laneId', 'attemptId',
    ])),
    nextAfter: report.nextAfter,
  })
}

export async function cycleOperation(scope, project) {
  const { operation, params, query } = scope
  if (operation === 'cycles') {
    return list(scope, project.cycles, () => true, ({ snapshot }) => ({ cycleId: snapshot.cycleId }))
  }
  if (operation === 'start') return start(scope, project)
  const record = lookup(project.cycles, params.id)
  const { snapshot } = record
  switch (operation) {
    case 'snapshot':
      return result(scope, snapshot.revision, visible(snapshot))
    case 'events':
      return streamResponse(scope, snapshot)
    case 'diagnosis': {
      requireThat(query.incidentId === snapshot.incidentId, 'state_conflict')
      const report = await invoke(scope, 'diagnosis', { snapshot, query })
      requireThat(report.incidentId === snapshot.incidentId && report.manualResetRequired === true, 'state_conflict')
      return result(scope, snapshot.revision, select(report, [
        'incidentId', 'reason', 'manualResetRequired', 'openedAt', 'affectedLaneIds',
        'pendingActionIds', 'pausePending', 'repairEvidenceDigests',
      ]))
    }
    case 'audit':
      return audit(scope, snapshot)
    case 'reset':
      return start(scope, project, record)
    default:
      return change(scope, project, record)
  }
}
