import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createGuard, createInitialState, createMemoryStore, createStore } from '../src/index.mjs'

const now = '2026-12-30T12:00:00.000Z'
const deadline = '2026-12-30T12:30:00.000Z'
const label = 'mock-placeholder'
const key = { projectId: label, cycleId: label }
const base = () => createInitialState({ now })
const memory = options => createMemoryStore({ now: () => now, ...options })
const pause = { type: 'PAUSE' }
const progress = {
  type: 'progress.updated', source: 'mock', occurredAt: now, correlationId: label,
  payload: { completedSteps: 1, totalSteps: 2 },
}

function update(s, modify) {
  const next = structuredClone(s)
  next.revision++
  modify?.(next)
  return next
}
function input(s, action, events = [], command = null) {
  return { guard: createGuard(s), action, events, command }
}
async function commit(store, s, action, modify, events = []) {
  const result = await store.commit(input(s, action, events), update(s, modify))
  assert.equal(result.status, 'COMMITTED', result.reason)
  return result
}
async function files(t, options = {}) {
  const projectRoot = await mkdtemp(join(import.meta.dirname, 'mock-placeholder-'))
  t.after(() => rm(projectRoot, { recursive: true, force: true }))
  const dir = join(projectRoot, '.pirten-autopilot')
  const start = extra => createStore({ projectRoot, now: () => now, ...options, ...extra })
  const store = start()
  await store.initialize(base())
  return { start, store, dir, journal: join(dir, 'journal.jsonl'), target: join(dir, 'state.json') }
}

test('内存模式隔离输入输出，同请求并发只接受一次，异摘要先于过期版本返回冲突', async () => {
  const store = memory()
  assert.equal(await store.read(key), null)
  const s = await store.initialize(base())
  const request = input(s, pause, [progress], { clientRequestId: label, contentDigest: label })
  const [first, second] = await Promise.all([store.commit(request, update(s)), store.commit(request, update(s))])
  assert.equal(first.status, 'COMMITTED')
  assert.equal(second.status, 'DUPLICATE')
  assert.deepEqual(second.entry, first.entry)
  first.state.revision = 8
  assert.equal((await store.read(key)).revision, 1)
  request.command.contentDigest += '-2'
  assert.equal((await store.commit(request, update(s))).reason, 'REQUEST_CONFLICT')
  assert.equal((await store.commit(input(s, pause), update(s))).reason, 'STALE_REVISION')
  assert.equal((await store.readSnapshot(key)).seq, 1)
})

test('文件锁跨实例串行提交，独立占锁时拒写，临时文件不残留', async t => {
  const { start, store, dir, target } = await files(t)
  const s = base()
  const results = await Promise.all([store, start()].map(other => other.commit(input(s, pause), update(s))))
  assert.deepEqual(results.map(r => r.status).sort(), ['COMMITTED', 'REJECTED'])
  const latest = await store.read(key)
  const { DatabaseSync } = await import('node:sqlite')
  const lock = new DatabaseSync(join(dir, 'project.lock'))
  lock.exec('BEGIN IMMEDIATE')
  try {
    assert.equal((await start().commit(input(latest, pause), update(latest))).reason, 'LOCK_FAILURE')
  } finally { lock.close() }
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), latest)
  assert.equal((await readdir(dir)).some(name => name.endsWith('.tmp')), false)
  assert.equal((await start({ namespace: 'SIMULATION' }).read(key)), null)
})

function intent(s, kind = 'SCHEDULE', id = label) {
  return {
    type: 'INTENT', effectId: id, clientRequestId: id, kind, fence: s.lease.fence, revision: s.revision,
    ownerThreadId: s.lease.ownerThreadId, laneId: ['READ', 'DISPATCH'].includes(kind) ? label : null,
    placeholderDigest: label, deadline,
  }
}
function pending(a) {
  return { effectId: a.effectId, kind: a.kind, laneId: a.laneId, fence: a.fence, createdAt: now, status: 'INTENT' }
}
function receipt(a, outcome) {
  const { laneId, placeholderDigest, deadline, ...identity } = a
  return { ...identity, type: 'RECEIPT', outcome, resultDigest: outcome === 'UNCERTAIN' ? null : label }
}
const takeover = { type: 'TAKEOVER', previousExecutorStopped: true, nextOwnerThreadId: label + '-2' }
function changeOwner(n) {
  n.lease.ownerThreadId = takeover.nextOwnerThreadId
  n.lease.fence++
}

test('快照回退两条后仅重建原意图和本地记录，重启不能重发，发布失败可补齐', async t => {
  const { store, target, start } = await files(t, { publishCommitted: () => { throw new Error('模拟发布中断') } })
  const initial = await readFile(target)
  const s = base()
  const a = intent(s)
  const saved = await commit(store, s, a, n => n.eventLog.pendingEffects.push(pending(a)), [{ ...progress, source: 'local' }])
  assert.equal(await store.checkBeforeEffect(createGuard(saved.state), a), 'PRECHECKED')
  const last = await commit(store, saved.state, pause)
  await writeFile(target, initial)
  const published = []
  const restarted = start({ publishCommitted: async (_, e) => {
    assert.equal((await start().read(key)).revision, 2)
    published.push(e)
  } })
  const restored = await restarted.recover(key)
  assert.equal(restored.status, 'RECOVERED')
  assert.equal(restored.replayedLocalEntries, 2)
  assert.equal(restored.externalActionsReplayed, 0)
  assert.deepEqual(restored.pendingIntentsByEffectId.get(label), a)
  assert.deepEqual(restored.state, last.state)
  assert.equal(await restarted.checkBeforeEffect(createGuard(last.state), a), 'BLOCKED')
  assert.equal((await restarted.recover(key)).replayedLocalEntries, 0)
  assert.deepEqual(published, saved.entry.events)
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), last.state)
})

test('日志断行、缺口、摘要篡改和快照损坏均停止，不以空状态覆盖', async t => {
  const { store, journal, target } = await files(t)
  const first = await commit(store, base(), pause)
  await commit(store, first.state, { type: 'RESUME' })
  const saved = await readFile(journal, 'utf8')
  const state = await readFile(target, 'utf8')
  const lines = saved.trimEnd().split('\n')
  await writeFile(journal, [lines[0], lines[2], ''].join('\n'))
  assert.equal((await store.recover(key)).reason, 'JOURNAL_GAP')
  await writeFile(journal, saved.replace('"RESUME"', '"PAUSE"'))
  assert.equal((await store.recover(key)).reason, 'DIGEST_MISMATCH')
  await writeFile(journal, saved)
  await appendFile(journal, '{')
  assert.equal((await store.recover(key)).reason, 'CORRUPTION')
  assert.equal(await readFile(target, 'utf8'), state)
  await writeFile(journal, saved)
  await writeFile(target, '{}')
  assert.equal((await store.recover(key)).reason, 'INVALID_SNAPSHOT')
  assert.equal(await readFile(target, 'utf8'), '{}')
})

test('接管拒旧代号，回执按原身份处理，待核验不吞终局，冲突终局停止', async () => {
  const store = memory()
  const s = await store.initialize(base())
  const a = intent(s)
  const one = await commit(store, s, a, n => n.eventLog.pendingEffects.push(pending(a)))
  assert.equal((await store.commit(input(s, a), update(s))).status, 'DUPLICATE')
  const two = await commit(store, one.state, takeover, changeOwner)
  assert.equal((await store.commit(input(one.state, pause), update(two.state))).reason, 'STALE_LEASE')
  assert.equal(await store.checkBeforeEffect(createGuard(two.state), a), 'BLOCKED')
  const wrong = { ...receipt(a, 'CONFIRMED'), fence: 2 }
  assert.equal((await store.commit(input(two.state, wrong), update(two.state))).reason, 'MISMATCH')
  const uncertain = await commit(store, two.state, receipt(a, 'UNCERTAIN'), n => n.eventLog.pendingEffects[0].status = 'UNCERTAIN')
  const final = await commit(store, uncertain.state, receipt(a, 'CONFIRMED'), n => n.eventLog.pendingEffects = [])
  assert.equal((await store.commit(input(s, receipt(a, 'CONFIRMED')), update(s))).status, 'DUPLICATE')
  assert.equal((await store.commit(input(s, receipt(a, 'FAILED')), update(s))).reason, 'RECEIPT_CONFLICT')
  assert.equal((await store.readSnapshot(key)).state.revision, final.state.revision)
})

test('事件连续分页，固定高水位，越窗、坏游标和空批次换代优先重同步', async () => {
  const store = memory({ retention: 2 })
  const initial = await store.initialize(base())
  const cursor = { ...key, mode: 'mock', after: 0, fence: 1 }
  const one = await commit(store, initial, pause, null, [progress, progress])
  const first = await store.readEvents(cursor, 1)
  assert.deepEqual(first.events, one.entry.events.slice(0, 1))
  assert.equal(first.hasMore, true)
  const two = await commit(store, one.state, pause, null, [progress])
  const second = await store.readEvents({ ...key, mode: 'mock', fence: 1, 'Last-Event-ID': '1' }, 10, first.highWaterSeq)
  assert.deepEqual(second.events, one.entry.events.slice(1))
  assert.equal(second.hasMore, false)
  assert.equal((await store.readEvents(cursor, 1)).reason, 'outside_retention')
  assert.equal((await store.readEvents({ ...cursor, 'Last-Event-ID': '0' }, 1)).reason, 'invalid_cursor')
  assert.equal((await store.readEvents(cursor, 1, 10)).reason, 'log_gap')
  await commit(store, two.state, takeover, changeOwner)
  assert.equal((await store.readEvents({ ...cursor, after: 3 }, 1)).reason, 'fence_changed')
  assert.equal((await store.readSnapshot(key)).seq, 3)
})

test('分支覆盖全部出边，重放不查新图，同键冲突拒绝', async t => {
  const { store, start } = await files(t, { outgoingEdges: { [label]: ['a', 'b', 'c'] } })
  const a = { type: 'BRANCH', nodeId: label, decisionId: label, planDigest: label, selectedEdges: ['b', 'a'], skippedEdges: ['c'] }
  const s = base()
  for (const skippedEdges of [[], ['a', 'c'], ['x']])
    assert.equal((await store.commit(input(s, { ...a, skippedEdges }), update(s))).reason, 'MISMATCH')
  await commit(store, s, a)
  const reboot = start({ outgoingEdges: {} })
  assert.deepEqual((await reboot.recover(key)).branchChoices, [
    { nodeId: label, selectedEdgeIds: ['b', 'a'], skippedEdgeIds: ['c'] },
  ])
  assert.equal((await reboot.commit(input(s, a), update(s))).status, 'DUPLICATE')
  const conflict = { ...a, nodeId: label + '-2' }
  assert.equal((await reboot.commit(input(s, conflict), update(s))).reason, 'BRANCH_CONFLICT')
})

test('审批由存储消费一次，绑定不可更改，过期和目标失效不被误批', async () => {
  for (const outcome of ['APPROVED', 'REJECTED', 'EXPIRED', 'INVALIDATED']) {
    let time = now
    let match = true
    const store = memory({ now: () => time, matchesApproval: () => match })
    const s = await store.initialize(base())
    const binding = {
      approvalId: label, nodeId: label, attemptId: null, actionDigest: label,
      scopeDigest: label, expiresAt: deadline, revision: 42,
    }
    const pending = { type: 'APPROVAL', binding, decision: 'PENDING' }
    const opened = await commit(store, s, pending)
    assert.deepEqual((await store.readSnapshot(key)).pendingApprovals, [binding])
    assert.equal(opened.entry.events[0].type, 'approval.requested')
    const consume = { ...pending, decision: outcome === 'REJECTED' ? 'DENY' : 'APPROVE' }
    for (const bad of [{ ...consume, decision: 'RECHECK' }, { ...consume, binding: { ...binding, revision: 1 } }])
      assert.equal((await store.commit(input(opened.state, bad), update(opened.state))).reason, 'MISMATCH')
    if (outcome === 'EXPIRED') time = deadline
    if (outcome === 'INVALIDATED') match = false
    const end = await commit(store, opened.state, consume)
    assert.equal(end.entry.action.decision, outcome)
    assert.equal(end.entry.action.revision, 42)
    assert.equal(end.entry.action.consumedAt, time)
    assert.equal(end.entry.events[0].type, 'approval.resolved')
    assert.equal((await store.commit(input(end.state, consume), update(end.state))).reason, 'APPROVAL_CLOSED')
    assert.deepEqual((await store.recover(key)).pendingApprovals, [])
  }
})

function taskState() {
  const state = base()
  state.phase = 'PLANNING'
  state.lanes.push({
    laneId: label, scope: [label], scopeDigest: label, isolation: 'shared', providerInstanceId: 'codex',
    provider: 'pirten', model: 'gpt-6.3-astra', reasoningEffort: 'ultra', deadline, currentAttemptId: label,
    status: 'RUNNING', attempts: [{
      attemptId: label, predecessorId: null, taskHash: label, childThreadId: label, sessionRef: label,
      deliveries: [{ clientRequestId: label, kind: 'DISPATCH', status: 'INTENT', taskId: null, runId: null }],
      cursors: { messages: -1, activity: -1, pendingRead: false, seenDigest: null, lastEventAt: null },
      budget: { ...sample(1), stage: 'NORMAL' }, handoff: null, status: 'ACTIVE',
      evidence: {
        sameSession: null, compacted: null, historyModified: null, automationFailed: null, evidenceComplete: false,
        originVerified: false, writeAudit: 'PENDING', engineering: 'PENDING', sessionVerdict: 'PENDING', reportDigest: null,
      },
    }],
  })
  state.metrics.running = state.metrics.started = 1
  return state
}
function sample(calls, handoffStatus = 'ok') {
  return { calls, assistantTurns: 1, inputTokens: 1, userTurns: 0, toolCalls: 1, handoffStatus, measuredAt: now, contextHeadroom: 8 }
}
const attempt = n => n.lanes[0].attempts[0]
const claim = {
  type: 'RECONCILIATION_CLAIM', cycleId: label, laneId: label, attemptId: label, deadline, clientRequestId: label, pageLimit: 2,
}
async function prepareClaim(store) {
  const s = await store.initialize(taskState())
  const a = intent(s, 'DISPATCH')
  const request = await commit(store, s, a, n => n.eventLog.pendingEffects.push(pending(a)))
  return commit(store, request.state, claim)
}

test('登录一次对账资格，列表与读取共用页限，未归并不可跳页，双游标同批提交', async () => {
  const store = memory()
  const { state, entry } = await prepareClaim(store)
  const { claimRef } = entry.action
  const list = { ...entry.action, type: 'RECONCILIATION_PAGE', kind: 'LIST', reason: 'restart', pageNumber: 1 }
  const merged = { type: 'RECONCILIATION_PAGE_MERGED', claimRef, pageNumber: 1 }
  const reject = async (s, a, reason, modify) => {
    assert.equal((await store.commit(input(s, a), update(s, modify))).reason, reason)
  }
  await reject(state, claim, 'CLAIM_TAKEN')
  await reject(state, { ...list, pageNumber: 2 }, 'RECONCILIATION_UNCERTAIN')
  const one = await commit(store, state, list)
  await reject(one.state, list, 'PAGE_ALREADY_CHARGED')
  await reject(one.state, { ...list, pageNumber: 2 }, 'RECONCILIATION_UNCERTAIN')
  const done = await commit(store, one.state, merged)
  const read = intent(done.state, 'READ', label + '-2')
  const ready = await commit(store, done.state, read, n => {
    n.eventLog.pendingEffects.push(pending(read))
    attempt(n).cursors.pendingRead = true
  })
  const page = { ...list, kind: 'READ', readEffectId: read.effectId, pageNumber: 2, reason: 'verify_terminal' }
  assert.equal(await store.checkBeforeEffect(createGuard(ready.state), read), 'BLOCKED')
  await reject(ready.state, { ...page, readEffectId: label }, 'RECONCILIATION_UNCERTAIN')
  await reject(ready.state, page, 'MISMATCH', n => attempt(n).cursors.activity++)
  const two = await commit(store, ready.state, page)
  assert.equal(await store.checkBeforeEffect(createGuard(two.state), read), 'PRECHECKED')
  const restart = await store.recover(key)
  assert.deepEqual(restart.reconciliationClaims[0].pendingPage, page)
  assert.equal(await store.checkBeforeEffect(createGuard(two.state), read), 'BLOCKED')
  const finished = await commit(store, two.state, { ...merged, pageNumber: 2 }, n => {
    n.eventLog.pendingEffects.pop()
    attempt(n).cursors = { messages: 4, activity: 2, pendingRead: false, seenDigest: label, lastEventAt: now }
  })
  await reject(finished.state, { ...list, pageNumber: 3 }, 'RECONCILIATION_EXHAUSTED')
  const result = await store.recover(key)
  assert.equal(result.reconciliationClaims[0].chargedPages, 2)
  assert.equal(result.reconciliationClaims[0].pendingPage, null)
  assert.deepEqual(attempt(result.state).cursors, attempt(finished.state).cursors)
})

function freeze(n) {
  n.lanes[0].status = 'FROZEN'
  attempt(n).status = 'FROZEN'
}
function trip(n, reason) {
  n.phase = 'CIRCUIT_OPEN'
  n.circuitBreaker = { open: true, reason, openedAt: now, affectedLaneId: null, manualResetRequired: true }
}
const budget = { type: 'BUDGET_SAMPLE', attemptId: label, sessionRef: label }
test('低计数警告回退保留整份可信预算及旧时间，复核期间仍提高风险且不自动解冻', async () => {
  const store = memory()
  let state = await store.initialize(taskState())
  const warning = sample(2, 'warn')
  const trusted = { ...warning, stage: 'WARN_75' }
  const accepted = {
    ...budget, sample: warning, action: 'CLOSE_ONLY', percent: 75, stage: 'WARN_75',
    snapshot: 'WRITE_VALIDATED_UNCHANGED_SAMPLE',
    history: { highestRisk: 75, lastTrusted: trusted, reviewPending: false },
  }
  state = (await commit(store, state, accepted, n => {
    n.lanes[0].status = attempt(n).status = 'CLOSING'
    attempt(n).budget = trusted
  })).state
  for (const [calls, highestRisk, reason] of [[3, 75, 'RISK_REGRESSION'], [85, 85, 'REVIEW_PENDING'],
    [100, 100, 'REVIEW_PENDING'], [100, 100, 'REVIEW_PENDING'], [101, 100, 'REVIEW_PENDING']]) {
    const conflict = {
      ...budget, sample: { ...sample(calls), measuredAt: '2026-12-30T12:00:01.000Z' },
      action: 'FREEZE_FOR_REVIEW', reason, snapshot: 'KEEP_LAST_TRUSTED', ledger: 'APPEND_RAW_SAMPLE',
      automaticThaw: false, history: { highestRisk, lastTrusted: trusted, reviewPending: true },
    }
    assert.equal((await store.commit(input(state, conflict), update(state, n => {
      freeze(n)
      attempt(n).budget.measuredAt = conflict.sample.measuredAt
    }))).reason, 'MISMATCH')
    state = (await commit(store, state, conflict, n => {
      freeze(n)
      if (calls > 100) {
        trip(n, 'POLICY')
        n.metrics.hardViolations++
      }
    })).state
  }
  const recovered = await store.recover(key)
  assert.equal(recovered.decisions.length, 6)
  assert.deepEqual(recovered.budgetHistory[0].previous, { highestRisk: 100, lastTrusted: trusted, reviewPending: true })
  assert.deepEqual(attempt(recovered.state).budget, trusted)
  assert.equal(state.circuitBreaker.reason, 'POLICY')
  assert.equal((await store.commit(input(state, { type: 'RESUME' }), update(state))).reason, 'CIRCUIT_OPEN')
  assert.equal((await store.commit(input(state, pause), update(state, n => trip(n, 'STATE')))).reason, 'CIRCUIT_OPEN')
})

test('缺测必须熔断，其他动作不得替换可信值或放过旧会话', async () => {
  const store = memory()
  const s = await store.initialize(taskState())
  const change = update(s, n => attempt(n).budget.calls++)
  assert.equal((await store.commit(input(s, pause), change)).reason, 'MISMATCH')
  const missing = { ...sample(6), contextHeadroom: null }
  const a = {
    ...budget, sample: missing, stage: 'UNKNOWN', action: 'FREEZE_AND_TRIP',
    history: { highestRisk: 0, lastTrusted: attempt(s).budget, reviewPending: true },
  }
  const modify = n => {
    freeze(n)
    attempt(n).budget = { ...missing, stage: 'UNKNOWN' }
  }
  assert.equal((await store.commit(input(s, a), update(s, modify))).reason, 'MISMATCH')
  await commit(store, s, a, n => { modify(n); trip(n, 'EVIDENCE') })
  const result = await store.recover(key)
  assert.deepEqual(result.budgetHistory[0].previous, a.history)
  assert.equal(attempt(result.state).budget.contextHeadroom, null)
})

test('审批伪造、事件越界、非法日期、代号跳变及阶段越级均拒绝', async () => {
  const store = memory()
  const s = await store.initialize(base())
  const invalid = [
    { ...progress, payload: { ...progress.payload, unknown: label } },
    { ...progress, type: 'approval.resolved', payload: { approvalId: label, outcome: 'approved' } },
    { ...progress, type: 'phase.changed', payload: { from: 'IDLE', to: 'PLANNING' } },
    { ...progress, source: 'local' }, { ...progress, seq: 1 },
  ]
  for (const event of invalid)
    assert.equal((await store.commit(input(s, pause, [event]), update(s))).reason, 'MISMATCH')
  for (const modify of [
    n => n.lease.expiresAt = '2026-02-30T12:00:00Z', n => n.metrics.started++, n => n.phase = 'EXECUTING_LANES',
    n => n.lease.fence++, n => n.cycle.extra = label,
  ]) assert.equal((await store.commit(input(s, pause), update(s, modify))).status, 'REJECTED')
  assert.equal((await store.readSnapshot(key)).seq, 0)
})

test('旧租约到期必须先确认旧执行器停止，接管后代号只能递增一', async () => {
  let time = now
  const store = memory({ now: () => time })
  const s = await store.initialize(base())
  time = s.lease.expiresAt
  assert.equal((await store.commit(input(s, pause), update(s))).reason, 'STALE_LEASE')
  const renewed = n => {
    changeOwner(n)
    n.lease.expiresAt = '2026-12-30T14:00:00.000Z'
  }
  const bad = { ...takeover, previousExecutorStopped: false }
  assert.equal((await store.commit(input(s, bad), update(s, renewed))).status, 'REJECTED')
  const skipped = update(s, n => { renewed(n); n.lease.fence++ })
  assert.equal((await store.commit(input(s, takeover), skipped)).reason, 'STALE_LEASE')
  const result = await commit(store, s, takeover, renewed)
  assert.equal(result.state.lease.fence, 2)
})

test('别的控制实例开路后，即使是原有暂停动作也必须重新取得保护许可', async t => {
  const { store, start } = await files(t)
  const scheduled = await commit(store, base(), pause, n => n.watchdog.scheduledTaskId = label)
  const a = intent(scheduled.state, 'PAUSE')
  const one = await commit(store, scheduled.state, a, n => n.eventLog.pendingEffects.push(pending(a)))
  assert.equal(await store.checkBeforeEffect(createGuard(one.state), a), 'PRECHECKED')
  const open = await commit(start(), one.state, { type: 'TRANSITION', phase: 'CIRCUIT_OPEN' }, n => trip(n, 'SCHEDULE'))
  assert.equal(await store.checkBeforeEffect(createGuard(open.state), a), 'BLOCKED')
})
