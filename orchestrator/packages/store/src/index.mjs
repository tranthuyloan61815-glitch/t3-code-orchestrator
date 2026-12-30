import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { CYCLE_TRANSITIONS, CYCLE_PHASES, RUNTIME_CIRCUIT_REASONS } from '../../../spec/runtime.ts'
import { BUDGET_WATERMARKS, LIFECYCLE_BUDGET_POLICY } from '../../../spec/lifecycle.ts'
import { BRIDGE_RECONCILIATION } from '../../../spec/bridge.ts'
import { STORE_PROTOCOL } from '../../../spec/store.ts'
import { EVENT_TYPES } from '../../../spec/events.ts'

const rejected = reason => ({ status: 'REJECTED', reason })
const stopped = reason => ({ status: 'STOPPED', reason })
const { effectKey, approval, reconciliation } = STORE_PROTOCOL
const phases = CYCLE_PHASES
const kinds = ['READ', 'DISPATCH', 'SEND', 'CANCEL', 'SCHEDULE', 'PAUSE', 'BUILD', 'SMOKE', 'COMMIT']
const isText = v => typeof v === 'string' && v.trim() !== '' && v.isWellFormed()
const bool = v => typeof v === 'boolean'
const nat = v => Number.isSafeInteger(v) && v >= 0
const positive = v => nat(v) && v > 0
const nullable = check => v => v === null || check(v)
const oneOf = (...values) => v => values.includes(v)
const object = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype
const pick = (v, keys) => Object.fromEntries(keys.map(k => [k, v[k]]))
const tuple = (v, keys) => JSON.stringify(keys.map(k => v[k]))
const timestamp = v => isText(v) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(v)
  && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 19) === v.slice(0, 19)
const maybeTime = nullable(timestamp)
const maybeText = nullable(isText)
const verdict = oneOf('PENDING', 'PASS', 'FAIL')
const fields = (names, check = isText) => Object.fromEntries(names.split(' ').map(k => [k, check]))

class Boundary extends Error {
  constructor(result) {
    super('存储操作未通过校验：' + result.reason)
    this.result = result
  }
}
function requireThat(ok, reason = 'MISMATCH') {
  if (!ok) throw new Boundary(STORE_PROTOCOL.stopOn.includes(reason) ? stopped(reason) : rejected(reason))
}
function shape(value, required, optional = {}) {
  requireThat(object(value) && Object.keys(value).every(k => Object.hasOwn(required, k) || Object.hasOwn(optional, k)))
  for (const [k, check] of Object.entries(required)) requireThat(Object.hasOwn(value, k) && check(value[k]))
  for (const [k, check] of Object.entries(optional)) if (Object.hasOwn(value, k)) requireThat(check(value[k]))
  return true
}
function unique(items, key = v => v) {
  requireThat(new Set(items.map(key)).size === items.length)
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (object(value)) return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]))
  return value
}
function digest(value) {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
}
function copy(value) {
  const result = JSON.parse(JSON.stringify(value))
  requireThat(equal(result, value))
  return result
}
function same(a, b, keys) {
  return keys.every(k => a[k] === b[k])
}
function findTarget(state, id) {
  const lane = state.lanes.find(l => l.currentAttemptId === id)
  requireThat(lane)
  return { lane, attempt: lane.attempts.at(-1) }
}
const budgetFields = {
  ...fields('calls assistantTurns inputTokens userTurns toolCalls contextHeadroom', nullable(nat)),
  handoffStatus: nullable(oneOf('ok', 'warn', 'rotate_required')), measuredAt: maybeTime,
}
function band(sample) {
  const floor = LIFECYCLE_BUDGET_POLICY.serverFloor[sample.handoffStatus] ?? 0
  return BUDGET_WATERMARKS.findLast(row => row.percent <= floor ||
    LIFECYCLE_BUDGET_POLICY.meters.some(k => sample[k] !== null && sample[k] >= row[k]))
    ?? { percent: 0, action: 'CONTINUE', stage: 'NORMAL' }
}
function checkBudget(budget) {
  shape(budget, { ...budgetFields, stage: isText })
  const missing = Object.values(budget).includes(null)
  requireThat(budget.stage === (missing ? 'UNKNOWN' : band(budget).stage))
  return true
}
const counters = ['calls', 'assistantTurns', 'inputTokens', 'userTurns', 'toolCalls']

const proof = {
  ...fields('sameSession compacted historyModified automationFailed', nullable(bool)),
  ...fields('evidenceComplete originVerified', bool), writeAudit: verdict, engineering: verdict,
  sessionVerdict: oneOf('PENDING', 'PASS', 'NEED_SECOND_TURN', 'HANDOFF_NOW', 'BLOCK_VIOLATION'),
  reportDigest: maybeText,
}
const position = v => Number.isSafeInteger(v) && v >= -1
function checkLane(lane) {
  shape(lane, {
    ...fields('laneId scopeDigest currentAttemptId'), scope: Array.isArray, isolation: oneOf('shared', 'worktree'),
    providerInstanceId: oneOf('codex'), provider: oneOf('pirten'), model: oneOf('gpt-6.3-astra'),
    reasoningEffort: oneOf('ultra'), deadline: timestamp, attempts: Array.isArray,
    status: oneOf('RESERVED', 'RUNNING', 'CLOSING', 'RELAY_PENDING', 'FROZEN', 'RETIRED'),
  })
  requireThat(lane.scope.length && lane.scope.every(isText) && lane.currentAttemptId === lane.attempts.at(-1)?.attemptId)
  unique(lane.scope)
  for (const [i, a] of lane.attempts.entries()) {
    shape(a, {
      attemptId: isText, predecessorId: oneOf(lane.attempts[i - 1]?.attemptId ?? null),
      taskHash: isText, childThreadId: maybeText, sessionRef: maybeText,
      deliveries: Array.isArray, cursors: object, budget: checkBudget, handoff: nullable(object), evidence: object,
      status: oneOf('RESERVED', 'STOPPING', 'FROZEN', 'ACTIVE', 'CLOSING', 'HANDED_OFF', 'RETIRED'),
    })
    shape(a.cursors, { messages: position, activity: position, pendingRead: bool, seenDigest: maybeText, lastEventAt: maybeTime })
    shape(a.evidence, proof)
    requireThat(a.deliveries.length)
    for (const d of a.deliveries) {
      shape(d, {
        clientRequestId: isText, kind: oneOf('DISPATCH', 'FOLLOWUP', 'RELAY'),
        status: oneOf('INTENT', 'UNCERTAIN', 'SENT', 'CANCEL_REQUESTED', 'CANCELLED', 'SETTLED'),
        taskId: maybeText, runId: maybeText,
      })
      if (!['INTENT', 'UNCERTAIN'].includes(d.status)) requireThat(d.taskId)
      if (d.status === 'SETTLED') requireThat(d.runId)
    }
    if (a.handoff) shape(a.handoff, {
      path: isText, reportDigest: isText, audit: oneOf('PASS'), oldStopped: oneOf(true),
      deltaHash: maybeText, approvedAt: timestamp,
    })
    if (i < lane.attempts.length - 1) requireThat(a.status === 'HANDED_OFF' && a.handoff?.deltaHash)
    if (a.status === 'HANDED_OFF') requireThat(a.handoff)
    if (['ACTIVE', 'CLOSING', 'HANDED_OFF', 'RETIRED'].includes(a.status))
      requireThat(a.childThreadId && a.sessionRef && a.budget.stage !== 'UNKNOWN')
    if (a.status === 'ACTIVE') requireThat(a.budget.stage === 'NORMAL')
    const e = a.evidence
    if (a.status === 'RETIRED') requireThat(e.evidenceComplete && e.writeAudit === 'PASS'
      && e.engineering === 'PASS' && e.reportDigest)
    if (e.sessionVerdict === 'PASS') requireThat(e.sameSession && !e.compacted && e.compacted !== null
      && e.historyModified === false && e.automationFailed === false && e.evidenceComplete && e.originVerified
      && a.budget.stage === 'NORMAL' && a.budget.userTurns >= 2 && a.budget.assistantTurns + a.budget.toolCalls >= 15)
  }
  requireThat((lane.status === 'RETIRED') === (lane.attempts.at(-1).status === 'RETIRED'))
}
const providers = {
  antigravity: ['gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'gemini-4-neon',
    'gemini-4-carbon', 'gemini-helium', 'claude-opus-5-5', 'claude-sonnet-5-5'],
  acpRegistry_dsh: ['DeepSeek-V4-Pro', 'DeepSeek-V41-Flash'],
}
const gates = { SERIAL_CHECK_GATE: 'CHECK', SUPERVISOR_SMOKE: 'SMOKE', LOCAL_COMMIT: 'COMMIT' }

function checkState(s) {
  shape(s, {
    schemaVersion: oneOf(1), revision: nat, phase: oneOf(...phases), lanes: Array.isArray,
    ...fields('cycle supervisor lease redaction watchdog circuitBreaker gates eventLog metrics', object),
  })
  const { phase, cycle, watchdog, supervisor, eventLog, redaction, metrics, circuitBreaker: breaker } = s
  const admitted = !['IDLE', 'PLANNING', 'CIRCUIT_OPEN'].includes(phase)
  const serial = Object.hasOwn(gates, phase) || phase === 'CYCLE_DONE'
  const verified = admitted ? oneOf(true) : bool
  shape(cycle, {
    ...fields('cycleId projectId environmentId baseRevision planDigest policyVersion'),
    ...fields('createdAt updatedAt deadline', timestamp), parallelism: v => positive(v) && v <= 16,
    fixRounds: oneOf(0, 1, 2), maxFixRounds: oneOf(2), autoCompactTokenLimit: oneOf(1000000),
    ...fields('commitAuthorized watchdogAuthorized', bool),
    titleRoute: oneOf('NON_CODEX', 'DISABLED', 'UNVERIFIED'), admission: oneOf('PENDING', 'VERIFIED', 'BLOCKED'),
  })
  requireThat(Date.parse(cycle.createdAt) <= Date.parse(cycle.updatedAt) && Date.parse(cycle.createdAt) < Date.parse(cycle.deadline))
  if (admitted) requireThat(cycle.titleRoute !== 'UNVERIFIED' && cycle.admission === 'VERIFIED' && s.lanes.length)
  shape(supervisor, {
    ...fields('parentThreadId threadId taskId runId providerInstanceId model'),
    ...fields('nonPirtenVerified delegationAuthorized capabilitiesVerified', verified),
  })
  requireThat(Object.hasOwn(providers, supervisor.providerInstanceId)
    && providers[supervisor.providerInstanceId].includes(supervisor.model))
  shape(s.lease, {
    ownerThreadId: isText, fence: nat, expiresAt: timestamp,
    exclusive: phase === 'CIRCUIT_OPEN' ? oneOf('NONE', ...Object.values(gates)) : oneOf(gates[phase] ?? 'NONE'),
  })
  shape(redaction, { policyDigest: isText, ...fields('layer1 layer2 layer3', object) })
  shape(redaction.layer1, fields('preToolUseTrusted denyProbePassed sandboxVerified', verified))
  shape(redaction.layer2, fields('repositoryScanned dispatchScanned registryVerified', verified))
  const pinned = redaction.layer3.mode === 'deterministic-redact'
  shape(redaction.layer3, {
    ...fields('httpVerified websocketVerified historyVerified routeVerified', verified),
    mode: oneOf('block-locally', 'deterministic-redact'), replacementApproved: pinned ? oneOf(true) : bool,
    policyPinned: pinned ? oneOf(true) : verified,
  })
  shape(watchdog, {
    bindToCurrentThread: oneOf(true), freshSession: oneOf(false), sendMode: oneOf('queue'),
    schedule: object, nextRunAt: maybeTime, lastReconciledAt: maybeTime, staleAfterMs: positive,
    lastWakeId: maybeText, scheduledTaskId: maybeText, enabled: bool, pausePending: bool,
  })
  const { schedule } = watchdog
  shape(schedule, {
    type: oneOf('interval', 'once', 'fixed_time', 'webhook'),
    ...({ interval: { everyMs: v => positive(v) && v >= 60000 }, once: { runAt: timestamp },
      fixed_time: { timeOfDay: isText }, webhook: { verifiedSource: oneOf(true) } })[schedule.type],
  })
  const tripped = phase === 'CIRCUIT_OPEN'
  requireThat(watchdog.pausePending === (watchdog.enabled && tripped))
  if (watchdog.enabled) requireThat(watchdog.scheduledTaskId && cycle.watchdogAuthorized && phase !== 'CYCLE_DONE')
  else requireThat(!admitted || ['LOCAL_COMMIT', 'CYCLE_DONE'].includes(phase))
  shape(breaker, {
    open: oneOf(tripped), manualResetRequired: oneOf(tripped),
    reason: tripped ? oneOf(...RUNTIME_CIRCUIT_REASONS) : oneOf(null),
    openedAt: tripped ? timestamp : oneOf(null), affectedLaneId: tripped ? maybeText : oneOf(null),
  })
  shape(s.gates, {
    writeAudit: verdict, build: verdict, smoke: verdict, checkedTree: maybeText, commitId: maybeText,
    commit: oneOf('COMMITTED', 'SKIPPED', 'PENDING', 'FAILED'),
  })
  if (s.gates.commit === 'COMMITTED') requireThat(cycle.commitAuthorized && s.gates.commitId)
  else requireThat(s.gates.commitId === null && (phase !== 'CYCLE_DONE' || s.gates.commit === 'SKIPPED'))
  if (serial && phase !== 'SERIAL_CHECK_GATE')
    requireThat(s.gates.build === 'PASS' && s.gates.writeAudit === 'PASS' && s.gates.checkedTree
      && (phase === 'SUPERVISOR_SMOKE' || s.gates.smoke === 'PASS'))

  shape(metrics, {
    ...fields('started running terminated passed missingEvidence hardViolations relays duplicatesPrevented duplicateDispatches localBlocks redactedFields', nat),
    passRate: nullable(Number.isFinite),
  })
  requireThat(metrics.started === metrics.running + metrics.terminated && metrics.running <= cycle.parallelism
    && metrics.passed <= metrics.terminated && metrics.passRate === (metrics.terminated ? metrics.passed / metrics.terminated : null))
  if (phase === 'IDLE') requireThat(!s.lanes.length)
  s.lanes.forEach(checkLane)
  unique(s.lanes, l => l.laneId)
  const attempts = s.lanes.flatMap(l => l.attempts)
  unique(attempts, a => a.attemptId)
  unique(attempts.filter(a => a.sessionRef), a => a.sessionRef)
  unique(attempts.flatMap(a => a.deliveries), d => d.clientRequestId)
  shape(eventLog, { journalPosition: nat, journalDigest: maybeText, lastEventId: maybeText, pendingEffects: Array.isArray })
  unique(eventLog.pendingEffects, e => e.effectId)
  for (const p of eventLog.pendingEffects) {
    shape(p, {
      effectId: isText, kind: oneOf(...kinds), laneId: maybeText, fence: nat, createdAt: timestamp,
      status: oneOf('INTENT', 'UNCERTAIN'),
    })
    requireThat(p.fence <= s.lease.fence && (p.laneId === null || s.lanes.some(l => l.laneId === p.laneId)))
  }
  if (serial) {
    requireThat(metrics.running === 0 && s.lanes.every(l => l.status === 'RETIRED'))
    if (phase === 'CYCLE_DONE') requireThat(!eventLog.pendingEffects.length)
  }
}
const bindingFields = {
  ...fields('approvalId nodeId actionDigest scopeDigest'), attemptId: maybeText, revision: nat, expiresAt: timestamp,
}
const eventFields = {
  'phase.changed': fields('from to', oneOf(...phases)),
  'budget.sampled': { ...fields('calls assistantTurns inputTokens', nullable(nat)), stage: isText, measuredAt: maybeTime },
  'scope.reserved': { scopeDigest: isText, pathCount: positive },
  'dispatch.confirmed': { actionId: isText, kind: oneOf('DISPATCH', 'FOLLOWUP', 'RELAY') },
  'progress.updated': { completedSteps: nat, totalSteps: nullable(nat) },
  'write.checked': { path: isText, added: nat, removed: nat, inScope: bool },
  'approval.requested': bindingFields,
  'approval.resolved': { approvalId: isText, outcome: oneOf(...Object.values(approval.outcomes)) },
  'test.completed': { testRef: isText, ...fields('passed failed skipped durationMs', nat),
    uncovered: nullable(v => Array.isArray(v) && v.every(isText)), evidenceDigest: isText },
  'handoff.recorded': { predecessorId: maybeText, sectionsVerified: v => Array.isArray(v) && v.length === 5 && v.every(bool),
    oldStopped: bool, reportDigest: isText },
  'attempt.terminated': { outcome: oneOf('retired', 'cancelled', 'failed', 'handed_off'),
    engineering: verdict, sessionVerdict: proof.sessionVerdict },
  'dispatch.blocked': { reason: oneOf(...RUNTIME_CIRCUIT_REASONS) },
  'circuit.opened': { incidentId: isText, reason: oneOf(...RUNTIME_CIRCUIT_REASONS), manualResetRequired: oneOf(true) },
  'schedule.paused': { kind: oneOf('watchdog', 'trigger'), pausePending: bool },
  'scheduling.changed': { state: oneOf('pausing', 'paused', 'running'), inFlight: nat },
  'action.settled': { actionId: isText, status: oneOf('completed', 'rejected', 'failed') },
}

function checkEvent(e, prev, next, a, mock) {
  shape(e, {
    type: oneOf(...EVENT_TYPES), occurredAt: timestamp, correlationId: isText, payload: object,
    source: mock ? oneOf('mock') : oneOf('local', 'mcp', 'acp'),
  }, fields('nodeId laneId attemptId'))
  const p = e.payload
  shape(p, eventFields[e.type], e.type === 'write.checked' ? { movedFrom: isText } : {})
  const lane = next.lanes.find(l => l.laneId === e.laneId || (!e.laneId && l.attempts.some(t => t.attemptId === e.attemptId)))
  const attempt = lane?.attempts.find(t => t.attemptId === e.attemptId)
  if (e.laneId) requireThat(lane)
  if (e.attemptId) requireThat(attempt)
  switch (e.type) {
    case 'approval.requested':
    case 'approval.resolved':
      requireThat(a.type === 'APPROVAL')
      break
    case 'phase.changed':
      requireThat(p.from === prev.phase && p.to === next.phase && p.from !== p.to)
      break
    case 'budget.sampled':
      requireThat(a.type === 'BUDGET_SAMPLE' && (!e.attemptId || e.attemptId === a.attemptId)
        && same(p, findTarget(next, a.attemptId).attempt.budget, Object.keys(p)))
      break
    case 'scope.reserved':
      requireThat(next.lanes.some(l => (!lane || l === lane) && l.scopeDigest === p.scopeDigest
        && l.scope.length === p.pathCount && l.status === 'RESERVED'))
      break
    case 'dispatch.confirmed':
      requireThat(a.type === 'RECEIPT' && a.outcome === 'CONFIRMED' && ['SEND', 'DISPATCH'].includes(a.kind)
        && a.effectId === p.actionId && next.lanes.some(l => (!lane || lane === l)
          && l.attempts.some(t => (!attempt || t === attempt)
            && t.deliveries.some(d => d.clientRequestId === a.clientRequestId && d.kind === p.kind))))
      break
    case 'progress.updated':
      requireThat(p.totalSteps === null || p.completedSteps <= p.totalSteps)
      break
    case 'handoff.recorded':
      requireThat(attempt?.handoff?.reportDigest === p.reportDigest && attempt.predecessorId === p.predecessorId
        && p.sectionsVerified.every(Boolean) && p.oldStopped)
      break
    case 'attempt.terminated':
      requireThat(attempt && same(p, attempt.evidence, ['engineering', 'sessionVerdict'])
        && (p.outcome !== 'retired' || attempt.status === 'RETIRED')
        && (p.outcome !== 'handed_off' || attempt.status === 'HANDED_OFF'))
      break
    case 'circuit.opened':
      requireThat(!prev.circuitBreaker.open && next.circuitBreaker.reason === p.reason)
      break
    case 'dispatch.blocked':
      requireThat(next.circuitBreaker.reason === p.reason)
      break
    case 'schedule.paused':
      requireThat(a.kind === 'PAUSE' && a.type === 'RECEIPT' && p.pausePending === next.watchdog.pausePending)
      break
    case 'scheduling.changed':
      requireThat(a.type === (p.state === 'running' ? 'RESUME' : 'PAUSE'))
      break
    case 'action.settled':
      requireThat(a.type === 'RECEIPT' && a.effectId === p.actionId && a.outcome !== 'UNCERTAIN'
        && (p.status === 'completed') === (a.outcome === 'CONFIRMED'))
      break
    case 'write.checked':
    case 'test.completed':
      requireThat(a.type === 'CHECKPOINT' || (a.type === 'RECEIPT' && a.outcome === 'CONFIRMED'))
      break
  }
}
const budgetKey = a => tuple(a, STORE_PROTOCOL.budget.key)
const claimKey = a => tuple(a, reconciliation.claimKey)
const branchKey = a => tuple(a, ['planDigest', 'decisionId'])
const intentFields = {
  ...fields('effectId clientRequestId ownerThreadId'), kind: oneOf(...kinds), revision: nat, fence: nat,
}
const claimFields = {
  ...fields('cycleId laneId attemptId clientRequestId'), deadline: timestamp, pageLimit: positive,
}
const phaseGuard = {
  ...fields('projectId cycleId ownerThreadId'), revision: nat, fence: nat,
}
function guardOf(state) {
  return { ...pick(state.cycle, ['projectId', 'cycleId']), revision: state.revision, ...pick(state.lease, ['ownerThreadId', 'fence']) }
}
export const createGuard = guardOf

function checkSample(ctx, a, next) {
  const old = findTarget(ctx.state, a.attemptId).attempt
  const { lane, attempt } = findTarget(next, a.attemptId)
  requireThat(isText(a.sessionRef) && old.sessionRef === a.sessionRef && attempt.sessionRef === a.sessionRef)
  shape(a.sample, budgetFields)
  const previous = ctx.budgets.get(budgetKey(a))?.previous
  const trusted = previous ? previous.lastTrusted : old.budget.stage === 'UNKNOWN' ? null : old.budget
  const lastRisk = previous?.highestRisk ?? (trusted ? band(trusted).percent : 0)
  const { sample } = a
  const { percent, action, stage } = band(sample)
  const highestRisk = Math.max(lastRisk, percent)
  const missing = Object.values(sample).includes(null)
  const over = sample.calls > 100 || sample.assistantTurns > 100 || sample.inputTokens > 250000
  const regressed = trusted && counters.some(k => sample[k] < trusted[k])
  const conflict = previous?.reviewPending || regressed || percent < lastRisk
  const common = { type: 'BUDGET_SAMPLE', attemptId: a.attemptId, sessionRef: a.sessionRef, sample }
  const history = { highestRisk, lastTrusted: trusted, reviewPending: true }
  if (missing) {
    requireThat(equal(a, { ...common, stage: 'UNKNOWN', action: 'FREEZE_AND_TRIP', history })
      && equal(attempt.budget, { ...sample, stage: 'UNKNOWN' }))
  } else if (conflict) {
    const reasons = []
    if (previous?.reviewPending) reasons.push('REVIEW_PENDING')
    if (regressed) reasons.push('COUNTER_REGRESSION')
    if (percent < lastRisk) reasons.push('RISK_REGRESSION')
    requireThat(reasons.includes(a.reason) && equal(a, {
      ...common, ...LIFECYCLE_BUDGET_POLICY.projection.onConflict, reason: a.reason, history,
    }) && equal(attempt.budget, trusted ?? old.budget))
  } else {
    const projected = { ...sample, stage }
    if (over) requireThat(a.action === 'VIOLATION_AND_TRIP')
    else requireThat(a.action === action || (a.action === 'LOCAL_STOP' && percent < 100))
    requireThat(equal(a, {
      ...common, stage, action: a.action, snapshot: LIFECYCLE_BUDGET_POLICY.projection.accept,
      history: { highestRisk, lastTrusted: projected, reviewPending: false },
      ...(a.action === action ? { percent } : {}),
    }) && equal(attempt.budget, projected))
  }
  if (missing || over) requireThat(next.circuitBreaker.open)
  if (over) requireThat(next.metrics.hardViolations > ctx.state.metrics.hardViolations)
  if (missing || conflict || highestRisk >= 85 || a.action === 'LOCAL_STOP') {
    requireThat(['FROZEN', 'STOPPING', 'HANDED_OFF', 'RETIRED'].includes(attempt.status)
      && ['FROZEN', 'CLOSING', 'RELAY_PENDING', 'RETIRED'].includes(lane.status))
  }
  ctx.budgets.set(budgetKey(a), { attemptId: a.attemptId, sessionRef: a.sessionRef, previous: a.history })
}

function checkOriginal(ctx, a) {
  const { lane, attempt } = findTarget(ctx.state, a.attemptId)
  requireThat(a.cycleId === ctx.state.cycle.cycleId && lane.laneId === a.laneId)
  const sources = [...ctx.intents.values()].filter(({ action: i }) => i.laneId === lane.laneId &&
    ['DISPATCH', 'SEND'].includes(i.kind) && i.clientRequestId === a.clientRequestId)
  requireThat(sources.length === 1 && sources[0].action.deadline === a.deadline
    && attempt.deliveries.some(d => d.clientRequestId === a.clientRequestId), 'RECONCILIATION_UNCERTAIN')
  return attempt
}
function claimFor(ctx, ref) {
  const found = ctx.claims.get(ref)
  requireThat(found, 'RECONCILIATION_UNCERTAIN')
  return found
}
function checkPage(ctx, a, next, now, replay) {
  if (a.type === 'RECONCILIATION_CLAIM') {
    shape(a, { type: isText, ...claimFields, ...(replay ? { claimRef: isText } : {}) })
    requireThat(!ctx.taken.has(claimKey(a)), 'CLAIM_TAKEN')
    checkOriginal(ctx, a)
    requireThat(now < Date.parse(a.deadline), 'RECONCILIATION_EXPIRED')
    const claim = replay ? a : { ...a, claimRef: randomUUID() }
    requireThat(!ctx.claims.has(claim.claimRef))
    ctx.taken.add(claimKey(a))
    ctx.claims.set(claim.claimRef, { ...claim, chargedPages: 0, pendingPage: null })
    return claim
  }
  const claim = claimFor(ctx, a.claimRef)
  const old = checkOriginal(ctx, claim)
  requireThat(now < Date.parse(claim.deadline), 'RECONCILIATION_EXPIRED')
  const { attempt } = findTarget(next, claim.attemptId)
  if (a.type === 'RECONCILIATION_PAGE_MERGED') {
    shape(a, { type: isText, claimRef: isText, pageNumber: positive })
    const page = claim.pendingPage
    requireThat(page?.pageNumber === a.pageNumber, 'RECONCILIATION_UNCERTAIN')
    if (page.kind === 'READ') {
      const receipt = ctx.receipts.get(page.readEffectId)?.action
      requireThat(old.cursors.pendingRead && !attempt.cursors.pendingRead && attempt.cursors.seenDigest
        && (!receipt || receipt.outcome === 'CONFIRMED'), 'RECONCILIATION_UNCERTAIN')
      ctx.mergedReads.add(page.readEffectId)
    }
    claim.pendingPage = null
    return a
  }
  shape(a, {
    type: isText, ...claimFields, claimRef: isText, pageNumber: positive, kind: oneOf('LIST', 'READ'),
    reason: oneOf(...(a.kind === 'LIST' ? BRIDGE_RECONCILIATION.listReasons.slice(1) : BRIDGE_RECONCILIATION.readReasons)),
    ...(a.kind === 'READ' ? { readEffectId: isText } : {}),
  })
  requireThat(same(claim, a, Object.keys(claimFields)))
  requireThat(a.pageNumber > claim.chargedPages, 'PAGE_ALREADY_CHARGED')
  requireThat(claim.chargedPages < claim.pageLimit, 'RECONCILIATION_EXHAUSTED')
  requireThat(!claim.pendingPage && a.pageNumber === claim.chargedPages + 1, 'RECONCILIATION_UNCERTAIN')
  if (a.kind === 'READ') {
    const read = ctx.intents.get(a.readEffectId)?.action
    const binding = ctx.readBindings.get(a.readEffectId)
    requireThat(read?.kind === 'READ' && read.deadline === claim.deadline && read.laneId === claim.laneId
      && same(read, ctx.state.lease, ['ownerThreadId', 'fence']) && binding.claimRef === claim.claimRef
      && binding.pageNumber === a.pageNumber && old.childThreadId && old.childThreadId === binding.threadId
      && old.cursors.pendingRead && equal(old.cursors, binding.cursors) && !ctx.receipts.has(read.effectId)
      && !ctx.mergedReads.has(read.effectId), 'RECONCILIATION_UNCERTAIN')
  }
  claim.chargedPages++
  claim.pendingPage = a
  return a
}

function checkApproval(ctx, a, next, time, replay, options) {
  const pending = a.decision === 'PENDING'
  const id = a.binding?.approvalId ?? a.approvalId
  const binding = pending ? a.binding : ctx.approvals.get(id)
  requireThat(binding && !ctx.closed.has(id), 'APPROVAL_CLOSED')
  if (pending || !replay) {
    shape(a, { type: isText, decision: oneOf('PENDING', 'APPROVE', 'DENY', 'RECHECK'), binding: object })
    shape(a.binding, bindingFields)
    requireThat(equal(a.binding, binding))
  }
  const lane = next.lanes.find(l => l.currentAttemptId === binding.attemptId)
  const expired = Date.parse(time) >= Date.parse(binding.expiresAt)
  const changed = (binding.attemptId !== null && (!lane || lane.scopeDigest !== binding.scopeDigest
    || lane.status === 'RETIRED')) || next.cycle.planDigest !== (ctx.approvalPlans.get(id) ?? next.cycle.planDigest)
    || (!replay && options.matchesApproval && !options.matchesApproval(copy(binding), copy(next)))
  let payload
  if (pending) {
    requireThat(!ctx.approvals.has(id) && !changed && !expired)
    ctx.approvals.set(id, binding)
    ctx.approvalPlans.set(id, next.cycle.planDigest)
    payload = binding
  } else {
    const decision = expired ? 'EXPIRED' : changed ? 'INVALIDATED'
      : replay ? a.decision : ({ APPROVE: 'APPROVED', DENY: 'REJECTED' })[a.decision]
    requireThat(Object.hasOwn(approval.outcomes, decision) && (expired || decision !== 'EXPIRED'))
    const receipt = { type: 'APPROVAL', approvalId: id, revision: binding.revision, decision, consumedAt: time }
    if (replay) requireThat(equal(a, receipt))
    a = receipt
    ctx.approvals.delete(id)
    ctx.closed.add(id)
    payload = { approvalId: id, outcome: approval.outcomes[decision] }
  }
  return { action: a, event: {
    type: pending ? 'approval.requested' : 'approval.resolved', occurredAt: time, source: options.mock ? 'mock' : 'local',
    correlationId: JSON.stringify([id, a.decision]), nodeId: binding.nodeId,
    ...(binding.attemptId && lane ? { attemptId: binding.attemptId, laneId: lane.laneId } : {}), payload,
  } }
}
function protective(state, a) {
  if (a.kind === 'PAUSE') return Boolean(state.watchdog.scheduledTaskId)
  const attempt = state.lanes.find(l => l.laneId === a.laneId)?.attempts.at(-1)
  if (a.kind === 'READ') return Boolean(attempt?.childThreadId)
  return a.kind === 'CANCEL' && attempt?.deliveries.some(d => d.taskId && !['SETTLED', 'CANCELLED'].includes(d.status))
}

function duplicate(ctx, { command, action: a }) {
  requireThat(isText(a.type))
  if (a.type.startsWith('RECONCILIATION_') || a.type === 'RECEIPT') requireThat(command === null)
  if (command !== null) {
    shape(command, fields('clientRequestId contentDigest'))
    const original = ctx.commands.get(command.clientRequestId)
    if (original) {
      requireThat(original.command.contentDigest === command.contentDigest, 'REQUEST_CONFLICT')
      return original
    }
  }
  if (a.type === 'BRANCH') {
    const existing = ctx.branches.get(branchKey(a))
    if (existing) {
      requireThat(equal(a, existing.action), 'BRANCH_CONFLICT')
      return existing
    }
  }
  if (a.type === 'INTENT' || a.type === 'RECEIPT') {
    const intent = ctx.intents.get(a.effectId)
    if (a.type === 'INTENT' && intent) {
      requireThat(equal(a, intent.action), 'AMBIGUOUS_PENDING_INTENT')
      return intent
    }
    if (a.type === 'RECEIPT') {
      requireThat(intent, 'ORPHAN_EFFECT_UNKNOWN')
      requireThat(same(a, intent.action, STORE_PROTOCOL.receiptIdentity))
      const receipt = ctx.receipts.get(a.effectId)
      if (receipt && (receipt.action.outcome !== 'UNCERTAIN' || a.outcome === 'UNCERTAIN')) {
        requireThat(a.outcome === 'UNCERTAIN' || equal(a, receipt.action), 'RECEIPT_CONFLICT')
        return receipt
      }
      requireThat(!ctx.mergedReads.has(a.effectId), 'RECEIPT_CONFLICT')
    }
  }
}
function checkGuard(state, guard, action, now) {
  shape(guard, phaseGuard)
  requireThat(same(guard, state.cycle, ['projectId', 'cycleId']))
  requireThat(same(guard, state.lease, ['ownerThreadId', 'fence'])
    && (action.type === 'TAKEOVER' || now < Date.parse(state.lease.expiresAt)), 'STALE_LEASE')
  requireThat(guard.revision === state.revision, 'STALE_REVISION')
  if (state.circuitBreaker.open) {
    const allowed = ['PAUSE', 'RECEIPT', 'RECONCILIATION_CLAIM', 'RECONCILIATION_PAGE',
      'RECONCILIATION_PAGE_MERGED', 'BUDGET_SAMPLE', 'TAKEOVER'].includes(action.type)
      || (action.type === 'INTENT' && protective(state, action))
    requireThat(allowed, 'CIRCUIT_OPEN')
  }
}
function checkIntent(ctx, a, next, now) {
  shape(a, { type: isText, ...intentFields, laneId: maybeText, deadline: timestamp, placeholderDigest: isText })
  const state = ctx.state
  requireThat(same(a, state.lease, ['ownerThreadId', 'fence']) && a.revision === state.revision, 'STALE_LEASE')
  requireThat(now < Date.parse(a.deadline) && now < Date.parse(next.lease.expiresAt))
  requireThat(![...ctx.intents.values()].some(e => e.action.clientRequestId === a.clientRequestId), 'REQUEST_CONFLICT')
  if (ctx.paused || state.circuitBreaker.open) requireThat(protective(state, a), 'CIRCUIT_OPEN')
  const lane = next.lanes.find(l => l.laneId === a.laneId)
  const attempt = lane?.attempts.at(-1)
  if (a.kind === 'READ') {
    const active = [...ctx.claims.values()].filter(c => c.attemptId === attempt?.attemptId && c.deadline === a.deadline)
    requireThat(active.length === 1 && attempt.childThreadId && attempt.cursors.pendingRead
      && !active[0].pendingPage && active[0].chargedPages < active[0].pageLimit, 'RECONCILIATION_UNCERTAIN')
    ctx.readBindings.set(a.effectId, {
      claimRef: active[0].claimRef, pageNumber: active[0].chargedPages + 1,
      threadId: attempt.childThreadId, cursors: attempt.cursors,
    })
  }
  if (['DISPATCH', 'SEND'].includes(a.kind)) {
    requireThat(attempt && ['RESERVED', 'ACTIVE'].includes(attempt.status)
      && attempt.deliveries.some(d => d.clientRequestId === a.clientRequestId && d.status === 'INTENT')
      && !ctx.budgets.get(budgetKey(attempt))?.previous.reviewPending)
    for (const claim of ctx.claims.values()) {
      if (claim.attemptId === attempt.attemptId) {
        requireThat(!claim.pendingPage && claim.chargedPages > 0 && now < Date.parse(claim.deadline),
          'RECONCILIATION_UNCERTAIN')
      }
    }
    if (a.kind === 'SEND') requireThat(attempt.status === 'ACTIVE')
  }
}
function checkPending(ctx, a, next, merge) {
  const previous = ctx.state.eventLog.pendingEffects
  const expected = [...previous]
  if (a.type === 'INTENT') {
    const pending = next.eventLog.pendingEffects.find(p => p.effectId === a.effectId)
    requireThat(pending?.status === 'INTENT' && same(pending, a, ['kind', 'fence', 'laneId']))
    expected.push(pending)
  } else if (a.type === 'RECEIPT' || merge?.kind === 'READ') {
    const id = a.type === 'RECEIPT' ? a.effectId : merge.readEffectId
    const index = expected.findIndex(p => p.effectId === id)
    if (index < 0) requireThat(merge && ctx.receipts.get(id)?.action.outcome === 'CONFIRMED', 'MISSING_PENDING_INTENT')
    else if (a.outcome === 'UNCERTAIN') expected[index] = { ...expected[index], status: 'UNCERTAIN' }
    else expected.splice(index, 1)
  }
  requireThat(equal(expected, next.eventLog.pendingEffects))
}

function checkDelta(ctx, a, next, merge) {
  const old = ctx.state
  checkState(next)
  requireThat(same(next.eventLog, old.eventLog, ['journalPosition', 'journalDigest', 'lastEventId']))
  requireThat(next.revision === old.revision + 1, 'STALE_REVISION')
  requireThat(same(next.cycle, old.cycle, ['cycleId', 'projectId', 'environmentId', 'createdAt'])
    && Date.parse(next.cycle.updatedAt) >= Date.parse(old.cycle.updatedAt))
  if (a.type === 'TAKEOVER') {
    shape(a, { type: isText, previousExecutorStopped: oneOf(true), nextOwnerThreadId: isText })
    requireThat(next.lease.fence === old.lease.fence + 1 && next.lease.ownerThreadId === a.nextOwnerThreadId, 'STALE_LEASE')
  } else requireThat(same(old.lease, next.lease, ['ownerThreadId', 'fence']), 'STALE_LEASE')
  if (old.circuitBreaker.open) requireThat(equal(old.circuitBreaker, next.circuitBreaker), 'CIRCUIT_OPEN')
  if (next.phase !== old.phase) {
    requireThat(CYCLE_TRANSITIONS[old.phase].includes(next.phase)
      && (a.type === 'TRANSITION' || next.circuitBreaker.open || (a.type === 'BUDGET_SAMPLE' && next.phase === 'HANDOFF_RELAY')))
    if (Object.hasOwn(gates, next.phase)) requireThat(!next.eventLog.pendingEffects.length)
  }
  const replan = next.phase === 'PLANNING' && Object.hasOwn(gates, old.phase)
  requireThat(next.cycle.fixRounds === old.cycle.fixRounds + Number(replan))
  if (replan) requireThat(next.gates.checkedTree === null && next.gates.build === 'PENDING' && next.gates.smoke === 'PENDING')
  for (const key of Object.keys(old.metrics)) {
    if (!['running', 'passRate'].includes(key)) requireThat(next.metrics[key] >= old.metrics[key])
  }
  for (const lane of old.lanes) {
    const after = next.lanes.find(l => l.laneId === lane.laneId)
    requireThat(after && after.attempts.length >= lane.attempts.length)
    for (const [i, before] of lane.attempts.entries()) {
      const current = after.attempts[i]
      requireThat(same(current, before, ['attemptId', 'taskHash', 'predecessorId']))
      for (const key of ['sessionRef', 'childThreadId']) if (before[key]) requireThat(before[key] === current[key])
      if (a.type !== 'BUDGET_SAMPLE' || a.attemptId !== before.attemptId) requireThat(equal(before.budget, current.budget))
      const startRead = a.kind === 'READ' && a.type === 'INTENT' && a.laneId === lane.laneId && before.attemptId === lane.currentAttemptId
      if (merge?.kind === 'READ' && merge.attemptId === before.attemptId) {
        requireThat(current.cursors.messages >= before.cursors.messages && current.cursors.activity >= before.cursors.activity)
      } else if (startRead) {
        requireThat(!before.cursors.pendingRead && equal(current.cursors, { ...before.cursors, pendingRead: true }))
      } else requireThat(equal(before.cursors, current.cursors))
      const history = ctx.budgets.get(budgetKey(before))?.previous
      if (history?.reviewPending || history?.highestRisk >= 85)
        requireThat(!['ACTIVE', 'RESERVED'].includes(current.status))
    }
  }
  checkPending(ctx, a, next, merge)
}

function decide(ctx, a, next, time, replay, options) {
  const now = Date.parse(time)
  let extra
  switch (a.type) {
    case 'INTENT':
      checkIntent(ctx, a, next, now)
      break
    case 'RECEIPT':
      shape(a, { type: isText, ...intentFields, outcome: oneOf('CONFIRMED', 'FAILED', 'UNCERTAIN'), resultDigest: maybeText })
      break
    case 'BRANCH': {
      shape(a, { ...fields('type planDigest decisionId nodeId'), selectedEdges: Array.isArray, skippedEdges: Array.isArray })
      const edges = [...a.selectedEdges, ...a.skippedEdges]
      unique(edges)
      requireThat(edges.length && edges.every(isText) && a.planDigest === ctx.state.cycle.planDigest
        && a.planDigest === next.cycle.planDigest)
      // 恢复只读取当时已验证的完整选择，不查询当前图。
      if (!replay) {
        const outgoing = options.outgoingEdges?.[a.nodeId]
        requireThat(Array.isArray(outgoing) && equal([...outgoing].sort(), edges.sort()))
      }
      break
    }
    case 'APPROVAL': {
      const result = checkApproval(ctx, a, next, time, replay, options)
      a = result.action
      extra = result.event
      break
    }
    case 'RECONCILIATION_CLAIM':
    case 'RECONCILIATION_PAGE':
    case 'RECONCILIATION_PAGE_MERGED':
      a = checkPage(ctx, a, next, now, replay)
      break
    case 'BUDGET_SAMPLE':
      checkSample(ctx, a, next)
      break
    case 'TRANSITION':
      shape(a, { type: isText, phase: oneOf(next.phase) })
      break
    case 'CHECKPOINT':
      shape(a, fields('type attemptId checkpointDigest'))
      findTarget(next, a.attemptId)
      break
    case 'PAUSE':
    case 'RESUME':
      shape(a, { type: isText })
      ctx.paused = a.type === 'PAUSE'
      break
    case 'TAKEOVER':
      requireThat(Date.parse(next.lease.expiresAt) > now, 'STALE_LEASE')
      break
    default:
      requireThat(false)
  }
  return { action: a, extra }
}
function identity(guard, a, position) {
  const keys = {
    INTENT: effectKey, RECEIPT: effectKey, BRANCH: STORE_PROTOCOL.branch.key,
    RECONCILIATION_CLAIM: ['projectId', 'type', ...reconciliation.claimKey],
    RECONCILIATION_PAGE: ['projectId', 'type', ...reconciliation.pageKey],
    RECONCILIATION_PAGE_MERGED: ['projectId', 'type', ...reconciliation.pageKey],
    APPROVAL: [...approval.key, 'decision'],
  }
  return tuple({ ...guard, ...a, ...a.binding, position }, keys[a.type] ?? ['projectId', 'cycleId', 'type', 'position'])
}
function newContext(state, commands) {
  return {
    state, commands, paused: false, trippedAt: 0, decisions: [], events: [], ids: new Set(), branches: new Map(),
    intents: new Map(), receipts: new Map(), readBindings: new Map(), mergedReads: new Set(),
    approvals: new Map(), closed: new Set(), approvalPlans: new Map(), budgets: new Map(),
    claims: new Map(), taken: new Set(),
  }
}
function checkpoint(state, entry) {
  return {
    ...state, eventLog: {
      ...state.eventLog, journalPosition: entry.position, journalDigest: entry.digest, lastEventId: entry.eventId,
    },
  }
}
// 用完整的本地投影生成摘要，排除由该摘要本身派生的三个快照指针。
function makeRecord(ctx, input, next, time, options, existing) {
  const { guard, command, action: draft } = input
  requireThat(timestamp(time))
  checkGuard(ctx.state, guard, draft, Date.parse(time))
  const merge = draft.type === 'RECONCILIATION_PAGE_MERGED' ? ctx.claims.get(draft.claimRef)?.pendingPage : null
  const { action, extra } = decide(ctx, draft, next, time, !!existing, options)
  const drafts = [...input.events]
  requireThat(!drafts.some(e => e.type === 'approval.requested' || e.type === 'approval.resolved'))
  if (extra) drafts.push(extra)
  const position = ctx.state.eventLog.journalPosition + 1
  const eventId = existing?.eventId ?? randomUUID()
  const revision = next.revision
  const cycleId = next.cycle.cycleId
  const events = drafts.map((e, i) => {
    checkEvent(e, ctx.state, next, action, options.mock)
    return {
      ...e, eventId: existing?.events[i]?.eventId ?? randomUUID(), seq: ctx.events.length + i + 1,
      cycleId, revision, fence: next.lease.fence,
    }
  })
  checkDelta(ctx, action, next, merge)
  for (const id of [eventId, ...events.map(e => e.eventId)]) {
    requireThat(isText(id) && !ctx.ids.has(id))
    ctx.ids.add(id)
  }
  const accepted = { actionId: action.effectId ?? eventId, cycleId, revision }
  const unsigned = {
    position, eventId, dedupeKey: identity(guard, action, position), previousDigest: ctx.state.eventLog.journalDigest,
    recordedAt: time, guard, command: command ? { ...command, accepted } : null, action,
    events, highWaterSeq: ctx.events.length + events.length,
  }
  const state = { ...next, eventLog: { ...ctx.state.eventLog, pendingEffects: next.eventLog.pendingEffects } }
  const entry = { ...unsigned, digest: digest({ ...unsigned, state }) }
  if (existing) requireThat(equal(existing, entry), 'DIGEST_MISMATCH')
  if (command) ctx.commands.set(command.clientRequestId, entry)
  if (action.type === 'INTENT') ctx.intents.set(action.effectId, entry)
  else if (action.type === 'RECEIPT') ctx.receipts.set(action.effectId, entry)
  else {
    ctx.decisions.push(action)
    if (action.type === 'BRANCH') ctx.branches.set(branchKey(action), entry)
  }
  for (const e of events) ctx.events.push(e)
  // 以首次开路位置为撤销边界，覆盖其他实例已经登记、尚未发送的保护动作。
  if (!ctx.state.circuitBreaker.open && state.circuitBreaker.open) ctx.trippedAt = position
  ctx.state = checkpoint(state, entry)
  return { entry, state }
}

function snapshot(ctx) {
  return { state: ctx.state, seq: ctx.events.length, pendingApprovals: [...ctx.approvals.values()] }
}
function recoverProjection(ctx, replayedLocalEntries) {
  const pendingIntentsByEffectId = new Map()
  for (const p of ctx.state.eventLog.pendingEffects) {
    const intent = ctx.intents.get(p.effectId)?.action
    requireThat(intent && same(intent, p, ['kind', 'fence', 'laneId']), 'MISSING_PENDING_INTENT')
    pendingIntentsByEffectId.set(p.effectId, intent)
  }
  return {
    ...snapshot(ctx), status: 'RECOVERED', decisions: ctx.decisions,
    branchChoices: [...ctx.branches.values()].map(({ action: a }) => ({
      nodeId: a.nodeId, selectedEdgeIds: a.selectedEdges, skippedEdgeIds: a.skippedEdges,
    })),
    reconciliationClaims: [...ctx.claims.values()], budgetHistory: [...ctx.budgets.values()],
    pendingIntentsByEffectId, replayedLocalEntries, externalActionsReplayed: 0,
  }
}
function initialRecord(state, previousDigest) {
  checkState(state)
  requireThat(state.eventLog.journalPosition === 0 && state.eventLog.journalDigest === null
    && state.eventLog.lastEventId === null, 'INVALID_SNAPSHOT')
  requireThat(!state.eventLog.pendingEffects.length, 'MISSING_PENDING_INTENT')
  requireThat(state.lanes.every(l => l.attempts.every(a => !a.cursors.pendingRead)), 'ORPHAN_EFFECT_UNKNOWN')
  return { initial: state, previousDigest, digest: digest({ initial: state, previousDigest }) }
}
function originalInput(e) {
  const events = e.events.map(({ eventId, seq, cycleId, revision, fence, ...draft }) => draft)
  if (e.action.type === 'APPROVAL') events.pop()
  return {
    guard: e.guard, action: e.action, events,
    command: e.command === null ? null : pick(e.command, ['clientRequestId', 'contentDigest']),
  }
}

// 校验完整日志后才允许覆盖滞后的快照。仅在显式恢复时安装尾部投影。
function restore(records, stored, options) {
  const cycles = new Map()
  const commands = new Map()
  let current
  let seen = -1
  if (stored !== null) {
    try { checkState(stored) } catch { throw new Boundary(stopped('INVALID_SNAPSHOT')) }
    if (!records.length) throw new Boundary(stopped('JOURNAL_GAP'))
  }
  try {
    for (const [index, record] of records.entries()) {
      if (Object.hasOwn(record, 'initial')) {
        const state = record.initial
        requireThat(!cycles.has(state.cycle.cycleId) && (!current || (current.state.phase === 'CYCLE_DONE'
          && current.state.cycle.projectId === state.cycle.projectId && current.state.lease.fence < state.lease.fence)))
        const start = initialRecord(state, current?.state.eventLog.journalDigest ?? null)
        requireThat(equal(start, record), 'DIGEST_MISMATCH')
        current = newContext(state, commands)
        cycles.set(state.cycle.cycleId, current)
      } else {
        const { entry, state } = record
        requireThat(current && current.state.eventLog.journalPosition + 1 === entry.position, 'JOURNAL_GAP')
        requireThat(entry.previousDigest === current.state.eventLog.journalDigest, 'DIGEST_MISMATCH')
        const { digest: signed, ...unsigned } = entry
        requireThat(signed === digest({ ...unsigned, state }), 'DIGEST_MISMATCH')
        const input = originalInput(entry)
        requireThat(!duplicate(current, input))
        const rebuilt = makeRecord(current, input, state, entry.recordedAt, options, entry)
        requireThat(equal(rebuilt, record), 'DIGEST_MISMATCH')
      }
      const state = current.state
      if (stored && stored.cycle.cycleId === state.cycle.cycleId &&
          stored.eventLog.journalPosition === state.eventLog.journalPosition) {
        for (const p of stored.eventLog.pendingEffects) {
          requireThat(current.intents.has(p.effectId), 'MISSING_PENDING_INTENT')
        }
        requireThat(equal(stored, state), 'DIGEST_MISMATCH')
        seen = index
      }
    }
  } catch (error) {
    if (error.result?.status === 'STOPPED') throw error
    throw new Boundary(stopped('CORRUPTION'))
  }
  if (current && seen < 0) {
    requireThat(!stored && records.length === 1, stored ? 'JOURNAL_GAP' : 'INVALID_SNAPSHOT')
  }
  return { current, cycles, behind: records.length - 1 - seen }
}
function readJson(raw, reason) {
  try {
    const value = JSON.parse(raw)
    requireThat(raw === JSON.stringify(value))
    return value
  } catch { throw new Boundary(stopped(reason)) }
}
async function optionalFile(path) {
  try { return await readFile(path, 'utf8') } catch (e) {
    if (e.code === 'ENOENT') return null
    throw e
  }
}
// 日志只追加，快照只替换；用文件身份、长度和时间戳识别预读期间的并发改动。
async function version(path) {
  try {
    const { dev, ino, size, mtimeNs, ctimeNs } = await stat(path, { bigint: true })
    return [dev, ino, size, mtimeNs, ctimeNs]
  } catch (e) {
    if (e.code === 'ENOENT') return null
    throw e
  }
}
async function writeSynced(path, data, flag) {
  const handle = await open(path, flag, 0o600)
  try {
    await handle.writeFile(data)
    await handle.sync()
  } finally { await handle.close() }
}
async function syncDirectory(dir) {
  let handle
  try {
    handle = await open(dir, 'r')
    await handle.sync()
  } catch (e) {
    // 部分平台不支持目录句柄或目录刷盘；其他错误不得吞掉。
    if (!['EISDIR', 'EINVAL', 'ENOTSUP', 'ENOSYS'].includes(e.code) &&
        !(process.platform === 'win32' && ['EPERM', 'EACCES', 'EBADF'].includes(e.code))) throw e
  } finally { await handle?.close() }
}
const queues = new Map()
async function exclusive(key, task) {
  const result = (queues.get(key) ?? Promise.resolve()).then(task, task)
  queues.set(key, result)
  try { return await result } finally {
    if (queues.get(key) === result) queues.delete(key)
  }
}
function fileBackend(dir) {
  const journal = join(dir, 'journal.jsonl')
  const target = join(dir, 'state.json')
  const versions = () => Promise.all([version(journal), version(target)])
  return {
    lock: (load, task) => exclusive(dir, async () => {
      // 在系统锁外校验摘要链；若读到另一写者的中间状态，取得锁后只重新读取一次。
      const before = await versions()
      const prepared = await load().then(db => ({ db }), error => ({ error }))
      // 仅以 Node 内建 SQLite 的操作系统文件锁互斥；进程退出即释放，不依赖过期锁文件推断。
      let mutex
      try {
        await mkdir(dir, { recursive: true })
        const { DatabaseSync } = await import('node:sqlite')
        mutex = new DatabaseSync(join(dir, 'project.lock'))
        mutex.exec('BEGIN IMMEDIATE')
      } catch {
        mutex?.close()
        throw new Boundary(stopped('LOCK_FAILURE'))
      }
      try {
        if (!equal(before, await versions())) return await task(await load())
        if (prepared.error) throw prepared.error
        return await task(prepared.db)
      } finally { mutex.close() }
    }),
    async load() {
      const [raw, state] = await Promise.all([optionalFile(journal), optionalFile(target)])
      requireThat(raw === null || raw.endsWith('\n'), 'CORRUPTION')
      const records = raw === null ? [] : raw.slice(0, -1).split('\n').map(line => readJson(line, 'CORRUPTION'))
      return [records, state === null ? null : readJson(state, 'INVALID_SNAPSHOT')]
    },
    append: record => writeSynced(journal, JSON.stringify(record) + '\n', 'a'),
    async replace(state) {
      const temp = join(dir, '.state-' + randomUUID() + '.tmp')
      try {
        await writeSynced(temp, JSON.stringify(state), 'wx')
        await rename(temp, target)
        await syncDirectory(dir)
      } catch (error) {
        if (error.code !== 'EEXIST') await unlink(temp).catch(() => {})
        throw error
      }
    },
  }
}
function memoryBackend() {
  const records = []
  let state = null
  return {
    lock: (load, task) => exclusive(records, async () => task(await load())),
    load: () => [structuredClone(records), structuredClone(state)],
    append: record => records.push(structuredClone(record)),
    replace: next => { state = structuredClone(next) },
  }
}

const resync = reason => ({ event: 'resync', reason, next: 'fetch_snapshot' })
function page(ctx, cursor, limit, upper, options) {
  if (!ctx || cursor.mode !== (options.mock ? 'mock' : 'real') || !nat(cursor.fence)) return resync('invalid_cursor')
  if (ctx.state.lease.fence !== cursor.fence) return resync('fence_changed')
  const offset = cursor['Last-Event-ID']
  const initial = Object.hasOwn(cursor, 'after')
  if (initial === Object.hasOwn(cursor, 'Last-Event-ID')
    || (!initial && !(typeof offset === 'string' && /^(0|[1-9]\d*)$/.test(offset)))) return resync('invalid_cursor')
  const after = initial ? cursor.after : Number(offset)
  const highWaterSeq = upper === undefined ? ctx.events.length : upper
  if (!positive(limit) || !nat(after) || !nat(highWaterSeq) || after > highWaterSeq) return resync('invalid_cursor')
  if (highWaterSeq > ctx.events.length) return resync('log_gap')
  if (after < ctx.events.length - options.retention) return resync('outside_retention')
  const nextAfter = Math.min(after + limit, highWaterSeq)
  const events = ctx.events.slice(after, nextAfter)
  if (events.some((e, i) => e.seq !== after + i + 1)) return resync('log_gap')
  if (events.some(e => e.fence !== cursor.fence)) return resync('fence_changed')
  return { event: 'replay', events, highWaterSeq, nextAfter, hasMore: nextAfter < highWaterSeq }
}
function failure(error) {
  if (error instanceof Boundary) return error.result
  return stopped(['ENOSPC', 'EDQUOT', 'EFBIG'].includes(error.code) ? 'CAPACITY_EXHAUSTED' : 'PERSISTENCE_FAILURE')
}

function service(backend, config, namespace) {
  requireThat(STORE_PROTOCOL.namespaces.includes(namespace))
  const options = { ...config, mock: namespace === 'SIMULATION', retention: config.retention ?? Infinity }
  requireThat(options.retention === Infinity || positive(options.retention))
  if (options.outgoingEdges) options.outgoingEdges = copy(options.outgoingEdges)
  const now = () => new Date(options.now ? options.now() : Date.now()).toISOString()
  const published = new Map()
  const fresh = new Set()
  const notify = async (ctx) => {
    if (!options.publishCommitted) return
    const { projectId, cycleId } = ctx.state.cycle
    for (const e of ctx.events.slice(published.get(cycleId) ?? 0)) {
      try {
        await options.publishCommitted(projectId, copy(e))
        published.set(cycleId, Math.max(e.seq, published.get(cycleId) ?? 0))
      } catch { break } // 已提交记录不能回滚，下一次从未确认序号补发。
    }
  }
  async function run(key, op, recovering = false) {
    let publication
    const load = async () => restore(...await backend.load(), options)
    const value = await backend.lock(load, async db => {
      const ctx = db.cycles.get(key.cycleId)
      const matches = ctx && ctx.state.cycle.projectId === key.projectId
      if (db.behind) {
        requireThat(recovering && matches && ctx === db.current, 'PERSISTENCE_FAILURE')
        await backend.replace(ctx.state)
      }
      const result = await op(matches ? ctx : null, db, c => { publication = c })
      return structuredClone(result)
    })
    if (publication) await notify(publication)
    return value
  }
  return {
    async initialize(initial) {
      const state = copy(initial)
      return run(state.cycle, async (ctx, db) => {
        requireThat(!ctx, 'REQUEST_CONFLICT')
        const prior = db.current?.state
        if (prior) requireThat(prior.phase === 'CYCLE_DONE' && prior.cycle.projectId === state.cycle.projectId
          && state.lease.fence > prior.lease.fence, 'STALE_LEASE')
        const record = initialRecord(state, prior?.eventLog.journalDigest ?? null)
        await backend.append(record)
        await backend.replace(state)
        return state
      })
    },
    async read(key) {
      return run(copy(key), ctx => ctx?.state ?? null)
    },
    async readSnapshot(key) {
      return run(copy(key), ctx => ctx ? snapshot(ctx) : null)
    },
    async commit(input, candidate) {
      try {
        const request = copy(input)
        const next = copy(candidate)
        shape(request, { guard: object, command: nullable(object), action: object, events: Array.isArray })
        return await run(request.guard, async (ctx, db, publish) => {
          requireThat(ctx)
          const existing = duplicate(ctx, request)
          if (existing) return { status: 'DUPLICATE', entry: existing, state: ctx.state }
          requireThat(ctx === db.current, 'STALE_LEASE')
          const record = makeRecord(ctx, request, next, now(), options)
          await backend.append(record)
          await backend.replace(ctx.state)
          if (record.entry.action.type === 'INTENT') fresh.add(record.entry.eventId)
          if (record.entry.position === ctx.trippedAt) fresh.clear()
          publish(ctx)
          return { status: 'COMMITTED', entry: record.entry, state: ctx.state }
        })
      } catch (e) { return failure(e) }
    },
    async checkBeforeEffect(input, original) {
      try {
        const guard = copy(input)
        const intent = copy(original)
        return await run(guard, (ctx, db) => {
          requireThat(ctx && ctx === db.current)
          const time = Date.parse(now())
          checkGuard(ctx.state, guard, intent, time)
          const entry = ctx.intents.get(intent.effectId)
          const pending = ctx.state.eventLog.pendingEffects.find(p => p.effectId === intent.effectId)
          requireThat(entry && entry.position > ctx.trippedAt && fresh.has(entry.eventId)
            && equal(entry.action, intent) && pending?.status === 'INTENT'
            && same(intent, guard, ['ownerThreadId', 'fence']) && time < Date.parse(intent.deadline))
          if (ctx.paused || ctx.state.circuitBreaker.open) requireThat(protective(ctx.state, intent))
          if (intent.kind === 'READ') {
            const binding = ctx.readBindings.get(intent.effectId)
            requireThat(claimFor(ctx, binding.claimRef).pendingPage?.readEffectId === intent.effectId)
          }
          if (['DISPATCH', 'SEND'].includes(intent.kind)) {
            const a = ctx.state.lanes.find(l => l.laneId === intent.laneId)?.attempts.at(-1)
            requireThat(a && ['ACTIVE', 'RESERVED'].includes(a.status)
              && !ctx.budgets.get(budgetKey(a))?.previous.reviewPending)
          }
          return 'PRECHECKED'
        })
      } catch { return 'BLOCKED' }
    },
    async readEvents(input, limit, highWaterSeq) {
      try {
        const cursor = copy(input)
        return await run(cursor, ctx => page(ctx, cursor, limit, highWaterSeq, options))
      } catch (e) { return e.result?.status === 'REJECTED' ? resync('invalid_cursor') : failure(e) }
    },
    async recover(key) {
      try {
        return await run(copy(key), (ctx, db, publish) => {
          requireThat(ctx, 'INVALID_SNAPSHOT')
          for (const entry of ctx.intents.values()) fresh.delete(entry.eventId)
          publish(ctx)
          return recoverProjection(ctx, db.behind)
        }, true)
      } catch (e) { return e.result?.status === 'REJECTED' ? stopped('INVALID_SNAPSHOT') : failure(e) }
    },
  }
}
export function createMemoryStore(options = {}) {
  return service(memoryBackend(), options, options.namespace ?? 'SIMULATION')
}
export function createStore(options) {
  requireThat(isText(options?.projectRoot))
  const namespace = options.namespace ?? 'MANAGED'
  const dir = namespace === 'MANAGED' ? '.pirten-autopilot'
    : namespace === 'GENERAL' ? '.orchestrator-general' : '.orchestrator-simulation'
  return service(fileBackend(resolve(options.projectRoot, dir)), options, namespace)
}

// 联调起点只提供合法空闲态，不替调用方授予任何运行权限。
export function createInitialState({
  projectId = 'mock-placeholder', cycleId = 'mock-placeholder', ownerThreadId = 'mock-placeholder',
  planDigest = 'mock-placeholder', now = Date.now(),
} = {}) {
  const date = new Date(now)
  const createdAt = date.toISOString()
  const label = 'mock-placeholder'
  return {
    schemaVersion: 1, revision: 0, phase: 'IDLE',
    cycle: {
      projectId, cycleId, environmentId: label, baseRevision: label, planDigest, policyVersion: label,
      createdAt, updatedAt: createdAt, deadline: new Date(+date + 86400000).toISOString(),
      parallelism: 1, fixRounds: 0, maxFixRounds: 2, commitAuthorized: false, watchdogAuthorized: false,
      autoCompactTokenLimit: 1000000, titleRoute: 'UNVERIFIED', admission: 'PENDING',
    },
    supervisor: {
      parentThreadId: label, threadId: ownerThreadId, taskId: label, runId: label, nonPirtenVerified: false,
      delegationAuthorized: false, capabilitiesVerified: false, providerInstanceId: 'antigravity',
      model: 'gemini-pro-orchestrator-neon',
    },
    lease: { ownerThreadId, fence: 1, expiresAt: new Date(+date + 3600000).toISOString(), exclusive: 'NONE' },
    redaction: {
      policyDigest: label,
      layer1: { preToolUseTrusted: false, denyProbePassed: false, sandboxVerified: false },
      layer2: { repositoryScanned: false, dispatchScanned: false, registryVerified: false },
      layer3: {
        httpVerified: false, websocketVerified: false, historyVerified: false, routeVerified: false,
        mode: 'block-locally', replacementApproved: false, policyPinned: false,
      },
    },
    watchdog: {
      bindToCurrentThread: true, freshSession: false, sendMode: 'queue', schedule: { type: 'interval', everyMs: 900000 },
      nextRunAt: null, lastReconciledAt: null, staleAfterMs: 1800000, lastWakeId: null, scheduledTaskId: null,
      enabled: false, pausePending: false,
    },
    lanes: [], circuitBreaker: { open: false, reason: null, openedAt: null, affectedLaneId: null, manualResetRequired: false },
    gates: { writeAudit: 'PENDING', build: 'PENDING', smoke: 'PENDING', checkedTree: null, commit: 'PENDING', commitId: null },
    eventLog: { journalPosition: 0, journalDigest: null, lastEventId: null, pendingEffects: [] },
    metrics: {
      started: 0, running: 0, terminated: 0, passed: 0, missingEvidence: 0, hardViolations: 0,
      relays: 0, duplicatesPrevented: 0, duplicateDispatches: 0, localBlocks: 0, redactedFields: 0, passRate: null,
    },
  }
}
