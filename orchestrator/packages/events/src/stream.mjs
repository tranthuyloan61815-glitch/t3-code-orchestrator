import { validScope } from './consumer.mjs'
import { resync } from './envelope.mjs'

// 每个连接只缓存一页。通知可合并，事件不能合并；连接恢复拉取时从最后连续序号读日志。
export function openStream(cursor, { pageSize, heartbeatMs, replay, watch, changed }) {
  let stopped = false
  let dirty = false
  let announced = 0
  let resume
  let unsubscribe

  function close() {
    stopped = true
    unsubscribe?.()
    resume?.()
  }

  function wait() {
    return new Promise(resolve => {
      const timer = heartbeatMs && setTimeout(() => resume(), heartbeatMs)
      resume = () => {
        if (timer) clearTimeout(timer)
        resume = undefined
        resolve()
      }
    })
  }

  async function* read() {
    if (!validScope(cursor)) {
      yield resync('invalid_cursor')
      return
    }
    const { projectId, cycleId, fence, mode } = cursor
    const scope = { projectId, cycleId, fence, mode }
    let request = cursor
    let highWaterSeq
    unsubscribe = watch(log => {
      dirty = true
      announced = Math.max(announced, log.highWaterSeq)
      resume?.()
    })
    try {
      while (!stopped) {
        dirty = false
        const page = await replay(request, pageSize, highWaterSeq)
        if (stopped) return
        if (changed(scope) || page.event === 'resync') {
          close()
          yield changed(scope) ? resync('fence_changed') : page
          return
        }
        for (const event of page.events) {
          if (changed(scope)) {
            close()
            yield resync('fence_changed')
            return
          }
          yield Object.freeze({ event: 'event', id: String(event.seq), data: event })
        }
        request = { ...scope, after: page.nextAfter }
        highWaterSeq = page.hasMore ? page.highWaterSeq : undefined
        // 一轮结束后再核对一次读点；读期间收到的通知也须排空，随后才可等待。
        if (page.events.length || dirty) continue
        if (changed(scope) || announced > page.nextAfter) {
          close()
          yield resync(changed(scope) ? 'fence_changed' : 'log_gap')
          return
        }
        while (!dirty && !stopped) {
          await wait()
          if (!dirty && !stopped) yield { event: 'heartbeat', occurredAt: new Date().toISOString() }
        }
      }
    } finally {
      close()
    }
  }

  // 原生异步生成器的 return 会排在未完成的 next 之后，先唤醒空闲连接以便立即退订。
  const frames = read()
  return {
    [Symbol.asyncIterator]() { return this },
    next: () => frames.next(),
    return() {
      close()
      return frames.return()
    },
  }
}
