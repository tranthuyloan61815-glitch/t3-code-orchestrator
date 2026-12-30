import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { readdirSync, readFileSync } from 'node:fs'
import * as spec from '../spec/index.ts'
import { cardDirectory } from './card.mjs'

const dir = new URL('../spec/', import.meta.url)
const declarations = new Map()

// 离线模式按本项目的顶层声明约定检查字段和类型引用；不把注释、邻接声明当作证据。
// 这里只做结构断言，完整可赋值性仍由安装了 TypeScript 的卡片入口检查。
function sourceOf(file) {
  // 同行尾注也不得替代字段；字符串里的斜杠保留原义。
  return readFileSync(new URL(file, dir), 'utf8').replace(
    /('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    (_, literal) => literal ?? ' ')
}

function tokens(text) {
  return ' ' + text.match(/\w+|[^\s]/gu).join(' ') + ' '
}

function shape(id, ...parts) {
  const body = declarations.get(id)
  ok(body, '缺少契约声明：' + id)
  for (const part of parts) ok(body.includes(tokens(part)), id + ' 缺少必要结构：' + part)
}

// 只在对象的直接层级开始匹配，字段类型本身仍可包含完整的子对象。
// 同一开头出现多次时逐个校验，不能用完整分支替缺字段的分支作证。
function objectShape(id, opening, ...parts) {
  shape(id, opening)
  const body = declarations.get(id)
  const prefix = tokens(opening)
  for (let at = body.indexOf(prefix); at !== -1; at = body.indexOf(prefix, at + 1)) {
    const starts = []
    let depth = 1
    for (let i = at + prefix.length - 1; i < body.length && depth; i++) {
      if (body[i] === '{') depth++
      if (body[i] === '}') depth--
      if (depth === 1 && body[i] === ' ') starts.push(i)
    }
    strictEqual(depth, 0, id + ' 的对象未闭合：' + opening)
    for (const part of parts) {
      const expected = tokens(part)
      const found = starts.some(i => {
        if (!body.startsWith(expected, i)) return false
        // 无分号的字段也须匹配到类型末尾，不能只命中放宽后的联合类型前缀。
        if (!part.includes(':') || part.endsWith(';')) return true
        return /^(?:[;,}]|(?:readonly )?\w+ (?:\? )?:)/.test(body.slice(i + expected.length))
      })
      ok(found, id + ' 的 ' + opening + ' 内缺少直接成员或类型不符：' + part)
    }
  }
}

// 禁止在已校验的判别分支之外追加同值但约束更弱的分支。
function uniqueVariant(id, tag) {
  strictEqual(declarations.get(id).split(tokens(tag)).length - 1, 1, id + ' 必须有且仅有一个分支：' + tag)
}

function verifyFrozen(value, path) {
  if (value === null || typeof value !== 'object') return
  ok(Object.isFrozen(value), '运行时契约未冻结：' + path)
  for (const [key, child] of Object.entries(value)) verifyFrozen(child, path + '.' + key)
}

async function verifyExports() {
  const files = readdirSync(dir).filter(file => file.endsWith('.ts') && file !== 'index.ts')
  strictEqual(files.length, 12, 'M00 应有 12 个叶子模块')
  const names = new Set()
  const types = []
  const reexports = []
  for (const [, list, file] of sourceOf('index.ts').matchAll(/^export type \{([^}]+)\} from '\.\/([\w-]+\.ts)'/gm)) {
    for (const name of list.split(',').map(s => s.trim()).filter(Boolean)) reexports.push(file + ':' + name)
  }
  for (const file of files) {
    const source = sourceOf(file)
    for (const block of source.split(/(?=^(?:export )?(?:type|interface|const|function) \w+)/m)) {
      const match = /^(export )?(?:type|interface) (\w+)/.exec(block)
      if (!match) continue
      const [, exported, name] = match
      declarations.set(file.slice(0, -3) + '.' + name, tokens(block))
      if (exported) {
        ok(!names.has(name), file + ' 存在重名导出：' + name)
        names.add(name)
        types.push(file + ':' + name)
      }
    }
    const leaf = await import(new URL(file, dir))
    for (const [name, value] of Object.entries(leaf)) {
      ok(!names.has(name), file + ' 存在重名导出：' + name)
      names.add(name)
      ok(Object.hasOwn(spec, name) && spec[name] === value, '统一入口导出缺失或不一致：' + name)
      verifyFrozen(value, name)
    }
  }
  deepStrictEqual(reexports.sort(), types.sort(), '统一入口的类型导出与叶子模块不一致')
  strictEqual(Object.keys(spec).length, names.size - types.length, '统一入口含有额外的值导出')
  return { values: Object.keys(spec).length, types: types.length }
}

function definitions(name) {
  const url = new URL('../../templates/' + name + '.schema.json', import.meta.url)
  return JSON.parse(readFileSync(url, 'utf8')).$defs
}

function verifyEnum(label, actual, expected, count) {
  strictEqual(actual.length, count, label + '数量不符')
  strictEqual(new Set(actual).size, count, label + '存在重复项')
  deepStrictEqual(actual, expected, label + '与 Schema 的枚举或顺序不一致')
}

function verifyLifecycle() {
  const phases = definitions('autopilot-state').phase.enum
  verifyEnum('周期阶段', spec.CYCLE_PHASES, phases, 10)
  deepStrictEqual(new Set(Object.keys(spec.CYCLE_TRANSITIONS)), new Set(phases), '阶段迁移表与快照阶段不一致')
  for (const phase of phases) {
    const targets = spec.CYCLE_TRANSITIONS[phase]
    ok(targets.every(target => phases.includes(target)), phase + ' 包含未知目标阶段')
    const terminal = phase === 'CYCLE_DONE' || phase === 'CIRCUIT_OPEN'
    strictEqual(targets.length === 0, terminal, phase + ' 的终态约束不符')
  }
}

function verifyRecovery() {
  const store = spec.STORE_PROTOCOL
  const { branch, approval } = store

  // R01：先持久化完整选择，恢复只需按图的字段名读取；两组边不能交换。
  deepStrictEqual(branch.key, ['projectId', 'cycleId', 'planDigest', 'decisionId'])
  strictEqual(branch.beforeReservation, 'COMMIT_CHOICE')
  strictEqual(branch.reevaluateOnRecovery, false)
  deepStrictEqual(branch.projection, spec.GRAPH_BRANCH_LOG_FIELDS)
  deepStrictEqual(branch.projection, { nodeId: 'nodeId', selectedEdgeIds: 'selectedEdges', skippedEdgeIds: 'skippedEdges' })
  shape('store.BranchDecision', "type: 'BRANCH'", 'planDigest: string', 'decisionId: string', 'nodeId: string',
    'selectedEdges: readonly string[]', 'skippedEdges: readonly string[]')
  shape('store.StoreLocalDecision', '| BranchDecision', '| ApprovalRequest', '| ApprovalReceipt',
    "| Readonly<{ type: 'CHECKPOINT'; attemptId: string; checkpointDigest: string }>")
  shape('store.RecoveredChoice', '[K in keyof ChoiceProjection]: BranchDecision[ChoiceProjection[K]]')
  objectShape('store.StoreRecovery', '| (StoreSnapshot & Readonly<{', "status: 'RECOVERED'",
    'decisions: readonly StoreLocalDecision[]', 'branchChoices: readonly RecoveredChoice[]',
    `reconciliationClaims: readonly (StoreReconciliationClaim & Readonly<{
        chargedPages: number
        pendingPage: StoreReconciliationPage | null
      }>)[]`,
    `budgetHistory: readonly (Pick<StoreBudgetSample, 'attemptId' | 'sessionRef'> & Readonly<{
        previous: LifecycleBudgetHistory
      }>)[]`,
    'pendingIntentsByEffectId: ReadonlyMap<string, StoreIntent>', 'externalActionsReplayed: 0')
  uniqueVariant('store.StoreRecovery', "'RECOVERED'")
  shape('graph.GraphBranchChoice', 'nodeId: string', 'selectedEdgeIds: readonly string[]', 'skippedEdgeIds: readonly string[]')
  shape('graph.GraphScheduleInput', 'choices: readonly GraphBranchChoice[]')
  ok(store.stopOn.includes('BRANCH_CONFLICT'))

  // R02：快照、日志与事件使用同一不可变审批绑定，只有存储可以写终局。
  deepStrictEqual(approval.key, ['projectId', 'cycleId', 'approvalId'])
  deepStrictEqual(approval.immutable, ['approvalId', 'nodeId', 'attemptId', 'actionDigest', 'scopeDigest', 'expiresAt', 'revision'])
  strictEqual(approval.consume, 'CHECK_PENDING_BINDING_AND_CLOSE_ONCE_UNDER_LOCK')
  deepStrictEqual(approval.outcomes, { APPROVED: 'approved', REJECTED: 'denied', EXPIRED: 'expired', INVALIDATED: 'invalidated' })
  shape('events.ApprovalBinding', 'Readonly<{', 'approvalId: string', 'nodeId: string', 'attemptId: string | null',
    'actionDigest: string', 'scopeDigest: string', 'expiresAt: string', 'revision: number')
  shape('events.EventPayloads', "'approval.requested': ApprovalBinding", ...Object.values(approval.outcomes).map(s => "'" + s + "'"))
  shape('store.ApprovalRequest', "decision: 'PENDING'", 'binding: ApprovalBinding')
  shape('store.ApprovalCheck', "decision: 'APPROVE' | 'DENY' | 'RECHECK'", 'binding: ApprovalBinding')
  shape('store.ApprovalReceipt', "Pick<ApprovalBinding, 'approvalId' | 'revision'>",
    'decision: keyof typeof STORE_PROTOCOL.approval.outcomes', 'consumedAt: StoreTime')
  shape('store.StoreCommit',
    "action: Exclude<StoreJournalEntry['action'], ApprovalReceipt | StoreReconciliationClaim> | ApprovalCheck | ClaimRequest")
  shape('store.StoreSnapshot', 'pendingApprovals: readonly ApprovalBinding[]')

  // R03：即使接管改变当前版本，也只允许取回唯一原意图。
  shape('store.StoreIntent', 'EffectIdentity', 'placeholderDigest: string', 'deadline: StoreTime')
  shape('store.AutopilotStore', 'commit(entry: StoreCommit, next: AutopilotState): Promise<StoreResult>',
    'recover(key: StoreKey): Promise<StoreRecovery>')
  strictEqual(store.replayExternalActions, false)
  ok(store.recovery.includes('REQUIRE_ONE_ORIGINAL_INTENT_PER_PENDING_EFFECT'))
  ok(store.recovery.includes('RECONCILE_PENDING_WITHOUT_RESEND'))
  for (const reason of ['MISSING_PENDING_INTENT', 'AMBIGUOUS_PENDING_INTENT']) ok(store.stopOn.includes(reason), reason)
}

function verifyExecution() {
  const { STORE_PROTOCOL: store, BRIDGE_EXECUTION: execution, BRIDGE_IDENTITY: identity } = spec

  // R04：预检不能授权发送；许可消费和开路按同一项目排定先后。
  shape('store.AutopilotStore', "Promise<'PRECHECKED' | 'BLOCKED'>")
  shape('bridge.Intent', 'permitRef: string', 'deadline: string')
  deepStrictEqual(store.externalAction, [
    'COMMIT_INTENT', 'PRECHECK_ONLY', 'RELEASE_LOCK_BEFORE_IO',
    'ATOMICALLY_RECHECK_AND_CONSUME_PERMIT_AT_SEND', 'MERGE_MATCHING_RECEIPT_ONCE_UNDER_LOCK',
  ])
  strictEqual(execution.order, 'SERIALIZE_TRIP_AND_CONSUMPTION_PER_PROJECT')
  strictEqual(execution.tripAt, 'CIRCUIT_OPEN_COMMIT')
  strictEqual(execution.firstCause, 'FIRST_COMMIT_WINS')
  strictEqual(execution.unusedOnTrip, 'REVOKE_IN_SAME_COMMIT')
  strictEqual(execution.consumeAt, 'EXECUTOR_SEND_HANDOFF')
  strictEqual(execution.consumeOnce, true)
  strictEqual(execution.networkUnderProjectLock, false)
  strictEqual(execution.consumed, 'IN_FLIGHT')
  strictEqual(execution.protectionPermit, 'NEW_SINGLE_USE_FOR_BOUND_TARGET')
  strictEqual(execution.unconfirmed, 'KEEP_FROZEN')
  for (const item of ['COMMITTED_INTENT', 'UNUSED_PERMIT', 'TARGET_BINDING', 'OWNER', 'LEASE_NOT_EXPIRED',
    'FENCE', 'DEADLINE', 'BUDGET', 'CIRCUIT']) ok(execution.recheck.includes(item), '发送前漏检：' + item)
  deepStrictEqual(execution.openAllowlist, {
    PAUSE: 'BOUND_SCHEDULE', CANCEL: 'BOUND_IN_FLIGHT_TASK', VERIFY: 'BOUND_ATTEMPT_OR_SCHEDULE',
    MERGE: 'MATCHED_IN_FLIGHT_OR_PROTECTIVE_RECEIPT',
  })
  deepStrictEqual(store.whileOpen, ['BOUND_PAUSE', 'BOUND_CANCEL', 'BOUND_VERIFICATION', 'MERGE_BOUND_RECEIPT'])
  deepStrictEqual(store.onTrip, ['REVOKE_UNUSED_PERMITS', 'TRACK_CONSUMED_AS_IN_FLIGHT', 'PRESERVE_FIRST_CAUSE'])
  ok(spec.LIFECYCLE_CIRCUIT.atomic.includes('PRESERVE_FIRST_CAUSE'))
  objectShape('bridge.BridgeNotification', "ActionIdentity<'CANCEL'> & Attempt & Omit<TaskBinding, 'clientRequestId'> & {",
    "type: 'cancelled';", 'taskId: string;', 'taskClientRequestId: string;')
  shape('bridge.ScheduleReceipt', ": { readonly state: 'paused' | 'pausePending'; readonly scheduledTaskId: string }")
  shape('bridge.T3Bridge', 'subscribe(scope: Origin, receive: (event: BridgeNotification<S>) => void)',
    'request: ScheduleRequest & { readonly effectKind: K } ): Reply<S, ScheduleReceipt<K>, ActionIdentity<K>>')

  // R05：桥接键位于项目内，recordType 对应存储记录的 type，原意图身份逐项对应。
  deepStrictEqual(identity.requestKey, ['projectId', 'clientRequestId'])
  deepStrictEqual(store.commandKey, identity.requestKey)
  deepStrictEqual(identity.canonicalContent, ['method', 'resolvedPath', 'query', 'body', 'expectedRevision'])
  deepStrictEqual(identity.persistOnAccept, ['canonicalDigest', 'originalAcceptance'])
  strictEqual(identity.sameContent, 'REUSE_ORIGINAL_ACCEPTANCE')
  strictEqual(identity.differentContent, 409)
  deepStrictEqual(store.commandReplay, { sameDigest: 'RETURN_ORIGINAL', differentDigest: 'REQUEST_CONFLICT' })
  shape('store.StoreCommand', 'clientRequestId: string', 'contentDigest: string')
  shape('store.StoreJournalEntry', 'accepted: StoreAcceptance', 'action: StoreIntent | StoreReceipt | StoreLocalDecision')
  deepStrictEqual(identity.recordTypes, ['INTENT', 'RECEIPT'])
  deepStrictEqual(store.receiptIdentity, ['effectId', 'kind', 'clientRequestId', 'revision', 'ownerThreadId', 'fence'])
  deepStrictEqual(identity.recordKey, ['cycleId', 'recordType', ...store.receiptIdentity])
  deepStrictEqual(store.effectKey, ['projectId', 'cycleId', 'type', ...store.receiptIdentity])
  deepStrictEqual(identity.toIntent, {
    actionId: 'effectId', effectKind: 'kind', clientRequestId: 'clientRequestId',
    revision: 'revision', holderId: 'ownerThreadId', fence: 'fence',
  })
  deepStrictEqual(store.bridgeIdentity, { actionId: identity.toIntent.actionId, holderId: identity.toIntent.holderId })
  shape('bridge.ActionIdentity', ...Object.keys(identity.toIntent).map(k => k + ':'))
  shape('store.EffectIdentity', ...store.receiptIdentity.map(k => k === 'clientRequestId' ? k + ': string' : "'" + k + "'"))
  shape('store.StoreReceipt', 'EffectIdentity', "type: 'RECEIPT'")
  strictEqual(identity.currentRevisionAndLease, 'MERGE_COMMIT_CHECK_ONLY')
  strictEqual(identity.sameTerminal, 'MERGE_ONCE')
  strictEqual(identity.conflictingTerminal, 'FREEZE_AND_VERIFY')
  strictEqual(identity.uncertain, 'FREEZE_WITHOUT_RESEND')
  deepStrictEqual(store.receipt, { uncertain: 'KEEP_PENDING', sameTerminal: 'DUPLICATE', conflictingTerminal: 'FREEZE' })
}

function verifyContinuity() {
  // R06：分配序号、刷盘、替换和发布不能换序。附账游标不能写入受管状态。
  const { events, transaction, recovery, stopOn } = spec.STORE_PROTOCOL
  deepStrictEqual(transaction, [
    'LOCK_PROJECT', 'RESOLVE_DUPLICATES_OR_CONFLICTS', 'CHECK_REVISION_FENCE_OWNER_EXPIRY_AND_BREAKER',
    'VALIDATE_LOCAL_DECISION', 'ASSIGN_EVENT_RANGE_AND_HIGH_WATER', 'VALIDATE_NEXT_STATE',
    'APPEND_JOURNAL', 'FSYNC_JOURNAL', 'WRITE_UNIQUE_SAME_DIRECTORY_TEMP', 'FSYNC_TEMP',
    'ATOMIC_REPLACE_WITHOUT_DELETE', 'SYNC_PARENT_IF_SUPPORTED', 'UNLOCK_PROJECT', 'PUBLISH_COMMITTED',
  ], '项目锁内先判重再校验版本，事件随事务持久化，解锁后发布')
  deepStrictEqual(events.scope, ['projectId', 'cycleId'])
  strictEqual(events.initialSeq, 0)
  strictEqual(events.allocation, 'CONTIGUOUS_PER_ENVELOPE_UNDER_LOCK')
  strictEqual(events.snapshot, 'HIGH_WATER_AT_JOURNAL_POSITION')
  strictEqual(events.replay, 'REPUBLISH_ORIGINAL_ENVELOPES_IN_ORDER')
  strictEqual(events.gapBeforeBusinessDedupe, true)
  deepStrictEqual(events.resync, ['outside_retention', 'invalid_cursor', 'fence_changed', 'log_gap'])
  ok(recovery.includes('REPUBLISH_COMMITTED_GAPS') && stopOn.includes('JOURNAL_GAP'))
  shape('store.StoreJournalEntry', 'events: readonly EventEnvelope[]', 'highWaterSeq: number')
  shape('store.StoreSnapshot', 'state: AutopilotState', 'seq: number')
  shape('store.AutopilotStore', 'readSnapshot(key: StoreKey): Promise<StoreSnapshot | null>',
    'readEvents(cursor: StreamCursor, limit: number, highWaterSeq?: number, ): Promise<EventReplay |')
  objectShape('events.EventReplay', "| Readonly<{ event: 'replay';", 'highWaterSeq: number;', 'nextAfter: number;',
    'events: readonly EventEnvelope[];', 'hasMore: boolean;')
  uniqueVariant('events.EventReplay', "'replay'")
  shape('events.EventReplay', '| Resync')
  shape('events.EventDecision', "kind: 'replay'", 'after: number')
  // 同一序号也可能发生接管。两种请求都保留客户端快照代号；重连只替换序号的来源。
  deepStrictEqual(spec.STREAM_CURSOR_POLICY, {
    initial: ['after', 'fence'], reconnect: ['Last-Event-ID', 'fence'],
    fenceSource: 'CLIENT_SNAPSHOT', compareBefore: 'SEQUENCE_AND_HIGH_WATER',
    fenceChanged: { event: 'resync', reason: 'fence_changed', next: 'fetch_snapshot' },
  })
  objectShape('api.Snapshot', '= CycleId & {', 'seq: number;', 'fence: number;')
  shape('api.StreamRequest', '= | { query: Readonly<{ after: number; fence: number }>; headers?: never } ' +
    "| { headers: Readonly<{ 'Last-Event-ID': `${number}` }>; query: Readonly<{ fence: number; after?: never }> };")
  shape('events.StreamScope', 'fence: number;')
  shape('events.StreamCursor', 'StreamScope & (',
    "| { readonly after: number; readonly 'Last-Event-ID'?: never }",
    "| { readonly after?: never; readonly 'Last-Event-ID': `${number}` }")
  shape('events.EventBus', 'replay(cursor: StreamCursor, limit: number, highWaterSeq?: number): Promise<EventReplay>',
    'stream(cursor: StreamCursor): AsyncIterable<SseFrame>')
  shape('events.SseFrame', '| Resync')
  const reasons = 'reason: ' + events.resync.map(reason => "'" + reason + "'").join(' | ')
  shape('events.Resync', "event: 'resync';", reasons, "next: 'fetch_snapshot';")
  shape('api.StreamResponse', 'body: AsyncIterable<', "| Readonly<{ event: 'resync'; next: 'fetch_snapshot'; " + reasons + ' }>')
  const log = definitions('autopilot-state').eventLog
  deepStrictEqual(log.required, ['journalPosition', 'journalDigest', 'lastEventId', 'pendingEffects'])
  shape('runtime.Snapshot', ...log.required.map(key => key + ':'))
  ok(!/\b(branchChoices|pendingApprovals|pendingIntentsByEffectId|highWaterSeq|highestRisk|reconciliationClaims|budgetHistory)\b/.test(
    declarations.get('runtime.Snapshot')), '本地附账不得扩展受管快照')
}

function verifyReconciliation() {
  // R07：只允许初始化列目录。所有异常原因和分页均不得刷新同一对账资格。
  const reconcile = spec.BRIDGE_RECONCILIATION
  strictEqual(reconcile.healthyRemotePolls, 0)
  strictEqual(reconcile.healthyWatchdogRemoteCalls, 0)
  deepStrictEqual(reconcile.listReasons, ['initialize', 'restart', 'orphan_intent', 'missing_callback'])
  deepStrictEqual(reconcile.readReasons, ['restart', 'orphan_intent', 'missing_callback', 'verify_terminal'])
  deepStrictEqual(reconcile.claimKey, ['cycleId', 'laneId', 'attemptId', 'deadline'])
  strictEqual(reconcile.claim, 'ATOMIC_ONCE_BEFORE_FIRST_PAGE')
  strictEqual(reconcile.deadline, 'ORIGINAL_INTENT_DEADLINE')
  strictEqual(reconcile.pageBudget, 'SHARED_LIST_AND_READ')
  strictEqual(reconcile.chargePage, 'ATOMIC_BEFORE_EACH_REQUEST')
  deepStrictEqual(reconcile.beforeRead, ['CURRENT_LEASE', 'BOUND_ATTEMPT', 'COMMITTED_READ_INTENT'])
  strictEqual(reconcile.advanceBothCursors, 'AFTER_COMPLETE_PAGE_MERGED_BY_ITEM_ID')
  strictEqual(reconcile.gapOrTimeoutOrAmbiguity, 'FREEZE_WITHOUT_REDISPATCH')
  shape('bridge.PageRequest', 'deadline: string', 'pageLimit: number', 'pageNumber: number')
  shape('bridge.ReadReason', 'typeof BRIDGE_RECONCILIATION.readReasons')
  shape('bridge.ListReason', 'typeof BRIDGE_RECONCILIATION.listReasons')
  shape('bridge.ClaimedPage', 'PageRequest & Attempt', 'clientRequestId: string', 'claimRef: string')
  shape('bridge.ThreadListRequest', "reason: 'initialize'", "ClaimedPage<Exclude<ListReason, 'initialize'>>")
  shape('bridge.ThreadReadRequest', 'ClaimedPage<ReadReason>', 'pendingRead: true;', "readIntent: Intent<'READ'>",
    'messages: Position', 'activity: Position')
  shape('runtime.Cursors', 'pendingRead: boolean')
  shape('runtime.RuntimeAttempt', 'cursors: Cursors')
  shape('bridge.T3Bridge', 't3_thread_list(request: ThreadListRequest', 't3_thread_read(request: ThreadReadRequest)')
  ok(!spec.BRIDGE_TOOLS.includes('task_status'), '健康路径不得查询远端任务状态')

  // 签发、扣页、归并分别留痕；首次列表耗尽后，即使还没有 READ 意图也可恢复。
  const ledger = spec.STORE_PROTOCOL.reconciliation
  strictEqual(spec.STORE_PROTOCOL.lock, 'PROJECT_MUTEX')
  deepStrictEqual(ledger, {
    scope: 'projectId', claimKey: reconcile.claimKey, immutable: ['claimRef', 'clientRequestId', 'pageLimit'],
    claim: 'ISSUE_ONCE_UNDER_PROJECT_LOCK', pageKey: ['claimRef', 'pageNumber'],
    pageBudget: reconcile.pageBudget, charge: 'COMMIT_NEXT_PAGE_ONCE_BEFORE_REQUEST',
    requirePreviousPageMerged: true, deadlineExclusive: true, gapOrTimeoutOrAmbiguity: reconcile.gapOrTimeoutOrAmbiguity,
  })
  shape('store.StoreLocalDecision', '| StoreReconciliationClaim', '| StoreReconciliationPage', '| PageMerged')
  shape('store.ClaimRequest', "Omit<StoreReconciliationClaim, 'claimRef'> & Readonly<{ claimRef?: never }>")
  shape('store.ListReason', "Exclude<Parameters<T3Bridge['t3_thread_list']>[0]['reason'], 'initialize'>")
  shape('store.ReadReason', "Parameters<T3Bridge['t3_thread_read']>[0]['reason']")
  shape('store.StoreReconciliationClaim', "type: 'RECONCILIATION_CLAIM'", 'cycleId: string', 'laneId: string',
    'attemptId: string', 'deadline: StoreTime', 'claimRef: string', 'clientRequestId: string', 'pageLimit: number')
  shape('store.StoreReconciliationPage', "Omit<StoreReconciliationClaim, 'type'> & Readonly<{",
    "type: 'RECONCILIATION_PAGE'", 'pageNumber: number', "kind: 'LIST'; reason: ListReason",
    "kind: 'READ'; reason: ReadReason; readEffectId: string")
  shape('store.PageMerged', "Pick<StoreReconciliationPage, 'claimRef' | 'pageNumber'>", "type: 'RECONCILIATION_PAGE_MERGED'")
  objectShape('store.StoreResult', "| Readonly<{ status: 'REJECTED'", "'CLAIM_TAKEN'", "'PAGE_ALREADY_CHARGED'",
    "'RECONCILIATION_EXPIRED'", "'RECONCILIATION_EXHAUSTED'", "'RECONCILIATION_UNCERTAIN'")
}

function verifyBudget() {
  // R08：低计数下 warn 可触发预警，而随后的 ok 不能与历史预警阶段拼成新快照。
  const { serverFloor, projection, meters } = spec.LIFECYCLE_BUDGET_POLICY
  deepStrictEqual(serverFloor, { ok: 0, warn: 75, rotate_required: 100 })
  deepStrictEqual(meters, ['calls', 'assistantTurns', 'inputTokens'])
  const levels = spec.BUDGET_WATERMARKS
  deepStrictEqual(levels.map(row => [row.percent, row.stage]), [
    [70, 'NORMAL'], [75, 'WARN_75'], [85, 'RELAY_85'], [100, 'HARD_STOP'],
  ])
  for (const row of levels) {
    deepStrictEqual(meters.map(meter => row[meter]), [row.percent, row.percent, row.percent * 2500])
  }
  const warn = definitions('autopilot-state').budget.allOf.find(rule => rule.if.properties?.stage.const === 'WARN_75')
  const triggers = warn.then.allOf.find(rule => rule.anyOf).anyOf
  strictEqual(triggers[0].properties.handoffStatus.const, 'warn')
  for (const meter of meters) {
    strictEqual(triggers[1].anyOf.find(rule => rule.properties[meter]).properties[meter].minimum, levels[1][meter])
  }
  strictEqual(projection.sampleRisk, 'MAX_METERS_AND_SERVER_FLOOR')
  strictEqual(projection.highestRisk, 'MAX_HISTORY_AND_SAMPLE_RISK')
  for (const conflict of ['RISK_REGRESSION', 'COUNTER_REGRESSION', 'INVALID_STAGE_SAMPLE_PAIR', 'REVIEW_PENDING']) {
    ok(projection.conflicts.includes(conflict), '未冻结采样冲突：' + conflict)
  }
  deepStrictEqual(projection.onConflict, {
    action: 'FREEZE_FOR_REVIEW', snapshot: 'KEEP_LAST_TRUSTED', ledger: 'APPEND_RAW_SAMPLE', automaticThaw: false,
  })
  strictEqual(projection.enforceLimitsDuringReview, true)
  shape('lifecycle.AutopilotLifecycle', 'assessBudget(input: LifecycleBudgetInput): LifecycleBudgetDecision')
  shape('lifecycle.LifecycleBudgetHistory', "highestRisk: 0 | Watermark['percent']",
    'lastTrusted: TrustedBudget | null', 'reviewPending: boolean')
  shape('lifecycle.LifecycleBudgetInput', 'sample: BudgetSample', 'previous: LifecycleBudgetHistory | null')
  objectShape('lifecycle.LifecycleBudgetDecision', "| (Projection['onConflict'] & Readonly<{",
    "reason: Projection['conflicts'][number]", 'sample: BudgetSample',
    'history: LifecycleBudgetHistory & Readonly<{ reviewPending: true }>')
  shape('lifecycle.AcceptedBudget', "stage: B['stage']", "highestRisk: B['percent']", 'reviewPending: false')
  shape('lifecycle.BudgetSample', "Readonly<Omit<RuntimeBudget, 'stage'>>")
  shape('runtime.BudgetSample', 'contextHeadroom: number', 'measuredAt: Utc')
  shape('events.EventPayloads',
    "'budget.sampled': Pick<Attempt['budget'], 'calls' | 'assistantTurns' | 'inputTokens' | 'stage' | 'measuredAt'>;")
  shape('store.StoreLocalDecision', '| StoreBudgetSample')
  shape('store.StoreBudgetSample', "type: 'BUDGET_SAMPLE'", 'attemptId: string', 'sessionRef: string',
    "sample: LifecycleBudgetInput['sample']", '}> & LifecycleBudgetDecision')
  deepStrictEqual(spec.STORE_PROTOCOL.budget, {
    key: ['attemptId', 'sessionRef'], ledger: 'APPEND_RAW_SAMPLE_AND_DECISION',
    recovery: 'LAST_VALIDATED_HISTORY_IN_JOURNAL_ORDER', onConflict: projection.onConflict.snapshot,
    automaticThaw: projection.onConflict.automaticThaw, enforceLimitsDuringReview: projection.enforceLimitsDuringReview,
  })
}

function verifyRoutes() {
  // 逐层核对路由、操作、请求和成功响应，不能只证明最终的类型声明存在。
  shape('api.ApiContract', '[R in keyof Operations]', "request: Context<R> & Operations[R]['request']",
    "response: Operations[R]['response']")
  objectShape('api.Endpoint', '= Readonly<{', 'request: Readonly<Request>;', 'response: Success | ApiError;')
  objectShape('api.Response', '= Readonly<{', 'status: S;', 'headers: Readonly<{ ETag: string }>;', 'body: Readonly<T>;')
  shape('api.ApiError', '[S in keyof ErrorCategories]', 'status: S;', 'category: ErrorCategories[S];')
  shape('api.Read', "= Endpoint<'observer', { query: Readonly<Q> }, Response<T>>;")
  shape('api.Operations', "'GET /api/v1/cycles/:id': Endpoint<'observer', unknown, Response<Snapshot>>;",
    "'GET /api/v1/cycles/:id/events': Endpoint<'observer', StreamRequest, StreamResponse>;",
    "'GET /api/v1/cycles/:id/audit': Read<{ after: number; through?: number; limit?: number;" +
      " category?: EventEnvelope['type']; laneId?: string; }, Audit>;")
  strictEqual(new Set(spec.API_ROUTES).size, spec.API_ROUTES.length, '路由不能重复')
  deepStrictEqual(declarations.get('api.Operations').match(/' (?:GET|POST|PUT|DELETE) [^']+' :/g),
    spec.API_ROUTES.map(route => tokens("'" + route + "':").trim()), '公开路由与操作声明不一致')
}

// R11、R3-M1：四个集合均可在首建前读空页，条目、查询缓存和蓝图版本不能替代集合版本。
function verifyCollections() {
  shape('api.PageRequest', '= { cursor?: string; limit?: number };')
  shape('api.BlueprintQuery', '= PageRequest & {')
  objectShape('api.Page', '= {', 'items: readonly Readonly<T>[];', 'nextCursor: string | null')
  shape('api.CatalogPage', '= Page<T> & { collectionRevision: number };')
  shape('api.Resource', 'revision: number')
  shape('api.Command', "= Endpoint<P, { headers: Readonly<{ 'If-Match': string }>;" +
    ' body: Readonly<B & { clientRequestId: string; expectedRevision: number }>; }, Success>;')
  shape('api.Accepted', '= Response<T & { actionId: string }, 202>;')
  shape('api.CreateCatalogVersion', "= Command<'editor', B, Response<Resource & { immutable: true }, 201>>;")
  shape('api.ErrorCategories', "409: 'state_conflict' | 'request_id_conflict';", "412: 'stale_version';",
    "422: 'invalid_structure' | 'invalid_semantics';")
  objectShape('api.Operations', '= {',
    "'GET /api/v1/blueprints': Read<BlueprintQuery, CatalogPage<Summary>>;",
    "'POST /api/v1/blueprints': Command<'editor', { blueprint: Blueprint }, Response<Resource, 201>>;",
    "'GET /api/v1/cycles': Read<PageRequest, CatalogPage<CycleId>>;",
    "'POST /api/v1/cycles': Command<'operator', { blueprint: Resource; baseRevision: string;" +
      " bindings: Bindings; mode: Mode; authorizationRef: string; }, Accepted<CycleId>>;",
    "'GET /api/v1/templates': Read<CatalogQuery, CatalogPage<TemplateMetadata>>;",
    "'GET /api/v1/presets': Read<CatalogQuery, CatalogPage<Preset & Resource>>;",
    "'POST /api/v1/templates': CreateCatalogVersion<{ blueprint: Document }>;",
    "'POST /api/v1/presets': CreateCatalogVersion<{ preset: Preset }>;")
  for (const [id, body] of declarations) {
    if (id.startsWith('api.')) ok(!body.includes(' validationDigest '), id + ' 含无来源校验摘要')
  }
}

function verifyViews() {
  // R09：审批号在路径中；审批版本与周期命令版本独立，重连不依赖旧事件。
  shape('api.Approval', 'ApprovalBinding &', 'action: string', 'paths: readonly string[]', 'changeSummary: string')
  objectShape('api.Snapshot', '= CycleId & {', 'approvals: readonly Approval[];')
  shape('api.ApprovalDecision', "Pick<ApprovalBinding, 'nodeId' | 'attemptId' | 'actionDigest' | 'scopeDigest'>",
    "approvalRevision: ApprovalBinding['revision']")
  shape('api.Operations', "'POST /api/v1/cycles/:id/approvals/:approval/decision': Command<'approver', ApprovalDecision," +
    " Response<{ receiptId: string; consumed: true }>>;")
  shape('view-models.MissionControls', 'approvals: readonly (ApprovalBinding &',
    "status: 'expired' | 'changed' | 'consumed'; readonly approve: Blocked; readonly reject: Blocked")

  // R10：退役不自动进入通过分子。统计按底层会话去重，不能从交接分页计算。
  const metrics = definitions('autopilot-state').metrics
  strictEqual(metrics.if.properties.terminated.const, 0)
  strictEqual(metrics.then.properties.passed.const, 0)
  strictEqual(spec.LIFECYCLE_AUDIT.metrics.noTerminations, metrics.then.properties.passRate.const)
  strictEqual(spec.LIFECYCLE_AUDIT.metrics.unit, 'DISTINCT_UNDERLYING_SESSION')
  strictEqual(spec.LIFECYCLE_AUDIT.metrics.passRate, 'passed / terminated')
  ok(spec.LIFECYCLE_AUDIT.metrics.passRequires.includes('SESSION_PASS'))
  shape('runtime.Metrics', 'terminated: 0; passed: 0; passRate: null')
  objectShape('api.Audit', '= {', "counts: Readonly<AutopilotState['metrics']>;", 'attempts: readonly AuditAttempt[];')
  const flags = ['countedAsTerminated: boolean;', 'countedAsPassed: boolean;']
  objectShape('api.AuditAttempt', "= Readonly<Pick<Attempt, 'attemptId' | 'status'> & " +
    "Pick<Attempt['evidence'], 'engineering' | 'sessionVerdict'> & {", ...flags)
  shape('view-models.AuditViewModel', "counts: Readonly<AutopilotState['metrics']>")
  objectShape('view-models.AuditViewModel', 'attempts: readonly {',
    "attemptId: Attempt['attemptId']", "engineering: Attempt['evidence']['engineering']",
    "sessionVerdict: Attempt['evidence']['sessionVerdict']", ...flags)

  // R12：复用同一个测试载荷，未知明细与已核实的空列表在快照和抽屉中都可区分。
  const laneStatus = "status: AutopilotState['lanes'][number]['status']"
  const tests = "readonly EventEnvelope<'test.completed'>['payload'][]"
  objectShape('events.EventPayloads', "'test.completed': {", 'uncovered: readonly string[] | null;')
  objectShape('api.Snapshot', 'lanes: readonly Readonly<{', laneStatus, 'tests: ' + tests + ' | null;',
    "budget: EventEnvelope<'budget.sampled'>['payload'];")
  shape('view-models.Tests', 'Projection<' + tests + '> | null')
  shape('view-models.Lane', laneStatus, 'tests: Tests')
  shape('view-models.EvidenceDrawer', 'tests: Tests')
  shape('view-models.MissionControls', 'lanes: readonly Lane<Control>[]')
  shape('view-models.MissionViewModel', 'drawer: EvidenceDrawer | null', 'MissionControls<Availability>')

  // 模板与蓝图分开定位版本；绑定错误归入结构组，但保留原分类和字段指针。
  shape('templates-catalog.VersionRef', 'id: string', 'revision: number')
  shape('templates-catalog.TemplateMetadata', "source: 'team'; readonly blueprintRef: VersionRef")
  shape('view-models.WorkbenchViewModel', "selectedTemplate: Pick<TemplateMetadata, 'id' | 'revision'> | null")
  deepStrictEqual(spec.BLUEPRINT_CHECK_GROUPS, { structure: 'structure', authorization: 'authorization', binding: 'structure' })
  shape('blueprint.BlueprintCheckIssue', "category: 'structure' | 'authorization' | 'binding'", 'pointer: string')
  shape('api.CheckResult', 'issues: readonly BlueprintCheckIssue[]')
  shape('view-models.BlueprintIssueLocation', "Pick<BlueprintCheckIssue, 'pointer'>",
    "C extends 'binding' ? 'structure' : C", 'sourceCategory: C')
  shape('view-models.IssueLocation', '= BlueprintIssueLocation | {')
  shape('view-models.Validation', 'issues: readonly (IssueLocation & {')
  shape('view-models.EditorViewModel', 'validation: Validation | null')
}

// 只检查卡表的声明路径；实体、链接和历史占位由范围预检负责。
function pathKey(path) {
  const key = path.normalize('NFKC').toLowerCase().replaceAll('\\', '/').replace(/\/$/, '')
  const parts = key.split('/')
  const valid = parts.every(part => /^[a-z0-9_-][a-z0-9._-]*$/.test(part) && !part.endsWith('.'))
  ok(parts[0] === 'orchestrator' && parts.length > 1 && valid, '任务卡路径无效：' + path)
  // 末尾补齐分隔符，避免把同前缀的兄弟目录误判成父子目录。
  return key + '/'
}

function verifyCards(cards) {
  strictEqual(cards.length, 18, '应包含 M00 至 M17 共 18 张任务卡')
  const paths = []
  for (const [index, card] of cards.entries()) {
    const id = 'M' + String(index).padStart(2, '0')
    strictEqual(card.id, id, '任务卡缺失或顺序不符：' + id)
    if (index === 0) strictEqual(card.paths.length, 5, 'M00 的独占路径数量不符')
    else cardDirectory(card)
    for (const path of card.paths) {
      const key = pathKey(path)
      for (const other of paths) {
        ok(!key.startsWith(other.key) && !other.key.startsWith(key),
          '任务卡路径相交：' + other.id + ' ' + other.path + ' 与 ' + id + ' ' + path)
      }
      paths.push({ id, path, key })
    }
  }
  strictEqual(paths.length, 22, '任务卡应声明 22 项独占路径')
}

async function verify() {
  const { values, types } = await verifyExports()
  verifyEnum('节点类型', spec.NODE_TYPES, definitions('workflow-blueprint').node.properties.type.enum, 13)
  verifyLifecycle()
  verifyRecovery()
  verifyExecution()
  verifyContinuity()
  verifyReconciliation()
  verifyBudget()
  verifyRoutes()
  verifyCollections()
  verifyViews()
  verifyCards(spec.CARDS)
  deepStrictEqual(spec.BUILTIN_TEMPLATES, [
    { id: 'quick-fix', name: '单路快修' },
    { id: 'parallel-4', name: '4 路并行开发 + 串行构建' },
    { id: 'unattended-16', name: '16 路全自动无人值守闭环' },
    { id: 'cross-model-review', name: '多模型交叉审查' },
  ].map(template => ({ ...template, source: 'builtin', revision: 1 })),
  '内置模板的标识、名称、来源、版本或顺序与目录约定不符')
  console.log('M00 契约验证通过：12 个模块，' + values + ' 个值导出，' + types + ' 个类型导出，' +
    'R01–R12 结构与协议不变量，跨代订阅、附账恢复、四类集合版本、嵌套冻结及绑定定位，13 种节点，10 个阶段，' +
    '18 张卡的 22 项路径两两无交集，4 个内置模板。')
}

await verify()
