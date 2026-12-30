import { matchesMode } from './consumer.mjs'
import { createEventEnvelope, isCount, isPositive, resync } from './envelope.mjs'

export function cursorAfter(cursor) {
  const initial = Object.hasOwn(cursor, 'after')
  if (initial === Object.hasOwn(cursor, 'Last-Event-ID')) return null
  if (initial) return isCount(cursor.after) ? cursor.after : null
  const id = cursor['Last-Event-ID']
  if (typeof id !== 'string' || !/^(0|[1-9]\d*)$/.test(id)) return null
  return isCount(Number(id)) ? Number(id) : null
}

function page(events, highWaterSeq, nextAfter) {
  return Object.freeze({
    event: 'replay', events: Object.freeze(events), highWaterSeq, nextAfter,
    hasMore: nextAfter < highWaterSeq,
  })
}

export function replayLocal(log, cursor, limit, highWaterSeq = log.highWaterSeq) {
  const after = cursorAfter(cursor)
  if (after === null || !isPositive(limit) || !isCount(highWaterSeq)
    || after > highWaterSeq || highWaterSeq > log.highWaterSeq) return resync('invalid_cursor')
  if (after < log.floor) return resync('outside_retention')
  const events = []
  let next = after
  while (next < highWaterSeq && events.length < limit) {
    const event = log.events.get(++next)
    if (!event) return resync('log_gap')
    events.push(event)
  }
  return page(events, highWaterSeq, next)
}

// 日志适配器负责同一读点先比较代号，再查序号。绝不因持久层停止而退回内存日志。
export function projectPage(result, cursor, limit, highWaterSeq) {
  if (result.event === 'resync' && result.reason === 'fence_changed') return resync('fence_changed')
  const after = cursorAfter(cursor)
  if (after === null || !isPositive(limit)
    || (highWaterSeq !== undefined && (!isCount(highWaterSeq) || highWaterSeq < after))) {
    return resync('invalid_cursor')
  }
  if (result.event === 'resync') return resync(result.reason)
  if (result.event !== 'replay' || !isCount(result.highWaterSeq) || result.highWaterSeq < after
    || (highWaterSeq !== undefined && highWaterSeq !== result.highWaterSeq)
    || !Array.isArray(result.events) || result.events.length > limit) return resync('log_gap')

  const events = []
  let next = after
  for (const raw of result.events) {
    const event = createEventEnvelope(raw)
    if (event.seq !== ++next || event.cycleId !== cursor.cycleId || event.fence !== cursor.fence
      || !matchesMode(cursor.mode, event.source)) return resync('log_gap')
    events.push(event)
  }
  if (next !== result.nextAfter || next > result.highWaterSeq || result.hasMore !== (next < result.highWaterSeq)
    || (result.hasMore && next === after)) return resync('log_gap')
  return page(events, result.highWaterSeq, next)
}
