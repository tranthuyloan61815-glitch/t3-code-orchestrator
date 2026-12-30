import type { AutopilotState, CyclePhase } from './runtime.ts';

type Attempt = AutopilotState['lanes'][number]['attempts'][number];
type Incident = Extract<AutopilotState, { phase: 'CIRCUIT_OPEN' }>['circuitBreaker'];

/** 同一审批号只绑定一次。revision 是审批版本，与事件信封中的周期版本无关。 */
export type ApprovalBinding = Readonly<{
  approvalId: string;
  nodeId: string;
  attemptId: string | null;
  actionDigest: string;
  scopeDigest: string;
  expiresAt: string;
  revision: number;
}>;

/** 对外投影只复制各类型显式列出的字段；不透传原始活动、请求或工具回执。 */
type EventPayloads = {
  'phase.changed': { from: CyclePhase; to: CyclePhase };
  'budget.sampled': Pick<Attempt['budget'], 'calls' | 'assistantTurns' | 'inputTokens' | 'stage' | 'measuredAt'>;
  'scope.reserved': { scopeDigest: string; pathCount: number };
  'dispatch.confirmed': { actionId: string; kind: 'DISPATCH' | 'FOLLOWUP' | 'RELAY' };
  'progress.updated': { completedSteps: number; totalSteps: number | null };
  'write.checked': { path: string; movedFrom?: string; added: number; removed: number; inScope: boolean };
  'approval.requested': ApprovalBinding;
  'approval.resolved': { approvalId: string; outcome: 'approved' | 'denied' | 'expired' | 'invalidated' };
  'test.completed': {
    testRef: string;
    passed: number;
    failed: number;
    skipped: number;
    /** null 表示缺测，空列表表示已核实没有未覆盖项。 */
    uncovered: readonly string[] | null;
    durationMs: number;
    evidenceDigest: string;
  };
  'handoff.recorded': {
    predecessorId: string | null;
    sectionsVerified: readonly [boolean, boolean, boolean, boolean, boolean];
    oldStopped: boolean;
    reportDigest: string;
  };
  'attempt.terminated': {
    outcome: 'retired' | 'cancelled' | 'failed' | 'handed_off';
    engineering: Attempt['evidence']['engineering'];
    sessionVerdict: Attempt['evidence']['sessionVerdict'];
  };
  'dispatch.blocked': { reason: Incident['reason'] };
  'circuit.opened': { incidentId: string; reason: Incident['reason']; manualResetRequired: true };
  'schedule.paused': { kind: 'watchdog' | 'trigger'; pausePending: boolean };
  'scheduling.changed': { state: 'pausing' | 'paused' | 'running'; inFlight: number };
  'action.settled': { actionId: string; status: 'completed' | 'rejected' | 'failed' };
};

export type EventType = keyof EventPayloads;

/** 仅进度渲染可合并；仍按序归并每条已提交事件。慢消费者不能丢失终态、审批或阻断。 */
export const EVENT_DELIVERY = Object.freeze({
  'phase.changed': 'lossless',
  'budget.sampled': 'lossless',
  'scope.reserved': 'lossless',
  'dispatch.confirmed': 'lossless',
  'progress.updated': 'coalesce-render',
  'write.checked': 'lossless',
  'approval.requested': 'lossless',
  'approval.resolved': 'lossless',
  'test.completed': 'lossless',
  'handoff.recorded': 'lossless',
  'attempt.terminated': 'lossless',
  'dispatch.blocked': 'lossless',
  'circuit.opened': 'lossless',
  'schedule.paused': 'lossless',
  'scheduling.changed': 'lossless',
  'action.settled': 'lossless',
} as const satisfies Record<EventType, 'lossless' | 'coalesce-render'>);

export const EVENT_TYPES = Object.freeze(Object.keys(EVENT_DELIVERY) as EventType[]);

/** 模拟周期所有事件均标为 mock。审批以载荷为准，可选外层标识若存在须与绑定一致。 */
export type EventEnvelope<K extends EventType = EventType> = {
  [T in K]: Readonly<{
    eventId: string;
    seq: number;
    cycleId: string;
    revision: number;
    fence: number;
    type: T;
    occurredAt: string;
    source: 'mock' | 'local' | 'mcp' | 'acp';
    correlationId: string;
    nodeId?: string;
    laneId?: string;
    attemptId?: string;
    payload: Readonly<EventPayloads[T]>;
  }>;
}[K];

type StreamScope = Readonly<{
  projectId: string;
  cycleId: string;
  fence: number;
  mode: 'mock' | 'real';
}>;

/**
 * 首次使用同一快照的 seq 和 fence；重连仅将序号更新为最后连续确认的 SSE 序号。
 * 两种请求均原样传入该快照的 fence，不能用服务端当前代号补齐或覆盖。
 */
export type StreamCursor = StreamScope & (
  | { readonly after: number; readonly 'Last-Event-ID'?: never }
  | { readonly after?: never; readonly 'Last-Event-ID': `${number}` }
);

type Resync = Readonly<{
  event: 'resync';
  reason: 'outside_retention' | 'invalid_cursor' | 'fence_changed' | 'log_gap';
  next: 'fetch_snapshot';
}>;

/** 空事件批次也能换代。先校验快照代号，再判断是否已追到高水位。 */
export const STREAM_CURSOR_POLICY = Object.freeze({
  initial: Object.freeze(['after', 'fence'] as const satisfies readonly (keyof StreamCursor)[]),
  reconnect: Object.freeze(['Last-Event-ID', 'fence'] as const satisfies readonly (keyof StreamCursor)[]),
  fenceSource: 'CLIENT_SNAPSHOT',
  compareBefore: 'SEQUENCE_AND_HIGH_WATER',
  fenceChanged: Object.freeze({ event: 'resync', reason: 'fence_changed', next: 'fetch_snapshot' } as const satisfies Resync),
} as const);

/** id 取 data.seq 的十进制值；心跳不推进游标，不证明业务健康。 */
export type SseFrame =
  | Readonly<{ event: 'event'; id: `${number}`; data: EventEnvelope }>
  | Readonly<{ event: 'heartbeat'; occurredAt: string }>
  | Resync;

/** 固定本轮补放上界；按序返回 (after, highWaterSeq] 内的连续页，nextAfter 不越过缺口。 */
export type EventReplay =
  | Readonly<{
      event: 'replay';
      events: readonly EventEnvelope[];
      highWaterSeq: number;
      nextAfter: number;
      hasMore: boolean;
    }>
  | Resync;

/** 验明周期、代号和来源后先查序号，再做业务去重。缺口从最后连续确认处补放。 */
export type EventDecision =
  | Readonly<{ kind: 'apply'; confirmedSeq: number }>
  | Readonly<{ kind: 'duplicate'; by: 'eventId' | 'seq' | 'correlationId'; confirmedSeq: number }>
  | Readonly<{ kind: 'reject'; reason: 'cycle' | 'fence' | 'source' | 'terminal' }>
  | Readonly<{ kind: 'replay'; after: number }>;

export interface EventConsumer {
  /**
   * 旧序号不推进；大于 confirmedSeq + 1 一律先补放，即使关联号已见。
   * 下一连续序号即使业务重复也推进一次；独立状态变化使用不同关联号。
   */
  accept(scope: StreamScope, confirmedSeq: number, event: EventEnvelope): EventDecision;
}

export interface EventBus {
  /** 日志事务提交后才能发布；中断从日志恢复，不重放外部动作。 */
  publishCommitted(projectId: string, event: EventEnvelope): Promise<void>;
  subscribe(scope: StreamScope, receive: (event: EventEnvelope) => void): () => void;
  replay(cursor: StreamCursor, limit: number, highWaterSeq?: number): Promise<EventReplay>;
  /**
   * 先订阅缓冲，再在同一读点核对代号、固定高水位并连续补齐，随后按序排空缓冲。
   * 首次、重连、每页补放及转实时均复核代号；换代即丢弃旧缓冲，发 fence_changed 并结束流。
   * 客户端重取快照；同代且已到高水位则直接续订。越窗或流缺口不可补时也须重取快照。
   */
  stream(cursor: StreamCursor): AsyncIterable<SseFrame>;
}
