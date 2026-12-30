import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { reduce } from '../lib/reducer.mjs';
import { createSerialStages, runSerialGate } from '../lib/serial-gate.mjs';
import { createStateStore, versionOf } from '../lib/state-store.mjs';

const id = 'mock-placeholder';
const digest = value => createHash('sha256').update(value).digest('hex');
const tree = digest(id);
const drift = digest(tree);
const paths = [id + '/a.mjs', id + '/b.mjs'];
const pending = {
  writeAudit: 'PENDING', build: 'PENDING', smoke: 'PENDING',
  checkedTree: null, commit: 'PENDING', commitId: null,
};
const passed = {
  writeAudit: 'PASS', build: 'PASS', smoke: 'PASS',
  checkedTree: tree, commit: 'COMMITTED', commitId: id,
};
const skipped = { ...passed, commit: 'SKIPPED', commitId: null };

function fixture() {
  const state = {
    phase: 'SERIAL_CHECK_GATE',
    cycle: {
      projectId: id, cycleId: id, baseRevision: id,
      commitAuthorized: true, fixRounds: 0, maxFixRounds: 2,
    },
    lease: { ownerThreadId: id, fence: 1, exclusive: 'CHECK' },
    supervisor: { threadId: id, nonPirtenVerified: true },
    lanes: [{ status: 'RETIRED', scope: [id], attempts: [{ cursors: { pendingRead: false } }] }],
    metrics: { running: 0 },
    circuitBreaker: { open: false },
    eventLog: { pendingEffects: [] },
    gates: { ...pending },
  };
  const snapshot = {
    fence: 1, baseRevision: id, tree, writeAudit: 'PASS',
    writtenPaths: [...paths], changedPaths: [...paths].reverse(),
  };
  const events = [];
  const lock = {
    inspect(stage) { events.push(stage); return { ...snapshot, commitAuthorized: state.cycle.commitAuthorized }; },
    release() { events.push('释放'); return true; },
  };
  const adapters = {
    acquire(context) { events.push('获取'); return context.projectId === state.cycle.projectId ? lock : null; },
    build(target) { events.push('构建'); return { ok: true, tree: target.checkedTree }; },
    smoke(target) { events.push('冒烟'); return { ok: true, tree: target.checkedTree }; },
    commit(target) {
      events.push('提交');
      return {
        ok: true, commitId: id, baseRevision: target.baseRevision, tree: target.checkedTree,
        paths: [...target.paths].reverse(),
      };
    },
  };
  return { state, snapshot, events, lock, adapters, run: () => runSerialGate(state, adapters) };
}

test('同一份目标树和显式路径从检查传到冒烟和提交，全程只持有一把锁', async () => {
  const { state, events, adapters, run } = fixture();
  const targets = [];
  for (const action of ['build', 'smoke', 'commit']) {
    const original = adapters[action];
    adapters[action] = target => { targets.push(target); return original(target); };
  }
  assert.deepEqual(await run(), { ok: true, reason: null, gates: passed });
  assert.deepEqual(events, ['获取', 'CHECK', '构建', 'SMOKE', '冒烟', 'COMMIT', '提交', '释放']);
  assert.deepEqual(targets.map(target => target.stage), ['CHECK', 'SMOKE', 'COMMIT']);
  for (const target of targets) {
    assert.equal(target.checkedTree, tree);
    assert.deepEqual(target.paths, paths);
    assert.ok(Object.isFrozen(target) && Object.isFrozen(target.paths));
  }
  assert.deepEqual(state.gates, pending);
});

test('同项目跨周期竞争不能进门，其他项目可运行，释放后可重新取得', async () => {
  const first = fixture();
  const second = fixture();
  second.state.cycle.cycleId = drift;
  const other = fixture();
  other.state.cycle.projectId = tree;
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  first.adapters.smoke = () => { entered.resolve(); return finish.promise; };
  const running = first.run();
  await entered.promise;
  try {
    assert.equal((await second.run()).ok, false);
    assert.deepEqual(second.events, []);
    assert.equal((await other.run()).ok, true);
  } finally {
    finish.resolve({ ok: true, tree });
  }
  assert.equal((await running).ok, true);
  assert.equal((await second.run()).ok, true);
});

test('未退役、任一尝试未读或缺证、未结动作、非独占检查、熔断或主体不可信时拒绝取锁', async () => {
  for (const change of [
    state => { state.lanes[0].status = 'RUNNING'; },
    state => { state.lanes[0].attempts.unshift({ cursors: { pendingRead: true } }); },
    state => { state.lanes[0].attempts[0].cursors.pendingRead = true; },
    state => { state.lanes[0].attempts = []; },
    state => { delete state.lanes[0].attempts[0].cursors; },
    state => { state.metrics.running = 1; },
    state => { state.eventLog.pendingEffects.push({}); },
    state => { state.lease.exclusive = 'COMMIT'; },
    state => { state.circuitBreaker.open = true; },
    state => { state.supervisor.nonPirtenVerified = false; },
    state => { state.cycle.commitAuthorized = id; },
  ]) {
    const { state, events, run } = fixture();
    change(state);
    assert.equal((await run()).reason, 'STATE');
    assert.deepEqual(events, []);
  }
  const denied = fixture();
  denied.adapters.acquire = () => null;
  assert.equal((await denied.run()).reason, 'STATE');
  assert.deepEqual(denied.events, []);
});

test('无授权或无净变更仍完成检查和冒烟，记录跳过，不碰提交器', async () => {
  for (const authorized of [false, true]) {
    const { state, snapshot, events, run } = fixture();
    state.cycle.commitAuthorized = authorized;
    if (authorized) snapshot.changedPaths = [];
    assert.deepEqual(await run(), {
      ok: true, reason: null, gates: { ...passed, commit: 'SKIPPED', commitId: null },
    });
    assert.deepEqual(events, ['获取', 'CHECK', '构建', 'SMOKE', '冒烟', 'COMMIT', '释放']);
  }
});

test('检查或冒烟之后重新读取树、基线、代号及写集，漂移时清空证据并阻断后续动作', async () => {
  for (const action of ['build', 'smoke']) {
    for (const change of [
      snapshot => { snapshot.tree = drift; },
      snapshot => { snapshot.baseRevision = drift; },
      snapshot => { snapshot.fence++; },
      snapshot => { snapshot.changedPaths.pop(); },
      snapshot => { snapshot.writtenPaths.push(id + '/c.mjs'); },
    ]) {
      const { adapters, events, snapshot, run } = fixture();
      const original = adapters[action];
      adapters[action] = target => { change(snapshot); return original(target); };
      assert.deepEqual(await run(), { ok: false, gates: pending, reason: 'STATE' });
      assert.ok(!events.includes('提交'));
      if (action === 'build') assert.ok(!events.includes('冒烟'));
      assert.equal(events.at(-1), '释放');
    }
  }
});

test('越界写后复原、净变更缺失归属、路径别名与控制目录均拒绝构建', async () => {
  for (const change of [
    snapshot => { snapshot.writtenPaths.push(id + '-other/a.mjs'); },
    snapshot => { snapshot.changedPaths.push(id + '/c.mjs'); },
    snapshot => { snapshot.writtenPaths.push(id + '/../a.mjs'); },
    snapshot => { snapshot.writtenPaths.push(paths[0].toUpperCase()); },
    snapshot => { snapshot.writtenPaths.push(id + '/.pirten-autopilot/a.mjs'); },
    snapshot => { snapshot.writeAudit = 'FAIL'; },
    snapshot => { snapshot.writeAudit = 'PENDING'; },
  ]) {
    const { snapshot, run, events } = fixture();
    change(snapshot);
    const result = await run();
    assert.equal(result.ok, false);
    assert.equal(result.gates.checkedTree, null);
    assert.deepEqual(events, ['获取', 'CHECK', '释放']);
  }
  const conflict = fixture();
  conflict.state.lanes.push({ ...conflict.state.lanes[0], scope: [paths[0]] });
  assert.equal((await conflict.run()).reason, 'SCOPE');
  assert.deepEqual(conflict.events, []);
});

test('整门只报告本轮工程失败和失败阶段，不沿用旧通过，不自行计轮或判定熔断', async () => {
  for (const action of ['build', 'smoke']) {
    for (const rounds of [0, 1, 2]) {
      const { state, run, adapters, events } = fixture();
      state.cycle.fixRounds = rounds;
      state.gates = { ...passed, commit: 'PENDING', commitId: null };
      adapters[action] = () => ({ ok: false, tree, reason: 'ENGINEERING' });
      assert.deepEqual(await run(), {
        ok: false, reason: 'ENGINEERING',
        gates: { ...pending, writeAudit: 'PASS', checkedTree: tree, build: 'PASS', [action]: 'FAIL' },
      });
      assert.equal(events.at(-1), '释放');
      assert.ok(!events.includes('提交'));
      assert.equal(state.cycle.fixRounds, rounds);
    }
  }
});

test('工程失败同时发生写集越界或树漂移时先阻断，不能进入返工', async () => {
  for (const action of ['build', 'smoke']) {
    for (const reason of ['SCOPE', 'STATE']) {
      const { snapshot, run, adapters, events } = fixture();
      adapters[action] = () => {
        if (reason === 'SCOPE') snapshot.writtenPaths.push(id + '-other/a.mjs');
        else snapshot.tree = drift;
        return { ok: false, tree, reason: 'ENGINEERING' };
      };
      assert.equal((await run()).reason, reason);
      assert.ok(!events.includes('提交'));
      assert.equal(events.at(-1), '释放');
    }
  }
});

test('冒烟期间撤回提交授权后即使原有快照允许，也不能执行提交器', async () => {
  const { state, run, adapters, events } = fixture();
  adapters.smoke = () => {
    state.cycle.commitAuthorized = false;
    return { ok: true, tree };
  };
  assert.equal((await run()).gates.commit, 'SKIPPED');
  assert.ok(!events.includes('提交'));
});

test('已有提交记录或结果未知的快照不得重放', async () => {
  for (const commit of ['COMMITTED', 'FAILED', 'SKIPPED']) {
    const { state, run, events } = fixture();
    state.gates = { ...passed, commit, commitId: commit === 'COMMITTED' ? id : null };
    assert.equal((await run()).reason, 'STATE');
    assert.deepEqual(events, []);
  }
});

test('错误树、缺少断言、环境故障与执行异常均不能当成可返工的缺陷', async () => {
  for (const action of ['build', 'smoke']) {
    for (const fail of [
      () => ({ ok: true, tree: drift }),
      () => ({ ok: true }),
      () => ({ ok: false, tree, reason: 'GATE' }),
      async () => { throw new Error(id); },
    ]) {
      const { run, adapters, events } = fixture();
      adapters[action] = fail;
      const result = await run();
      assert.equal(result.ok, false);
      assert.notEqual(result.reason, 'ENGINEERING');
      assert.deepEqual(result.gates, pending);
      assert.ok(!events.includes('提交'));
      assert.equal(events.at(-1), '释放');
    }
  }
});

test('提交必须核实实际树、父基线、完整文件集与标识，异常或未知回执不重试', async () => {
  for (const [change, reason] of [
    [receipt => { receipt.paths.push(id + '/c.mjs'); }, 'SCOPE'],
    [receipt => { receipt.paths.push(id + '-other/a.mjs'); }, 'SCOPE'],
    [receipt => { receipt.paths.pop(); }, 'SCOPE'],
    [receipt => { receipt.tree = drift; }, 'STATE'],
    [receipt => { receipt.baseRevision = drift; }, 'STATE'],
    [receipt => { receipt.commitId = null; }, 'EVIDENCE'],
    [receipt => { receipt.ok = false; }, 'GATE'],
    [() => { throw new Error(id); }, 'GATE'],
  ]) {
    const { run, adapters, events } = fixture();
    const original = adapters.commit;
    adapters.commit = target => {
      const receipt = original(target);
      change(receipt);
      return receipt;
    };
    const result = await run();
    assert.equal(result.ok, false);
    assert.equal(result.reason, reason);
    assert.equal(result.gates.commit, 'FAILED');
    assert.equal(result.gates.checkedTree, tree);
    assert.equal(result.gates.commitId, null);
    assert.equal(events.filter(event => event === '提交').length, 1);
    assert.equal(events.at(-1), '释放');
  }
});

test('取证异常仍释放锁；释放未确认时不能宣告成功，也不能抹去已确认提交', async () => {
  const broken = fixture();
  broken.lock.inspect = () => { throw new Error(id); };
  assert.deepEqual(await broken.run(), { ok: false, gates: pending, reason: 'EVIDENCE' });
  assert.deepEqual(broken.events, ['获取', '释放']);

  for (const release of [() => false, async () => { throw new Error(id); }]) {
    const { lock, run } = fixture();
    lock.release = release;
    assert.deepEqual(await run(), { ok: false, gates: passed, reason: 'STATE' });
  }
});

// 仅模拟上游运行状态和存储介质；意图、领用、回执、恢复、对账和暂停用真实控制面。
const at = '2026-12-30T00:00:00.000Z';
const deadline = '2026-12-30T01:00:00.000Z';

function initialState(authorized) {
  return {
    schemaVersion: 1, revision: 0, phase: 'IDLE',
    cycle: { cycleId: id, projectId: id, environmentId: id, baseRevision: id,
      planDigest: tree, policyVersion: id, createdAt: at, updatedAt: at, deadline, parallelism: 1,
      fixRounds: 0, maxFixRounds: 2, commitAuthorized: authorized, watchdogAuthorized: true,
      autoCompactTokenLimit: 1000000, titleRoute: 'DISABLED', admission: 'VERIFIED' },
    supervisor: { parentThreadId: id, threadId: id, taskId: id, runId: id,
      providerInstanceId: 'antigravity', model: 'gemini-pro-orchestrator-neon', nonPirtenVerified: true,
      delegationAuthorized: true, capabilitiesVerified: true },
    lease: { ownerThreadId: id, fence: 1, expiresAt: '2026-12-30T02:00:00.000Z', exclusive: 'NONE' },
    watchdog: { scheduledTaskId: id, enabled: true, pausePending: false, bindToCurrentThread: true,
      freshSession: false, sendMode: 'queue', schedule: { type: 'interval', everyMs: 900000 },
      nextRunAt: null, lastReconciledAt: null, staleAfterMs: 60000, lastWakeId: null },
    redaction: { policyDigest: tree,
      layer1: { preToolUseTrusted: true, denyProbePassed: true, sandboxVerified: true },
      layer2: { repositoryScanned: true, dispatchScanned: true, registryVerified: true },
      layer3: { mode: 'block-locally', httpVerified: true, websocketVerified: true,
        historyVerified: true, routeVerified: true, replacementApproved: false, policyPinned: true } },
    lanes: [], gates: { ...pending },
    circuitBreaker: { open: false, reason: null, openedAt: null, affectedLaneId: null, manualResetRequired: false },
    eventLog: { journalPosition: -1, journalDigest: null, lastEventId: null, pendingEffects: [] },
    metrics: { started: 0, running: 0, terminated: 0, passed: 0, missingEvidence: 0, hardViolations: 0,
      relays: 0, duplicatesPrevented: 0, duplicateDispatches: 0, localBlocks: 0, redactedFields: 0, passRate: null },
  };
}

function gateReducer(state, event, time, index) {
  const running = event.type === 'MOCK_RUNNING';
  if (!running && event.type !== 'MOCK_RETIRED') return reduce(state, event, time, index);
  assert.equal(state.phase, 'PLANNING');
  const ref = id + '-' + state.cycle.fixRounds;
  state.lanes = [{
    laneId: ref, scope: [id], scopeDigest: digest(JSON.stringify([id])), isolation: 'shared',
    providerInstanceId: 'codex', provider: 'pirten', model: 'gpt-6.3-astra', reasoningEffort: 'ultra',
    status: running ? 'RUNNING' : 'RETIRED', deadline, currentAttemptId: ref, attempts: [{
      attemptId: ref, predecessorId: null, taskHash: digest(ref), childThreadId: ref, sessionRef: ref,
      handoff: null, status: running ? 'ACTIVE' : 'RETIRED',
      deliveries: [{ clientRequestId: ref, kind: 'DISPATCH', taskId: ref, runId: ref, status: running ? 'SENT' : 'SETTLED' }],
      cursors: { messages: -1, activity: -1, pendingRead: false, seenDigest: null, lastEventAt: null },
      budget: { calls: 8, assistantTurns: 8, inputTokens: 800, userTurns: 1, toolCalls: 7,
        handoffStatus: 'ok', stage: 'NORMAL', measuredAt: at, contextHeadroom: 10000 },
      evidence: { sameSession: true, compacted: false, historyModified: false, automationFailed: false,
        evidenceComplete: true, originVerified: true, writeAudit: 'PASS', engineering: 'PASS',
        sessionVerdict: 'NEED_SECOND_TURN', reportDigest: tree },
    }],
  }];
  state.metrics.started++;
  if (running) state.metrics.running++;
  else {
    state.metrics.terminated++;
    state.metrics.passRate = 0;
  }
  state.phase = 'EXECUTING_LANES';
}

function controlFixture(authorized = true) {
  let snapshot = null;
  let journal = null;
  let now = at;
  const storage = {
    exclusive: fn => fn(),
    load: () => ({ snapshot, journal }),
    append(line) { journal = (journal ?? '') + line; },
    replace(data) { snapshot = data; },
  };
  const open = () => createStateStore(storage, gateReducer, { clock: () => now });
  const api = open();
  let seq = 0;
  const act = type => api.apply(versionOf(api.read()), { type, eventId: id + ':setup:' + ++seq }).state;
  api.initialize(initialState(authorized));
  act('PLAN');
  function start() {
    act('MOCK_RETIRED');
    const state = act('CHECK');
    const { events, adapters, lock, snapshot } = fixture();
    snapshot.commitAuthorized = authorized;
    adapters.stages = createSerialStages(api, state);
    return { state, events, adapters, lock, snapshot, run: () => runSerialGate(state, adapters) };
  }
  return { start, api, open, storage, expire() { now = deadline; } };
}

function requestPause(api) {
  return api.apply(versionOf(api.read()), {
    type: 'INTENT', kind: 'PAUSE', laneId: null, eventId: id + '-2', effectId: id + '-3',
  }).ticket;
}

function pause(api) {
  const ticket = requestPause(api);
  assert.equal(api.consume(ticket).kind, 'PAUSE');
  return api.receive(ticket, { ok: true }).state;
}

test('取消失败后同实例和重开实例均在发票前拒绝更换请求号，执行总数为一', () => {
  const { api, open } = controlFixture();
  const running = api.apply(versionOf(api.read()), { type: 'MOCK_RUNNING', eventId: id }).state;
  const { laneId } = running.lanes[0];
  api.apply(versionOf(running), { type: 'FAULT', eventId: id + ':fault', laneId, reason: 'SCOPE' });
  let issued = 0;
  let executions = 0;
  function cancel(control, effectId) {
    const { ticket } = control.apply(versionOf(control.read()), {
      type: 'INTENT', kind: 'CANCEL', laneId, eventId: effectId + ':intent', effectId,
    });
    issued++;
    control.consume(ticket);
    executions++;
    return control.receive(ticket, { ok: false, reason: 'TRANSPORT' }).state;
  }
  const failed = cancel(api, id + ':first');
  assert.equal(failed.circuitBreaker.reason, 'SCOPE');
  assert.equal(failed.lanes[0].attempts[0].deliveries[0].status, 'CANCEL_REQUESTED');
  const outstanding = api.outstanding();
  assert.equal(outstanding.length, 1);
  assert.equal(outstanding[0].ticket.effectId, id + ':first');
  assert.equal(outstanding[0].status, 'UNCERTAIN');
  for (const control of [api, open()]) {
    assert.throws(() => cancel(control, id + ':second'));
    assert.equal(issued, 1);
    assert.equal(executions, 1);
    assert.deepEqual(control.read(), failed);
    assert.deepEqual(control.outstanding(), outstanding);
  }
});

test('同一项目锁内逐阶段登记、领用、执行、核实和归并，跳过提交不产生提交意图', async () => {
  for (const authorized of [true, false]) {
    const { start, open } = controlFixture(authorized);
    const { events, adapters, run } = start();
    const stages = adapters.stages;
    const results = [];
    adapters.stages = {
      ...stages,
      intent(kind, target) { events.push('意图:' + kind); return stages.intent(kind, target); },
      consume(ticket) {
        const effect = stages.consume(ticket);
        events.push('领用:' + effect.kind);
        return effect;
      },
      receipt(ticket, result) {
        results.push(result);
        events.push('归并');
        return stages.receipt(ticket, result);
      },
      skip(result) { events.push('跳过'); return stages.skip(result); },
      confirmRelease(gates) { events.push('确认释放'); return stages.confirmRelease(gates); },
    };
    const final = await run();
    const expected = authorized ? passed : skipped;
    assert.deepEqual(final, { ok: true, gates: expected, reason: null });
    assert.deepEqual(events, [
      '获取', 'CHECK', '意图:BUILD', '领用:BUILD', '构建', 'SMOKE', '归并',
      '意图:SMOKE', '领用:SMOKE', '冒烟', 'COMMIT', '归并',
      ...(authorized ? ['意图:COMMIT', '领用:COMMIT', '提交', '归并'] : ['跳过']), '释放', '确认释放',
    ]);
    const built = { ...pending, writeAudit: 'PASS', build: 'PASS', checkedTree: tree };
    assert.deepEqual(results.map(result => result.gates), [
      built, { ...built, smoke: 'PASS' }, ...(authorized ? [passed] : []),
    ]);
    const recovered = open().read();
    assert.deepEqual(recovered.gates, expected);
    assert.equal(recovered.eventLog.pendingEffects.length, 0);
    assert.equal(pause(open()).phase, 'CYCLE_DONE');
    assert.deepEqual(open().read().gates, expected);
  }
});

test('用真实阶段回执连续触发构建、冒烟和构建失败，由控制面返工两轮后第三次熔断', async () => {
  const { start, open } = controlFixture();
  for (const [round, action] of ['build', 'smoke', 'build'].entries()) {
    const { run, adapters, events } = start();
    adapters[action] = () => ({ ok: false, tree, reason: 'ENGINEERING' });
    const result = await run();
    assert.equal(result.reason, 'ENGINEERING');
    assert.equal(result.gates[action], 'FAIL');
    assert.ok(!events.includes('提交'));
    const recovered = open().read();
    assert.equal(recovered.cycle.fixRounds, Math.min(round + 1, 2));
    assert.equal(recovered.phase, round === 2 ? 'CIRCUIT_OPEN' : 'PLANNING');
    assert.equal(recovered.circuitBreaker.reason, round === 2 ? 'FIX_LIMIT' : null);
    assert.deepEqual(recovered.gates, pending);
    assert.deepEqual(recovered.eventLog.pendingEffects, []);
  }
});

test('到期或已有首故障时，构建和冒烟的工程失败只结清原票，不返工或提交', async () => {
  for (const action of ['build', 'smoke']) {
    for (const [reason, expired] of [['TIMEOUT', true], ['STATE', false], ['STATE', true]]) {
      const { start, api, open, expire } = controlFixture();
      const { run, adapters, events } = start();
      let claimed;
      adapters[action] = () => {
        [claimed] = api.outstanding();
        if (reason === 'STATE') api.apply(versionOf(api.read()), { type: 'FAULT', eventId: id, reason });
        if (expired) expire();
        return { ok: false, tree, reason: 'ENGINEERING' };
      };
      const result = await run();
      assert.equal(claimed.status, 'CLAIMED');
      assert.equal(result.reason, 'ENGINEERING');
      assert.equal(result.gates[action], 'FAIL');
      assert.equal(events.at(-1), '释放');
      assert.ok(!events.includes('提交'));
      const restored = open();
      const state = restored.read();
      assert.equal(state.phase, 'CIRCUIT_OPEN');
      assert.equal(state.circuitBreaker.reason, reason);
      assert.equal(state.cycle.fixRounds, 0);
      assert.deepEqual(state.gates, pending);
      assert.deepEqual(restored.outstanding(), []);
      assert.equal(restored.apply(versionOf(state), {
        type: 'RECONCILE', eventId: id + ':again', ticket: claimed.ticket, result,
      }).applied, false);
    }
  }
});

test('工程失败须与领用阶段和目标树一致，替代故障不能冒充已结清的回执', async () => {
  const { start, open } = controlFixture();
  const { run, adapters } = start();
  let original;
  const { receipt } = adapters.stages;
  adapters.smoke = () => ({ ok: false, tree, reason: 'ENGINEERING' });
  adapters.stages.receipt = (ticket, result) => {
    if (result.ok) return receipt(ticket, result);
    original = { ticket, result };
    return receipt(ticket, { ...result, gates: { ...result.gates, commitId: id } });
  };
  assert.equal((await run()).reason, 'STATE');
  const restored = open();
  const state = restored.read();
  assert.equal(state.circuitBreaker.reason, 'EVIDENCE');
  const { ticket, result } = original;
  assert.deepEqual(restored.outstanding(), [{ ticket, status: 'UNCERTAIN' }]);
  for (const change of [
    { checkedTree: drift }, { checkedTree: null }, { writeAudit: 'FAIL' },
    { build: 'FAIL', smoke: 'PENDING' }, { smoke: 'PASS' }, { commit: 'SKIPPED' },
  ]) {
    assert.throws(() => restored.apply(versionOf(state), {
      type: 'RECONCILE', eventId: id + ':wrong', ticket, result: { ...result, gates: { ...result.gates, ...change } },
    }));
  }
  const settled = restored.apply(versionOf(state), { type: 'RECONCILE', eventId: id, ticket, result }).state;
  assert.deepEqual(settled.eventLog.pendingEffects, []);
  assert.equal(settled.circuitBreaker.reason, 'EVIDENCE');
  assert.equal(settled.cycle.fixRounds, 0);
  assert.deepEqual(open().read(), settled);
});

test('直到提交前取证才发现树漂移，控制面撤销旧构建通过，不再申请提交也不计返工', async () => {
  const { start, open } = controlFixture();
  const { lock, events, run } = start();
  const { inspect } = lock;
  lock.inspect = stage => {
    const evidence = inspect(stage);
    return stage === 'COMMIT' ? { ...evidence, tree: drift } : evidence;
  };
  assert.deepEqual(await run(), { ok: false, reason: 'STATE', gates: pending });
  assert.ok(events.includes('冒烟') && !events.includes('提交'));
  const recovered = open().read();
  assert.equal(recovered.phase, 'CIRCUIT_OPEN');
  assert.equal(recovered.cycle.fixRounds, 0);
  assert.deepEqual(recovered.gates, pending);
  assert.deepEqual(recovered.eventLog.pendingEffects, []);
});

test('提交或跳过后释放尚未返回，重开不能暂停；释放失败只允许故障停表', async () => {
  for (const authorized of [true, false]) {
    const { start, open } = controlFixture(authorized);
    const { run, events, lock } = start();
    const gates = authorized ? passed : skipped;
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    lock.release = () => { entered.resolve(); return finish.promise; };
    const running = run();
    try {
      await Promise.race([entered.promise, running]);
      const concurrent = open();
      const before = concurrent.read();
      assert.equal(before.phase, 'LOCAL_COMMIT');
      assert.deepEqual(before.gates, gates);
      assert.throws(() => requestPause(concurrent));
      assert.deepEqual(open().read(), before);
    } finally {
      finish.resolve(false);
    }
    assert.deepEqual(await running, { ok: false, reason: 'STATE', gates });
    const restored = open();
    const state = restored.read();
    assert.equal(state.phase, 'CIRCUIT_OPEN');
    assert.equal(state.circuitBreaker.reason, 'STATE');
    if (authorized) assert.deepEqual(state.gates, passed);
    assert.deepEqual(restored.outstanding(), []);
    assert.equal(pause(restored).phase, 'CIRCUIT_OPEN');
    assert.equal(open().read().watchdog.enabled, false);
    assert.equal(events.filter(event => event === '提交').length, Number(authorized));
  }
});

test('最终回执追加后快照替换中断，即使释放成功也不得自动补写释放确认或重复提交', async () => {
  for (const authorized of [true, false]) {
    for (const released of [true, false]) {
      const { start, open, storage } = controlFixture(authorized);
      const { run, adapters, events, lock } = start();
      const gates = authorized ? passed : skipped;
      const { replace } = storage;
      const { receipt, skip } = adapters.stages;
      function interrupt() {
        storage.replace = () => { throw new Error('模拟回执已追加，快照替换中断'); };
      }
      adapters.stages.receipt = (ticket, result) => {
        if (result.gates.commit === 'COMMITTED') interrupt();
        return receipt(ticket, result);
      };
      adapters.stages.skip = result => { interrupt(); return skip(result); };
      lock.release = () => { events.push('释放'); return released; };
      const result = await run();
      storage.replace = replace;
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'STATE');
      assert.equal(events.at(-1), '释放');
      const restored = open();
      const state = restored.read();
      assert.equal(state.phase, 'LOCAL_COMMIT');
      assert.deepEqual(state.gates, gates);
      assert.deepEqual(restored.outstanding(), []);
      assert.throws(() => requestPause(restored));
      assert.throws(() => restored.apply(versionOf(state), {
        type: 'INTENT', kind: 'COMMIT', laneId: null, eventId: id, effectId: id,
      }));
      assert.equal((await runSerialGate(state, adapters)).reason, 'STATE');
      assert.deepEqual(open().read(), state);
      assert.equal(events.filter(event => event === '提交').length, Number(authorized));
    }
  }
});

test('释放已返回成功，但确认写入中断或到期被替换为故障，整门不得报告成功', async () => {
  for (const interrupt of [true, false]) {
    const { start, open, storage, expire } = controlFixture();
    const { run, events, lock } = start();
    const { append } = storage;
    lock.release = () => {
      if (interrupt) storage.append = () => { throw new Error('模拟释放确认尚未写入即中断'); };
      else expire();
      return true;
    };
    assert.deepEqual(await run(), { ok: false, reason: 'STATE', gates: passed });
    storage.append = append;
    const restored = open();
    const state = restored.read();
    assert.deepEqual(state.gates, passed);
    assert.equal(state.phase, interrupt ? 'LOCAL_COMMIT' : 'CIRCUIT_OPEN');
    if (interrupt) assert.throws(() => requestPause(restored));
    else assert.equal(state.circuitBreaker.reason, 'TIMEOUT');
    assert.equal(events.filter(event => event === '提交').length, 1);
  }
});

test('阶段适配器缺少释放确认时拒绝进门，释放途中撤走适配器也不能绕过确认', async () => {
  const { start, open } = controlFixture();
  const { run, events, adapters, lock } = start();
  delete adapters.stages.confirmRelease;
  assert.equal((await run()).reason, 'STATE');
  assert.deepEqual(events, []);
  adapters.stages.confirmRelease = () => false;
  lock.release = () => { delete adapters.stages; return true; };
  assert.deepEqual(await run(), { ok: false, reason: 'STATE', gates: passed });
  const state = open().read();
  assert.equal(state.circuitBreaker.reason, 'STATE');
  assert.deepEqual(state.gates, passed);
  assert.equal(events.filter(event => event === '提交').length, 1);
});

test('已领用提交票的普通回执也不能报跳过，首故障下仍能补回真实标识', async () => {
  const { start, open } = controlFixture();
  const { run, events, adapters } = start();
  const { receipt } = adapters.stages;
  let confirmed;
  adapters.stages.receipt = (ticket, result) => {
    if (result.gates.commit !== 'COMMITTED') return receipt(ticket, result);
    confirmed = { ticket, result };
    return receipt(ticket, { ...result, gates: skipped });
  };
  assert.deepEqual(await run(), { ok: false, reason: 'STATE', gates: passed });
  const restored = open();
  const state = restored.read();
  assert.equal(state.circuitBreaker.reason, 'EVIDENCE');
  assert.deepEqual(restored.outstanding(), [{ ticket: confirmed.ticket, status: 'UNCERTAIN' }]);
  const settled = restored.apply(versionOf(state), { type: 'RECONCILE', eventId: id, ...confirmed }).state;
  assert.equal(settled.circuitBreaker.reason, 'EVIDENCE');
  assert.equal(settled.gates.commit, 'COMMITTED');
  assert.equal(settled.gates.commitId, id);
  assert.equal(settled.gates.checkedTree, tree);
  assert.deepEqual(open().outstanding(), []);
  assert.equal(events.filter(event => event === '提交').length, 1);
});

test('提交器未交回结果，原票未知且不可重发，迟到的本地证据只消除待确认项', async () => {
  const { start, open } = controlFixture();
  const { run, events, adapters } = start();
  const commit = adapters.commit;
  let local;
  adapters.commit = target => {
    local = commit(target);
    throw new Error('模拟提交结果未送达');
  };
  const result = await run();
  assert.equal(result.ok, false);
  assert.equal(result.gates.commit, 'FAILED');
  assert.equal(result.gates.commitId, null);
  const restored = open();
  const state = restored.read();
  assert.equal(state.phase, 'CIRCUIT_OPEN');
  assert.equal(state.eventLog.pendingEffects.length, 1);
  const [effect] = state.eventLog.pendingEffects;
  assert.equal(effect.kind, 'COMMIT');
  assert.equal(effect.status, 'UNCERTAIN');
  const [{ ticket }] = restored.outstanding();
  assert.equal(ticket.effectId, effect.effectId);
  assert.throws(() => restored.consume(ticket));
  assert.throws(() => restored.apply(versionOf(state), {
    type: 'INTENT', kind: 'COMMIT', laneId: null, eventId: id, effectId: id,
  }));
  const receipt = { ok: true, reason: null, gates: { ...passed, checkedTree: local.tree, commitId: local.commitId } };
  const settled = restored.apply(versionOf(state), {
    type: 'RECONCILE', eventId: id + '-1', ticket, result: receipt,
  }).state;
  assert.equal(settled.phase, 'CIRCUIT_OPEN');
  assert.equal(settled.gates.commitId, id);
  assert.equal(settled.gates.checkedTree, tree);
  assert.deepEqual(settled.eventLog.pendingEffects, []);
  assert.equal(events.filter(event => event === '提交').length, 1);
});

test('提交写回中断后拒绝同树跳过，原票仍可补回标识，确认释放后才可暂停', async () => {
  const { start, storage, open } = controlFixture();
  const { run, events, adapters } = start();
  const { append } = storage;
  const { receipt } = adapters.stages;
  let confirmed;
  adapters.stages.receipt = (ticket, result) => {
    if (result.gates.commit === 'COMMITTED') {
      confirmed = structuredClone({ ticket, result });
      storage.append = () => { throw new Error('模拟回执尚未写入即中断'); };
    }
    return receipt(ticket, result);
  };
  assert.deepEqual(await run(), { ok: false, reason: 'STATE', gates: passed });
  storage.append = append;
  const restored = open();
  const before = restored.read();
  assert.equal(before.gates.commit, 'PENDING');
  assert.equal(before.eventLog.pendingEffects.length, 1);
  assert.deepEqual(restored.outstanding(), [{ ticket: confirmed.ticket, status: 'UNCERTAIN' }]);
  assert.throws(() => restored.consume(confirmed.ticket));
  assert.throws(() => restored.apply(versionOf(before), {
    type: 'INTENT', kind: 'COMMIT', laneId: null, eventId: id, effectId: id,
  }));
  const wrong = { ok: true, reason: null, gates: skipped };
  assert.throws(() => restored.apply(versionOf(before), {
    type: 'RECONCILE', eventId: id + ':wrong', ticket: confirmed.ticket, result: wrong,
  }));
  assert.throws(() => restored.apply(versionOf(before), {
    type: 'SKIP_COMMIT', eventId: id + ':skip', result: wrong,
  }));
  assert.deepEqual(open().read(), before);
  assert.deepEqual(restored.outstanding(), [{ ticket: confirmed.ticket, status: 'UNCERTAIN' }]);
  const settled = restored.apply(versionOf(before), {
    type: 'RECONCILE', eventId: id + '-1', ...confirmed,
  }).state;
  assert.deepEqual(settled.gates, passed);
  assert.equal(settled.phase, 'LOCAL_COMMIT');
  assert.equal(settled.eventLog.pendingEffects.length, 0);
  assert.throws(() => requestPause(open()));
  assert.equal(events.at(-1), '释放');
  assert.equal(createSerialStages(restored, settled).confirmRelease(confirmed.result.gates), true);
  const done = pause(open());
  assert.equal(done.phase, 'CYCLE_DONE');
  assert.equal(done.watchdog.enabled, false);
  assert.equal(done.gates.commitId, confirmed.result.gates.commitId);
  assert.equal(done.gates.checkedTree, tree);
  assert.equal(done.eventLog.pendingEffects.length, 0);
  assert.deepEqual(open().read(), done);
  assert.equal(events.filter(event => event === '提交').length, 1);
});

test('提交意图登记后旧尝试出现未读，拒绝领用并冻结原票，不能再调用提交器', async () => {
  const { start, open } = controlFixture();
  const { state, adapters, events, run } = start();
  const { intent, consume } = adapters.stages;
  const claimed = [];
  adapters.stages.intent = (kind, target) => {
    const ticket = intent(kind, target);
    if (kind === 'COMMIT') state.lanes[0].attempts.unshift({ cursors: { pendingRead: true } });
    return ticket;
  };
  adapters.stages.consume = ticket => {
    const effect = consume(ticket);
    claimed.push(effect.kind);
    return effect;
  };
  assert.equal((await run()).reason, 'STATE');
  assert.deepEqual(claimed, ['BUILD', 'SMOKE']);
  assert.ok(!events.includes('提交'));
  const recovered = open().read();
  assert.equal(recovered.phase, 'CIRCUIT_OPEN');
  assert.equal(recovered.eventLog.pendingEffects.length, 1);
  assert.equal(recovered.eventLog.pendingEffects[0].kind, 'COMMIT');
  assert.equal(recovered.eventLog.pendingEffects[0].status, 'UNCERTAIN');
});
