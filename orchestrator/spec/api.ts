import type { Blueprint, BlueprintCheckIssue, BlueprintNode, Scalar } from './blueprint.ts';
import type { GraphDiagnostic } from './graph.ts';
import type { ScopeConflict } from './scope.ts';
import type { AutopilotState, CyclePhase } from './runtime.ts';
import type { T3Bridge } from './bridge.ts';
import type { ApprovalBinding, EventEnvelope } from './events.ts';
import type { TemplateMetadata } from './templates-catalog.ts';

/** 由服务端校验本机来源、请求体大小与项目授权；权限不是客户端可填写的字段。 */
export type ApiPermission = 'observer' | 'editor' | 'operator' | 'approver';

type ErrorCategories = {
  403: 'forbidden';
  409: 'state_conflict' | 'request_id_conflict';
  412: 'stale_version';
  422: 'invalid_structure' | 'invalid_semantics';
};

export type ApiError = {
  [S in keyof ErrorCategories]: Readonly<{
    status: S;
    body: Readonly<{
      category: ErrorCategories[S];
      pointer: string | null;
      visibleNodeIds: readonly string[];
      suggestion: string;
      correlationId: string;
    }>;
  }>;
}[keyof ErrorCategories];

type Response<T, S extends 200 | 201 | 202 = 200> = Readonly<{
  status: S;
  headers: Readonly<{ ETag: string }>;
  body: Readonly<T>;
}>;

/** 202 仅表示意图已受理，须以同一 actionId 的终态事件为准。 */
type Accepted<T> = Response<T & { actionId: string }, 202>;

type Endpoint<P extends ApiPermission, Request, Success> = Readonly<{
  permission: P;
  request: Readonly<Request>;
  response: Success | ApiError;
}>;

type Read<Q, T> = Endpoint<'observer', { query: Readonly<Q> }, Response<T>>;
type Preview<B, T> = Endpoint<'editor', { body: Readonly<B> }, Response<T>>;

/** 同一项目、同一请求号、同一规范化内容复用已有结果；异内容返回 409。
 * 新建对集合版本做条件检查，修改对资源版本检查；If-Match 与期望版本必须一致。
 */
type Command<P extends ApiPermission, B, Success> = Endpoint<P, {
  headers: Readonly<{ 'If-Match': string }>;
  body: Readonly<B & { clientRequestId: string; expectedRevision: number }>;
}, Success>;

type PageRequest = { cursor?: string; limit?: number };
type Page<T> = { items: readonly Readonly<T>[]; nextCursor: string | null };
/** 蓝图、模板、预设、周期各有项目内独立的集合版本。每页（含空页）的条目、游标、集合版本与 ETag 取自同一读点。
 * 筛选不改变集合版本；游标绑定该读点，无法续读时返回 412，从首页重取。
 * 在集合根路径 POST 时，只取同一路径 GET 同一页的 collectionRevision 作 expectedRevision，原样用 ETag 作 If-Match。
 * 首次创建也先读空页；条目版本、蓝图版本、baseRevision 和 cacheRevision 均不能替代集合版本。
 * 先按请求号判重，复用原结果或返回 409；新请求条件过期返回 412，成功创建或受理仅推进对应集合版本一次。
 */
type CatalogPage<T> = Page<T> & { collectionRevision: number };
type Resource = Readonly<{ id: string; revision: number }>;
type Document = Resource & Readonly<{ blueprint: Blueprint }>;
type Format = 'json' | 'yaml';
type Bindings = Readonly<Record<string, Scalar>>;
type Role = BlueprintNode<'Planner' | 'Worker' | 'Reviewer'>;
type Preset = Readonly<{
  name: string;
  tags: readonly string[];
  role: Role['type'];
  promptTemplate: Role['promptTemplate'];
  budgetPolicy: Role['budgetPolicy'];
  goal: string;
  acceptance: readonly string[];
}>;
type CatalogQuery = PageRequest & { cacheRevision?: number; type?: string; tags?: readonly string[] };
/** 模板、预设在集合条件通过后复验本次完整提交，失败返回 422，成功创建不可变版本并返回 201。
 * 蓝图内容须匹配指定版本；预设校验角色、模板、目标、验收与预算。内容变化使旧校验失效。
 */
type CreateCatalogVersion<B> = Command<'editor', B, Response<Resource & { immutable: true }, 201>>;
type Summary = Resource & Readonly<{
  name: string;
  tags: readonly string[];
  state: 'draft' | 'published' | 'archived';
  laneCount: number;
  scopeCount: number;
}>;
type BlueprintQuery = PageRequest & {
  tags?: readonly string[];
  role?: Role['type'];
  model?: string;
  parallelism?: number;
  risk?: string;
  state?: Summary['state'];
};

type CheckInput = {
  blueprint: Blueprint;
  draftSeq: number;
  bindings: Bindings;
  baseRevision: string;
};
type CheckResult = {
  draftSeq: number;
  issues: readonly BlueprintCheckIssue[];
  diagnostics: readonly GraphDiagnostic[];
  conflicts: readonly ScopeConflict[];
  capabilityGaps: readonly Readonly<{ nodeId?: string; category: string }>[];
};

/** 能力只取已发现且对项目可见的投影，不给浏览器工具入口或原始适配器回执。 */
type Discovery = Extract<Awaited<ReturnType<T3Bridge['orchestrator_capabilities']>>, { ok: true }>;
type Capabilities = Pick<Discovery['value'],
  'revision' | 'targets' | 'crossProvider' | 'completionNotifications' | 'routeEvidence' | 'meteringEvidence'
> & Readonly<{ source: Discovery['source']; gaps: readonly string[] }>;

type Mode = 'mock' | 'real';
type CycleId = { cycleId: string };
type Scheduling = EventEnvelope<'scheduling.changed'>['payload'];
// 快照提供当前角色可见的展示信息，客户端不从可见路径反推动作或范围摘要。
type Approval = ApprovalBinding & Readonly<{
  action: string;
  paths: readonly string[];
  changeSummary: string;
}>;
// 路径中的审批号定位原绑定；审批版本独立于周期的 expectedRevision。服务端核对完整绑定并一次消费。
type ApprovalDecision = Pick<ApprovalBinding, 'nodeId' | 'attemptId' | 'actionDigest' | 'scopeDigest'> & {
  decision: 'approve' | 'deny';
  approvalRevision: ApprovalBinding['revision'];
};
type Snapshot = CycleId & {
  mode: Mode;
  blueprint: Resource;
  baseRevision: string;
  phase: CyclePhase;
  revision: number;
  seq: number;
  fence: number;
  scheduling: Scheduling;
  incidentId: string | null;
  approvals: readonly Approval[];
  lanes: readonly Readonly<{
    laneId: string;
    nodeId: string;
    attemptId: string;
    status: AutopilotState['lanes'][number]['status'];
    // 与快照序号一致的本次尝试可见证据；未测为 null，已确认无记录为 []。未覆盖项同理。
    tests: readonly EventEnvelope<'test.completed'>['payload'][] | null;
    budget: EventEnvelope<'budget.sampled'>['payload'];
    cancellation: 'none' | 'pending' | 'confirmed';
  }>[];
};

type Diagnosis = EventEnvelope<'circuit.opened'>['payload'] & Readonly<{
  openedAt: string;
  affectedLaneIds: readonly string[];
  pendingActionIds: readonly string[];
  pausePending: boolean;
  repairEvidenceDigests: readonly string[];
}>;

type Attempt = AutopilotState['lanes'][number]['attempts'][number];
// 按尝试列出，含没有交接的尝试。服务端按底层会话去重，同一终止会话只在一行计入分母；
// 仅该行满足工程、审计、双轮、活动和零违规条件时计入分子。退役本身不代表通过。
type AuditAttempt = Readonly<Pick<Attempt, 'attemptId' | 'status'> &
  Pick<Attempt['evidence'], 'engineering' | 'sessionVerdict'> & {
    laneId: string;
    countedAsTerminated: boolean;
    countedAsPassed: boolean;
  }>;

type Audit = {
  // 服务端统计独立底层会话，不按分页行数累加。终止数为零时 passed 为 0，passRate 为 null。
  counts: Readonly<AutopilotState['metrics']>;
  attempts: readonly AuditAttempt[];
  evidence: readonly Readonly<{
    eventId: string;
    category: EventEnvelope['type'];
    digest: string;
    verifiedAt: string;
  }>[];
  handoffs: readonly (EventEnvelope<'handoff.recorded'>['payload'] & Readonly<{
    laneId: string;
    attemptId: string;
  }>)[];
  nextAfter: number | null;
};

/** SSE 首次用快照 seq 作 after，重连带最后确认的 Last-Event-ID；两者均传原快照的 fence。
 * 先核对代号，即使序号未变，代号不符也只发 resync（fence_changed → fetch_snapshot）。
 * 代号一致时按所给序号继续补放或订阅，不得用当前代号替换请求中的代号。
 */
type StreamRequest =
  | { query: Readonly<{ after: number; fence: number }>; headers?: never }
  | { headers: Readonly<{ 'Last-Event-ID': `${number}` }>; query: Readonly<{ fence: number; after?: never }> };
type StreamResponse = Readonly<{
  status: 200;
  headers: Readonly<{ 'Content-Type': 'text/event-stream' }>;
  body: AsyncIterable<
    | Readonly<{ event: 'event'; id: `${number}`; data: EventEnvelope }>
    | Readonly<{ event: 'heartbeat'; occurredAt: string }>
    | Readonly<{ event: 'resync'; next: 'fetch_snapshot';
        reason: 'outside_retention' | 'invalid_cursor' | 'fence_changed' | 'log_gap' }>
  >;
}>;

type Operations = {
  'GET /api/v1/blueprints': Read<BlueprintQuery, CatalogPage<Summary>>;
  'POST /api/v1/blueprints': Command<'editor', { blueprint: Blueprint }, Response<Resource, 201>>;
  'GET /api/v1/blueprints/:id': Read<{ revision?: number }, Document>;
  'PUT /api/v1/blueprints/:id': Command<'editor', { blueprint: Blueprint }, Response<Resource>>;
  'DELETE /api/v1/blueprints/:id': Command<'editor', unknown, Response<Resource & { archived: true }>>;
  'POST /api/v1/blueprints/import': Preview<{
    format: Format;
    input: string;
    compareTo?: Resource;
  }, {
    preview: Blueprint;
    differences: readonly Readonly<{ pointer: string; change: 'add' | 'remove' | 'replace' }>[];
  }>;
  'GET /api/v1/blueprints/:id/export': Read<{ revision: number; format: Format }, {
    format: Format;
    content: string;
  }>;
  'POST /api/v1/blueprints/draft': Command<'editor', {
    goal: string;
    authorizationRef: string;
  }, Response<{ candidate: Blueprint; permissionChanges: readonly string[] }>>;
  'POST /api/v1/blueprints/:id/publish': Command<'editor', {
    draftRevision: number;
  }, Response<Resource & { frozen: true; digest: string }>>;

  'POST /api/v1/validate': Preview<CheckInput, CheckResult>;
  'POST /api/v1/scopes/check': Preview<CheckInput, CheckResult>;
  'GET /api/v1/capabilities': Read<CatalogQuery, Capabilities>;
  'GET /api/v1/templates': Read<CatalogQuery, CatalogPage<TemplateMetadata>>;
  'GET /api/v1/presets': Read<CatalogQuery, CatalogPage<Preset & Resource>>;
  'POST /api/v1/templates': CreateCatalogVersion<{ blueprint: Document }>;
  'POST /api/v1/presets': CreateCatalogVersion<{ preset: Preset }>;

  'GET /api/v1/cycles': Read<PageRequest, CatalogPage<CycleId>>;
  'POST /api/v1/cycles': Command<'operator', {
    blueprint: Resource;
    baseRevision: string;
    bindings: Bindings;
    mode: Mode;
    authorizationRef: string;
  }, Accepted<CycleId>>;
  'GET /api/v1/cycles/:id': Endpoint<'observer', unknown, Response<Snapshot>>;
  'POST /api/v1/cycles/:id/pause': Command<'operator', {
    reason: 'manual' | 'maintenance' | 'investigation';
  }, Accepted<Scheduling>>;
  'POST /api/v1/cycles/:id/resume': Command<'operator', {
    reason: 'manual' | 'maintenance_complete' | 'reviewed';
  }, Accepted<Scheduling>>;
  'POST /api/v1/cycles/:id/lanes/:lane/cancel': Command<'operator', {
    attemptId: string;
  }, Accepted<{ cancellation: 'pending'; scopeFrozen: true }>>;
  'POST /api/v1/cycles/:id/rework': Command<'operator', {
    attemptId: string;
    defectEvidenceRef: string;
    independentScope: readonly [string, ...string[]];
  }, Accepted<{ admission: 'pending' | 'admitted'; fixRounds: number }>>;
  'GET /api/v1/cycles/:id/events': Endpoint<'observer', StreamRequest, StreamResponse>;
  'POST /api/v1/cycles/:id/approvals/:approval/decision': Command<'approver', ApprovalDecision,
    Response<{ receiptId: string; consumed: true }>>;
  'GET /api/v1/cycles/:id/diagnosis': Read<{ incidentId: string }, Diagnosis>;
  'POST /api/v1/cycles/:id/reset': Command<'operator', {
    incidentId: string;
    manualReviewRef: string;
    newBaseRevision: string;
  }, Accepted<CycleId & { originalIncidentPreserved: true }>>;
  'GET /api/v1/cycles/:id/audit': Read<{
    after: number;
    through?: number;
    limit?: number;
    category?: EventEnvelope['type'];
    laneId?: string;
  }, Audit>;
};

type ParamNames<R extends string> =
  R extends `${string}:${infer Name}/${infer Tail}` ? Name | ParamNames<Tail> :
  R extends `${string}:${infer Name}` ? Name : never;

type Context<R extends string> = { readonly projectId: string } & (
  [ParamNames<R>] extends [never] ? { readonly params?: never }
  : { readonly params: Readonly<Record<ParamNames<R>, string>> }
);

/** 路由参数直接取自路径；所有读写均限制在当前项目中。 */
export type ApiContract = {
  readonly [R in keyof Operations]: Readonly<{
    permission: Operations[R]['permission'];
    request: Context<R> & Operations[R]['request'];
    response: Operations[R]['response'];
  }>;
};

/** satisfies 拦截多余路径，反向检查拦截遗漏，运行时冻结同一份列表。 */
const routes = [
  'GET /api/v1/blueprints',
  'POST /api/v1/blueprints',
  'GET /api/v1/blueprints/:id',
  'PUT /api/v1/blueprints/:id',
  'DELETE /api/v1/blueprints/:id',
  'POST /api/v1/blueprints/import',
  'GET /api/v1/blueprints/:id/export',
  'POST /api/v1/blueprints/draft',
  'POST /api/v1/blueprints/:id/publish',
  'POST /api/v1/validate',
  'POST /api/v1/scopes/check',
  'GET /api/v1/capabilities',
  'GET /api/v1/templates',
  'GET /api/v1/presets',
  'POST /api/v1/templates',
  'POST /api/v1/presets',
  'GET /api/v1/cycles',
  'POST /api/v1/cycles',
  'GET /api/v1/cycles/:id',
  'POST /api/v1/cycles/:id/pause',
  'POST /api/v1/cycles/:id/resume',
  'POST /api/v1/cycles/:id/lanes/:lane/cancel',
  'POST /api/v1/cycles/:id/rework',
  'GET /api/v1/cycles/:id/events',
  'POST /api/v1/cycles/:id/approvals/:approval/decision',
  'GET /api/v1/cycles/:id/diagnosis',
  'POST /api/v1/cycles/:id/reset',
  'GET /api/v1/cycles/:id/audit',
] as const satisfies readonly (keyof ApiContract)[];

type CompleteRoutes = keyof ApiContract extends (typeof routes)[number] ? typeof routes : never;
export const API_ROUTES: CompleteRoutes = Object.freeze(routes);
