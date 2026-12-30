import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import test from 'node:test';
import { createAutopilot, fileStorage, validateSnapshot, versionOf } from '../autopilot.mjs';
import { createReservations } from '../lib/reservations.mjs';
import { preflight } from '../lib/preflight.mjs';
import { createSerialStages, runSerialGate } from '../lib/serial-gate.mjs';
import { wakeWatchdog } from '../lib/watchdog.mjs';

const mock = 'mock-placeholder';
const id = n => mock + '-' + n;
const hash = n => createHash('sha256').update(id(n)).digest('hex');
const at = '2026-12-30T00:00:00.000Z';
const deadline = '2026-12-30T01:00:00.000Z';
const expiresAt = '2026-12-30T02:00:00.000Z';
const budget = { calls: 8, assistantTurns: 8, inputTokens: 800, userTurns: 2, toolCalls: 7,
  handoffStatus: 'ok', stage: 'NORMAL', measuredAt: at, contextHeadroom: 10000 };
const evidence = { sameSession: true, compacted: false, historyModified: false, automationFailed: false,
  evidenceComplete: true, originVerified: true, writeAudit: 'PASS', engineering: 'PASS',
  sessionVerdict: 'PASS', reportDigest: hash(0) };
const gates = { writeAudit: 'PASS', build: 'PASS', smoke: 'PENDING', checkedTree: hash(1),
  commit: 'PENDING', commitId: null };
const smoke = { ...gates, smoke: 'PASS' };

let projectNumber = 0;
function seed(projectId = id('project-' + ++projectNumber)) {
  return {
    schemaVersion: 1, revision: 0, phase: 'IDLE',
    cycle: { cycleId: mock, projectId, environmentId: mock, baseRevision: mock,
      planDigest: hash(0), policyVersion: mock, createdAt: at, updatedAt: at, deadline, parallelism: 16,
      fixRounds: 0, maxFixRounds: 2, commitAuthorized: false, watchdogAuthorized: true,
      autoCompactTokenLimit: 1000000, titleRoute: 'DISABLED', admission: 'VERIFIED' },
    supervisor: { parentThreadId: mock, threadId: mock, taskId: mock, runId: mock,
      providerInstanceId: 'antigravity', model: 'gemini-pro-orchestrator-neon', nonPirtenVerified: true,
      delegationAuthorized: true, capabilitiesVerified: true },
    lease: { ownerThreadId: mock, fence: 1, expiresAt, exclusive: 'NONE' },
    watchdog: { scheduledTaskId: mock, enabled: true, pausePending: false, bindToCurrentThread: true,
      freshSession: false, sendMode: 'queue', schedule: { type: 'interval', everyMs: 900000 },
      nextRunAt: null, lastReconciledAt: null, staleAfterMs: 60000, lastWakeId: null },
    redaction: { policyDigest: hash(0),
      layer1: { preToolUseTrusted: true, denyProbePassed: true, sandboxVerified: true },
      layer2: { repositoryScanned: true, dispatchScanned: true, registryVerified: true },
      layer3: { mode: 'block-locally', httpVerified: true, websocketVerified: true,
        historyVerified: true, routeVerified: true, replacementApproved: false, policyPinned: true } },
    lanes: [],
    circuitBreaker: { open: false, reason: null, openedAt: null, affectedLaneId: null, manualResetRequired: false },
    gates: { ...gates, writeAudit: 'PENDING', build: 'PENDING', checkedTree: null },
    eventLog: { journalPosition: -1, journalDigest: null, lastEventId: null, pendingEffects: [] },
    metrics: { started: 0, running: 0, terminated: 0, passed: 0, missingEvidence: 0, hardViolations: 0,
      relays: 0, duplicatesPrevented: 0, duplicateDispatches: 0, localBlocks: 0, redactedFields: 0, passRate: null },
  };
}

const topics = [
  '日历跨月的节假日标记', '目录树折叠后的焦点恢复', '矩阵转置时的稀疏索引', '折线图横轴刻度分配',
  '城市列表的拼音排序', '画板选区边界的像素对齐', '地形高度插值的精度', '购物车分组显示的间隔',
  '文档标题自动编号', '卡片翻页时的偏移修正', '仪表盘指针动画缓动', '棋盘交叉点的坐标换算',
  '诗词段落中的换行处理', '缩略图瀑布流的宽度计算', '进度条分段色彩过渡', '课表纵向时间轴排版',
  '博物馆路线的邻接关系',
];
function request(n = 1, scope = n) {
  return { payload: { task: mock + ' 实现' + topics[n] + '并验证空列表和边界条件', clientRequestId: id(n) },
    scope: [id(scope)] };
}
function slot(n = 1) {
  return { laneId: id(n), attemptId: id(n), clientRequestId: id(n), scope: [id(n)], deadline,
    isolation: 'shared', request: request(n), preflight: preflight(request(n), []) };
}

function dispatch(n = 1, scope = n) {
  const { ok, ...binding } = preflight(request(n, scope), []);
  assert.equal(ok, true);
  return { type: 'INTENT', kind: 'DISPATCH', effectId: id(n), laneId: id(scope),
    binding: { ...binding, deadline } };
}

const mapped = n => ({ taskId: id(n), runId: id(n), childThreadId: id(n), sessionRef: id(n), budget });
const completed = n => ({ type: 'COMPLETE', laneId: id(n), attemptId: id(n), budget, evidence });

function memory() {
  return {
    snapshot: null, journal: null, busy: false,
    exclusive(fn) {
      assert.equal(this.busy, false);
      this.busy = true;
      try { return fn(); }
      finally { this.busy = false; }
    },
    load() { return { snapshot: this.snapshot, journal: this.journal }; },
    append(line) { this.journal = (this.journal ?? '') + line; },
    replace(data) {
      if (this.crash) throw new Error('模拟快照替换失败');
      this.snapshot = data;
    },
  };
}

function setup(initial = seed(), storage = memory(), reservations = createReservations([], { projectId: initial.cycle.projectId })) {
  let now = at;
  let seq = 100;
  const open = (stopped = false) => createAutopilot(storage, {
    clock: () => now, verifyStopped: () => stopped, reservations,
  });
  const api = open();
  let state = api.initialize(initial);
  function act(event) {
    const result = api.apply(versionOf(state), { eventId: id(++seq), ...event });
    state = result.state;
    return result;
  }
  function admit(...slots) {
    if (state.phase === 'IDLE') act({ type: 'PLAN' });
    act({ type: 'ADMIT', slots: slots.length ? slots : [slot()], meteringVerified: true });
  }
  function consume(ticket, finalRequest) {
    const effect = api.consume(ticket, finalRequest);
    state = api.read();
    return effect;
  }
  function run(intent, result) {
    const { ticket } = act(intent);
    const number = value => Number(value.slice(mock.length + 1));
    consume(ticket, intent.kind === 'DISPATCH' ? request(number(intent.effectId), number(intent.laneId)) : undefined);
    act({ type: 'RECEIPT', ticket, result });
  }
  function check(n = 1) {
    admit(slot(n));
    run(dispatch(n), mapped(n));
    act(completed(n));
    act({ type: 'CHECK' });
  }
  function integrate(kind, result) {
    run({ type: 'INTENT', kind, laneId: null, effectId: id(++seq) }, result);
  }
  return { api, open, act, run, consume, admit, check, integrate, storage, reservations,
    sync: () => { state = api.read(); }, time: value => { now = value; }, get state() { return state; } };
}

function releaseOf({ gates: { checkedTree, commitId } }) {
  return { type: 'RELEASE_CONFIRMED', checkedTree, commitId };
}

test('完成工程、跳过未授权提交，只有暂停回执落盘后才结束周期', () => {
  const h = setup();
  h.check();
  assert.equal(h.state.lease.exclusive, 'CHECK');
  h.integrate('BUILD', { ok: true, gates, reason: null });
  assert.equal(h.state.lease.exclusive, 'SMOKE');
  h.integrate('SMOKE', { ok: true, gates: smoke, reason: null });
  assert.equal(h.state.lease.exclusive, 'COMMIT');
  h.act({ type: 'SKIP_COMMIT', result: { ok: true, gates: { ...smoke, commit: 'SKIPPED' }, reason: null } });
  assert.equal(h.state.phase, 'LOCAL_COMMIT');
  h.act(releaseOf(h.state));
  h.integrate('PAUSE', { ok: true });
  assert.equal(h.state.phase, 'CYCLE_DONE');
  assert.equal(h.state.metrics.passRate, 1);
  assert.equal(h.state.watchdog.enabled, false);
  assert.deepEqual(h.open().read(), h.state);
  assert.throws(() => h.act({ type: 'PLAN' }));
});

test('字段、UTC 日历、跨记录计数和运行映射均须成立', () => {
  const h = setup();
  h.admit(slot(), slot(2));
  h.run(dispatch(), mapped(1));
  h.run(dispatch(2), mapped(2));
  for (const change of [
    state => { state.extra = mock; },
    state => { state.cycle.deadline = '2027-02-29T01:00:00Z'; },
    state => { state.metrics.running = 1; },
    state => { state.lanes[0].currentAttemptId = mock; },
    state => { state.lanes[1].attempts[0].deliveries[0].runId = id(1); },
    state => { state.redaction.layer2.dispatchScanned = false; },
    state => { state.lanes[0].attempts[0].budget.calls = 75; },
  ]) {
    const bad = structuredClone(h.state);
    change(bad);
    assert.throws(() => validateSnapshot(bad));
  }
});

test('意图已刷盘但快照未替换：恢复后只对账，不重新执行', async () => {
  const h = setup();
  h.admit(slot(), slot(2));
  const event = { eventId: mock, ...dispatch() };
  h.storage.crash = true;
  assert.throws(() => h.act(event), /替换失败/);
  assert.throws(() => h.api.read(), /重新校验/);
  h.storage.crash = false;
  const restarted = h.open();
  const state = restarted.read();
  assert.equal(state.eventLog.pendingEffects[0].effectId, id(1));
  assert.equal(restarted.outstanding()[0].status, 'UNCERTAIN');
  const version = versionOf(state);
  let sent = 0;
  const replay = await restarted.simulate(version, event, () => sent++);
  assert.equal(replay.applied, false);
  assert.equal(sent, 0);
  const ticket = { ...version, effectId: id(1) };
  assert.throws(() => restarted.consume(ticket));
  assert.throws(() => restarted.apply(version, { ...dispatch(2), eventId: id(10) }));
  assert.throws(() => restarted.apply(version, { type: 'RECEIPT', ticket, eventId: id(11), result: mapped(1) }));
  assert.throws(() => restarted.apply(version, { ...event, eventId: id(9) }));
  const recovered = restarted.apply(version, {
    type: 'RECONCILE', eventId: id(8), ticket, result: mapped(1),
  });
  assert.equal(recovered.state.metrics.running, 1);
  assert.equal(recovered.state.eventLog.pendingEffects.length, 0);
});

test('回执已刷盘但快照未替换：重启只归并一次，伪造回执无效', () => {
  const h = setup();
  h.admit();
  const { ticket } = h.act(dispatch());
  h.consume(ticket, request());
  assert.throws(() => h.api.consume(ticket));
  const event = { type: 'RECEIPT', eventId: mock, ticket, result: mapped(1) };
  for (const bad of [{ fence: 2 }, { revision: 0 }, { ownerThreadId: id(4) }, { effectId: id(9) }]) {
    assert.throws(() => h.act({ ...event, ticket: { ...ticket, ...bad } }));
  }
  h.storage.crash = true;
  assert.throws(() => h.act(event), /替换失败/);
  h.storage.crash = false;
  const restarted = h.open();
  const state = restarted.read();
  assert.equal(state.metrics.started, 1);
  assert.equal(state.eventLog.pendingEffects.length, 0);
  assert.equal(restarted.apply(versionOf(state), event).applied, false);
});

test('拒绝被篡改、截断、乱序或与快照不一致的日志，禁止覆盖损坏快照', () => {
  const h = setup();
  h.admit();
  const { journal, snapshot } = h.storage;
  const lines = journal.split('\n');
  for (const bad of [journal.slice(0, -2), journal.replace('"PLAN"', '"CHECK"'),
    [lines[0], lines[2], lines[1], ''].join('\n'), lines.slice(0, 2).join('\n') + '\n']) {
    h.storage.journal = bad;
    assert.throws(() => h.open().read());
    assert.equal(h.storage.snapshot, snapshot);
  }
  h.storage.journal = journal;
  h.storage.snapshot = '{';
  assert.throws(() => h.open().read());
  assert.throws(() => h.open().initialize(seed()));
  assert.equal(h.storage.snapshot, '{');
});

test('过期不能抢占；确认停旧后递增代号，旧写入、旧许可和旧回执全部拒绝', () => {
  const h = setup();
  h.admit();
  const { ticket } = h.act(dispatch());
  const version = versionOf(h.state);
  const takeover = { type: 'TAKEOVER', eventId: id(6), ownerThreadId: id(8), expiresAt: '2026-12-30T03:00:00Z' };
  h.time(expiresAt);
  assert.throws(() => h.api.apply(version, takeover));
  assert.throws(() => h.act({ type: 'FAULT', reason: 'EVIDENCE' }));
  h.time(at);
  const next = h.open(true);
  const { state } = next.apply(version, takeover);
  assert.equal(state.lease.fence, 2);
  assert.equal(state.eventLog.pendingEffects[0].status, 'UNCERTAIN');
  assert.throws(() => h.api.consume(ticket));
  assert.throws(() => h.act({ type: 'FAULT', reason: 'EVIDENCE' }));
  const receipt = { type: 'RECEIPT', eventId: id(7), ticket, result: mapped(1) };
  assert.throws(() => next.apply(versionOf(state), receipt));
  assert.equal(next.apply(versionOf(state), { ...receipt, type: 'RECONCILE' }).state.metrics.started, 1);
});

test('文件适配器使用独占锁、刷盘和同目录替换；失败保留旧快照', () => {
  const files = new Map();
  const writes = [];
  let fail = false;
  const io = {
    openSync(path, flags) {
      if (fail === '创建' && path.endsWith('.tmp')) files.set(path, mock);
      if (flags === 'wx' && files.has(path)) throw new Error('锁冲突');
      if (flags !== 'r') files.set(path, files.get(path) ?? '');
      return path;
    },
    readFileSync(path) {
      if (!files.has(path)) throw Object.assign(new Error('不存在'), { code: 'ENOENT' });
      return files.get(path);
    },
    writeFileSync(path, bytes) {
      if (fail === '写入' && path.endsWith('.tmp')) throw new Error('模拟写入失败');
      files.set(path, files.get(path) + bytes);
    },
    fsyncSync(path) {
      if (fail === '刷盘' && path.endsWith('.tmp')) throw new Error('模拟刷盘失败');
      writes.push(basename(path));
    },
    closeSync() {},
    unlinkSync(path) {
      assert.notEqual(basename(path), 'state.json');
      files.delete(path);
      if (fail === '写入' && path.endsWith('.tmp')) throw new Error('模拟清理失败');
    },
    renameSync(from, to) {
      assert.match(basename(from), /^state\..+\.tmp$/);
      assert.equal(writes.at(-1), basename(from));
      if (fail) throw new Error('模拟替换失败');
      writes.push(basename(to));
      files.set(to, files.get(from));
      files.delete(from);
    },
  };
  const storage = fileStorage(mock, io);
  const h = setup(seed(), storage);
  storage.exclusive(() => assert.throws(() => h.api.read(), /锁冲突/));
  const old = storage.load().snapshot;
  const temps = () => [...files.keys()].filter(path => path.endsWith('.tmp'));
  for (fail of ['写入', '刷盘']) {
    assert.throws(() => storage.replace(mock), new RegExp('模拟' + fail + '失败'));
    assert.equal(storage.load().snapshot, old);
    assert.deepEqual(temps(), []);
  }
  fail = true;
  assert.throws(() => h.act({ type: 'PLAN' }), /替换失败/);
  assert.deepEqual(temps(), []);
  assert.equal(storage.load().snapshot, old);
  fail = '创建';
  assert.throws(() => storage.replace(mock), /锁冲突/);
  assert.deepEqual(temps().map(path => files.get(path)), [mock]);
  assert.equal(writes[0], 'events.jsonl');
  fail = false;
  assert.equal(h.open().read().phase, 'PLANNING');
});

test('准入逐路查重，拒绝父子路径冲突、未验证计量及载荷漂移', () => {
  const h = setup();
  assert.throws(() => h.admit(slot(), { ...slot(2), scope: [id(1).toUpperCase() + '/' + mock] }));
  assert.throws(() => h.admit(slot(), { ...slot(2), preflight: slot().preflight }));
  assert.throws(() => h.admit(...Array.from({ length: 17 }, (_, i) => slot(i))));
  h.admit(...Array.from({ length: 16 }, (_, i) => slot(i)));
  assert.equal(h.state.lanes.length, 16);
  const intent = dispatch();
  intent.binding.payloadDigest = hash(2);
  assert.throws(() => h.act(intent));
  assert.equal(h.state.eventLog.pendingEffects.length, 0);
  const missing = setup();
  missing.act({ type: 'PLAN' });
  missing.act({ type: 'ADMIT', slots: [slot()], meteringVerified: false });
  assert.equal(missing.state.circuitBreaker.reason, 'EVIDENCE');
  const blocked = setup();
  blocked.admit({ ...slot(), preflight: { ok: false } });
  assert.equal(blocked.state.circuitBreaker.reason, 'LOCAL_BLOCK');
});

test('四路乱序回执、独立游标和重复事件，未全部退役不能取得独占门', () => {
  const h = setup();
  const ids = [1, 2, 3, 4];
  h.admit(...ids.map(slot));
  const executed = [];
  const outstanding = ids.map(n => {
    const { ticket } = h.act(dispatch(n));
    executed.push(h.consume(ticket, request(n)).effectId);
    return ticket;
  });
  assert.throws(() => Object.assign(outstanding[0], outstanding[3]), TypeError);
  assert.deepEqual(executed, ids.map(id));
  assert.deepEqual(h.api.outstanding().map(item => item.status), ids.map(() => 'CLAIMED'));
  for (const n of [4, 1, 3, 2]) {
    const result = mapped(n);
    if (n === 2) result.budget = { ...budget, userTurns: 1 };
    h.act({ type: 'RECEIPT', ticket: outstanding[n - 1], result });
    assert.equal(h.act({ type: 'RECEIPT', ticket: outstanding[n - 1], result }).applied, false);
  }
  assert.equal(h.state.metrics.started, 4);
  assert.equal(h.state.eventLog.pendingEffects.length, 0);
  const update = { type: 'CURSORS', eventId: mock, laneId: id(1), attemptId: id(1),
    cursors: { messages: 13, activity: 8, pendingRead: false, seenDigest: hash(0), lastEventAt: at } };
  h.act(update);
  assert.equal(h.act(update).applied, false);
  assert.throws(() => h.act({ ...update, laneId: id(2) }));
  assert.throws(() => h.act({ ...update, eventId: id(8), cursors: { ...update.cursors, extra: 1 } }));
  h.act({ ...update, eventId: id(9), cursors: { ...update.cursors, messages: 12 } });
  assert.deepEqual(h.state.lanes[0].attempts[0].cursors, update.cursors);
  for (const n of [4, 3, 1]) h.act(completed(n));
  assert.throws(() => h.act({ type: 'CHECK' }));
  h.act({ ...completed(2), budget: { ...budget, userTurns: 1 },
    evidence: { ...evidence, sessionVerdict: 'NEED_SECOND_TURN' } });
  h.act({ type: 'CHECK' });
  assert.equal(h.state.metrics.passRate, 0.75);
  const build = { type: 'INTENT', kind: 'BUILD', laneId: null, effectId: id(8) };
  h.act(build);
  assert.throws(() => h.act({ ...build, effectId: id(7) }));
});

test('预警冻结，换棒须停旧并使用独立差量，旧事件不改写新尝试', () => {
  const h = setup();
  h.admit(slot(), slot(2));
  h.run(dispatch(), mapped(1));
  const measure = { type: 'BUDGET', laneId: id(1), attemptId: id(1) };
  h.act({ ...measure, budget: { ...budget, calls: 75, stage: 'WARN_75' } });
  assert.equal(h.state.phase, 'HANDOFF_RELAY');
  assert.throws(() => h.act(dispatch(2)));
  h.act({ ...measure, budget: { ...budget, calls: 85, stage: 'RELAY_85' } });
  const handoff = { path: mock + '/HANDOFF.md', reportDigest: hash(0), audit: 'PASS',
    oldStopped: true, deltaHash: slot(3).preflight.taskHash, approvedAt: at };
  const next = { attemptId: id(3), clientRequestId: id(3),
    request: request(3, 1), preflight: preflight(request(3, 1), []) };
  const relay = { type: 'HANDOFF', laneId: id(1), attemptId: id(1), handoff, next };
  assert.throws(() => h.act({ ...relay, handoff: { ...handoff, oldStopped: false } }));
  assert.throws(() => h.act({ ...relay, handoff: { ...handoff, deltaHash: hash(1) } }));
  h.act(relay);
  assert.equal(h.state.phase, 'READY_TO_DISPATCH');
  assert.equal(h.state.metrics.relays, 1);
  assert.equal(h.state.lanes[0].attempts[1].predecessorId, id(1));
  h.run(dispatch(3, 1), mapped(3));
  assert.throws(() => h.act(completed(1)));
  assert.equal(h.state.lanes[0].currentAttemptId, id(3));
  h.act(sample({ calls: 101, stage: 'HARD_STOP' }));
  assert.equal(h.open().read().circuitBreaker.reason, 'POLICY');
});

test('构建及冒烟工程回归共用两轮修复，旧证据失效且旧任务不能复活', () => {
  const h = setup();
  const fail = { ok: false, gates: { ...gates, build: 'FAIL' }, reason: 'ENGINEERING' };
  h.check();
  h.integrate('BUILD', fail);
  assert.equal(h.state.cycle.fixRounds, 1);
  assert.equal(h.state.phase, 'PLANNING');
  assert.deepEqual(h.state.gates, seed().gates);
  assert.throws(() => h.admit(slot()));
  h.check(2);
  h.integrate('BUILD', { ok: true, gates, reason: null });
  h.integrate('SMOKE', { ok: false, gates: { ...gates, smoke: 'FAIL' }, reason: 'ENGINEERING' });
  assert.equal(h.state.cycle.fixRounds, 2);
  assert.equal(h.state.lease.exclusive, 'NONE');
  h.check(3);
  h.integrate('BUILD', fail);
  assert.equal(h.state.phase, 'CIRCUIT_OPEN');
  assert.equal(h.state.circuitBreaker.reason, 'FIX_LIMIT');
  assert.equal(h.state.cycle.fixRounds, 2);
  assert.equal(h.state.metrics.terminated, 3);
  assert.throws(() => h.act({ type: 'PLAN' }));
});

test('累计用量回退、缺测及超限分别熔断，不计为工程修复', () => {
  for (const [change, reason] of [
    [{ userTurns: 1 }, 'HISTORY'],
    [{ stage: 'UNKNOWN', calls: null }, 'EVIDENCE'],
    [{ calls: 101, stage: 'HARD_STOP' }, 'POLICY'],
  ]) {
    const h = setup();
    h.admit();
    h.run(dispatch(), mapped(1));
    h.act({ type: 'BUDGET', laneId: id(1), attemptId: id(1), budget: { ...budget, ...change } });
    assert.equal(h.state.circuitBreaker.reason, reason);
    assert.equal(h.state.cycle.fixRounds, 0);
    assert.equal(h.state.lanes[0].status, 'FROZEN');
  }
});

test('一次硬故障即熔断，保留类别，暂停和取消失败不重试', () => {
  for (const reason of ['HTTP_400', 'HTTP_403', 'DISPATCH', 'CONTINUATION', 'HISTORY', 'SCOPE', 'ROUTE']) {
    const h = setup();
    h.admit(slot(), slot(2));
    h.run(dispatch(), mapped(1));
    h.act({ type: 'FAULT', reason, laneId: id(1) });
    assert.equal(h.state.phase, 'CIRCUIT_OPEN');
    assert.equal(h.state.watchdog.pausePending, true);
    assert.equal(h.state.circuitBreaker.manualResetRequired, true);
    assert.throws(() => h.act(dispatch(2)));
    h.run({ type: 'INTENT', effectId: id(5), laneId: id(1), kind: 'CANCEL' }, { ok: false, reason: 'TRANSPORT' });
    assert.throws(() => h.run({ type: 'INTENT', effectId: id(6), laneId: id(1), kind: 'CANCEL' }, { ok: true }));
    h.integrate('PAUSE', { ok: false, reason: 'SCHEDULE' });
    assert.throws(() => h.integrate('PAUSE', { ok: true }));
    assert.equal(h.state.circuitBreaker.reason, reason);
    assert.equal(h.state.eventLog.pendingEffects.length, 2);
    assert.equal(h.state.metrics.running, 1);
  }
});

test('模拟器在锁外调用一次，故障后迟到的映射只补历史', async () => {
  const h = setup();
  h.admit();
  let attempts = 0;
  const issued = await h.api.simulate(versionOf(h.state), { ...dispatch(), eventId: mock }, () => {
    assert.equal(h.storage.busy, false);
    attempts++;
    throw new Error(mock);
  }, request());
  assert.equal(issued.state.circuitBreaker.reason, 'TRANSPORT');
  assert.equal(attempts, 1);
  const ticket = { ...versionOf(h.state), effectId: id(1), revision: h.state.revision + 1 };
  const { state } = h.api.apply(versionOf(issued.state), {
    type: 'RECONCILE', eventId: id(7), ticket, result: mapped(1),
  });
  assert.equal(state.phase, 'CIRCUIT_OPEN');
  assert.equal(state.lanes[0].status, 'FROZEN');
  assert.equal(state.metrics.running, 1);
});

test('截止时间到达阻断意图，目标树漂移及未授权提交均不能完成', () => {
  const expired = setup();
  expired.admit();
  expired.time(deadline);
  assert.equal(expired.act(dispatch()).ticket, undefined);
  assert.equal(expired.state.circuitBreaker.reason, 'TIMEOUT');
  const drift = setup();
  drift.check();
  drift.integrate('BUILD', { ok: true, gates, reason: null });
  drift.integrate('SMOKE', { ok: true, gates: { ...smoke, checkedTree: hash(9) }, reason: null });
  assert.equal(drift.state.circuitBreaker.reason, 'GATE');
  assert.deepEqual(drift.open().read().gates, seed().gates);
  assert.equal(drift.state.cycle.fixRounds, 0);
  const denied = setup();
  denied.check();
  denied.integrate('BUILD', { ok: true, gates, reason: null });
  denied.integrate('SMOKE', { ok: true, gates: smoke, reason: null });
  const request = { type: 'INTENT', effectId: id(9), laneId: null, kind: 'COMMIT' };
  assert.equal(denied.act(request).ticket, undefined);
  assert.equal(denied.state.circuitBreaker.reason, 'AUTHORIZATION');
});

test('授权提交意图跨重启保持唯一，按原版本归并提交和暂停回执', () => {
  const initial = seed();
  initial.cycle.commitAuthorized = true;
  const h = setup(initial);
  h.check();
  h.integrate('BUILD', { ok: true, gates, reason: null });
  h.integrate('SMOKE', { ok: true, gates: smoke, reason: null });
  const request = { type: 'INTENT', effectId: id(7), laneId: null, kind: 'COMMIT' };
  const { ticket } = h.act(request);
  h.consume(ticket);
  const recovered = h.open();
  const version = versionOf(recovered.read());
  assert.equal(recovered.outstanding()[0].status, 'UNCERTAIN');
  assert.throws(() => recovered.apply(version, { ...request, eventId: mock, effectId: id(8) }));
  const reconciled = recovered.apply(version, { type: 'RECONCILE', eventId: id(9), ticket,
    result: { ok: true, gates: { ...smoke, commit: 'COMMITTED', commitId: mock }, reason: null } });
  assert.equal(reconciled.state.gates.commitId, mock);
  const released = recovered.apply(versionOf(reconciled.state), { ...releaseOf(reconciled.state), eventId: id(13) });
  const pause = recovered.apply(versionOf(released.state),
    { type: 'INTENT', eventId: id(10), laneId: null, effectId: id(11), kind: 'PAUSE' });
  assert.equal(recovered.consume(pause.ticket).kind, 'PAUSE');
  const { state } = recovered.apply(versionOf(recovered.read()),
    { type: 'RECEIPT', eventId: id(12), ticket: pause.ticket, result: { ok: true } });
  assert.equal(state.phase, 'CYCLE_DONE');
  assert.equal(state.gates.commitId, mock);
  assert.deepEqual(state.eventLog.pendingEffects, []);
  assert.deepEqual(h.open().read(), state);
});

test('部分映射只保存已知标识，补证不能换任务、重发或重复计数', () => {
  const h = setup();
  h.admit(slot(), slot(2));
  const { ticket } = h.act(dispatch());
  h.consume(ticket, request());
  const partial = { taskId: id(1), runId: null, childThreadId: null, sessionRef: null, budget: null };
  h.act({ type: 'RECEIPT', ticket, result: partial });
  const pending = h.open().read();
  assert.equal(pending.metrics.started, 0);
  assert.equal(pending.lanes[0].attempts[0].deliveries[0].taskId, id(1));
  assert.equal(pending.lanes[0].attempts[0].sessionRef, null);
  assert.equal(pending.eventLog.pendingEffects[0].status, 'UNCERTAIN');
  assert.throws(() => h.act(dispatch(2)));
  assert.throws(() => h.act({ type: 'RECONCILE', ticket, result: mapped(2) }));
  h.act({ type: 'RECONCILE', ticket, result: mapped(1) });
  assert.equal(h.state.metrics.started, 1);
  assert.equal(h.state.eventLog.pendingEffects.length, 0);
  assert.throws(() => h.act(dispatch()));
  h.run(dispatch(2), mapped(2));
  assert.equal(h.state.metrics.started, 2);
});

test('两视图的分页、去重和读意图共用检查点，重启不能拿旧页清除新意图', async () => {
  const h = active();
  const callback = { laneId: id(1), attemptId: id(1), runId: id(1), eventId: id(90), at };
  const open = (api, readPage) => api.openReader(versionOf(api.read()), id(1), id(1), readPage);
  const pages = [];
  function page({ view, afterPosition }) {
    pages.push([view, afterPosition]);
    return { items: [{ itemId: id(view), messageId: mock, runId: id(1) }], nextPosition: 0, hasMore: false };
  }
  const stale = open(h.api, page);
  const first = open(h.api, params => {
    if (params.view === 'activity') throw new Error('模拟分页中断');
    return page(params);
  });
  await assert.rejects(first.consume(callback), /分页中断/);
  const restored = h.open();
  const pending = restored.read().lanes[0].attempts[0].cursors;
  assert.equal(pending.pendingRead, true);
  assert.equal(pending.messages, 0);
  assert.equal(pending.activity, -1);
  await assert.rejects(stale.consume({ ...callback, eventId: id(91) }));
  assert.deepEqual(restored.read().lanes[0].attempts[0].cursors, pending);
  const resumed = open(restored, params => params.view === 'messages'
    ? { items: [], nextPosition: params.afterPosition, hasMore: false } : page(params));
  const confirmed = await resumed.consume(callback);
  assert.deepEqual(pages, [['messages', -1], ['activity', -1]]);
  assert.equal(confirmed.cursors.pendingRead, false);
  assert.equal(confirmed.cursors.activity, 0);
  const later = h.open();
  assert.deepEqual(later.read().lanes[0].attempts[0].cursors, confirmed.cursors);
  assert.equal(await open(later, () => assert.fail('重复回调不应翻页')).consume(callback), null);
});

test('阶段适配器按实际构建及冒烟失败计两轮，第三次熔断，漂移在领票前撤销旧通过', async () => {
  async function execute(h, failed) {
    const state = h.api.read();
    const action = target => target.stage === failed
      ? { ok: false, reason: 'ENGINEERING', tree: target.checkedTree }
      : { ok: true, tree: target.checkedTree };
    return runSerialGate(state, {
      stages: createSerialStages(h.api, state),
      acquire: context => ({
        inspect: stage => ({
          fence: context.fence, baseRevision: context.baseRevision,
          tree: failed === '漂移' && stage === 'SMOKE' ? hash(9) : gates.checkedTree,
          writeAudit: 'PASS', writtenPaths: [], changedPaths: [], commitAuthorized: false,
        }),
        release: () => true,
      }),
      build: action, smoke: action,
    });
  }
  const h = setup();
  for (const [n, failure] of ['CHECK', 'SMOKE', 'CHECK'].entries()) {
    if (n > 0) h.sync();
    h.check(n + 1);
    const result = await execute(h, failure);
    const state = h.open().read();
    assert.equal(result.reason, 'ENGINEERING');
    assert.equal(state.cycle.fixRounds, Math.min(n + 1, 2));
    assert.equal(state.phase, n === 2 ? 'CIRCUIT_OPEN' : 'PLANNING');
    assert.equal(state.circuitBreaker.reason, n === 2 ? 'FIX_LIMIT' : null);
    assert.deepEqual(state.gates, seed().gates);
  }
  const drift = setup();
  drift.check();
  await execute(drift, '漂移');
  assert.equal(drift.open().read().circuitBreaker.reason, 'STATE');
  assert.deepEqual(drift.open().read().gates, seed().gates);
});

test('到期前已领用的暂停在截止后返回，只归并事实，不推进周期完成', () => {
  const h = integration();
  h.act({ type: 'SKIP_COMMIT', result: { ok: true, gates: { ...smoke, commit: 'SKIPPED' }, reason: null } });
  h.act(releaseOf(h.state));
  const { ticket } = h.act({ type: 'INTENT', kind: 'PAUSE', effectId: id(22), laneId: null });
  h.consume(ticket);
  h.time(deadline);
  h.act({ type: 'RECEIPT', ticket, result: { ok: true } });
  const state = h.open().read();
  assert.equal(state.watchdog.enabled, false);
  assert.equal(state.circuitBreaker.reason, 'TIMEOUT');
  assert.equal(state.phase, 'CIRCUIT_OPEN');
});

test('正常暂停票过期不能再领用，看门狗保持待暂停', () => {
  const h = integration();
  h.act({ type: 'SKIP_COMMIT', result: { ok: true, gates: { ...smoke, commit: 'SKIPPED' }, reason: null } });
  h.act(releaseOf(h.state));
  const { ticket } = h.act({ type: 'INTENT', kind: 'PAUSE', effectId: id(22), laneId: null });
  h.time(deadline);
  assert.throws(() => h.consume(ticket), /截止时间/);
  assert.equal(h.open().read().circuitBreaker.reason, 'TIMEOUT');
  assert.equal(h.open().read().watchdog.enabled, true);
});

test('故障与提交返回交错时已领用原票可记录提交事实，不能恢复旧门禁', () => {
  const h = integration();
  const { ticket } = h.act(commitIntent);
  h.consume(ticket);
  h.act(unread);
  const received = h.api.receive(ticket, { ok: true, gates: committed, reason: null });
  assert.equal(received.state.circuitBreaker.reason, 'EVIDENCE');
  assert.equal(received.state.gates.commitId, mock);
  assert.equal(received.state.gates.build, 'PENDING');
  assert.deepEqual(h.open().outstanding(), []);
});

function active() {
  const h = setup();
  h.admit(slot(), slot(2));
  h.run(dispatch(), mapped(1));
  return h;
}

const sample = change => ({ type: 'BUDGET', laneId: id(1), attemptId: id(1), budget: { ...budget, ...change } });
const stopped = { path: mock + '/HANDOFF.md', reportDigest: hash(0), audit: 'PASS',
  oldStopped: true, deltaHash: null, approvedAt: at };
const handoffOnly = { type: 'HANDOFF', laneId: id(1), attemptId: id(1), handoff: stopped };
const closing = { ...evidence, sessionVerdict: 'HANDOFF_NOW' };

test('旧计量只有被完整覆盖才忽略；迟到的预警、换棒、硬停与超限均阻断第二路', () => {
  const measuredAt = '2026-12-29T23:59:59.000Z';
  const normal = active();
  normal.act(sample({ measuredAt, calls: 7 }));
  assert.deepEqual(normal.state.lanes[0].attempts[0].budget, budget);
  normal.run(dispatch(2), mapped(2));
  for (const change of [
    { calls: 9 }, { toolCalls: 8 }, { contextHeadroom: 1 },
    { handoffStatus: 'warn', stage: 'WARN_75' }, { calls: 85, stage: 'RELAY_85' },
    { calls: 100, stage: 'HARD_STOP' }, { calls: 101, stage: 'HARD_STOP' },
    { inputTokens: 250001 }, { assistantTurns: 101, toolCalls: null, stage: 'UNKNOWN' },
    { handoffStatus: 'rotate_required', stage: 'HARD_STOP' },
  ]) {
    const h = active();
    h.act(sample({ ...change, measuredAt }));
    const reopened = h.open();
    const state = reopened.read();
    const over = change.calls > 100 || change.inputTokens > 250000 || change.assistantTurns > 100;
    assert.equal(state.circuitBreaker.reason, over ? 'POLICY' : 'EVIDENCE');
    assert.equal(state.lanes[0].attempts[0].budget.calls, 8);
    assert.throws(() => reopened.apply(versionOf(state), { ...dispatch(2), eventId: mock }));
  }
});

test('映射、对账、运行和完成入口统一保留缺测与强停信号，不补零', () => {
  for (const entry of ['RECEIPT', 'RECONCILE', 'BUDGET', 'COMPLETE']) {
    const h = setup();
    h.admit(slot(), slot(2));
    const missing = { ...budget, handoffStatus: 'rotate_required', stage: 'HARD_STOP' };
    delete missing.calls;
    if (entry === 'RECEIPT' || entry === 'RECONCILE') {
      const { ticket } = h.act(dispatch());
      h.consume(ticket, request());
      h.act({ type: entry, ticket, result: { ...mapped(1), budget: missing } });
    } else {
      h.run(dispatch(), mapped(1));
      h.act({ ...(entry === 'BUDGET' ? sample() : completed(1)), budget: missing });
    }
    const restored = h.open().read();
    const saved = restored.lanes[0].attempts[0].budget;
    assert.equal(saved.calls, null);
    assert.equal(saved.stage, 'UNKNOWN');
    assert.equal(saved.handoffStatus, 'rotate_required');
    assert.equal(restored.circuitBreaker.reason, 'EVIDENCE');
    assert.equal(restored.metrics.missingEvidence, 1);
    assert.throws(() => h.act(dispatch(2)));
  }
  for (const change of [{ inputTokens: null, stage: 'WARN_75', handoffStatus: 'warn' },
    { contextHeadroom: null }, { assistantTurns: undefined }, { handoffStatus: null }]) {
    const h = active();
    h.act(sample(change));
    assert.equal(h.open().read().circuitBreaker.reason, 'EVIDENCE');
  }
});

test('三项独立预算：70 留检查点，75 开始收尾，84 到 85 转为必须停旧', () => {
  for (const [field, values] of [['calls', [70, 75, 84, 85]], ['assistantTurns', [70, 75, 84, 85]],
    ['inputTokens', [175000, 187500, 212499, 212500]]]) {
    const h = active();
    const stages = ['CHECKPOINT_70', 'WARN_75', 'WARN_75', 'RELAY_85'];
    for (const [i, value] of values.entries()) {
      h.act(sample({ [field]: value, stage: stages[i] }));
      const state = h.open().read();
      const lane = state.lanes[0];
      assert.equal(state.phase, i === 0 ? 'EXECUTING_LANES' : 'HANDOFF_RELAY');
      assert.equal(lane.status, ['RUNNING', 'CLOSING', 'CLOSING', 'RELAY_PENDING'][i]);
      assert.equal(lane.attempts[0].status, ['ACTIVE', 'CLOSING', 'CLOSING', 'STOPPING'][i]);
      if (i === 0) {
        assert.equal(lane.attempts[0].budget.stage, 'NORMAL');
        assert.equal(h.storage.journal.includes('CHECKPOINT_70'), true);
      } else assert.throws(() => h.act(dispatch(2)));
    }
  }
});

test('85 和 100 无差量交接：完成和停旧审计缺一不可，先后到达均只能退役一次', () => {
  for (const calls of [85, 100]) {
    for (const order of ['先完成', '先交接', '同时']) {
      const h = active();
      const event = sample({ calls, stage: calls === 85 ? 'RELAY_85' : 'HARD_STOP' });
      h.act(event);
      const done = { ...completed(1), budget: event.budget, evidence: closing };
      if (order === '同时') h.act({ ...done, handoff: stopped });
      else {
        h.act(order === '先完成' ? done : handoffOnly);
        assert.equal(h.state.metrics.terminated, 0);
        assert.throws(() => h.act(dispatch(2)));
        h.act(order === '先完成' ? handoffOnly : done);
      }
      const state = h.open().read();
      assert.equal(state.lanes[0].status, 'RETIRED');
      assert.deepEqual(state.lanes[0].attempts[0].handoff, stopped);
      assert.equal(state.metrics.relays, 0);
      assert.equal(state.metrics.terminated, 1);
      assert.equal(state.metrics.passed, 0);
      assert.throws(() => h.act(done));
      h.run(dispatch(2), mapped(2));
    }
  }
});

test('过期票与未领用票不能用普通回执确认，恢复实例先对账', () => {
  const h = active();
  const { ticket } = h.act(dispatch(2));
  assert.equal(h.api.outstanding()[0].status, 'INTENT');
  const receipt = { type: 'RECEIPT', ticket, result: mapped(2) };
  assert.throws(() => h.act(receipt));
  h.act(sample({ calls: 9 }));
  assert.throws(() => h.consume(ticket, request(2)));
  assert.throws(() => h.act(receipt));
  assert.equal(h.api.outstanding()[0].status, 'UNCERTAIN');
  assert.equal(h.state.metrics.running, 1);
});

test('同一持有者接管后仅旧代号失效，原票只能显式归并一次', () => {
  const h = setup();
  h.admit();
  const { ticket } = h.act(dispatch());
  h.consume(ticket, request());
  const api = h.open(true);
  const { state } = api.apply(versionOf(h.state), {
    type: 'TAKEOVER', eventId: id(20), ownerThreadId: mock, expiresAt,
  });
  const version = versionOf(state);
  assert.equal(version.fence, ticket.fence + 1);
  assert.equal(version.ownerThreadId, ticket.ownerThreadId);
  const event = { type: 'RECONCILE', eventId: id(21), ticket, result: mapped(1) };
  assert.throws(() => api.apply({ ...version, fence: ticket.fence }, event));
  assert.deepEqual(api.read(), state);
  assert.throws(() => api.apply(version, { ...event, type: 'RECEIPT' }));
  assert.deepEqual(api.read(), state);
  const result = api.apply(version, event);
  assert.equal(result.state.metrics.running, 1);
  assert.equal(api.apply(versionOf(result.state), event).applied, false);
  assert.deepEqual(api.outstanding(), []);
});

test('模拟器在另一意图入列后用一次短锁落故障，不留下第三路放行窗口', async () => {
  const h = setup();
  h.admit(slot(), slot(2), slot(3));
  let calls = 0;
  let locks = 0;
  const original = h.storage.exclusive;
  h.storage.exclusive = function (fn) { locks++; return original.call(this, fn); };
  const failed = await h.api.simulate(versionOf(h.state), { ...dispatch(), eventId: id(21) }, () => {
    calls++;
    h.api.apply(versionOf(h.api.read()), { ...dispatch(2), eventId: id(22) });
    locks = 0;
    throw new Error(mock);
  }, request());
  assert.equal(locks, 1);
  assert.equal(calls, 1);
  assert.equal(failed.state.circuitBreaker.reason, 'TRANSPORT');
  const api = h.open();
  assert.deepEqual(api.read(), failed.state);
  assert.throws(() => api.apply(versionOf(api.read()), { ...dispatch(3), eventId: id(23) }));
  assert.deepEqual(api.outstanding().map(item => item.status), ['UNCERTAIN', 'UNCERTAIN']);
});

test('失败回执入锁冲突先封锁原实例，新旧实例都不能领用第三路，只能重开对账', async () => {
  const h = setup();
  h.admit(slot(), slot(2), slot(3));
  let calls = 0;
  let first;
  const acquire = h.storage.exclusive;
  await assert.rejects(h.api.simulate(versionOf(h.state), { ...dispatch(), eventId: id(21) }, (_, ticket) => {
    calls++;
    first = ticket;
    h.sync();
    const second = h.act(dispatch(2)).ticket;
    h.consume(second, request(2));
    h.storage.exclusive = function (fn) {
      this.exclusive = acquire;
      throw new Error('模拟回执入锁冲突');
    };
    throw new Error(mock);
  }, request()), /入锁冲突/);
  const api = h.open();
  const state = api.read();
  const third = { ...dispatch(3), eventId: id(23) };
  assert.deepEqual(api.outstanding().map(item => item.status), ['UNCERTAIN', 'UNCERTAIN']);
  assert.throws(() => h.api.apply(versionOf(state), third), /重新校验/);
  assert.throws(() => api.apply(versionOf(state), third));
  assert.equal(calls, 1);
  api.apply(versionOf(state), { type: 'RECONCILE', eventId: id(24), ticket: first,
    result: { ok: false, reason: 'TRANSPORT' } });
  assert.equal(h.open().read().circuitBreaker.reason, 'TRANSPORT');
  assert.throws(() => api.apply(versionOf(api.read()), third));
  assert.equal(calls, 1);
});

test('接管与锁外回执交错时冻结核实，不重做动作', async () => {
  const h = setup();
  h.admit();
  let calls = 0;
  const returned = await h.api.simulate(versionOf(h.state), { ...dispatch(), eventId: id(20) }, () => {
    calls++;
    const next = h.open(true);
    next.apply(versionOf(next.read()), { type: 'TAKEOVER', eventId: id(21), ownerThreadId: mock, expiresAt });
    return mapped(1);
  }, request());
  assert.equal(calls, 1);
  assert.equal(returned.state.circuitBreaker.reason, 'EVIDENCE');
  assert.equal(h.open().outstanding()[0].status, 'UNCERTAIN');
});

test('共享登记拒绝两个旧预检的近似题，发前重验最终请求与冻结状态，正文不落盘', () => {
  const h = setup();
  const second = slot(2);
  second.request.payload.task = request().payload.task + '。补测';
  second.preflight = preflight(second.request, []);
  assert.equal(second.preflight.ok, true);
  h.admit(slot(), second);
  assert.equal(h.state.circuitBreaker.reason, 'LOCAL_BLOCK');
  assert.equal(h.reservations.snapshot().length, 0);
  const first = setup();
  const again = setup(seed(first.state.cycle.projectId));
  const old = slot();
  first.admit(old);
  again.admit(old);
  assert.equal(again.state.circuitBreaker.reason, 'LOCAL_BLOCK');
  const intent = dispatch();
  intent.binding.version = 2;
  assert.throws(() => first.act(intent));
  intent.binding.version = 1;
  first.run(intent, mapped(1));
  assert.equal(first.state.metrics.started, 1);
  const missing = setup();
  const digestOnly = slot();
  delete digestOnly.request;
  missing.admit(digestOnly);
  assert.equal(missing.state.circuitBreaker.reason, 'LOCAL_BLOCK');
  for (const mode of ['冻结', '正文改写', '缺请求', '写集更改']) {
    const other = setup();
    other.admit();
    assert.equal(other.storage.journal.includes(topics[1]), false);
    assert.equal(other.storage.snapshot.includes(topics[1]), false);
    const { ticket } = other.act(dispatch());
    const final = request();
    if (mode === '冻结') assert.equal(other.reservations.freeze(slot().preflight.taskHash), true);
    if (mode === '正文改写') final.payload.task = request(2).payload.task;
    if (mode === '写集更改') final.scope = request(2).scope;
    assert.throws(() => other.consume(ticket, mode === '缺请求' ? undefined : final));
    assert.equal(other.open().read().circuitBreaker.reason, 'LOCAL_BLOCK');
    assert.throws(() => other.consume(ticket, request()));
  }
});

function relayEvent() {
  return { ...handoffOnly, handoff: { ...stopped, deltaHash: slot(3).preflight.taskHash },
    next: { attemptId: id(3), clientRequestId: id(3), request: request(3, 1) } };
}

test('准入和交接只发布已追加的事务，写前失败可原事件恢复，写后中断不重登', () => {
  for (const relay of [false, true]) {
    for (const point of ['追加前', '追加后', '替换时']) {
      const h = setup();
      h.act({ type: 'PLAN' });
      if (relay) {
        h.admit();
        h.run(dispatch(), mapped(1));
        h.act(sample({ calls: 85, stage: 'RELAY_85' }));
      }
      const event = { eventId: id(60), ...(relay ? relayEvent() :
        { type: 'ADMIT', slots: [slot(), slot(2)], meteringVerified: true }) };
      const { storage, reservations } = h;
      const previous = reservations.snapshot();
      const original = storage.append;
      const error = new Error('模拟' + point + '中断');
      let transactionId;
      storage.append = function (line) {
        transactionId = JSON.parse(line).command.transactionId;
        assert.deepEqual(reservations.snapshot(), previous);
        if (point === '追加前') throw error;
        original.call(this, line);
        if (point === '追加后') throw error;
      };
      storage.crash = point === '替换时';
      assert.throws(() => h.act(event), point === '替换时' ? /替换失败/ : cause => cause === error);
      assert.throws(() => h.api.read(), /重新校验/);
      storage.append = original;
      storage.crash = false;
      const api = h.open();
      const restored = api.read();
      assert.ok(transactionId);
      if (point === '追加前') {
        assert.deepEqual(restored, h.state);
        assert.deepEqual(reservations.snapshot(), previous);
        assert.equal(reservations.getTransaction(transactionId), undefined);
        assert.equal(api.apply(versionOf(restored), event).applied, true);
      } else {
        assert.equal(restored.phase, 'READY_TO_DISPATCH');
        assert.equal(restored.revision, h.state.revision + 1);
        assert.equal(reservations.getTransaction(transactionId).receipts.length, relay ? 1 : 2);
        assert.equal(api.apply(versionOf(restored), event).applied, false);
      }
      const client = createReservations([], { projectId: h.state.cycle.projectId });
      const records = client.snapshot();
      assert.deepEqual(records.map(item => item.status), relay ? ['closed', 'reserved'] : ['reserved', 'reserved']);
      const command = JSON.parse(storage.journal.trimEnd().split('\n').at(-1)).command;
      const committed = client.getTransaction(command.transactionId);
      const slots = relay ? [command.event.next] : command.event.slots;
      assert.deepEqual(committed.receipts, slots.map(item => item.preflight));
      assert.equal(storage.journal.includes(topics[1]), false);
      const current = api.read();
      const n = relay ? 3 : 1;
      assert.equal(current.lanes[0].currentAttemptId, id(n));
      const { ticket } = api.apply(versionOf(current), { ...dispatch(n, 1), eventId: id(61) });
      assert.equal(api.consume(ticket, request(n, 1)).kind, 'DISPATCH');
    }
  }
});

test('追加和读回同时报错时，重开不能用同项目同序号的另一次登记冒充原事务', () => {
  const h = setup();
  h.act({ type: 'PLAN' });
  const { storage } = h;
  const { append, load } = storage;
  storage.append = function (line) {
    append.call(this, line);
    this.load = () => { throw new Error('模拟无法读回'); };
    throw new Error('模拟追加后异常');
  };
  assert.throws(() => h.admit(), /追加后异常/);
  storage.append = append;
  storage.load = load;
  assert.throws(() => h.api.read(), /重新校验/);
  const api = h.open();
  const state = api.read();
  assert.equal(state.phase, 'READY_TO_DISPATCH');
  assert.deepEqual(h.reservations.snapshot(), []);
  const replacement = h.reservations.reserve(request());
  assert.equal(replacement.version, 1);
  assert.deepEqual(h.reservations.verify(replacement.taskHash, request(), 1), replacement);
  const result = api.apply(versionOf(state), { ...dispatch(), eventId: id(70) });
  assert.equal(result.ticket, undefined);
  assert.equal(h.open().read().circuitBreaker.reason, 'LOCAL_BLOCK');
});

test('准入、交接和派发都拒绝异项目登记，同项目新客户端不能绕过已确认冻结', async () => {
  const other = setup();
  other.admit();
  const denied = setup(seed(), memory(), other.reservations);
  denied.admit(slot(2));
  assert.equal(denied.state.circuitBreaker.reason, 'LOCAL_BLOCK');
  assert.equal(other.reservations.snapshot().length, 1);
  for (const mode of ['交接', '合并交接', '异项目派发', '同项目冻结']) {
    const h = setup();
    h.admit();
    const same = mode === '同项目冻结';
    const relay = mode === '交接' || mode === '合并交接';
    if (relay) {
      h.run(dispatch(), mapped(1));
      h.act(sample({ calls: 85, stage: 'RELAY_85' }));
    } else assert.equal(h.reservations.freeze(slot().preflight.taskHash), true);
    const api = createAutopilot(h.storage, { clock: () => at, reservations: same
      ? createReservations([], { projectId: h.state.cycle.projectId }) : other.reservations });
    let calls = 0;
    if (relay) {
      const event = mode === '交接' ? relayEvent() : {
        ...completed(1), budget: h.state.lanes[0].attempts[0].budget, evidence: closing, handoff: stopped,
      };
      api.apply(versionOf(api.read()), { ...event, eventId: id(70) });
      assert.equal(h.open().read().metrics.terminated, 0);
    } else {
      const run = api.simulate(versionOf(api.read()), { ...dispatch(), eventId: id(70) }, () => calls++, request());
      if (same) await assert.rejects(run, /核验失败/);
      else assert.equal((await run).ticket, undefined);
    }
    assert.equal(h.open().read().circuitBreaker.reason, 'LOCAL_BLOCK');
    assert.equal(calls, 0);
    assert.equal(other.reservations.snapshot().length, 1);
  }
});

test('执行器取得已核验的深冻结请求，领用追加时确认冻结则不执行', async () => {
  for (const freeze of [false, true]) {
    const h = setup();
    const peer = createReservations([], { projectId: h.state.cycle.projectId });
    const draft = slot();
    draft.request.payload.options = { labels: [mock] };
    draft.preflight = preflight(draft.request, []);
    h.admit(draft);
    const intent = dispatch();
    intent.binding.payloadDigest = draft.preflight.payloadDigest;
    const input = structuredClone(draft.request);
    const append = h.storage.append;
    let frozen = false;
    h.storage.append = function (line) {
      if (JSON.parse(line).command.event.type === 'CLAIM') {
        input.payload.options.labels[0] = id(80);
        input.scope[0] = id(90);
        if (freeze) frozen = peer.freeze(draft.preflight.taskHash);
      }
      append.call(this, line);
    };
    let calls = 0;
    let received;
    const run = h.api.simulate(versionOf(h.state), { ...intent, eventId: id(50) }, (effect, ticket, fixed) => {
      calls++;
      received = { effect, ticket, fixed };
      return mapped(1);
    }, input);
    if (freeze) {
      await assert.rejects(run, /核验失败/);
      assert.equal(frozen, true);
      assert.equal(calls, 0);
      assert.equal(h.open().read().circuitBreaker.reason, 'LOCAL_BLOCK');
    } else {
      assert.equal((await run).state.metrics.running, 1);
      assert.equal(calls, 1);
      assert.equal(received.effect.request, received.fixed);
      assert.equal(received.ticket.effectId, id(1));
      assert.deepEqual(received.fixed, draft.request);
      assert.notDeepEqual(received.fixed, input);
      const { fixed } = received;
      for (const value of [fixed, fixed.scope, fixed.payload, fixed.payload.options, fixed.payload.options.labels]) {
        assert.equal(Object.isFrozen(value), true);
      }
      assert.throws(() => { fixed.payload.options.labels[0] = mock; }, TypeError);
    }
    for (const bytes of [h.storage.journal, h.storage.snapshot]) assert.equal(bytes.includes(topics[1]), false);
  }
});

test('看门狗经真实双游标补录：截止前结束可在截止时归并，原键和凭据不可替换，不能再执行', async () => {
  const before = '2026-12-30T00:59:59.000Z';
  const ended = '2026-12-30T00:59:58.000Z';
  const mapping = { clientRequestId: id(1), taskId: id(1), childThreadId: id(1), runId: id(1) };
  const eventId = id(70);
  for (const mode of ['提前', '截止', '换键', '换时间', '缺凭据', '迟到', '伪造游标']) {
    const h = setup();
    h.admit();
    h.run(dispatch(), mapped(1));
    const now = mode === '提前' ? before : deadline;
    h.time(now);
    if (mode === '伪造游标') {
      h.act({ ...unread, readId: eventId, cursors: { ...unread.cursors, lastEventAt: ended } });
      assert.equal(h.state.circuitBreaker.reason, 'TIMEOUT');
      continue;
    }
    const pages = [];
    const reader = h.api.openReader(versionOf(h.state), id(1), id(1), ({ view }) => {
      pages.push(view);
      return { items: [], nextPosition: null, hasMore: false };
    });
    const identity = { ...mapping, projectId: h.state.cycle.projectId, parentThreadId: mock };
    const result = await wakeWatchdog({ ...identity, laneId: id(1), attemptId: id(1), cycleId: mock,
      deadline, now, sentAt: at, staleAfterMs: 60000, deliveryStatus: 'SENT', eventId }, {
      claim: () => true, saveClaim: () => true, consume: reader.consume,
      listPage: () => ({ items: [{ ...identity, eventId, status: 'completed',
        at: mode === '迟到' ? deadline : ended, evidenceComplete: true, pendingWork: false }], nextCursor: null }),
    });
    if (mode === '迟到') {
      assert.equal(result.status, 'FROZEN');
      assert.deepEqual(pages, []);
      assert.equal(h.api.read().metrics.terminated, 0);
      continue;
    }
    assert.equal(result.status, 'RECOVERED');
    assert.deepEqual(pages, ['messages', 'activity']);
    h.sync();
    const done = { ...completed(1), eventId: result.event.eventId, completion: result.completion };
    if (mode === '换键') done.eventId = id(71);
    if (mode === '换时间') done.completion.at = before;
    if (mode === '缺凭据') delete done.completion;
    h.act(done);
    const state = h.open().read();
    if (mode === '提前' || mode === '截止') {
      assert.equal(state.metrics.terminated, 1);
      assert.equal(state.circuitBreaker.open, false);
      assert.equal(state.lanes[0].attempts[0].cursors.pendingRead, false);
      h.time(deadline);
      h.act({ type: 'CHECK' });
      assert.equal(h.state.circuitBreaker.reason, 'TIMEOUT');
    } else {
      assert.equal(state.metrics.terminated, 0);
      assert.equal(state.circuitBreaker.open, true);
    }
  }
});

test('原回调先到或后到均可按账本补录，截止前后均拒绝拼接键、时间、映射和冲突终态', async () => {
  const a = { eventId: id(71), laneId: id(1), attemptId: id(1), runId: id(1), at: '2026-12-30T00:59:58.000Z' };
  const b = { ...a, eventId: id(72), at: '2026-12-30T00:59:55.000Z' };
  for (const now of ['2026-12-30T00:59:59.000Z', '2026-12-30T01:00:01.000Z']) {
    for (const mode of ['甲乙', '乙甲', '换键', '换时间', '换任务', '换运行', '冲突终态']) {
      const h = active();
      h.time(now);
      const reader = h.api.openReader(versionOf(h.state), id(1), id(1), ({ afterPosition }) =>
        mode === '冲突终态' && afterPosition === -1
          ? { items: [{ itemId: id(73), runId: id(1), status: 'failed' }], nextPosition: 0, hasMore: false }
          : { items: [], nextPosition: null, hasMore: false });
      for (const callback of mode === '乙甲' ? [b, a] : [a, b]) await reader.consume(callback);
      const api = h.open();
      const state = api.read();
      assert.equal(state.lanes[0].attempts[0].cursors.lastEventAt, a.at);
      const proof = { clientRequestId: id(1), taskId: id(1), childThreadId: id(1), runId: a.runId, at: a.at };
      if (mode === '换时间') proof.at = b.at;
      if (mode === '换任务') proof.taskId = id(2);
      if (mode === '换运行') proof.runId = id(2);
      const done = { ...completed(1), eventId: mode === '换键' ? b.eventId : a.eventId, completion: proof };
      api.apply(versionOf(state), done);
      const restored = h.open().read();
      const valid = mode === '甲乙' || mode === '乙甲';
      assert.equal(restored.metrics.terminated, valid ? 1 : 0);
      assert.equal(restored.circuitBreaker.open, !valid);
      if (valid) {
        assert.equal(restored.lanes[0].status, 'RETIRED');
        assert.equal(api.apply(versionOf(restored), done).applied, false);
      }
    }
  }
});

test('原映射与截止前结束时间必须同时可信，到期只收既成事实', () => {
  const proof = { clientRequestId: id(1), taskId: id(1), childThreadId: id(1), runId: id(1), at };
  for (const bad of [null, 'clientRequestId', 'taskId', 'childThreadId', 'runId', 'at', '缺时间', '截止时刻']) {
    const h = active();
    h.time(deadline);
    const completion = { ...proof };
    if (bad === '缺时间') delete completion.at;
    else if (bad === '截止时刻') completion.at = deadline;
    else if (bad) completion[bad] = bad === 'at' ? expiresAt : id(9);
    h.act({ ...completed(1), completion });
    if (bad) {
      assert.equal(h.state.phase, 'CIRCUIT_OPEN');
      assert.equal(h.state.metrics.terminated, 0);
    } else {
      assert.equal(h.open().read().metrics.terminated, 1);
      assert.equal(h.act(dispatch(2)).ticket, undefined);
      assert.equal(h.state.circuitBreaker.reason, 'TIMEOUT');
    }
  }
});

function integration() {
  const initial = seed();
  initial.cycle.commitAuthorized = true;
  const h = setup(initial);
  h.check();
  h.integrate('BUILD', { ok: true, gates, reason: null });
  h.integrate('SMOKE', { ok: true, gates: smoke, reason: null });
  return h;
}
const commitIntent = { type: 'INTENT', kind: 'COMMIT', effectId: id(20), laneId: null };
const committed = { ...smoke, commit: 'COMMITTED', commitId: mock };
const unread = { type: 'CURSORS', eventId: id(80), laneId: id(1), attemptId: id(1),
  cursors: { messages: 0, activity: 0, lastEventAt: at, seenDigest: hash(80), pendingRead: true } };

function acknowledge(read, n) {
  return { ...read, eventId: id(n), readId: read.readId ?? read.eventId, previousDigest: read.cursors.seenDigest,
    cursors: { ...read.cursors, pendingRead: false, seenDigest: hash(n) } };
}

test('直接读取重复不叠加，先清甲再读乙须单独清乙，甲乙重叠则重开后仍熔断', () => {
  for (const order of ['重复甲', '先清甲', '重叠']) {
    const h = setup();
    h.admit();
    h.run(dispatch(), mapped(1));
    h.act(completed(1));
    const a = { ...unread, readId: id(90) };
    const ack = acknowledge(a, 81);
    const b = { ...a, eventId: id(82), readId: id(92),
      previousDigest: order === '重叠' ? a.cursors.seenDigest : ack.cursors.seenDigest,
      cursors: { ...a.cursors, activity: 2, seenDigest: hash(82) } };
    h.act(a);
    assert.equal(h.act(a).applied, false);
    if (order === '重叠') h.act(b);
    h.act(ack);
    if (order === '先清甲') {
      h.act(b);
      h.act({ ...ack, eventId: id(83) });
    }
    const api = h.open();
    const state = api.read();
    const check = { type: 'CHECK', eventId: id(84) };
    if (order !== '重复甲') assert.throws(() => api.apply(versionOf(state), check));
    if (order === '重叠') {
      assert.equal(state.circuitBreaker.reason, 'EVIDENCE');
      assert.throws(() => api.apply(versionOf(state), { ...commitIntent, eventId: id(85) }));
      assert.equal(h.open().read().phase, 'CIRCUIT_OPEN');
      continue;
    }
    if (order === '先清甲') {
      assert.deepEqual(state.lanes[0].attempts[0].cursors, b.cursors);
      api.apply(versionOf(state), acknowledge(b, 86));
    }
    assert.equal(api.apply(versionOf(api.read()), check).state.phase, 'SERIAL_CHECK_GATE');
  }
});

test('跨路未读只推迟交接确认，合并完成的 85 和 100 强停计量不能回滚或放行第三路', () => {
  for (const calls of [85, 100]) {
    const h = setup();
    h.admit(slot(), slot(2), slot(3));
    for (const n of [1, 2]) h.run(dispatch(n), mapped(n));
    const read = { ...unread, laneId: id(2), attemptId: id(2) };
    h.act(read);
    const done = { ...completed(1), eventId: id(81), evidence: closing, handoff: stopped,
      budget: { ...budget, calls, stage: calls === 85 ? 'RELAY_85' : 'HARD_STOP' } };
    h.act(done);
    const api = h.open();
    const state = api.read();
    const attempt = state.lanes[0].attempts[0];
    assert.deepEqual(attempt.budget, done.budget);
    assert.deepEqual(attempt.evidence, closing);
    assert.equal(attempt.handoff, null);
    assert.equal(attempt.status, 'STOPPING');
    assert.equal(state.phase, 'HANDOFF_RELAY');
    assert.equal(state.metrics.terminated, 0);
    const third = { ...dispatch(3), eventId: id(82) };
    assert.throws(() => api.apply(versionOf(state), third));
    assert.throws(() => api.apply(versionOf(state), { ...handoffOnly, eventId: id(83) }));
    const cleared = api.apply(versionOf(state), acknowledge(read, 84)).state;
    assert.equal(api.apply(versionOf(cleared), done).applied, false);
    assert.throws(() => api.apply(versionOf(cleared), third));
    api.apply(versionOf(cleared), { ...handoffOnly, eventId: id(85) });
    const retired = h.open().read();
    assert.equal(retired.lanes[0].status, 'RETIRED');
    assert.equal(retired.metrics.terminated, 1);
    assert.equal(retired.metrics.passed, 0);
    assert.deepEqual(retired.lanes[0].attempts[0].handoff, stopped);
    h.sync();
    h.run(dispatch(3), mapped(3));
  }
});

test('未读覆盖所有代次，旧进度和旧读意图不能清除新挂起位', () => {
  const h = active();
  h.act(sample({ calls: 85, stage: 'RELAY_85' }));
  const relay = { ...handoffOnly, handoff: { ...stopped, deltaHash: slot(3).preflight.taskHash },
    next: { attemptId: id(3), clientRequestId: id(3), request: request(3, 1) } };
  h.act(unread);
  assert.throws(() => h.act(relay));
  const read = { ...unread, eventId: id(81), cursors: { ...unread.cursors, pendingRead: false, seenDigest: hash(81) } };
  h.act(read);
  assert.equal(h.open().read().lanes[0].attempts[0].cursors.pendingRead, true);
  const ack = { ...read, eventId: id(82), readId: unread.eventId, previousDigest: hash(80) };
  h.act(ack);
  h.act(relay);
  h.run(dispatch(3, 1), mapped(3));
  h.act({ ...completed(3), laneId: id(1) });
  h.run(dispatch(2), mapped(2));
  h.act(completed(2));
  h.act({ ...unread, eventId: id(83) });
  h.act({ ...ack, eventId: id(84) });
  assert.equal(h.open().read().lanes[0].attempts[0].cursors.pendingRead, true);
  assert.throws(() => h.act({ type: 'CHECK' }));
  h.act({ ...ack, eventId: id(85), readId: id(83) });
  h.act({ type: 'CHECK' });
  assert.equal(h.state.phase, 'SERIAL_CHECK_GATE');
});

test('持门后新未读撤销通过证据，旧提交许可与暂停均不能完成周期', () => {
  for (const timing of ['进门', '发证', '跳过提交', '已暂停请求']) {
    const h = integration();
    let ticket;
    if (timing === '发证') ticket = h.act(commitIntent).ticket;
    if (timing === '跳过提交' || timing === '已暂停请求') {
      h.act({ type: 'SKIP_COMMIT', result: { ok: true, gates: { ...smoke, commit: 'SKIPPED' }, reason: null } });
    }
    if (timing === '已暂停请求') {
      h.act(releaseOf(h.state));
      ticket = h.act({ type: 'INTENT', kind: 'PAUSE', laneId: null, effectId: id(21) }).ticket;
      h.consume(ticket);
    }
    h.act(unread);
    assert.throws(() => h.act(commitIntent));
    if (timing === '发证') assert.throws(() => h.consume(ticket));
    if (timing === '已暂停请求') h.act({ type: 'RECONCILE', ticket, result: { ok: true } });
    const state = h.open().read();
    assert.equal(state.circuitBreaker.reason, 'EVIDENCE');
    assert.deepEqual(state.gates, seed().gates);
    assert.equal(state.phase, 'CIRCUIT_OPEN');
  }
});

test('提交或跳过在释放前中断不能暂停，释放确认追加后可重放且不重复提交', () => {
  for (const skip of [false, true]) {
    const h = integration();
    const pause = { type: 'INTENT', kind: 'PAUSE', laneId: null, eventId: id(91), effectId: id(92) };
    const skipEvent = { type: 'SKIP_COMMIT', eventId: id(93),
      result: { ok: true, gates: { ...smoke, commit: 'SKIPPED' }, reason: null } };
    const release = { type: 'RELEASE_CONFIRMED', eventId: id(94), checkedTree: gates.checkedTree,
      commitId: skip ? null : mock };
    assert.throws(() => h.act(release));
    let result = skipEvent;
    if (!skip) {
      const { ticket } = h.act(commitIntent);
      h.consume(ticket);
      assert.throws(() => h.act(release));
      result = { type: 'RECEIPT', ticket, result: { ok: true, gates: committed, reason: null } };
    }
    h.storage.crash = true;
    assert.throws(() => h.act(result), /替换失败/);
    h.storage.crash = false;
    const saved = h.open();
    const before = saved.read();
    assert.equal(before.phase, 'LOCAL_COMMIT');
    assert.equal(before.gates.commit, skip ? 'SKIPPED' : 'COMMITTED');
    assert.equal(before.gates.commitId, release.commitId);
    assert.deepEqual(saved.outstanding(), []);
    for (const bad of [pause, { ...commitIntent, effectId: id(95), eventId: id(96) },
      { ...skipEvent, eventId: id(97) }, { ...release, checkedTree: hash(2) },
      { ...release, commitId: skip ? mock : null }]) {
      assert.throws(() => saved.apply(versionOf(before), bad));
    }
    assert.deepEqual(saved.read(), before);
    h.storage.crash = true;
    assert.throws(() => saved.apply(versionOf(before), release), /替换失败/);
    h.storage.crash = false;
    const restored = h.open();
    const version = versionOf(restored.read());
    assert.equal(restored.apply(version, release).applied, false);
    const { ticket } = restored.apply(version, pause);
    restored.consume(ticket);
    const done = restored.receive(ticket, { ok: true }).state;
    assert.equal(done.phase, 'CYCLE_DONE');
    assert.deepEqual(done.gates, before.gates);
    assert.deepEqual(h.open().read(), done);
  }
});

test('接管后旧持有者和旧代号不能替新持有者确认释放', () => {
  const h = integration();
  h.run(commitIntent, { ok: true, gates: committed, reason: null });
  h.act(releaseOf(h.state));
  const api = h.open(true);
  const old = versionOf(h.state);
  const state = api.apply(old, { type: 'TAKEOVER', eventId: id(91), ownerThreadId: id(99), expiresAt }).state;
  const version = versionOf(state);
  const pause = { type: 'INTENT', kind: 'PAUSE', laneId: null, eventId: id(92), effectId: id(93) };
  assert.throws(() => api.apply(version, pause));
  const release = { ...releaseOf(state), eventId: id(94) };
  assert.throws(() => api.apply({ ...version, fence: old.fence }, release));
  assert.throws(() => api.apply({ ...version, ownerThreadId: old.ownerThreadId }, release));
  const confirmed = api.apply(version, release).state;
  const { ticket } = api.apply(versionOf(confirmed), pause);
  assert.equal(ticket.fence, version.fence);
  api.consume(ticket);
  const next = h.open(true);
  const recovered = next.apply(versionOf(next.read()), {
    type: 'TAKEOVER', eventId: id(95), ownerThreadId: id(98), expiresAt,
  }).state;
  const receipt = { type: 'RECEIPT', eventId: id(96), ticket, result: { ok: true } };
  assert.throws(() => next.apply(versionOf(recovered), receipt));
  next.apply(versionOf(recovered), { ...receipt, type: 'RECONCILE' });
  assert.equal(h.open().read().phase, 'CYCLE_DONE');
});

test('提交已确认但释放失败保留事实；未知结果仅原票可补证，熔断不可冲销', () => {
  for (const mode of ['释放失败', '未知结果', '先熔断', '树漂移']) {
    const h = integration();
    const { ticket } = h.act(commitIntent);
    h.consume(ticket);
    if (mode === '先熔断') h.act({ type: 'FAULT', reason: 'STATE' });
    else {
      const result = mode === '释放失败' ? committed : mode === '树漂移'
        ? { ...committed, checkedTree: hash(9) } : { ...smoke, commit: 'FAILED' };
      h.act({ type: 'RECEIPT', ticket, result: { ok: false, reason: 'STATE', gates: result } });
    }
    const recovered = h.open();
    const before = recovered.read();
    assert.equal(before.circuitBreaker.reason, 'STATE');
    assert.throws(() => recovered.apply(versionOf(before), { ...commitIntent, eventId: id(22), effectId: id(23) }));
    if (mode !== '释放失败') {
      assert.equal(before.eventLog.pendingEffects[0].status, 'UNCERTAIN');
      if (mode === '树漂移') assert.deepEqual(before.gates, seed().gates);
      const proof = { type: 'RECONCILE', ticket, eventId: id(25), result: { ok: true, gates: committed, reason: null } };
      assert.throws(() => recovered.apply(versionOf(before), { ...proof, type: 'RECEIPT' }));
      const after = recovered.apply(versionOf(before), proof);
      assert.equal(recovered.apply(versionOf(after.state), proof).applied, false);
    }
    const state = h.open().read();
    assert.equal(state.phase, 'CIRCUIT_OPEN');
    assert.equal(state.circuitBreaker.reason, 'STATE');
    assert.equal(state.gates.commit, 'COMMITTED');
    assert.equal(state.gates.commitId, mock);
    assert.equal(state.gates.checkedTree, gates.checkedTree);
    assert.deepEqual(state.eventLog.pendingEffects, []);
  }
});
