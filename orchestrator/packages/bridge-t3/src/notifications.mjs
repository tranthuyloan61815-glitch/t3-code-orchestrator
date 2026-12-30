import { binding, check, checkEcho, freeze, id, identity, key, matches, origin, pick, scopeKey, validTime } from './protocol.mjs'

const terminalTypes = ['completed', 'failed', 'cancelled']

// 通知只补原动作身份。当前租约、当前版本和通知载荷都不能取代唯一原意图。
export function createSubscription({ source, subscribe, control }, actions, trip) {
  const subscriptions = new Map()
  const correlations = new Map()
  const terminals = new Map()

  function normalize(scope, raw) {
    check(id(raw?.clientRequestId) && id(raw.correlationId) && validTime(raw.occurredAt)
      && id(raw.evidenceRef) && (raw.source === undefined || raw.source === source), 'EVIDENCE')
    const action = actions.get(key(scope.projectId, raw.clientRequestId)) ?? control.resolve?.(scope, raw)
    const r = action?.request
    check(r && r.projectId === scope.projectId && r.parentThreadId === scope.parentThreadId
      && r.clientRequestId === raw.clientRequestId, 'HISTORY')
    const base = { source, ...identity(r), ...pick(raw, ['correlationId', 'occurredAt', 'evidenceRef', 'type']) }
    checkEcho(raw, { ...origin(r), ...identity(r) })
    let event
    if (['SCHEDULE', 'PAUSE'].includes(r.effectKind)) {
      const scheduledTaskId = r.scheduledTaskId ?? action.value?.schedule?.scheduledTaskId
      check(raw.type === 'schedule' && id(scheduledTaskId) && raw.scheduledTaskId === scheduledTaskId, 'SCHEDULE')
      event = { ...base, scheduledTaskId }
    } else {
      const attempt = pick(r, ['laneId', 'attemptId'])
      checkEcho(raw, attempt)
      const task = binding(raw)
      if (r.effectKind === 'CANCEL') {
        check(raw.type === 'cancelled' && raw.taskId === r.taskId && raw.taskClientRequestId === r.taskClientRequestId, 'HISTORY')
        event = { ...base, ...attempt, ...task, taskClientRequestId: r.taskClientRequestId }
      } else {
        check(['DISPATCH', 'SEND'].includes(r.effectKind) && action.value
          && [...terminalTypes, 'budget', 'write', 'blocked'].includes(raw.type)
          && (id(task.taskId) || id(task.runId)), 'HISTORY')
        matches(task, action.value)
        event = { ...base, ...attempt, ...task }
      }
    }
    const correlation = key(scope.projectId, r.cycleId, raw.correlationId)
    const signature = key(r.actionId, r.clientRequestId, raw.type, event.taskId, event.runId, event.scheduledTaskId)
    check(!correlations.has(correlation) || correlations.get(correlation) === signature, 'HISTORY')
    if (correlations.has(correlation)) return
    if (terminalTypes.includes(event.type)) {
      const target = key(scope.projectId, r.cycleId, event.taskClientRequestId ?? r.clientRequestId)
      check(!terminals.has(target) || terminals.get(target) === event.type, 'HISTORY')
      if (terminals.has(target)) return
      terminals.set(target, event.type)
    }
    correlations.set(correlation, signature)
    return freeze(event)
  }

  return (input, receive) => {
    const scope = freeze(origin(input))
    check(id(scope.projectId) && id(scope.parentThreadId) && typeof receive === 'function', 'SCOPE')
    const name = scopeKey(scope)
    let sub = subscriptions.get(name)
    if (!sub) {
      sub = { listeners: new Set() }
      subscriptions.set(name, sub)
      sub.listeners.add(receive)
      try {
        sub.stop = subscribe(scope, raw => {
          if (subscriptions.get(name) !== sub) return
          try {
            const event = normalize(scope, freeze(structuredClone(raw)))
            if (event) for (const listener of sub.listeners) listener(event)
          } catch (error) {
            trip(scope, error.category === 'SCHEDULE' ? 'SCHEDULE' : 'HISTORY')
          }
        })
        check(typeof sub.stop === 'function')
      } catch {
        subscriptions.delete(name)
        trip(scope, 'TRANSPORT')
        return () => {}
      }
    } else {
      sub.listeners.add(receive)
    }
    return () => {
      if (!sub.listeners.delete(receive) || sub.listeners.size) return
      subscriptions.delete(name)
      try { sub.stop() } catch { trip(scope, 'TRANSPORT') }
    }
  }
}
