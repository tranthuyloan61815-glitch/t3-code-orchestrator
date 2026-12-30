// 顺序与蓝图 Schema 的 node.type 一致。数值范围、长度、键格式及唯一性由解码时的 Schema 校验。
export const NODE_TYPES = Object.freeze([
  'Trigger', 'Planner', 'Worker', 'Reviewer', 'FanOut', 'Join', 'Gate',
  'HumanApproval', 'SmokeTest', 'Commit', 'Notifier', 'Script', 'MCP',
] as const)

export type NodeType = (typeof NODE_TYPES)[number]
type NonEmpty<T> = readonly [T, ...T[]]
type ScalarByType = { string: string; number: number; boolean: boolean }
export type Scalar = ScalarByType[keyof ScalarByType]
export type BlueprintVariable = {
  [K in keyof ScalarByType]: Readonly<{
    type: K
    required: boolean
    default?: ScalarByType[K]
    label?: string
  }>
}[keyof ScalarByType]

export type BlueprintRef = Readonly<{ id: string; version: number }>
export type BlueprintPoint = Readonly<{ x: number; y: number }>
type Extensions = Readonly<Record<string, Scalar>>
type VariableRef = Readonly<{ variable: string; nodeId?: never; field?: never }>
type Arguments = Readonly<Record<string, Scalar | VariableRef>>

// 只接受已声明变量或已完成必经前驱的白名单输出；变量的实际类型由绑定和图检查确定。
type OutputByType = { string: 'status'; number: 'findingCount'; boolean: 'passed' | 'approved' }
type Operand<K extends keyof ScalarByType> = VariableRef | Readonly<{
  nodeId: string
  field: OutputByType[K]
  variable?: never
}>
export type BlueprintPredicate = {
  [K in keyof ScalarByType]: Readonly<{
    left: Operand<K>
    op: 'eq' | 'ne' | (K extends 'number' ? 'gt' | 'gte' | 'lt' | 'lte' : never)
    right: Operand<K> | ScalarByType[K]
  }>
}[keyof ScalarByType]
export type BlueprintCondition =
  | Readonly<{ op: 'always' | 'otherwise'; tests?: never }>
  | Readonly<{ op: 'all' | 'any'; tests: NonEmpty<BlueprintPredicate> }>

export type BlueprintEdge = Readonly<{
  id: string
  source: string
  target: string
  sourceHandle: string
  targetHandle: string
  condition: BlueprintCondition
  label?: string
  waypoints?: readonly BlueprintPoint[]
  extensions?: Extensions
}>

export type BlueprintCanvas = Readonly<{
  viewport: BlueprintPoint & Readonly<{ zoom: number }>
  groups: readonly Readonly<{
    id: string
    name: string
    position: BlueprintPoint
    width: number
    height: number
    collapsed: boolean
  }>[]
}>

type TriggerParams =
  | Readonly<{ type: 'manual' }>
  | Readonly<{ type: 'interval'; everyMs: number }>
  | Readonly<{ type: 'fixed_time'; timeOfDay: string; weekdays: NonEmpty<0 | 1 | 2 | 3 | 4 | 5 | 6> }>
  | Readonly<{ type: 'once'; runAt: string }>
  | Readonly<{ type: 'webhook'; sourceRef: BlueprintRef; dedupeSeconds: number }>

export type BlueprintParams = {
  Trigger: TriggerParams
  Planner: Readonly<{ output: 'task-plan' | 'scope-review'; maxTasks: number }>
  Worker: Readonly<{ acceptance: NonEmpty<string>; testRefs: NonEmpty<BlueprintRef> }>
  Reviewer: Readonly<{ reviewOf: NonEmpty<string>; criteria: NonEmpty<string>; blocking: boolean }>
  FanOut: Readonly<{ joinId: string; limit: number }>
  Join: Readonly<{ fanOutId: string; waitFor: 'all-selected' }>
  Gate: Readonly<{ checks: NonEmpty<BlueprintRef>; exclusive: true }>
  HumanApproval: Readonly<{
    action: 'dispatch' | 'continue' | 'commit' | 'extension'
    timeoutMs: number
    onTimeout: 'deny'
  }>
  SmokeTest: Readonly<{ suiteRef: BlueprintRef; exclusive: true }>
  Commit: Readonly<{
    localOnly: true
    authorization: 'explicit'
    paths: NonEmpty<string>
    messageTemplate: string
  }>
  Notifier: Readonly<{
    channelRef: BlueprintRef
    event: 'completion' | 'approval' | 'handoff' | 'circuit'
    summaryOnly: true
  }>
  Script: Readonly<{ scriptRef: BlueprintRef; arguments: Arguments }>
  MCP: Readonly<{ serverRef: BlueprintRef; tool: string; arguments: Arguments }>
}

export type BlueprintProfile = 'general' | 'pirten-autopilot-v1'
export type BlueprintTarget = Readonly<{
  providerInstanceId: string
  model: string
  options: Readonly<Record<string, string | boolean>>
}>
type ManagedSupervisor = Pick<BlueprintTarget, 'options'> & (
  | Readonly<{
      providerInstanceId: 'antigravity'
      model: 'gemini-pro-orchestrator-neon' | 'gemini-pro-orchestrator' | 'gemini-4-neon'
        | 'gemini-4-carbon' | 'gemini-helium' | 'claude-opus-5-5' | 'claude-sonnet-5-5'
    }>
  | Readonly<{ providerInstanceId: 'acpRegistry_dsh'; model: 'DeepSeek-V4-Pro' | 'DeepSeek-V41-Flash' }>
)

type ModelInput = Readonly<{
  promptTemplate: string
  budgetPolicy: Readonly<{ calls: number; assistantTurns: number; inputTokens: number; timeoutMs: number }>
}>
type NoCorrection = Readonly<{
  onEngineeringFailure: 'stop' | 'request-rework'
  maxCorrections: 0
  automationRetries: 0
}>
type EngineeringCorrection = Readonly<{
  onEngineeringFailure: 'self-correct'
  maxCorrections: 1 | 2
  automationRetries: 0
}>
type Guard<Mode extends 'control' | 'enforce' | 'non-pirten'> = Readonly<{
  pirtenGuard: Readonly<{ mode: Mode }>
}>
type WorkerTarget<P extends BlueprintProfile> = P extends 'general'
  ? BlueprintTarget & Guard<'non-pirten'>
  : Guard<'enforce'> & Readonly<{
      providerInstanceId: 'codex'
      model: 'gpt-6.3-astra'
      options: Readonly<{ reasoningEffort: 'ultra' }>
    }>

// 控制节点即使经由中间变量传入，也不能携带五个模型字段。
type ControlFields = Guard<'control'> & {
  readonly [K in keyof (BlueprintTarget & ModelInput)]?: never
}
type NodeFields<K extends NodeType, P extends BlueprintProfile> =
  K extends 'Worker' ? ModelInput & WorkerTarget<P>
  : K extends 'Planner' | 'Reviewer' ? ModelInput & BlueprintTarget & Guard<'non-pirten'>
  : ControlFields

export type BlueprintNode<K extends NodeType = NodeType, P extends BlueprintProfile = BlueprintProfile> = {
  [T in K]: NodeFields<T, P> & Readonly<{
    id: string
    type: T
    name: string
    position: BlueprintPoint
    groupId?: string
    presetRef?: BlueprintRef
    isolation: 'shared' | 'worktree'
    readScope: readonly string[]
    writeScope: T extends 'Worker' ? NonEmpty<string> : T extends 'Script' | 'MCP' ? readonly string[] : readonly []
    retryPolicy: T extends 'Worker' ? NoCorrection | EngineeringCorrection : NoCorrection
    params: BlueprintParams[T]
    extensions?: Extensions
  }>
}[K]

export const BLUEPRINT_SERIAL_GATES = Object.freeze(['CHECK', 'SMOKE', 'COMMIT'] as const)
type Guardrails<P extends BlueprintProfile, Enabled extends boolean> = Readonly<{
  profile: P
  maxParallelism: number
  serialGates: typeof BLUEPRINT_SERIAL_GATES
  redaction: Readonly<{
    layer1: Enabled
    layer2: Enabled
    layer3: Enabled
    mode: 'block-locally' | 'deterministic-redact'
  }>
  maxFixRounds: 2
  circuitBreaker: Readonly<{
    failureThreshold: 1
    freezeReservations: true
    pauseSchedule: true
    cancelInFlight: true
    reset: 'manual-new-cycle'
  }>
  watchdog: Readonly<{ enabled: Enabled; everyMs: number }>
}>

// 按配置档分发整个文档，防止把通用目标与受管工作节点混用。
export type Blueprint = {
  [P in BlueprintProfile]: Readonly<{
    schemaVersion: 1
    id: string
    name: string
    description?: string
    tags: readonly string[]
    variables: Readonly<Record<string, BlueprintVariable>>
    supervisor: P extends 'general' ? BlueprintTarget : ManagedSupervisor
    guardrails: Guardrails<P, P extends 'general' ? boolean : true>
    canvas: BlueprintCanvas
    nodes: readonly [BlueprintNode<NodeType, P>, ...NonEmpty<BlueprintNode<NodeType, P>>]
    edges: NonEmpty<BlueprintEdge>
    extensions?: Extensions
  }>
}[BlueprintProfile]

// revision 只在资源外壳；发布后不可变。冲突由调用方按稳定 ID 和字段展示，不能覆盖。
export type BlueprintVersion = Readonly<{ id: string; revision: number; blueprint: Blueprint }>
export type BlueprintVersionConflict = Readonly<{
  expectedRevision: number
  current: BlueprintVersion
  differences: readonly Readonly<{ entityId: string; path: string }>[]
}>

export type BlueprintFormat = 'json' | 'yaml'
export type BlueprintSource = Readonly<{ format: BlueprintFormat; input: string | Uint8Array }>
export type BlueprintCodecLimits = Readonly<{ maxBytes: number; maxDepth: number }>
export type BlueprintCheckIssue = Readonly<{
  category: 'structure' | 'authorization' | 'binding'
  pointer: string
}>

// 仅映射编辑器的显示分组。保留原问题的 category 和字段指针，绑定问题不新增第六组。
export const BLUEPRINT_CHECK_GROUPS = Object.freeze({
  structure: 'structure',
  authorization: 'authorization',
  binding: 'structure',
} as const satisfies Record<BlueprintCheckIssue['category'], 'structure' | 'authorization'>)

export type BlueprintIssue = Readonly<{
  code: 'size' | 'depth' | 'utf8' | 'duplicate-key' | 'syntax' | 'yaml-feature' | 'precision'
    | 'schema' | 'version' | 'round-trip' | 'unknown-variable' | 'missing-value' | 'type-mismatch'
    | 'placeholder' | 'recursive-interpolation' | 'dynamic-path' | 'expression' | 'rendered-prompt'
  message: string
  path: string
  line?: number
  column?: number
}>
type BlueprintFailure = Readonly<{ status: 'invalid'; issues: NonEmpty<BlueprintIssue> }>
type BlueprintDraft = Readonly<{ status: 'valid'; blueprint: Blueprint }>
export type BlueprintFuture = Readonly<{ status: 'read-only'; schemaVersion: number; source: BlueprintSource }>
export type BlueprintDecodeResult =
  | BlueprintDraft
  | BlueprintFuture
  | (BlueprintFailure & Readonly<{ source: BlueprintSource }>)

export type BlueprintBindings = Readonly<Record<string, Scalar>>
export interface BlueprintCodec {
  // 先检查原始输入；拒绝重复键、非 JSON 值、别名、合并键、标签和精度损失，再按 Schema 校验含时区的时间。
  decode(source: BlueprintSource, limits: BlueprintCodecLimits): BlueprintDecodeResult
  // 成功必须满足再次解码后值深相等，包括数组顺序、可选字段存在性、布局、版本引用及扩展。
  encode(blueprint: Blueprint, format: BlueprintFormat): Readonly<{ status: 'valid'; text: string }> | BlueprintFailure
  // 迁移只产生新草稿，原输入继续只读。
  migrate(source: BlueprintFuture): BlueprintDraft | BlueprintFailure
  // 显式绑定优先，参数保持标量类型；提示只替换已声明的双花括号键一次，渲染后重检。
  bind(blueprint: Blueprint, supplied: BlueprintBindings):
    | Readonly<{ status: 'valid'; values: BlueprintBindings }>
    | BlueprintFailure
}
