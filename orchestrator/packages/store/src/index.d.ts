import type { AutopilotStore, StoreGuard, STORE_PROTOCOL } from '../../../spec/store.ts'
import type { AutopilotState } from '../../../spec/runtime.ts'
import type { ApprovalBinding, EventEnvelope } from '../../../spec/events.ts'

export interface StoreOptions {
  readonly namespace?: (typeof STORE_PROTOCOL.namespaces)[number]
  readonly now?: () => string | number | Date
  readonly retention?: number
  readonly outgoingEdges?: Readonly<Record<string, readonly string[]>>
  readonly matchesApproval?: (binding: ApprovalBinding, state: AutopilotState) => boolean
  readonly publishCommitted?: (projectId: string, event: EventEnvelope) => void | Promise<void>
}

export interface InitializedStore extends AutopilotStore {
  /** 新建周期；已有快照不允许覆盖，读写失败时抛出带中文说明的异常。 */
  initialize(state: AutopilotState): Promise<AutopilotState>
}

/** 仅用于内存联调的空闲态起点；默认没有委派、日程及提交权限。 */
export function createInitialState(options?: {
  projectId?: string
  cycleId?: string
  ownerThreadId?: string
  planDigest?: string
  now?: number | string | Date
}): Extract<AutopilotState, { phase: 'IDLE' }>
export function createGuard(state: AutopilotState): StoreGuard
/** 默认使用模拟空间，事件来源为 mock。 */
export function createMemoryStore(options?: StoreOptions): InitializedStore
/** 每个项目根目录对应一个项目，默认使用受管空间。 */
export function createStore(options: StoreOptions & { readonly projectRoot: string }): InitializedStore
