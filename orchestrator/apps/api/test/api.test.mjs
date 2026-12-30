import assert from 'node:assert/strict'
import { test } from 'node:test'
import { API_ROUTES, createApi, createMemoryStore } from '../src/index.mjs'

const PROJECT = 'proj-api-1'
const BASE_BP = { id: 'bp-draft', nodes: [{ id: 'n1', type: 'Worker' }], edges: [] }

function makeHandlers(overrides = {}) {
  return {
    inspectBlueprint: ({ blueprint }) => ({
      name: blueprint.name ?? 'demo-blueprint',
      tags: blueprint.tags ?? ['core'],
      laneCount: 1,
      scopeCount: 1,
      roles: ['Worker'],
      models: ['gpt-6.3-astra'],
      parallelism: 1,
      risk: 'low',
    }),
    encode: ({ blueprint, format }) => (format === 'yaml' ? 'name: demo-blueprint\n' : JSON.stringify(blueprint)),
    decode: ({ input }) => JSON.parse(input),
    draft: ({ body }) => ({
      candidate: { ...BASE_BP, name: body.goal },
      permissionChanges: ['write:src'],
    }),
    check: () => ({
      issues: [],
      diagnostics: [],
      conflicts: [],
      capabilityGaps: [],
    }),
    templateMetadata: ({ document, resource }) => ({
      ...resource,
      name: document.blueprint.name ?? 'tpl',
      tags: ['core'],
      type: 'Worker',
    }),
    validatePreset: ({ preset }) => preset.role === 'Worker',
    capabilities: () => ({
      revision: 3,
      source: 'mcp',
      crossProvider: true,
      completionNotifications: true,
      routeEvidence: true,
      meteringEvidence: true,
      gaps: [],
      targets: [{ providerInstanceId: 'codex', model: 'gpt-6.3-astra', options: { reasoningEffort: ['ultra'] } }],
    }),
    admit: () => true,
    diagnosis: ({ snapshot, query }) => ({
      incidentId: query.incidentId,
      reason: 'STATE',
      manualResetRequired: true,
      openedAt: '2026-12-31T00:00:00Z',
      affectedLaneIds: snapshot.lanes.map(l => l.laneId),
      pendingActionIds: [],
      pausePending: false,
      repairEvidenceDigests: [],
    }),
    audit: () => ({
      counts: {
        started: 1, running: 0, terminated: 0, passed: 0, passRate: 1,
        missingEvidence: 0, hardViolations: 0, relays: 0,
        duplicatesPrevented: 0, duplicateDispatches: 0, localBlocks: 0, redactedFields: 0,
      },
      attempts: [],
      evidence: [],
      handoffs: [],
      nextAfter: null,
    }),
    ...overrides,
  }
}

async function startServer({ authorize = () => true, handlers = makeHandlers(), events, maxBodyBytes, now } = {}) {
  const store = createMemoryStore()
  const api = createApi({ projectId: PROJECT, authorize, store, handlers, events, maxBodyBytes, now })
  const server = await api.listen()
  return { api, store, ...server }
}

async function request(origin, method, path, { body, headers = {} } = {}) {
  const res = await fetch(origin + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  })
  const text = await res.text()
  const contentType = res.headers.get('content-type') ?? ''
  return {
    status: res.status,
    etag: res.headers.get('etag'),
    headers: res.headers,
    body: contentType.includes('application/json') ? JSON.parse(text) : text,
  }
}

function assertErrorBody(body, category) {
  assert.equal(body.category, category)
  assert.ok(body.pointer === null || typeof body.pointer === 'string')
  assert.deepEqual(body.visibleNodeIds, [])
  assert.equal(typeof body.suggestion, 'string')
  assert.ok(body.suggestion.length > 0)
  assert.equal(typeof body.correlationId, 'string')
  assert.ok(body.correlationId.length > 0)
}

test('仅绑定 127.0.0.1 动态端口并拦截跨站 Origin（403）', async () => {
  const srv = await startServer()
  try {
    const url = new URL(srv.origin)
    assert.equal(url.hostname, '127.0.0.1')
    assert.ok(Number(url.port) > 0)
    assert.equal(API_ROUTES.length, 28)

    const ok = await request(srv.origin, 'GET', '/api/v1/blueprints')
    assert.equal(ok.status, 200)
    assert.equal(ok.body.collectionRevision, 0)
    assert.deepEqual(ok.body.items, [])
    assert.ok(ok.etag)

    const cross = await request(srv.origin, 'GET', '/api/v1/blueprints', {
      headers: { Origin: 'http://evil.example' },
    })
    assert.equal(cross.status, 403)
    assertErrorBody(cross.body, 'forbidden')
  } finally {
    await srv.close()
  }
})

test('蓝图、模板、预设、周期拥有各自独立的 collectionRevision 及游标失效 412', async () => {
  const srv = await startServer()
  try {
    // 蓝图创建推进 blueprints collectionRevision，不影响其他集合
    const bpList0 = await request(srv.origin, 'GET', '/api/v1/blueprints')
    const bp1 = await request(srv.origin, 'POST', '/api/v1/blueprints', {
      headers: { 'If-Match': bpList0.etag },
      body: { clientRequestId: 'c-bp-1', expectedRevision: 0, blueprint: { ...BASE_BP, name: 'one' } },
    })
    assert.equal(bp1.status, 201)

    const bpList1 = await request(srv.origin, 'GET', '/api/v1/blueprints?limit=1')
    assert.equal(bpList1.body.collectionRevision, 1)
    assert.equal((await request(srv.origin, 'GET', '/api/v1/templates')).body.collectionRevision, 0)
    assert.equal((await request(srv.origin, 'GET', '/api/v1/presets')).body.collectionRevision, 0)
    assert.equal((await request(srv.origin, 'GET', '/api/v1/cycles')).body.collectionRevision, 0)

    // 筛选不改变 collectionRevision
    const filtered = await request(srv.origin, 'GET', '/api/v1/blueprints?state=draft&tags=core')
    assert.equal(filtered.body.collectionRevision, 1)

    // 创建第二份蓝图，使第一页产生的游标失效并返回 412
    const bp2 = await request(srv.origin, 'POST', '/api/v1/blueprints', {
      headers: { 'If-Match': bpList1.etag },
      body: { clientRequestId: 'c-bp-2', expectedRevision: 1, blueprint: { ...BASE_BP, name: 'two' } },
    })
    assert.equal(bp2.status, 201)
    const page1 = await request(srv.origin, 'GET', '/api/v1/blueprints?limit=1')
    assert.ok(page1.body.nextCursor)
    assert.equal(page1.body.collectionRevision, 2)

    // 发布 bp1 推进 blueprints collectionRevision 到 3
    const pub = await request(srv.origin, 'POST', `/api/v1/blueprints/${bp1.body.id}/publish`, {
      headers: { 'If-Match': bp1.etag },
      body: { clientRequestId: 'c-pub-1', expectedRevision: 1, draftRevision: 1 },
    })
    assert.equal(pub.status, 200)
    assert.equal(pub.body.frozen, true)

    const staleCursor = await request(srv.origin, 'GET', `/api/v1/blueprints?limit=1&cursor=${encodeURIComponent(page1.body.nextCursor)}`)
    assert.equal(staleCursor.status, 412)
    assertErrorBody(staleCursor.body, 'stale_version')

    // 模板创建只推进 templates collectionRevision
    const tplList0 = await request(srv.origin, 'GET', '/api/v1/templates')
    const tpl1 = await request(srv.origin, 'POST', '/api/v1/templates', {
      headers: { 'If-Match': tplList0.etag },
      body: {
        clientRequestId: 'c-tpl-1',
        expectedRevision: 0,
        blueprint: { id: bp1.body.id, revision: 1, blueprint: { ...BASE_BP, name: 'one' } },
      },
    })
    assert.equal(tpl1.status, 201)
    assert.equal(tpl1.body.immutable, true)
    assert.equal((await request(srv.origin, 'GET', '/api/v1/templates')).body.collectionRevision, 1)
    assert.equal((await request(srv.origin, 'GET', '/api/v1/presets')).body.collectionRevision, 0)
    assert.equal((await request(srv.origin, 'GET', '/api/v1/cycles')).body.collectionRevision, 0)

    // 预设创建只推进 presets collectionRevision
    const preList0 = await request(srv.origin, 'GET', '/api/v1/presets')
    const pre1 = await request(srv.origin, 'POST', '/api/v1/presets', {
      headers: { 'If-Match': preList0.etag },
      body: {
        clientRequestId: 'c-pre-1',
        expectedRevision: 0,
        preset: {
          name: 'worker-preset',
          tags: ['core'],
          role: 'Worker',
          promptTemplate: 'do {{task}}',
          budgetPolicy: { maxCalls: 10 },
          goal: 'ship feature',
          acceptance: ['tests pass'],
        },
      },
    })
    assert.equal(pre1.status, 201)
    assert.equal((await request(srv.origin, 'GET', '/api/v1/presets')).body.collectionRevision, 1)
    assert.equal((await request(srv.origin, 'GET', '/api/v1/cycles')).body.collectionRevision, 0)

    // 周期创建只推进 cycles collectionRevision
    const cycList0 = await request(srv.origin, 'GET', '/api/v1/cycles')
    const cyc1 = await request(srv.origin, 'POST', '/api/v1/cycles', {
      headers: { 'If-Match': cycList0.etag },
      body: {
        clientRequestId: 'c-cyc-1',
        expectedRevision: 0,
        blueprint: { id: bp1.body.id, revision: pub.body.revision },
        baseRevision: 'rev-base-1',
        bindings: { env: 'local' },
        mode: 'real',
        authorizationRef: 'auth-1',
      },
    })
    assert.equal(cyc1.status, 202)
    assert.ok(cyc1.body.cycleId && cyc1.body.actionId)
    assert.equal((await request(srv.origin, 'GET', '/api/v1/cycles')).body.collectionRevision, 1)
    assert.equal((await request(srv.origin, 'GET', '/api/v1/templates')).body.collectionRevision, 1)
    assert.equal((await request(srv.origin, 'GET', '/api/v1/presets')).body.collectionRevision, 1)
  } finally {
    await srv.close()
  }
})

test('ETag/If-Match 412、clientRequestId 键序无关去重与同号异内容 409', async () => {
  const srv = await startServer()
  try {
    const empty = await request(srv.origin, 'GET', '/api/v1/blueprints')

    // 缺少 If-Match -> 412
    const missing = await request(srv.origin, 'POST', '/api/v1/blueprints', {
      body: { clientRequestId: 'r-miss', expectedRevision: 0, blueprint: { ...BASE_BP, name: 'x' } },
    })
    assert.equal(missing.status, 412)
    assertErrorBody(missing.body, 'stale_version')

    // 正常创建
    const created = await request(srv.origin, 'POST', '/api/v1/blueprints', {
      headers: { 'If-Match': empty.etag },
      body: { clientRequestId: 'r-idem-1', expectedRevision: 0, blueprint: { name: 'alpha', nodes: [{ type: 'Worker', id: 'n1' }], edges: [], id: 'bp-1' } },
    })
    assert.equal(created.status, 201)

    // 同号同规范内容（对象键序不同，即使集合版本已推进且 If-Match 是旧标签）复用原受理结果
    const replay = await request(srv.origin, 'POST', '/api/v1/blueprints', {
      headers: { 'If-Match': empty.etag },
      body: {
        blueprint: { id: 'bp-1', edges: [], nodes: [{ id: 'n1', type: 'Worker' }], name: 'alpha' },
        expectedRevision: 0,
        clientRequestId: 'r-idem-1',
      },
    })
    assert.equal(replay.status, 201)
    assert.deepEqual(replay.body, created.body)

    // 同号异内容 -> 409 request_id_conflict
    const conflict = await request(srv.origin, 'POST', '/api/v1/blueprints', {
      headers: { 'If-Match': empty.etag },
      body: { clientRequestId: 'r-idem-1', expectedRevision: 0, blueprint: { ...BASE_BP, name: 'beta' } },
    })
    assert.equal(conflict.status, 409)
    assertErrorBody(conflict.body, 'request_id_conflict')

    // 新命令使用过期版本 -> 412
    const stale = await request(srv.origin, 'POST', '/api/v1/blueprints', {
      headers: { 'If-Match': empty.etag },
      body: { clientRequestId: 'r-new-stale', expectedRevision: 0, blueprint: { ...BASE_BP, name: 'gamma' } },
    })
    assert.equal(stale.status, 412)
    assertErrorBody(stale.body, 'stale_version')
  } finally {
    await srv.close()
  }
})

test('403/422 规范错误体与核心路由完整链路（导出、校验、审批、暂停/恢复、取消、返工、诊断、复位、审计）', async () => {
  const denied = await startServer({ authorize: ({ permission }) => permission === 'observer' })
  try {
    const res403 = await request(denied.origin, 'POST', '/api/v1/validate', {
      body: { blueprint: BASE_BP, draftSeq: 1, bindings: {}, baseRevision: 'b1' },
    })
    assert.equal(res403.status, 403)
    assertErrorBody(res403.body, 'forbidden')
  } finally {
    await denied.close()
  }

  const srv = await startServer({ maxBodyBytes: 4096 })
  try {
    // 422 invalid_structure（非法 JSON、未知查询参数、缺少 clientRequestId）
    const badJson = await request(srv.origin, 'POST', '/api/v1/validate', { body: '{bad json' })
    assert.equal(badJson.status, 422)
    assertErrorBody(badJson.body, 'invalid_structure')

    const badQuery = await request(srv.origin, 'GET', '/api/v1/blueprints?unknownParam=1')
    assert.equal(badQuery.status, 422)
    assertErrorBody(badQuery.body, 'invalid_structure')

    const noReqId = await request(srv.origin, 'POST', '/api/v1/blueprints', {
      body: { expectedRevision: 0, blueprint: BASE_BP },
    })
    assert.equal(noReqId.status, 422)
    assertErrorBody(noReqId.body, 'invalid_structure')

    // 校验、范围检查、导入预览、草稿、导出
    const val = await request(srv.origin, 'POST', '/api/v1/validate', {
      body: { blueprint: BASE_BP, draftSeq: 5, bindings: {}, baseRevision: 'base-1' },
    })
    assert.equal(val.status, 200)
    assert.equal(val.body.draftSeq, 5)

    const scopeChk = await request(srv.origin, 'POST', '/api/v1/scopes/check', {
      body: { blueprint: BASE_BP, draftSeq: 6, bindings: {}, baseRevision: 'base-1' },
    })
    assert.equal(scopeChk.status, 200)

    const bpList0 = await request(srv.origin, 'GET', '/api/v1/blueprints')
    const created = await request(srv.origin, 'POST', '/api/v1/blueprints', {
      headers: { 'If-Match': bpList0.etag },
      body: { clientRequestId: 'c1', expectedRevision: 0, blueprint: { ...BASE_BP, name: 'v1' } },
    })
    const doc = await request(srv.origin, 'GET', `/api/v1/blueprints/${created.body.id}`)
    assert.equal(doc.status, 200)
    assert.equal(doc.body.blueprint.name, 'v1')

    const exp = await request(srv.origin, 'GET', `/api/v1/blueprints/${created.body.id}/export?revision=1&format=yaml`)
    assert.equal(exp.status, 200)
    assert.equal(exp.body.format, 'yaml')

    const imp = await request(srv.origin, 'POST', '/api/v1/blueprints/import', {
      body: {
        format: 'json',
        input: JSON.stringify({ ...BASE_BP, name: 'v2' }),
        compareTo: { id: created.body.id, revision: 1 },
      },
    })
    assert.equal(imp.status, 200)
    assert.ok(imp.body.differences.some(d => d.pointer === '/name' && d.change === 'replace'))

    // 422 invalid_semantics：未发布蓝图不能启动周期
    const cycList0 = await request(srv.origin, 'GET', '/api/v1/cycles')
    const unpubStart = await request(srv.origin, 'POST', '/api/v1/cycles', {
      headers: { 'If-Match': cycList0.etag },
      body: {
        clientRequestId: 'cs-bad',
        expectedRevision: 0,
        blueprint: { id: created.body.id, revision: 1 },
        baseRevision: 'b1',
        bindings: {},
        mode: 'mock',
        authorizationRef: 'auth-1',
      },
    })
    assert.equal(unpubStart.status, 422)
    assertErrorBody(unpubStart.body, 'invalid_semantics')

    // 注入运行快照以覆盖 pause/resume/cancel/rework/decision/audit/diagnosis/reset
    const snap = {
      cycleId: 'cyc-live',
      mode: 'mock',
      blueprint: { id: created.body.id, revision: 1 },
      baseRevision: 'base-1',
      phase: 'RUNNING',
      revision: 2,
      seq: 4,
      fence: 1,
      scheduling: { state: 'running', inFlight: 0 },
      incidentId: null,
      approvals: [{
        approvalId: 'apr-1',
        nodeId: 'n1',
        attemptId: 'att-1',
        actionDigest: 'ad-1',
        scopeDigest: 'sd-1',
        expiresAt: '2099-01-01T00:00:00Z',
        revision: 7,
        action: 'write',
        paths: ['src/a.js'],
        changeSummary: 'add file',
      }],
      lanes: [{
        laneId: 'lane-1',
        nodeId: 'n1',
        attemptId: 'att-1',
        status: 'RUNNING',
        tests: null,
        budget: { calls: 1, assistantTurns: 1, inputTokens: 10, stage: 'NORMAL', measuredAt: '2026-12-31T00:00:00Z' },
        cancellation: 'none',
      }],
    }
    await srv.store.recordSnapshot(PROJECT, snap)

    const g1 = await request(srv.origin, 'GET', '/api/v1/cycles/cyc-live')
    assert.equal(g1.status, 200)
    const apr = await request(srv.origin, 'POST', '/api/v1/cycles/cyc-live/approvals/apr-1/decision', {
      headers: { 'If-Match': g1.etag },
      body: {
        clientRequestId: 'dec-1', expectedRevision: 2,
        nodeId: 'n1', attemptId: 'att-1', actionDigest: 'ad-1', scopeDigest: 'sd-1',
        approvalRevision: 7, decision: 'approve',
      },
    })
    assert.equal(apr.status, 200)
    assert.equal(apr.body.consumed, true)

    const pause = await request(srv.origin, 'POST', '/api/v1/cycles/cyc-live/pause', {
      headers: { 'If-Match': apr.etag },
      body: { clientRequestId: 'p-1', expectedRevision: 3, reason: 'manual' },
    })
    assert.equal(pause.status, 202)
    assert.equal(pause.body.state, 'paused')

    const resume = await request(srv.origin, 'POST', '/api/v1/cycles/cyc-live/resume', {
      headers: { 'If-Match': pause.etag },
      body: { clientRequestId: 'rs-1', expectedRevision: 4, reason: 'manual' },
    })
    assert.equal(resume.status, 202)

    const cancel = await request(srv.origin, 'POST', '/api/v1/cycles/cyc-live/lanes/lane-1/cancel', {
      headers: { 'If-Match': resume.etag },
      body: { clientRequestId: 'cn-1', expectedRevision: 5, attemptId: 'att-1' },
    })
    assert.equal(cancel.status, 202)
    assert.equal(cancel.body.cancellation, 'pending')

    const rework = await request(srv.origin, 'POST', '/api/v1/cycles/cyc-live/rework', {
      headers: { 'If-Match': cancel.etag },
      body: { clientRequestId: 'rw-1', expectedRevision: 6, attemptId: 'att-1', defectEvidenceRef: 'def-1', independentScope: ['src/b.js'] },
    })
    assert.equal(rework.status, 202)
    assert.equal(rework.body.fixRounds, 1)

    const audit = await request(srv.origin, 'GET', '/api/v1/cycles/cyc-live/audit?after=0')
    assert.equal(audit.status, 200)
    assert.equal(audit.body.counts.passed, 0)
    assert.equal(audit.body.counts.passRate, null)

    // 注入熔断快照覆盖 diagnosis 与 reset
    await srv.store.recordSnapshot(PROJECT, {
      ...snap, revision: 8, phase: 'CIRCUIT_OPEN', incidentId: 'inc-1',
    })
    const diag = await request(srv.origin, 'GET', '/api/v1/cycles/cyc-live/diagnosis?incidentId=inc-1')
    assert.equal(diag.status, 200)
    assert.equal(diag.body.manualResetRequired, true)
    const cycSnap = await request(srv.origin, 'GET', '/api/v1/cycles/cyc-live')
    const reset = await request(srv.origin, 'POST', '/api/v1/cycles/cyc-live/reset', {
      headers: { 'If-Match': cycSnap.etag },
      body: { clientRequestId: 'rst-1', expectedRevision: 8, incidentId: 'inc-1', manualReviewRef: 'rev-1', newBaseRevision: 'base-2' },
    })
    assert.equal(reset.status, 202)
    assert.equal(reset.body.originalIncidentPreserved, true)
  } finally {
    await srv.close()
  }
})

test('SSE 事件流：顺序投递、字段投影以及首包与流中 fence_changed 重同步', async () => {
  let mode = 'normal'
  const events = {
    async *stream(cursor) {
      if (mode === 'mid_fence') {
        yield {
          event: 'event',
          id: '1',
          data: {
            eventId: 'e1', seq: 1, cycleId: cursor.cycleId, revision: 1, fence: 2,
            type: 'progress.updated', occurredAt: '2026-12-31T00:00:00Z', source: 'mock',
            correlationId: 'c1', payload: { completedSteps: 1, totalSteps: 2 },
          },
        }
        return
      }
      yield {
        event: 'event',
        id: '1',
        data: {
          eventId: 'e1', seq: 1, cycleId: cursor.cycleId, revision: 1, fence: 1,
          type: 'progress.updated', occurredAt: '2026-12-31T00:00:00Z', source: 'mock',
          correlationId: 'c1', payload: { completedSteps: 1, totalSteps: 2, secret: 'drop-me' },
        },
      }
      yield { event: 'heartbeat', occurredAt: '2026-12-31T00:00:05Z' }
    },
  }

  const srv = await startServer({ events })
  try {
    await srv.store.recordSnapshot(PROJECT, {
      cycleId: 'cyc-sse',
      mode: 'mock',
      blueprint: { id: 'bp-1', revision: 1 },
      baseRevision: 'base-1',
      phase: 'RUNNING',
      revision: 1,
      seq: 0,
      fence: 1,
      scheduling: { state: 'running', inFlight: 0 },
      incidentId: null,
      approvals: [],
      lanes: [],
    })

    // 1) 正常流：只投影规范字段，不泄漏 secret
    const ok = await request(srv.origin, 'GET', '/api/v1/cycles/cyc-sse/events?after=0&fence=1')
    assert.equal(ok.status, 200)
    assert.match(ok.headers.get('content-type') ?? '', /^text\/event-stream/)
    assert.ok(ok.body.includes('id: 1\nevent: event\n'))
    assert.ok(ok.body.includes('"completedSteps":1'))
    assert.ok(!ok.body.includes('drop-me'))
    assert.ok(ok.body.includes('event: heartbeat\n'))

    // 2) 请求 fence 与快照不一致：直接输出 resync fence_changed
    const staleFence = await request(srv.origin, 'GET', '/api/v1/cycles/cyc-sse/events?fence=0', {
      headers: { 'Last-Event-ID': '0' },
    })
    assert.equal(staleFence.status, 200)
    assert.ok(staleFence.body.includes('event: resync\n'))
    assert.ok(staleFence.body.includes('"reason":"fence_changed"'))
    assert.ok(staleFence.body.includes('"next":"fetch_snapshot"'))

    // 3) 流中事件换代：输出 resync fence_changed 并终止流
    mode = 'mid_fence'
    const midFence = await request(srv.origin, 'GET', '/api/v1/cycles/cyc-sse/events?after=0&fence=1')
    assert.equal(midFence.status, 200)
    assert.ok(midFence.body.includes('event: resync\n'))
    assert.ok(midFence.body.includes('"reason":"fence_changed"'))
    assert.ok(!midFence.body.includes('id: 1\n'))
  } finally {
    await srv.close()
  }
})
