import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { preflight, scopeDigest } from '../lib/preflight.mjs';
import { createReservations, isProjectRegistry } from '../lib/reservations.mjs';

const pagination = '实现分页列表的末页游标管理，补充空列表和边界翻页的回归测试';
const calendar = '修改日历表格的列宽计算，新增跨年度日期显示的布局断言并验证渲染结果';

let projectNumber = 0;
const nextProjectId = () => 'mock-placeholder-' + ++projectNumber;

function independent(history = [], options = {}) {
  return createReservations(history, { projectId: nextProjectId(), ...options });
}

function request(task = pagination, scope = ['mock-placeholder/list.mjs']) {
  return { payload: { task, title: 'mock-placeholder', isolation: 'shared' }, scope };
}

function denied(result, reason) {
  assert.equal(result.ok, false);
  assert.ok(result.reasons.includes(reason));
}

test('正文指纹归一化，写集按规范路径排序，完整派发参数逐字节绑定', () => {
  const original = request(pagination, ['mock-placeholder/Z', 'mock-placeholder/A']);
  const result = preflight(original, []);
  assert.equal(result.ok, true);
  for (const key of ['taskHash', 'scopeDigest', 'payloadDigest']) {
    assert.match(result[key], /^[a-f0-9]{64}$/);
  }
  const bytes = JSON.stringify(original.payload);
  assert.equal(result.payloadDigest, createHash('sha256').update(bytes).digest('hex'));
  const variant = preflight(request(pagination + '。', ['mock-placeholder\\a', 'mock-placeholder/z/']), []);
  assert.equal(variant.taskHash, result.taskHash);
  assert.equal(variant.scopeDigest, result.scopeDigest);
  assert.notEqual(variant.payloadDigest, result.payloadDigest);
});

test('最终载荷的非正文部分也经过分类，命中、异常和未知结果不登记、不回显', () => {
  const draft = request();
  draft.payload.target = { projectId: 'mock-placeholder' };
  for (const [classify, reason] of [
    [payload => payload.target?.projectId ? ['mock-placeholder'] : [], 'LOCAL_BLOCK'],
    [() => { throw new Error('mock-placeholder'); }, 'CLASSIFIER_UNAVAILABLE'],
    [() => null, 'CLASSIFIER_UNAVAILABLE'],
  ]) {
    const registry = independent([], { classify });
    const result = registry.reserve(draft);
    denied(result, reason);
    assert.doesNotMatch(JSON.stringify(result), /mock-placeholder/);
    assert.deepEqual(registry.snapshot(), []);
  }
});

test('分类所见的完整载荷深冻结，序列化后变形的参数不能取得回执', () => {
  const draft = request();
  draft.payload.target = { items: [{ name: 'mock-placeholder' }] };
  let scanned;
  const result = preflight(draft, [], payload => {
    scanned = payload;
    return [];
  });
  assert.equal(result.ok, true);
  assert.deepEqual(scanned, draft.payload);
  assert.notEqual(scanned, draft.payload);
  for (const part of [scanned, scanned.target, scanned.target.items, scanned.target.items[0]]) {
    assert.equal(Object.isFrozen(part), true);
  }
  denied(preflight(draft, [], payload => {
    payload.target.items[0].name += '2';
    return [];
  }), 'CLASSIFIER_UNAVAILABLE');
  for (const value of [undefined, NaN, new Map(), new Set(), new Date(0)]) {
    draft.payload.target.items[0].name = value;
    denied(preflight(draft, []), 'INVALID_PREFLIGHT');
  }
});

test('只按最终任务判定工程量，拒绝旁路模板、重复路径和控制面目录', () => {
  const registry = independent();
  assert.equal(registry.reserve(request('仅回复')).status, 'KEEP_NEON');
  for (const draft of [
    { ...request('仅回复'), prompt: pagination },
    request(pagination, ['mock-placeholder/A', 'mock-placeholder/a']),
    request(pagination, ['.pirten-autopilot/mock-placeholder']),
    request(pagination, ['../mock-placeholder']),
  ]) denied(registry.reserve(draft), 'INVALID_PREFLIGHT');
  assert.deepEqual(registry.snapshot(), []);
});

test('并发请求同时争用父子范围，仅一方成功，独立范围仍可占用', async () => {
  const registry = independent();
  const contenders = [request(), request(calendar, ['MOCK-PLACEHOLDER/'])];
  const results = await Promise.all(contenders.map(draft =>
    Promise.resolve().then(() => registry.reserve(draft))));
  assert.equal(results.filter(result => result.ok).length, 1);
  denied(results.find(result => !result.ok), 'SCOPE_CONFLICT');
  assert.equal(registry.snapshot().length, 1);
  assert.equal(registry.reserve(request(calendar, ['mock-placeholder/calendar.mjs'])).ok, true);
});

test('同步分类器重入也不能插入第二条冲突登记', () => {
  let nested;
  const registry = independent([], {
    classify() {
      nested = registry.reserve(request(calendar));
      return [];
    },
  });
  assert.equal(registry.reserve(request()).ok, true);
  denied(nested, 'RESERVATION_BUSY');
  assert.equal(registry.snapshot().length, 1);
});

test('冻结后原请求发前复核失败，快照与请求的外部改写不能释放占位', () => {
  const registry = independent();
  const draft = request();
  const { taskHash } = registry.reserve(draft);
  assert.equal(registry.freeze(taskHash), true);
  draft.scope.length = 0;
  const snapshot = registry.snapshot();
  assert.equal(snapshot[0].status, 'frozen');
  assert.equal(JSON.stringify(snapshot).includes(pagination), false);
  snapshot[0].status = 'closed';
  snapshot[0].scope.length = 0;
  denied(registry.verify(taskHash, request()), 'FROZEN');
  denied(registry.reserve(request(calendar)), 'SCOPE_CONFLICT');
  denied(registry.reserve(request(pagination, ['mock-placeholder/other'])), 'DUPLICATE');
});

test('原登记绑定发前复核，不接受替换回执、改正文标点、改写集或改隔离方式', () => {
  const registry = independent();
  const result = registry.reserve(request());
  assert.deepEqual(registry.verify(result.taskHash, request()), result);
  const changed = request();
  changed.payload.isolation = 'worktree';
  result.payloadDigest = preflight(changed, []).payloadDigest;
  for (const draft of [changed, request(pagination + '。'), request(pagination, ['mock-placeholder/other'])]) {
    denied(registry.verify(result.taskHash, draft), 'RESERVATION_MISMATCH');
  }
  denied(registry.verify(preflight(request(calendar), []).taskHash, request(calendar)), 'NOT_RESERVED');
});

test('已结束的登记仍须查重；只有摘要时不能把近似检查缺失当作通过', () => {
  const registry = independent();
  registry.reserve(request());
  const history = registry.snapshot();
  history[0].status = 'closed';
  const restored = independent(history);
  denied(restored.reserve(request()), 'DUPLICATE');
  denied(restored.reserve(request(calendar)), 'SIMILARITY_UNAVAILABLE');
  assert.equal(restored.snapshot().length, 1);
  history[0].prompt = pagination;
  const complete = independent(history);
  denied(complete.reserve(request(pagination + '用例')), 'SIMILAR');
  assert.equal(complete.reserve(request(calendar)).ok, true);
});

test('仅含正文的旧登记补齐指纹后可冻结，脱敏恢复后保留精确查重与范围冲突', () => {
  const { scope } = request();
  const { taskHash } = preflight(request(), []);
  const registry = independent([{ status: 'active', scope, prompt: pagination }]);
  assert.equal(registry.freeze(taskHash), true);
  const snapshot = registry.snapshot();
  assert.deepEqual(snapshot, [{ status: 'frozen', taskHash, scope }]);
  const restored = independent(snapshot);
  denied(restored.reserve(request(pagination, ['mock-placeholder/other'])), 'DUPLICATE');
  denied(restored.reserve(request(calendar)), 'SCOPE_CONFLICT');
});

test('项目归属必须有明确且一致的编号，只认可本模块发行的原始登记器', () => {
  const projectId = nextProjectId();
  for (const options of [
    undefined, {}, { project: {} }, { project: null }, Object.create({ projectId }),
    { projectId: '' }, { projectId: ' ' }, { projectId: 1 }, { projectId: 'a'.repeat(161) },
    { projectId, project: { projectId: nextProjectId() } },
  ]) assert.throws(() => createReservations([], options), TypeError);
  const registry = createReservations([], { projectId });
  assert.equal(isProjectRegistry(registry, projectId), true);
  assert.equal(isProjectRegistry(registry), false);
  assert.equal(isProjectRegistry(undefined, undefined), false);
  assert.throws(() => { registry.verify = () => ({ ok: true }); }, TypeError);
  for (const copy of [null, { ...registry, projectId }, Object.create(registry), new Proxy(registry, {})]) {
    assert.equal(isProjectRegistry(copy, projectId), false);
  }
});

test('同项目换实例仍冻结，异项目即使版本与摘要完全相同也不能替代', () => {
  const projectId = nextProjectId();
  const otherId = nextProjectId();
  const owner = createReservations([], { projectId });
  const receipt = owner.reserve(request());
  assert.equal(owner.freeze(receipt.taskHash), true);
  const peer = createReservations([], { project: { projectId } });
  assert.equal(isProjectRegistry(peer, projectId), true);
  denied(peer.reserve(request()), 'DUPLICATE');
  denied(peer.verify(receipt.taskHash, request(), receipt.version), 'FROZEN');
  const other = createReservations([], { projectId: otherId });
  assert.deepEqual(other.reserve(request()), receipt);
  assert.deepEqual(other.verify(receipt.taskHash, request(), receipt.version), receipt);
  assert.equal(isProjectRegistry(other, projectId), false);
  assert.equal(isProjectRegistry(owner, otherId), false);
  assert.deepEqual(owner.snapshot(), peer.snapshot());
});

test('同项目的两份旧历史不能同时放行近似题，后来接入也不能重置占位', async () => {
  const projectId = nextProjectId();
  const first = createReservations([], { project: { projectId } });
  const second = createReservations([], { project: { projectId } });
  const drafts = [request(), request(pagination + '用例', ['mock-placeholder/other'])];
  assert.ok(drafts.every(draft => preflight(draft, []).ok));
  const results = await Promise.all([first, second].map((client, index) =>
    Promise.resolve().then(() => client.reserve(drafts[index]))));
  assert.equal(results.filter(result => result.ok).length, 1);
  denied(results.find(result => !result.ok), 'SIMILAR');
  assert.deepEqual(first.snapshot(), second.snapshot());
  const later = createReservations([], { projectId });
  denied(later.reserve(request(calendar, ['MOCK-PLACEHOLDER/'])), 'SCOPE_CONFLICT');
  assert.equal(independent().reserve(drafts[0]).ok, true);
});

test('批内逐槽占位，后槽近似或父子冲突时不残留前槽回执', () => {
  const registry = independent();
  const first = request();
  for (const [second, reason] of [
    [request(pagination + '用例', ['mock-placeholder/other']), 'SIMILAR'],
    [request(calendar, ['MOCK-PLACEHOLDER/']), 'SCOPE_CONFLICT'],
  ]) {
    const result = registry.reserveBatch([first, second]);
    denied(result, reason);
    assert.equal(Object.hasOwn(result, 'receipts'), false);
    assert.deepEqual(registry.snapshot(), []);
    denied(registry.verify(preflight(first, []).taskHash, first), 'NOT_RESERVED');
  }
});

test('事务号与同步提交必须成对提供，缺证时不得退化为直接占位', () => {
  const registry = independent();
  const transactionId = 'mock-placeholder';
  let writes = 0;
  const commit = () => { writes++; return true; };
  for (const options of [
    { transactionId }, { commit }, { transactionId: '', commit }, { transactionId: ' ', commit },
    { transactionId: 1, commit }, { transactionId, commit: null }, Object.create({ transactionId, commit }),
    { transactionId, commit: async () => commit() },
  ]) denied(registry.reserveBatch([request()], options), 'INVALID_PREFLIGHT');
  assert.equal(writes, 0);
  assert.deepEqual(registry.snapshot(), []);
});

test('准入日志未确认时整批不可见，重提原事务从首个版本开始', () => {
  const projectId = nextProjectId();
  const owner = createReservations([], { projectId });
  const peer = createReservations([], { projectId });
  const requests = [request(), request(calendar, ['mock-placeholder/calendar.mjs'])];
  const transactionId = 'mock-placeholder';
  for (const outcome of [false, undefined, 1, Promise.resolve(true), new Error('mock-placeholder')]) {
    let proposed;
    const result = owner.reserveBatch(requests, {
      transactionId,
      commit(receipts) {
        proposed = receipts;
        if (outcome instanceof Error) throw outcome;
        return outcome;
      },
    });
    denied(result, 'RESERVATION_COMMIT_FAILED');
    assert.equal(proposed.length, 2);
    assert.equal(peer.getTransaction(transactionId), undefined);
    assert.deepEqual(peer.snapshot(), []);
    for (const [i, receipt] of proposed.entries()) {
      denied(peer.verify(receipt.taskHash, requests[i], receipt.version), 'NOT_RESERVED');
    }
  }
  let writes = 0;
  let during;
  const commit = receipts => {
    writes++;
    during = {
      snapshot: peer.snapshot(), transaction: peer.getTransaction(transactionId),
      nested: peer.reserve(request()), verified: peer.verify(receipts[0].taskHash, requests[0]),
      frozen: peer.freeze(receipts[0].taskHash),
    };
    return true;
  };
  const result = owner.reserveBatch(requests, { transactionId, commit });
  assert.equal(result.ok, true);
  assert.deepEqual(during.snapshot, []);
  assert.equal(during.transaction, undefined);
  denied(during.nested, 'RESERVATION_BUSY');
  denied(during.verified, 'RESERVATION_BUSY');
  assert.equal(during.frozen, false);
  assert.deepEqual(result.receipts.map(item => item.version), [1, 2]);
  const reopened = createReservations([], { projectId });
  const transaction = reopened.getTransaction(transactionId);
  assert.deepEqual(transaction, { release: [], receipts: result.receipts });
  assert.throws(() => { transaction.receipts[0].version = 3; }, TypeError);
  assert.throws(() => transaction.receipts.pop(), TypeError);
  assert.equal(JSON.stringify(transaction).includes(pagination), false);
  for (const [i, receipt] of transaction.receipts.entries()) {
    assert.deepEqual(peer.verify(receipt.taskHash, requests[i], receipt.version), receipt);
  }
  for (const batch of [requests, requests.slice(1)]) {
    denied(peer.reserveBatch(batch, { transactionId, commit }), 'TRANSACTION_COMMITTED');
  }
  assert.equal(writes, 1);
  assert.equal(independent().getTransaction(transactionId), undefined);
});

test('发前核对实际写集、完整载荷和本条版本，其他槽追加或冻结不影响本条', () => {
  const project = { projectId: nextProjectId() };
  const registry = createReservations([], { project });
  const peer = createReservations([], { project });
  const first = request(pagination, ['mock-placeholder/A', 'mock-placeholder/Z']);
  const second = request(calendar, ['mock-placeholder/other']);
  const { receipts: [a, b] } = registry.reserveBatch([first, second]);
  assert.ok(Number.isSafeInteger(a.version) && a.version > 0);
  assert.equal(a.scopeDigest, scopeDigest(['MOCK-PLACEHOLDER\\z', 'mock-placeholder/Ａ/']));
  assert.throws(() => scopeDigest(['mock-placeholder/../other']));
  assert.deepEqual(peer.verify(a.taskHash, first, a.version), a);
  for (const version of [0, a.version + 1, String(a.version), null]) {
    denied(peer.verify(a.taskHash, first, version), 'RESERVATION_MISMATCH');
  }
  const fake = request(pagination, second.scope);
  assert.notEqual(scopeDigest(fake.scope), a.scopeDigest);
  denied(peer.verify(a.taskHash, fake, a.version), 'RESERVATION_MISMATCH');
  denied(peer.reserveBatch([{ ...fake, scopeDigest: a.scopeDigest }]), 'INVALID_PREFLIGHT');
  const changed = structuredClone(first);
  changed.payload.title += '2';
  denied(peer.verify(a.taskHash, changed, a.version), 'RESERVATION_MISMATCH');
  assert.equal(peer.freeze(b.taskHash), true);
  denied(registry.verify(b.taskHash, second, b.version), 'FROZEN');
  assert.deepEqual(registry.verify(a.taskHash, first), a);
  assert.deepEqual(peer.verify(a.taskHash, first, a.version), a);
});

test('可信交接与占位一起提交，失败时保留旧许可，成功后只释放写集', () => {
  const registry = independent();
  const old = registry.reserve(request());
  const release = [old.taskHash];
  const next = request(calendar);
  denied(registry.reserveBatch([next, request(pagination + '用例')], { release }), 'SIMILAR');
  assert.deepEqual(registry.verify(old.taskHash, request(), old.version), old);
  denied(registry.reserve(next), 'SCOPE_CONFLICT');
  const result = registry.reserveBatch([next], { release });
  assert.equal(result.ok, true);
  assert.equal(result.receipts.length, 1);
  denied(registry.verify(old.taskHash, request(), old.version), 'NOT_RESERVED');
  denied(registry.reserve(request(pagination, ['mock-placeholder/other'])), 'DUPLICATE');
  denied(registry.reserve(request(pagination + '用例', ['mock-placeholder/other'])), 'SIMILAR');
  const current = result.receipts[0];
  assert.equal(registry.freeze(current.taskHash), true);
  denied(registry.reserveBatch([request()], { release: [current.taskHash] }), 'FROZEN');
  denied(registry.verify(current.taskHash, next, current.version), 'FROZEN');
  assert.deepEqual(registry.snapshot().map(item => item.status), ['closed', 'frozen']);
  assert.equal(JSON.stringify([result, registry.snapshot()]).includes(calendar), false);
});

test('交接日志失败保留旧许可，确认时不能同时确认冻结被释放项', () => {
  const projectId = nextProjectId();
  const registry = createReservations([], { projectId });
  const peer = createReservations([], { projectId });
  const old = registry.reserve(request());
  const other = registry.reserve(request('实现目录树节点折叠后的键盘焦点恢复并验证多层导航与空节点回归测试',
    ['mock-placeholder/tree.mjs']));
  const release = [old.taskHash];
  const transactionId = 'mock-placeholder';
  const next = request(calendar);
  const before = registry.snapshot();
  for (const commit of [() => false, () => { throw new Error('mock-placeholder'); }]) {
    denied(registry.reserveBatch([next], { release, transactionId, commit }), 'RESERVATION_COMMIT_FAILED');
    assert.deepEqual(peer.snapshot(), before);
    assert.equal(peer.getTransaction(transactionId), undefined);
    assert.deepEqual(peer.verify(old.taskHash, request(), old.version), old);
    denied(peer.reserve(next), 'SCOPE_CONFLICT');
  }
  let during;
  const result = registry.reserveBatch([next], {
    release, transactionId,
    commit(receipts) {
      during = {
        snapshot: peer.snapshot(), oldFrozen: peer.freeze(old.taskHash),
        otherFrozen: peer.freeze(other.taskHash), receipts,
      };
      release.length = 0;
      return true;
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(during.snapshot, before);
  assert.equal(during.oldFrozen, false);
  assert.equal(during.otherFrozen, true);
  assert.deepEqual(peer.snapshot().map(item => item.status), ['closed', 'frozen', 'reserved']);
  assert.deepEqual(peer.getTransaction(transactionId), { release: [old.taskHash], receipts: during.receipts });
  denied(peer.verify(old.taskHash, request(), old.version), 'NOT_RESERVED');
  const [current] = result.receipts;
  assert.deepEqual(peer.verify(current.taskHash, next, current.version), current);
});

test('跨客户端重入不能偷占、发证或覆盖分类过程中生效的冻结', () => {
  const project = { projectId: nextProjectId() };
  const peer = createReservations([], { project });
  const old = peer.reserve(request());
  let nestedBatch, nestedVerify, frozen;
  const caller = createReservations([], {
    project,
    classify() {
      nestedBatch = peer.reserveBatch([request(calendar)], { release: [old.taskHash] });
      nestedVerify = peer.verify(old.taskHash, request(), old.version);
      frozen = peer.freeze(old.taskHash);
      return [];
    },
  });
  let writes = 0;
  denied(caller.reserveBatch([request(calendar)], {
    release: [old.taskHash], transactionId: 'mock-placeholder',
    commit() { writes++; return true; },
  }), 'FROZEN');
  assert.equal(writes, 0);
  denied(nestedBatch, 'RESERVATION_BUSY');
  denied(nestedVerify, 'RESERVATION_BUSY');
  assert.equal(frozen, true);
  denied(peer.verify(old.taskHash, request(), old.version), 'FROZEN');
  denied(peer.reserve(request(calendar)), 'SCOPE_CONFLICT');
  assert.equal(caller.snapshot().length, 1);
});

test('发前复核期间重入冻结或改写最终参数均拒绝发证', () => {
  const project = { projectId: nextProjectId() };
  const owner = createReservations([], { project });
  const { taskHash, version } = owner.reserve(request());
  for (const [change, reason] of [
    [draft => { draft.payload.title += '2'; }, 'RESERVATION_MISMATCH'],
    [draft => { draft.payload.extra = undefined; }, 'RESERVATION_MISMATCH'],
    [draft => { draft.scope[0] = 'mock-placeholder/other'; }, 'RESERVATION_MISMATCH'],
    [() => owner.freeze(taskHash), 'FROZEN'],
  ]) {
    const draft = request();
    const verifier = createReservations([], {
      project,
      classify() {
        change(draft);
        return [];
      },
    });
    denied(verifier.verify(taskHash, draft, version), reason);
  }
});

test('领用前复核通过后，另一实例冻结能阻止同份固定请求的落盘后复核', () => {
  const projectId = nextProjectId();
  const registry = createReservations([], { projectId });
  const draft = request();
  draft.payload.target = { projectId };
  const transactionId = 'mock-placeholder';
  const { receipts: [receipt] } = registry.reserveBatch([draft], { transactionId, commit: () => true });
  const fixed = JSON.parse(JSON.stringify(draft), (_, value) => Object.freeze(value));
  const verify = input => registry.verify(receipt.taskHash, input, receipt.version);
  assert.deepEqual(verify(fixed), receipt);
  draft.payload.target.projectId = nextProjectId();
  denied(verify(draft), 'RESERVATION_MISMATCH');
  assert.deepEqual(verify(fixed), receipt);
  const peer = createReservations([], { projectId });
  assert.equal(peer.freeze(receipt.taskHash), true);
  assert.deepEqual(peer.getTransaction(transactionId).receipts, [receipt]);
  denied(verify(fixed), 'FROZEN');
});

test('请求不能夹带释放指令，未知、重复或空批释放不改变原占位', () => {
  const registry = independent();
  const old = registry.reserve(request());
  const next = request(calendar);
  const release = [old.taskHash];
  denied(registry.reserveBatch([{ ...next, release }]), 'INVALID_PREFLIGHT');
  denied(registry.reserveBatch([], { release }), 'INVALID_PREFLIGHT');
  denied(registry.reserveBatch([next], { release: [preflight(next, []).taskHash] }), 'INVALID_PREFLIGHT');
  denied(registry.reserveBatch([next], { release: [...release, ...release] }), 'INVALID_PREFLIGHT');
  assert.deepEqual(registry.verify(old.taskHash, request(), old.version), old);
  denied(registry.reserve(next), 'SCOPE_CONFLICT');
});
