import { isCount, isId, isPositive } from './envelope.mjs'

export function validScope(scope) {
  return isId(scope?.projectId) && isId(scope.cycleId) && isCount(scope.fence)
    && (scope.mode === 'mock' || scope.mode === 'real')
}

export function matchesMode(mode, source) {
  return mode === 'mock' ? source === 'mock' : ['local', 'mcp', 'acp'].includes(source)
}

// 每个消费实例随快照创建；同一业务动作跨来源共享关联号，跨项目、代号不共享。
export function createEventConsumer() {
  const scopes = new Map()
  return {
    accept(scope, confirmedSeq, event) {
      if (!validScope(scope) || !isCount(confirmedSeq)) throw new TypeError('消费范围或确认序号无效')
      if (scope.cycleId !== event.cycleId) return { kind: 'reject', reason: 'cycle' }
      if (scope.fence !== event.fence) return { kind: 'reject', reason: 'fence' }
      if (!matchesMode(scope.mode, event.source)) return { kind: 'reject', reason: 'source' }
      if (!isPositive(event.seq)) throw new TypeError('事件序号无效')
      if (event.seq <= confirmedSeq) return { kind: 'duplicate', by: 'seq', confirmedSeq }
      if (event.seq !== confirmedSeq + 1) return { kind: 'replay', after: confirmedSeq }
      if (!isId(event.eventId) || !isId(event.correlationId)) throw new TypeError('缺少事件标识')

      const key = JSON.stringify([scope.projectId, scope.cycleId, scope.fence, scope.mode])
      if (!scopes.has(key)) scopes.set(key, { ids: new Set(), correlations: new Set(), done: false })
      const state = scopes.get(key)
      const by = state.ids.has(event.eventId) ? 'eventId'
        : state.correlations.has(event.correlationId) ? 'correlationId' : null
      if (!by && state.done) return { kind: 'reject', reason: 'terminal' }
      state.ids.add(event.eventId)
      state.correlations.add(event.correlationId)
      if (by) return { kind: 'duplicate', by, confirmedSeq: event.seq }

      // 熔断后仍会归并暂停和取消回执，不能把开路当成所有事件的结束。
      if (event.type === 'phase.changed' && event.payload.to === 'CYCLE_DONE') state.done = true
      return { kind: 'apply', confirmedSeq: event.seq }
    },
  }
}
