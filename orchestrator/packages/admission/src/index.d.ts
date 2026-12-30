import type { ScopeHistoryEntry, ScopePreflightInput } from '../../../spec/scope.ts'

type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json }
type Profile = 'general' | 'pirten-autopilot-v1'
type Target = Readonly<{
  providerInstanceId: string
  model: string
  options: Readonly<Record<string, string | boolean>>
}>
type Worker = Target & Readonly<{
  type: 'Worker'
  pirtenGuard: Readonly<{ mode: 'non-pirten' | 'enforce' }>
}>
type NodeRoute = Worker | (Target & Readonly<{
  type: 'Planner' | 'Reviewer'
  pirtenGuard: Readonly<{ mode: 'non-pirten' }>
}>) | Readonly<{
  type: 'Trigger' | 'FanOut' | 'Join' | 'Gate' | 'HumanApproval' | 'SmokeTest' | 'Commit' | 'Notifier' | 'Script' | 'MCP'
  pirtenGuard: Readonly<{ mode: 'control' }>
}>
export type Guardrails = Readonly<{
  profile: Profile
  maxParallelism: number
  serialGates: readonly ['CHECK', 'SMOKE', 'COMMIT']
  maxFixRounds: 2
  redaction: Readonly<{
    layer1: boolean
    layer2: boolean
    layer3: boolean
    mode: 'block-locally' | 'deterministic-redact'
  }>
  circuitBreaker: Readonly<{
    failureThreshold: 1
    freezeReservations: true
    pauseSchedule: true
    cancelInFlight: true
    reset: 'manual-new-cycle'
  }>
  watchdog: Readonly<{ enabled: boolean; everyMs: number }>
}>
export type RouteProjection = Readonly<{
  guardrails: Guardrails
  supervisor: Target
  nodes: readonly NodeRoute[]
}>

// 交接和摘要未产生时显式传 null。只接受已渲染正文与获准的参数、登记投影。
export type AdmissionPayload = Worker & Readonly<{
  guardrails: Guardrails
  supervisor: Target
  sessionRef: string
  prompt: string
  readScope: readonly string[]
  scope: readonly string[]
  parameters: Readonly<Record<string, Json>>
  registration: Readonly<Record<string, Json>>
  handoff: string | null
  summary: string | null
}>

// 由可信宿主按当前会话提供实际验证结果；不能从蓝图的开关推导。
type RouteEvidence = Readonly<{
  sessionRef: string
  providerInstanceId: string
  model: string
  verified: boolean
}> & (Readonly<{ profile: 'general' }> | Readonly<{
  profile: 'pirten-autopilot-v1'
  driver: 'codex-cli'
  provider: 'pirten'
  wireApi: 'responses'
  supportsWebsockets: boolean
  approvalsReviewer: 'user'
  baseUrl: string
  port: number
  processId: number
  expectedProcessId: number
  upstream: string
  configAuditPassed: boolean
  modelContextWindow: number
  autoCompactTokenLimit: number
  headroomVerified: boolean
  compactionDisabled: boolean
}>)
export type AdmissionProof = Readonly<{
  payloadDigest: string
  tool: Readonly<Record<'preToolUse' | 'denialProbe' | 'sandbox' | 'sessionBound' |
    'rootBound' | 'toolBound' | 'scopesBound' | 'commandBound', boolean>>
  local: Readonly<Record<'http' | 'websocket' | 'completeMessages' | 'singleFlight' |
    'confirmedPrefix' | 'sequence' | 'receipt' | 'chain' | 'blockLocally', boolean>>
  route: RouteEvidence
}>
export type AdmissionInput = Readonly<{
  payload: AdmissionPayload
  proof: AdmissionProof
  history: readonly ScopeHistoryEntry[]
  similarityEvidence: ScopePreflightInput['similarityEvidence']
}>
export type AdmissionPorts = Readonly<{
  scan(text: string): readonly string[]
  scanValue(value: AdmissionPayload | readonly ScopeHistoryEntry[]): readonly string[]
  checkDispatch(
    task: Readonly<{ prompt: string; scope: readonly string[] }>,
    history: readonly ScopeHistoryEntry[]
  ): Readonly<{
    status: 'PASS' | 'KEEP_NEON' | 'BLOCK_VIOLATION'
    reasons: readonly string[]
    taskHash?: string
    action?: string
  }>
  // 可按项目进一步收窄，不能扩充受管模型名单。
  antigravityModels?: readonly string[]
}>
export type AdmissionReceipt = Readonly<{ decision: 'PASS'; taskHash: string; payloadDigest: string }>
export type AdmissionBlock = Readonly<{
  decision: 'BLOCK'
  reason: 'INVALID_INPUT' | 'LIMIT_EXCEEDED' | 'UNRENDERED_PROMPT' | 'INCOMPATIBLE_ROUTE' |
    'DUPLICATE' | 'SIMILAR' | 'SIMILARITY_UNVERIFIED' | 'SCOPE_CONFLICT' | 'UNSUPPORTED_REDACTION' |
    'PROOF_MISMATCH' | 'TOOL_UNVERIFIED' | 'LOCAL_UNVERIFIED' | 'ROUTE_UNVERIFIED' | 'COMPACTION_RISK' |
    'CLASSIFICATION_FAILED' | 'RISK_DETECTED' | 'DISPATCH_FAILED' | 'DISPATCH_BLOCKED' |
    'INVALID_RECEIPT' | 'PAYLOAD_CHANGED' | 'ROUTE_CHANGED'
}>
export type AdmissionResult = AdmissionReceipt | AdmissionBlock |
  Readonly<{ decision: 'KEEP_NEON'; reason: 'SHORT_OR_UNCLEAR' }>
export interface Admission {
  preflight(input: AdmissionInput): AdmissionResult
  // 同一实例消费原始回执一次。宿主应紧接复核发送同一份完整载荷。
  recheckBeforeSend(payload: AdmissionPayload, receipt: AdmissionReceipt, proof: AdmissionProof): AdmissionReceipt | AdmissionBlock
}
export function createAdmission(ports: AdmissionPorts): Admission
export function payloadDigest(payload: AdmissionPayload): string | null
export function checkCompatibility(input: RouteProjection, antigravityModels?: readonly string[]):
  Readonly<{ decision: 'PASS' }> | AdmissionBlock
