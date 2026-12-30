import type { BridgeNotification } from '../../../spec/bridge.ts'
import type { LifecycleBudgetDecision } from '../../../spec/lifecycle.ts'
import type { AutopilotState } from '../../../spec/runtime.ts'

/** 接收图编译结果的 plan。控制节点本地推进，其他节点需由控制侧回传可信终态。 */
export interface SchedulerPlan {
  readonly version: {
    readonly blueprint: {
      readonly guardrails: { readonly maxParallelism: number }
      readonly nodes: readonly {
        readonly id: string
        readonly type: string
        readonly params?: object
      }[]
      readonly edges: readonly {
        readonly id: string
        readonly source: string
        readonly target: string
        readonly condition: { readonly op: 'always' | 'otherwise' | 'all' | 'any' }
      }[]
    }
  }
  readonly topologicalOrder: readonly string[]
  readonly slotsByNode: Readonly<Record<string, string>>
}

export type CircuitReason = Extract<AutopilotState, { phase: 'CIRCUIT_OPEN' }>['circuitBreaker']['reason']
export type BudgetAction = LifecycleBudgetDecision['action']
export type BranchChoice = Readonly<{
  nodeId: string
  selectedEdgeIds: readonly string[]
  skippedEdgeIds: readonly string[]
}>
export type SchedulerEvent =
  | Readonly<{ type: 'fault'; reason: CircuitReason }>
  | Readonly<{ ok: false; category: CircuitReason; retry: false }>
  | Readonly<{ type: 'budget'; action: BudgetAction }>
  | Readonly<{ type: 'choice'; choice: BranchChoice }>
  | Readonly<{ type: 'completed' | 'failed' | 'cancelled'; nodeId: string }>

export type NodeState = 'pending' | 'awaiting_choice' | 'ready' | 'running' |
  'succeeded' | 'failed' | 'cancelled' | 'blocked' | 'skipped'

export interface SchedulerSnapshot {
  readonly status: 'WAITING' | 'RUNNING' | 'COMPLETED' | 'BLOCKED' | 'BUDGET_BLOCKED' | 'CIRCUIT_OPEN'
  readonly capacity: number
  readonly budgetAction: BudgetAction
  readonly dispatchBlocked: boolean
  readonly circuitBreaker: Readonly<{
    open: boolean
    reason: CircuitReason | null
    manualResetRequired: boolean
  }>
  readonly states: Readonly<Record<string, NodeState>>
  readonly inFlight: readonly string[]
  readonly readyNodeIds: readonly string[]
  readonly skippedNodeIds: readonly string[]
  readonly awaitingChoice: readonly string[]
}

export type Dispatch = Readonly<{ nodeId: string; slotId: string | null }>
export interface Scheduler {
  /** 首次空批启动；此后按事件批次唤醒。返回的新增占位只发出一次，不代表外部发送许可。 */
  wake(events?: readonly SchedulerEvent[]): SchedulerSnapshot & { readonly dispatches: readonly Dispatch[] }
  /** 纯本地读，不推进任务、不触发桥接。 */
  snapshot(): SchedulerSnapshot
}

/** 每个实例只处理一个计划的一次运行，每节点最多一次派发；交接、重试和复位由控制侧负责。 */
export function createScheduler(plan: SchedulerPlan, options?: Readonly<{
  projectLimit?: number
  isolationLimit?: number
}>): Scheduler

type TaskNotice = Extract<BridgeNotification, { effectKind: 'DISPATCH' | 'SEND' | 'CANCEL' }>
type Bound<N extends TaskNotice> = N extends TaskNotice
  ? Readonly<{ nodeId: string } & {
      [K in Exclude<keyof N, 'type' | 'correlationId' | 'occurredAt' | 'evidenceRef'>]: NonNullable<N[K]>
    }>
  : never
export type TaskBinding = Bound<TaskNotice>

/**
 * 只传入已核验的终态、阻断或预算通知。预算附生命周期裁决；写入与日程由控制侧另行处理。
 * 绑定必须独立取自原意图和已确认目标，无法唯一核对时返回熔断事件。
 */
export function fromBridge(binding: TaskBinding, notice: TaskNotice,
  decision?: Pick<LifecycleBudgetDecision, 'action'>): SchedulerEvent
