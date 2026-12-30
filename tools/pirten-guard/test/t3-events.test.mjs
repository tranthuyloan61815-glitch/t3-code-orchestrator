import test from 'node:test';
import assert from 'node:assert/strict';
import { createT3Events } from '../lib/t3-events.mjs';
import { freezeWatchdog, wakeWatchdog } from '../lib/watchdog.mjs';

const id = n => 'mock-placeholder-' + n;
const at = minute => '2026-01-01T00:' + String(minute).padStart(2, '0') + ':00Z';
const laneId = id(1);
const attemptId = id(2);
const runId = id(3);
const callback = { eventId: id(4), laneId, attemptId, runId, at: at(1) };
const item = { itemId: id(5), runId, messageId: id(6), version: 1, status: 'running' };
const empty = { items: [], nextPosition: null, hasMore: false };

function stream({ page = () => empty, checkpoint, persist, runIds = [runId, id(7)], mappingVersion, verifyExtension } = {}) {
  const reads = [];
  const writes = [];
  const events = [];
  const { consume } = createT3Events({
    laneId, attemptId, runIds, checkpoint, mappingVersion, verifyExtension,
    async readPage(request) {
      assert.equal(writes.at(-1).cursors.pendingRead, true);
      assert.equal(request.limit, 100);
      reads.push([request.view, request.afterPosition]);
      return page(request);
    },
    async commit(state, event, previousDigest) {
      assert.equal(previousDigest, (writes.at(-1) ?? checkpoint)?.cursors.seenDigest ?? null);
      if (await persist?.(state, event, previousDigest) === false) return false;
      writes.push(state);
      if (event) events.push(event);
    },
  });
  return { consume, reads, writes, events };
}

test('分视图增量分页，条目和跨视图消息去重，迟到旧版本不回滚终态', async () => {
  const pages = [
    { items: [item, item], nextPosition: 2, hasMore: true },
    { items: [{ ...item, status: 'completed', version: 3 }], nextPosition: 5, hasMore: false },
    { items: [{ ...item, itemId: id(8), version: 2 }], nextPosition: 11, hasMore: false },
  ];
  const first = stream({ page: () => pages.shift() });
  const event = await first.consume(callback);
  assert.deepEqual(first.reads, [['messages', -1], ['messages', 2], ['activity', -1]]);
  assert.match(event.cursors.seenDigest, /^[a-f0-9]{64}$/);
  assert.deepEqual(event, {
    eventId: callback.eventId, laneId, attemptId, runId,
    cursors: { messages: 5, activity: 11, pendingRead: false, seenDigest: event.cursors.seenDigest, lastEventAt: at(1) },
  });
  const checkpoint = first.writes.at(-1);
  assert.deepEqual(checkpoint.items, [{
    itemIds: [item.itemId, id(8)], runId, messageId: item.messageId, version: 3, status: 'completed',
  }]);

  const resumed = stream({ checkpoint, page: ({ view }) => view === 'activity' ? {
    items: [{ ...item, runId: id(7), itemId: id(9) }], nextPosition: 12, hasMore: false,
  } : empty });
  assert.equal(await resumed.consume(callback), null);
  assert.equal(resumed.writes.length, 0);
  const late = await resumed.consume({ ...callback, eventId: id(10), runId: id(7), at: at(0) });
  assert.deepEqual(resumed.reads, [['messages', 5], ['activity', 11]]);
  assert.equal(late.cursors.lastEventAt, at(1));
  assert.equal(resumed.writes.at(-1).items.length, 2);
  assert.throws(() => stream({ checkpoint: { ...checkpoint, items: [] } }), /证据/);
});

test('重复回调排队只产生一个事件，跨尝试或跨运行复用同一键被拒绝', async () => {
  const { consume, reads, events } = stream();
  const [event, duplicate] = await Promise.all([consume(callback), consume(callback)]);
  assert.equal(duplicate, null);
  assert.equal(reads.length, 2);
  assert.deepEqual(events, [event]);
  await assert.rejects(consume({ ...callback, runId: id(7) }), /证据/);
  const other = stream();
  await assert.rejects(other.consume({ ...callback, attemptId: id(8) }), /证据/);
  assert.equal(other.reads.length, 0);
});

test('检查点绑定两个位置、未读状态、时间和已核实的运行映射，续发只接受有证明的追加', async () => {
  const source = stream({ mappingVersion: 2, page: ({ view }) => view === 'messages'
    ? { ...empty, items: [item], nextPosition: 1 } : empty });
  await source.consume(callback);
  const checkpoint = source.writes.at(-1);
  for (const patch of [{ messages: 99 }, { activity: 100 }, { lastEventAt: at(3) }, { pendingRead: true }]) {
    assert.throws(() => stream({ mappingVersion: 2, checkpoint: {
      ...checkpoint, cursors: { ...checkpoint.cursors, ...patch },
    } }), /证据/);
  }
  const extension = { checkpoint, mappingVersion: 3, runIds: [runId, id(7), id(8)] };
  for (const args of [
    { mappingVersion: 3 }, { mappingVersion: 2, runIds: [runId, id(9)] },
    { mappingVersion: 2, runIds: [id(9), id(7)] }, { mappingVersion: 2, runIds: [runId, runId] },
    extension, { ...extension, verifyExtension: () => false },
    { ...extension, runIds: [id(8), id(7), runId], verifyExtension: () => true },
  ]) assert.throws(() => stream({ checkpoint, ...args }), /证据/);
  const next = stream({ ...extension, verifyExtension: proof =>
    proof.laneId === laneId && proof.attemptId === attemptId &&
    proof.previousDigest === checkpoint.cursors.seenDigest && proof.previous.version === 2 &&
    proof.next.version === 3 && proof.next.runIds[2] === id(8) });
  await next.consume({ ...callback, eventId: id(9), runId: id(8) });
  assert.equal(next.writes.at(-1).mapping.version, 3);
  const resumed = stream({ ...extension, checkpoint: next.writes.at(-1) });
  assert.equal(await resumed.consume(callback), null);
});

test('整页提交失败后重放原活动页，唯一条目与新终态同游标提交，乱序旧页不回滚', async () => {
  const unique = { ...item, itemId: id(20), messageId: id(21) };
  const activity = { items: [{ ...item, version: 3, status: 'completed' }, unique], nextPosition: 8, hasMore: false };
  const replay = ({ view, afterPosition }) => {
    if (view === 'messages') return afterPosition === -1 ? { ...empty, items: [item], nextPosition: 3 } : empty;
    return afterPosition === -1 ? activity : { ...empty, items: [{ ...item, version: 2 }], nextPosition: 9 };
  };
  const first = stream({
    page: replay,
    persist(state) {
      if (state.cursors.activity === 8) throw new Error('模拟提交失败');
    },
  });
  await assert.rejects(first.consume(callback), /提交失败/);
  await assert.rejects(first.consume(callback), /提交失败/);
  assert.equal(first.reads.length, 2);
  assert.equal(first.events.length, 0);
  const checkpoint = first.writes.at(-1);
  assert.equal(checkpoint.cursors.pendingRead, true);
  assert.equal(checkpoint.cursors.messages, 3);
  assert.equal(checkpoint.cursors.activity, -1);
  assert.equal(checkpoint.items.length, 1);
  assert.equal(checkpoint.items[0].version, 1);
  const wrong = stream({ checkpoint });
  await assert.rejects(wrong.consume({ ...callback, eventId: id(23) }), /证据/);
  assert.equal(wrong.reads.length, 0);
  await assert.rejects(stream({ checkpoint }).consume({ ...callback, at: at(0) }), /证据/);
  const resumed = stream({ checkpoint, page: replay });
  const [event, duplicate] = await Promise.all([resumed.consume(callback), resumed.consume(callback)]);
  assert.equal(duplicate, null);
  assert.deepEqual(resumed.reads, [['messages', 3], ['activity', -1]]);
  assert.deepEqual(resumed.events, [event]);
  const saved = resumed.writes.at(-1);
  assert.deepEqual([saved.cursors.messages, saved.cursors.activity], [3, 8]);
  assert.equal(saved.cursors.pendingRead, false);
  assert.equal(saved.pending, null);
  assert.deepEqual(event.cursors, saved.cursors);
  assert.deepEqual(saved.items, [
    { itemIds: [item.itemId], runId, messageId: item.messageId, version: 3, status: 'completed' },
    { itemIds: [unique.itemId], runId, messageId: unique.messageId, version: 1, status: 'running' },
  ]);
  const late = stream({ checkpoint: saved, page: replay });
  await late.consume({ ...callback, eventId: id(22), at: at(0) });
  assert.equal(await late.consume(callback), null);
  assert.deepEqual(late.writes.at(-1).items, saved.items);
  assert.equal(late.writes.at(-1).cursors.lastEventAt, callback.at);
  assert.deepEqual(late.events.map(entry => entry.eventId), [id(22)]);
});

test('读取断开时已排队的重复及乱序回调一起失败，不重试也不清除未读', async () => {
  const source = stream({ page: async () => { throw new Error('模拟读取断开'); } });
  const results = await Promise.allSettled([source.consume(callback), source.consume(callback),
    source.consume({ ...callback, eventId: id(20), at: at(0) })]);
  for (const result of results) {
    assert.equal(result.status, 'rejected');
    assert.match(result.reason.message, /模拟读取断开/);
  }
  assert.deepEqual(source.reads, [['messages', -1]]);
  assert.equal(source.writes.length, 1);
  assert.equal(source.writes[0].cursors.pendingRead, true);
  assert.equal(source.events.length, 0);
});

test('控制面拒绝读意图时不触碰两个视图', async () => {
  const source = stream({ persist: () => false });
  await assert.rejects(source.consume(callback), /证据/);
  assert.equal(source.reads.length, 0);
  assert.equal(source.events.length, 0);
});

test('游标停滞、截断、未知来源、非投影字段及超大页均不能推进', async () => {
  for (const page of [
    { ...empty, nextPosition: -1, hasMore: true },
    { ...empty, nextPosition: 0, truncated: true },
    ...[{ ...item, truncated: true }, { ...item, runId: id(11) }, { ...item, text: 'mock-placeholder' }]
      .map(entry => ({ ...empty, nextPosition: 0, items: [item, entry] })),
    { ...empty, nextPosition: 100, items: Array(101).fill(item) },
  ]) {
    const source = stream({ page: () => page });
    await assert.rejects(source.consume(callback), /证据/);
    assert.equal(source.writes.at(-1).cursors.messages, -1);
    assert.equal(source.events.length, 0);
  }
});

test('持续有下一页时到达读取上限即停止', async () => {
  const source = stream({ page: ({ afterPosition }) => ({
    items: [item], nextPosition: afterPosition + 1, hasMore: true,
  }) });
  await assert.rejects(source.consume(callback), /分页上限/);
  assert.equal(source.reads.length, 10);
  assert.equal(source.writes.at(-1).cursors.pendingRead, true);
});

const target = {
  cycleId: id(12), laneId, attemptId, runId, taskId: id(13), projectId: id(14),
  parentThreadId: id(15), childThreadId: id(16), clientRequestId: id(17), scheduledTaskId: id(18),
  enabled: true, deliveryStatus: 'SENT', lastEventAt: at(0), now: at(2), deadline: at(5), staleAfterMs: 120000,
};
const delivery = {
  projectId: target.projectId, parentThreadId: target.parentThreadId, childThreadId: target.childThreadId,
  taskId: target.taskId, clientRequestId: target.clientRequestId, runId, status: 'completed',
  eventId: callback.eventId, at: callback.at, pendingWork: false, evidenceComplete: true,
};

const mapping = { clientRequestId: target.clientRequestId, taskId: target.taskId, childThreadId: target.childThreadId, runId };
const orphan = { lastEventAt: null, deliveryStatus: 'INTENT', taskId: null, runId: null, childThreadId: null };

function watchdog(page = () => ({ items: [delivery], nextCursor: null }), keys = new Map()) {
  const queries = [];
  const source = stream();
  const adapters = {
    async claim(key, record) {
      if (keys.has(key)) return structuredClone(keys.get(key));
      keys.set(key, structuredClone(record));
      return true;
    },
    async saveClaim(key, record, previous) {
      assert.deepEqual(keys.get(key), previous);
      keys.set(key, structuredClone(record));
      return true;
    },
    async listPage(request) {
      queries.push(request);
      return page(request);
    },
    consume: source.consume,
  };
  return { wake: patch => wakeWatchdog({ ...target, ...patch }, adapters), keys, queries, source, adapters };
}

test('健康唤醒、已结与冻结路径均不查询、不占对账键', async () => {
  const { wake, keys, queries, source } = watchdog();
  assert.equal((await wake({ now: at(1) })).status, 'HEALTHY');
  assert.equal((await wake({ deliveryStatus: 'SETTLED' })).status, 'SETTLED');
  for (const patch of [
    { pausePending: true }, { cancelPending: true }, { deliveryStatus: 'CANCEL_REQUESTED' },
    { circuitOpen: true }, { frozen: true }, { enabled: false },
  ]) assert.equal((await wake(patch)).frozen, true);
  assert.equal(keys.size, 0);
  assert.deepEqual(queries, []);
  assert.deepEqual(source.reads, []);
});

test('失联边界并发唤醒仅一次对账，翻页取回原事件后与模拟回调共享去重', async () => {
  const { wake, keys, queries, source } = watchdog(({ cursor }) =>
    cursor === null ? { items: [], nextCursor: id(19) } : { items: [delivery], nextCursor: null });
  const results = await Promise.all([wake({ wakeId: id(20) }), wake({ wakeId: id(21) })]);
  assert.deepEqual(results.map(result => result.status), ['RECOVERED', 'DUPLICATE']);
  assert.equal(results[0].event.eventId, callback.eventId);
  assert.equal(await source.consume(callback), null);
  assert.equal(source.events.length, 1);
  assert.deepEqual(await wake({ restart: true }), results[0]);
  assert.equal((await wake({ restart: true, deliveryStatus: 'SETTLED' })).status, 'SETTLED');
  assert.equal(keys.size, 1);
  assert.deepEqual(queries.map(query => query.cursor), [null, id(19)]);
  assert.ok(queries.every(query => query.includeSubagents && query.limit === 100));
});

test('孤立意图没有回调时间时仍按原请求号定位，已熔断则不再查找', async () => {
  const { wake, queries, keys, adapters, source } = watchdog();
  let consumed;
  adapters.consume = (input, options) => {
    consumed = { record: structuredClone([...keys.values()][0]), input };
    return source.consume(input, options);
  };
  assert.equal((await wake({ ...orphan, circuitOpen: true })).frozen, true);
  assert.equal(queries.length, 0);
  assert.equal((await wake(orphan)).status, 'RECOVERED');
  assert.equal(queries[0].clientRequestId, target.clientRequestId);
  assert.equal(consumed.record.phase, 'PROCESSING');
  assert.deepEqual(consumed.record.mapping, mapping);
  assert.deepEqual(consumed.input, callback);
  assert.equal([...keys.values()][0].phase, 'PENDING_COMPLETION');
});

test('到期并发对账只补一次已按时结束的结果，重复唤醒不误判超时', async () => {
  const { wake, queries, source } = watchdog();
  const expired = { now: at(7), sentAt: at(0), eventId: callback.eventId };
  const results = await Promise.all([wake(expired), wake(expired)]);
  assert.deepEqual(results.map(result => result.status), ['RECOVERED', 'DUPLICATE']);
  assert.equal(queries.length, 1);
  assert.equal(source.events.length, 1);
  assert.deepEqual(results[0].completion, { ...mapping, at: callback.at });
  assert.equal(results[0].event.eventId, callback.eventId);
  assert.equal(results[0].event.laneId, laneId);
  assert.equal(results[0].event.attemptId, attemptId);
  assert.equal(results[1].completion, undefined);
  await assert.rejects(source.consume({ ...callback, completion: results[0].completion }), /证据/);
});

test('游标已确认而业务完成尚未入账时只重放本地结果，控制面结清后幂等退出', async () => {
  const first = watchdog();
  const result = await first.wake({ now: at(6) });
  const expected = structuredClone(result);
  assert.equal(result.status, 'RECOVERED');
  assert.deepEqual(result.completion, { ...mapping, at: callback.at });
  assert.equal(first.queries.length, 1);
  assert.equal(first.source.reads.length, 2);
  assert.equal(first.source.events.length, 1);
  result.completion.at = at(0);
  result.event.eventId = id(30);
  const next = watchdog(undefined, structuredClone(first.keys));
  let consumes = 0;
  next.adapters.consume = () => { consumes++; };
  const restart = { restart: true, now: at(7) };
  for (const patch of [{ pendingRead: true }, { runId: id(31) }, { eventId: id(32) }, { sentAt: at(2) }]) {
    const frozen = await next.wake({ ...restart, ...patch });
    assert.equal(frozen.reason, 'EVIDENCE');
    assert.equal(frozen.completion, undefined);
  }
  assert.deepEqual(await next.wake(restart), expected);
  assert.deepEqual(await next.wake(restart), expected);
  for (const deliveryStatus of ['SETTLED', 'CANCELLED']) {
    assert.deepEqual(await next.wake({ ...restart, deliveryStatus }), { status: 'SETTLED' });
  }
  assert.equal(consumes, 0);
  assert.deepEqual(next.queries, []);
});

test('两个到达顺序都能从已读账本找回原回调，按原键和结束时间补录而不翻页或再次通知', async () => {
  const older = { ...callback, eventId: id(33), at: at(0) };
  for (const order of [[callback, older], [older, callback]]) {
    const first = stream();
    for (const entry of order) await first.consume(entry);
    const checkpoint = first.writes.at(-1);
    assert.deepEqual(checkpoint.callbacks.map(entry => entry.eventId), order.map(entry => entry.eventId));
    assert.equal(checkpoint.cursors.lastEventAt, callback.at);
    for (const original of order) {
      const resumed = stream({ checkpoint });
      const match = { ...delivery, eventId: original.eventId, at: original.at };
      const found = watchdog(() => ({ items: [match], nextCursor: null }));
      found.adapters.consume = resumed.consume;
      const result = await found.wake({ now: at(6), eventId: original.eventId });
      assert.equal(result.status, 'RECOVERED');
      assert.equal(result.event.eventId, original.eventId);
      assert.deepEqual(result.event.cursors, checkpoint.cursors);
      assert.deepEqual(result.completion, { ...mapping, at: original.at });
      assert.equal(await resumed.consume(original), null);
      assert.deepEqual([resumed.reads, resumed.writes, resumed.events], [[], [], []]);
      const restart = watchdog(undefined, found.keys);
      assert.deepEqual(await restart.wake({ now: at(7), restart: true }), result);
      assert.equal(found.queries.length + restart.queries.length, 1);
    }
    for (const patch of [{ at: at(2) }, { eventId: id(34) }, { runId: id(7) }]) {
      const resumed = stream({ checkpoint });
      const wrong = watchdog(() => ({ items: [{ ...delivery, ...patch }], nextCursor: null }));
      wrong.adapters.consume = resumed.consume;
      const result = await wrong.wake({ now: at(6), eventId: callback.eventId });
      assert.equal(result.reason, 'EVIDENCE');
      assert.equal(result.completion, undefined);
      assert.deepEqual([resumed.reads, resumed.writes, resumed.events], [[], [], []]);
    }
  }
});

test('未读或缺少可信读者凭据均冻结，旧确认不能推断业务成功', async () => {
  const read = stream();
  await read.consume(callback);
  const pending = stream({ checkpoint: read.writes.at(-1), page: () => { throw new Error('模拟中断'); } });
  await assert.rejects(pending.consume({ ...callback, eventId: id(35) }), /模拟中断/);
  const resumed = stream({ checkpoint: pending.writes.at(-1) });
  for (const consume of [resumed.consume, () => null]) {
    const first = watchdog();
    first.adapters.consume = consume;
    const frozen = await first.wake({ now: at(6) });
    assert.equal(frozen.reason, 'EVIDENCE');
    assert.equal(frozen.completion, undefined);
    const next = watchdog(undefined, first.keys);
    assert.equal((await next.wake({ restart: true })).reason, 'EVIDENCE');
    assert.deepEqual(next.queries, []);
  }
  assert.deepEqual([resumed.reads, resumed.writes, resumed.events], [[], [], []]);
  const legacy = watchdog();
  legacy.adapters.claim = () => ({ phase: 'CONFIRMED', outcome: 'RECOVERED', projectId: target.projectId,
    parentThreadId: target.parentThreadId, mapping, end: { eventId: callback.eventId, at: callback.at } });
  assert.equal((await legacy.wake({ restart: true })).reason, 'EVIDENCE');
  assert.deepEqual(legacy.queries, []);
});

test('初次读取与已读补证都拒绝同一运行的冲突终态，其他运行的失败不影响原凭据', async () => {
  for (const conflict of [true, false]) {
    const failed = { ...item, status: 'failed', runId: conflict ? runId : id(7) };
    const page = () => ({ ...empty, items: [failed], nextPosition: 1 });
    const original = stream({ page });
    await original.consume(callback);
    const resumed = stream({ checkpoint: original.writes.at(-1) });
    const fresh = stream({ page });
    for (const source of [fresh, resumed]) {
      const first = watchdog();
      first.adapters.consume = source.consume;
      const result = await first.wake({ now: at(6) });
      if (conflict) {
        assert.equal(result.reason, 'EVIDENCE');
        assert.equal(result.completion, undefined);
        assert.equal(source.events.length, 0);
      } else {
        assert.deepEqual(result.completion, { ...mapping, at: callback.at });
      }
    }
    assert.equal(fresh.writes.at(-1).cursors.pendingRead, conflict);
    assert.deepEqual([resumed.reads, resumed.writes, resumed.events], [[], [], []]);
  }
});

test('截止后核实原事件、运行和结束时间，迟到、未来或证据不匹配都不交付完成结果', async () => {
  for (const [patch, reason] of [
    [{ at: at(5) }, 'TIMEOUT'], [{ at: at(6) }, 'TIMEOUT'], [{ at: at(8) }, 'EVIDENCE'], [{ at: at(0) }, 'EVIDENCE'],
    [{ eventId: id(25) }, 'EVIDENCE'], [{ runId: id(25) }, 'EVIDENCE'],
    [{ taskId: id(25) }, 'EVIDENCE'], [{ clientRequestId: id(25) }, 'EVIDENCE'],
    [{ evidenceComplete: false }, 'EVIDENCE'], [{ pendingWork: true }, 'EVIDENCE'],
  ]) {
    const { wake, source } = watchdog(() => ({ items: [{ ...delivery, ...patch }], nextCursor: null }));
    const result = await wake({ now: at(7), eventId: callback.eventId, sentAt: at(1) });
    assert.equal(result.reason, reason);
    assert.equal(result.frozen, true);
    assert.equal(result.completion, undefined);
    assert.equal(source.reads.length, 0);
  }
  const { wake, adapters } = watchdog();
  adapters.consume = async input => ({ ...input, attemptId: id(25) });
  assert.equal((await wake({ now: at(7) })).reason, 'EVIDENCE');
});

test('截止前一毫秒的完成可补录，错误事件键不能冒充同一次确认，失败或取消不携带完成凭据', async () => {
  const end = '2026-01-01T00:04:59.999Z';
  for (const status of ['completed', 'failed', 'cancelled']) {
    const { wake, keys, queries } = watchdog(() => ({ items: [{ ...delivery, status, at: end }], nextCursor: null }));
    const result = await wake({ now: at(7) });
    assert.equal(result.status, 'RECOVERED');
    assert.equal(result.terminalStatus, status);
    assert.deepEqual(result.completion, status === 'completed' ? { ...mapping, at: end } : undefined);
    const resumed = watchdog(undefined, keys);
    assert.equal((await resumed.wake({ restart: true, eventId: id(26), now: at(7) })).reason, 'EVIDENCE');
    assert.deepEqual(await resumed.wake({ restart: true, eventId: callback.eventId, now: at(7) }), result);
    assert.equal(queries.length, 1);
    assert.deepEqual(resumed.queries, []);
  }
});

test('只认领未保存结果就中断，重启先冻结且不再查询；旧布尔拒绝也不能视为已确认', async () => {
  const first = watchdog();
  first.adapters.saveClaim = async () => false;
  const result = await first.wake(orphan);
  assert.equal(result.frozen, true);
  assert.equal(result.mappingPersisted, false);
  assert.equal(result.cancelPending, true);
  assert.deepEqual(result.mapping, mapping);
  assert.equal([...first.keys.values()][0].phase, 'PROCESSING');
  assert.equal(first.source.reads.length, 0);
  const restarted = watchdog(undefined, first.keys);
  const expired = { ...orphan, restart: true, now: at(6) };
  assert.equal((await restarted.wake(expired)).reason, 'EVIDENCE');
  restarted.adapters.claim = async () => false;
  assert.equal((await restarted.wake(expired)).reason, 'EVIDENCE');
  assert.deepEqual(restarted.queries, []);
});

test('唯一映射首次保存被拒或抛错，未知态按原前态保存取消目标，重启不丢待办', async () => {
  for (const throws of [false, true]) {
    const first = watchdog(() => ({ items: [{ ...delivery, status: 'running' }], nextCursor: null }));
    const save = first.adapters.saveClaim;
    let calls = 0;
    first.adapters.saveClaim = (key, record, previous) => {
      if (++calls === 1) {
        if (throws) throw new Error('模拟首次保存中断');
        return false;
      }
      return save(key, record, previous);
    };
    const result = await first.wake({ ...orphan, now: at(6) });
    const [record] = first.keys.values();
    assert.equal(calls, 2);
    assert.equal(record.phase, 'UNKNOWN');
    assert.deepEqual(record.mapping, mapping);
    const next = watchdog(undefined, first.keys);
    const replay = await next.wake({ ...orphan, restart: true, now: at(7) });
    for (const frozen of [result, replay]) {
      assert.equal(frozen.reason, 'EVIDENCE');
      assert.equal(frozen.frozen, true);
      assert.equal(frozen.cancelPending, true);
      assert.deepEqual(frozen.mapping, mapping);
    }
    assert.equal(first.queries.length, 1);
    assert.equal(next.queries.length, 0);
    assert.deepEqual([...first.source.reads, ...next.source.reads], []);
  }
});

test('找回孤立运行先保存映射，原目标仍为空时到期也必须带出取消目标', async () => {
  const running = () => ({ items: [{ ...delivery, status: 'running' }], nextCursor: null });
  for (const delay of [false, true]) {
    const first = watchdog(running);
    if (delay) {
      const waiting = await first.wake(orphan);
      assert.equal(waiting.status, 'WAITING');
      assert.deepEqual(waiting.mapping, mapping);
    }
    const next = watchdog(running, first.keys);
    const expired = await next.wake({ ...orphan, now: at(6), restart: true });
    assert.equal(expired.reason, 'TIMEOUT');
    assert.equal(expired.cancelPending, true);
    assert.deepEqual(expired.mapping, mapping);
    assert.equal(first.queries.length + next.queries.length, 1);
    const [record] = first.keys.values();
    assert.equal(record.phase, 'CONFIRMED');
    assert.deepEqual(record.mapping, mapping);
  }
});

test('并发查询失败后保留未知认领，重启与熔断唤醒都不能重新查询', async () => {
  const first = watchdog(async () => { throw new Error('模拟对账中断'); });
  const results = await Promise.all([first.wake(), first.wake()]);
  assert.deepEqual(results.map(result => result.reason), ['EVIDENCE', 'EVIDENCE']);
  assert.equal(first.queries.length, 1);
  assert.equal([...first.keys.values()][0].phase, 'UNKNOWN');
  const next = watchdog(undefined, first.keys);
  assert.equal((await next.wake({ restart: true })).frozen, true);
  assert.equal((await next.wake({ circuitOpen: true, restart: true })).frozen, true);
  assert.deepEqual(next.queries, []);
  assert.deepEqual(next.source.reads, []);
});

test('映射已保存但终态确认写入中断，重建后保留取消目标且不重复补发', async () => {
  const first = watchdog();
  const save = first.adapters.saveClaim;
  first.adapters.saveClaim = (key, record, previous) => record.phase === 'PROCESSING' && save(key, record, previous);
  const result = await first.wake(orphan);
  assert.equal(result.reason, 'EVIDENCE');
  assert.equal(result.cancelPending, true);
  assert.equal(result.completion, undefined);
  assert.equal(first.source.events.length, 1);
  const next = watchdog(undefined, first.keys);
  const frozen = await next.wake({ ...orphan, restart: true, now: at(6) });
  assert.equal(frozen.reason, 'EVIDENCE');
  assert.equal(frozen.cancelPending, true);
  assert.deepEqual(frozen.mapping, mapping);
  assert.deepEqual(next.queries, []);
  assert.deepEqual(next.source.events, []);
});

test('到期前仍在运行则等回调，同一期限到达后冻结且不重复查询', async () => {
  const { wake, queries } = watchdog(() => ({ items: [{ ...delivery, status: 'running' }], nextCursor: null }));
  const waiting = await wake();
  assert.equal(waiting.status, 'WAITING');
  const expired = await wake({ now: target.deadline, waitKey: waiting.waitKey });
  assert.equal(expired.reason, 'TIMEOUT');
  assert.equal(expired.cancelPending, true);
  assert.equal(queries.length, 1);
  assert.equal((await wake({ deadline: at(2), waitKey: waiting.waitKey })).frozen, true);
  assert.equal(queries.length, 2);
});

test('未知、迁移、多重映射、未结、缺证、循环与超长分页均有界冻结', async () => {
  for (const [page, count] of [
    [() => ({ items: [], nextCursor: null }), 1],
    [() => ({ items: [{ ...delivery, childThreadId: id(22) }], nextCursor: null }), 1],
    [({ cursor }) => ({ items: [delivery], nextCursor: cursor ? null : id(19) }), 2],
    [() => ({ items: [{ ...delivery, pendingWork: true }], nextCursor: null }), 1],
    [() => ({ items: [{ ...delivery, evidenceComplete: false }], nextCursor: null }), 1],
    [() => ({ items: [], nextCursor: id(19) }), 2],
    [({ cursor }) => ({ items: [], nextCursor: (cursor ?? id(19)) + '0' }), 10],
  ]) {
    const { wake, queries, source } = watchdog(page);
    assert.equal((await wake()).frozen, true);
    assert.equal(queries.length, count);
    assert.equal(new Set(queries.map(query => query.cursor)).size, count);
    assert.equal(source.reads.length, 0);
  }
});

test('暂停、取消回执分别核对；请求已接收和错误映射都不证明停止', () => {
  const pause = { scheduledTaskId: target.scheduledTaskId, enabled: false };
  const cancel = { taskId: target.taskId, runId, status: 'cancelled', pendingWork: false };
  for (const receipts of [
    {}, { pause: { ...pause, scheduledTaskId: id(20) }, cancel: { ...cancel, taskId: id(20) } },
    { pause: { ...pause, enabled: true }, cancel: { ...cancel, status: 'cancel_requested' } },
  ]) {
    assert.deepEqual(freezeWatchdog(target, receipts), {
      status: 'FROZEN', frozen: true, pausePending: true, cancelPending: true,
    });
  }
  assert.equal(freezeWatchdog(target, { pause, cancel: { ...cancel, runId: id(7) } }).cancelPending, true);
  assert.deepEqual(freezeWatchdog(target, { pause, cancel }), {
    status: 'FROZEN', frozen: true, pausePending: false, cancelPending: false,
  });
});
