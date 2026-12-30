import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createProxy } from '../proxy/server.mjs';
import { createLedger } from '../proxy/history.mjs';
import { inspectEnvelope } from '../proxy/policy.mjs';
import { acceptWebSocket, connectWebSocket, encodeFrame } from '../proxy/websocket.mjs';

const host = '127.0.0.1';
const path = '/v1/responses';
const mark = 'mock-placeholder';
const input = (transport, content = mark) => Buffer.from(JSON.stringify({
  ...(transport === 'websocket' && { type: 'response.create' }),
  input: [{ role: 'user', content }],
}));
const approved = bytes => ({ ok: true, bytes, pending: { turn: 1 } });
const completed = Buffer.from(JSON.stringify({
  type: 'response.completed',
  response: { id: mark, status: 'completed', usage: { total_tokens: 3, other: mark }, other: mark },
}));
const terminal = Buffer.from(JSON.stringify({
  type: 'response.completed',
  response: { id: mark, status: 'completed', output: [{ role: 'assistant', content: mark }] },
}));
const delta = Buffer.from('{"type":"response.output_text.delta","delta":"模拟"}');
const sse = bytes => Buffer.concat([Buffer.from('data: '), bytes, Buffer.from('\r\n\r\n')]);
const options = { timeoutMs: 5000, maxBytes: 1024 * 1024 };
const largeDelta = (sequence, content) => Buffer.from(JSON.stringify({
  type: 'response.output_text.delta', sequence, delta: content,
}));
const padded = (bytes, length) => Buffer.concat([bytes, Buffer.alloc(length - bytes.length, 32)]);

// 每个用例独占两个随机回环端口，只记录本地合成应用数据和计数。
async function fixture(t, { http, ws, upgrade, ...config } = {}) {
  const state = { connections: 0, requests: 0, upgrades: 0, received: [], receipts: [], failures: [] };
  const circuit = Promise.withResolvers();
  const sockets = new Set();
  const upstream = createServer(async (req, res) => {
    state.requests++;
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    state.received.push(Buffer.concat(parts));
    if (http) await http(res, state);
    else res.end(sse(completed));
  });
  upstream.on('connection', socket => {
    state.connections++;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  upstream.on('upgrade', (req, socket, head) => {
    state.upgrades++;
    if (upgrade) return upgrade(socket, head);
    let peer;
    acceptWebSocket(req, socket, head, {
      ...options, onFailure() {},
      onOpen(value) { peer = value; },
      async onText(bytes) {
        state.received.push(bytes);
        if (ws) await ws(peer, state);
        else await peer.send(completed);
      },
    });
  });
  upstream.listen(0, host);
  await once(upstream, 'listening');
  const proxy = createProxy({
    upstreamPort: upstream.address().port,
    inspectEnvelope: approved,
    onReceipt(pending, receipt) {
      state.receipts.push({ pending, receipt });
      return true;
    },
    onCircuitOpen(event) {
      state.failures.push(event);
      circuit.resolve(event);
    },
    ...config,
  });
  t.after(async () => {
    await proxy.stop();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => upstream.close(resolve));
  });
  const address = await proxy.start();
  assert.equal(address.address, host);
  return { ...state, port: address.port, state, proxy, circuit: circuit.promise };
}

function post(port, bytes, overrides = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host, port, path, method: 'POST', agent: false, ...overrides }, async res => {
      const chunks = [];
      try {
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode, bytes: Buffer.concat(chunks) });
      } catch (err) { reject(err); }
    });
    req.on('error', reject);
    if (Array.isArray(bytes)) {
      for (const part of bytes) req.write(part);
      req.end();
    } else req.end(bytes);
  });
}

function openClient(port, beforeRead) {
  return new Promise((resolve, reject) => {
    const messages = [];
    const waits = [];
    const closed = Promise.withResolvers();
    connectWebSocket(port, {
      ...options,
      onOpen(peer) {
        resolve({
          ...peer,
          closed: closed.promise,
          read() {
            return messages.length ? Promise.resolve(messages.shift()) :
              new Promise(res => waits.push(res));
          },
        });
      },
      async onText(bytes) {
        await beforeRead?.();
        if (waits.length) waits.shift()(bytes);
        else messages.push(bytes);
      },
      onFailure(category) {
        reject(new Error('模拟握手失败：' + category));
        closed.resolve(category);
        for (const waiter of waits.splice(0)) waiter(null);
      },
    });
  });
}

function fragment(bytes, pivot) {
  return Buffer.concat([
    encodeFrame(bytes.subarray(0, pivot), { mask: true, fin: false }),
    encodeFrame(Buffer.from(mark), { mask: true, opcode: 9 }),
    encodeFrame(bytes.subarray(pivot), { mask: true, opcode: 0 }),
  ]);
}

function assertFrozen(f, reason) {
  assert.deepEqual(f.proxy.status(), { state: 'CIRCUIT_OPEN', reason, manualResetRequired: true });
  assert.equal(f.failures.length, 1);
}

function assertUpstream(f, { connections = 0, requests = 0, upgrades = 0 } = {}) {
  assert.equal(f.state.connections, connections, '上游连接次数');
  assert.equal(f.state.requests, requests, '上游普通请求次数');
  assert.equal(f.state.upgrades, upgrades, '上游升级次数');
}

function assertLedger(ledger, phase, sequence) {
  const snapshot = ledger.snapshot();
  assert.equal(snapshot.phase, phase);
  assert.equal(snapshot.sequence, sequence);
  assert.equal(snapshot.receipts.length, sequence);
  if (phase === 'ready' && sequence) assert.ok(ledger.checkpoint());
  else assert.equal(ledger.checkpoint(), null);
}

async function exchange(f, client, bytes) {
  if (!client) return post(f.port, bytes);
  // 发送前先登记读取，关闭时返回 null，若错误放出了终态则会读到实际字节。
  const message = client.read();
  await client.send(bytes);
  return { bytes: await message };
}

// 使用真实判定器和确认账本，只有分类规则与回环上游由测试提供。
function bindHistory(transport, policy) {
  const binding = {
    cycleId: 'cycle', laneId: transport, attemptId: 'attempt', sessionRef: 'session',
    policyVersion: 'v1', transport, ...policy,
  };
  const ledger = createLedger({ ...binding, blank: true });
  return {
    ledger,
    inspectEnvelope: (bytes, meta) =>
      inspectEnvelope(bytes, { ...binding, ...meta, history: ledger.snapshot() }),
  };
}

for (const transport of ['http', 'websocket']) {
  const websocket = transport === 'websocket';
  const oneSend = websocket ? { connections: 1, upgrades: 1 } : { connections: 1, requests: 1 };
  const envelope = (items, incremental = false) => Buffer.from('{' +
    (websocket ? '"type":"response.create",' : '') +
    (incremental ? '"previous_response_id":"r1",' : '') + '"input":[' + items.join(', ') + ']}');

  function assertSent(f, sent) {
    assertUpstream(f, websocket ? oneSend : { connections: sent.length, requests: sent.length });
    assert.deepEqual(f.received, sent);
  }

  async function assertFailure(f, result, reason, status = 502, sent = [input(transport)]) {
    if (websocket) assert.equal(result.bytes, null);
    else assert.deepEqual(result, { status, bytes: Buffer.from(reason) });
    assert.equal((await post(f.port, input('http'))).status, 503);
    assertFrozen(f, reason);
    assertSent(f, sent);
  }

  test(transport + '：真实账本确认三轮，保留输出片段，篡改前缀零追加', async t => {
    const seen = [];
    const binding = bindHistory(transport, {
      mode: 'deterministic-redact', redactionApproved: true, replayVerified: true,
      clientStoresSanitized: true,
      classify(text) {
        seen.push(text);
        return ['模拟一', '模拟结果'].includes(text) ? 'replace-field' : 'allow';
      },
    });
    const user = '{"role": "user", "content":"模拟\\u4e00"}';
    const tool = '{"type":"function_call_output", "call_id":"c1","output":"模拟结果"}';
    const safeUser = user.replace('模拟\\u4e00', mark);
    const safeTool = tool.replace('模拟结果', mark);
    const reason = '{"type":"reasoning", "encrypted_content":"mock-placeholder"}';
    const call = '{"type":"function_call",\n  "call_id":"c1","name":"inspect","arguments":"{}"}';
    const answer = '{"role":"assistant","content":"答\\u590d"}';
    const fresh = '{"role":"user","content":"模拟下一项"}';
    const full = [safeUser, reason, call, safeTool, answer, fresh];
    const rounds = [envelope([user]), envelope([tool], true), envelope(full)];
    const approved = [envelope([safeUser]), envelope([safeTool], true), rounds[2]];
    const replies = [[reason, call], [answer], []].map((items, index) =>
      Buffer.from('{"type":"response.completed","response":{"id":"r' + (index + 1) +
        '","status":"completed","output":[' + items.join(',') + ']}}'));
    const stream = event => Buffer.from(event.toString().split('\n').map(line => 'data: ' + line)
      .join('\r\n') + '\r\n\r\n');
    const f = await fixture(t, {
      ...binding,
      http(res, state) { res.end(stream(replies[state.received.length - 1])); },
      ws(peer, state) { return peer.send(replies[state.received.length - 1]); },
    });
    const client = websocket && await openClient(f.port);
    for (const [i, bytes] of rounds.entries()) {
      // 第一、三轮切在 Unicode 转义的十六进制数字之间，第二轮切在多字节字符内。
      const pivot = i === 1 ? bytes.indexOf('模拟') + 1 : bytes.indexOf('\\u') + 4;
      if (i !== 1) assert.match(bytes.subarray(pivot - 4, pivot + 2).toString(), /^\\u[\da-f]{4}$/i);
      if (client) {
        client.socket.write(fragment(bytes, pivot));
        assert.deepEqual(await client.read(), replies[i]);
      } else {
        const response = await post(f.port, [bytes.subarray(0, pivot), bytes.subarray(pivot)]);
        assert.equal(response.status, 200);
        assert.deepEqual(response.bytes, stream(replies[i]));
      }
      assert.equal(binding.ledger.snapshot().sequence, i + 1);
      assert.deepEqual(f.receipts[i].receipt, { transport, id: 'r' + (i + 1), status: 'completed' });
    }
    assert.deepEqual(f.received, approved);
    const changed = envelope([...full, '{"role":"user","content":"新项"}'].map(item =>
      item === call ? call.replace('  ', ' ') : item));
    if (client) {
      await client.send(changed);
      await client.closed;
    } else assert.equal((await post(f.port, changed)).status, 403);
    assertFrozen(f, 'BLOCKED');
    assert.equal(binding.ledger.snapshot().phase, 'frozen');
    assert.equal(f.received.length, 3);
    assert.deepEqual(seen, ['模拟一', mark, '模拟结果', mark, '模拟下一项']);
  });

  const toolResult = JSON.stringify({ type: 'function_call_output', call_id: mark, output: mark });

  // 先经同一通道确认首轮，避免把失败后重置为零误认为保留原序号。
  async function startToolRound(t, binding, config) {
    const call = { type: 'function_call', call_id: mark, name: mark, arguments: '{}' };
    const reply = Buffer.from(JSON.stringify({
      type: 'response.completed', response: { id: 'r1', status: 'completed', output: [call] },
    }));
    const event = state => state.received.length === 1 ? reply : terminal;
    const f = await fixture(t, {
      ...binding, ...config,
      http(res, state) { res.end(sse(event(state))); },
      ws(peer, state) { return peer.send(event(state)); },
    });
    const client = websocket && await openClient(f.port);
    assert.deepEqual(await exchange(f, client, input(transport)),
      websocket ? { bytes: reply } : { status: 200, bytes: sse(reply) });
    assertLedger(binding.ledger, 'ready', 1);
    return { f, client };
  }

  test(transport + '：只追加工具结果却缺少 previous_response_id，分类前拒绝且零追加', async t => {
    const seen = [];
    const binding = bindHistory(transport, {
      classify(text, field) { seen.push([text, field]); return 'allow'; },
    });
    const { f, client } = await startToolRound(t, binding);
    const next = envelope([toolResult]);
    await assertFailure(f, await exchange(f, client, next), 'BLOCKED', 403);
    assertLedger(binding.ledger, 'frozen', 1);
    assert.deepEqual(seen, [[mark, 'user']]);
    assert.equal(f.receipts.length, 1);
  });

  for (const reason of ['DISCONNECTED', 'TIMEOUT']) {
    const disconnect = reason === 'DISCONNECTED';
    test(transport + '：上游已接收，终态前' + (disconnect ? '断连' : '超时') + '冻结真实账本且不重发', async t => {
      const binding = bindHistory(transport, { classify: () => 'allow' });
      const { ledger } = binding;
      let atUpstream;
      function receive(peer) {
        atUpstream = ledger.snapshot();
        if (disconnect) peer.destroy();
      }
      const f = await fixture(t, { ...binding, timeoutMs: 400, http: receive, ws: receive });
      const client = websocket && await openClient(f.port);
      await assertFailure(f, await exchange(f, client, input(transport)), reason);
      assert.equal(atUpstream.phase, 'pending');
      assert.equal(atUpstream.sequence, 0);
      assert.equal(f.receipts.length, 0);
      assertLedger(ledger, 'frozen', 0);
    });
  }

  for (const outcome of ['成功', '返回假', '抛错', '超时后迟到']) {
    test(transport + '：真实账本等待回执回调，' + outcome + '时核对提交与冻结', async t => {
      const binding = bindHistory(transport, { classify: () => 'allow' });
      const { ledger } = binding;
      const started = Promise.withResolvers();
      const gate = Promise.withResolvers();
      const late = outcome === '超时后迟到';
      const calls = [];
      const { f, client } = await startToolRound(t, binding, {
        timeoutMs: late ? 400 : options.timeoutMs,
        async onReceipt(pending, receipt) {
          calls.push(pending.sequence);
          if (pending.sequence === 1) return true;
          started.resolve({ pending, receipt });
          await gate.promise;
          if (outcome === '抛错') throw new Error(mark);
          return outcome !== '返回假';
        },
      });
      const next = envelope([toolResult], true);
      const sent = [input(transport), next];
      const result = exchange(f, client, next);
      try {
        const observed = await Promise.race([started.promise, f.circuit, result]);
        assert.deepEqual(calls, [1, 2]);
        assert.equal(f.proxy.status().state, 'BUSY');
        assertLedger(ledger, 'pending', 1);
        assert.equal(ledger.snapshot().items.length, 2);
        assert.equal(observed.pending.requestId, ledger.snapshot().pending.requestId);
        assert.deepEqual(observed.receipt, { transport, id: mark, status: 'completed' });
        assertSent(f, sent);
        if (late) {
          await f.circuit;
          assertFrozen(f, 'TIMEOUT');
          assertLedger(ledger, 'frozen', 1);
        }
      } finally {
        gate.resolve();
      }
      if (outcome === '成功') {
        assert.deepEqual(await result, websocket ? { bytes: terminal } : { status: 200, bytes: sse(terminal) });
        assertLedger(ledger, 'ready', 2);
        assert.equal(ledger.snapshot().items.length, 4);
        assert.equal(f.proxy.status().state, 'READY');
        assertSent(f, sent);
      } else {
        // 让迟到的成功回调与确认逻辑都恢复执行，再核验原序号和检查点。
        await nextTurn();
        await assertFailure(f, await result, late ? 'TIMEOUT' : 'MISSING_RECEIPT', 502, sent);
        assertLedger(ledger, 'frozen', 1);
        assert.equal(ledger.snapshot().items.length, 2);
      }
      assert.deepEqual(calls, [1, 2]);
    });
  }

  // HTTP 的单事件长度包括 SSE 前缀与空行，WebSocket 只计算重组后的应用字节。
  const eventLimit = options.maxBytes - (websocket ? 0 : sse(Buffer.alloc(0)).length);
  test(transport + '：请求、增量、终态各为 1 MiB 时均放行，流总量可超过单事件上限', async t => {
    const binding = bindHistory(transport, { classify: () => 'allow' });
    const bytes = padded(input(transport), options.maxBytes);
    const part = padded(largeDelta(0, mark), eventLimit);
    const done = padded(terminal, eventLimit);
    const f = await fixture(t, {
      ...binding,
      http(res) { res.write(sse(part)); res.end(sse(done)); },
      async ws(peer) { await peer.send(part); await peer.send(done); },
    });
    if (websocket) {
      const client = await openClient(f.port);
      await client.send(bytes);
      assert.ok(part.equals(await client.read()));
      assert.ok(done.equals(await client.read()));
    } else {
      const result = await post(f.port, bytes);
      assert.equal(result.status, 200);
      assert.ok(result.bytes.equals(Buffer.concat([sse(part), sse(done)])));
    }
    assertUpstream(f, oneSend);
    assert.equal(f.received.length, 1);
    assert.ok(bytes.equals(f.received[0]));
    assert.equal(f.receipts.length, 1);
    assertLedger(binding.ledger, 'ready', 1);
  });

  for (const field of ['请求', '增量', '终态']) {
    test(transport + '：' + field + '超过 1 MiB 一个字节，拒绝且不推进账本', async t => {
      const binding = bindHistory(transport, { classify: () => 'allow' });
      const oversizedRequest = field === '请求';
      const bytes = oversizedRequest ? padded(input(transport), options.maxBytes + 1) : input(transport);
      const event = oversizedRequest ? terminal :
        padded(field === '增量' ? largeDelta(0, mark) : terminal, eventLimit + 1);
      const f = await fixture(t, {
        ...binding,
        http(res) { res.end(sse(event)); },
        ws(peer) { return peer.send(event); },
      });
      const client = websocket && await openClient(f.port);
      const result = await exchange(f, client, bytes);
      if (oversizedRequest) {
        if (websocket) assert.equal(result.bytes, null);
        else assert.equal(result.status, 413);
        assertFrozen(f, 'TOO_LARGE');
        assertUpstream(f);
        assert.equal(f.received.length, 0);
      } else await assertFailure(f, result, 'TOO_LARGE', 413);
      assert.equal(f.receipts.length, 0);
      assertLedger(binding.ledger, 'frozen', 0);
    });
  }

  test(transport + '：真实策略拒绝转义重复键和默认模式下的替换，零上送', async t => {
    for (const duplicate of [true, false]) {
      const binding = bindHistory(transport, { classify: () => duplicate ? 'allow' : 'replace-field' });
      const f = await fixture(t, binding);
      const bytes = duplicate ? envelope(['{"role":"user","r\\u006fle":"user","content":"模拟"}']) :
        input(transport, '模拟');
      if (websocket) {
        const client = await openClient(f.port);
        await client.send(bytes);
        await client.closed;
      } else assert.equal((await post(f.port, bytes)).status, 403);
      assertFrozen(f, 'BLOCKED');
      assertUpstream(f);
      assert.equal(binding.ledger.snapshot().phase, 'frozen');
    }
  });

  test(transport + '：只有回执编号而无原始输出时冻结，不能默认空数组', async t => {
    const binding = bindHistory(transport, { classify: () => 'allow' });
    const f = await fixture(t, binding);
    if (websocket) {
      const client = await openClient(f.port);
      await client.send(input(transport));
      await client.closed;
    } else assert.equal((await post(f.port, input(transport))).status, 502);
    assertFrozen(f, 'MISSING_RECEIPT');
    assert.equal(f.received.length, 1);
    assert.equal(f.receipts.length, 0);
    assert.equal(binding.ledger.snapshot().sequence, 0);
    assert.equal(binding.ledger.snapshot().phase, 'frozen');
  });
}

// 这里的判定桩只模拟已批准版本和账本回调，不代替历史解析器的验证。
for (const transport of ['http', 'websocket']) {
  test(transport + '：三轮字节一致，按顺序确认，跨分片、转义和多字节均保留', async t => {
    const type = transport === 'websocket' ? '"type":"response.create",' : '';
    const user = '{"role":"user", "content":"模拟\\n\\u4e2d"}';
    const tool = '{"type":"function_call_output","call_id":"mock-placeholder","output":"模拟结果"}';
    const added = '{"role":"user","content":"mock-placeholder"}';
    const rounds = [user, tool, [user, tool, added].join(', ')].map((items, i) =>
      Buffer.from('{' + type + (i === 1 ? '"previous_response_id":"mock-placeholder",' : '') +
        '"input":[' + items + ']}'));
    const inspected = [];
    const f = await fixture(t, {
      async inspectEnvelope(bytes, meta) {
        inspected.push({ bytes, meta });
        return { ok: true, bytes, pending: { turn: inspected.length } };
      },
      http(res) {
        const event = sse(delta);
        const split = event.indexOf('模') + 1;
        res.write(event.subarray(0, split));
        res.write(event.subarray(split));
        res.end(sse(completed));
      },
      async ws(peer) {
        const split = delta.indexOf('模') + 1;
        await new Promise(resolve => peer.socket.write(Buffer.concat([
          encodeFrame(delta.subarray(0, split), { fin: false }),
          encodeFrame(delta.subarray(split), { opcode: 0 }),
        ]), resolve));
        await peer.send(completed);
      },
    });
    const client = transport === 'websocket' && await openClient(f.port);
    for (const [i, bytes] of rounds.entries()) {
      const pivot = i === 2 ? bytes.indexOf('\\u') + 1 : bytes.indexOf('模') + 1;
      if (client) {
        client.socket.write(fragment(bytes, pivot));
        assert.deepEqual(await client.read(), delta);
        assert.deepEqual(await client.read(), completed);
      } else {
        const result = await post(f.port, [bytes.subarray(0, pivot), bytes.subarray(pivot)]);
        assert.equal(result.status, 200);
        assert.deepEqual(result.bytes, Buffer.concat([sse(delta), sse(completed)]));
      }
      assert.equal(f.receipts.length, i + 1);
      assert.deepEqual(f.receipts[i], {
        pending: { turn: i + 1 },
        receipt: { transport, id: mark, status: 'completed', usage: { total_tokens: 3 } },
      });
    }
    assert.deepEqual(inspected, rounds.map(bytes => ({ bytes, meta: { transport } })));
    assert.deepEqual(f.received, rounds);
    assert.equal(f.state.upgrades, client ? 1 : 0);
    assert.equal(f.proxy.status().state, 'READY');
  });

  test(transport + '：未决零连接，明确允许才按核准后的实际长度原样发送', async t => {
    const gate = Promise.withResolvers();
    const started = Promise.withResolvers();
    const f = await fixture(t, {
      inspectEnvelope() { started.resolve(); return gate.promise; },
    });
    const original = input(transport, '模拟');
    const final = input(transport);
    const client = transport === 'websocket' && await openClient(f.port);
    const result = client ? client.send(original).then(() => client.read()) : post(f.port, original);
    await started.promise;
    await nextTurn();
    assertUpstream(f);
    gate.resolve(approved(final));
    if (client) assert.deepEqual(await result, completed);
    else assert.equal((await result).status, 200);
    assert.deepEqual(f.received, [final]);
  });

  test(transport + '：判定拒绝、异常、空待确认对象和错误事件均零上送', async t => {
    for (const inspectEnvelope of [
      () => ({ ok: false, reason: mark }),
      () => { throw new Error(mark); },
      bytes => ({ ok: true, bytes, pending: {} }),
      () => approved(Buffer.from('{"type":"unknown","input":[]}')),
    ]) {
      const f = await fixture(t, { inspectEnvelope });
      if (transport === 'websocket') {
        const client = await openClient(f.port);
        await client.send(input(transport));
        await client.closed;
      } else {
        const result = await post(f.port, input(transport));
        assert.equal(result.bytes.toString(), 'BLOCKED');
      }
      assertFrozen(f, 'BLOCKED');
      assertUpstream(f);
    }
  });

  for (const status of [400, 403]) {
    test(transport + '：上游 ' + status + ' 立即熔断，失败请求仅发送一次', async t => {
      const f = await fixture(t, {
        http(res) { res.writeHead(status); res.write(mark); },
        ws(peer) { return peer.send(Buffer.from(JSON.stringify({ type: 'error', status }))); },
      });
      const bytes = input(transport);
      if (transport === 'websocket') {
        const client = await openClient(f.port);
        await client.send(bytes);
        await client.closed;
      } else {
        const result = await post(f.port, bytes);
        assert.equal(result.bytes.toString(), 'UPSTREAM_' + status);
      }
      assertFrozen(f, 'UPSTREAM_' + status);
      assert.equal((await post(f.port, input('http'))).status, 503);
      assert.deepEqual(f.received, [bytes]);
      assert.equal(f.receipts.length, 0);
    });
  }

  test(transport + '：判定超时后迟到的放行不得送出', async t => {
    const gate = Promise.withResolvers();
    const f = await fixture(t, { timeoutMs: 180, inspectEnvelope: () => gate.promise });
    const bytes = input(transport);
    if (transport === 'websocket') {
      const client = await openClient(f.port);
      await client.send(bytes);
      await client.closed;
    } else await post(f.port, bytes).catch(() => {});
    await f.circuit;
    gate.resolve(approved(bytes));
    await nextTurn();
    assertFrozen(f, 'TIMEOUT');
    assertUpstream(f);
  });
}


test('固定监听和上游：拒绝地址覆盖、任意路由、同端口和越界参数', async t => {
  for (const invalid of [
    { host: '0.0.0.0' }, { upstreamHost: '::1' }, { upstream: mark }, { port: 1 },
    { upstreamPort: 0 }, { maxBytes: Infinity }, { maxBytes: options.maxBytes + 1 }, { timeoutMs: 0 },
  ]) {
    assert.throws(() => createProxy({ upstreamPort: 1, inspectEnvelope: approved, ...invalid }));
  }
  for (const route of [{ method: 'GET' }, { path: path + '/' }, { path: path + '?a=1' }]) {
    const f = await fixture(t);
    assert.equal((await post(f.port, input('http'), route)).status, 403);
    assertFrozen(f, 'ROUTE');
    assertUpstream(f);
  }
});

test('两端均禁止跟随重定向；升级握手收到 400 或 403 时零应用数据上送', async t => {
  const f = await fixture(t, {
    http(res) { res.writeHead(307, { Location: path }); res.end(); },
  });
  await post(f.port, input('http'));
  assertFrozen(f, 'REDIRECT');
  assertUpstream(f, { connections: 1, requests: 1 });
  for (const status of [307, 400, 403]) {
    let applicationBytes = 0;
    const closed = Promise.withResolvers();
    const target = await fixture(t, {
      upgrade(socket, head) {
        // 握手之后同包到达的字节和后续分块都要统计，直到上游连接关闭。
        applicationBytes += head.length;
        socket.on('data', bytes => { applicationBytes += bytes.length; });
        socket.once('close', closed.resolve);
        socket.resume();
        socket.end('HTTP/1.1 ' + status + ' Mock\r\nLocation: /v1/responses\r\nContent-Length: 0\r\n\r\n');
      },
    });
    const client = await openClient(target.port);
    await client.send(input('websocket'));
    await client.closed;
    assertFrozen(target, status === 307 ? 'REDIRECT' : 'UPSTREAM_' + status);
    assertUpstream(target, { connections: 1, upgrades: 1 });
    await closed.promise;
    assert.equal(applicationBytes, 0);
  }
});

test('未完成的分片没有副作用；超限、二进制、未知事件、压缩和续帧错误均拒绝', async t => {
  const bytes = input('websocket');
  const compressed = encodeFrame(bytes, { mask: true });
  compressed[0] |= 64;
  for (const [frame, reason] of [
    [fragment(Buffer.concat([bytes, Buffer.from(' ')]), 4), 'TOO_LARGE'],
    [encodeFrame(bytes, { mask: true, opcode: 2 }), 'BINARY'],
    [encodeFrame(Buffer.from('{"type":"unknown","input":[]}'), { mask: true }), 'BLOCKED'],
    [compressed, 'PROTOCOL'],
    [encodeFrame(bytes, { mask: true, opcode: 0 }), 'PROTOCOL'],
    [encodeFrame(bytes), 'PROTOCOL'],
  ]) {
    const f = await fixture(t, { maxBytes: bytes.length });
    const client = await openClient(f.port);
    client.socket.write(frame);
    await client.closed;
    assertFrozen(f, reason);
    assertUpstream(f);
  }
  const f = await fixture(t, { maxBytes: 12 });
  const result = await post(f.port, [Buffer.alloc(12), Buffer.alloc(1)]);
  assert.equal(result.status, 413);
  assertFrozen(f, 'TOO_LARGE');
  assertUpstream(f);
});

test('并发复用会撤销未决请求，跨通道也不能绕过单会话约束', async t => {
  for (const sameConnection of [true, false]) {
    const gate = Promise.withResolvers();
    const started = Promise.withResolvers();
    const f = await fixture(t, {
      inspectEnvelope() { started.resolve(); return gate.promise; },
    });
    const client = await openClient(f.port);
    const bytes = input('websocket');
    await client.send(bytes);
    await started.promise;
    if (sameConnection) await client.send(bytes);
    else assert.equal((await post(f.port, input('http'))).status, 503);
    await f.circuit;
    gate.resolve(approved(bytes));
    await nextTurn();
    assertFrozen(f, 'CONCURRENT');
    assertUpstream(f);
  }
});

test('未确认回执和未知上游事件均不推进会话', async t => {
  for (const [event, expectedCalls] of [
    [null, 0],
    [completed, 1],
    [Buffer.from('{"type":"unknown"}'), 0],
  ]) {
    let calls = 0;
    const f = await fixture(t, {
      http(res) { res.end(event && sse(event)); },
      onReceipt() { calls++; return false; },
    });
    assert.equal((await post(f.port, input('http'))).status, 502);
    assert.equal((await post(f.port, input('http'))).status, 503);
    assertUpstream(f, { connections: 1, requests: 1 });
    assert.equal(calls, expectedCalls);
  }
});

test('HTTP 慢客户端会阻止上游持续写入，恢复后内容完整且只确认一次', async t => {
  const count = 256;
  const content = mark.repeat(4096);
  const chunks = Array.from({ length: count }, (_, i) => sse(largeDelta(i, content)));
  const expected = Buffer.concat([...chunks, sse(completed)]);
  let writes = 0;
  const f = await fixture(t, {
    async http(res) {
      while (writes < count) {
        if (!res.write(chunks[writes++])) await once(res, 'drain');
      }
      res.end(sse(completed));
    },
  });
  const req = request({ host, port: f.port, path, method: 'POST', agent: false });
  req.end(input('http'));
  const [res] = await once(req, 'response');
  res.pause();
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.ok(writes > 0 && writes < count);
  let offset = 0;
  for await (const bytes of res) {
    assert.ok(bytes.equals(expected.subarray(offset, offset + bytes.length)), '响应字节不符，块起点：' + offset);
    offset += bytes.length;
  }
  assert.equal(offset, expected.length);
  assert.equal(f.receipts.length, 1);
});

test('未收齐末片不判定，客户端断开后迟到的许可失效', async t => {
  const bytes = input('websocket');
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let decisions = 0;
  const f = await fixture(t, {
    inspectEnvelope() {
      decisions++;
      started.resolve();
      return gate.promise;
    },
  });
  const client = await openClient(f.port);
  const split = bytes.length - 2;
  client.socket.write(encodeFrame(bytes.subarray(0, split), { mask: true, fin: false }));
  await nextTurn();
  assert.equal(decisions, 0);
  assertUpstream(f);
  client.socket.write(encodeFrame(bytes.subarray(split), { mask: true, opcode: 0 }));
  await started.promise;
  client.destroy();
  await f.circuit;
  gate.resolve(approved(bytes));
  await nextTurn();
  assertFrozen(f, 'DISCONNECTED');
  assertUpstream(f);
});

test('HTTP 请求在判定期间被客户端取消，禁止首次上送', async t => {
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const f = await fixture(t, {
    inspectEnvelope() { started.resolve(); return gate.promise; },
  });
  const req = request({ host, port: f.port, method: 'POST', path, agent: false });
  req.on('error', () => {});
  req.end(input('http'));
  await started.promise;
  req.destroy();
  await f.circuit;
  gate.resolve(approved(input('http')));
  await nextTurn();
  assertFrozen(f, 'DISCONNECTED');
  assertUpstream(f);
});

test('无账本不能继续下一轮；回执回调尚未完成时拒绝并发', async t => {
  const f = await fixture(t, { onReceipt: undefined });
  assert.equal((await post(f.port, input('http'))).status, 200);
  assert.equal((await post(f.port, input('http'))).status, 502);
  assertFrozen(f, 'MISSING_RECEIPT');
  assert.equal(f.state.requests, 1);
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const other = await fixture(t, {
    onReceipt() { started.resolve(); return gate.promise; },
  });
  const client = await openClient(other.port);
  await client.send(input('websocket'));
  await started.promise;
  await client.send(input('websocket'));
  await other.circuit;
  gate.resolve(true);
  await client.closed;
  assertFrozen(other, 'CONCURRENT');
  assert.equal(other.received.length, 1);
});

test('WebSocket 慢读时上游受背压，恢复后大帧无丢失或乱序', async t => {
  const count = 192;
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const content = mark.repeat(4500);
  let writes = 0;
  const f = await fixture(t, {
    async ws(peer) {
      while (writes < count) await peer.send(largeDelta(writes++, content));
      await peer.send(completed);
    },
  });
  const client = await openClient(f.port, () => {
    started.resolve();
    return gate.promise;
  });
  await client.send(input('websocket'));
  await started.promise;
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.ok(writes > 0 && writes < count);
  gate.resolve();
  for (let i = 0; i < count; i++) {
    assert.ok(largeDelta(i, content).equals(await client.read()), '增量字节不符，序号：' + i);
  }
  assert.deepEqual(await client.read(), completed);
  assert.equal(f.receipts.length, 1);
});
