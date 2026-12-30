import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assessLifecycle, auditSession } from '../lib/session.mjs';

const base = JSON.parse(readFileSync(new URL('../fixtures/session.json', import.meta.url), 'utf8'));
const run = (patch, history = []) => auditSession({ ...base, ...patch }, history);
const assess = patch => assessLifecycle({ ...base, unresolvedIssues: 0, ...patch });

test('首轮工程退役独立于双轮计分和预算，证据不足或仍有遗留不能退役', () => {
  const first = assess({ userTurns: 1, toolCalls: 7 });
  assert.equal(first.retire, true);
  assert.equal(first.scoreEligible, false);
  assert.equal(assess({ userTurns: 2, toolCalls: 7 }).scoreEligible, true);
  for (const patch of [{ userTurns: 0 }, { toolCalls: 6 }, { toolCalls: null }, { unresolvedIssues: 1 },
    { unresolvedIssues: undefined }, { evidenceComplete: false }, { automationFailed: true }, { compacted: true }]) {
    assert.equal(assess(patch).retire, false);
    assert.equal(assess(patch).scoreEligible, false);
  }
  assert.equal(assess({ userTurns: 1, calls: 85 }).budget, 'RELAY_85');
});

for (const key of ['calls', 'assistantTurns', 'inputTokens']) {
  test(key + '：独立生命周期的检查点、预警、换棒与硬停边界', () => {
    const scale = key === 'inputTokens' ? 2500 : 1;
    for (const [value, expected] of [
      [70 * scale - 1, 'NORMAL'], [70 * scale, 'CHECKPOINT_70'], [74 * scale, 'CHECKPOINT_70'],
      [75 * scale - 1, 'CHECKPOINT_70'], [75 * scale, 'WARN_75'], [84 * scale, 'WARN_75'],
      [85 * scale - 1, 'WARN_75'], [85 * scale, 'RELAY_85'], [100 * scale - 1, 'RELAY_85'],
      [100 * scale, 'HARD_STOP'], [100 * scale + 1, 'HARD_STOP'],
    ]) assert.equal(assess({ [key]: value }).budget, expected, String(value));
    for (const invalid of [null, undefined, '75', -1, 0.5]) {
      const result = assess({ [key]: invalid });
      assert.equal(result.budget, 'UNKNOWN');
      assert.deepEqual(result.missing, [key]);
    }
  });
}

test('服务端只能提升预算等级，缺测不抹去已知强信号，工具活动不充当上游调用', () => {
  assert.equal(assess({ handoffStatus: 'warn' }).budget, 'WARN_75');
  assert.equal(assess({ handoffStatus: 'rotate_required', calls: undefined }).budget, 'HARD_STOP');
  assert.equal(assess({ inputTokens: null, calls: 85, handoffStatus: 'warn' }).budget, 'RELAY_85');
  assert.equal(assess({ calls: 100, handoffStatus: 'ok' }).budget, 'HARD_STOP');
  assert.equal(assess({ calls: 70, inputTokens: undefined }).budget, 'UNKNOWN');
  assert.equal(assess({ handoffStatus: 'other' }).budget, 'UNKNOWN');
  assert.equal(assess({ toolCalls: 1000, handoffStatus: undefined }).budget, 'NORMAL');
});

for (const [metric, below, warn, max] of [
  ['calls', 74, 75, 100], ['assistantTurns', 74, 75, 100], ['inputTokens', 185000, 187500, 250000],
]) {
  test(metric + '：74%、预警前一单位、75%、硬限前一单位、100% 和超限', () => {
    for (const value of [below, warn - 1]) assert.equal(run({ [metric]: value }).status, 'PASS');
    for (const value of [warn, max - 1, max]) {
      const result = run({ [metric]: value });
      assert.equal(result.status, 'HANDOFF_NOW');
      assert.equal(result.handoffStatus, value === max ? 'rotate_required' : 'warn');
      assert.deepEqual(result.triggers, [metric]);
    }
    const over = run({ [metric]: max + 1 });
    assert.equal(over.status, 'BLOCK_VIOLATION');
    assert.equal(over.handoffStatus, 'rotate_required');
    assert.ok(over.reasons.includes('LIMIT_EXCEEDED'));
  });
}

test('真实用户 1/2 轮与合计 14/15 次分别判定；工具调用不计入上游调用', () => {
  assert.equal(run({ userTurns: 1 }).status, 'NEED_SECOND_TURN');
  assert.deepEqual(run({ userTurns: 1, toolCalls: 6 }).reasons, ['USER_TURNS', 'ACTIVITY_COUNT']);
  assert.equal(run({ userTurns: 2, toolCalls: 6 }).status, 'NEED_SECOND_TURN');
  assert.equal(run({ userTurns: 2, toolCalls: 7 }).status, 'PASS');
  assert.equal(run({ toolCalls: 100 }).status, 'PASS');
});

test('预警优先于补轮，最严重的服务端或本地等级生效', () => {
  for (const level of ['warn', 'rotate_required']) {
    const result = run({ userTurns: 1, handoffStatus: level });
    assert.equal(result.status, 'HANDOFF_NOW');
    assert.equal(result.handoffStatus, level);
  }
  assert.equal(run({ calls: 100, handoffStatus: 'warn' }).handoffStatus, 'rotate_required');
  assert.deepEqual(run({ inputTokens: 190000, calls: 75 }).triggers, ['calls', 'inputTokens']);
});

for (const [patch, reason] of [
  [{ models: ['gpt-6.2-sol', 'gpt-6.3-astra'] }, 'MODEL_CHANGED'],
  [{ models: ['unknown'] }, 'MODEL'],
  [{ provider: 'other' }, 'PROVIDER'],
  [{ sameSession: false }, 'SESSION_CHANGED'],
  [{ compacted: true }, 'COMPACTED'],
  [{ historyModified: true }, 'HISTORY_MODIFIED'],
  [{ automationFailed: true }, 'AUTOMATION_FAILED'],
  [{ evidenceComplete: false }, 'MISSING_EVIDENCE'],
]) {
  test('阻断且不丢交接信号：' + reason, () => {
    const result = run({ ...patch, calls: 75 });
    assert.equal(result.status, 'BLOCK_VIOLATION');
    assert.equal(result.handoffStatus, 'warn');
    assert.ok(result.reasons.includes(reason));
  });
}

test('独立新会话可用 Sol，历史指纹即使已结束也不得重派', () => {
  assert.equal(run({ models: ['gpt-6.2-sol'] }).status, 'PASS');
  const prior = { taskHash: base.taskHash, status: 'closed', scope: ['lib'] };
  assert.deepEqual(run({}, [prior]).reasons, ['DUPLICATE']);
});

test('拒绝计数错误、证据缺失、无效枚举和携带原始活动的输入', () => {
  for (const patch of [
    { calls: -1 }, { calls: 0.5 }, { calls: '75' }, { calls: Number.MAX_SAFE_INTEGER + 1 },
    { taskHash: '' }, { models: [] }, { sameSession: 'false' }, { handoffStatus: 'maybe' },
    { toolCalls: null }, { userTurns: undefined }, { items: [] },
  ]) assert.throws(() => run(patch), TypeError);
});
