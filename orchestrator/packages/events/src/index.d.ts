import type { EventBus, EventConsumer, EventEnvelope, EventType, SseFrame, StreamCursor } from '../../../spec/events.ts'
import type { AutopilotStore } from '../../../spec/store.ts'

export { EVENT_DELIVERY, EVENT_TYPES, STREAM_CURSOR_POLICY } from '../../../spec/events.ts'
export type {
  ApprovalBinding, EventBus, EventConsumer, EventDecision, EventEnvelope, EventReplay, EventType, SseFrame, StreamCursor,
} from '../../../spec/events.ts'

export type StreamScope = Parameters<EventBus['subscribe']>[0]
export type EventBusOptions = Readonly<{
  /** 每周期的内存日志保留条数，默认 1024。 */
  retention?: number
  /** 每连接拉取页长，默认 64。 */
  pageSize?: number
  /** 空闲心跳间隔，默认 15000 毫秒，零表示关闭。 */
  heartbeatMs?: number
  /** 提供时只从这一已提交日志读点补放。 */
  store?: Pick<AutopilotStore, 'readEvents'>
}>

export interface LocalEventBus extends EventBus {
  /** 由提交方登记初始读点及无事件换代，不能直接传入客户端游标。 */
  setSnapshot(scope: StreamScope, seq: number): void
  stream(cursor: StreamCursor): AsyncIterableIterator<SseFrame>
}

export function createEventEnvelope<K extends EventType>(input: EventEnvelope<K>): EventEnvelope<K>
export function createEventConsumer(): EventConsumer
export function createEventBus(options?: EventBusOptions): LocalEventBus
export function formatSseFrame(frame: SseFrame): string
