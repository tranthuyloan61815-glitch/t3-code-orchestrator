import { test } from 'node:test'
import assert from 'node:assert/strict'
import { auditAttempt, countActivity, summarizeMetrics } from '../src/index.mjs'

const budget = {
  stage: 'NORMAL', assistantTurns: 4, calls: 3, inputTokens: 1000, toolCalls: 11, userTurns: 2,
  measuredAt: '2026-01-01T00:00:00Z', contextHeadroom: 10000, handoffStatus: 'ok',
}
const evidence = {
  sameSession: true, compacted: false, historyModified: false, automationFailed: false,
  evidenceComplete: true, originVerified: true, writeAudit: 'PASS', engineering: 'PASS',
  sessionVerdict: 'PENDING', reportDigest: 'mock-placeholder',
}
const attempt = {
  status: 'CLOSING', sessionRef: 'mock-placeholder', childThreadId: 'mock-placeholder',
  budget, evidence,
}
function audit(measurement = {}, proof = {}, changes = {}) {
  return auditAttempt({
    attempt: { ...attempt, budget: { ...budget, ...measurement }, evidence: { ...evidence, ...proof } },
    remainingWork: false, hardViolations: 0, requireTwoTurnsForAdmission: false, ...changes,
  })
}

test('排除登记、代理派工、环境、工具结果、流片和重复事件，未知来源停派', () => {
  const events = [
    'REAL_USER', 'REAL_USER', 'AGENT_MESSAGE', 'ENVIRONMENT', 'TOOL_RESULT',
    'STREAM_FRAGMENT', 'DUPLICATE', 'ASSISTANT_REPLY', 'TOOL_CALL',
  ].map((kind, index) => ({ kind, itemId: 'mock-placeholder-' + index }))
  const result = countActivity([...events, ...events], events[0].itemId)
  assert.deepEqual(result, { userTurns: 1, assistantTurns: 1, toolCalls: 1, originVerified: true })
  const untrusted = countActivity([...events, { itemId: 'mock-placeholder', kind: 'UNKNOWN' }], null)
  assert.equal(untrusted.originVerified, false)
  assert.equal(audit({}, { originVerified: untrusted.originVerified }).engineering, 'FREEZE')
})

test('首轮工程退役与双轮计分分离，不能保证准入则留给主控', () => {
  assert.deepEqual(audit({ userTurns: 1 }), {
    engineering: 'RETIRE', sessionVerdict: 'NEED_SECOND_TURN', countsAsPassed: false,
  })
  assert.equal(audit({ userTurns: 1 }, {}, { requireTwoTurnsForAdmission: true }).engineering, 'KEEP_NEON')
  assert.deepEqual(audit(), { engineering: 'RETIRE', sessionVerdict: 'PASS', countsAsPassed: true })
  assert.equal(audit({ toolCalls: 10 }).engineering, 'REVIEW')
  assert.equal(audit({}, {}, { remainingWork: true }).countsAsPassed, false)
  for (const change of [
    { reportDigest: null }, { engineering: 'FAIL' }, { evidenceComplete: false }, { writeAudit: 'PENDING' },
  ]) assert.equal(audit({}, change).engineering, 'REVIEW')
})

test('硬违规优先于交接，交接优先于双轮不足，来源和计量不明拒绝通过', () => {
  const warn = { userTurns: 1, handoffStatus: 'warn', stage: 'WARN_75' }
  assert.equal(audit(warn).sessionVerdict, 'HANDOFF_NOW')
  assert.equal(audit(warn, {}, { hardViolations: 1 }).sessionVerdict, 'BLOCK_VIOLATION')
  for (const violation of [
    { sameSession: false }, { compacted: true }, { historyModified: true }, { automationFailed: true },
    { writeAudit: 'FAIL' }, { sessionVerdict: 'BLOCK_VIOLATION' },
  ]) assert.equal(audit(warn, violation).sessionVerdict, 'BLOCK_VIOLATION')
  assert.equal(audit({ stage: 'UNKNOWN', calls: null }).engineering, 'FREEZE')
  assert.equal(audit({ calls: 101, stage: 'HARD_STOP' }).sessionVerdict, 'BLOCK_VIOLATION')
  assert.equal(audit({}, { sameSession: null }).countsAsPassed, false)
})

function record(id, outcome, changes = {}, hardViolations = 0) {
  return {
    outcome, hardViolations,
    attempt: {
      ...attempt, sessionRef: 'mock-placeholder-' + id,
      status: outcome === 'retired' ? 'RETIRED' : 'FROZEN',
      evidence: { ...evidence, sessionVerdict: 'PASS' }, ...changes,
    },
  }
}

test('没有终态时通过率为空，重复回调不增加启动数', () => {
  assert.equal(summarizeMetrics([]).passRate, null)
  const running = record(1, 'running')
  const metrics = summarizeMetrics([running, running])
  assert.equal(metrics.started, 1)
  assert.equal(metrics.running, 1)
  assert.equal(metrics.passRate, null)
})

test('冻结、停旧和未发出的占位不能凭旧证据退役', () => {
  for (const status of ['FROZEN', 'STOPPING', 'RESERVED']) {
    const pending = { ...attempt, status, evidence: { ...evidence, sessionVerdict: 'PASS' } }
    assert.deepEqual(audit({}, {}, { attempt: pending }), {
      engineering: 'FREEZE', sessionVerdict: 'PENDING', countsAsPassed: false,
    })
  }
})

test('中断、交接、证据不足和单轮退役均进分母，重复违规不累加', () => {
  const passed = record(1, 'retired')
  const violated = record(6, 'retired', {}, 1)
  const metrics = summarizeMetrics([
    record(1, 'running'), passed, passed, record(1, 'running'),
    record(2, 'cancelled'), record(3, 'handed_off', { status: 'HANDED_OFF' }),
    record(4, 'failed', { evidence: { ...evidence, evidenceComplete: false } }),
    record(5, 'retired', { budget: { ...budget, userTurns: 1 } }),
    violated, violated, record(7, 'running'), record(8, 'retired', { evidence }),
  ], { duplicatesPrevented: 3 })
  assert.deepEqual(metrics, {
    started: 8, terminated: 7, running: 1, passed: 1, passRate: 1 / 7, relays: 1,
    missingEvidence: 1, hardViolations: 1, duplicatesPrevented: 3,
    duplicateDispatches: 0, localBlocks: 0, redactedFields: 0,
  })
  assert.equal(summarizeMetrics([passed, record(1, 'cancelled')]).passed, 0)
  assert.throws(() => summarizeMetrics([record(1, 'running', { sessionRef: null })]), /会话身份/)
})
