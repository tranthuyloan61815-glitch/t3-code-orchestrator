// 周期快照严格沿用原字段。暂停、审批、局部水位和返工原因只进入编排附账。
export const CYCLE_PHASES = Object.freeze([
  'IDLE', 'PLANNING', 'READY_TO_DISPATCH', 'EXECUTING_LANES', 'HANDOFF_RELAY',
  'SERIAL_CHECK_GATE', 'SUPERVISOR_SMOKE', 'LOCAL_COMMIT', 'CYCLE_DONE', 'CIRCUIT_OPEN',
] as const)

export type CyclePhase = (typeof CYCLE_PHASES)[number]

// 只列阶段变化。开路后的暂停、取消确认等按当前版本和租约同阶段归并，不能改写首因。
export const CYCLE_TRANSITIONS = Object.freeze({
  IDLE: Object.freeze(['PLANNING', 'CIRCUIT_OPEN'] as const),
  PLANNING: Object.freeze(['READY_TO_DISPATCH', 'CIRCUIT_OPEN'] as const),
  READY_TO_DISPATCH: Object.freeze(['EXECUTING_LANES', 'CIRCUIT_OPEN'] as const),
  EXECUTING_LANES: Object.freeze(['HANDOFF_RELAY', 'SERIAL_CHECK_GATE', 'CIRCUIT_OPEN'] as const),
  HANDOFF_RELAY: Object.freeze(['READY_TO_DISPATCH', 'EXECUTING_LANES', 'SERIAL_CHECK_GATE', 'CIRCUIT_OPEN'] as const),
  SERIAL_CHECK_GATE: Object.freeze(['SUPERVISOR_SMOKE', 'PLANNING', 'CIRCUIT_OPEN'] as const),
  SUPERVISOR_SMOKE: Object.freeze(['LOCAL_COMMIT', 'PLANNING', 'CIRCUIT_OPEN'] as const),
  LOCAL_COMMIT: Object.freeze(['CYCLE_DONE', 'CIRCUIT_OPEN'] as const),
  CYCLE_DONE: Object.freeze([] as const),
  CIRCUIT_OPEN: Object.freeze([] as const),
} as const satisfies Record<CyclePhase, readonly CyclePhase[]>)

// 原始值留在 JSON 域。格式、整数范围、唯一性和跨记录约束由存储入口校验。
type Utc = `${string}Z`
type NonEmpty<T> = readonly [T, ...T[]]
type Verdict = 'PENDING' | 'PASS' | 'FAIL'

type Cycle = Readonly<{
  cycleId: string
  projectId: string
  environmentId: string
  baseRevision: string
  planDigest: string
  policyVersion: string
  createdAt: Utc
  updatedAt: Utc
  deadline: Utc
  parallelism: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16
  fixRounds: 0 | 1 | 2
  maxFixRounds: 2
  commitAuthorized: boolean
  watchdogAuthorized: boolean
  autoCompactTokenLimit: 1000000
  titleRoute: 'NON_CODEX' | 'DISABLED' | 'UNVERIFIED'
  admission: 'PENDING' | 'VERIFIED' | 'BLOCKED'
}>

type Supervisor = Readonly<{
  parentThreadId: string
  threadId: string
  taskId: string
  runId: string
  nonPirtenVerified: boolean
  delegationAuthorized: boolean
  capabilitiesVerified: boolean
}> & (
  | Readonly<{
      providerInstanceId: 'antigravity'
      model: 'gemini-pro-orchestrator-neon' | 'gemini-pro-orchestrator' | 'gemini-4-neon'
        | 'gemini-4-carbon' | 'gemini-helium' | 'claude-opus-5-5' | 'claude-sonnet-5-5'
    }>
  | Readonly<{ providerInstanceId: 'acpRegistry_dsh'; model: 'DeepSeek-V4-Pro' | 'DeepSeek-V41-Flash' }>
)

type Watchdog = Readonly<{
  bindToCurrentThread: true
  freshSession: false
  sendMode: 'queue'
  schedule:
    | Readonly<{ type: 'interval'; everyMs: number }>
    | Readonly<{ type: 'once'; runAt: Utc }>
    | Readonly<{ type: 'fixed_time'; timeOfDay: string }>
    | Readonly<{ type: 'webhook'; verifiedSource: true }>
  nextRunAt: Utc | null
  lastReconciledAt: Utc | null
  staleAfterMs: number
  lastWakeId: string | null
}>

type Redaction<Verified extends boolean> = Readonly<{
  policyDigest: string
  layer1: Readonly<{
    preToolUseTrusted: Verified
    denyProbePassed: Verified
    sandboxVerified: Verified
  }>
  layer2: Readonly<{
    repositoryScanned: Verified
    dispatchScanned: Verified
    registryVerified: Verified
  }>
  layer3: Readonly<{
    httpVerified: Verified
    websocketVerified: Verified
    historyVerified: Verified
    routeVerified: Verified
  }> & (
    | Readonly<{ mode: 'block-locally'; replacementApproved: boolean; policyPinned: Verified }>
    | Readonly<{ mode: 'deterministic-redact'; replacementApproved: true; policyPinned: true }>
  )
}>

type BudgetSample = Readonly<{
  calls: number
  assistantTurns: number
  inputTokens: number
  userTurns: number
  toolCalls: number
  handoffStatus: 'ok' | 'warn' | 'rotate_required'
  measuredAt: Utc
  contextHeadroom: number
}>

type MeasuredBudget = BudgetSample & (
  | Readonly<{ stage: 'NORMAL'; handoffStatus: 'ok' }>
  | Readonly<{ stage: 'WARN_75' | 'RELAY_85'; handoffStatus: 'ok' | 'warn' }>
  | Readonly<{ stage: 'HARD_STOP' }>
)

// 缺测时每个字段仍须存在，保留已知值，不以零替代未知量。
export type RuntimeBudget = MeasuredBudget | (
  { readonly [K in keyof BudgetSample]: BudgetSample[K] | null } & { readonly stage: 'UNKNOWN' }
)

type Delivery = Readonly<{
  clientRequestId: string
  kind: 'DISPATCH' | 'FOLLOWUP' | 'RELAY'
}> & (
  | Readonly<{ status: 'INTENT' | 'UNCERTAIN'; taskId: string | null; runId: string | null }>
  | Readonly<{ status: 'SENT' | 'CANCEL_REQUESTED' | 'CANCELLED'; taskId: string; runId: string | null }>
  | Readonly<{ status: 'SETTLED'; taskId: string; runId: string }>
)

// pendingRead 只反映待确认读取；一次性对账资格和逐页读意图由附账证明。
type Cursors = Readonly<{
  messages: number
  activity: number
  pendingRead: boolean
  seenDigest: string | null
  lastEventAt: Utc | null
}>

type Evidence = Readonly<{
  sameSession: boolean | null
  compacted: boolean | null
  historyModified: boolean | null
  automationFailed: boolean | null
  evidenceComplete: boolean
  originVerified: boolean
  writeAudit: Verdict
  engineering: Verdict
  sessionVerdict: 'PENDING' | 'PASS' | 'NEED_SECOND_TURN' | 'HANDOFF_NOW' | 'BLOCK_VIOLATION'
  reportDigest: string | null
}>

export type RuntimeHandoff = Readonly<{
  path: string
  reportDigest: string
  audit: 'PASS'
  oldStopped: true
  deltaHash: string | null
  approvedAt: Utc
}>

// 工程退役只收紧工程证据；会话通过还须校验真实用户轮次和活动来源。
type Assessment =
  | Readonly<{ evidence: Evidence & { readonly sessionVerdict: Exclude<Evidence['sessionVerdict'], 'PASS'> } }>
  | Readonly<{
      evidence: Evidence & Readonly<{
        sessionVerdict: 'PASS'
        sameSession: true
        compacted: false
        historyModified: false
        automationFailed: false
        evidenceComplete: true
        originVerified: true
      }>
      budget: MeasuredBudget & { readonly stage: 'NORMAL' }
    }>

type BoundAttempt = Readonly<{ childThreadId: string; sessionRef: string; budget: MeasuredBudget }>

export type RuntimeAttempt = Readonly<{
  attemptId: string
  predecessorId: string | null
  taskHash: string
  childThreadId: string | null
  sessionRef: string | null
  deliveries: NonEmpty<Delivery>
  cursors: Cursors
  budget: RuntimeBudget
  handoff: RuntimeHandoff | null
}> & Assessment & (
  | Readonly<{ status: 'RESERVED' | 'STOPPING' | 'FROZEN' }>
  | (BoundAttempt & Readonly<{ status: 'ACTIVE'; budget: MeasuredBudget & { readonly stage: 'NORMAL' } }>)
  | (BoundAttempt & Readonly<{ status: 'CLOSING' }>)
  | (BoundAttempt & Readonly<{ status: 'HANDED_OFF'; handoff: RuntimeHandoff }>)
  | (BoundAttempt & Readonly<{
      status: 'RETIRED'
      evidence: Evidence & Readonly<{
        evidenceComplete: true
        engineering: 'PASS'
        writeAudit: 'PASS'
        reportDigest: string
      }>
    }>)
)

export type RuntimeLane = Readonly<{
  laneId: string
  scope: NonEmpty<string>
  scopeDigest: string
  isolation: 'shared' | 'worktree'
  providerInstanceId: 'codex'
  provider: 'pirten'
  model: 'gpt-6.3-astra'
  reasoningEffort: 'ultra'
  deadline: Utc
  currentAttemptId: string
}> & (
  | Readonly<{
      status: 'RESERVED' | 'RUNNING' | 'CLOSING' | 'RELAY_PENDING' | 'FROZEN'
      attempts: NonEmpty<RuntimeAttempt>
    }>
  | Readonly<{
      status: 'RETIRED'
      attempts: NonEmpty<Extract<RuntimeAttempt, { status: 'RETIRED' | 'HANDED_OFF' }>>
    }>
)

export const RUNTIME_CIRCUIT_REASONS = Object.freeze([
  'HTTP_403', 'HTTP_400', 'TRANSPORT', 'DISPATCH', 'CONTINUATION', 'POLICY', 'LOCAL_BLOCK',
  'SCOPE', 'HISTORY', 'ROUTE', 'EVIDENCE', 'TIMEOUT', 'STATE', 'FIX_LIMIT', 'GATE',
  'AUTHORIZATION', 'SCHEDULE',
] as const)

type CircuitBreaker =
  | Readonly<{
      open: true
      reason: (typeof RUNTIME_CIRCUIT_REASONS)[number]
      openedAt: Utc
      affectedLaneId: string | null
      manualResetRequired: true
    }>
  | Readonly<{
      open: false
      reason: null
      openedAt: null
      affectedLaneId: null
      manualResetRequired: false
    }>

type Metrics = Readonly<{
  started: number
  running: number
  terminated: number
  passed: number
  missingEvidence: number
  hardViolations: number
  relays: number
  duplicatesPrevented: number
  duplicateDispatches: number
  localBlocks: number
  redactedFields: number
}> & (
  | Readonly<{ terminated: 0; passed: 0; passRate: null }>
  | Readonly<{ passRate: number }>
)

// 仅为快照投影。归并时从附账取原意图，不能用当前版本、持有者或代号补齐原身份。
export type RuntimePendingEffect = Readonly<{
  effectId: string
  kind: 'READ' | 'DISPATCH' | 'SEND' | 'CANCEL' | 'SCHEDULE' | 'PAUSE' | 'BUILD' | 'SMOKE' | 'COMMIT'
  laneId: string | null
  fence: number
  createdAt: Utc
  status: 'INTENT' | 'UNCERTAIN'
}>

type Admitted = Exclude<CyclePhase, 'IDLE' | 'PLANNING' | 'CIRCUIT_OPEN'>
type AfterBuild = 'SUPERVISOR_SMOKE' | 'LOCAL_COMMIT' | 'CYCLE_DONE'
type SerialOrDone = 'SERIAL_CHECK_GATE' | AfterBuild
type Exclusive = {
  SERIAL_CHECK_GATE: 'CHECK'
  SUPERVISOR_SMOKE: 'SMOKE'
  LOCAL_COMMIT: 'COMMIT'
}

type WatchdogState<P extends CyclePhase> =
  | (P extends 'CYCLE_DONE' ? never : Readonly<{
      cycle: Readonly<{ watchdogAuthorized: true }>
      watchdog: Watchdog & Readonly<{
        scheduledTaskId: string
        enabled: true
        pausePending: P extends 'CIRCUIT_OPEN' ? true : false
      }>
    }>)
  | (P extends Exclude<Admitted, 'LOCAL_COMMIT' | 'CYCLE_DONE'> ? never : Readonly<{
      watchdog: Watchdog & Readonly<{ scheduledTaskId: string | null; enabled: false; pausePending: false }>
    }>)

type CommitState<P extends CyclePhase> =
  | Readonly<{
      cycle: Readonly<{ commitAuthorized: true }>
      gates: Readonly<{ commit: 'COMMITTED'; commitId: string }>
    }>
  | Readonly<{
      gates: Readonly<{
        commit: P extends 'CYCLE_DONE' ? 'SKIPPED' : 'PENDING' | 'SKIPPED' | 'FAILED'
        commitId: null
      }>
    }>

type Snapshot<P extends CyclePhase> = Readonly<{
  schemaVersion: 1
  revision: number
  phase: P
  cycle: Cycle & (P extends Admitted
    ? Readonly<{ admission: 'VERIFIED'; titleRoute: 'NON_CODEX' | 'DISABLED' }>
    : Cycle)
  supervisor: Supervisor & (P extends Admitted
    ? Readonly<{ nonPirtenVerified: true; delegationAuthorized: true; capabilitiesVerified: true }>
    : Supervisor)
  lease: Readonly<{
    ownerThreadId: string
    fence: number
    expiresAt: Utc
    exclusive: P extends keyof Exclusive ? Exclusive[P]
      : P extends 'CIRCUIT_OPEN' ? 'NONE' | Exclusive[keyof Exclusive] : 'NONE'
  }>
  redaction: Redaction<P extends Admitted ? true : boolean>
  lanes: P extends 'IDLE' ? readonly []
    : P extends SerialOrDone ? NonEmpty<Extract<RuntimeLane, { status: 'RETIRED' }>>
    : P extends Admitted ? NonEmpty<RuntimeLane> : readonly RuntimeLane[]
  circuitBreaker: Extract<CircuitBreaker, { open: P extends 'CIRCUIT_OPEN' ? true : false }>
  gates: Readonly<{
    writeAudit: P extends AfterBuild ? 'PASS' : Verdict
    build: P extends AfterBuild ? 'PASS' : Verdict
    smoke: P extends 'LOCAL_COMMIT' | 'CYCLE_DONE' ? 'PASS' : Verdict
    checkedTree: P extends AfterBuild ? string : string | null
  }>
  eventLog: Readonly<{
    journalPosition: number
    journalDigest: string | null
    lastEventId: string | null
    pendingEffects: P extends 'CYCLE_DONE' ? readonly [] : readonly RuntimePendingEffect[]
  }>
  metrics: P extends SerialOrDone ? Metrics & { readonly running: 0 } : Metrics
}> & WatchdogState<P> & CommitState<P>

// 先按阶段分发，再组合条件，保证按 phase 缩窄时能得到相应的门禁、租约与准入证明。
export type AutopilotState = { [P in CyclePhase]: Snapshot<P> }[CyclePhase]
