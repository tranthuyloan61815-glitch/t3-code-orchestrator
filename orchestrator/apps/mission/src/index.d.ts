import type { ApprovalBinding, EventEnvelope, SseFrame } from '../../../spec/events.ts'
import type { MissionViewModel } from '../../../spec/view-models.ts'

export type Availability = { readonly enabled: true } | { readonly enabled: false; readonly reason: string }
export type BudgetMetric = 'calls' | 'assistantTurns' | 'inputTokens'
export type BudgetMeter = MissionViewModel['lanes'][number]['budget'][BudgetMetric]
export type MissionLane = MissionViewModel['lanes'][number]
export type RunLocation = NonNullable<MissionViewModel['selection']>
export type DrawerChange = NonNullable<MissionViewModel['drawer']>['changes'][number]
export type HandoffRecord = NonNullable<MissionViewModel['drawer']>['handoffs'][number]
export type DrawerTab = 'diff' | 'tests' | 'handoffs'

export type MeterView =
  | {
      readonly status: 'measured'
      readonly used: number
      readonly limit: number
      readonly percent: number
      readonly threshold: 0 | 70 | 75 | 85 | 100
      readonly label: '正常' | '提醒' | '冻结扩展' | '强制交接' | '硬停'
    }
  | {
      readonly status: 'unknown'
      readonly reason: string
      readonly percent: null
      readonly threshold: null
      readonly label: '未知'
    }

export interface HandoffChainResult {
  readonly records: readonly HandoffRecord[]
  readonly incomplete: boolean
}

export interface MissionConfirmState {
  readonly laneId: string
  readonly attemptId: string
  readonly revision: number
}

export interface MissionUiState {
  readonly tab: DrawerTab
  readonly page: number
  readonly pages: number
  readonly filteredCount: number
  readonly visible: readonly MissionLane[]
  readonly hidden: number
  readonly incomplete: boolean
  readonly sequences: readonly number[]
  readonly missing: boolean
  readonly help: boolean
  readonly diagnosis: boolean
  readonly confirm: MissionConfirmState | null
  readonly notice: string
  readonly demo: boolean
  readonly staleSince: string | null
  readonly resync: boolean
  readonly gap: number
  readonly fence: number | undefined
  readonly source: 'mock' | 'real'
}

export type MissionState = MissionViewModel & {
  readonly ui: MissionUiState
}

export interface MissionEvidenceFrame {
  readonly model: MissionViewModel
  readonly evidence: ReadonlyMap<string, NonNullable<MissionViewModel['drawer']>>
}

export type MissionAction =
  | { readonly type: 'density'; readonly value: 1 | 4 | 8 | 16 }
  | { readonly type: 'lock' }
  | { readonly type: 'blocked' }
  | { readonly type: 'group'; readonly id?: string | null }
  | { readonly type: 'page'; readonly value: number }
  | { readonly type: 'select'; readonly laneId: string }
  | { readonly type: 'move'; readonly delta: number }
  | { readonly type: 'tab'; readonly id: DrawerTab }
  | { readonly type: 'help' }
  | { readonly type: 'diagnosis' }
  | { readonly type: 'close' }
  | { readonly type: 'seek'; readonly seq: number }
  | { readonly type: 'follow' }
  | { readonly type: 'disconnect'; readonly since?: string }
  | { readonly type: 'reconnect'; readonly fence: number; readonly through: number }
  | { readonly type: 'frame'; readonly frame: SseFrame }
  | { readonly type: 'event'; readonly event: EventEnvelope }
  | { readonly type: 'snapshot'; readonly model: MissionViewModel; readonly fence: number }
  | { readonly type: 'tick' }
  | { readonly type: 'pause' }
  | { readonly type: 'resume' }
  | { readonly type: 'cancel'; readonly laneId: string; readonly attemptId: string }
  | { readonly type: 'approve'; readonly approvalId: string; readonly binding: ApprovalBinding }
  | { readonly type: 'reject'; readonly approvalId: string; readonly binding: ApprovalBinding }
  | { readonly type: 'rework'; readonly ownerNodeId: string; readonly attemptId: string }
  | { readonly type: 'reset' }
  | { readonly type: 'demoStep' }
  | { readonly type: 'demoCircuit' }

export interface MissionCommandIntent {
  readonly type: 'pause' | 'resume' | 'cancel' | 'approve' | 'reject' | 'rework' | 'reset'
  readonly cycleId: string
  readonly expectedRevision: number
  readonly reason?: 'manual'
  readonly laneId?: string
  readonly attemptId?: string | null
  readonly approvalId?: string
  readonly nodeId?: string
  readonly actionDigest?: string
  readonly scopeDigest?: string
  readonly approvalRevision?: number
  readonly decision?: 'approve' | 'deny'
  readonly ownerNodeId?: string
  readonly failedAssertion?: string
  readonly invalidatedEvidenceIds?: readonly string[]
}

export interface MissionStoreOptions {
  readonly now?: () => number
  readonly mode?: 'mock' | 'real'
  readonly fence?: number
  readonly demo?: boolean
  readonly limits?: Partial<Readonly<Record<BudgetMetric, number>>>
  readonly onCommand?: (intent: Readonly<MissionCommandIntent>) => void
}

export interface MissionStore {
  getState(): MissionState
  dispatch(action: MissionAction): Readonly<MissionCommandIntent> | undefined
  subscribe(listener: () => void): () => boolean
}

export declare const metrics: readonly BudgetMetric[]
export declare function block(reason: string): { readonly enabled: false; readonly reason: string }
export declare function unknown(reason: string): { readonly status: 'unknown'; readonly reason: string }
export declare function count(value: unknown): value is number
export declare function blocked(lane: MissionLane): boolean
export declare function terminal(lane: MissionLane): boolean
export declare function locationOf(item: RunLocation): RunLocation
export declare function freeze<T>(value: T): T
export declare function meterView(meter: BudgetMeter | null | undefined): MeterView
export declare function progressView(input: Pick<MissionLane, 'confirmedSteps' | 'totalSteps'>): number | null
export declare function relative(path: unknown): path is string
export declare function safeChanges(changes: readonly DrawerChange[]): DrawerChange[]
export declare function handoffChain(records: readonly HandoffRecord[]): HandoffChainResult
export declare function sameBinding(a: ApprovalBinding, b: ApprovalBinding): boolean
export declare function controls(
  model: MissionViewModel,
  now: number,
  reason: string,
  pending: ReadonlySet<string>,
): MissionViewModel
export declare function seed(model: MissionViewModel): MissionEvidenceFrame
export declare function applyEvent(
  frame: MissionEvidenceFrame,
  event: EventEnvelope,
  limits: Partial<Readonly<Record<BudgetMetric, number>>>,
): MissionEvidenceFrame
export declare function sortedLanes(model: MissionViewModel, order: readonly string[]): MissionLane[]
export declare function filteredLanes(model: MissionViewModel): MissionLane[]
export declare function createStore(initial?: MissionViewModel, options?: MissionStoreOptions): MissionStore
export declare function demoModel(now?: number): MissionViewModel
export declare function createDemoStore(options?: MissionStoreOptions): MissionStore
export declare function demoReceipt(frame: MissionEvidenceFrame, event: EventEnvelope): MissionEvidenceFrame
