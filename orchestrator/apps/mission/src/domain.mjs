// 同一份实现也能由本地文件页按顺序装入；入口取出接口后随即清理临时命名空间。
(() => {
  'use strict'
  const api = globalThis[Symbol.for('t3.mission.m15')] = {}
  const block = reason => ({ enabled: false, reason })
  const unknown = reason => ({ status: 'unknown', reason })
  const metrics = ['calls', 'assistantTurns', 'inputTokens']
  const levels = [[100, '硬停'], [85, '强制交接'], [75, '冻结扩展'], [70, '提醒'], [0, '正常']]
  const count = n => Number.isSafeInteger(n) && n >= 0
  const terminal = lane => lane.cancellation === 'confirmed' ||
    ['RETIRED', 'CANCELLED', 'FAILED', 'PASSED', 'COMPLETED', 'HANDED_OFF'].includes(lane.status.toUpperCase())
  const blocked = lane => !!lane.blockedReason || lane.cancellation === 'pending' ||
    ['BLOCKED', 'FAILED', 'WAITING_APPROVAL'].includes(lane.status.toUpperCase())
  const sameLane = (item, lane) => item.laneId === lane.laneId && (!item.nodeId || item.nodeId === lane.nodeId)
  const sameAttempt = (item, lane) => sameLane(item, lane) && (!item.attemptId || item.attemptId === lane.attemptId)
  const locationOf = ({cycleId, seq, nodeId, laneId, attemptId}) => ({cycleId, seq, nodeId, laneId, attemptId})
  function freeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      Object.freeze(value)
      Object.values(value).forEach(freeze)
    }
    return value
  }

  function meterView(meter) {
    if (meter?.status !== 'measured' || !count(meter.used) || !count(meter.limit) || !meter.limit) {
      return { ...unknown(meter?.reason || '未收到有效计量'), percent: null, threshold: null, label: '未知' }
    }
    const ratio = meter.used * 100 / meter.limit
    const [threshold, label] = levels.find(([value]) => ratio >= value)
    return { ...meter, percent: Math.floor(ratio), threshold, label }
  }

  function progressView({confirmedSteps, totalSteps}) {
    return count(confirmedSteps) && count(totalSteps) && totalSteps > 0 && confirmedSteps <= totalSteps
      ? Math.floor(confirmedSteps * 100 / totalSteps) : null
  }

  // 移动需要同时验证两端；越界时只保留计数，不暴露原路径或其他字段。
  function relative(path) {
    return typeof path === 'string' && path.length > 0 && !/[:\\\x00-\x1f%?#]/.test(path) &&
      path.split('/').every(part => part && part !== '.' && part !== '..' && !/[ .]$/.test(part))
  }
  function safeChanges(changes) {
    const visible = []
    for (const {path, movedFrom, added, removed, inScope} of changes) {
      if (inScope === true && relative(path) && (movedFrom === undefined || relative(movedFrom)) &&
          count(added) && count(removed)) {
        visible.push({path, ...(movedFrom === undefined ? {} : {movedFrom}), added, removed, inScope})
      }
    }
    return visible
  }

  function handoffChain(records) {
    const byId = new Map(records.map(item => [item.attemptId, item]))
    const result = [], seen = new Set()
    let incomplete = byId.size !== records.length
    for (const item of byId.values()) {
      const stack = [], visiting = new Set()
      let cursor = item
      while (cursor && !seen.has(cursor.attemptId)) {
        if (visiting.has(cursor.attemptId)) { incomplete = true; break }
        visiting.add(cursor.attemptId)
        stack.push(cursor)
        if (cursor.predecessorId === null) break
        cursor = byId.get(cursor.predecessorId)
        if (!cursor) incomplete = true
      }
      for (const step of stack.reverse()) {
        result.push(step)
        seen.add(step.attemptId)
      }
    }
    return { records: result, incomplete }
  }

  function drawerFor(model, lane) {
    const location = {cycleId: model.cycleId, seq: model.lastConfirmedSeq,
      laneId: lane.laneId, nodeId: lane.nodeId, attemptId: lane.attemptId}
    const base = model.drawer
    if (base && base.location.cycleId === model.cycleId && sameAttempt(base.location, lane) &&
        base.location.seq <= location.seq) return {...base, location}
    return {location, changes: [], tests: lane.tests, handoffs: []}
  }

  const bindingKeys = ['approvalId', 'nodeId', 'attemptId', 'actionDigest', 'scopeDigest', 'revision', 'expiresAt']
  const sameBinding = (a, b) => bindingKeys.every(key => a[key] === b[key])
  function cardStatus(card, model, now) {
    if (card.status !== 'pending') return card.status
    if (!Number.isFinite(Date.parse(card.expiresAt)) || Date.parse(card.expiresAt) <= now) return 'expired'
    if (card.attemptId !== null && !model.lanes.some(lane =>
      lane.nodeId === card.nodeId && lane.attemptId === card.attemptId && lane.cancellation === 'none')) return 'changed'
    return 'pending'
  }
  function controls(model, now, reason, pending) {
    const deny = reason || (model.circuit.open && '已熔断，禁止继续派发')
    const gate = (control, why) => why ? block(why) : control
    const lanes = model.lanes.map(lane => ({ ...lane,
      cancel: gate(lane.cancel, reason || (lane.cancellation !== 'none' || terminal(lane)) && '当前尝试不可重复取消')
    }))
    const approvals = model.approvals.map(card => {
      const status = cardStatus(card, model, now)
      const why = deny || (status !== 'pending' && '审批已失效') ||
        (pending.has('approval:' + card.approvalId) && '等待审批回执')
      return {...card, status, approve: gate(card.approve, why), reject: gate(card.reject, why)}
    })
    const work = model.rework
    const owners = work && lanes.filter(lane => lane.nodeId === work.ownerNodeId)
    const rework = work && {...work, request: gate(work.request, deny ||
      (model.dispatch !== 'running' && '派发已暂停') || (pending.has('rework') && '等待返工准入') ||
      (![1,2].includes(work.remainingRounds) && '返工轮次已耗尽') ||
      (owners.length !== 1 || owners[0].cancellation !== 'none' || terminal(owners[0])) && '原尝试不可返工')}
    return {...model, lanes, approvals, rework,
      pause: gate(model.pause, reason || (model.dispatch !== 'running' && '已请求暂停')),
      resume: gate(model.resume, deny || (model.dispatch !== 'paused' && '尚未暂停') ||
        (pending.has('resume') && '等待恢复回执')),
      resetToNewCycle: gate(model.resetToNewCycle, reason || (!model.circuit.open && '未熔断') ||
        (pending.has('reset') && '等待新周期'))}
  }

  function measuredBudget(sample, previous, limits) {
    return Object.fromEntries(metrics.map(key => {
      const reading = sample[key]
      const limit = limits[key] ?? previous[key]?.limit
      const value = count(reading) ? {status: 'measured', used: reading, limit} : reading
      return [key, meterView(value).status === 'measured' ? value : unknown(value?.reason || '缺少样本或上限')]
    }))
  }

  // 投影按泳道保留各自证据。事件只能补充事实，不能授予快照中没有的权限。
  function seed(model) {
    const evidence = new Map(model.lanes.map(lane => [lane.laneId, drawerFor(model, lane)]))
    return {model, evidence}
  }
  function applyEvent(frame, event, limits) {
    let {model, evidence} = frame
    const {type, payload: p, seq, revision} = event
    model = {...model, lastConfirmedSeq: seq, revision: Math.max(model.revision, revision)}
    const location = locationOf(event)
    const lane = model.lanes.find(item => sameAttempt(event, item))
    if (type === 'circuit.opened' && !model.circuit.open) {
      model.circuit = {open: true, reasonCode: p.reason}
      model.phase = 'CIRCUIT_OPEN'
      model.diagnosis = {firstFault: location, affectedLaneIds: lane ? [lane.laneId] : [],
        pendingActionIds: [], repairEvidence: []}
    }
    if (type === 'phase.changed' && !model.circuit.open) {
      model.phase = p.to
      if (p.to === 'CIRCUIT_OPEN') model.circuit = {open: true, reasonCode: '待核实'}
    }
    if (type === 'scheduling.changed') model.dispatch = p.state
    if (type === 'approval.resolved' || type === 'approval.requested') {
      model.approvals = model.approvals.map(card => {
        if (card.approvalId !== p.approvalId || card.status !== 'pending') return card
        if (type === 'approval.requested') return sameBinding(card, p) ? card : {...card, status:'changed'}
        const status = p.outcome === 'expired' ? 'expired' : p.outcome === 'invalidated' ? 'changed' : 'consumed'
        return {...card, status}
      })
    }
    if (!lane || terminal(lane)) return {model, evidence}
    const patch = {}
    let drawer = evidence.get(lane.laneId)
    const updateDrawer = change => {
      evidence = new Map(evidence)
      evidence.set(lane.laneId, {...drawer, ...change, location: {...drawer.location, seq}})
    }
    switch (type) {
      case 'budget.sampled': patch.budget = measuredBudget(p, lane.budget, limits); break
      case 'progress.updated':
        patch.confirmedSteps = p.completedSteps
        patch.totalSteps = p.totalSteps
        break
      case 'dispatch.blocked': patch.blockedReason = String(p.reason); break
      case 'write.checked':
        updateDrawer({changes:[...drawer.changes, p]})
        break
      case 'test.completed':
        patch.tests = [...(drawer.tests ?? []), p]
        updateDrawer({tests:patch.tests})
        break
      case 'handoff.recorded':
        updateDrawer({handoffs: [...drawer.handoffs.filter(item => item.attemptId !== lane.attemptId),
          {attemptId:lane.attemptId, predecessorId:p.predecessorId, verifiedSections:p.sectionsVerified,
            stopReceipt:p.oldStopped ? 'confirmed' : 'pending', outcome:'pending'}]})
        break
      case 'attempt.terminated':
        if (!event.attemptId) break
        patch.status = p.outcome.toUpperCase()
        patch.cancel = block('尝试已终止')
        if (p.outcome === 'cancelled') {
          patch.cancellation = 'confirmed'
          patch.scopeFrozen = false
          patch.blockedReason = '已取消，待复核下游'
        }
        model.inFlightLaneIds = model.inFlightLaneIds.filter(id => id !== lane.laneId)
        updateDrawer({handoffs:drawer.handoffs.map(item => item.attemptId !== lane.attemptId ? item :
          {...item, outcome:p.outcome === 'failed' ? 'failed' : 'retired'})})
        break
    }
    if (Object.keys(patch).length) model.lanes = model.lanes.map(item => item === lane ? {...lane, ...patch} : item)
    return {model, evidence}
  }

  function sortedLanes(model, order) {
    const ranks = new Map(order.map((id, i) => [id, i]))
    const priority = lane => blocked(lane) ? 0 : terminal(lane) ? 2 : 1
    return [...model.lanes].sort((a,b) => model.orderLocked
      ? (ranks.get(a.laneId) ?? Infinity) - (ranks.get(b.laneId) ?? Infinity)
      : priority(a) - priority(b))
  }
  function filteredLanes(model) {
    const group = model.selectedGroupId
    const members = new Set(model.frozen.blueprint.nodes.filter(node => node.groupId === group).map(node => node.id))
    return model.lanes.filter(lane => (!model.blockedOnly || blocked(lane)) && (!group || members.has(lane.nodeId)))
  }

  Object.assign(api, {block, unknown, metrics, count, blocked, terminal, locationOf, freeze, meterView,
    progressView, relative, safeChanges, handoffChain, sameBinding, controls, seed, applyEvent,
    sortedLanes, filteredLanes})
})()
