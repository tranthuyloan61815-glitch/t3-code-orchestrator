import type { AutopilotState, RuntimeAttempt, RuntimeBudget, RuntimeHandoff } from './runtime.ts'

// 仅用于本文件的无环元数据；剥离类型后，嵌套对象和数组仍不可改写。
function freezeMetadata<T extends object>(value: T): T {
  for (const child of Object.values(value)) {
    if (child !== null && typeof child === 'object') freezeMetadata(child)
  }
  return Object.freeze(value)
}

// 任一计量达到即触发，三项取最高风险。70% 是附账检查点，没有新增快照阶段。
export const BUDGET_WATERMARKS = freezeMetadata([
  { percent: 70, calls: 70, assistantTurns: 70, inputTokens: 175000, stage: 'NORMAL', action: 'CHECKPOINT' },
  { percent: 75, calls: 75, assistantTurns: 75, inputTokens: 187500, stage: 'WARN_75', action: 'CLOSE_ONLY' },
  { percent: 85, calls: 85, assistantTurns: 85, inputTokens: 212500, stage: 'RELAY_85', action: 'STOP_AND_RELAY' },
  { percent: 100, calls: 100, assistantTurns: 100, inputTokens: 250000, stage: 'HARD_STOP', action: 'STOP' },
] as const satisfies readonly {
  percent: number
  calls: number
  assistantTurns: number
  inputTokens: number
  stage: Exclude<RuntimeBudget['stage'], 'UNKNOWN'>
  action: string
}[])

type Watermark = (typeof BUDGET_WATERMARKS)[number]
type Meter = 'calls' | 'assistantTurns' | 'inputTokens'
type BudgetSample = Readonly<Omit<RuntimeBudget, 'stage'>>
type TrustedBudget = RuntimeBudget & Readonly<{ stage: Watermark['stage'] }>

// 同一底层会话的附账，不能把这些字段添加到受管快照。70% 与 0% 的快照阶段均为 NORMAL。
export type LifecycleBudgetHistory = Readonly<{
  highestRisk: 0 | Watermark['percent']
  lastTrusted: TrustedBudget | null
  reviewPending: boolean
}>

export const LIFECYCLE_BUDGET_POLICY = freezeMetadata({
  meters: ['calls', 'assistantTurns', 'inputTokens'],
  risk: 'HIGHEST_INCLUSIVE_NO_ROLLBACK',
  serverFloor: { ok: 0, warn: 75, rotate_required: 100 },
  projection: {
    sampleRisk: 'MAX_METERS_AND_SERVER_FLOOR',
    highestRisk: 'MAX_HISTORY_AND_SAMPLE_RISK',
    accept: 'WRITE_VALIDATED_UNCHANGED_SAMPLE',
    conflicts: ['RISK_REGRESSION', 'COUNTER_REGRESSION', 'INVALID_STAGE_SAMPLE_PAIR', 'REVIEW_PENDING'],
    // 核验冻结只阻止替换快照，不延后停旧、交接或熔断。等于硬限即停，超过才另记违规。
    enforceLimitsDuringReview: true,
    onConflict: {
      action: 'FREEZE_FOR_REVIEW',
      snapshot: 'KEEP_LAST_TRUSTED',
      ledger: 'APPEND_RAW_SAMPLE',
      automaticThaw: false,
    },
  },
  checkpoint: ['SAVE_LOCATABLE_STATE', 'BOUND_NEXT_COST', 'RESERVE_HANDOFF_HEADROOM'],
  closeOnly: ['VERIFY_WITHIN_RESERVE', 'WRITE_HANDOFF_WITHIN_RESERVE'],
  freezeExpansionAndFollowupFrom: 75,
  oldSessionCallsFromRelay: 0,
  localLimits: 'EARLIER_STOP_ONLY_IN_SEPARATE_LEDGER',
  missingMeasurementOrHeadroom: 'UNKNOWN_FREEZE_AND_TRIP',
  substituteToolCalls: false,
  overHardLimit: 'PRESERVE_COUNTS_RECORD_VIOLATION_AND_TRIP',
} as const)

export type LifecycleBudgetInput = Readonly<{
  sample: BudgetSample
  previous: LifecycleBudgetHistory | null
  nodeLimits: Partial<Record<Meter, number>>
  nextCostUpperBound: Readonly<Record<Meter, number>> | null
  reservedHeadroom: number | null
}>

type Projection = typeof LIFECYCLE_BUDGET_POLICY.projection
type BudgetBand = Watermark | Readonly<{ percent: 0; stage: 'NORMAL'; action: 'CONTINUE' }>

// 用同一档水位约束动作、最高风险和快照阶段；局部上限只能提前停止。
type AcceptedBudget = {
  [B in BudgetBand as B['percent']]: Readonly<{
    stage: B['stage']
    snapshot: Projection['accept']
    history: Readonly<{
      highestRisk: B['percent']
      lastTrusted: TrustedBudget & Readonly<{ stage: B['stage'] }>
      reviewPending: false
    }>
  }> & (
    | Pick<B, 'percent' | 'action'>
    | Readonly<{ action: B['percent'] extends 100 ? 'VIOLATION_AND_TRIP' : 'LOCAL_STOP' }>
  )
}[BudgetBand['percent']]

// 仅在原始采样与有效阶段共同通过 Schema 及单调性检查后才更新可信快照。
// 低计数 warn → ok 时保留整份预警快照（含原时间），另记本次 ok；后续采样不能解除核验冻结。
// 缺测和超硬限仍须熔断；未知阶段不清空历史最高风险和最后可信记录。
export type LifecycleBudgetDecision =
  | AcceptedBudget
  | (Projection['onConflict'] & Readonly<{
      reason: Projection['conflicts'][number]
      sample: BudgetSample
      history: LifecycleBudgetHistory & Readonly<{ reviewPending: true }>
    }>)
  | Readonly<{
      stage: 'UNKNOWN'
      action: 'FREEZE_AND_TRIP'
      history: LifecycleBudgetHistory & Readonly<{ reviewPending: true }>
    }>

export const LIFECYCLE_AUDIT = freezeMetadata({
  retirement: {
    minimumActivities: 15,
    activities: ['ASSISTANT_REPLY', 'TOOL_CALL'],
    requires: ['COMPLETE_ENGINEERING_EVIDENCE', 'ENGINEERING_PASS', 'WRITE_AUDIT_PASS', 'NO_REMAINING_WORK'],
    retireOnQualifiedFirstRound: true,
  },
  session: {
    priority: ['BLOCK_VIOLATION', 'HANDOFF_NOW', 'NEED_SECOND_TURN', 'PASS'],
    minimumRealUserTurns: 2,
    excludeCurrentRegistration: true,
    exclude: ['AGENT_MESSAGE', 'ENVIRONMENT', 'TOOL_RESULT', 'STREAM_FRAGMENT', 'DUPLICATE'],
    unknownOrigin: 'STOP_DISPATCH',
    cannotGuaranteeRequiredTwoTurns: 'KEEP_NEON',
    followup: 'ONLY_FOR_NECESSARY_AUTHORIZED_ENGINEERING_REVIEW',
  },
  metrics: {
    unit: 'DISTINCT_UNDERLYING_SESSION',
    started: 'running + terminated',
    passRate: 'passed / terminated',
    noTerminations: null,
    denominatorIncludes: ['INTERRUPTED', 'HANDED_OFF', 'MISSING_EVIDENCE', 'NOT_QUALIFIED'],
    passRequires: ['SESSION_PASS', 'REAL_USER_TURNS_MET', 'ACTIVITIES_MET', 'ENGINEERING_EVIDENCE', 'NO_VIOLATION'],
  },
} as const)

export type LifecycleAuditInput = Readonly<{
  attempt: RuntimeAttempt
  remainingWork: boolean
  hardViolations: number
  requireTwoTurnsForAdmission: boolean
}>

// 首轮可退役但未达双轮；退役标记不直接进入通过分子。
export type LifecycleAuditDecision = Readonly<{
  engineering: 'RETIRE' | 'REVIEW' | 'HANDOFF' | 'FREEZE' | 'KEEP_NEON'
}> & (
  | Readonly<{ sessionVerdict: 'PASS'; countsAsPassed: true }>
  | Readonly<{ sessionVerdict: RuntimeAttempt['evidence']['sessionVerdict']; countsAsPassed: false }>
)

export const HANDOFF_SECTIONS = freezeMetadata([
  '## 1. 任务目标与范围',
  '## 2. 当前状态与已完成工作',
  '## 3. 验证结果与复现步骤',
  '## 4. 风险、阻塞与剩余预算',
  '## 5. 下一步与接手指令',
] as const)

export const LIFECYCLE_RELAY = freezeMetadata({
  perAttemptArtifact: 'HANDOFF.md',
  checks: ['ORDERED_SECTIONS', 'AUDIT_HANDOFF_PASS', 'CONTENT', 'REACHABLE_BASELINE', 'TRUSTED_TERMINATION', 'APPROVALS'],
  transfer: ['CONFIRM_OLD_STOPPED', 'ATOMIC_HANDOFF', 'RECHECK_INDEPENDENT_DELTA', 'RESERVE_AFTER_ADMISSION'],
  deltaSource: HANDOFF_SECTIONS[4],
  successor: ['SAME_GOAL', 'LINK_PREDECESSOR_ID', 'FRESH_COUNTERS', 'NO_HISTORY_COPY'],
  noDelta: 'FINISH_AND_MERGE',
  insufficientEvidence: 'KEEP_FROZEN',
} as const)

export type LifecycleRelayDecision =
  | Readonly<{ action: 'KEEP_FROZEN'; handoff: null }>
  | Readonly<{ action: 'FINISH_AND_MERGE'; handoff: RuntimeHandoff & { readonly deltaHash: null } }>
  | Readonly<{
      action: 'READMIT_DELTA'
      predecessorId: string
      handoff: RuntimeHandoff & { readonly deltaHash: string }
    }>

export const LIFECYCLE_SERIAL_GATES = freezeMetadata({
  entry: ['ALL_LANES_RETIRED', 'ZERO_RUNNING', 'NO_PENDING_EFFECTS', 'EXCLUSIVE_PROJECT_LEASE'],
  steps: [
    { phase: 'SERIAL_CHECK_GATE', exclusive: 'CHECK', requires: ['WRITE_AUDIT', 'FULL_BUILD_REGRESSION', 'PIN_CHECKED_TREE'] },
    { phase: 'SUPERVISOR_SMOKE', exclusive: 'SMOKE', requires: ['NON_PIRTEN_SUPERVISOR', 'ISOLATED_LOCAL_SMOKE'] },
    { phase: 'LOCAL_COMMIT', exclusive: 'COMMIT', requires: ['VERIFY_TREE', 'AUTHORIZED_PATHS_ONLY', 'PRESERVE_UNRELATED_INDEX'] },
  ],
  noAuthorizationOrNoChanges: 'SKIPPED',
  treeDriftOrUnknownResult: 'CIRCUIT_OPEN',
  doneRequires: ['WATCHDOG_PAUSE_CONFIRMED', 'NO_PENDING_EFFECTS', 'COMMITTED_OR_SKIPPED'],
  reproducibleWorkerFailure: 'CORRECT_WITHIN_HEALTHY_ATTEMPT',
  integrationFailure: ['RELEASE_GATE', 'DISCARD_OLD_EVIDENCE', 'PERSIST_FIX_INCREMENT', 'REPLAN_NEW_DEFECT_ONLY'],
  maxFixRounds: 2,
  exhausted: 'FIX_LIMIT',
} as const)

type OpenBreaker = Extract<AutopilotState['circuitBreaker'], { open: true }>
type CircuitReason = OpenBreaker['reason']

// 首因映射只使用原快照枚举。先在一次事务中冻结，再处理外部停止动作。
export const LIFECYCLE_CIRCUIT = freezeMetadata({
  phase: 'CIRCUIT_OPEN',
  failuresToTrip: 1,
  causes: {
    http400: 'HTTP_400', http403: 'HTTP_403', transport: 'TRANSPORT', dispatch: 'DISPATCH',
    continuation: 'CONTINUATION', policy: 'POLICY', credentialBlocked: 'LOCAL_BLOCK',
    scopeViolation: 'SCOPE', historyChanged: 'HISTORY', route: 'ROUTE', missingEvidence: 'EVIDENCE',
    missingMeter: 'EVIDENCE', budgetExceeded: 'POLICY', timeout: 'TIMEOUT', lock: 'STATE',
    environment: 'STATE', recovery: 'STATE', fixLimit: 'FIX_LIMIT', gate: 'GATE',
    authorization: 'AUTHORIZATION', schedule: 'SCHEDULE',
  } satisfies Record<string, CircuitReason>,
  atomic: ['DISABLE_DISPATCH', 'FREEZE_RESERVATIONS', 'PRESERVE_FIRST_CAUSE', 'REQUIRE_MANUAL_RESET'],
  afterCommit: ['PAUSE_SCHEDULE', 'CANCEL_KNOWN_IN_FLIGHT_PER_LANE', 'KEEP_UNCONFIRMED_FROZEN'],
  manualResetRequired: true,
  automaticRetry: false,
  automaticReroute: false,
  automaticReset: false,
} as const)

export interface AutopilotLifecycle {
  assessBudget(input: LifecycleBudgetInput): LifecycleBudgetDecision
  auditAttempt(input: LifecycleAuditInput): LifecycleAuditDecision
  reviewHandoff(
    attempt: RuntimeAttempt,
    checks: Readonly<Record<(typeof LIFECYCLE_RELAY.checks)[number], boolean>>,
  ): LifecycleRelayDecision
  trip(state: AutopilotState, firstCause: OpenBreaker): Extract<AutopilotState, { phase: 'CIRCUIT_OPEN' }>
}
