import { isDeepStrictEqual } from 'node:util'
import { createEventEnvelope, isCount, isId, isPositive, resync } from './envelope.mjs'
import { validScope } from './consumer.mjs'
import { projectPage, replayLocal } from './replay.mjs'
import { openStream } from './stream.mjs'

export { EVENT_DELIVERY, EVENT_TYPES, STREAM_CURSOR_POLICY } from '../../../spec/events.ts'
export { createEventConsumer } from './consumer.mjs'
export { createEventEnvelope, formatSseFrame } from './envelope.mjs'

const keyOf = scope => JSON.stringify([scope.projectId, scope.cycleId])

export function createEventBus({ retention = 1024, pageSize = 64, heartbeatMs = 15000, store } = {}) {
  if (!isPositive(retention) || !isPositive(pageSize) || !isCount(heartbeatMs) || heartbeatMs > 2147483647
    || (store !== undefined && typeof store?.readEvents !== 'function')) {
    throw new TypeError('事件总线参数无效')
  }
  const logs = new Map()
  const listeners = new Map()

  function listen(key, receive) {
    if (!listeners.has(key)) listeners.set(key, new Set())
    const group = listeners.get(key)
    group.add(receive)
    return () => {
      if (group.delete(receive) && !group.size) listeners.delete(key)
    }
  }

  function notify(key, log, event) {
    if (!listeners.has(key)) return
    let failed = false
    for (const receive of [...listeners.get(key)]) {
      try {
        receive(log, event)
      } catch {
        failed = true
      }
    }
    if (failed) throw new Error('订阅处理失败，已提交事件可从日志补放')
  }

  function subscribe(scope, receive) {
    if (!validScope(scope) || typeof receive !== 'function') throw new TypeError('订阅参数无效')
    const { mode, fence } = scope
    const stop = listen(keyOf(scope), (log, event) => {
      if (log.fence > fence) stop()
      if (event && mode === log.mode && fence === log.fence) receive(event)
    })
    return stop
  }

  function getLog(scope, initialSeq) {
    const key = keyOf(scope)
    const current = logs.get(key)
    if (current) {
      if (current.mode !== scope.mode) throw new Error('周期来源模式不一致')
      if (scope.fence < current.fence) throw new Error('拒绝旧代号')
      if (scope.fence === current.fence) return current
      if (initialSeq < current.highWaterSeq) throw new Error('换代序号倒退')
    }
    const log = { mode: scope.mode, fence: scope.fence, highWaterSeq: initialSeq, floor: initialSeq, events: new Map() }
    logs.set(key, log)
    return log
  }

  // 由提交方在初始化及空批次换代时调用。客户端游标绝不建立或更新读点。
  function setSnapshot(scope, seq) {
    if (!validScope(scope) || !isCount(seq)) throw new TypeError('快照读点无效')
    const log = getLog(scope, seq)
    if (seq < log.highWaterSeq) throw new Error('快照序号倒退')
    log.highWaterSeq = seq
    notify(keyOf(scope), log)
  }

  async function publishCommitted(projectId, input) {
    if (!isId(projectId)) throw new TypeError('项目标识无效')
    const event = createEventEnvelope(input)
    const { cycleId, fence, seq } = event
    const scope = { projectId, cycleId, fence, mode: event.source === 'mock' ? 'mock' : 'real' }
    const key = keyOf(scope)
    const current = logs.get(key)
    // 空批次可沿用高水位，换代事件则必须占用新序号。检查通过前不能替换读点。
    if (current && fence > current.fence && seq <= current.highWaterSeq) throw new Error('换代事件序号倒退')
    const log = getLog(scope, current?.highWaterSeq ?? 0)
    if (seq <= log.floor) return
    const previous = log.events.get(seq)
    if (previous) {
      if (!isDeepStrictEqual(previous, event)) throw new Error('同一序号对应不同事件')
      return
    }
    log.highWaterSeq = Math.max(seq, log.highWaterSeq)
    const floor = log.highWaterSeq - retention
    if (floor === log.floor + 1) log.events.delete(floor)
    else if (floor > log.floor) {
      for (const number of log.events.keys()) if (number <= floor) log.events.delete(number)
    }
    log.floor = Math.max(floor, log.floor)
    log.events.set(seq, event)
    notify(key, log, event)
  }

  function changed(scope) {
    const log = logs.get(keyOf(scope))
    return log !== undefined && (store ? log.fence > scope.fence : log.fence !== scope.fence)
  }

  async function replay(cursor, limit, highWaterSeq) {
    if (!validScope(cursor)) return resync('invalid_cursor')
    const log = logs.get(keyOf(cursor))
    if (changed(cursor)) return resync('fence_changed')
    if (log && log.mode !== cursor.mode) return resync('invalid_cursor')
    if (!store) return log ? replayLocal(log, cursor, limit, highWaterSeq) : resync('invalid_cursor')

    const result = await store.readEvents(cursor, limit, highWaterSeq)
    if (result.status === 'STOPPED') throw new Error('存储已停止，不能继续补放')
    if (changed(cursor)) return resync('fence_changed')
    return projectPage(result, cursor, limit, highWaterSeq)
  }

  function stream(cursor) {
    return openStream(cursor, {
      pageSize, heartbeatMs, replay, changed,
      watch: wake => listen(keyOf(cursor), wake),
    })
  }

  return Object.freeze({ setSnapshot, publishCommitted, subscribe, replay, stream })
}
