import type { Blueprint, BlueprintCheckIssue } from './blueprint.ts';
import type { GraphDiagnostic } from './graph.ts';
import type { ScopeConflict } from './scope.ts';
import type { AutopilotState, CyclePhase } from './runtime.ts';
import type { ApprovalBinding, EventEnvelope } from './events.ts';
import type { TemplateMetadata } from './templates-catalog.ts';

// 投影不能经由嵌套字段改写源文档或事件。
type Projection<T> = T extends object ? { readonly [K in keyof T]: Projection<T[K]> } : T;
type Blocked = { readonly enabled: false; readonly reason: string };
type Availability = { readonly enabled: true } | Blocked;

type BlueprintVersion = {
  readonly id: string;
  readonly revision: number;
  readonly blueprint: Projection<Blueprint>;
};

// 画布、泳道、抽屉与审计跳转共用同一定位点。周期级事件不强求泳道。
type RunLocation = Pick<EventEnvelope, 'cycleId' | 'seq' | 'nodeId' | 'laneId' | 'attemptId'>;

export interface WorkbenchViewModel {
  readonly projectId: string;
  readonly environment: string;
  readonly baseline: string;
  readonly mode: 'mock' | 'real';
  readonly search: string;
  readonly templates: readonly (TemplateMetadata & {
    readonly laneCount: number;
    readonly exclusiveScopeCount: number;
    readonly gates: readonly string[];
    readonly missingCapabilities: readonly string[];
  })[];
  // 刷新后仍按原版本定位；找不到所选版本时禁止复制，不回退到最新版。
  readonly selectedTemplate: Pick<TemplateMetadata, 'id' | 'revision'> | null;
  readonly versionDiff: readonly string[];
  readonly lastRun: RunLocation | null;
  // 复制后须重新确认写集和权限；启动资格来自项目预检。
  readonly preview: {
    readonly goal: string;
    readonly permissionChanges: readonly string[];
    readonly missingInputs: readonly string[];
    readonly budgetCeiling: Readonly<Record<keyof Budget, number>> | null;
    readonly simulate: Availability;
    readonly start: Availability;
  } | null;
}

// 变量绑定问题显示在结构组，来源分类和原始字段指针仍可直接定位到校验结果。
type BlueprintIssueLocation = Pick<BlueprintCheckIssue, 'pointer'> & {
  [C in BlueprintCheckIssue['category']]: {
    readonly category: C extends 'binding' ? 'structure' : C;
    readonly sourceCategory: C;
  };
}[BlueprintCheckIssue['category']];

type IssueLocation = BlueprintIssueLocation | {
  readonly category: 'graph' | 'scope' | 'capability';
  readonly pointer: string;
  readonly sourceCategory?: never;
};

type Validation = {
  readonly draftSeq: number;
  readonly graph: Projection<readonly GraphDiagnostic[]>;
  readonly conflicts: Projection<readonly ScopeConflict[]>;
  readonly issues: readonly (IssueLocation & {
    readonly nodeIds: readonly string[];
    readonly edgeIds: readonly string[];
    readonly reason: string;
  })[];
};

// 三种入口共享最后一份有效草稿。文本出错或校验过期时保留定位信息，禁止发布。
export type EditorViewModel = {
  readonly projectId: string;
  readonly draft: BlueprintVersion;
  readonly draftSeq: number;
  readonly mode: 'form' | 'canvas' | 'json';
  readonly jsonBuffer: string;
  readonly saveState: 'saved' | 'dirty' | 'saving' | 'conflict';
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly selectedNodeIds: readonly string[];
  readonly selectedEdgeIds: readonly string[];
  readonly highlightedPaths: readonly string[];
  readonly validation: Validation | null;
} & (
  | { readonly state: 'invalidJson'; readonly line: number; readonly column: number; readonly publish: Blocked }
  | { readonly state: 'unchecked' | 'stale' | 'failed'; readonly publish: Blocked }
  | { readonly state: 'validated'; readonly validation: Validation; readonly publish: Availability }
);

// 缺测没有可供绘制的数值；实测为零仍是有效样本。
type Meter =
  | { readonly status: 'measured'; readonly used: number; readonly limit: number }
  | { readonly status: 'unknown'; readonly reason: string };

type Budget = {
  readonly calls: Meter;
  readonly assistantTurns: Meter;
  readonly inputTokens: Meter;
};

type Handoff = {
  readonly attemptId: string;
  readonly predecessorId: string | null;
  readonly verifiedSections: readonly [boolean, boolean, boolean, boolean, boolean];
  readonly stopReceipt: 'pending' | 'confirmed' | 'unknown';
  readonly outcome: 'pending' | 'retired' | 'passed' | 'failed';
};

// 测试记录和其中的未覆盖项分别保留 null（未知）与 []（已核实为空），不从跳过数推算覆盖。
type Tests = Projection<readonly EventEnvelope<'test.completed'>['payload'][]> | null;

type Lane<Control extends Availability> = {
  readonly laneId: string;
  readonly nodeId: string;
  readonly attemptId: string;
  readonly status: AutopilotState['lanes'][number]['status'];
  readonly tests: Tests;
  readonly name: string;
  readonly goal: string;
  readonly isolation: string;
  readonly writeScope: readonly string[];
  readonly lastCompletedStep: string | null;
  readonly confirmedSteps: number | null;
  readonly totalSteps: number | null;
  readonly budget: Budget;
  readonly blockedReason: string | null;
  readonly downstreamNodeIds: readonly string[];
} & (
  | { readonly cancellation: 'none'; readonly cancel: Control }
  | { readonly cancellation: 'pending'; readonly cancel: Blocked; readonly scopeFrozen: true }
  | { readonly cancellation: 'confirmed'; readonly cancel: Blocked }
);

type EvidenceDrawer = {
  readonly location: RunLocation;
  readonly changes: readonly {
    readonly path: string;
    readonly movedFrom?: string;
    readonly added: number;
    readonly removed: number;
    readonly inScope: boolean;
  }[];
  readonly tests: Tests;
  readonly handoffs: readonly Handoff[];
};

// 动作均限当前周期。原绑定任一字段（含动作摘要、范围摘要、审批版本）变化，旧卡转为 changed。
type MissionControls<Control extends Availability> = {
  readonly lanes: readonly Lane<Control>[];
  readonly approvals: readonly (ApprovalBinding & {
    readonly action: string;
    readonly paths: readonly string[];
    readonly changeSummary: string;
  } & (
    | { readonly status: 'pending'; readonly approve: Control; readonly reject: Control }
    | { readonly status: 'expired' | 'changed' | 'consumed'; readonly approve: Blocked; readonly reject: Blocked }
  ))[];
  readonly rework: ({
    readonly ownerNodeId: string;
    readonly failedAssertion: string;
    readonly invalidatedEvidenceIds: readonly string[];
  } & (
    | { readonly remainingRounds: 0; readonly request: Blocked }
    | { readonly remainingRounds: 1 | 2; readonly request: Control }
  )) | null;
} & (
  | { readonly dispatch: 'running'; readonly pause: Control; readonly resume: Blocked }
  | { readonly dispatch: 'pausing'; readonly pause: Blocked; readonly resume: Blocked }
  | { readonly dispatch: 'paused'; readonly pause: Blocked; readonly resume: Control }
) & (
  | { readonly circuit: { readonly open: false }; readonly resetToNewCycle: Blocked }
  | { readonly circuit: { readonly open: true; readonly reasonCode: string }; readonly resetToNewCycle: Control; readonly resume: Blocked }
);

// 冻结版本叠加事件，不向蓝图或周期快照添加界面状态。
export type MissionViewModel = {
  readonly cycleId: string;
  readonly revision: number;
  readonly baseline: string;
  readonly frozen: BlueprintVersion;
  readonly phase: CyclePhase;
  readonly lastConfirmedSeq: number;
  readonly inFlightLaneIds: readonly string[];
  readonly density: 1 | 4 | 8 | 16;
  readonly blockedOnly: boolean;
  readonly orderLocked: boolean;
  readonly selectedGroupId: string | null;
  readonly selection: RunLocation | null;
  readonly timeline: Projection<readonly EventEnvelope[]>;
  readonly drawer: EvidenceDrawer | null;
  readonly diagnosis: {
    readonly firstFault: RunLocation;
    readonly affectedLaneIds: readonly string[];
    readonly pendingActionIds: readonly string[];
    readonly repairEvidence: readonly string[];
  } | null;
} & (
  | ({ readonly mode: 'live' } & MissionControls<Availability>)
  | ({ readonly mode: 'replay'; readonly atSeq: number; readonly newEventCount: number } & MissionControls<Blocked>)
  | ({ readonly mode: 'disconnected'; readonly staleSince: string } & MissionControls<Blocked>)
);

type Proof = {
  readonly status: 'verified' | 'failed' | 'unknown';
  readonly summary: string;
};

type Attempt = AutopilotState['lanes'][number]['attempts'][number];

// 服务端按角色裁剪可见范围，导出只接收重新扫描后的分类、计数和摘要。
export interface AuditViewModel {
  readonly projectId: string;
  readonly role: 'observer' | 'editor' | 'operator' | 'approver';
  readonly filters: {
    readonly cycleId: string | null;
    readonly laneId: string | null;
    readonly risk: string | null;
    readonly policyVersion: string | null;
  };
  readonly selection: RunLocation | null;
  readonly proofs: readonly [Proof, Proof, Proof];
  readonly reservation: Proof;
  readonly route: Proof;
  readonly budget: Budget;
  // 直接显示服务端按底层会话去重的统计；终止数为零时通过率为 null。
  readonly counts: Readonly<AutopilotState['metrics']>;
  readonly attempts: readonly {
    readonly laneId: string;
    readonly attemptId: Attempt['attemptId'];
    readonly status: Attempt['status'];
    readonly engineering: Attempt['evidence']['engineering'];
    readonly sessionVerdict: Attempt['evidence']['sessionVerdict'];
    readonly countedAsTerminated: boolean;
    readonly countedAsPassed: boolean;
  }[];
  readonly handoffs: readonly Handoff[];
  readonly evidence: readonly {
    readonly location: RunLocation;
    readonly eventId: string;
    readonly occurredAt: string;
    readonly reasonCode: string;
    readonly summary: string;
    readonly authorizationBasis: string;
    readonly intentReceiptDiff: string;
  }[];
  readonly exportSummary: {
    readonly rescanned: true;
    readonly entries: readonly { readonly category: string; readonly count: number; readonly summary: string }[];
  } | null;
}
