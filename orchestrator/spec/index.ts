// 显式列出冻结接口；类型单独转导，供离线入口在原生剥离前核对。
export { NODE_TYPES, BLUEPRINT_SERIAL_GATES, BLUEPRINT_CHECK_GROUPS } from './blueprint.ts'
export type {
  NodeType, Scalar, BlueprintVariable, BlueprintRef, BlueprintPoint, BlueprintPredicate,
  BlueprintCondition, BlueprintEdge, BlueprintCanvas, BlueprintParams, BlueprintProfile,
  BlueprintTarget, BlueprintNode, Blueprint, BlueprintVersion, BlueprintVersionConflict,
  BlueprintFormat, BlueprintSource, BlueprintCodecLimits, BlueprintCheckIssue, BlueprintIssue,
  BlueprintFuture, BlueprintDecodeResult, BlueprintBindings, BlueprintCodec,
} from './blueprint.ts'

export { GRAPH_DIAGNOSTIC_CODES, GRAPH_BRANCH_LOG_FIELDS } from './graph.ts'
export type {
  GraphDiagnostic, GraphOutputs, GraphContext, GraphPlanInputs, GraphPlan, GraphBranchChoice,
  GraphBranchInput, GraphScheduleInput, GraphSchedule, GraphContract,
} from './graph.ts'
export { SCOPE_PREFLIGHT_LIMITS, SCOPE_OCCUPYING_STATUSES } from './scope.ts'
export type {
  ScopeHistoryEntry, ScopePath, ScopeOwner, ScopeConflict, ScopePreflightInput,
  ScopePreflightResult, ScopeChange, ScopeContract,
} from './scope.ts'

export { CYCLE_PHASES, CYCLE_TRANSITIONS, RUNTIME_CIRCUIT_REASONS } from './runtime.ts'
export type {
  CyclePhase, RuntimeBudget, RuntimeHandoff, RuntimeAttempt, RuntimeLane, RuntimePendingEffect, AutopilotState,
} from './runtime.ts'
export { EVENT_DELIVERY, EVENT_TYPES, STREAM_CURSOR_POLICY } from './events.ts'
export type {
  ApprovalBinding, EventType, EventEnvelope, StreamCursor, SseFrame, EventReplay,
  EventDecision, EventConsumer, EventBus,
} from './events.ts'
export { STORE_PROTOCOL } from './store.ts'
export type {
  StoreGuard, StoreIntent, StoreReceipt, StoreReconciliationClaim, StoreReconciliationPage,
  StoreBudgetSample, StoreLocalDecision, StoreJournalEntry,
  StoreResult, StoreRecovery, AutopilotStore,
} from './store.ts'
export {
  BUDGET_WATERMARKS, LIFECYCLE_BUDGET_POLICY, LIFECYCLE_AUDIT, HANDOFF_SECTIONS,
  LIFECYCLE_RELAY, LIFECYCLE_SERIAL_GATES, LIFECYCLE_CIRCUIT,
} from './lifecycle.ts'
export type {
  LifecycleBudgetHistory, LifecycleBudgetInput, LifecycleBudgetDecision, LifecycleAuditInput,
  LifecycleAuditDecision, LifecycleRelayDecision, AutopilotLifecycle,
} from './lifecycle.ts'
export {
  BRIDGE_TOOLS, WATCHDOG_INTERVAL_MS, BRIDGE_EXECUTION, BRIDGE_IDENTITY, BRIDGE_RECONCILIATION,
} from './bridge.ts'
export type { BridgeSource, BridgeCapabilities, TaskBinding, BridgeNotification, T3Bridge } from './bridge.ts'

export { CARDS } from './cards.ts'
export type { CardId } from './cards.ts'
export { BUILTIN_TEMPLATES } from './templates-catalog.ts'
export type { TemplateMetadata } from './templates-catalog.ts'
export { API_ROUTES } from './api.ts'
export type { ApiPermission, ApiError, ApiContract } from './api.ts'
export type { WorkbenchViewModel, EditorViewModel, MissionViewModel, AuditViewModel } from './view-models.ts'
