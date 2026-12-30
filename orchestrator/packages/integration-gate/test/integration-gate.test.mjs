import test from 'node:test';
import assert from 'node:assert/strict';
import { IntegrationGate, runIntegrationGate } from '../src/index.mjs';

const baseInput = (overrides = {}) => ({
  projectId: 'project-a',
  lanes: [{ laneId: 'lane-1', status: 'RETIRED' }],
  running: 0,
  pendingEffects: [],
  exclusiveProjectLease: true,
  watchdogPaused: true,
  commitAuthorized: true,
  changedPaths: ['orchestrator/packages/integration-gate/src/index.mjs'],
  authorizedPaths: ['orchestrator/packages/integration-gate/'],
  ...overrides,
});

test('按 CHECK → SMOKE → COMMIT 顺序完成独占门禁', async () => {
  const calls = [];
  const result = await runIntegrationGate(baseInput(), {
    build: async () => { calls.push('CHECK'); return { status: 'PASS', checkedTree: 'tree-1' }; },
    tree: async () => 'tree-1',
    smoke: async () => { calls.push('SMOKE'); return { status: 'PASS' }; },
    commit: async () => { calls.push('COMMIT'); return { status: 'COMMITTED', commitId: 'commit-1' }; },
  });
  assert.equal(result.status, 'COMMITTED');
  assert.deepEqual(calls, ['CHECK', 'SMOKE', 'COMMIT']);
  assert.equal(result.checkedTree, 'tree-1');
  assert.equal(result.commitId, 'commit-1');
  assert.equal(result.steps.COMMIT, 'PASS');
});

test('门禁前置条件不满足时立即熔断', async () => {
  const result = await runIntegrationGate(baseInput({ running: 1 }), {
    build: () => ({ status: 'PASS', checkedTree: 'tree-1' }),
  });
  assert.equal(result.status, 'CIRCUIT_OPEN');
  assert.equal(result.reason, 'GATE');
  assert.deepEqual(result.blockedBy, ['ZERO_RUNNING']);
});

test('未授权或无变更均跳过本地提交', async () => {
  const executors = {
    build: () => ({ status: 'PASS', checkedTree: 'tree-1' }),
    tree: () => 'tree-1',
    smoke: () => ({ status: 'PASS' }),
    commit: () => { throw new Error('不应调用提交器'); },
  };
  const unauthorized = await runIntegrationGate(baseInput({ commitAuthorized: false }), executors);
  assert.equal(unauthorized.status, 'SKIPPED');
  assert.equal(unauthorized.skipReason, 'UNAUTHORIZED');
  const unchanged = await runIntegrationGate(baseInput({ changedPaths: [] }), executors);
  assert.equal(unchanged.status, 'SKIPPED');
  assert.equal(unchanged.skipReason, 'NO_CHANGES');
});

test('checkedTree 漂移阻断提交', async () => {
  let reads = 0;
  const result = await runIntegrationGate(baseInput(), {
    build: () => ({ status: 'PASS', checkedTree: 'tree-1' }),
    tree: () => (++reads === 1 ? 'tree-1' : 'tree-2'),
    smoke: () => ({ status: 'PASS' }),
    commit: () => ({ status: 'COMMITTED', commitId: 'never' }),
  });
  assert.equal(result.status, 'CIRCUIT_OPEN');
  assert.equal(result.drift, 'TREE_DRIFT');
  assert.equal(result.manualResetRequired, true);
  assert.equal(result.commitId, null);
});

test('未知冒烟结果停机，不自动重试', async () => {
  let smokeCalls = 0;
  const result = await runIntegrationGate(baseInput(), {
    build: () => ({ status: 'PASS', checkedTree: 'tree-1' }),
    tree: () => 'tree-1',
    smoke: () => { smokeCalls += 1; return { status: 'UNKNOWN' }; },
    commit: () => ({ status: 'COMMITTED', commitId: 'never' }),
  });
  assert.equal(result.status, 'CIRCUIT_OPEN');
  assert.equal(result.reason, 'EVIDENCE');
  assert.equal(result.unknownStep, 'SMOKE');
  assert.equal(smokeCalls, 1);
});

test('树读取异常按未知证据停机', async () => {
  const result = await runIntegrationGate(baseInput(), {
    build: () => ({ status: 'PASS', checkedTree: 'tree-1' }),
    tree: () => { throw new Error('本地树读取失败'); },
    smoke: () => ({ status: 'PASS' }),
  });
  assert.equal(result.status, 'CIRCUIT_OPEN');
  assert.equal(result.reason, 'EVIDENCE');
  assert.equal(result.unknownStep, 'TREE');
});

test('可复现失败返工并废弃旧证据，最多两轮 Fix', async () => {
  let smokeCalls = 0;
  let fixCalls = 0;
  const result = await runIntegrationGate(baseInput(), {
    build: () => ({ status: 'PASS', checkedTree: 'tree-1' }),
    tree: () => 'tree-1',
    smoke: () => {
      smokeCalls += 1;
      return { status: 'FAIL', reproducible: true, defectId: `defect-${smokeCalls}` };
    },
    fix: () => { fixCalls += 1; return { status: 'PASS' }; },
  });
  assert.equal(result.status, 'CIRCUIT_OPEN');
  assert.equal(result.reason, 'FIX_LIMIT');
  assert.equal(result.outcome, 'FIX_LIMIT');
  assert.equal(result.fixRounds, 2);
  assert.equal(fixCalls, 2);
  assert.equal(result.discardedEvidence.length, 2);
  assert.equal(smokeCalls, 3);
});

test('授权路径是明确白名单，越界变更阻断', async () => {
  const result = await runIntegrationGate(baseInput({ changedPaths: ['outside/file.txt'] }), {
    build: () => ({ status: 'PASS', checkedTree: 'tree-1' }),
    tree: () => 'tree-1',
    smoke: () => ({ status: 'PASS' }),
    commit: () => ({ status: 'COMMITTED', commitId: 'never' }),
  });
  assert.equal(result.status, 'CIRCUIT_OPEN');
  assert.equal(result.reason, 'AUTHORIZATION');
  assert.deepEqual(result.unauthorizedPaths, ['outside/file.txt']);
});

test('同项目门禁串行，不同项目可并行', async () => {
  let active = 0;
  let maxActive = 0;
  const gate = new IntegrationGate({
    build: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      return { status: 'PASS', checkedTree: 'tree-1' };
    },
    tree: () => 'tree-1',
    smoke: () => ({ status: 'PASS' }),
  });
  const [sameA, sameB] = await Promise.all([
    gate.run(baseInput({ commitAuthorized: false })),
    gate.run(baseInput({ commitAuthorized: false })),
  ]);
  assert.equal(maxActive, 1);
  assert.equal(sameA.status, 'SKIPPED');
  assert.equal(sameB.status, 'SKIPPED');
  assert.equal(sameB.lock.waited, true);

  maxActive = 0;
  const [otherA, otherB] = await Promise.all([
    gate.run(baseInput({ projectId: 'project-b', commitAuthorized: false })),
    gate.run(baseInput({ projectId: 'project-c', commitAuthorized: false })),
  ]);
  assert.equal(otherA.status, 'SKIPPED');
  assert.equal(otherB.status, 'SKIPPED');
  assert.equal(maxActive, 2);
});

test('便捷函数之间仍共享项目独占锁', async () => {
  let active = 0;
  let maxActive = 0;
  const deps = {
    build: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      return { status: 'PASS', checkedTree: 'tree-1' };
    },
    tree: () => 'tree-1',
    smoke: () => ({ status: 'PASS' }),
  };
  const [first, second] = await Promise.all([
    runIntegrationGate(baseInput({ projectId: 'shared-project', commitAuthorized: false }), deps),
    runIntegrationGate(baseInput({ projectId: 'shared-project', commitAuthorized: false }), deps),
  ]);
  assert.equal(maxActive, 1);
  assert.equal(first.status, 'SKIPPED');
  assert.equal(second.status, 'SKIPPED');
  assert.equal(second.lock.waited, true);
});

