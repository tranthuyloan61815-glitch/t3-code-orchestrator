import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assessBudget, budgetSafeguards } from '../src/index.mjs'

const sample = {
  calls: 1, assistantTurns: 2, inputTokens: 500, userTurns: 1, toolCalls: 200,
  measuredAt: '2026-01-01T00:00:00Z', contextHeadroom: 10000, handoffStatus: 'ok',
}

function assess(changes, previous = null, overrides = {}) {
  return assessBudget({
    sample: { ...sample, ...changes }, previous, nodeLimits: {},
    nextCostUpperBound: { calls: 1, assistantTurns: 1, inputTokens: 1 }, reservedHeadroom: 100,
    ...overrides,
  })
}

for (const [meter, step] of [['calls', 1], ['assistantTurns', 1], ['inputTokens', 2500]]) {
  test('独立水位、临界值和严格超限：' + meter, () => {
    const cases = [
      [70 * step - 1, 0, 'NORMAL', 'CONTINUE'],
      [70 * step, 70, 'NORMAL', 'CHECKPOINT'],
      [75 * step - 1, 70, 'NORMAL', 'CHECKPOINT'],
      [75 * step, 75, 'WARN_75', 'CLOSE_ONLY'],
      [85 * step - 1, 75, 'WARN_75', 'CLOSE_ONLY'],
      [85 * step, 85, 'RELAY_85', 'STOP_AND_RELAY'],
      [100 * step - 1, 85, 'RELAY_85', 'STOP_AND_RELAY'],
      [100 * step, 100, 'HARD_STOP', 'STOP'],
      [100 * step + 1, 100, 'HARD_STOP', 'VIOLATION_AND_TRIP'],
    ]
    let previous = null
    for (const [value, risk, stage, action] of cases) {
      const decision = assess({ [meter]: value }, previous)
      assert.equal(decision.action, action)
      assert.deepEqual(decision.history, {
        highestRisk: risk, reviewPending: false, lastTrusted: { ...sample, [meter]: value, stage },
      })
      previous = decision.history
    }
  })
}

test('服务端只抬高水位，工具次数不充当上游调用', () => {
  assert.equal(assess({}).action, 'CONTINUE')
  assert.equal(assess({ handoffStatus: 'warn' }).stage, 'WARN_75')
  assert.equal(assess({ handoffStatus: 'warn', assistantTurns: 85 }).stage, 'RELAY_85')
  assert.equal(assess({ handoffStatus: 'rotate_required' }).action, 'STOP')
  assert.equal(assess({ handoffStatus: 'rotate_required', calls: 101 }).action, 'VIOLATION_AND_TRIP')
})

test('局部计数、下一次成本和交接预留只收紧动作，不伪造水位', () => {
  const limited = assess({ calls: 4 }, null, { nodeLimits: { calls: 4 } })
  assert.equal(limited.action, 'LOCAL_STOP')
  assert.equal(limited.stage, 'NORMAL')
  assert.equal(limited.history.highestRisk, 0)
  assert.equal(assess({ contextHeadroom: 100 }).action, 'LOCAL_STOP')
  assert.equal(assess({ contextHeadroom: 101 }).action, 'CONTINUE')
  const cost = { calls: 2, assistantTurns: 1, inputTokens: 1 }
  assert.equal(assess({ calls: 84 }, null, { nextCostUpperBound: cost }).action, 'LOCAL_STOP')
  assert.equal(assess({ calls: 85 }, null, { nodeLimits: { calls: 1 } }).action, 'STOP_AND_RELAY')
  assert.equal(assess({ calls: 100 }, null, { nodeLimits: { calls: 200 } }).action, 'STOP')
})

test('缺值冻结且熔断，保留已知的更高风险和上一次可信快照', () => {
  const previous = assess({ calls: 70 }).history
  for (const key of Object.keys(sample)) {
    const raw = { ...sample, [key]: null }
    const decision = assess(raw, previous)
    assert.equal(decision.stage, 'UNKNOWN')
    assert.equal(decision.action, 'FREEZE_AND_TRIP')
    assert.deepEqual(decision.history, { ...previous, reviewPending: true })
    assert.equal(budgetSafeguards(decision, raw).tripReason, 'EVIDENCE')
  }
  for (const field of ['nextCostUpperBound', 'reservedHeadroom']) {
    const decision = assess({ assistantTurns: 85 }, previous, { [field]: null })
    assert.equal(decision.stage, 'UNKNOWN')
    assert.equal(decision.history.highestRisk, 85)
  }
})

test('低计数预警消失时保留原时间，冻结期间仍处理停旧和超限', () => {
  const previous = assess({ handoffStatus: 'warn' }).history
  const raw = { ...sample, measuredAt: '2026-01-01T00:01:00Z' }
  const conflict = assess(raw, previous)
  assert.deepEqual(conflict, {
    action: 'FREEZE_FOR_REVIEW', snapshot: 'KEEP_LAST_TRUSTED', ledger: 'APPEND_RAW_SAMPLE',
    automaticThaw: false, reason: 'RISK_REGRESSION', sample: raw,
    history: { ...previous, reviewPending: true },
  })
  let history = conflict.history
  for (const calls of [75, 85, 100, 101]) {
    const next = { ...raw, calls }
    const decision = assess(next, history)
    assert.equal(decision.reason, 'REVIEW_PENDING')
    assert.deepEqual(decision.history.lastTrusted, previous.lastTrusted)
    assert.equal(decision.history.highestRisk, Math.min(100, calls))
    assert.deepEqual(budgetSafeguards(decision, next), {
      stopOldSession: calls >= 85, violation: calls > 100, tripReason: calls > 100 ? 'POLICY' : null,
    })
    history = decision.history
  }
})

test('升档时另一个计数回退、非法采样和越权阶段均冻结', () => {
  const previous = assess({ calls: 70 }).history
  const decision = assess({ calls: 69, inputTokens: 212500 }, previous)
  assert.equal(decision.reason, 'COUNTER_REGRESSION')
  assert.equal(decision.history.highestRisk, 85)
  assert.deepEqual(decision.history.lastTrusted, previous.lastTrusted)
  for (const patch of [
    { measuredAt: '2026-02-30T00:00:00Z' }, { stage: 'NORMAL' },
    { userTurns: 0.5 }, { handoffStatus: '未知' }, { inputTokens: -1 },
  ]) {
    assert.equal(assess(patch).reason, 'INVALID_STAGE_SAMPLE_PAIR')
  }
})
