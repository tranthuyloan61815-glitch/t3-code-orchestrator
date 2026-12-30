import type {
  AutopilotLifecycle, LifecycleBudgetDecision, LifecycleBudgetInput, LifecycleRelayDecision,
} from '../../../spec/lifecycle.ts'
import type { AutopilotState, RuntimeAttempt } from '../../../spec/runtime.ts'
import type { EventEnvelope } from '../../../spec/events.ts'

export declare const assessBudget: AutopilotLifecycle['assessBudget']
export declare const auditAttempt: AutopilotLifecycle['auditAttempt']
export declare const reviewHandoff: AutopilotLifecycle['reviewHandoff']
/** 首次熔断生成下一版本；已开路时原样返回。事件、日志与副作用均由提交端管理。 */
export declare const trip: AutopilotLifecycle['trip']

/** 冻结期间仍按原始采样执行超限判定，调用方必须在同一事务内处置。 */
export declare function budgetSafeguards(
  decision: LifecycleBudgetDecision, sample: LifecycleBudgetInput['sample'],
): Readonly<{ stopOldSession: boolean; violation: boolean; tripReason: 'POLICY' | 'EVIDENCE' | null }>

export type ActivityItem = Readonly<{
  itemId: string
  kind: 'REAL_USER' | 'ASSISTANT_REPLY' | 'TOOL_CALL' | 'AGENT_MESSAGE' | 'ENVIRONMENT' |
    'TOOL_RESULT' | 'STREAM_FRAGMENT' | 'DUPLICATE' | 'UNKNOWN'
}>

export declare function countActivity(items: readonly ActivityItem[], registrationId: string | null): Readonly<{
  userTurns: number; assistantTurns: number; toolCalls: number; originVerified: boolean
}>

type Metrics = AutopilotState['metrics']
export type SessionRecord = Readonly<{
  attempt: RuntimeAttempt
  outcome: 'running' | EventEnvelope<'attempt.terminated'>['payload']['outcome']
  hardViolations: number
}>
export declare function summarizeMetrics(
  records: readonly SessionRecord[],
  totals?: Partial<Pick<Metrics, 'duplicatesPrevented' | 'duplicateDispatches' | 'localBlocks' | 'redactedFields'>>,
): Metrics

export declare function inspectHandoff(markdown: string): Readonly<{
  sections: readonly [string, string, string, string, string]; deltaSource: string
}> | null

type HandoffChecks = Parameters<AutopilotLifecycle['reviewHandoff']>[1]
export declare function prepareRelay(
  attempt: RuntimeAttempt, checks: HandoffChecks, markdown: string, digest: (content: string) => string,
): Readonly<{
  predecessorId: Extract<LifecycleRelayDecision, { action: 'READMIT_DELTA' }>['predecessorId']
  deltaHash: string
  deltaSource: string
  previous: null
}> | null

/** 仅用于确定的集成失败。成功回到规划时，调用者须先提交新版本再重审独立缺陷。 */
export declare function recordFix(
  state: AutopilotState, failedAt: AutopilotState['cycle']['updatedAt'],
): Extract<AutopilotState, { phase: 'PLANNING' | 'CIRCUIT_OPEN' }>

export declare const lifecycle: Readonly<AutopilotLifecycle>
export default lifecycle
