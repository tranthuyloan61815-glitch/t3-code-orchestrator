import type { AutopilotState, RuntimePendingEffect } from './runtime.ts'
import type { ApprovalBinding, EventEnvelope, EventReplay, EventType, StreamCursor } from './events.ts'
import type { T3Bridge } from './bridge.ts'
import type { LifecycleBudgetDecision, LifecycleBudgetHistory, LifecycleBudgetInput } from './lifecycle.ts'

const effectIdentity = Object.freeze(['effectId', 'kind', 'clientRequestId', 'revision', 'ownerThreadId', 'fence'] as const)

// 约束 M05 的实现顺序。只有本地控制服务写受管目录；模拟和通用运行各用独立空间。
export const STORE_PROTOCOL = Object.freeze({
  managedSnapshot: '.pirten-autopilot/state.json',
  namespaces: Object.freeze(['MANAGED', 'GENERAL', 'SIMULATION'] as const),
  writer: 'LOCAL_CONTROL_SERVICE',
  lock: 'PROJECT_MUTEX',
  transaction: Object.freeze([
    'LOCK_PROJECT', 'RESOLVE_DUPLICATES_OR_CONFLICTS', 'CHECK_REVISION_FENCE_OWNER_EXPIRY_AND_BREAKER',
    'VALIDATE_LOCAL_DECISION', 'ASSIGN_EVENT_RANGE_AND_HIGH_WATER', 'VALIDATE_NEXT_STATE',
    'APPEND_JOURNAL', 'FSYNC_JOURNAL', 'WRITE_UNIQUE_SAME_DIRECTORY_TEMP', 'FSYNC_TEMP',
    'ATOMIC_REPLACE_WITHOUT_DELETE', 'SYNC_PARENT_IF_SUPPORTED', 'UNLOCK_PROJECT', 'PUBLISH_COMMITTED',
  ] as const),
  validation: Object.freeze([
    'SCHEMA_WITH_DATE_TIME', 'MONOTONIC_REVISION_FENCE_AND_COUNTERS', 'UNIQUE_IDS',
    'CURRENT_ATTEMPT_AND_PREDECESSOR_CHAIN', 'ONE_RETIRED_ATTEMPT_PER_RETIRED_LANE',
    'METRICS_AND_BUDGET', 'LEGAL_PHASE_TRANSITION', 'REDACTED_EVENT_ALLOWLIST_AND_ACTION_MATCH',
  ] as const),
  // 键按字段元组编码。项目内先比较原命令规范化摘要；意图和回执分别按动作自身的版本定位。
  commandKey: Object.freeze(['projectId', 'clientRequestId'] as const),
  commandReplay: Object.freeze({ sameDigest: 'RETURN_ORIGINAL', differentDigest: 'REQUEST_CONFLICT' } as const),
  effectKey: Object.freeze(['projectId', 'cycleId', 'type', ...effectIdentity] as const),
  receiptIdentity: effectIdentity,
  bridgeIdentity: Object.freeze({ actionId: 'effectId', holderId: 'ownerThreadId' } as const),
  receipt: Object.freeze({ uncertain: 'KEEP_PENDING', sameTerminal: 'DUPLICATE', conflictingTerminal: 'FREEZE' } as const),
  externalAction: Object.freeze([
    'COMMIT_INTENT', 'PRECHECK_ONLY', 'RELEASE_LOCK_BEFORE_IO',
    'ATOMICALLY_RECHECK_AND_CONSUME_PERMIT_AT_SEND', 'MERGE_MATCHING_RECEIPT_ONCE_UNDER_LOCK',
  ] as const),
  onTrip: Object.freeze(['REVOKE_UNUSED_PERMITS', 'TRACK_CONSUMED_AS_IN_FLIGHT', 'PRESERVE_FIRST_CAUSE'] as const),
  whileOpen: Object.freeze(['BOUND_PAUSE', 'BOUND_CANCEL', 'BOUND_VERIFICATION', 'MERGE_BOUND_RECEIPT'] as const),
  takeover: Object.freeze(['CONFIRM_PREVIOUS_EXECUTOR_STOPPED', 'INCREMENT_FENCE_UNDER_LOCK', 'REJECT_STALE_WRITES'] as const),
  fenceEnforcedBy: Object.freeze(['STORE', 'SANDBOX', 'COMMITTER'] as const),
  branch: Object.freeze({
    key: Object.freeze(['projectId', 'cycleId', 'planDigest', 'decisionId'] as const),
    beforeReservation: 'COMMIT_CHOICE',
    projection: Object.freeze({ nodeId: 'nodeId', selectedEdgeIds: 'selectedEdges', skippedEdgeIds: 'skippedEdges' } as const),
    reevaluateOnRecovery: false,
  } as const),
  approval: Object.freeze({
    key: Object.freeze(['projectId', 'cycleId', 'approvalId'] as const),
    immutable: Object.freeze([
      'approvalId', 'nodeId', 'attemptId', 'actionDigest', 'scopeDigest', 'expiresAt', 'revision',
    ] as const satisfies readonly (keyof ApprovalBinding)[]),
    consume: 'CHECK_PENDING_BINDING_AND_CLOSE_ONCE_UNDER_LOCK',
    outcomes: Object.freeze({ APPROVED: 'approved', REJECTED: 'denied', EXPIRED: 'expired', INVALIDATED: 'invalidated' } as const),
  } as const),
  reconciliation: Object.freeze({
    scope: 'projectId',
    claimKey: Object.freeze([
      'cycleId', 'laneId', 'attemptId', 'deadline',
    ] as const satisfies readonly (keyof StoreReconciliationClaim)[]),
    immutable: Object.freeze([
      'claimRef', 'clientRequestId', 'pageLimit',
    ] as const satisfies readonly (keyof StoreReconciliationClaim)[]),
    claim: 'ISSUE_ONCE_UNDER_PROJECT_LOCK',
    pageKey: Object.freeze([
      'claimRef', 'pageNumber',
    ] as const satisfies readonly (keyof StoreReconciliationPage)[]),
    pageBudget: 'SHARED_LIST_AND_READ',
    charge: 'COMMIT_NEXT_PAGE_ONCE_BEFORE_REQUEST',
    requirePreviousPageMerged: true,
    deadlineExclusive: true,
    gapOrTimeoutOrAmbiguity: 'FREEZE_WITHOUT_REDISPATCH',
  } as const),
  budget: Object.freeze({
    // 分组键只定位周期内的历史。每次采样独立入账，以日志位置定序，不按分组键去重。
    key: Object.freeze(['attemptId', 'sessionRef'] as const satisfies readonly (keyof StoreBudgetSample)[]),
    ledger: 'APPEND_RAW_SAMPLE_AND_DECISION',
    recovery: 'LAST_VALIDATED_HISTORY_IN_JOURNAL_ORDER',
    onConflict: 'KEEP_LAST_TRUSTED',
    automaticThaw: false,
    enforceLimitsDuringReview: true,
  } as const),
  events: Object.freeze({
    scope: Object.freeze(['projectId', 'cycleId'] as const),
    initialSeq: 0,
    allocation: 'CONTIGUOUS_PER_ENVELOPE_UNDER_LOCK',
    snapshot: 'HIGH_WATER_AT_JOURNAL_POSITION',
    replay: 'REPUBLISH_ORIGINAL_ENVELOPES_IN_ORDER',
    gapBeforeBusinessDedupe: true,
    resync: Object.freeze([
      'outside_retention', 'invalid_cursor', 'fence_changed', 'log_gap',
    ] as const satisfies readonly Extract<EventReplay, { event: 'resync' }>['reason'][]),
  } as const),
  recovery: Object.freeze([
    'VERIFY_SNAPSHOT_AND_JOURNAL_CHAIN', 'RESTORE_LOCAL_PROJECTION_TO_SNAPSHOT_POSITION',
    'REPLAY_LOCAL_MERGES_ONLY', 'REQUIRE_ONE_ORIGINAL_INTENT_PER_PENDING_EFFECT',
    'RECONCILE_PENDING_WITHOUT_RESEND', 'REPUBLISH_COMMITTED_GAPS',
  ] as const),
  replayExternalActions: false,
  overwriteWithEmptySnapshot: false,
  stopOn: Object.freeze([
    'LOCK_FAILURE', 'INVALID_SNAPSHOT', 'JOURNAL_GAP', 'CORRUPTION', 'DIGEST_MISMATCH',
    'BRANCH_CONFLICT', 'MISSING_PENDING_INTENT', 'AMBIGUOUS_PENDING_INTENT', 'RECEIPT_CONFLICT',
    'CAPACITY_EXHAUSTED', 'ORPHAN_EFFECT_UNKNOWN', 'PERSISTENCE_FAILURE',
  ] as const),
} as const)

type StoreTime = AutopilotState['cycle']['updatedAt']

export type StoreGuard = Readonly<{
  projectId: string
  cycleId: string
  revision: number
  ownerThreadId: string
  fence: number
}>

// 回执携带原意图的版本。归并事务另用最新快照的版本作并发检查。
type EffectIdentity = Pick<StoreGuard, 'revision' | 'ownerThreadId' | 'fence'>
  & Readonly<Pick<RuntimePendingEffect, 'effectId' | 'kind'>>
  & Readonly<{ clientRequestId: string }>

export type StoreIntent = EffectIdentity & Readonly<{
  type: 'INTENT'
  laneId: string | null
  placeholderDigest: string
  deadline: StoreTime
}>

export type StoreReceipt = EffectIdentity & Readonly<{
  type: 'RECEIPT'
  outcome: 'CONFIRMED' | 'FAILED' | 'UNCERTAIN'
  resultDigest: string | null
}>

// 同次选择沿用原决策号；校验计划匹配、两组边互斥且覆盖全部出边。相同键异节点或异选择即停止。
type BranchDecision = Readonly<{
  type: 'BRANCH'
  planDigest: string
  decisionId: string
  nodeId: string
  selectedEdges: readonly string[]
  skippedEdges: readonly string[]
}>

// 按原顺序改名即可提供给调度器；恢复不引入图模块，也不再求值。
type ChoiceProjection = typeof STORE_PROTOCOL.branch.projection
type RecoveredChoice = { readonly [K in keyof ChoiceProjection]: BranchDecision[ChoiceProjection[K]] }

type ApprovalRequest = Readonly<{ type: 'APPROVAL'; decision: 'PENDING'; binding: ApprovalBinding }>
// 终局即一次性消费回执，只引用原绑定。时间由存储端填写，审批版本不取自归并事务。
type ApprovalReceipt = Pick<ApprovalBinding, 'approvalId' | 'revision'> & Readonly<{
  type: 'APPROVAL'
  decision: keyof typeof STORE_PROTOCOL.approval.outcomes
  consumedAt: StoreTime
}>

// 资格绑定唯一原任务请求及其截止时间。存储端在首次提交时签发项目内唯一的引用。
export type StoreReconciliationClaim = Readonly<{
  type: 'RECONCILIATION_CLAIM'
  cycleId: string
  laneId: string
  attemptId: string
  deadline: StoreTime
  clientRequestId: string
  pageLimit: number
  claimRef: string
}>

type ClaimRequest = Omit<StoreReconciliationClaim, 'claimRef'> & Readonly<{ claimRef?: never }>
type ListReason = Exclude<Parameters<T3Bridge['t3_thread_list']>[0]['reason'], 'initialize'>
type ReadReason = Parameters<T3Bridge['t3_thread_read']>[0]['reason']

// 列表和读取使用同一连续页号。外层请求号始终指原任务，逐页 READ 另按动作号找已提交的意图。
export type StoreReconciliationPage = Omit<StoreReconciliationClaim, 'type'> & Readonly<{
  type: 'RECONCILIATION_PAGE'
  pageNumber: number
}> & (
  | Readonly<{ kind: 'LIST'; reason: ListReason }>
  | Readonly<{ kind: 'READ'; reason: ReadReason; readEffectId: string }>
)

// 只在完整结果归并后确认本页；未确认的核销不可退回，更不能据此推断远端未收到请求。
type PageMerged = Pick<StoreReconciliationPage, 'claimRef' | 'pageNumber'> & Readonly<{
  type: 'RECONCILIATION_PAGE_MERGED'
}>

// 三种裁决都保存未投影的采样。直接复用生命周期联合，使冲突必带原因和待核验历史。
export type StoreBudgetSample = Readonly<{
  type: 'BUDGET_SAMPLE'
  attemptId: string
  sessionRef: string
  sample: LifecycleBudgetInput['sample']
}> & LifecycleBudgetDecision

// 本地控制记录不占用 pendingEffects；只保留可安全重建投影的决策。
export type StoreLocalDecision =
  | BranchDecision
  | ApprovalRequest
  | ApprovalReceipt
  | StoreReconciliationClaim
  | StoreReconciliationPage
  | PageMerged
  | StoreBudgetSample
  | Readonly<{ type: 'PAUSE' | 'RESUME' }>
  | Readonly<{ type: 'CHECKPOINT'; attemptId: string; checkpointDigest: string }>
  | Readonly<{ type: 'TRANSITION'; phase: AutopilotState['phase'] }>
  | Readonly<{ type: 'TAKEOVER'; previousExecutorStopped: true; nextOwnerThreadId: string }>

// 只在原命令受理时登记，后续意图和回执不重新占用请求号。摘要覆盖目标、期望版本及规范化内容。
type StoreCommand = Readonly<{ clientRequestId: string; contentDigest: string }>
type StoreAcceptance = Readonly<{ actionId: string; cycleId: string; revision: number }>
type StoreEventDraft = {
  [K in EventType]: Omit<EventEnvelope<K>, 'eventId' | 'seq' | 'cycleId' | 'revision' | 'fence'>
}[EventType]

export type StoreJournalEntry = Readonly<{
  position: number
  // 日志条目标识与流序号独立；同一条目可对应零到多条已提交信封。
  eventId: string
  // 由存储按记录类别和稳定身份生成，调用方不能指定。
  dedupeKey: string
  previousDigest: string | null
  digest: string
  recordedAt: StoreTime
  guard: StoreGuard
  command: (StoreCommand & Readonly<{ accepted: StoreAcceptance }>) | null
  action: StoreIntent | StoreReceipt | StoreLocalDecision
  // 与动作同批刷盘，全部纳入摘要链。按提交后的周期版本和代号封装；空批次沿用上次高水位。
  events: readonly EventEnvelope[]
  highWaterSeq: number
}>

type StoreKey = Pick<StoreGuard, 'projectId' | 'cycleId'>

// 调用方不能签发审批消费回执或对账资格引用。审批事件由存储按实际终局生成。
type ApprovalCheck = Readonly<{ type: 'APPROVAL'; decision: 'APPROVE' | 'DENY' | 'RECHECK'; binding: ApprovalBinding }>
type StoreCommit = Readonly<{
  guard: StoreGuard
  command: StoreCommand | null
  action: Exclude<StoreJournalEntry['action'], ApprovalReceipt | StoreReconciliationClaim> | ApprovalCheck | ClaimRequest
  events: readonly Exclude<StoreEventDraft, { type: 'approval.requested' | 'approval.resolved' }>[]
}>

// seq 取 state.eventLog.journalPosition 所指条目的 highWaterSeq，初始为 0。附账和序号不写入受管快照。
type StoreSnapshot = Readonly<{
  state: AutopilotState
  seq: number
  pendingApprovals: readonly ApprovalBinding[]
}>

export type StoreResult =
  | Readonly<{ status: 'COMMITTED' | 'DUPLICATE'; state: AutopilotState; entry: StoreJournalEntry }>
  | Readonly<{
      status: 'REJECTED'
      reason: 'STALE_REVISION' | 'STALE_LEASE' | 'CIRCUIT_OPEN' | 'MISMATCH' | 'REQUEST_CONFLICT' | 'APPROVAL_CLOSED'
        | 'CLAIM_TAKEN' | 'PAGE_ALREADY_CHARGED' | 'RECONCILIATION_EXPIRED' | 'RECONCILIATION_EXHAUSTED'
        | 'RECONCILIATION_UNCERTAIN'
    }>
  | Readonly<{ status: 'STOPPED'; reason: (typeof STORE_PROTOCOL.stopOn)[number] }>

export type StoreRecovery =
  | (StoreSnapshot & Readonly<{
      status: 'RECOVERED'
      decisions: readonly StoreLocalDecision[]
      branchChoices: readonly RecoveredChoice[]
      // 完整日志中无该键才是未领取。已领取即保留至周期结束；达到页限、逾期或仍待归并均不能再发。
      reconciliationClaims: readonly (StoreReconciliationClaim & Readonly<{
        chargedPages: number
        pendingPage: StoreReconciliationPage | null
      }>)[]
      // 每个尝试与底层会话一项，previous 直接供下一次 assessBudget 使用。原始序列保留在 decisions。
      budgetHistory: readonly (Pick<StoreBudgetSample, 'attemptId' | 'sessionRef'> & Readonly<{
        previous: LifecycleBudgetHistory
      }>)[]
      // 逐项校验原意图唯一且与待确认项一致后才能建表。接管不改写原六元组、截止时间或占位摘要。
      pendingIntentsByEffectId: ReadonlyMap<string, StoreIntent>
      replayedLocalEntries: number
      externalActionsReplayed: 0
    }>)
  | Extract<StoreResult, { status: 'STOPPED' }>

export interface AutopilotStore {
  read(key: StoreKey): Promise<AutopilotState | null>
  readSnapshot(key: StoreKey): Promise<StoreSnapshot | null>
  /**
   * 项目锁内去重，同请求同摘要返回原条目，异摘要冲突。回执比较原六元组，guard 只校验本次写入。
   * 不确定回执只能等待核实，不能重发；相同终局不重复归并，矛盾终局冻结核验。
   * 分支选择提交成功后才可占位、调度；重复选择沿用已存结果。审批号不得重新绑定。
   * 审批锁内只消费待审项：到期（含等号）记过期，当前目标或绑定变化记失效；提交值不符拒绝。
   * 合法裁决与消费回执、对应事件一并提交。复核本身不得批准，已关闭项不能产生新裁决。
   *
   * 对账只引用原请求号，不重复登记命令。领取和扣页都在项目锁内核对周期、泳道、尝试与唯一原请求，
   * 要求当前时间严格早于原意图期限。总页限为正整数，按资格键只签发一次，同键再领拒绝。
   * 原因、租约、重启均不重置资格。每次扣页复核完整绑定，
   * 要求上页已完整归并且 pageNumber = chargedPages + 1（从 1 起）且不超过原页限。READ 还须核对
   * 本页唯一已提交的读取意图、线程、双游标及 pendingRead。仅首次 COMMITTED 的扣页可用于本次发送，
   * 重复、恢复均不授权；发送时仍复核期限和许可。完整页按项去重归并后记 PageMerged，读取同批推进双游标。
   * 缺页、结果不明、耗尽未完或到期（含等号）冻结该尝试，不补发。初始化列表不参与领取或核销。
   *
   * 预算按尝试和已绑定的底层会话查前史，锁内复核生命周期裁决与下一快照，同批追加原样采样和裁决。
   * 不以采样时间或公开字段去重。冲突保留整份可信值及原时间，最高风险取历史与本次较高者；
   * 待核验期间后续正常采样不解冻，达到 85 仍停旧，达到硬限即停，缺测或超硬限熔断。
   * 原样采样与历史只存本地，其他动作不得绕过裁决替换可信预算。
   */
  commit(entry: StoreCommit, next: AutopilotState): Promise<StoreResult>
  /**
   * 预检不授权发送。执行端在发出时与熔断提交串行化，复核持有者、有效期、代号和开路状态，
   * 一次性消费许可并登记在途；开路原子撤销未消费许可，只允许已绑定的保护操作及归并。网络期间不持锁。
   */
  checkBeforeEffect(guard: StoreGuard, intent: StoreIntent): Promise<'PRECHECKED' | 'BLOCKED'>
  /**
   * 同一读点先比对快照代号，换代即使序号相同也返回 fence_changed → fetch_snapshot。
   * 仅补发已提交的原信封。流越窗或无法补齐返回 resync；持久日志损坏或断链必须停止。
   */
  readEvents(
    cursor: StreamCursor, limit: number, highWaterSeq?: number,
  ): Promise<EventReplay | Extract<StoreResult, { status: 'STOPPED' }>>
  /** 按日志位置依次重建资格、连续扣页与归并、预算历史；重复签发、断页或历史矛盾按损坏停止。 */
  recover(key: StoreKey): Promise<StoreRecovery>
}
