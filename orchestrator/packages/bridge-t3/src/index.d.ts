import type { BridgeNotification, BridgeSource, T3Bridge, TaskBinding } from '../../../spec/bridge.ts'
import type { StoreReconciliationClaim, StoreReconciliationPage } from '../../../spec/store.ts'

type Source = Exclude<BridgeSource, 'mock'>
type Tool = Exclude<keyof T3Bridge, 'source' | 'subscribe'>
type Request<K extends Tool> = Parameters<T3Bridge[K]>[0]
type Value<K extends Tool> = Extract<Awaited<ReturnType<T3Bridge[K]>>, { ok: true }>['value']
type Scope = Parameters<T3Bridge['subscribe']>[0]
type Failure = Extract<Awaited<ReturnType<T3Bridge['delegate_task']>>, { ok: false }>['category']
type PageTool = 't3_thread_list' | 't3_thread_read'
type Complete = Extract<Value<'t3_thread_read'>, { state: 'complete' }>
type Pause = Extract<Request<'list_scheduled_tasks'>, { reason: 'verify_pause' }>['pause']
type Scheduled = Value<'list_scheduled_tasks'>['schedules'][number]
type Claim = StoreReconciliationClaim & {
  readonly chargedPages: number
  readonly pendingPage: StoreReconciliationPage | null
}

export type BridgeOperation<K extends Tool = Tool> = {
  [T in K]: Readonly<{ tool: T; request: Request<T> }>
}[K]

/** 由可信控制端在项目锁内读取，不能来自外部命令。各动作缺少相应证明即阻断。 */
export interface HandoffView {
  readonly allowed: boolean
  readonly open: boolean
  /** 原样包含所核准的正文、目标、授权、版本、许可和期限；读取还包含资格及双游标。 */
  readonly committedRequest?: Request<Tool>
  readonly unused?: boolean
  readonly protective?: boolean
  readonly budgetAllowed?: boolean
  readonly lease?: Readonly<{ ownerThreadId: string; fence: number; expiresAt: string }>
  readonly laneId?: string
  readonly attemptId?: string
  readonly dispatchBlocked?: boolean
  readonly turnId?: string
  readonly providerInstanceId?: string
  readonly requiredPermissions?: readonly string[]
  readonly task?: TaskBinding & Partial<Complete['thread']>
  readonly retired?: boolean
  readonly remainingWork?: boolean
  readonly localPermitRevoked?: boolean
  readonly claim?: Claim
  readonly positions?: Readonly<{ messages: number; activity: number }>
  readonly seenItems?: readonly (Complete['messages' | 'activity']['items'][number])[]
  readonly schedule?: Scheduled | null
  readonly pause?: Pause
}

export interface BridgeControl {
  /**
   * 同步、与熔断提交串行。先核准当前线程及动作，再调用一次检查；检查抛错即回滚。
   * 成功时在同一事务核销许可、登记在途，按原资格首次扣页，解锁后返回 IN_FLIGHT。
   * 发现及初始化只核准访问。已消费、已扣页、重放、重复保护动作均不能再次放行。
   */
  handoff(operation: BridgeOperation, check: (view: HandoffView) => true): 'IN_FLIGHT' | 'BLOCKED'
  /** 复核当前租约，归并条目并同批写入双游标和已归并页号。 */
  mergePage(page: { [K in PageTool]: BridgeOperation<K> & {
    readonly value: K extends 't3_thread_read' ? Complete : Value<K>
  } }[PageTool]): 'MERGED' | 'BLOCKED'
  /** 同一事务先禁派、冻结占位、撤销未消费许可，保留已提交的首因。 */
  trip(incident: Scope & Readonly<{ cycleId: string | null; category: Failure; manualResetRequired: true }>): void
  /** 仅用于重启后以关联号及实际目标反查唯一的原意图及回执。 */
  resolve?(scope: Scope, notification: unknown): {
    readonly request: Request<'delegate_task' | 't3_thread_send' | 'task_cancel' | 'schedule_task'>
    readonly value?: Value<'delegate_task' | 't3_thread_send' | 'task_cancel' | 'schedule_task'>
  } | undefined
}

export interface T3BridgeOptions<S extends Source> {
  readonly source: S
  readonly control: BridgeControl
  /** 注入已脱敏的工具端口。MCP 返回结构化结果，ACP 可直接返回值对象。 */
  call(tool: Tool, args: Readonly<Record<string, unknown>>, context: { readonly signal: AbortSignal }): Promise<unknown>
  /** 注入按项目和父线程划分的可信通知源。 */
  subscribe(scope: Scope, receive: (event: Partial<BridgeNotification<S>>) => void): () => void
  readonly now?: () => number
  readonly timeoutMs?: number
}

/** 同一控制实例在一次运行期间复用，重启后由持久控制端恢复既有绑定与占用。 */
export function createT3Bridge<S extends Source>(options: T3BridgeOptions<S>): T3Bridge<S>
