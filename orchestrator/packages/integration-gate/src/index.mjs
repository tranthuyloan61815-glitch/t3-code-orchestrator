/**
 * M10 集成门禁。
 *
 * 该模块只依赖注入的本地构建、冒烟和提交器，不连接外部服务，也不读取仓库状态。
 * 每个项目使用独立的异步互斥锁，因此不同项目可以并行，同一项目始终串行。
 */

export const GATE_STEPS = Object.freeze(['CHECK', 'SMOKE', 'COMMIT']);
export const GATE_PHASES = Object.freeze({
  CHECK: 'SERIAL_CHECK_GATE',
  SMOKE: 'SUPERVISOR_SMOKE',
  COMMIT: 'LOCAL_COMMIT',
  DONE: 'CYCLE_DONE',
  OPEN: 'CIRCUIT_OPEN',
});
export const MAX_FIX_ROUNDS = 2;

const PASS_STATUSES = new Set(['PASS', 'PASSED', 'COMMITTED', 'SUCCESS', 'OK']);
const FAIL_STATUSES = new Set(['FAIL', 'FAILED', 'ERROR', 'REJECTED']);
const SKIP_STATUSES = new Set(['SKIPPED', 'SKIP']);
const UNKNOWN_STATUSES = new Set(['UNKNOWN', 'PENDING', 'INCONCLUSIVE', 'UNCONFIRMED']);
const projectLocks = new Map();

export class IntegrationGateInputError extends TypeError {}

function isoNow(clock) {
  const value = typeof clock === 'function' ? clock() : new Date().toISOString();
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function asArray(value) {
  return Array.isArray(value) ? [...value] : value == null ? [] : [value];
}

function normalizeStatus(raw, step) {
  if (raw === true) return { status: 'PASS' };
  if (raw === false) return { status: 'FAIL', reproducible: false };
  if (raw == null) return { status: 'UNKNOWN', unknown: true, step };
  const source = typeof raw === 'object' ? raw : { status: raw };
  const value = String(source.status ?? source.outcome ?? '').toUpperCase();
  if (PASS_STATUSES.has(value)) return { ...source, status: 'PASS' };
  if (FAIL_STATUSES.has(value)) return { ...source, status: 'FAIL', reproducible: source.reproducible === true };
  if (SKIP_STATUSES.has(value)) return { ...source, status: 'SKIPPED' };
  if (UNKNOWN_STATUSES.has(value) || !value) return { ...source, status: 'UNKNOWN', unknown: true, step };
  return { ...source, status: 'UNKNOWN', unknown: true, step };
}

function clone(value) {
  if (value == null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(clone);
  const result = {};
  for (const [key, item] of Object.entries(value)) result[key] = clone(item);
  return result;
}

function normalizeInput(input = {}) {
  if (input == null || typeof input !== 'object' || Array.isArray(input)) {
    throw new IntegrationGateInputError('门禁输入必须是对象');
  }
  const lanes = input.lanes ?? (input.laneStatuses ?? []).map((status, index) => ({ laneId: String(index), status }));
  const pendingEffects = input.pendingEffects ?? input.eventLog?.pendingEffects ?? [];
  const running = input.running ?? input.metrics?.running ?? lanes.filter((lane) => {
    const status = typeof lane === 'string' ? lane : lane?.status;
    return ['RUNNING', 'ACTIVE', 'CLOSING', 'RELAY_PENDING'].includes(String(status).toUpperCase());
  }).length;
  const exclusiveProjectLease = input.exclusiveProjectLease
    ?? input.leaseExclusive
    ?? input.lease?.exclusiveProject
    ?? (input.lease?.exclusive && input.lease.exclusive !== 'NONE');
  const watchdogPaused = input.watchdogPaused
    ?? (input.watchdog ? input.watchdog.enabled === false && input.watchdog.pausePending === false : undefined);
  const changedPaths = input.changedPaths ?? input.git?.changedPaths ?? [];
  const authorizedPaths = input.authorizedPaths ?? input.authorization?.paths ?? [];
  return {
    ...input,
    projectId: String(input.projectId ?? input.cycle?.projectId ?? 'default-project'),
    lanes: asArray(lanes),
    pendingEffects: asArray(pendingEffects),
    running: Number(running ?? 0),
    exclusiveProjectLease: exclusiveProjectLease === true || ['CHECK', 'SMOKE', 'COMMIT'].includes(exclusiveProjectLease),
    watchdogPaused,
    changedPaths: asArray(changedPaths).map(String),
    authorizedPaths: asArray(authorizedPaths).map(String),
    commitAuthorized: Boolean(input.commitAuthorized ?? input.cycle?.commitAuthorized),
    fixRounds: Number(input.fixRounds ?? input.cycle?.fixRounds ?? 0),
  };
}

function preconditionCheck(input) {
  const failures = [];
  if (input.lanes.length === 0 || input.lanes.some((lane) => String(typeof lane === 'string' ? lane : lane?.status).toUpperCase() !== 'RETIRED')) {
    failures.push('ALL_LANES_RETIRED');
  }
  if (input.running !== 0) failures.push('ZERO_RUNNING');
  if (input.pendingEffects.length !== 0) failures.push('NO_PENDING_EFFECTS');
  if (!input.exclusiveProjectLease) failures.push('EXCLUSIVE_PROJECT_LEASE');
  return { passed: failures.length === 0, failures };
}

function makeBase(input, clock) {
  return {
    projectId: input.projectId,
    status: 'PENDING',
    phase: GATE_PHASES.CHECK,
    steps: { CHECK: 'PENDING', SMOKE: 'PENDING', COMMIT: 'PENDING' },
    checkedTree: null,
    commitId: null,
    changedPaths: [...input.changedPaths],
    authorizedPaths: [...input.authorizedPaths],
    fixRounds: input.fixRounds,
    maxFixRounds: MAX_FIX_ROUNDS,
    discardedEvidence: [],
    evidence: [],
    startedAt: isoNow(clock),
    finishedAt: null,
    manualResetRequired: false,
  };
}

function finish(result, status, phase, clock) {
  result.status = status;
  result.phase = phase;
  result.finishedAt = isoNow(clock);
  return result;
}

function openCircuit(result, reason, clock, extra = {}) {
  return finish({ ...result, reason, firstCause: reason, manualResetRequired: true, ...extra }, 'CIRCUIT_OPEN', GATE_PHASES.OPEN, clock);
}

function isPathAllowed(path, authorizedPaths) {
  return authorizedPaths.some((allowed) => path === allowed || path.startsWith(`${allowed.replace(/[\\/]$/, '')}/`));
}

async function invoke(fn, payload, step) {
  if (typeof fn !== 'function') return { status: 'UNKNOWN', unknown: true, step, missingExecutor: true };
  try {
    return normalizeStatus(await fn(payload), step);
  } catch (error) {
    return { status: 'FAIL', reproducible: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export class IntegrationGate {
  #deps;

  constructor(deps = {}) {
    if (deps == null || typeof deps !== 'object') throw new IntegrationGateInputError('门禁依赖必须是对象');
    this.#deps = { ...deps };
  }

  async run(input = {}) {
    const normalized = normalizeInput(input);
    const hadPrevious = projectLocks.has(normalized.projectId);
    const previous = projectLocks.get(normalized.projectId) ?? Promise.resolve();
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    const tail = previous.then(() => current);
    projectLocks.set(normalized.projectId, tail);
    const waited = hadPrevious;
    await previous;
    try {
      const result = await this.#execute(normalized);
      result.lock = { projectId: normalized.projectId, serialized: true, waited };
      return result;
    } finally {
      release();
      if (projectLocks.get(normalized.projectId) === tail) projectLocks.delete(normalized.projectId);
    }
  }

  async #execute(input) {
    const clock = this.#deps.clock;
    const result = makeBase(input, clock);
    const preconditions = preconditionCheck(input);
    result.preconditions = preconditions;
    if (!preconditions.passed) return openCircuit(result, 'GATE', clock, { blockedBy: preconditions.failures });
    if (input.fixRounds > MAX_FIX_ROUNDS) return openCircuit(result, 'FIX_LIMIT', clock, { outcome: 'FIX_LIMIT' });

    let round = input.fixRounds;
    while (true) {
      const attempt = await this.#attempt(input, result, round);
      if (attempt.terminal) return attempt.value;
      if (!attempt.retryable) return attempt.value;
      if (round >= MAX_FIX_ROUNDS) return openCircuit(attempt.value, 'FIX_LIMIT', clock, { outcome: 'FIX_LIMIT', exhausted: true });

      const oldEvidence = clone(attempt.value.evidence);
      attempt.value.discardedEvidence.push({ round, evidence: oldEvidence, reason: 'REWORK' });
      attempt.value.evidence = [];
      attempt.value.steps = { CHECK: 'PENDING', SMOKE: 'PENDING', COMMIT: 'PENDING' };
      attempt.value.checkedTree = null;
      round += 1;
      attempt.value.fixRounds = round;
      const fix = await invoke(this.#deps.fix, {
        projectId: input.projectId,
        round,
        maxFixRounds: MAX_FIX_ROUNDS,
        defect: attempt.defect,
        discardEvidence: true,
      }, 'FIX');
      if (fix.status === 'UNKNOWN') return openCircuit(attempt.value, 'EVIDENCE', clock, { unknownStep: 'FIX' });
      if (fix.status === 'FAIL') return openCircuit(attempt.value, 'GATE', clock, { failedStep: 'FIX', defect: fix });
    }
  }

  async #attempt(input, result, round) {
    const clock = this.#deps.clock;
    const check = await invoke(this.#deps.check ?? this.#deps.build, {
      projectId: input.projectId,
      fixRound: round,
      phase: GATE_PHASES.CHECK,
      preconditions: result.preconditions,
    }, 'CHECK');
    result.steps.CHECK = check.status;
    result.evidence.push({ step: 'CHECK', result: clone(check), fixRound: round });
    if (check.status === 'UNKNOWN') return { terminal: true, value: openCircuit(result, 'EVIDENCE', clock, { unknownStep: 'CHECK' }) };
    if (check.status === 'FAIL') {
      result.failedStep = 'CHECK';
      result.defect = check;
      if (check.reproducible) return { retryable: true, defect: check, value: result };
      return { terminal: true, value: openCircuit(result, 'GATE', clock, { defect: check }) };
    }
    result.checkedTree = check.checkedTree ?? check.tree ?? input.checkedTree ?? null;
    if (!result.checkedTree) return { terminal: true, value: openCircuit(result, 'EVIDENCE', clock, { unknownStep: 'CHECK', missing: 'checkedTree' }) };
    const checkTree = await this.#treeMatches(result.checkedTree, input);
    if (checkTree === 'UNKNOWN') return { terminal: true, value: openCircuit(result, 'EVIDENCE', clock, { unknownStep: 'TREE' }) };
    if (!checkTree) return { terminal: true, value: openCircuit(result, 'GATE', clock, { drift: 'TREE_DRIFT', failedStep: 'CHECK' }) };

    result.phase = GATE_PHASES.SMOKE;
    const smoke = await invoke(this.#deps.smoke, {
      projectId: input.projectId,
      checkedTree: result.checkedTree,
      fixRound: round,
      isolated: true,
      supervisor: 'NON_PIRTEN',
    }, 'SMOKE');
    result.steps.SMOKE = smoke.status;
    result.evidence.push({ step: 'SMOKE', result: clone(smoke), fixRound: round });
    if (smoke.status === 'UNKNOWN') return { terminal: true, value: openCircuit(result, 'EVIDENCE', clock, { unknownStep: 'SMOKE' }) };
    if (smoke.status === 'FAIL') {
      result.failedStep = 'SMOKE';
      result.defect = smoke;
      if (smoke.reproducible) return { retryable: true, defect: smoke, value: result };
      return { terminal: true, value: openCircuit(result, 'GATE', clock, { defect: smoke }) };
    }
    const smokeTree = await this.#treeMatches(result.checkedTree, input);
    if (smokeTree === 'UNKNOWN') return { terminal: true, value: openCircuit(result, 'EVIDENCE', clock, { unknownStep: 'TREE' }) };
    if (!smokeTree) return { terminal: true, value: openCircuit(result, 'GATE', clock, { drift: 'TREE_DRIFT', failedStep: 'SMOKE' }) };

    result.phase = GATE_PHASES.COMMIT;
    const effectiveChanged = asArray(smoke.changedPaths ?? input.changedPaths).map(String);
    result.changedPaths = effectiveChanged;
    if (!input.commitAuthorized || input.authorizedPaths.length === 0 || effectiveChanged.length === 0) {
      result.steps.COMMIT = 'SKIPPED';
      result.skipReason = !input.commitAuthorized || input.authorizedPaths.length === 0 ? 'UNAUTHORIZED' : 'NO_CHANGES';
      if (input.watchdogPaused !== true) {
        const reason = input.watchdogPaused === false ? 'SCHEDULE' : 'EVIDENCE';
        return { terminal: true, value: openCircuit(result, reason, clock, { blockedBy: ['WATCHDOG_PAUSE_CONFIRMED'] }) };
      }
      return { terminal: true, value: finish(result, 'SKIPPED', GATE_PHASES.DONE, clock) };
    }
    const unauthorized = effectiveChanged.filter((path) => !isPathAllowed(path, input.authorizedPaths));
    if (unauthorized.length > 0) return { terminal: true, value: openCircuit(result, 'AUTHORIZATION', clock, { unauthorizedPaths: unauthorized }) };
    const commitTree = await this.#treeMatches(result.checkedTree, input);
    if (commitTree === 'UNKNOWN') return { terminal: true, value: openCircuit(result, 'EVIDENCE', clock, { unknownStep: 'TREE' }) };
    if (!commitTree) return { terminal: true, value: openCircuit(result, 'GATE', clock, { drift: 'TREE_DRIFT', failedStep: 'COMMIT' }) };

    const commit = await invoke(this.#deps.commit, {
      projectId: input.projectId,
      checkedTree: result.checkedTree,
      changedPaths: effectiveChanged,
      authorizedPaths: [...input.authorizedPaths],
      fixRound: round,
    }, 'COMMIT');
    result.steps.COMMIT = commit.status;
    result.evidence.push({ step: 'COMMIT', result: clone(commit), fixRound: round });
    if (commit.status === 'UNKNOWN') return { terminal: true, value: openCircuit(result, 'EVIDENCE', clock, { unknownStep: 'COMMIT' }) };
    if (commit.status === 'SKIPPED') {
      result.skipReason = commit.reason ?? 'COMMIT_SKIPPED';
      if (input.watchdogPaused !== true) {
        const reason = input.watchdogPaused === false ? 'SCHEDULE' : 'EVIDENCE';
        return { terminal: true, value: openCircuit(result, reason, clock, { blockedBy: ['WATCHDOG_PAUSE_CONFIRMED'] }) };
      }
      return { terminal: true, value: finish(result, 'SKIPPED', GATE_PHASES.DONE, clock) };
    }
    if (commit.status === 'FAIL') {
      result.failedStep = 'COMMIT';
      result.defect = commit;
      if (commit.reproducible) return { retryable: true, defect: commit, value: result };
      return { terminal: true, value: openCircuit(result, 'GATE', clock, { defect: commit }) };
    }
    result.commitId = commit.commitId ?? commit.id ?? null;
    if (!result.commitId) return { terminal: true, value: openCircuit(result, 'EVIDENCE', clock, { unknownStep: 'COMMIT', missing: 'commitId' }) };
    if (input.watchdogPaused !== true) {
      const reason = input.watchdogPaused === false ? 'SCHEDULE' : 'EVIDENCE';
      return { terminal: true, value: openCircuit(result, reason, clock, { blockedBy: ['WATCHDOG_PAUSE_CONFIRMED'] }) };
    }
    return { terminal: true, value: finish(result, 'COMMITTED', GATE_PHASES.DONE, clock) };
  }

  async #treeMatches(checkedTree, input) {
    const reader = this.#deps.tree ?? this.#deps.readTree ?? input.readTree;
    if (typeof reader !== 'function') return true;
    try {
      const current = await reader({ projectId: input.projectId, checkedTree });
      if (current == null) return 'UNKNOWN';
      const value = typeof current === 'object' ? current.checkedTree ?? current.tree ?? current.digest : current;
      if (value == null) return 'UNKNOWN';
      return value === checkedTree;
    } catch {
      return 'UNKNOWN';
    }
  }
}

export function createIntegrationGate(deps = {}) {
  return new IntegrationGate(deps);
}

export async function runIntegrationGate(input, deps = {}) {
  return createIntegrationGate(deps).run(input);
}

export const executeIntegrationGate = runIntegrationGate;

