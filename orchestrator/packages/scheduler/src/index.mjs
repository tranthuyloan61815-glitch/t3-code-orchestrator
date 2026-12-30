const controls = new Set(['Trigger', 'FanOut', 'Join'])
const outcomes = new Map([['completed', 'succeeded'], ['failed', 'failed'], ['cancelled', 'cancelled']])
const faults = new Set([
  'HTTP_403', 'HTTP_400', 'TRANSPORT', 'DISPATCH', 'CONTINUATION', 'POLICY', 'LOCAL_BLOCK',
  'SCOPE', 'HISTORY', 'ROUTE', 'EVIDENCE', 'TIMEOUT', 'STATE', 'FIX_LIMIT', 'GATE',
  'AUTHORIZATION', 'SCHEDULE',
])
const budgetOrder = [
  'CONTINUE', 'CHECKPOINT', 'CLOSE_ONLY', 'FREEZE_FOR_REVIEW', 'LOCAL_STOP',
  'STOP_AND_RELAY', 'STOP', 'FREEZE_AND_TRIP', 'VIOLATION_AND_TRIP',
]
const validId = id => typeof id === 'string' && id.trim().length > 0

// 绑定由控制侧从唯一已提交意图及已核验的目标还原，不能从本次通知反推。
const bindingKeys = [
  'source', 'cycleId', 'actionId', 'effectKind', 'clientRequestId', 'revision', 'holderId', 'fence',
  'laneId', 'attemptId', 'taskId', 'childThreadId', 'runId', 'sessionRef',
]

export function fromBridge(binding, notice, decision) {
  const invalid = { type: 'fault', reason: 'EVIDENCE' }
  if (!validId(binding?.nodeId) || !validId(notice?.correlationId) || !validId(notice.evidenceRef) ||
      !['mock', 'mcp', 'acp'].includes(notice.source) || !['DISPATCH', 'SEND', 'CANCEL'].includes(notice.effectKind)) {
    return invalid
  }
  for (const key of bindingKeys) {
    const value = binding[key]
    if (notice[key] !== value) return invalid
    if (key === 'revision' || key === 'fence') {
      if (!Number.isSafeInteger(value) || value < 0) return invalid
    } else if (!validId(value)) return invalid
  }
  if (notice.effectKind === 'CANCEL' && (notice.type !== 'cancelled' ||
      !validId(binding.taskClientRequestId) || binding.taskClientRequestId !== notice.taskClientRequestId)) {
    return invalid
  }
  if (outcomes.has(notice.type)) return { type: notice.type, nodeId: binding.nodeId }
  if (notice.type === 'budget' && decision) return { type: 'budget', action: decision.action }
  if (notice.type === 'blocked') return { type: 'fault', reason: 'LOCAL_BLOCK' }
  return invalid
}

function limit(value) {
  if (!Number.isInteger(value) || value < 1 || value > 16) {
    throw new RangeError('并发上限必须是 1 至 16 的整数')
  }
  return value
}

// 只保留调度投影；不持有调用方可变的蓝图、谓词或任务正文。
function indexPlan(plan) {
  const doc = plan?.version?.blueprint
  const order = plan?.topologicalOrder
  if (!Array.isArray(doc?.nodes) || !Array.isArray(doc.edges) || !Array.isArray(order) ||
      !order.length || order.length !== doc.nodes.length) {
    throw new TypeError('缺少完整蓝图或拓扑顺序')
  }
  const ceiling = limit(doc.guardrails?.maxParallelism)
  const definitions = new Map(doc.nodes.map(node => [node.id, node]))
  const nodes = new Map()
  const slots = new Set()
  for (const id of order) {
    const node = definitions.get(id)
    if (!validId(id) || !validId(node?.type) || nodes.has(id)) throw new TypeError('拓扑节点缺失或重复')
    const slot = Object.hasOwn(plan.slotsByNode ?? {}, id) ? plan.slotsByNode[id] : null
    if (node.type === 'Worker' && (!validId(slot) || slots.has(slot))) {
      throw new TypeError('工程槽缺失或重复')
    }
    if (node.type !== 'Worker' && slot !== null) throw new TypeError('非工程节点不能映射工程槽')
    if (slot !== null) slots.add(slot)
    nodes.set(id, {
      id, type: node.type, slot, rank: nodes.size, inputs: [], outputs: [],
      state: 'pending', choice: null, exclusive: node.params?.exclusive === true || node.type === 'Commit',
    })
  }
  const edgeIds = new Set()
  for (const edge of doc.edges) {
    const from = nodes.get(edge.source)
    const to = nodes.get(edge.target)
    const op = edge.condition?.op
    if (!from || !to || from.rank >= to.rank || !validId(edge.id) || edgeIds.has(edge.id) ||
        !['always', 'otherwise', 'all', 'any'].includes(op)) throw new TypeError('边、条件或拓扑顺序无效')
    edgeIds.add(edge.id)
    const link = { id: edge.id, from, op }
    from.outputs.push(link)
    to.inputs.push(link)
  }

  // 每条分流出边产生独立的范围，内层任务同时消耗所有外层配额。
  for (const node of nodes.values()) {
    const params = definitions.get(node.id).params
    const parents = node.inputs.map(edge => {
      const scope = edge.scope
      if (node.type !== 'Join') return scope
      if (!scope || scope.fan.id !== params?.fanOutId || scope.fan.join !== node.id ||
          params.waitFor !== 'all-selected') throw new TypeError('汇合与分流不匹配')
      return scope.outer
    })
    node.scope = parents[0]
    if (parents.some(scope => scope !== node.scope) ||
        (node.type === 'Join' && !parents.length) || (node.scope && !node.outputs.length)) {
      throw new TypeError('分支越过配对汇合或提前相交')
    }
    if (node.type === 'FanOut') {
      node.limit = limit(params?.limit)
      node.join = params.joinId
      if (node.limit > ceiling || !node.outputs.length || nodes.get(node.join)?.type !== 'Join') {
        throw new TypeError('分流上限或配对汇合无效')
      }
    }
    for (const edge of node.outputs) {
      edge.scope = node.type === 'FanOut' ? { fan: node, outer: node.scope } : node.scope
    }
    const fallback = node.outputs.filter(edge => edge.op === 'otherwise')
    const always = node.outputs.filter(edge => edge.op === 'always')
    if (fallback.length > 1 || (node.type !== 'FanOut' && always.length > 1)) {
      throw new TypeError('出边选择存在歧义')
    }
    if (fallback.length + always.length === node.outputs.length) {
      node.choice = new Set((always.length ? always : fallback).map(edge => edge.id))
    }
  }
  return { ceiling, nodes }
}

// 条件由图模块求值并经存储确认。只校验出边划分，重复决策不能改变既有路径。
function acceptChoice(node, choice) {
  const yes = choice?.selectedEdgeIds
  const no = choice?.skippedEdgeIds
  if (!node || !Array.isArray(yes) || !Array.isArray(no) || !yes.length ||
      yes.length + no.length !== node.outputs.length || new Set([...yes, ...no]).size !== node.outputs.length ||
      (node.type !== 'FanOut' && yes.length > 1)) return false
  const selected = new Set(yes)
  const skipped = new Set(no)
  for (const { id, op } of node.outputs) {
    if (!selected.has(id) && !skipped.has(id)) return false
    if (op === 'always' && skipped.has(id)) return false
    if (op === 'otherwise' && selected.has(id) && yes.length > 1) return false
    if (node.choice && node.choice.has(id) !== selected.has(id)) return false
  }
  node.choice = selected
  return true
}

// 一次拓扑遍历即可传播整条跳过链；失败和取消永远不是“未选”。
function advance(nodes) {
  for (const node of nodes.values()) {
    if (node.state === 'awaiting_choice' && node.choice) node.state = 'succeeded'
    if (node.state !== 'pending') continue
    let live = 0
    let waiting = false
    let blocked = false
    for (const { from, id } of node.inputs) {
      if (from.state === 'skipped' || (from.state === 'succeeded' && !from.choice.has(id))) continue
      live++
      if (['failed', 'cancelled', 'blocked'].includes(from.state)) blocked = true
      else if (from.state !== 'succeeded') waiting = true
    }
    if (blocked) node.state = 'blocked'
    else if (node.inputs.length && !live) node.state = 'skipped'
    else if (!waiting) {
      node.state = controls.has(node.type) ? (node.choice ? 'succeeded' : 'awaiting_choice') : 'ready'
    }
  }
}

function issue(nodes, active, capacity) {
  const dispatches = []
  const used = new Map()
  function charge(node) {
    for (let scope = node.scope; scope; scope = scope.outer) {
      used.set(scope.fan, (used.get(scope.fan) ?? 0) + 1)
    }
  }
  for (const node of active) {
    if (node.exclusive) return dispatches
    charge(node)
  }
  candidates: for (const node of nodes.values()) {
    if (active.size >= capacity) break
    if (node.state !== 'ready') continue
    if (node.exclusive && active.size) break
    for (let scope = node.scope; scope; scope = scope.outer) {
      if (used.get(scope.fan) >= scope.fan.limit) continue candidates
    }
    // 返回前即占位，桥接尚未确认也不能被下一次唤醒重复领取。
    node.state = 'running'
    active.add(node)
    charge(node)
    dispatches.push({ nodeId: node.id, slotId: node.slot })
    if (node.exclusive) break
  }
  return dispatches
}

export function createScheduler(plan, options = {}) {
  const { nodes, ceiling } = indexPlan(plan)
  const capacity = Math.min(ceiling, limit(options.projectLimit ?? ceiling), limit(options.isolationLimit ?? ceiling))
  const active = new Set()
  let reason = null
  let budgetAction = 'CONTINUE'
  let failed = false

  function trip(cause) {
    reason ??= faults.has(cause) ? cause : 'STATE'
  }

  function blocked() {
    return reason !== null || failed || !['CONTINUE', 'CHECKPOINT'].includes(budgetAction)
  }

  function snapshot() {
    const all = [...nodes.values()]
    const ids = state => all.filter(node => node.state === state).map(node => node.id)
    const complete = all.every(node => node.state === 'succeeded' || node.state === 'skipped')
    const status = reason ? 'CIRCUIT_OPEN' : failed ? 'BLOCKED' : blocked() ? 'BUDGET_BLOCKED'
      : complete ? 'COMPLETED' : active.size ? 'RUNNING' : 'WAITING'
    return {
      status, capacity, budgetAction, dispatchBlocked: blocked() || complete,
      circuitBreaker: { open: reason !== null, reason, manualResetRequired: reason !== null },
      states: Object.fromEntries(all.map(node => [node.id, node.state])),
      inFlight: ids('running'), readyNodeIds: ids('ready'),
      skippedNodeIds: ids('skipped'), awaitingChoice: ids('awaiting_choice'),
    }
  }

  function terminal(event) {
    const node = nodes.get(event.nodeId)
    const outcome = outcomes.get(event.type)
    if (node?.outcome === outcome) return
    if (!active.delete(node)) return trip('STATE')
    node.outcome = outcome
    node.state = outcome === 'succeeded' && !node.choice ? 'awaiting_choice' : outcome
    if (outcome !== 'succeeded') failed = true
  }

  function wake(events = []) {
    if (!Array.isArray(events)) throw new TypeError('唤醒参数必须为事件数组')
    // 一个批次只在最后分配一次容量，不能在先到的完成与后到的熔断之间抢派。
    const budgets = []
    const results = []
    for (const event of events) {
      if (event?.ok === false) trip(event.category)
      else if (event?.type === 'fault') trip(event.reason)
      else if (event?.type === 'budget') budgets.push(event)
      else if (event?.type === 'choice' || outcomes.has(event?.type)) results.push(event)
      else trip('STATE')
    }
    for (const { action } of budgets) {
      const rank = budgetOrder.indexOf(action)
      if (rank < 0 || action === 'FREEZE_AND_TRIP') trip('EVIDENCE')
      if (action === 'VIOLATION_AND_TRIP') trip('POLICY')
      if (rank > budgetOrder.indexOf(budgetAction)) budgetAction = action
    }
    for (const event of results) {
      if (event.type === 'choice') {
        if (!acceptChoice(nodes.get(event.choice?.nodeId), event.choice)) trip('ROUTE')
      } else terminal(event)
    }
    // 熔断后只归并在途回执，不允许互斥终态中的首条成功触发自动汇合。
    if (!reason) advance(nodes)
    const dispatches = blocked() ? [] : issue(nodes, active, capacity)
    return { ...snapshot(), dispatches }
  }
  return Object.freeze({ wake, snapshot })
}
