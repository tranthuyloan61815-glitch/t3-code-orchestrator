import { createHash } from 'node:crypto'

const fields = Object.freeze({ status: 'string', passed: 'boolean', approved: 'boolean', findingCount: 'number' })
const bypass = Object.freeze({ HumanApproval: 'approval-bypass', Reviewer: 'review-bypass', Gate: 'gate-bypass' })
const effects = new Set(['Commit', 'Notifier', 'Script', 'MCP'])
const own = (obj, key) => obj != null && Object.hasOwn(obj, key)
const get = (obj, key) => own(obj, key) ? obj[key] : undefined
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0
const byId = (a, b) => compare(a.id, b.id)
const issue = (code, message, at = {}) => ({ code, severity: 'error', message, ...at })
const blocked = (...diagnostics) => ({ status: 'blocked', diagnostics })

// 按 M00 的脱敏投影读取 { id, revision, blueprint }，版本和绑定摘要由调用方提供。
function project(version) {
  const doc = version?.blueprint
  return Array.isArray(doc?.nodes) && Array.isArray(doc?.edges) ? doc : null
}

function globalLimit(doc) {
  return doc.guardrails?.maxParallelism
}

function index(items, kind, errors) {
  const map = new Map()
  for (const item of items.toSorted(byId)) {
    if (map.has(item.id)) {
      errors.push(issue('duplicate-' + kind, '标识重复', { [kind + 'Id']: item.id }))
    } else map.set(item.id, item)
  }
  return map
}

function connect(doc, errors) {
  const nodes = index(doc.nodes, 'node', errors)
  const edges = index(doc.edges, 'edge', errors)
  const groups = index(doc.canvas?.groups ?? [], 'group', errors)
  const incoming = new Map()
  const outgoing = new Map()
  for (const id of nodes.keys()) {
    incoming.set(id, [])
    outgoing.set(id, [])
  }
  for (const edge of edges.values()) {
    const { id: edgeId, source, target } = edge
    if (!nodes.has(source) || !nodes.has(target)) {
      errors.push(issue('missing-endpoint', '边的端点不存在', { edgeId, relatedIds: [source, target] }))
      continue
    }
    if (source === target) errors.push(issue('self-loop', '节点不能连接自身', { edgeId, nodeId: source }))
    outgoing.get(source).push(edge)
    incoming.get(target).push(edge)
  }
  return { nodes, edges, groups, incoming, outgoing }
}

// 每次从零入度集合中选最小标识，避免编辑顺序或操作系统区域设置改变计划。
function topology({ nodes, incoming, outgoing }, errors) {
  const degree = new Map()
  const ready = []
  const triggers = []
  for (const [id, node] of nodes) {
    const count = incoming.get(id).length
    degree.set(id, count)
    if (!count) ready.push(id)
    if (node.type === 'Trigger') {
      triggers.push(id)
      if (count) errors.push(issue('trigger-incoming', '入口不能有入边', { nodeId: id }))
    }
  }
  if (triggers.length !== 1) errors.push(issue('trigger-count', '必须有且仅有一个入口', { relatedIds: triggers }))
  const reachable = new Set(triggers)
  for (const id of reachable) {
    for (const edge of outgoing.get(id)) reachable.add(edge.target)
  }
  for (const id of nodes.keys()) {
    if (!reachable.has(id)) errors.push(issue('unreachable', '入口无法到达该节点', { nodeId: id }))
  }
  const order = []
  while (ready.length) {
    const id = ready.shift()
    order.push(id)
    for (const { target } of outgoing.get(id)) {
      const remaining = degree.get(target) - 1
      degree.set(target, remaining)
      if (!remaining) {
        const pos = ready.findIndex(other => compare(target, other) < 0)
        ready.splice(pos === -1 ? ready.length : pos, 0, target)
      }
    }
  }
  if (order.length !== nodes.size) {
    const relatedIds = [...nodes.keys()].filter(id => degree.get(id) > 0)
    errors.push(issue('cycle', '存在环，无法完成拓扑排序', { relatedIds }))
  }
  return order
}

function verifyNodes(doc, graph, context, errors) {
  const { nodes, groups, outgoing } = graph
  const ceiling = globalLimit(doc)
  if (!Number.isSafeInteger(ceiling) || ceiling < 1) {
    errors.push(issue('fanout-limit', '全局并发上限无效'))
  }
  for (const [nodeId, node] of nodes) {
    const { type, params, groupId } = node
    const ports = get(context.portsByNode, nodeId)
    if (!ports) errors.push(issue('unknown-port', '缺少节点端口定义', { nodeId }))
    if (groupId != null && !groups.has(groupId)) {
      errors.push(issue('unknown-group', '节点所属分组不存在', { nodeId, groupId }))
    }
    if (effects.has(type) && !context.allowedEffects.includes(type)) {
      errors.push(issue('unsupported-effect', '当前能力不允许此副作用', { nodeId }))
    }
    const verifyRef = (ref, path) => {
      if (!context.references.some(item => item.id === ref?.id && item.version === ref?.version)) {
        errors.push(issue('unknown-reference', '未登记该引用或版本', { nodeId, path }))
      }
    }
    for (const [key, value] of Object.entries(params)) {
      if (key.endsWith('Ref')) verifyRef(value, 'params.' + key)
      if (key === 'testRefs' || key === 'checks') {
        value.forEach((item, i) => verifyRef(item, 'params.' + key + '.' + i))
      }
    }
    if (node.presetRef) verifyRef(node.presetRef, 'presetRef')
    for (const arg of Object.values(params.arguments ?? {})) {
      if (arg && typeof arg === 'object' && !own(doc.variables, arg.variable)) {
        errors.push(issue('unknown-variable', '参数引用了未声明的变量', { nodeId, path: 'params.arguments' }))
      }
    }
    if (type === 'FanOut' || type === 'Join') {
      const fan = type === 'FanOut'
      const pairId = fan ? params.joinId : params.fanOutId
      const pair = nodes.get(pairId)
      if (pair?.type !== (fan ? 'Join' : 'FanOut') ||
          (fan ? pair.params.fanOutId : pair.params.joinId) !== nodeId) {
        errors.push(issue('unpaired-fanout', '分流和汇合必须成对互指', { nodeId, relatedIds: [pairId] }))
      }
      if (fan && (!Number.isSafeInteger(params.limit) || params.limit < 1 || params.limit > ceiling)) {
        errors.push(issue('fanout-limit', '分流并发上限必须为正且不超过全局上限', { nodeId }))
      }
      if (!fan && params.waitFor !== 'all-selected') {
        errors.push(issue('invalid-nesting', '汇合必须等待全部已选分支', { nodeId }))
      }
    }
    const defaults = []
    for (const edge of outgoing.get(nodeId)) {
      const target = get(context.portsByNode, edge.target)
      if (!ports?.outputs.includes(edge.sourceHandle) || !target?.inputs.includes(edge.targetHandle)) {
        errors.push(issue('unknown-port', '端口不存在或方向错误', { nodeId, edgeId: edge.id }))
      }
      if (edge.condition?.op === 'otherwise') defaults.push(edge.id)
    }
    if (defaults.length > 1) errors.push(issue('duplicate-otherwise', '同一节点只能有一条兜底边', { nodeId, relatedIds: defaults }))
  }
}

// 分流出边各自入栈，只有匹配的汇合能弹栈。共享同一父栈表示来自同一层的同一分支。
function traceLayers({ nodes, incoming, outgoing }, order, errors) {
  const edges = new Map()
  const layers = new Map()
  for (const nodeId of order) {
    const node = nodes.get(nodeId)
    const paths = incoming.get(nodeId).map(({ id }) => {
      const layer = edges.get(id)
      if (node.type !== 'Join') return layer
      if (layer?.fanId !== node.params.fanOutId) {
        errors.push(issue('invalid-nesting', '汇合没有关闭最内层分流', { nodeId, edgeId: id }))
        errors.push(issue('branch-escape', '存在绕过配对分流的入边', { nodeId, edgeId: id }))
      }
      return layer?.parent
    })
    const layer = paths[0]
    layers.set(nodeId, layer)
    if (paths.some(path => path !== layer)) {
      errors.push(issue('branch-escape', '不同分支不能在配对汇合前相交', { nodeId }))
    }
    const next = outgoing.get(nodeId)
    if (!next.length && (layer || node.type === 'FanOut')) {
      errors.push(issue('branch-escape', '分支未经过配对汇合就已结束', { nodeId }))
    }
    for (const edge of next) {
      edges.set(edge.id, node.type === 'FanOut' ? { fanId: nodeId, branch: edge, parent: layer } : layer)
    }
  }
  return { layers, edges }
}

function operand(ref, literal, env) {
  const { doc, context, required, input, report } = env
  let type, value
  if (literal && ['boolean', 'number', 'string'].includes(typeof ref)) {
    type = typeof ref
    value = ref
  } else if (own(ref, 'variable') && !own(ref, 'nodeId') && !own(ref, 'field')) {
    const spec = get(doc.variables, ref.variable)
    if (!spec) return report('unknown-variable', '条件引用了未声明的变量')
    type = spec.type
    if (input) value = own(input.variables, ref.variable) ? input.variables[ref.variable] : spec.default
  } else if (own(ref, 'nodeId') && own(ref, 'field') && !own(ref, 'variable')) {
    const { nodeId, field } = ref
    if (required && !required.has(nodeId)) return report('invalid-predecessor', '输出必须来自必经前驱')
    type = get(fields, field)
    if (!type || (context && !get(context.portsByNode, nodeId)?.fields.includes(field))) {
      return report('unknown-output', '前驱未声明此白名单输出')
    }
    if (input) value = get(get(input.completedPredecessors, nodeId), field)
  } else return report('type-mismatch', '操作数必须是变量、前驱输出或右侧标量')
  if (input && value === undefined) return report('missing-value', '条件所需的值缺失')
  if ((input && typeof value !== type) || (typeof value === 'number' && !Number.isFinite(value))) {
    return report('type-mismatch', '操作数不符合声明的标量类型')
  }
  return { type, value }
}

const comparisons = Object.freeze({
  eq: (a, b) => a === b, ne: (a, b) => a !== b,
  gt: (a, b) => a > b, gte: (a, b) => a >= b,
  lt: (a, b) => a < b, lte: (a, b) => a <= b,
})

// 静态检查与首次求值共用同一套操作数规则。先检查所有谓词，避免短路掩盖缺测。
function evaluate(edge, env, errors) {
  const at = { edgeId: edge.id, nodeId: edge.source }
  const report = (code, message) => { errors.push(issue(code, message, at)) }
  const { op, tests } = edge.condition ?? {}
  if (op === 'always' || op === 'otherwise') {
    if (tests !== undefined) report('type-mismatch', '无条件边与兜底边不能带谓词')
    return op === 'always'
  }
  if (!['all', 'any'].includes(op) || !Array.isArray(tests) || !tests.length || tests.length > 32) {
    return report('type-mismatch', '条件只允许全部或任一匹配，谓词数量为一至三十二')
  }
  const matches = tests.map(test => {
    const left = operand(test?.left, false, { ...env, report })
    const right = operand(test?.right, true, { ...env, report })
    if (!left || !right) return false
    const compareValues = get(comparisons, test.op)
    if (!compareValues || left.type !== right.type ||
        (!['eq', 'ne'].includes(test.op) && left.type !== 'number')) {
      return report('type-mismatch', '比较要求类型相同，大小比较只允许数字')
    }
    return env.input && compareValues(left.value, right.value)
  })
  return op === 'all' ? matches.every(Boolean) : matches.some(Boolean)
}

function upstream(nodeId, incoming) {
  const seen = new Set(incoming.get(nodeId).map(edge => edge.source))
  for (const id of seen) {
    for (const { source } of incoming.get(id)) seen.add(source)
  }
  return seen
}

function checkPaths(doc, graph, context, order, errors) {
  const { nodes, incoming, outgoing } = graph
  const managed = doc.guardrails?.profile === 'pirten-autopilot-v1'
  const requiredIds = new Set(context.requiredNodeIds)
  const hasGate = [...nodes.values()].some(n => n.type === 'Gate')
  for (const id of requiredIds) {
    if (!nodes.has(id)) errors.push(issue('unknown-reference', '缺少策略要求的节点', { nodeId: id }))
  }
  // 交集保留每条入路都经过的节点；工程闭环与门禁按类别跟踪，允许互斥路径各有实现。
  const paths = new Map()
  for (const nodeId of order) {
    const node = nodes.get(nodeId)
    const { type, params } = node
    const before = incoming.get(nodeId).map(e => paths.get(e.source))
    const required = new Set(before[0]?.ids)
    for (const path of before.slice(1)) {
      for (const id of required) if (!path.ids.has(id)) required.delete(id)
    }
    const worker = type === 'Worker' || (before.length > 0 && before.every(path => path.worker))
    const gated = type === 'Gate' || (type !== 'Worker' && before.length > 0 && before.every(path => path.gated))
    const terminal = !outgoing.get(nodeId).length
    if (type === 'Reviewer') {
      const ancestors = upstream(nodeId, incoming)
      for (const target of params.reviewOf) {
        if (!ancestors.has(target) || !['Worker', 'Planner'].includes(nodes.get(target)?.type)) {
          errors.push(issue('invalid-review-target', '审查对象不是上游工程或规划节点', { nodeId, relatedIds: [target] }))
        }
      }
    }
    for (const id of requiredIds) {
      const guard = nodes.get(id)
      if (!guard || id === nodeId || required.has(id)) continue
      const action = guard.type === 'HumanApproval' && guard.params.action
      const tooLate = (action === 'dispatch' && type === 'Worker') ||
        (action === 'commit' && type === 'Commit') ||
        (action === 'extension' && ['Script', 'MCP'].includes(type)) ||
        (guard.type === 'Reviewer' && ['Gate', 'SmokeTest', 'Commit'].includes(type)) ||
        (guard.type === 'Gate' && ['SmokeTest', 'Commit'].includes(type))
      if (terminal || tooLate) {
        errors.push(issue(get(bypass, guard.type) ?? 'missing-engineering-loop',
          '存在绕过必需节点的路径', { nodeId, relatedIds: [id] }))
      }
    }
    if (managed && (terminal || type === 'Gate') && !worker) {
      errors.push(issue('missing-engineering-loop', '受管路径缺少工程闭环', { nodeId }))
    }
    if (!gated && ((managed && terminal) || ((managed || hasGate) && ['SmokeTest', 'Commit'].includes(type)))) {
      errors.push(issue('gate-bypass', '工程变更后必须通过门禁', { nodeId }))
    }
    for (const edge of outgoing.get(nodeId)) evaluate(edge, { doc, context, required }, errors)
    required.add(nodeId)
    paths.set(nodeId, { ids: required, worker, gated })
  }
}

function inspect(doc, context) {
  const errors = []
  const graph = connect(doc, errors)
  const order = topology(graph, errors)
  verifyNodes(doc, graph, context, errors)
  const workers = order.filter(id => graph.nodes.get(id).type === 'Worker')
  if (doc.guardrails?.profile === 'pirten-autopilot-v1' && (workers.length < 1 || workers.length > 16)) {
    errors.push(issue('invalid-slot-mapping', '受管工程槽必须为一至十六个'))
  }
  if (order.length === graph.nodes.size) {
    traceLayers(graph, order, errors)
    checkPaths(doc, graph, context, order, errors)
  }
  return { errors, order, workers }
}

export function diagnose(blueprint, context) {
  return inspect(blueprint, context).errors
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]))
}

function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) freeze(item)
    Object.freeze(value)
  }
  return value
}

function slotMap(workers) {
  return Object.fromEntries(workers.map((id, index) => [id, 'slot-' + String(index + 1).padStart(2, '0')]))
}

export function compile(input, context) {
  const doc = project(input.version)
  if (!doc) return blocked(issue('unknown-reference', '版本缺少蓝图投影'))
  const { errors, order, workers } = inspect(doc, context)
  for (const nodeId of workers) {
    const scope = get(input.scopesByNode, nodeId)
    if (!Array.isArray(scope?.readScope) || !Array.isArray(scope?.writeScope) || !scope.writeScope.length) {
      errors.push(issue('invalid-slot-mapping', '工程槽缺少已复核的读写范围', { nodeId }))
    }
  }
  if (errors.length) return blocked(...errors)
  const slotsByNode = slotMap(workers)
  const { version, versionDigest, bindingsDigest, capabilityVersion, policyVersion, scopesByNode } = input
  const projection = {
    versionDigest, bindingsDigest, capabilityVersion, policyVersion, scopesByNode,
    topologicalOrder: order, slotsByNode,
  }
  const planDigest = createHash('sha256').update(JSON.stringify(canonical(projection))).digest('hex')
  return { status: 'ready', plan: freeze(structuredClone({ version, ...projection, planDigest })) }
}

export function select(plan, input) {
  const doc = project(plan.version)
  const { nodeId, completedPredecessors } = input
  const node = doc?.nodes.find(item => item.id === nodeId)
  if (!node) return blocked(issue('missing-endpoint', '选择节点不在计划内', { nodeId }))
  for (const output of Object.values(completedPredecessors)) {
    if (['failed', 'cancelled', 'canceled', 'blocked', 'error'].includes(output?.status)) {
      return blocked(issue('no-route', '前驱发生硬故障，禁止选择后续边', { nodeId }))
    }
  }
  const errors = []
  const outgoing = doc.edges.filter(edge => edge.source === nodeId).sort(byId)
  const selected = new Set()
  const fallback = []
  for (const edge of outgoing) {
    if (evaluate(edge, { doc, input }, errors)) selected.add(edge.id)
    if (edge.condition.op === 'otherwise') fallback.push(edge.id)
  }
  if (errors.length) return blocked(...errors)
  if (fallback.length > 1) return blocked(issue('duplicate-otherwise', '兜底边不唯一', { nodeId }))
  if (!selected.size && fallback.length) selected.add(fallback[0])
  if (selected.size > 1 && node.type !== 'FanOut') {
    return blocked(issue('ambiguous-branch', '普通节点同时命中多条边', { nodeId }))
  }
  if (outgoing.length && !selected.size) return blocked(issue('no-route', '没有命中边或可用的兜底边', { nodeId }))
  const skippedEdgeIds = outgoing.map(e => e.id).filter(id => !selected.has(id))
  return { status: 'selected', choice: { nodeId, selectedEdgeIds: [...selected], skippedEdgeIds } }
}

const sameList = (a, b) => a.length === b.length && a.every((id, i) => id === b[i])

// 重放只验证记录是否完整、一致、属于本次计划。不能用当前变量再算一次条件。
function replay(graph, input, errors) {
  const choices = new Map()
  for (const choice of input.choices) {
    const { nodeId, selectedEdgeIds: yes, skippedEdgeIds: no } = choice
    const edges = graph.outgoing.get(nodeId)
    if (!edges || get(input.states, nodeId) !== 'succeeded' || !Array.isArray(yes) || !Array.isArray(no)) {
      errors.push(issue('no-route', '选择记录缺失字段或与节点状态不符', { nodeId }))
      continue
    }
    const selected = new Set(yes)
    const prior = choices.get(nodeId)
    if (prior && !sameList(prior.selectedEdgeIds, yes)) {
      errors.push(issue('ambiguous-branch', '同一节点存在冲突的选择记录', { nodeId }))
      continue
    }
    if (!sameList(edges.filter(e => selected.has(e.id)).map(e => e.id), yes) ||
        !sameList(edges.filter(e => !selected.has(e.id)).map(e => e.id), no) ||
        (edges.length && !yes.length) ||
        edges.some(e => e.condition.op === 'always' && !selected.has(e.id))) {
      errors.push(issue('no-route', '选择记录未按计划完整划分出边', { nodeId }))
      continue
    }
    if (yes.length > 1 && (graph.nodes.get(nodeId).type !== 'FanOut' ||
        edges.some(e => e.condition.op === 'otherwise' && selected.has(e.id)))) {
      errors.push(issue('ambiguous-branch', '选择记录违反单选或兜底约束', { nodeId }))
      continue
    }
    choices.set(nodeId, choice)
  }
  for (const [nodeId, state] of Object.entries(input.states)) {
    if (!graph.nodes.has(nodeId) || !['pending', 'reserved', 'running', 'succeeded', 'skipped'].includes(state)) {
      errors.push(issue('no-route', '节点已失败、已取消或状态不可恢复', { nodeId }))
    } else if (state === 'succeeded' && graph.outgoing.get(nodeId).length && !choices.has(nodeId)) {
      errors.push(issue('no-route', '已完成节点缺少出边选择记录', { nodeId }))
    }
  }
  return choices
}

function resolveRoutes(graph, trace, order, choices, states, errors) {
  const { nodes, incoming, outgoing } = graph
  const omitted = new Set()
  const candidates = []
  const skippedNodeIds = []
  const waitingJoins = []
  for (const nodeId of order) {
    const node = nodes.get(nodeId)
    const state = get(states, nodeId) ?? 'pending'
    const inputs = incoming.get(nodeId)
    const live = inputs.filter(edge => !omitted.has(edge.id))
    if (inputs.length && !live.length) {
      if (state !== 'pending' && state !== 'skipped') {
        errors.push(issue('no-route', '未选分支已有执行状态', { nodeId }))
      }
      skippedNodeIds.push(nodeId)
      for (const edge of outgoing.get(nodeId)) omitted.add(edge.id)
      continue
    }
    const pending = live.filter(edge => get(states, edge.source) !== 'succeeded')
    if (state === 'skipped' || (pending.length && state !== 'pending')) {
      errors.push(issue('no-route', '节点状态与前驱进度或分支选择冲突', { nodeId }))
      continue
    }
    if (pending.length) {
      if (node.type === 'Join' && choices.has(node.params.fanOutId)) {
        // 等待列表按分流出边的目标节点标识报告；同一分支内的条件路径只计一次。
        const waiting = new Set(pending.map(edge => trace.edges.get(edge.id).branch.id))
        const pendingSelectedIds = choices.get(node.params.fanOutId).selectedEdgeIds
          .filter(id => waiting.has(id)).map(id => graph.edges.get(id).target)
        waitingJoins.push({ joinId: nodeId, pendingSelectedIds })
      }
      continue
    }
    if (state === 'pending') candidates.push(nodeId)
    for (const edgeId of choices.get(nodeId)?.skippedEdgeIds ?? []) omitted.add(edgeId)
  }
  return { candidates, skippedNodeIds, waitingJoins }
}

function capacity(plan, doc, graph, layers, candidates, input) {
  const max = Math.min(globalLimit(doc), input.projectLimit, input.isolationLimit)
  const occupied = new Set(input.occupiedSlots)
  const active = new Set()
  const limits = new Map()
  function parents(id) {
    const result = []
    for (let layer = layers.get(id); layer; layer = layer.parent) result.push(layer.fanId)
    return result
  }
  for (const [id, node] of graph.nodes) {
    if (node.type === 'FanOut') limits.set(id, node.params.limit)
    const slot = get(plan.slotsByNode, id)
    if (occupied.has(slot) || ['reserved', 'running'].includes(get(input.states, id))) {
      active.add(id)
      occupied.delete(slot)
    }
  }
  // 无法归属的占位保守扣除；状态和槽号指向同一节点时只扣一次。
  const remaining = Math.max(0, max - occupied.size - active.size)
  for (const id of active) {
    for (const fan of parents(id)) limits.set(fan, limits.get(fan) - 1)
  }
  const room = id => Math.max(0, limits.get(id) - occupied.size)
  const readyNodeIds = []
  let availableSlots = remaining
  if (candidates.length) {
    // 共同的外层限额影响整队，内层限额只限制自身子树，不阻塞兄弟分支。
    for (const id of parents(candidates[0])) {
      if (candidates.every(nodeId => parents(nodeId).includes(id))) {
        availableSlots = Math.min(availableSlots, room(id))
      }
    }
  }
  for (const nodeId of candidates) {
    if (readyNodeIds.length >= availableSlots) break
    const fans = parents(nodeId)
    if (active.has(nodeId) || fans.some(id => !room(id))) continue
    readyNodeIds.push(nodeId)
    for (const id of fans) limits.set(id, limits.get(id) - 1)
  }
  return { availableSlots, readyNodeIds }
}

export function schedule(plan, input) {
  const doc = project(plan.version)
  if (!doc) return blocked(issue('unknown-reference', '计划缺少蓝图投影'))
  if (![globalLimit(doc), input.projectLimit, input.isolationLimit].every(n => Number.isSafeInteger(n) && n >= 0)) {
    return blocked(issue('fanout-limit', '调度额度必须是非负整数'))
  }
  const errors = []
  const graph = connect(doc, errors)
  const order = plan.topologicalOrder
  if (!sameList(order, topology(graph, errors))) errors.push(issue('invalid-slot-mapping', '计划拓扑与蓝图不符'))
  if (errors.length) return blocked(...errors)
  const trace = traceLayers(graph, order, errors)
  const choices = replay(graph, input, errors)
  if (errors.length) return blocked(...errors)
  const { candidates, skippedNodeIds, waitingJoins } = resolveRoutes(graph, trace, order, choices, input.states, errors)
  if (errors.length) return blocked(...errors)
  // 持久化恢复会丢失冻结属性，不能据此假定槽号仍与编译时一致。
  const workers = order.filter(id => graph.nodes.get(id).type === 'Worker')
  const expected = slotMap(workers)
  if (Object.keys(plan.slotsByNode ?? {}).length !== workers.length ||
      workers.some(id => get(plan.slotsByNode, id) !== expected[id])) {
    return blocked(issue('invalid-slot-mapping', '工程槽映射与计划不一致'))
  }
  const occupied = new Set(input.occupiedSlots)
  for (const nodeId of skippedNodeIds) {
    if (occupied.has(get(expected, nodeId))) {
      return blocked(issue('invalid-slot-mapping', '未选分支仍有工程占位', { nodeId }))
    }
  }
  const queue = capacity(plan, doc, graph, trace.layers, candidates, input)
  return { ...queue, skippedNodeIds, waitingJoins }
}

export const graph = Object.freeze({ diagnose, compile, select, schedule })
export default graph
