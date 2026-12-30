import type { BlueprintNode } from './blueprint.ts';
import type { AutopilotState, RuntimePendingEffect } from './runtime.ts';

/** 适配器内部端口；模拟回执只供模拟周期使用，不能作为真实执行证据。 */
export type BridgeSource = 'mock' | 'mcp' | 'acp';

export const BRIDGE_TOOLS = Object.freeze([
  'orchestrator_capabilities', 'delegate_task', 't3_thread_list', 't3_thread_read',
  't3_thread_send', 'task_cancel', 'schedule_task', 'list_scheduled_tasks',
] as const);

export const WATCHDOG_INTERVAL_MS = Object.freeze({ default: 900000, minimum: 60000 } as const);

/**
 * ALLOWED 只表示许可可用。执行端在不可撤回的发送交接点原子复核、消费并登记在途，
 * 与项目熔断提交串行定序；不得提前消费后排队。实际外部调用和等待都在项目锁外。
 * 开路先提交则同一事务撤销全部未用许可，即使代号未变也须拒绝；反序只核验或保护在途动作。
 * 开路后仅限白名单，暂停、取消和有送达效果的核验须另签单次保护许可。
 * 保护动作只针对既有绑定；即使未确认也不能重发、解冻占位或覆盖先提交的首因。
 */
export const BRIDGE_EXECUTION = Object.freeze({
  order: 'SERIALIZE_TRIP_AND_CONSUMPTION_PER_PROJECT',
  tripAt: 'CIRCUIT_OPEN_COMMIT',
  firstCause: 'FIRST_COMMIT_WINS',
  unusedOnTrip: 'REVOKE_IN_SAME_COMMIT',
  consumeAt: 'EXECUTOR_SEND_HANDOFF',
  consumeOnce: true,
  recheck: Object.freeze([
    'COMMITTED_INTENT', 'UNUSED_PERMIT', 'TARGET_BINDING', 'OWNER', 'LEASE_NOT_EXPIRED',
    'FENCE', 'DEADLINE', 'BUDGET', 'CIRCUIT',
  ] as const),
  consumed: 'IN_FLIGHT',
  networkUnderProjectLock: false,
  openAllowlist: Object.freeze({
    PAUSE: 'BOUND_SCHEDULE',
    CANCEL: 'BOUND_IN_FLIGHT_TASK',
    VERIFY: 'BOUND_ATTEMPT_OR_SCHEDULE',
    MERGE: 'MATCHED_IN_FLIGHT_OR_PROTECTIVE_RECEIPT',
  } as const),
  protectionPermit: 'NEW_SINGLE_USE_FOR_BOUND_TARGET',
  unconfirmed: 'KEEP_FROZEN',
} as const);

/**
 * 鉴权后先查项目内已受理请求，再对新命令检查版本。规范内容含操作、目标、参数及期望版本；
 * 对象键排序，保留数组顺序和字段缺省语义。摘要和原受理结果随首次受理原子持久化。
 * 记录键按有序元组比较。桥接身份只从唯一原意图还原，不能用归并时的版本或租约代填。
 * 命中回执键先比对终局再去重；受理或待确认不能吞掉后续终局，矛盾结果不得覆盖旧值。
 */
export const BRIDGE_IDENTITY = Object.freeze({
  requestKey: Object.freeze(['projectId', 'clientRequestId'] as const),
  canonicalContent: Object.freeze(['method', 'resolvedPath', 'query', 'body', 'expectedRevision'] as const),
  persistOnAccept: Object.freeze(['canonicalDigest', 'originalAcceptance'] as const),
  sameContent: 'REUSE_ORIGINAL_ACCEPTANCE',
  differentContent: 409,
  recordKey: Object.freeze([
    'cycleId', 'recordType', 'effectId', 'kind', 'clientRequestId', 'revision', 'ownerThreadId', 'fence',
  ] as const),
  recordTypes: Object.freeze(['INTENT', 'RECEIPT'] as const),
  toIntent: Object.freeze({
    actionId: 'effectId', effectKind: 'kind', clientRequestId: 'clientRequestId',
    revision: 'revision', holderId: 'ownerThreadId', fence: 'fence',
  } as const),
  currentRevisionAndLease: 'MERGE_COMMIT_CHECK_ONLY',
  sameTerminal: 'MERGE_ONCE',
  conflictingTerminal: 'FREEZE_AND_VERIFY',
  uncertain: 'FREEZE_WITHOUT_RESEND',
} as const);

/** 初始化只列目录；异常列表和读取共用一次领取的资格，换原因、翻页、重启均不重置。 */
export const BRIDGE_RECONCILIATION = Object.freeze({
  healthyRemotePolls: 0,
  healthyWatchdogRemoteCalls: 0,
  listReasons: Object.freeze(['initialize', 'restart', 'orphan_intent', 'missing_callback'] as const),
  readReasons: Object.freeze(['restart', 'orphan_intent', 'missing_callback', 'verify_terminal'] as const),
  claimKey: Object.freeze(['cycleId', 'laneId', 'attemptId', 'deadline'] as const),
  claim: 'ATOMIC_ONCE_BEFORE_FIRST_PAGE',
  deadline: 'ORIGINAL_INTENT_DEADLINE',
  pageBudget: 'SHARED_LIST_AND_READ',
  chargePage: 'ATOMIC_BEFORE_EACH_REQUEST',
  beforeRead: Object.freeze(['CURRENT_LEASE', 'BOUND_ATTEMPT', 'COMMITTED_READ_INTENT'] as const),
  advanceBothCursors: 'AFTER_COMPLETE_PAGE_MERGED_BY_ITEM_ID',
  gapOrTimeoutOrAmbiguity: 'FREEZE_WITHOUT_REDISPATCH',
} as const);

type Tool = (typeof BRIDGE_TOOLS)[number];
type Origin = { readonly projectId: string; readonly parentThreadId: string };
type Target<P extends 'general' | 'pirten-autopilot-v1'> =
  Pick<BlueprintNode<'Worker', P>, 'providerInstanceId' | 'model' | 'options'>;

/** 目录只用于比对；路由、计量及回调的实际可用性均需另证。 */
export interface BridgeCapabilities {
  readonly revision: number;
  readonly tools: readonly Tool[];
  readonly targets: readonly {
    readonly providerInstanceId: string;
    readonly model: string;
    readonly options: Readonly<Record<string, readonly (string | boolean)[]>>;
  }[];
  readonly permissionCeiling: readonly string[];
  readonly crossProvider: boolean;
  readonly completionNotifications: boolean;
  readonly routeEvidence: boolean;
  readonly meteringEvidence: boolean;
}

/** 适配器按原意图补齐回执身份；effectKind 与计划自身的 kind 独立。 */
type EffectKind = RuntimePendingEffect['kind'];
type ActionIdentity<K extends EffectKind> = {
  readonly cycleId: string;
  readonly actionId: string;
  readonly effectKind: K;
  readonly clientRequestId: string;
  readonly revision: number;
  readonly holderId: string;
  readonly fence: number;
};

/** 许可须绑定已落盘意图和目标；引用本身不证明许可仍有效或已消费。 */
type Intent<K extends EffectKind> = Origin & ActionIdentity<K> & {
  readonly permitRef: string;
  readonly authorizationRef: string;
  readonly deadline: string;
};

type Attempt = {
  readonly laneId: string;
  readonly attemptId: string;
};

/** 未见的标识保持空值。仅凭相同线程号不能认定会话连续。 */
export interface TaskBinding {
  readonly clientRequestId: string;
  readonly taskId: string | null;
  readonly childThreadId: string | null;
  readonly runId: string | null;
  readonly sessionRef: string | null;
}

/** next 是适配器归一化后的控制信号；交还时结束本轮派发。 */
type DispatchReceipt = TaskBinding & { readonly next: 'continue' | 'yield' };
type Failure = Extract<AutopilotState, { phase: 'CIRCUIT_OPEN' }>['circuitBreaker']['reason'];

type Reply<S extends BridgeSource, T, Identity = unknown> = Promise<{ readonly source: S } & Identity & (
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly category: Failure; readonly retry: false }
)>;

/** limit 限单页条数；pageLimit 限整轮总页数。请求前原子扣页，pageNumber 从 1 开始。 */
type PageRequest = Origin & {
  readonly cycleId: string;
  readonly deadline: string;
  readonly limit: number;
  readonly pageLimit: number;
  readonly pageNumber: number;
};

type ListReason = (typeof BRIDGE_RECONCILIATION.listReasons)[number];
type ReadReason = (typeof BRIDGE_RECONCILIATION.readReasons)[number];

/**
 * claimRef 指向按原截止时间原子占用的附账记录，绑定原请求号、尝试和总页限。
 * 同键只允许首次领取者发起请求；逐页复核绑定和期限，原子核销下一页号，禁止并发复用。
 * 缺页、耗尽未完、逾期或找不到唯一原请求即冻结，不补派。初始化列表不能领取或重置资格。
 */
type ClaimedPage<R extends ReadReason> = PageRequest & Attempt & {
  readonly reason: R;
  readonly clientRequestId: string;
  readonly claimRef: string;
};

type ThreadListRequest =
  | (PageRequest & { readonly reason: 'initialize' })
  | ClaimedPage<Exclude<ListReason, 'initialize'>>;

/** 外层请求号定位原任务；每页另登记 READ 意图，绑定同一项目、资格、线程、双游标和原期限。 */
type ThreadReadRequest = ClaimedPage<ReadReason> & {
  readonly threadId: string;
  readonly pendingRead: true;
  readonly readIntent: Intent<'READ'>;
  readonly messages: Position;
  readonly activity: Position;
};

type ThreadSummary = TaskBinding & Origin & {
  readonly writable: boolean;
  readonly pendingRequestIds: readonly string[];
  readonly status: 'queued' | 'running' | 'completed' | 'cancelled' | 'failed' | 'unknown';
};

/** 首次位置为 -1；完整页按 itemId 归并后才能提交两条游标。 */
type Position = { readonly afterPosition: number };
type ItemPage<K extends string> = {
  readonly items: readonly {
    readonly itemId: string;
    readonly runId: string;
    readonly messageId: string | null;
    readonly kind: K;
    readonly evidenceRef: string;
  }[];
  readonly nextPosition: number;
  readonly hasMore: boolean;
};

type ReadPage = {
  readonly state: 'complete';
  readonly thread: ThreadSummary;
  readonly messages: ItemPage<'human' | 'agent' | 'assistant' | 'system'>;
  readonly activity: ItemPage<'tool' | 'delivery' | 'terminal'>;
} | {
  readonly state: 'blocked';
  readonly reason: 'truncated' | 'gap' | 'unknown_origin';
};

type Continuation = Intent<'SEND'> & Attempt & {
  readonly threadId: string;
  readonly sessionRef: string;
  readonly previousRunId: string;
  readonly previousTaskId: string;
  readonly mode: 'auto';
  readonly freshContext: false;
  readonly reason: 'retest' | 'correction';
  readonly message: string;
  readonly completed: true;
  readonly writable: true;
  readonly retired: false;
  readonly pendingTasks: 0;
};

/** 业务计划必须确认时区；看门狗以原线程排队唤醒，健康时不做远端读取。 */
type Schedule = {
  readonly kind: 'trigger';
  readonly blueprintId: string;
  readonly blueprintRevision: number;
  readonly timeZone: string;
  readonly timing: Extract<BlueprintNode<'Trigger'>['params'], { type: 'interval' | 'fixed_time' | 'once' }>;
} | {
  readonly kind: 'watchdog';
  readonly intervalMs: number;
  readonly bindToCurrentThread: true;
  readonly freshSession: false;
  readonly sendMode: 'queue';
};

type ScheduleRequest =
  | (Intent<'SCHEDULE'> & Schedule & { readonly enabled: true })
  | (Intent<'PAUSE'> & {
      readonly kind: Schedule['kind'];
      readonly scheduledTaskId: string;
      readonly enabled: false;
      readonly dispatchBlocked: true;
    });

type ScheduleRecord = Schedule & {
  readonly scheduledTaskId: string;
  readonly threadId: string;
  readonly enabled: boolean;
  readonly nextRunAt: string | null;
};

type ScheduleReceipt<K extends ScheduleRequest['effectKind']> = K extends 'SCHEDULE'
  ? { readonly state: 'registered'; readonly schedule: ScheduleRecord }
  : { readonly state: 'paused' | 'pausePending'; readonly scheduledTaskId: string };

/** 只传入经核准的提示正文；工程任务锁定目标和隔离方式，禁止降级。 */
type Delegation = Intent<'DISPATCH'> & Attempt & {
  readonly task: string;
  readonly mode: 'async';
  readonly isolation: BlueprintNode['isolation'];
  readonly reservationRef: string;
} & (
  | {
      readonly profile: 'pirten-autopilot-v1';
      readonly role: 'implementation';
      readonly target: Target<'pirten-autopilot-v1'>;
      readonly pirtenGuard: { readonly mode: 'enforce' };
    }
  | {
      readonly profile: 'general';
      readonly role: 'design' | 'implementation' | 'review';
      readonly target: Target<'general'>;
      readonly pirtenGuard: { readonly mode: 'non-pirten' };
    }
);

/** 通知尚未归并。以关联号和实际目标定位唯一原意图，缺失、歧义或互斥终局均冻结核验。 */
export type BridgeNotification<S extends BridgeSource = BridgeSource> = {
  readonly source: S;
  readonly correlationId: string;
  readonly occurredAt: string;
  readonly evidenceRef: string;
} & (
  | (ActionIdentity<'DISPATCH' | 'SEND'> & Attempt & TaskBinding & {
      readonly type: 'completed' | 'failed' | 'cancelled' | 'budget' | 'write' | 'blocked';
    })
  | (ActionIdentity<'CANCEL'> & Attempt & Omit<TaskBinding, 'clientRequestId'> & {
      readonly type: 'cancelled';
      readonly taskId: string;
      /** 当前 clientRequestId 属于取消意图，目标任务的原请求号另存。 */
      readonly taskClientRequestId: string;
    })
  | (ActionIdentity<'SCHEDULE' | 'PAUSE'> & { readonly type: 'schedule'; readonly scheduledTaskId: string })
);

export interface T3Bridge<S extends BridgeSource = BridgeSource> {
  readonly source: S;

  /** 每个获准委派的线程首次派发前查一次，只有出错或用户改选提供商才重新发现。 */
  orchestrator_capabilities(request: Origin & {
    readonly reason: 'initial' | 'error' | 'user_changed_provider';
  }): Reply<S, BridgeCapabilities>;

  delegate_task(request: Delegation): Reply<S, DispatchReceipt, ActionIdentity<'DISPATCH'>>;
  subscribe(scope: Origin, receive: (event: BridgeNotification<S>) => void): () => void;

  t3_thread_list(request: ThreadListRequest & {
    readonly includeChildren: true;
    readonly cursor: string | null;
  }): Reply<S, { readonly threads: readonly ThreadSummary[]; readonly nextCursor: string | null }>;

  /** 读取可能产生送达效果。核验当前租约和已提交的逐页意图后才能消费许可，阻塞页不动任一游标。 */
  t3_thread_read(request: ThreadReadRequest): Reply<S, ReadPage, ActionIdentity<'READ'>>;

  t3_thread_send(request: Continuation): Reply<S, DispatchReceipt & {
    readonly delivery: 'started' | 'queued' | 'unknown';
    readonly continuity: 'verified' | 'mismatch' | 'unknown';
  }, ActionIdentity<'SEND'>>;

  /** 只取消当前绑定一次；取消受理不释放占位，须另核可信终态。 */
  task_cancel(request: Intent<'CANCEL'> & Attempt & {
    readonly taskId: string;
    readonly taskClientRequestId: string;
    readonly localPermitRevoked: true;
  }): Reply<S, { readonly taskId: string; readonly status: 'cancelPending' }, ActionIdentity<'CANCEL'>>;

  /** 暂停只认原计划号；pausePending 不是确认，开路后仍可核验并归并暂停结果。 */
  schedule_task<K extends ScheduleRequest['effectKind']>(
    request: ScheduleRequest & { readonly effectKind: K }
  ): Reply<S, ScheduleReceipt<K>, ActionIdentity<K>>;

  /** 启动时核对唯一看门狗；开路后仅核验已绑定的暂停意图和原计划号。 */
  list_scheduled_tasks(request: Origin & { readonly cursor: string | null } & (
    | { readonly reason: 'initialize' }
    | { readonly reason: 'verify_pause'; readonly scheduledTaskId: string; readonly pause: ActionIdentity<'PAUSE'> }
  )): Reply<S, { readonly schedules: readonly ScheduleRecord[]; readonly nextCursor: string | null }>;
}
