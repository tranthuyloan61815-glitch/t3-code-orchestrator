import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RUNTIME_CIRCUIT_REASONS } from '../../../spec/runtime.ts'
import { trip, recordFix } from '../src/index.mjs'

const openedAt = '2026-01-01T00:00:01Z'
const firstCause = {
  open: true, reason: 'TRANSPORT', openedAt, affectedLaneId: 'mock-placeholder', manualResetRequired: true,
}
const retired = { laneId: 'mock-placeholder-2', status: 'RETIRED', attempts: [{ status: 'RETIRED' }] }
const state = {
  phase: 'EXECUTING_LANES', revision: 8,
  cycle: { fixRounds: 0, maxFixRounds: 2, updatedAt: '2026-01-01T00:00:00Z', admission: 'VERIFIED' },
  lease: { fence: 3, exclusive: 'NONE' },
  circuitBreaker: { open: false, manualResetRequired: false, reason: null, openedAt: null, affectedLaneId: null },
  lanes: [
    { laneId: 'mock-placeholder', status: 'RUNNING', attempts: [{ status: 'HANDED_OFF' }, { status: 'ACTIVE' }] },
    { laneId: 'mock-placeholder-1', status: 'RESERVED', attempts: [{ status: 'RESERVED' }] },
    retired,
  ],
  watchdog: { enabled: true, pausePending: false, scheduledTaskId: 'mock-placeholder' },
  eventLog: { journalPosition: 4, pendingEffects: [{ kind: 'DISPATCH', status: 'UNCERTAIN' }] },
  metrics: { running: 1 },
}

test('每类单次故障均冻结所有未完成占位，保留在途、已退役、前序及首因', () => {
  const before = structuredClone(state)
  for (const reason of RUNTIME_CIRCUIT_REASONS) {
    const cause = { ...firstCause, reason }
    const opened = trip(state, cause)
    assert.equal(opened.phase, 'CIRCUIT_OPEN')
    assert.equal(opened.revision, state.revision + 1)
    assert.equal(opened.cycle.updatedAt, openedAt)
    assert.deepEqual(opened.circuitBreaker, cause)
    assert.deepEqual(opened.lease, state.lease)
    assert.deepEqual(opened.watchdog, { ...state.watchdog, pausePending: true })
    assert.deepEqual(opened.lanes.map(lane => lane.status), ['FROZEN', 'FROZEN', 'RETIRED'])
    assert.deepEqual(opened.lanes.flatMap(lane => lane.attempts.map(attempt => attempt.status)),
      ['HANDED_OFF', 'FROZEN', 'FROZEN', 'RETIRED'])
    assert.deepEqual(opened.eventLog, state.eventLog)
    assert.deepEqual(opened.metrics, state.metrics)
    assert.equal(trip(opened, { ...cause, reason: 'STATE', affectedLaneId: null }), opened)
    assert.deepEqual(state, before)
  }
})

test('未启用看门狗无需等待暂停；不可复开已完成周期', () => {
  const disabled = { ...state, phase: 'PLANNING', watchdog: { enabled: false, pausePending: false } }
  assert.equal(trip(disabled, firstCause).watchdog.pausePending, false)
  assert.throws(() => trip({ ...state, phase: 'CYCLE_DONE' }, firstCause), /已完成/)
  assert.throws(() => trip(state, { ...firstCause, manualResetRequired: false }), /首因/)
})

test('集成失败只准两轮返工，每次持久化一个新版本；耗尽直接熔断', () => {
  const gate = {
    ...state, phase: 'SUPERVISOR_SMOKE', lease: { ...state.lease, exclusive: 'SMOKE' },
    metrics: { running: 0 }, lanes: [retired], eventLog: { ...state.eventLog, pendingEffects: [] },
    gates: {
      writeAudit: 'PASS', build: 'PASS', smoke: 'FAIL',
      checkedTree: 'mock-placeholder', commit: 'PENDING', commitId: null,
    },
  }
  const first = recordFix(gate, openedAt)
  assert.equal(first.phase, 'PLANNING')
  assert.equal(first.lease.exclusive, 'NONE')
  assert.equal(first.cycle.fixRounds, 1)
  assert.equal(first.cycle.admission, 'PENDING')
  assert.deepEqual(first.gates, {
    writeAudit: 'PENDING', build: 'PENDING', smoke: 'PENDING', checkedTree: null,
    commit: 'PENDING', commitId: null,
  })
  const failAgain = previous => recordFix({
    ...gate, revision: previous.revision, cycle: { ...gate.cycle, fixRounds: previous.cycle.fixRounds },
  }, openedAt)
  const second = failAgain(first)
  assert.equal(second.cycle.fixRounds, 2)
  const exhausted = failAgain(second)
  assert.equal(exhausted.phase, 'CIRCUIT_OPEN')
  assert.equal(exhausted.circuitBreaker.reason, 'FIX_LIMIT')
  assert.equal(exhausted.cycle.fixRounds, 2)
  assert.equal(exhausted.revision, gate.revision + 3)
  assert.equal(recordFix(exhausted, openedAt), exhausted)
  assert.throws(() => recordFix(state, openedAt), /串行检查/)
  assert.throws(() => recordFix({ ...gate, eventLog: state.eventLog }, openedAt), /未结动作/)
  for (const smoke of ['PENDING', 'PASS']) {
    assert.throws(() => recordFix({ ...gate, gates: { ...gate.gates, smoke } }, openedAt), /明确失败/)
  }
  const check = {
    ...gate, phase: 'SERIAL_CHECK_GATE', lease: { ...gate.lease, exclusive: 'CHECK' },
    gates: { ...gate.gates, build: 'FAIL', smoke: 'PENDING', checkedTree: null },
  }
  assert.equal(recordFix(check, openedAt).cycle.fixRounds, 1)
})
