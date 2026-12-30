import test from 'node:test';
import assert from 'node:assert/strict';
import { createLedger } from '../proxy/history.mjs';
import { projectEvent } from '../proxy/http.mjs';
import { inspectEnvelope } from '../proxy/policy.mjs';
import { createProxy } from '../proxy/server.mjs';

const session = {
  cycleId: 'cycle', laneId: 'lane', attemptId: 'attempt', sessionRef: 'session',
  transport: 'http', policyVersion: 'v1',
};
const allow = () => 'allow';
const replacement = {
  mode: 'deterministic-redact', redactionApproved: true, replayVerified: true,
  clientStoresSanitized: true,
};
const user = '{"role":"user","content":"核对第一项"}';
const follow = '{"role":"user","content":"核对第二项"}';
const reasoning = '{"id":"r","type":"reasoning","encrypted_content":"mock-placeholder","summary":[]}';
const assistant = '{"role":"assistant","type":"message","content":[{"type":"output_text","text":"核对完成"}]}';
const call = id => JSON.stringify({
  type: 'function_call', name: 'inspect', call_id: id, arguments: '{"scope":"mock-placeholder"}',
});
const result = id => JSON.stringify({
  type: 'function_call_output', call_id: id, output: [{ type: 'input_text', text: '核对结果' }],
});
const raw = value => Buffer.from(value);
const packet = (items, previous, transport = 'http') => raw(
  '{' + (transport === 'websocket' ? '"type":"response.create",' : '') +
  (previous ? '"previous_response_id":"' + previous + '",' : '') +
  '"input":[' + items.join(',') + ']}',
);

function start(overrides = {}) {
  return createLedger({ ...session, ...overrides, blank: true });
}

function inspect(ledger, bytes, overrides = {}) {
  return inspectEnvelope(bytes, { ...session, history: ledger.snapshot(), classify: allow, ...overrides });
}

function accepted(ledger, bytes, overrides) {
  const decision = inspect(ledger, bytes, overrides);
  assert.equal(decision.ok, true, decision.reason);
  assert.equal(ledger.begin(decision), true);
  return decision;
}

function receipt(decision, responseId, output = []) {
  const { requestId, sequence } = decision.pending;
  return { requestId, sequence, responseId, output: raw('[' + output.join(',') + ']') };
}

const categories = new Set([
  'INVALID_JSON', 'INVALID_UTF8', 'LIMIT_EXCEEDED', 'INVALID_STRUCTURE', 'DUPLICATE_KEY',
  'POLICY_MISMATCH', 'INVALID_BINDING', 'HISTORY_MISMATCH', 'DUPLICATE_ITEM', 'CALL_MISMATCH',
  'UNKNOWN_EVENT', 'CLASSIFICATION_FAILED', 'RISK_BLOCKED', 'REWRITE_FAILED',
  'SESSION_FROZEN', 'REQUEST_PENDING',
]);

function reject(decision, reason) {
  assert.deepEqual(decision, { ok: false, reason: reason ?? decision.reason });
  assert.ok(categories.has(decision.reason));
}

for (const transport of ['http', 'websocket']) {
  test(transport + '：三轮确认，增量工具结果与完整前缀逐字节重放，模型输出不进入分类器', () => {
    const scanned = [];
    const options = { transport, classify: (text, field) => {
      scanned.push([text, field]);
      return 'allow';
    } };
    const ledger = start(options);
    const first = '{"role": "user", "content":[{"type":"input_text","text":"核对\\u4e00😀"}]}';
    const output = [reasoning, call('a')];
    const rounds = [
      [packet([first], null, transport), output],
      [packet([result('a')], 'first', transport), [assistant]],
      [packet([first, ...output, result('a'), assistant, follow], null, transport), []],
    ];
    for (const [index, [bytes, response]] of rounds.entries()) {
      const decision = accepted(ledger, bytes, options);
      assert.deepEqual(decision.bytes, bytes);
      assert.equal(ledger.snapshot().sequence, index);
      assert.equal(ledger.confirm(receipt(decision, ['first', 'second', 'third'][index], response)), true);
      assert.equal(ledger.snapshot().sequence, index + 1);
      assert.doesNotMatch(JSON.stringify(ledger.snapshot()), /核对|mock-placeholder|first|inspect/);
    }
    assert.deepEqual(scanned, [
      ['核对一😀', 'user'], ['核对结果', 'function_call_output'], ['核对第二项', 'user'],
    ]);
  });
}

test('默认拒绝替换、风险、异常、异步分类与未识别结果，拒绝不回显', () => {
  for (const classify of [
    () => 'replace-field', () => 'block', () => undefined, () => ({}), async () => 'allow',
    () => { throw new Error('mock-placeholder'); }, null,
  ]) {
    reject(inspect(start(), packet([user]), { classify }));
  }
  for (const verdict of ['risk', 'uncertain', 'semantic-critical', 'mock-placeholder']) {
    reject(inspect(start(replacement), packet([user]), { ...replacement, classify: () => verdict }), 'RISK_BLOCKED');
  }
});

test('整字段定向替换、复扫和幂等，唯一可重放的前缀是净化后版本', () => {
  const scanned = [];
  const options = { ...replacement, classify: text => {
    scanned.push(text);
    return text.startsWith('附件说明') ? 'replace-field' : 'allow';
  } };
  const ledger = start(options);
  const original = ' { "role":"user","content": [ { "type":"input_text", "text" : "附件说明\\u4e00😀" },' +
    '{"type":"input_text","text":"保留\\t缩进"} ] }';
  const expected = original.replace('附件说明\\u4e00😀', 'mock-placeholder');
  const before = packet([original]);
  const decision = inspect(ledger, before, options);
  assert.deepEqual(decision.bytes, packet([expected]));
  assert.deepEqual(scanned, ['附件说明一😀', '保留\t缩进', 'mock-placeholder', '保留\t缩进']);
  assert.deepEqual(inspect(ledger, decision.bytes, options), decision);
  assert.deepEqual(before, packet([original]));
  assert.doesNotMatch(JSON.stringify(decision.pending), /附件说明|保留|mock-placeholder/);
  assert.equal(ledger.begin(decision), true);
  assert.equal(ledger.confirm(receipt(decision, 'first', [assistant])), true);
  scanned.length = 0;
  reject(inspect(ledger, packet([original, assistant, follow]), options), 'HISTORY_MISMATCH');
  assert.deepEqual(scanned, []);
  const replay = packet([expected, assistant, follow]);
  assert.deepEqual(inspect(ledger, replay, options).bytes, replay);
  assert.deepEqual(scanned, ['核对第二项']);
});

test('整字段替换需要三项证据，复扫风险或映射不稳定时拒绝', () => {
  for (const flag of ['redactionApproved', 'replayVerified', 'clientStoresSanitized']) {
    const options = { ...replacement, [flag]: false };
    assert.equal(start(options).snapshot().phase, 'frozen');
    reject(inspect(start(replacement), packet([user]), options), 'POLICY_MISMATCH');
  }
  const ledger = start(replacement);
  const classify = text => text === 'mock-placeholder' ? 'block' : 'replace-field';
  reject(inspect(ledger, packet([user]), { ...replacement, classify }), 'RISK_BLOCKED');
  let count = 0;
  reject(inspect(ledger, packet([user, follow]), {
    ...replacement, classify: () => ['replace-field', 'allow', 'allow', 'replace-field'][count++],
  }), 'REWRITE_FAILED');
});

test('不能证明完整前缀、最后回执或追加关系时先于分类阻断', () => {
  const ledger = start();
  const first = accepted(ledger, packet([user]));
  assert.ok(ledger.confirm(receipt(first, 'one', [reasoning, assistant])));
  let calls = 0;
  const classify = () => { calls++; return 'allow'; };
  for (const bytes of [
    packet([follow]), packet([user, reasoning, assistant]), packet([user, assistant, reasoning, follow]),
    packet([user, reasoning.replace(':"r"', ': "r"'), assistant, follow]),
    packet([user.replace('核', '\\u6838'), reasoning, assistant, follow]),
    packet([user, reasoning, assistant.replace('完成', '完毕'), follow]),
    packet([follow], 'unknown'), packet([user], 'one'), packet([user.replace('核', '\\u6838')], 'one'),
    packet([follow, follow], 'one'), packet([follow, assistant], 'one'), packet([reasoning], 'one'),
    packet([follow, call('a')], 'one'), packet([result('a')], 'one'),
  ]) reject(inspect(ledger, bytes, { classify }));
  assert.equal(calls, 0);
  const next = accepted(ledger, packet([follow], 'one'));
  assert.ok(ledger.confirm(receipt(next, 'two')));
  reject(inspect(ledger, packet([follow], 'one')), 'HISTORY_MISMATCH');
});

test('并行调用要求结果一一对应且顺序不变，拒绝重复调用和结果', () => {
  const ledger = start();
  assert.ok(ledger.confirm(receipt(accepted(ledger, packet([user])), 'one', [call('a'), call('b')])));
  for (const items of [
    [result('a')], [result('b'), result('a')], [result('a'), result('a')], [follow, result('a')],
    [result('a'), result('b'), result('b')], [result('a'), result('c')],
  ]) reject(inspect(ledger, packet(items, 'one')), 'CALL_MISMATCH');
  const next = accepted(ledger, packet([result('a'), result('b')], 'one'));
  assert.equal(ledger.confirm(receipt(next, 'two', [call('a')])), false);
  assert.equal(ledger.snapshot().phase, 'frozen');
});

test('严格 JSON、白名单、长度与双通道事件检查', () => {
  const ledger = start();
  const ws = start({ transport: 'websocket' });
  for (const bytes of [
    Buffer.from([0xc0, 0xaf]), Buffer.alloc(1024 * 1024 + 1), raw(''), raw('{"input":[]}'),
    raw('{"input":[],"\\u0069nput":[' + user + ']}'), raw('{"input":[' + user + ',]}'),
    raw('{"input":[' + user + ']}{}'), raw('{"input":[' + '['.repeat(70) + ']'.repeat(70) + ']}'),
    packet(['{"role":"user","content":"a","cont\\u0065nt":"b"}']),
    packet(['{"role":"user","content":"\\uD800"}']),
    packet(['{"role":"user","content":[{"type":"input_image","text":"mock-placeholder"}]}']),
    packet(['{"role":"user","content":"核对","other":true}']), packet(['"核对"']),
    packet([assistant]), packet([call('a')]), packet([reasoning]), packet([user], 'unknown'),
    packet([user], null, 'websocket'), raw('{"model":"mock-placeholder","input":[' + user + ']}'),
  ]) reject(inspect(ledger, bytes));
  reject(inspect(ws, packet([user]), { transport: 'websocket' }));
  reject(inspect(ws, raw('{"type":"unknown","input":[' + user + ']}'), { transport: 'websocket' }),
    'UNKNOWN_EVENT');
});

test('纯字符串输入需要明确证明；模型选择与通道在会话内固定', () => {
  const bytes = raw('{"model":"gpt-6.3-astra","input":"核对第一项"}');
  reject(inspect(start(), bytes));
  const options = { stringInputIsUser: true };
  const ledger = start(options);
  assert.ok(ledger.confirm(receipt(accepted(ledger, bytes, options), 'one')));
  reject(inspect(ledger, bytes, options));
  reject(inspect(ledger, packet([follow], 'one'), options), 'POLICY_MISMATCH');
  const next = raw('{"previous_response_id":"one","model":"gpt-6.3-astra","input":"核对第二项"}');
  assert.ok(inspect(ledger, next, options).ok);
  for (const key of ['cycleId', 'laneId', 'attemptId', 'sessionRef', 'policyVersion', 'transport']) {
    reject(inspect(ledger, next, { ...options, [key]: key === 'transport' ? 'websocket' : 'changed' }),
      'POLICY_MISMATCH');
  }
  reject(inspect(ledger, next, { ...options, ...replacement }), 'POLICY_MISMATCH');
});

test('同一会话仅一个在途请求，断线或未确认重启均冻结', () => {
  const ledger = start();
  const decision = accepted(ledger, packet([user]));
  const snapshot = ledger.snapshot();
  assert.equal(snapshot.items.length, 0);
  assert.equal(snapshot.pending.sequence, 1);
  assert.equal(ledger.checkpoint(), null);
  reject(inspect(ledger, packet([follow])), 'REQUEST_PENDING');
  assert.equal(createLedger(session, { snapshot }).snapshot().phase, 'frozen');
  ledger.freeze();
  assert.equal(ledger.confirm(receipt(decision, 'one')), false);
  reject(inspect(ledger, packet([follow])), 'SESSION_FROZEN');
  const other = start();
  const duplicate = accepted(other, packet([user]));
  assert.equal(other.begin(duplicate), false);
  assert.equal(other.snapshot().phase, 'frozen');
});

const sampleUser = '{"role":"user","content":"mock-placeholder"}';
const sampleResult = '{"type":"function_call_output","call_id":"mock-placeholder","output":"mock-placeholder"}';
const sampleAnswer = '{"role": "assistant", "content":"mock-placeholder"}';

function secondTurn(transport = 'http') {
  const ledger = start({ transport });
  const first = accepted(ledger, packet([sampleUser], null, transport), { transport });
  assert.equal(ledger.confirm(receipt(first, 'mock-placeholder-1', [call('mock-placeholder')])), true);
  const previous = ledger.snapshot();
  const bytes = packet([sampleResult], 'mock-placeholder-1', transport);
  const decision = accepted(ledger, bytes, { transport });
  return { ledger, previous, decision, record: receipt(decision, 'mock-placeholder-2', [sampleAnswer]) };
}

test('候选摘要不可见；只在本轮提交一次，提交后可恢复并逐字节重放', () => {
  for (const transport of ['http', 'websocket']) {
    const { ledger, previous, decision, record } = secondTurn(transport);
    const waiting = ledger.snapshot();
    const commit = ledger.prepare(record);
    assert.equal(typeof commit, 'function');
    assert.equal(ledger.snapshot(), waiting);
    assert.equal(waiting.phase, 'pending');
    assert.equal(waiting.sequence, 1);
    assert.equal(waiting.pending, decision.pending);
    assert.equal(waiting.receipts, previous.receipts);
    assert.equal(waiting.items, previous.items);
    assert.equal(waiting.calls, previous.calls);
    assert.equal(ledger.checkpoint(), null);
    reject(inspect(ledger, decision.bytes, { transport }), 'REQUEST_PENDING');

    // 提交只能使用已校验的摘要，不能在等待后重读原始缓冲区。
    record.output.fill(32);
    assert.equal(commit(), true);
    const snapshot = ledger.snapshot();
    assert.equal(snapshot.phase, 'ready');
    assert.equal(snapshot.sequence, 2);
    assert.equal(snapshot.pending, null);
    assert.equal(snapshot.receipts.length, 2);
    assert.equal(snapshot.items.length, 4);
    assert.deepEqual(snapshot.calls, []);
    assert.doesNotMatch(JSON.stringify(snapshot), /mock-placeholder/);
    const checkpoint = ledger.checkpoint();
    assert.ok(checkpoint);
    const restored = createLedger({ ...session, transport }, { snapshot, checkpoint });
    const part = { type: 'input_text', text: 'mock-placeholder' };
    const added = JSON.stringify({ role: 'user', content: [part, part] });
    const replay = answer => packet([sampleUser, call('mock-placeholder'), sampleResult, answer, added],
      null, transport);
    assert.equal(inspect(restored, replay(sampleAnswer), { transport }).ok, true);
    reject(inspect(restored, replay(sampleAnswer.replace(': ', ':')), { transport }), 'HISTORY_MISMATCH');
    const next = accepted(ledger, replay(sampleAnswer), { transport });
    const finish = ledger.prepare(receipt(next, 'mock-placeholder-3'));
    assert.equal(commit(), false);
    assert.equal(ledger.snapshot().phase, 'pending');
    assert.equal(ledger.checkpoint(), null);
    assert.equal(finish(), true);
    assert.equal(ledger.snapshot().sequence, 3);
  }
});

test('候选冻结后迟到提交、直接确认和重发均无效，保留上轮历史和已送达事实', () => {
  const { ledger, previous, decision, record } = secondTurn();
  const commit = ledger.prepare(record);
  assert.equal(typeof commit, 'function');
  ledger.freeze();
  const frozen = ledger.snapshot();
  assert.equal(frozen.phase, 'frozen');
  assert.equal(frozen.sequence, 1);
  assert.equal(frozen.items, previous.items);
  assert.equal(frozen.calls, previous.calls);
  assert.equal(frozen.receipts, previous.receipts);
  assert.equal(frozen.pending, decision.pending);
  assert.equal(frozen.delivered, true);
  assert.equal(frozen.retryAllowed, false);
  assert.equal(commit(), false);
  assert.equal(ledger.confirm(record), false);
  assert.equal(ledger.begin(decision), false);
  assert.equal(ledger.snapshot(), frozen);
  assert.equal(ledger.checkpoint(), null);
  reject(inspect(ledger, decision.bytes), 'SESSION_FROZEN');
});

test('原始输出不合法时不给出提交函数；等待期重入确认不能绕过回调', () => {
  const invalid = secondTurn();
  assert.equal(invalid.ledger.prepare({ ...invalid.record, output: raw('[' + sampleUser + ']') }), false);
  assert.equal(invalid.ledger.snapshot().phase, 'frozen');
  assert.equal(invalid.ledger.snapshot().sequence, 1);
  for (const method of ['confirm', 'prepare']) {
    const { ledger, record } = secondTurn();
    const commit = ledger.prepare(record);
    assert.equal(ledger[method](record), false);
    assert.equal(commit(), false);
    assert.equal(ledger.snapshot().phase, 'frozen');
    assert.equal(ledger.snapshot().sequence, 1);
    assert.equal(ledger.checkpoint(), null);
  }
});

test('单包上限为 1 MiB：代理配置、完整请求、增量请求、终态和原始输出均按字节判定', () => {
  const limit = 1024 * 1024;
  const config = { upstreamPort: 1, inspectEnvelope };
  assert.doesNotThrow(() => createProxy({ ...config, maxBytes: limit }));
  for (const maxBytes of [0, limit + 1, 16 * limit]) {
    assert.throws(() => createProxy({ ...config, maxBytes }));
  }
  function sized(bytes, length) {
    const padded = Buffer.alloc(length, 32);
    bytes.copy(padded);
    return padded;
  }
  const terminal = raw('{"type":"response.completed","response":{"id":"mock-placeholder","output":[]}}');
  assert.equal(projectEvent(sized(terminal, limit)).receipt.id, 'mock-placeholder');
  assert.throws(() => projectEvent(sized(terminal, limit + 1)), { message: 'LIMIT_EXCEEDED' });
  for (const transport of ['http', 'websocket']) {
    const ledger = start({ transport });
    const first = packet([sampleUser], null, transport);
    reject(inspect(ledger, sized(first, limit + 1), { transport }), 'LIMIT_EXCEEDED');
    const decision = accepted(ledger, sized(first, limit), { transport });
    assert.equal(ledger.confirm(receipt(decision, 'mock-placeholder', [call('mock-placeholder')])), true);
    const next = packet([sampleResult], 'mock-placeholder', transport);
    reject(inspect(ledger, sized(next, limit + 1), { transport }), 'LIMIT_EXCEEDED');
    const second = accepted(ledger, sized(next, limit), { transport });
    const record = receipt(second, 'mock-placeholder-2', [sampleAnswer]);
    assert.equal(ledger.confirm({ ...record, output: sized(record.output, limit) }), true);
  }
  const { ledger, record } = secondTurn();
  assert.equal(ledger.prepare({ ...record, output: sized(record.output, limit + 1) }), false);
  assert.equal(ledger.snapshot().phase, 'frozen');
  assert.equal(ledger.snapshot().sequence, 1);
});

test('直接确认账本可独立使用；配置回调时缺少暂存能力应拒绝启动', () => {
  const { begin, confirm, freeze } = start();
  const config = { upstreamPort: 1, inspectEnvelope, ledger: { begin, confirm, freeze } };
  assert.doesNotThrow(() => createProxy(config));
  assert.throws(() => createProxy({ ...config, onReceipt: () => true }));
});

test('错误回执、未知输出或调用重复不推进历史；不能复用响应号', () => {
  for (const patch of [
    { sequence: 2 }, { requestId: 'mock-placeholder' }, { output: undefined },
    { output: raw('[' + user + ']') }, { output: raw('[{"type":"reasoning","type":"reasoning"}]') },
    { output: raw('[' + call('a') + ',' + call('a') + ']') },
  ]) {
    const ledger = start();
    const decision = accepted(ledger, packet([user]));
    assert.equal(ledger.confirm({ ...receipt(decision, 'one'), ...patch }), false);
    assert.equal(ledger.snapshot().sequence, 0);
    assert.equal(ledger.snapshot().phase, 'frozen');
  }
  const ledger = start();
  assert.ok(ledger.confirm(receipt(accepted(ledger, packet([user])), 'one')));
  assert.equal(ledger.confirm(receipt(accepted(ledger, packet([follow], 'one')), 'one')), false);
});

test('仅接受与独立保存的最新确认摘要一致的恢复，无法证明空白时冻结', () => {
  const ledger = start();
  assert.ok(ledger.confirm(receipt(accepted(ledger, packet([user])), 'one', [assistant])));
  const snapshot = JSON.parse(JSON.stringify(ledger.snapshot()));
  const checkpoint = ledger.checkpoint();
  const restored = createLedger(session, { snapshot, checkpoint });
  assert.ok(inspect(restored, packet([user, assistant, follow])).ok);
  assert.ok(ledger.confirm(receipt(accepted(ledger, packet([follow], 'one')), 'two')));
  for (const invalid of [
    createLedger(session), createLedger(session, { snapshot, checkpoint: ledger.checkpoint() }),
    createLedger({ ...session, policyVersion: 'v2' }, { snapshot, checkpoint }),
    createLedger(session, { snapshot: { ...snapshot, items: [] }, checkpoint }),
    createLedger({ ...session, blank: true }, { snapshot, checkpoint }),
  ]) reject(inspect(invalid, packet([follow])), 'SESSION_FROZEN');
});

test('本地拒绝及占位前字节变化不能放行，失效的快照不能覆盖已确认状态', () => {
  const ledger = start();
  const decision = inspect(ledger, packet([user]));
  decision.bytes[0] = 32;
  assert.equal(ledger.begin(decision), false);
  const blocked = start();
  assert.equal(blocked.begin(inspect(blocked, packet([assistant]))), false);
  assert.equal(blocked.snapshot().phase, 'frozen');
  const next = start();
  const stale = inspect(next, packet([follow]));
  assert.ok(next.confirm(receipt(accepted(next, packet([user])), 'one')));
  assert.equal(next.begin(stale), false);
});

test('分类桩不能改变默认策略，判定与待确认摘要不可调包', () => {
  const ledger = start();
  const options = { ...session, history: ledger.snapshot(), classify(text) {
    options.mode = 'deterministic-redact';
    return text === 'mock-placeholder' ? 'allow' : 'replace-field';
  } };
  reject(inspectEnvelope(packet([user]), options), 'RISK_BLOCKED');
  const approved = inspect(ledger, packet([user]));
  const different = inspect(ledger, packet([follow]));
  const pending = { ...approved.pending, added: different.pending.added };
  assert.equal(ledger.begin({ ...approved, pending }), false);
  assert.equal(ledger.snapshot().phase, 'frozen');
});

test('模型输出的未识别嵌套结构冻结；已确认调用前缀中的参数和文本保持不透明', () => {
  for (const item of [
    assistant.replace('"text":', '"unknown":[],"text":'),
    reasoning.replace('"summary":[]', '"summary":[{"type":"unknown"}]'),
  ]) {
    const ledger = start();
    assert.equal(ledger.confirm(receipt(accepted(ledger, packet([user])), 'one', [item])), false);
    assert.equal(ledger.snapshot().phase, 'frozen');
  }
  const ledger = start(replacement);
  const prior = [reasoning, assistant, call('a')];
  assert.ok(ledger.confirm(receipt(accepted(ledger, packet([user]), replacement), 'one', prior)));
  const scanned = [];
  const options = { ...replacement, classify: (text, field) => {
    scanned.push([text, field]);
    return text === '核对结果' ? 'replace-field' : 'allow';
  } };
  const request = packet([user, ...prior, result('a')]);
  const approved = inspect(ledger, request, options);
  assert.deepEqual(approved.bytes, packet([user, ...prior, result('a').replace('核对结果', 'mock-placeholder')]));
  assert.deepEqual(scanned, [
    ['核对结果', 'function_call_output'], ['mock-placeholder', 'function_call_output'],
  ]);
});
