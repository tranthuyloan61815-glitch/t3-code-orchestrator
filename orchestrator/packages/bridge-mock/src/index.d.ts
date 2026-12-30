import type { BridgeCapabilities, BridgeNotification, T3Bridge } from '../../../spec/bridge.ts'

type Bridge = T3Bridge<'mock'>
type Scope = Parameters<Bridge['subscribe']>[0]
type Tool = BridgeCapabilities['tools'][number]
type EffectTool = Exclude<Tool, 'orchestrator_capabilities' | 't3_thread_list' | 'list_scheduled_tasks'>
type Fault = 'HTTP_400' | 'HTTP_403' | 'TRANSPORT' | 'TIMEOUT' | 'DISPATCH' | 'CONTINUATION' | 'SCHEDULE'
type ReplyRecord = {
  [K in Tool]: { readonly kind: 'reply'; readonly tool: K; readonly reply: Awaited<ReturnType<Bridge[K]>> }
}[Tool]

export type MockRecord = { readonly at: string } & (
  | ReplyRecord
  | { readonly kind: 'notification' | 'lost'; readonly event: BridgeNotification<'mock'> }
  | { readonly kind: 'restart' }
)

export interface MockOptions {
  /** 固定初始时刻，须带时区；默认 2026-01-01T00:00:00.000Z。 */
  readonly startAt?: string
  readonly targets?: BridgeCapabilities['targets']
  readonly schedulePageSize?: number
  /** 接入控制侧时同步复核已提交意图、租约、预算与开路状态；仅显式通过才消费。 */
  readonly beforeSend?: <K extends EffectTool>(tool: K, request: Parameters<Bridge[K]>[0]) => boolean
}

export interface MockBridge extends T3Bridge<'mock'> {
  /** 相同工具按注入顺序消耗；重复受理不会再次触发故障。 */
  injectOnce(tool: Tool, fault: Fault): void
  injectOnce(tool: 'delegate_task' | 't3_thread_send', fault: 'yield'): void
  injectOnce(tool: 't3_thread_read', fault: 'gap' | 'truncated' | 'unknown_origin'): void
  injectOnce(tool: 'schedule_task', fault: 'pausePending'): void
  /** 依次传入任务号即可控制乱序。非终态通知只追加一条工具活动。 */
  complete(taskId: string, type?: 'completed' | 'failed' | 'cancelled' | 'budget' | 'write' | 'blocked',
    delivery?: 'once' | 'duplicate' | 'lost'): void
  /** 虚拟时间推进，跨过多个间隔时每个到期计划合并唤醒一次。 */
  advance(ms: number): string
  confirmPause(scheduledTaskId: string): void
  /** 模拟控制端重启：移除订阅，保留模拟远端任务、计划和已核销的资格。 */
  restart(): void
  /** 仅向独立查看者重放原顺序记录，不调用桥接工具，不投递给原订阅者。 */
  replay(scope: Scope, visit?: (record: MockRecord) => void): readonly MockRecord[]
}

export declare function createMockBridge(options?: MockOptions): MockBridge
export default createMockBridge
