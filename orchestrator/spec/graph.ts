import type { Blueprint, BlueprintBindings, BlueprintNode, BlueprintRef, BlueprintVersion } from './blueprint.ts'

export const GRAPH_DIAGNOSTIC_CODES = Object.freeze([
  'duplicate-node', 'duplicate-edge', 'duplicate-group', 'missing-endpoint', 'unknown-port',
  'unknown-group', 'unknown-reference', 'invalid-review-target', 'trigger-count', 'trigger-incoming',
  'unreachable', 'self-loop', 'cycle', 'unpaired-fanout', 'invalid-nesting', 'branch-escape',
  'fanout-limit', 'approval-bypass', 'review-bypass', 'gate-bypass', 'missing-engineering-loop',
  'unknown-variable', 'invalid-predecessor', 'unknown-output', 'missing-value', 'type-mismatch',
  'duplicate-otherwise', 'ambiguous-branch', 'no-route', 'unsupported-effect', 'invalid-slot-mapping',
] as const)

export type GraphDiagnostic = Readonly<{
  code: (typeof GRAPH_DIAGNOSTIC_CODES)[number]
  severity: 'error' | 'warning'
  message: string
  nodeId?: string
  edgeId?: string
  groupId?: string
  path?: string
  relatedIds?: readonly string[]
}>

// 按节点实例解析端口和能力；缺失的扩展保留在源文档，但阻止编译。
export type GraphOutputs = Readonly<{
  status: string
  passed?: boolean
  findingCount?: number
  approved?: boolean
}>
export type GraphContext = Readonly<{
  portsByNode: Readonly<Record<string, Readonly<{
    inputs: readonly string[]
    outputs: readonly string[]
    fields: readonly (keyof GraphOutputs)[]
  }>>>
  references: readonly BlueprintRef[]
  requiredNodeIds: readonly string[]
  allowedEffects: readonly BlueprintNode['type'][]
}>

// 外部传入已复核的范围；布局保留在版本里，不计入工程任务指纹。
export type GraphPlanInputs = Readonly<{
  version: BlueprintVersion
  versionDigest: string
  bindingsDigest: string
  capabilityVersion: string
  policyVersion: string
  scopesByNode: Readonly<Record<string, Pick<BlueprintNode, 'readScope' | 'writeScope'>>>
}>
export type GraphPlan = GraphPlanInputs & Readonly<{
  planDigest: string
  topologicalOrder: readonly string[]
  slotsByNode: Readonly<Record<string, string>>
}>
type GraphBlocked = Readonly<{ status: 'blocked'; diagnostics: readonly [GraphDiagnostic, ...GraphDiagnostic[]] }>

// 仅零命中时选唯一兜底。普通节点最多选一条，分流选所有命中边，终点可不选。
export type GraphBranchChoice = Readonly<{
  nodeId: string
  selectedEdgeIds: readonly string[]
  skippedEdgeIds: readonly string[]
}>

// 选择先按计划和决策实例记入本地日志，再允许占位。恢复时反向逐字段映射，保留顺序和空数组。
export const GRAPH_BRANCH_LOG_FIELDS = Object.freeze({
  nodeId: 'nodeId',
  selectedEdgeIds: 'selectedEdges',
  skippedEdgeIds: 'skippedEdges',
} as const satisfies Record<keyof GraphBranchChoice, string>)

export type GraphBranchInput = Readonly<{
  nodeId: string
  variables: BlueprintBindings
  completedPredecessors: Readonly<Record<string, GraphOutputs>>
}>

// 按拓扑及稳定 ID 排队。全局、各层分流、项目和隔离额度取最小值，再扣除未终止占位。
export type GraphScheduleInput = Readonly<{
  projectLimit: number
  isolationLimit: number
  occupiedSlots: readonly string[]
  choices: readonly GraphBranchChoice[]
  states: Readonly<Record<string, 'pending' | 'reserved' | 'running' | 'succeeded' | 'skipped' | 'failed' | 'cancelled'>>
}>
export type GraphSchedule = Readonly<{
  availableSlots: number
  readyNodeIds: readonly string[]
  skippedNodeIds: readonly string[]
  waitingJoins: readonly Readonly<{ joinId: string; pendingSelectedIds: readonly string[] }>[]
}>

export interface GraphContract {
  diagnose(blueprint: Blueprint, context: GraphContext): readonly GraphDiagnostic[]
  compile(input: GraphPlanInputs, context: GraphContext): Readonly<{ status: 'ready'; plan: GraphPlan }> | GraphBlocked
  // 仅在首次选择时求值；重放用已记账的选择填充 choices，记录冲突或无法还原时阻断，禁止重算。
  // 未知值、类型错误和硬故障均阻断。
  select(plan: GraphPlan, input: GraphBranchInput): Readonly<{ status: 'selected'; choice: GraphBranchChoice }> | GraphBlocked
  // 未选分支不占位；汇合只接受所有已选分支成功。结果是候选队列，仍需锁内预留槽位和路径。
  schedule(plan: GraphPlan, input: GraphScheduleInput): GraphSchedule | GraphBlocked
}
