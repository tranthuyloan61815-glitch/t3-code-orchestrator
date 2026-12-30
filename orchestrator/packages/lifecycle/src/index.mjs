import {
  BUDGET_WATERMARKS, HANDOFF_SECTIONS, LIFECYCLE_AUDIT, LIFECYCLE_BUDGET_POLICY,
  LIFECYCLE_RELAY, LIFECYCLE_SERIAL_GATES,
} from '../../../spec/lifecycle.ts'
import { RUNTIME_CIRCUIT_REASONS } from '../../../spec/runtime.ts'

const { meters, serverFloor, projection } = LIFECYCLE_BUDGET_POLICY
const counters = [...meters, 'userTurns', 'toolCalls']
const sampleKeys = [...counters, 'measuredAt', 'contextHeadroom', 'handoffStatus']
const bands = [{ percent: 0, stage: 'NORMAL', action: 'CONTINUE' }, ...BUDGET_WATERMARKS]
const hard = bands.at(-1)
const relay = bands.find(band => band.stage === 'RELAY_85')
const natural = value => Number.isSafeInteger(value) && value >= 0
const nonempty = value => typeof value === 'string' && value.trim().length > 0

function utc(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)) return false
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19)
}

// 缺测时仍保留其他已知计数触发的最高水位，不能用工具调用数代替上游调用。
function bandOf(sample) {
  const floor = Object.hasOwn(serverFloor, sample.handoffStatus) ? serverFloor[sample.handoffStatus] : 0
  return bands.findLast(band => band.percent <= floor ||
    meters.some(key => natural(sample[key]) && sample[key] >= band[key]))
}

function validSample(sample) {
  return Object.keys(sample).length === sampleKeys.length &&
    sampleKeys.every(key => Object.hasOwn(sample, key)) &&
    counters.every(key => natural(sample[key])) && natural(sample.contextHeadroom) &&
    typeof sample.handoffStatus === 'string' && Object.hasOwn(serverFloor, sample.handoffStatus) &&
    utc(sample.measuredAt)
}

function exceedsHard(sample) {
  return meters.some(key => sample[key] > hard[key])
}

function localStop(sample, limits, cost, reserve) {
  if (reserve > sample.contextHeadroom || cost.inputTokens > sample.contextHeadroom - reserve) return true
  return meters.some(key => {
    const limit = Math.min(limits[key] ?? hard[key], relay[key])
    return sample[key] >= limit || cost[key] > limit - sample[key]
  })
}

export function assessBudget({ sample, previous, nodeLimits, nextCostUpperBound, reservedHeadroom }) {
  const band = bandOf(sample)
  const lastTrusted = previous?.lastTrusted ?? null
  const prior = previous?.highestRisk ?? 0
  const history = { highestRisk: Math.max(prior, band.percent), lastTrusted, reviewPending: true }
  if (sampleKeys.some(key => sample[key] == null) || !natural(reservedHeadroom) ||
      !meters.every(key => natural(nextCostUpperBound?.[key])) ||
      !nodeLimits || !meters.every(key => !Object.hasOwn(nodeLimits, key) || natural(nodeLimits[key]))) {
    return { stage: 'UNKNOWN', action: 'FREEZE_AND_TRIP', history }
  }

  function conflict(reason) {
    return { ...projection.onConflict, reason, sample: { ...sample }, history }
  }
  if (!validSample(sample)) return conflict('INVALID_STAGE_SAMPLE_PAIR')
  if (previous?.reviewPending) return conflict('REVIEW_PENDING')
  if (band.percent < prior) return conflict('RISK_REGRESSION')
  if (lastTrusted && counters.some(key => sample[key] < lastTrusted[key])) return conflict('COUNTER_REGRESSION')

  let action = band.action
  if (exceedsHard(sample)) action = 'VIOLATION_AND_TRIP'
  else if (band.percent < relay.percent && localStop(sample, nodeLimits, nextCostUpperBound, reservedHeadroom)) {
    action = 'LOCAL_STOP'
  }
  return {
    stage: band.stage, snapshot: projection.accept, action,
    ...(action === band.action ? { percent: band.percent } : {}),
    history: { highestRisk: band.percent, lastTrusted: { ...sample, stage: band.stage }, reviewPending: false },
  }
}

// 冻结只阻止投影。存储端按本次原样采样和裁决在同一事务内执行停旧、违规登记与熔断。
export function budgetSafeguards(decision, sample) {
  const violation = exceedsHard(sample)
  const tripReason = violation ? 'POLICY' : decision.stage === 'UNKNOWN' ? 'EVIDENCE' : null
  const stopOldSession = tripReason !== null || decision.history.highestRisk >= relay.percent ||
    decision.action === 'LOCAL_STOP'
  return { stopOldSession, violation, tripReason }
}

// 只接收适配器已经校验过来源的事件标识，不接收原始消息或正文。
export function countActivity(items, registrationId) {
  const seen = new Map()
  const result = { userTurns: 0, assistantTurns: 0, toolCalls: 0, originVerified: true }
  const fields = new Map([['REAL_USER', 'userTurns'], ['ASSISTANT_REPLY', 'assistantTurns'], ['TOOL_CALL', 'toolCalls']])
  for (const { itemId, kind } of items) {
    if (!nonempty(itemId)) {
      result.originVerified = false
      continue
    }
    if (itemId === registrationId || LIFECYCLE_AUDIT.session.exclude.includes(kind)) continue
    if (!fields.has(kind) || (seen.has(itemId) && seen.get(itemId) !== kind)) {
      result.originVerified = false
      continue
    }
    if (seen.has(itemId)) continue
    seen.set(itemId, kind)
    result[fields.get(kind)]++
  }
  return result
}

function completeEngineering(attempt) {
  const { evidence } = attempt
  return evidence.evidenceComplete === true && evidence.engineering === 'PASS' &&
    evidence.writeAudit === 'PASS' && nonempty(evidence.reportDigest)
}

export function auditAttempt({ attempt, remainingWork, hardViolations, requireTwoTurnsForAdmission }) {
  const { budget, evidence } = attempt
  const reject = (engineering, sessionVerdict) => ({ engineering, sessionVerdict, countsAsPassed: false })
  if (hardViolations > 0 || evidence.sameSession === false || evidence.compacted === true ||
      evidence.historyModified === true || evidence.automationFailed === true || exceedsHard(budget) ||
      evidence.sessionVerdict === 'BLOCK_VIOLATION' || evidence.writeAudit === 'FAIL') {
    return reject('FREEZE', 'BLOCK_VIOLATION')
  }
  const { stage, ...sample } = budget
  if (!natural(hardViolations) || !validSample(sample) || bandOf(sample).stage !== stage ||
      evidence.originVerified !== true || evidence.sameSession !== true || evidence.compacted !== false ||
      evidence.historyModified !== false || evidence.automationFailed !== false ||
      !nonempty(attempt.sessionRef) || !nonempty(attempt.childThreadId)) {
    return reject('FREEZE', 'PENDING')
  }
  if (stage !== 'NORMAL' || evidence.sessionVerdict === 'HANDOFF_NOW' || attempt.status === 'HANDED_OFF') {
    return reject('HANDOFF', 'HANDOFF_NOW')
  }
  if (!['ACTIVE', 'CLOSING', 'RETIRED'].includes(attempt.status)) return reject('FREEZE', 'PENDING')
  const qualified = budget.assistantTurns + budget.toolCalls >= LIFECYCLE_AUDIT.retirement.minimumActivities
  const needsTurn = budget.userTurns < LIFECYCLE_AUDIT.session.minimumRealUserTurns ||
    evidence.sessionVerdict === 'NEED_SECOND_TURN'
  if (needsTurn && requireTwoTurnsForAdmission) return reject('KEEP_NEON', 'NEED_SECOND_TURN')
  const ready = completeEngineering(attempt) && qualified && remainingWork === false
  if (needsTurn) return reject(ready ? 'RETIRE' : 'REVIEW', 'NEED_SECOND_TURN')
  if (!ready) return reject('REVIEW', 'PENDING')
  return { engineering: 'RETIRE', sessionVerdict: 'PASS', countsAsPassed: true }
}

// 每条记录描述一个底层会话的累计事实。重复回调不累加，终态优先于迟到的运行记录。
// 同一会话的矛盾终态不能靠回调顺序选出一个通过结论。
export function summarizeMetrics(records, totals = {}) {
  const sessions = new Map()
  for (const { attempt, outcome, hardViolations } of records) {
    const { sessionRef, evidence } = attempt
    if (!nonempty(sessionRef) || !natural(hardViolations) ||
        !['running', 'retired', 'cancelled', 'failed', 'handed_off'].includes(outcome)) {
      throw new TypeError('会话身份、终态或累计违规数无效')
    }
    const current = sessions.get(sessionRef) ?? {
      terminated: false, passed: true, missing: false, relayed: false, violations: 0,
    }
    current.violations = Math.max(current.violations, hardViolations)
    if (outcome !== 'running') {
      current.terminated = true
      current.relayed ||= outcome === 'handed_off'
      current.missing ||= !evidence.evidenceComplete || !evidence.originVerified || !nonempty(evidence.reportDigest)
      current.passed &&= outcome === 'retired' && attempt.status === 'RETIRED' &&
        evidence.sessionVerdict === 'PASS' && auditAttempt({
          attempt, hardViolations, remainingWork: false, requireTwoTurnsForAdmission: false,
        }).countsAsPassed
    }
    sessions.set(sessionRef, current)
  }
  const metrics = {
    started: sessions.size, running: 0, terminated: 0, passed: 0, passRate: null,
    missingEvidence: 0, hardViolations: 0, relays: 0,
  }
  for (const key of ['duplicatesPrevented', 'duplicateDispatches', 'localBlocks', 'redactedFields']) {
    const value = totals[key] ?? 0
    if (!natural(value)) throw new TypeError('附账计数必须是非负安全整数')
    metrics[key] = value
  }
  for (const session of sessions.values()) {
    metrics.hardViolations += session.violations
    if (!natural(metrics.hardViolations)) throw new RangeError('累计违规数超出安全范围')
    if (!session.terminated) {
      metrics.running++
      continue
    }
    metrics.terminated++
    if (session.relayed) metrics.relays++
    if (session.missing) metrics.missingEvidence++
    if (session.passed && !session.violations) metrics.passed++
  }
  if (metrics.terminated) metrics.passRate = metrics.passed / metrics.terminated
  return metrics
}

// 只解析交接模板；真实性、可达基线、内容审核和审批由调用方独立提供。
export function inspectHandoff(markdown) {
  const headings = [...markdown.matchAll(/^##(?:[ \t]+.*)?\r?$/gm)]
  if (headings.length !== HANDOFF_SECTIONS.length) return null
  const sections = []
  for (const [index, heading] of headings.entries()) {
    if (heading[0].trimEnd() !== HANDOFF_SECTIONS[index]) return null
    const body = markdown.slice(heading.index + heading[0].length, headings[index + 1]?.index).trim()
    if (!body) return null
    sections.push(body)
  }
  return { sections, deltaSource: sections.at(-1) }
}

export function reviewHandoff(attempt, checks) {
  const { handoff, attemptId } = attempt
  const frozen = { action: 'KEEP_FROZEN', handoff: null }
  if (!handoff || !nonempty(attemptId) || !nonempty(attempt.sessionRef) || !nonempty(attempt.childThreadId) ||
      !LIFECYCLE_RELAY.checks.every(check => checks?.[check] === true) ||
      handoff.audit !== 'PASS' || handoff.oldStopped !== true || !utc(handoff.approvedAt) ||
      !nonempty(handoff.reportDigest) || !nonempty(handoff.path) ||
      handoff.path.split(/[\\/]/).at(-1) !== LIFECYCLE_RELAY.perAttemptArtifact ||
      handoff.path.split(/[\\/]/).includes('..')) return frozen

  if (handoff.deltaHash === null) return { action: 'FINISH_AND_MERGE', handoff: { ...handoff } }
  if (!nonempty(handoff.deltaHash)) return frozen
  return { action: 'READMIT_DELTA', predecessorId: attemptId, handoff: { ...handoff } }
}

// 只构造待重审的差量引用，不复制旧预算、交付记录和游标，也不授予新会话占位权。
export function prepareRelay(attempt, checks, markdown, digest) {
  const sections = inspectHandoff(markdown)
  const decision = reviewHandoff(attempt, checks)
  if (!sections || decision.action !== 'READMIT_DELTA' ||
      digest(markdown) !== decision.handoff.reportDigest ||
      digest(sections.deltaSource) !== decision.handoff.deltaHash) return null
  return {
    predecessorId: decision.predecessorId, deltaHash: decision.handoff.deltaHash,
    deltaSource: sections.deltaSource, previous: null,
  }
}

function advance(state, updatedAt) {
  if (!natural(state.revision) || !natural(state.revision + 1)) throw new RangeError('周期版本无法推进')
  if (!utc(updatedAt)) throw new TypeError('周期更新时间无效')
  return {
    ...state, revision: state.revision + 1,
    cycle: {
      ...state.cycle,
      updatedAt: Date.parse(updatedAt) < Date.parse(state.cycle.updatedAt) ? state.cycle.updatedAt : updatedAt,
    },
  }
}

function freezeLane(lane) {
  if (lane.status === 'RETIRED') return lane
  return {
    ...lane, status: 'FROZEN',
    attempts: lane.attempts.map(attempt => ['RETIRED', 'HANDED_OFF'].includes(attempt.status)
      ? attempt : { ...attempt, status: 'FROZEN' }),
  }
}

// 首次开路生成一次提交的候选快照。重复通知原样返回，不再推进版本或重发外部动作。
export function trip(state, firstCause) {
  if (state.circuitBreaker.open) return state
  if (state.phase === 'CYCLE_DONE') throw new Error('已完成的周期不允许再次迁移')
  const { open, reason, openedAt, affectedLaneId, manualResetRequired } = firstCause
  if (open !== true || manualResetRequired !== true || !RUNTIME_CIRCUIT_REASONS.includes(reason) ||
      (affectedLaneId !== null && !state.lanes.some(lane => lane.laneId === affectedLaneId))) {
    throw new TypeError('熔断首因或受影响泳道无效')
  }
  return {
    ...advance(state, openedAt), phase: 'CIRCUIT_OPEN',
    circuitBreaker: { open, reason, openedAt, affectedLaneId, manualResetRequired },
    watchdog: { ...state.watchdog, pausePending: state.watchdog.enabled },
    lanes: state.lanes.map(freezeLane),
  }
}

// 仅处理已证实的集成失败；树漂移、结果不明等故障由调用方立即熔断。
export function recordFix(state, failedAt) {
  if (state.circuitBreaker.open) return state
  if (!['SERIAL_CHECK_GATE', 'SUPERVISOR_SMOKE'].includes(state.phase) ||
      state.eventLog.pendingEffects.length || state.metrics.running !== 0 ||
      state.lanes.some(lane => lane.status !== 'RETIRED')) {
    throw new Error('返工要求串行检查或冒烟已结束，全部泳道已退役且无未结动作')
  }
  const failure = state.phase === 'SERIAL_CHECK_GATE'
    ? state.lease.exclusive === 'CHECK' && (state.gates.writeAudit === 'FAIL' || state.gates.build === 'FAIL')
    : state.lease.exclusive === 'SMOKE' && state.gates.smoke === 'FAIL'
  if (!failure) throw new Error('仅允许当前独占门禁明确失败后登记返工')
  const { fixRounds, maxFixRounds } = state.cycle
  if (!natural(fixRounds) || maxFixRounds !== LIFECYCLE_SERIAL_GATES.maxFixRounds || fixRounds > maxFixRounds) {
    throw new RangeError('返工计数或上限无效')
  }
  if (fixRounds === maxFixRounds) {
    return trip(state, {
      open: true, reason: 'FIX_LIMIT', openedAt: failedAt, affectedLaneId: null, manualResetRequired: true,
    })
  }
  const next = advance(state, failedAt)
  return {
    ...next, phase: 'PLANNING',
    cycle: { ...next.cycle, fixRounds: fixRounds + 1, admission: 'PENDING' },
    lease: { ...state.lease, exclusive: 'NONE' },
    gates: {
      writeAudit: 'PENDING', build: 'PENDING', smoke: 'PENDING',
      checkedTree: null, commit: 'PENDING', commitId: null,
    },
  }
}

export const lifecycle = Object.freeze({ assessBudget, auditAttempt, reviewHandoff, trip })
export default lifecycle
