import { requireInput } from './policy.mjs';
import { versionOf } from './state-store.mjs';
import {
  checkReceipt, commitReceipt, emptyGates, inspectEvidence, integrationScope, isId,
} from './integration-evidence.mjs';

// 进程内先拒绝重入；跨执行器互斥仍须由 acquire 按项目取得真实租约。
const activeProjects = new Set();

// 每次进门用对应快照建立一个适配器。领用后由控制面按原票和最新版本原子归并。
export function createSerialStages(control, state) {
  let version = versionOf(state);
  function apply(event) {
    const next = control.apply(version, { eventId: 'gate:' + version.revision, ...event });
    version = versionOf(next.state);
    requireInput(next.applied);
    return next;
  }
  return {
    intent(kind, target) {
      requireInput(target.projectId === state.cycle.projectId && target.baseRevision === state.cycle.baseRevision &&
        target.cycleId === version.cycleId && target.fence === version.fence && target.ownerThreadId === version.ownerThreadId);
      if (kind === 'BUILD' && state.phase === 'EXECUTING_LANES') apply({ type: 'CHECK' });
      return apply({ type: 'INTENT', kind, laneId: null, effectId: 'gate:' + kind + ':' + version.revision }).ticket;
    },
    consume: ticket => control.consume(ticket),
    receipt(ticket, result) {
      const next = control.receive(ticket, result);
      version = versionOf(next.state);
      // 替代故障也会返回已应用。工程失败必须已按原票结清，才可向执行器确认。
      if (result.reason === 'ENGINEERING' &&
          next.state.eventLog.pendingEffects.some(effect => effect.effectId === ticket.effectId)) return false;
      return next.applied && (!result.ok || !next.state.circuitBreaker.open);
    },
    skip(result) {
      const { state } = apply({ type: 'SKIP_COMMIT', result });
      return !state.circuitBreaker.open && state.gates.commit === 'SKIPPED';
    },
    confirmRelease({ checkedTree, commitId }) {
      const { state } = apply({ type: 'RELEASE_CONFIRMED', checkedTree, commitId });
      return !state.circuitBreaker.open && state.gates.checkedTree === checkedTree && state.gates.commitId === commitId;
    },
    fault(reason) {
      // 领用会推进版本。只在同一持有者和代号下补记故障，不重放意图。
      const latest = control.read();
      if (latest.circuitBreaker.open) return true;
      version = { ...version, revision: latest.revision };
      return apply({ type: 'FAULT', reason }).state.circuitBreaker.open;
    },
  };
}

function allRead(lanes) {
  return lanes.every(lane => Array.isArray(lane.attempts) && lane.attempts.length > 0 &&
    lane.attempts.every(attempt => attempt?.cursors?.pendingRead === false));
}

function admission(state) {
  const { cycle, lease, lanes, metrics, eventLog, circuitBreaker, supervisor, phase } = state;
  requireInput((phase === 'EXECUTING_LANES' && lease.exclusive === 'NONE') ||
    (phase === 'SERIAL_CHECK_GATE' && lease.exclusive === 'CHECK'));
  requireInput(circuitBreaker.open === false && supervisor.nonPirtenVerified === true);
  requireInput(Array.isArray(lanes) && lanes.length > 0 && lanes.length <= 16 &&
    lanes.every(lane => lane.status === 'RETIRED') && allRead(lanes) && metrics.running === 0);
  requireInput(Array.isArray(eventLog.pendingEffects) && eventLog.pendingEffects.length === 0);
  // 已结案或曾尝试提交的周期只允许对账，不能重新进入串行执行器。
  requireInput(state.gates.commit === 'PENDING' && state.gates.commitId === null);
  const { projectId, cycleId, baseRevision, fixRounds, commitAuthorized } = cycle;
  const { ownerThreadId, fence } = lease;
  requireInput([projectId, cycleId, baseRevision, ownerThreadId].every(isId));
  requireInput(Number.isSafeInteger(fence) && fence > 0 && ownerThreadId === supervisor.threadId);
  requireInput(cycle.maxFixRounds === 2 && [0, 1, 2].includes(fixRounds));
  requireInput(typeof commitAuthorized === 'boolean');
  return Object.freeze({ projectId, cycleId, baseRevision, ownerThreadId, fence, fixRounds, commitAuthorized });
}

function failure(reason, target) {
  const gates = emptyGates();
  if (reason === 'SCOPE') gates.writeAudit = 'FAIL';
  // FAILED 只表示未取得有效提交证据。原意图仍须对账，不能据此推定没有提交。
  if (target?.stage === 'COMMIT') {
    gates.commit = 'FAILED';
    gates.checkedTree = target.checkedTree;
  }
  return { ok: false, gates, reason };
}

// 整门和分阶段入口共用一份核验逻辑；每次返回新对象，后续阶段不能改写旧回执。
async function perform(action, target, gates) {
  let raw;
  try {
    raw = await action(target);
  } catch {
    return failure('GATE', target);
  }
  try {
    if (target.stage === 'COMMIT') {
      const reason = commitReceipt(raw, target);
      if (reason) return failure(reason, target);
      return { ok: true, reason: null, gates: { ...gates, commit: 'COMMITTED', commitId: raw.commitId } };
    }
    const reason = checkReceipt(raw, target.checkedTree);
    if (reason && reason !== 'ENGINEERING') return failure(reason);
    const field = target.stage === 'CHECK' ? 'build' : 'smoke';
    return {
      ok: reason === null, reason,
      gates: { ...gates, writeAudit: 'PASS', checkedTree: target.checkedTree, [field]: reason ? 'FAIL' : 'PASS' },
    };
  } catch {
    return failure('EVIDENCE', target);
  }
}

async function fault(stages, result) {
  if (!stages) return result;
  try {
    if (await stages.fault(result.reason) === true) return result;
  } catch {
    // 本地归并未确认，不重发动作或覆盖已取得的提交证据。
  }
  return { ok: false, gates: result.gates, reason: 'STATE' };
}

// inspect 在同一项目锁内复核租约、熔断和授权。提交器须原子核对基线、代号和目标树。
async function execute(context, scope, lanes, lock, { build, smoke, commit }, stages) {
  let gates = emptyGates();
  async function inspect(stage, prior) {
    try {
      const snapshot = await lock.inspect(stage);
      if (!allRead(lanes)) return { reason: 'STATE' };
      return inspectEvidence(snapshot, context, scope, prior);
    } catch {
      return { reason: 'EVIDENCE' };
    }
  }
  let evidence = await inspect('CHECK');
  if (evidence.reason) return fault(stages, failure(evidence.reason));
  const steps = [
    ['CHECK', 'BUILD', build, 'SMOKE'],
    ['SMOKE', 'SMOKE', smoke, 'COMMIT'],
    ['COMMIT', 'COMMIT', commit, null],
  ];
  for (const [stage, kind, action, next] of steps) {
    if (!allRead(lanes)) return fault(stages, failure('STATE'));
    const target = Object.freeze({
      ...context, stage, checkedTree: evidence.tree, paths: evidence.paths,
      commitAuthorized: evidence.commitAuthorized,
    });
    if (stage === 'COMMIT' && (!target.commitAuthorized || !target.paths.length)) {
      const result = { ok: true, gates: { ...gates, commit: 'SKIPPED' }, reason: null };
      if (stages && await stages.skip(result) !== true) return fault(stages, failure('STATE'));
      return result;
    }
    if (typeof action !== 'function') return fault(stages, failure('EVIDENCE'));
    let ticket;
    if (stages) {
      try {
        ticket = await stages.intent(kind, target);
        requireInput(ticket?.cycleId === context.cycleId && ticket.fence === context.fence &&
          ticket.ownerThreadId === context.ownerThreadId && isId(ticket.effectId) && allRead(lanes));
        const effect = stages.consume(ticket);
        requireInput(effect?.kind === kind && effect.effectId === ticket.effectId && effect.status === 'INTENT' &&
          effect.laneId === null && effect.fence === context.fence && allRead(lanes));
      } catch {
        return fault(stages, failure('STATE'));
      }
    }
    let result = await perform(action, target, gates);
    // 阶段边界只取一次证。下一阶段的入场证据同时核实本次动作，漂移沿原票归并，
    // 不能先发布通过再单独熔断；工程失败则留在当前阶段复查，越界优先于返工。
    if (next && (result.ok || result.reason === 'ENGINEERING')) {
      evidence = await inspect(result.ok ? next : stage, evidence);
      if (evidence.reason) result = failure(evidence.reason);
    }
    if (stages) {
      try {
        requireInput(await stages.receipt(ticket, result) === true);
      } catch {
        return fault(stages, { ok: false, gates: result.gates, reason: 'STATE' });
      }
    }
    if (!result.ok) return result;
    gates = result.gates;
  }
  return { ok: true, gates, reason: null };
}

// acquire(context) 返回 { inspect, release }，竞争时返回 null。默认仅返回整门结果。
// 可选的 stages 在同一锁内用 intent(kind, target) 登记并返回原票，consume(ticket)
// 同步核销并返回动作。receipt(ticket, result)、skip(result)、fault(reason)
// 分别归并阶段回执、无提交动作和独立故障；整门成功并释放锁后再用 confirmRelease(gates)
// 确认本次释放。只有明确返回 true 才视为已持久化。
export async function runSerialGate(state, adapters) {
  let context;
  let scope;
  let stages;
  try {
    context = admission(state);
    stages = adapters.stages;
    if (stages !== undefined) {
      requireInput(['intent', 'consume', 'receipt', 'skip', 'fault', 'confirmRelease']
        .every(key => typeof stages?.[key] === 'function'));
    }
  } catch {
    return failure('STATE');
  }
  try {
    scope = integrationScope(state.lanes);
  } catch {
    return failure('SCOPE');
  }
  const { projectId } = context;
  if (activeProjects.has(projectId)) return failure('STATE');
  activeProjects.add(projectId);
  try {
    const lock = await adapters.acquire(context);
    if (typeof lock?.release !== 'function') return failure('STATE');
    let result;
    try {
      result = await execute(context, scope, state.lanes, lock, adapters, stages);
    } catch {
      result = await fault(stages, failure('EVIDENCE'));
    }
    try {
      requireInput(await lock.release() === true);
      if (result.ok && stages) requireInput(await stages.confirmRelease(result.gates) === true);
      return result;
    } catch {
      // 未能确认释放时冻结；保留已确认的提交证据，以便控制面对账。
      return await fault(stages, { ok: false, gates: result.gates, reason: 'STATE' });
    }
  } catch {
    return failure('STATE');
  } finally {
    activeProjects.delete(projectId);
  }
}
