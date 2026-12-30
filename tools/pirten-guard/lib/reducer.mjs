import { isDeepStrictEqual } from 'node:util';
import { exactFields, limits, requireInput } from './policy.mjs';
import { assessLifecycle } from './session.mjs';
import { scopeDigest } from './preflight.mjs';
import { assertReason, assertShape } from './state-store.mjs';
import { isEngineeringFailure } from './integration-evidence.mjs';

const emptyGates = () => ({
  writeAudit: 'PENDING', build: 'PENDING', smoke: 'PENDING',
  checkedTree: null, commit: 'PENDING', commitId: null,
});
const serial = { SERIAL_CHECK_GATE: 'BUILD', SUPERVISOR_SMOKE: 'SMOKE', LOCAL_COMMIT: 'COMMIT' };
const stages = ['UNKNOWN', 'NORMAL', 'CHECKPOINT_70', 'WARN_75', 'RELAY_85', 'HARD_STOP'];
const counts = [...Object.keys(limits), 'userTurns', 'toolCalls'];
const signals = [null, 'ok', 'warn', 'rotate_required'];
const noReads = state => state.lanes.every(lane => lane.attempts.every(a => !a.cursors.pendingRead));

function current(state, laneId, attemptId) {
  const lane = state.lanes.find(item => item.laneId === laneId);
  requireInput(lane && (attemptId === undefined || lane.currentAttemptId === attemptId));
  const attempt = lane.attempts.at(-1);
  return { lane, attempt, delivery: attempt.deliveries.at(-1) };
}

function trip(state, reason, at, laneId = null) {
  assertReason(reason);
  if (state.circuitBreaker.open) return;
  state.phase = 'CIRCUIT_OPEN';
  state.circuitBreaker = {
    open: true, reason, openedAt: at, affectedLaneId: laneId, manualResetRequired: true,
  };
  if (state.lease.exclusive !== 'NONE' && state.gates.commit !== 'COMMITTED') state.gates = emptyGates();
  state.lease.exclusive = 'NONE';
  state.watchdog.pausePending = state.watchdog.enabled;
  if (reason === 'LOCAL_BLOCK') state.metrics.localBlocks++;
  if (reason === 'EVIDENCE') state.metrics.missingEvidence++;
  if (['POLICY', 'SCOPE', 'HISTORY', 'ROUTE'].includes(reason)) state.metrics.hardViolations++;
  for (const lane of state.lanes) {
    if (lane.status !== 'RETIRED') lane.status = lane.attempts.at(-1).status = 'FROZEN';
  }
  for (const effect of state.eventLog.pendingEffects) effect.status = 'UNCERTAIN';
}

function remember(index, kind, id) {
  const key = kind + ':' + id;
  requireInput(!index.history.has(key));
  index.history.add(key);
}

function reserve(lane, slot, index) {
  const { preflight, attemptId, clientRequestId } = slot;
  exactFields(preflight, ['ok', 'taskHash', 'scopeDigest', 'payloadDigest'], ['version']);
  requireInput(typeof preflight.ok === 'boolean');
  requireInput(preflight.scopeDigest === scopeDigest(lane.scope));
  for (const key of ['taskHash', 'scopeDigest', 'payloadDigest']) assertShape('digest', preflight[key]);
  assertShape('id', attemptId);
  assertShape('id', clientRequestId);
  if (!preflight.ok) return false;
  const prior = lane.attempts.at(-1);
  if (prior) requireInput(prior.handoff.deltaHash === preflight.taskHash && lane.scopeDigest === preflight.scopeDigest);
  remember(index, 'attempt', attemptId);
  remember(index, 'hash', preflight.taskHash);
  requireInput(!index.reservations.has(clientRequestId) && !index.tickets.has(clientRequestId));
  index.reservations.set(clientRequestId, { taskHash: preflight.taskHash, scopeDigest: preflight.scopeDigest,
    payloadDigest: preflight.payloadDigest, deadline: lane.deadline, version: preflight.version });
  lane.currentAttemptId = attemptId;
  lane.scopeDigest = preflight.scopeDigest;
  lane.status = 'RESERVED';
  lane.attempts.push({
    attemptId, predecessorId: prior?.attemptId ?? null, taskHash: preflight.taskHash,
    childThreadId: null, sessionRef: null, status: 'RESERVED', handoff: null,
    deliveries: [{ clientRequestId, kind: prior ? 'RELAY' : 'DISPATCH',
      taskId: null, runId: null, status: 'INTENT' }],
    cursors: { messages: -1, activity: -1, pendingRead: false, seenDigest: null, lastEventAt: null },
    budget: { calls: null, assistantTurns: null, inputTokens: null, userTurns: null, toolCalls: null,
      handoffStatus: null, stage: 'UNKNOWN', measuredAt: null, contextHeadroom: null },
    evidence: { sameSession: null, compacted: null, historyModified: null, automationFailed: null,
      evidenceComplete: false, originVerified: false, writeAudit: 'PENDING',
      engineering: 'PENDING', sessionVerdict: 'PENDING', reportDigest: null },
  });
  return true;
}

function admit(state, event, at, index) {
  exactFields(event, ['type', 'eventId', 'slots', 'meteringVerified']);
  requireInput(state.phase === 'PLANNING' && noReads(state) && typeof event.meteringVerified === 'boolean' &&
    Array.isArray(event.slots) && event.slots.length > 0 && event.slots.length <= state.cycle.parallelism);
  const lanes = event.slots.map(slot => {
    exactFields(slot, ['laneId', 'attemptId', 'clientRequestId', 'scope', 'deadline', 'isolation', 'preflight']);
    const { laneId, scope, deadline, isolation } = slot;
    const lane = { laneId, scope, deadline, isolation, attempts: [],
      providerInstanceId: 'codex', provider: 'pirten', model: 'gpt-6.3-astra', reasoningEffort: 'ultra' };
    requireInput(reserve(lane, slot, index));
    assertShape('lane', lane);
    requireInput(Date.parse(deadline) > Date.parse(at));
    return lane;
  });
  const { cycle, supervisor, watchdog, redaction } = state;
  if (!watchdog.enabled || !cycle.watchdogAuthorized) return trip(state, 'SCHEDULE', at);
  if (!supervisor.delegationAuthorized) return trip(state, 'AUTHORIZATION', at);
  if (cycle.titleRoute === 'UNVERIFIED' || !redaction.layer3.routeVerified) return trip(state, 'ROUTE', at);
  if (!event.meteringVerified || cycle.admission !== 'VERIFIED' ||
      !supervisor.nonPirtenVerified || !supervisor.capabilitiesVerified) return trip(state, 'EVIDENCE', at);
  for (const layer of [redaction.layer1, redaction.layer2, redaction.layer3]) {
    if (Object.entries(layer).some(([key, value]) => key !== 'replacementApproved' && value === false)) {
      return trip(state, 'POLICY', at);
    }
  }
  state.lanes = lanes;
  state.phase = 'READY_TO_DISPATCH';
}

// 提交事实本身不是释放凭据。只接受当前持有者对同一棵树、同一提交的确认。
function settledGate(state, owner = state.lease) {
  const { lease, gates } = state;
  requireInput(state.phase === 'LOCAL_COMMIT' && lease.exclusive === 'COMMIT' && noReads(state) &&
    ['COMMITTED', 'SKIPPED'].includes(gates.commit));
  return { ownerThreadId: owner.ownerThreadId, fence: owner.fence,
    checkedTree: gates.checkedTree, commitId: gates.commitId };
}

function requireRelease(state, index, owner) {
  requireInput(isDeepStrictEqual(index.release, settledGate(state, owner)));
}

function intent(state, event, at, index) {
  const { kind, laneId, effectId } = event;
  exactFields(event, ['type', 'eventId', 'kind', 'laneId', 'effectId'], kind === 'DISPATCH' ? ['binding'] : []);
  const pending = state.eventLog.pendingEffects;
  requireInput(!index.tickets.has(effectId) && !pending.some(e => e.kind === kind && e.laneId === laneId));
  if (kind !== 'DISPATCH') requireInput(!index.reservations.has(effectId));
  if (kind === 'DISPATCH') {
    requireInput(['READY_TO_DISPATCH', 'EXECUTING_LANES'].includes(state.phase) &&
      pending.every(item => item.status !== 'UNCERTAIN'));
    const { lane, delivery } = current(state, laneId);
    const reservation = index.reservations.get(effectId);
    const { version, ...binding } = reservation ?? {};
    requireInput(lane.status === 'RESERVED' && delivery.clientRequestId === effectId &&
      version !== undefined && isDeepStrictEqual(event.binding?.version === undefined ? binding : reservation,
        event.binding));
    state.phase = 'EXECUTING_LANES';
  } else if (kind === 'CANCEL') {
    const { delivery, lane } = current(state, laneId);
    requireInput((state.circuitBreaker.open || lane.status === 'RELAY_PENDING') &&
      delivery.status === 'SENT' && delivery.taskId !== null);
    delivery.status = 'CANCEL_REQUESTED';
  } else if (kind === 'PAUSE') {
    requireInput(laneId === null && state.watchdog.enabled);
    if (!state.circuitBreaker.open) {
      requireInput(!pending.length);
      requireRelease(state, index);
    }
  } else {
    requireInput(laneId === null && noReads(state) && serial[state.phase] === kind && pending.length === 0 &&
      state.gates.commit === 'PENDING');
    if (kind === 'COMMIT' && !state.cycle.commitAuthorized) return trip(state, 'AUTHORIZATION', at);
  }
  pending.push({ effectId, kind, laneId, fence: state.lease.fence, createdAt: at, status: 'INTENT' });
}

function gate(state, result, at) {
  exactFields(result, ['ok', 'gates', 'reason']);
  const { ok, gates, reason } = result;
  assertShape('gates', gates);
  requireInput(typeof ok === 'boolean' && (ok ? reason === null : typeof reason === 'string'));
  if (!ok && reason !== 'ENGINEERING') assertReason(reason);
  const action = serial[state.phase];
  requireInput(action !== undefined);
  if (action !== 'BUILD' && gates.checkedTree !== state.gates.checkedTree) {
    return trip(state, !ok && reason !== 'ENGINEERING' ? reason : 'GATE', at);
  }
  if (gates.writeAudit === 'FAIL') return trip(state, 'SCOPE', at);
  if (!ok) {
    if (reason !== 'ENGINEERING') return trip(state, reason, at);
    if (!isEngineeringFailure(action, result, state.gates.checkedTree)) return trip(state, 'GATE', at);
    state.gates = emptyGates();
    if (state.cycle.fixRounds === state.cycle.maxFixRounds) return trip(state, 'FIX_LIMIT', at);
    state.cycle.fixRounds++;
    state.lease.exclusive = 'NONE';
    state.phase = 'PLANNING';
    return;
  }
  requireInput(gates.build === 'PASS' && gates.writeAudit === 'PASS' && gates.checkedTree !== null);
  if (action === 'BUILD') {
    requireInput(gates.smoke === 'PENDING' && gates.commit === 'PENDING');
    state.phase = 'SUPERVISOR_SMOKE';
    state.lease.exclusive = 'SMOKE';
  } else if (action === 'SMOKE') {
    requireInput(gates.smoke === 'PASS' && gates.commit === 'PENDING');
    state.phase = 'LOCAL_COMMIT';
    state.lease.exclusive = 'COMMIT';
  } else {
    requireInput(gates.smoke === 'PASS' && ['COMMITTED', 'SKIPPED'].includes(gates.commit));
    if (gates.commit === 'COMMITTED' && !state.cycle.commitAuthorized) return trip(state, 'AUTHORIZATION', at);
  }
  state.gates = gates;
}

// 日志保留检查点阶段；快照把它映射成可继续执行的 NORMAL，计量本身仍可复算。
function measure(state, lane, attempt, sample, at) {
  const previous = attempt.budget;
  const budget = { ...sample };
  const computed = assessLifecycle(budget).budget;
  const checkpoint = computed === 'CHECKPOINT_70';
  const validStage = budget.stage === computed || (checkpoint && budget.stage === 'NORMAL');
  const incomplete = counts.some(key => budget[key] === null) || !budget.contextHeadroom ||
    !budget.measuredAt || !budget.handoffStatus || budget.stage === 'UNKNOWN';
  const exceeded = Object.entries(limits).some(([key, max]) => budget[key] > max);
  budget.stage = incomplete || !validStage ? 'UNKNOWN' : checkpoint ? 'NORMAL' : computed;
  assertShape('budget', budget);
  const older = previous.measuredAt && budget.measuredAt &&
    Date.parse(budget.measuredAt) < Date.parse(previous.measuredAt);
  const stronger = stages.indexOf(budget.stage) > stages.indexOf(previous.stage) ||
    signals.indexOf(budget.handoffStatus) > signals.indexOf(previous.handoffStatus);
  const covered = !stronger && counts.every(key => budget[key] <= previous[key]) &&
    budget.contextHeadroom >= previous.contextHeadroom;
  if (['RETIRED', 'HANDED_OFF'].includes(attempt.status)) {
    // 旧尝试只接受已覆盖的补报，不能借新尝试抹掉超限，也不改写退役时的证据。
    if (exceeded) return trip(state, 'POLICY', at, lane.laneId);
    if (incomplete || !validStage || !covered || (!older && !isDeepStrictEqual(previous, budget))) {
      return trip(state, 'EVIDENCE', at, lane.laneId);
    }
    return false;
  }
  if (exceeded || incomplete || !validStage) {
    // 时间矛盾时保留原计数；强停信号和缺项都留在事件中，不拿零补齐。
    if (!older) attempt.budget = budget;
    else if (budget.handoffStatus === 'rotate_required') {
      attempt.budget = { ...previous, handoffStatus: 'rotate_required', stage: 'HARD_STOP' };
    }
    return trip(state, exceeded ? 'POLICY' : 'EVIDENCE', at, lane.laneId);
  }
  if (older) {
    if (!covered) {
      if (budget.handoffStatus === 'rotate_required') {
        attempt.budget = { ...previous, handoffStatus: 'rotate_required', stage: 'HARD_STOP' };
      }
      return trip(state, 'EVIDENCE', at, lane.laneId);
    }
    return false;
  }
  if (counts.some(key => budget[key] < previous[key])) return trip(state, 'HISTORY', at, lane.laneId);
  if (stages.indexOf(budget.stage) < stages.indexOf(previous.stage) ||
      signals.indexOf(budget.handoffStatus) < signals.indexOf(previous.handoffStatus)) {
    return trip(state, 'EVIDENCE', at, lane.laneId);
  }
  attempt.budget = budget;
  if (!state.circuitBreaker.open && budget.stage !== 'NORMAL') {
    state.phase = 'HANDOFF_RELAY';
    const closing = budget.stage === 'WARN_75';
    lane.status = closing ? 'CLOSING' : 'RELAY_PENDING';
    attempt.status = closing ? 'CLOSING' : 'STOPPING';
  }
  return true;
}

function mapping(state, laneId, result, index, at) {
  exactFields(result, ['taskId', 'runId', 'childThreadId', 'sessionRef', 'budget']);
  const { lane, attempt, delivery } = current(state, laneId);
  for (const key of ['taskId', 'runId', 'childThreadId', 'sessionRef']) {
    if (result[key] === null) continue;
    assertShape('id', result[key]);
    const target = key === 'taskId' || key === 'runId' ? delivery : attempt;
    if (target[key] !== null) {
      requireInput(target[key] === result[key]);
      continue;
    }
    remember(index, key, result[key]);
    target[key] = result[key];
    if (key === 'sessionRef') {
      state.metrics.started++;
      state.metrics.running++;
    }
  }
  if (delivery.status !== 'CANCEL_REQUESTED') delivery.status = delivery.taskId ? 'SENT' : 'UNCERTAIN';
  // 先保存已知的标识。没有会话归属时不凭空建立一份计量。
  const linked = delivery.taskId && delivery.runId && attempt.childThreadId && attempt.sessionRef;
  if (linked && !state.circuitBreaker.open) {
    lane.status = 'RUNNING';
    attempt.status = 'ACTIVE';
  }
  if (attempt.sessionRef || result.budget !== null) measure(state, lane, attempt, result.budget, at);
  return Boolean(linked);
}

function claim(state, event, index, at) {
  exactFields(event, ['type', 'eventId', 'ticket']);
  const { ticket } = event;
  const effect = state.eventLog.pendingEffects.find(item => item.effectId === ticket.effectId);
  requireInput(effect?.status === 'INTENT' && !index.claims.has(ticket.effectId) &&
    isDeepStrictEqual(ticket, index.tickets.get(ticket.effectId)) && ticket.revision === state.revision &&
    ticket.fence === state.lease.fence && ticket.ownerThreadId === state.lease.ownerThreadId);
  if (!['CANCEL', 'PAUSE'].includes(effect.kind)) {
    requireInput(!state.circuitBreaker.open);
    if (effect.kind === 'DISPATCH') requireInput(state.phase === 'EXECUTING_LANES');
    else requireInput(serial[state.phase] === effect.kind && noReads(state));
  }
  index.claims.set(ticket.effectId, { checkedTree: state.gates.checkedTree, claimedAt: at });
}

// 提交是否发生和独占门是否安全释放是两件事。只认领用时绑定的目标树。
function commitResult(state, effect, result, at, index) {
  exactFields(result, ['ok', 'gates', 'reason']);
  const { ok, gates, reason } = result;
  assertShape('gates', gates);
  requireInput(typeof ok === 'boolean' && (!ok || reason === null));
  if (!ok) assertReason(reason);
  const tree = index.claims.get(effect.effectId)?.checkedTree;
  const matched = tree && gates.checkedTree === tree;
  if (matched && gates.commit === 'COMMITTED' && state.cycle.commitAuthorized) {
    if (ok && !state.circuitBreaker.open && gates.writeAudit === 'PASS' &&
        gates.build === 'PASS' && gates.smoke === 'PASS' && noReads(state)) {
      gate(state, result, at);
    } else {
      state.gates = { ...emptyGates(), checkedTree: tree, commit: 'COMMITTED', commitId: gates.commitId };
      trip(state, reason ?? 'EVIDENCE', at);
    }
    return true;
  }
  // 已发提交票不能用跳过冒充成功；原票留待核实提交结果。
  requireInput(gates.commit !== 'SKIPPED');
  state.gates = emptyGates();
  effect.status = 'UNCERTAIN';
  trip(state, reason ?? 'GATE', at);
  return false;
}

function receipt(state, event, at, index) {
  exactFields(event, ['type', 'eventId', 'ticket', 'result']);
  const { ticket, result } = event;
  const pending = state.eventLog.pendingEffects;
  const position = pending.findIndex(item => item.effectId === ticket.effectId);
  requireInput(position >= 0 && isDeepStrictEqual(ticket, index.tickets.get(ticket.effectId)));
  const effect = pending[position];
  const { laneId, kind } = effect;
  requireInput(effect.fence === ticket.fence);
  if (event.type === 'RECEIPT') {
    requireInput(effect.status === 'INTENT' && index.claims.has(ticket.effectId) &&
      ticket.fence === state.lease.fence && ticket.ownerThreadId === state.lease.ownerThreadId);
  }
  index.receipts.set(effect.effectId, result);
  if (result.ok === false && !Object.hasOwn(result, 'gates')) {
    exactFields(result, ['ok', 'reason']);
    requireInput(typeof result.reason === 'string');
    effect.status = 'UNCERTAIN';
    if (kind === 'DISPATCH') current(state, laneId).delivery.status = 'UNCERTAIN';
    return trip(state, result.reason, at, laneId);
  }
  if (Date.parse(at) >= Date.parse(state.cycle.deadline) || state.lanes.some(lane =>
    lane.status !== 'RETIRED' && Date.parse(at) >= Date.parse(lane.deadline))) trip(state, 'TIMEOUT', at, laneId);
  if (kind === 'DISPATCH') {
    if (!mapping(state, laneId, result, index, at)) {
      effect.status = 'UNCERTAIN';
      return;
    }
  } else if (kind === 'PAUSE' || kind === 'CANCEL') {
    exactFields(result, ['ok']);
    requireInput(result.ok === true);
    if (kind === 'PAUSE') {
      state.watchdog.enabled = state.watchdog.pausePending = false;
      if (!state.circuitBreaker.open) {
        requireInput(pending.length === 1);
        // 接管者只可对账，凭据须匹配发出这张暂停票时的持有者和代号。
        requireRelease(state, index, ticket);
        state.phase = 'CYCLE_DONE';
        state.lease.exclusive = 'NONE';
      }
    }
  } else if (kind === 'COMMIT') {
    if (!commitResult(state, effect, result, at, index)) return;
  } else if (!state.circuitBreaker.open) {
    requireInput(noReads(state));
    gate(state, result, at);
  } else {
    exactFields(result, ['ok', 'gates', 'reason']);
    assertShape('gates', result.gates);
    const claim = index.claims.get(effect.effectId);
    requireInput((result.ok === true && result.reason === null) ||
      (claim && isEngineeringFailure(kind, result, claim.checkedTree)));
  }
  pending.splice(position, 1);
}

function finish(state, passed) {
  const m = state.metrics;
  m.terminated++;
  m.running--;
  if (passed) m.passed++;
  m.passRate = m.passed / m.terminated;
}

function resume(state) {
  if (state.lanes.some(lane => ['CLOSING', 'RELAY_PENDING'].includes(lane.status))) return;
  state.phase = state.lanes.some(lane => lane.status === 'RESERVED') ? 'READY_TO_DISPATCH' : 'EXECUTING_LANES';
}

function canHandoff(state, lane) {
  return noReads(state) && !state.eventLog.pendingEffects.some(effect => effect.laneId === lane.laneId);
}

function recordHandoff(state, lane, attempt, handoff, at, hasNext) {
  requireInput(state.phase === 'HANDOFF_RELAY' && ['CLOSING', 'RELAY_PENDING'].includes(lane.status) &&
    canHandoff(state, lane));
  assertShape('handoff', handoff);
  requireInput((handoff.deltaHash !== null) === hasNext && Date.parse(handoff.approvedAt) <= Date.parse(at) &&
    (!attempt.handoff || isDeepStrictEqual(attempt.handoff, handoff)));
  attempt.handoff = handoff;
}

function retire(state, lane, attempt, delivery, evidence, at) {
  assertShape('evidence', evidence);
  if (evidence.automationFailed) return trip(state, 'TRANSPORT', at, lane.laneId);
  if (evidence.writeAudit === 'FAIL') return trip(state, 'SCOPE', at, lane.laneId);
  if (evidence.compacted || evidence.historyModified || evidence.sameSession === false) {
    return trip(state, 'HISTORY', at, lane.laneId);
  }
  const stopping = attempt.budget.stage !== 'NORMAL';
  if (!evidence.evidenceComplete || !evidence.originVerified || !evidence.reportDigest ||
      !evidence.sameSession || evidence.compacted !== false || evidence.historyModified !== false ||
      evidence.automationFailed !== false || evidence.writeAudit !== 'PASS' || attempt.cursors.pendingRead ||
      evidence.engineering !== 'PASS' || !['PASS', 'NEED_SECOND_TURN', 'HANDOFF_NOW'].includes(evidence.sessionVerdict) ||
      (!stopping && (evidence.sessionVerdict === 'HANDOFF_NOW' || attempt.budget.userTurns < 1 ||
        attempt.budget.assistantTurns + attempt.budget.toolCalls < 15))) {
    return trip(state, 'EVIDENCE', at, lane.laneId);
  }
  attempt.evidence = stopping ? { ...evidence, sessionVerdict: 'HANDOFF_NOW' } : evidence;
  if (stopping && (!attempt.handoff || !canHandoff(state, lane))) return;
  delivery.status = delivery.status === 'CANCEL_REQUESTED' ? 'CANCELLED' : 'SETTLED';
  lane.status = attempt.status = 'RETIRED';
  finish(state, attempt.evidence.sessionVerdict === 'PASS');
  if (state.phase === 'HANDOFF_RELAY') resume(state);
}

function complete(state, event, at, index) {
  exactFields(event, ['type', 'eventId', 'laneId', 'attemptId', 'budget', 'evidence'], ['handoff', 'completion']);
  const { lane, attempt, delivery } = current(state, event.laneId, event.attemptId);
  requireInput(['RUNNING', 'CLOSING', 'RELAY_PENDING'].includes(lane.status));
  if (!measure(state, lane, attempt, event.budget, at)) return;
  if (event.completion) {
    const proof = event.completion;
    exactFields(proof, ['clientRequestId', 'taskId', 'childThreadId', 'runId', 'at']);
    assertShape('time', proof.at);
    const end = Date.parse(proof.at);
    const sentAt = index.claims.get(delivery.clientRequestId)?.claimedAt;
    if (proof.clientRequestId !== delivery.clientRequestId || proof.taskId !== delivery.taskId ||
        proof.childThreadId !== attempt.childThreadId || proof.runId !== delivery.runId ||
        !sentAt || end < Date.parse(attempt.budget.measuredAt) || end < Date.parse(sentAt) ||
        end > Date.parse(at)) return trip(state, 'EVIDENCE', at, lane.laneId);
    if (end >= Date.parse(lane.deadline) || end >= Date.parse(state.cycle.deadline)) {
      return trip(state, 'TIMEOUT', at, lane.laneId);
    }
  }
  if (event.handoff) {
    // 跨路未读时先保存强停计量和工程结论。清除未读后须单独提交停旧证明。
    if (attempt.budget.stage !== 'NORMAL' && !canHandoff(state, lane)) assertShape('handoff', event.handoff);
    else recordHandoff(state, lane, attempt, event.handoff, at, false);
  }
  retire(state, lane, attempt, delivery, event.evidence, at);
}

function handoff(state, event, at, index) {
  exactFields(event, ['type', 'eventId', 'laneId', 'attemptId', 'handoff'], ['next', 'evidence']);
  const { lane, attempt, delivery } = current(state, event.laneId, event.attemptId);
  recordHandoff(state, lane, attempt, event.handoff, at, event.next != null);
  if (event.next == null) {
    // 允许先交接后补工程结论，不能从交接文档的审计结果推断工程检查通过。
    if (event.evidence || attempt.evidence.evidenceComplete) {
      return retire(state, lane, attempt, delivery, event.evidence ?? attempt.evidence, at);
    }
    lane.status = 'RELAY_PENDING';
    attempt.status = 'STOPPING';
    return;
  }
  exactFields(event.next, ['attemptId', 'clientRequestId', 'preflight']);
  attempt.status = 'HANDED_OFF';
  delivery.status = delivery.status === 'CANCEL_REQUESTED' ? 'CANCELLED' : 'SETTLED';
  finish(state, false);
  requireInput(reserve(lane, event.next, index));
  state.metrics.relays++;
  resume(state);
}

export function reduce(state, event, at, index) {
  const { type } = event;
  const { lease, eventLog, lanes } = state;
  if (state.circuitBreaker.open) {
    requireInput(['INTENT', 'CLAIM', 'RECEIPT', 'RECONCILE', 'TAKEOVER', 'CURSORS'].includes(type));
  }
  if (type === 'TAKEOVER') {
    exactFields(event, ['type', 'eventId', 'ownerThreadId', 'expiresAt']);
    requireInput(Date.parse(event.expiresAt) > Date.parse(at));
    lease.fence++;
    lease.ownerThreadId = event.ownerThreadId;
    lease.expiresAt = event.expiresAt;
    for (const effect of eventLog.pendingEffects) effect.status = 'UNCERTAIN';
    return;
  }
  if (type === 'FAULT') {
    exactFields(event, ['type', 'eventId', 'reason'], ['laneId']);
    return trip(state, event.reason, at, event.laneId);
  }
  if (type === 'PLAN') {
    exactFields(event, ['type', 'eventId']);
    requireInput(state.phase === 'IDLE');
    state.phase = 'PLANNING';
    return;
  }
  if (type === 'ADMIT') return admit(state, event, at, index);
  if (type === 'INTENT') return intent(state, event, at, index);
  if (type === 'CLAIM') return claim(state, event, index, at);
  if (type === 'RECEIPT' || type === 'RECONCILE') return receipt(state, event, at, index);
  if (type === 'CURSORS') {
    exactFields(event, ['type', 'eventId', 'laneId', 'attemptId', 'cursors'], ['readId', 'previousDigest', 'checkpoint']);
    assertShape('cursors', event.cursors);
    const lane = lanes.find(item => item.laneId === event.laneId);
    const attempt = lane?.attempts.find(item => item.attemptId === event.attemptId);
    requireInput(attempt && attempt.sessionRef);
    const { cursors } = event;
    const old = attempt.cursors;
    if (event.readId !== undefined) assertShape('id', event.readId);
    if (event.previousDigest != null) assertShape('digest', event.previousDigest);
    if (event.checkpoint) {
      const { mapping, pending, callbacks } = event.checkpoint;
      requireInput(event.previousDigest === old.seenDigest && isDeepStrictEqual(event.checkpoint.cursors, cursors) &&
        isDeepStrictEqual(mapping.runIds, attempt.deliveries.map(item => item.runId)) &&
        (pending ?? callbacks.at(-1)).eventId === event.readId &&
        (!old.pendingRead || event.readId === index.reads.get(attempt.attemptId)));
      index.checkpoints.set(attempt.attemptId, event.checkpoint);
    } else if (index.checkpoints.has(attempt.attemptId)) {
      if (cursors.pendingRead) return trip(state, 'EVIDENCE', at, lane.laneId);
      return;
    }
    const stale = cursors.activity < old.activity || cursors.messages < old.messages ||
      (old.lastEventAt && (!cursors.lastEventAt || Date.parse(cursors.lastEventAt) < Date.parse(old.lastEventAt)));
    if (stale && !cursors.pendingRead) return;
    // 只有同一读意图基于最新检查点交回的去重摘要才能清除挂起位。
    if (old.pendingRead) {
      if (cursors.pendingRead && (event.readId ?? event.eventId) !== index.reads.get(attempt.attemptId)) {
        // 无账本的并发读取无法安全合并。保留原意图，即使随后确认它也不能再进门。
        return trip(state, 'EVIDENCE', at, lane.laneId);
      }
      if (event.readId !== index.reads.get(attempt.attemptId) || event.previousDigest !== old.seenDigest ||
          !cursors.seenDigest || stale || (!cursors.pendingRead && cursors.seenDigest === old.seenDigest)) return;
      if (!cursors.pendingRead) index.reads.delete(attempt.attemptId);
    } else if (cursors.pendingRead) {
      index.reads.set(attempt.attemptId, event.readId ?? event.eventId);
      if (stale) {
        attempt.cursors = { ...old, pendingRead: true };
        return trip(state, 'EVIDENCE', at, lane.laneId);
      }
    } else if (event.readId !== undefined) return;
    attempt.cursors = cursors;
    if (cursors.pendingRead && state.lease.exclusive !== 'NONE') {
      return trip(state, 'EVIDENCE', at, lane.laneId);
    }
    return;
  }
  if (type === 'BUDGET') {
    exactFields(event, ['type', 'eventId', 'laneId', 'attemptId', 'budget']);
    const lane = lanes.find(item => item.laneId === event.laneId);
    const attempt = lane?.attempts.find(item => item.attemptId === event.attemptId);
    requireInput(attempt?.sessionRef);
    return measure(state, lane, attempt, event.budget, at);
  }
  if (type === 'HANDOFF') return handoff(state, event, at, index);
  if (type === 'COMPLETE') return complete(state, event, at, index);
  if (type === 'CHECK') {
    exactFields(event, ['type', 'eventId']);
    requireInput(state.phase === 'EXECUTING_LANES' && !eventLog.pendingEffects.length &&
      lanes.every(lane => lane.status === 'RETIRED') && noReads(state));
    state.phase = 'SERIAL_CHECK_GATE';
    lease.exclusive = 'CHECK';
    return;
  }
  if (type === 'SKIP_COMMIT') {
    exactFields(event, ['type', 'eventId', 'result']);
    requireInput(state.phase === 'LOCAL_COMMIT' && !eventLog.pendingEffects.length && noReads(state) &&
      state.gates.commit === 'PENDING' && event.result.gates.commit === 'SKIPPED');
    return gate(state, event.result, at);
  }
  if (type === 'RELEASE_CONFIRMED') {
    exactFields(event, ['type', 'eventId', 'checkedTree', 'commitId']);
    const gate = settledGate(state);
    requireInput(!eventLog.pendingEffects.length && gate.checkedTree === event.checkedTree &&
      gate.commitId === event.commitId && !isDeepStrictEqual(index.release, gate));
    index.release = gate;
    return;
  }
  throw new TypeError('未知控制面事件');
}
