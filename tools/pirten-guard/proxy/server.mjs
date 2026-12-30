import { createServer } from 'node:http';
import { isUtf8 } from 'node:buffer';
import { exactFields, requireInput } from '../lib/policy.mjs';
import { maxFragmentBytes } from './history.mjs';
import { serveHttp, rejectHttp } from './http.mjs';
import { serveWebSocket, rejectUpgrade } from './websocket.mjs';

const host = '127.0.0.1';
const path = '/v1/responses';

function checkEnvelope(bytes, transport, maxBytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > maxBytes || !isUtf8(bytes)) {
    return false;
  }
  // 这里只筛掉通道不匹配的消息。重复键和历史一致性由注入的判定器核验。
  const envelope = JSON.parse(bytes.toString('utf8'));
  return envelope && Object.hasOwn(envelope, 'input') &&
    (transport === 'websocket' ? envelope.type === 'response.create' : !Object.hasOwn(envelope, 'type'));
}

// 每个实例只承载一个模拟会话。所有异步边界之后都要重新核对本轮所有权。
function createLane({ inspectEnvelope, ledger, onReceipt, onCircuitOpen, maxBytes, timeoutMs }) {
  let owner;
  let reason;
  let stopped = false;
  let needsLedger = false;

  function status() {
    if (reason) return { state: 'CIRCUIT_OPEN', reason, manualResetRequired: true };
    return { state: stopped ? 'STOPPED' : owner?.busy ? 'BUSY' : 'READY' };
  }

  function trip(category) {
    if (reason || stopped) return;
    reason = category;
    owner?.abort(category);
    ledger?.freeze();
    // 监听器故障也不能重新开放已经熔断的实例。
    try { Promise.resolve(onCircuitOpen?.(status())).catch(() => {}); } catch {}
  }

  function attach(transport, cancel) {
    if (owner) trip('CONCURRENT');
    if (reason || stopped) return null;
    let timer;
    let deadline;
    let pending;
    let generation = 0;
    const session = {
      busy: false,
      current: () => owner === session && !reason && !stopped,
      fail(category) {
        if (session.current()) trip(category);
      },
      abort(category) {
        clearTimeout(timer);
        pending = undefined;
        owner = undefined;
        cancel(category);
      },
      begin() {
        if (!session.current()) return false;
        if (session.busy || needsLedger) {
          trip(session.busy ? 'CONCURRENT' : 'MISSING_RECEIPT');
          return false;
        }
        session.busy = true;
        generation++;
        deadline = performance.now() + timeoutMs;
        timer = setTimeout(() => trip('TIMEOUT'), timeoutMs);
        return true;
      },
      async inspect(bytes) {
        const turn = generation;
        try {
          if (!session.current() || !session.busy) return;
          requireInput(checkEnvelope(bytes, transport, maxBytes));
          const result = await inspectEnvelope(bytes, { transport });
          if (!session.current() || turn !== generation) return;
          requireInput(result?.ok === true && checkEnvelope(result.bytes, transport, maxBytes));
          requireInput(result.pending && typeof result.pending === 'object' &&
            !Array.isArray(result.pending) && !Buffer.isBuffer(result.pending) &&
            Object.keys(result.pending).length > 0);
          const approved = Buffer.from(result.bytes);
          pending = result.pending;
          // 接入确认账本时，必须先为即将出站的这一版字节占位。
          if (ledger) requireInput(ledger.begin({ ok: true, bytes: approved, pending }) === true);
          return approved;
        } catch {
          session.fail('BLOCKED');
        }
      },
      async confirm({ receipt, output }) {
        if (!session.current() || !session.busy || !pending || !receipt) {
          session.fail('MISSING_RECEIPT');
          return false;
        }
        const turn = generation;
        const intent = pending;
        function canConfirm() {
          if (!session.current() || !session.busy || turn !== generation || pending !== intent) return false;
          // 校验或同步回调可能耗尽期限，此时计时器尚未获得执行机会。
          if (performance.now() < deadline) return true;
          session.fail('TIMEOUT');
          return false;
        }
        try {
          let commit;
          // 只有账本消费原始输出片段，通用回调不能收到模型正文。
          if (ledger) {
            const { requestId, sequence } = intent;
            const record = { requestId, sequence, responseId: receipt.id, output };
            if (onReceipt) {
              commit = ledger.prepare(record);
              requireInput(typeof commit === 'function');
            } else {
              if (!canConfirm()) return false;
              requireInput(ledger.confirm(record) === true);
            }
          } else if (!onReceipt) needsLedger = true;
          if (onReceipt) {
            if (!canConfirm()) return false;
            const accepted = await onReceipt(intent, { transport, ...receipt });
            if (!canConfirm()) return false;
            requireInput(accepted === true);
            if (commit) requireInput(commit() === true);
          }
          return session.current();
        } catch {
          session.fail('MISSING_RECEIPT');
          return false;
        }
      },
      finish() {
        if (!session.current()) return;
        clearTimeout(timer);
        pending = undefined;
        session.busy = false;
        if (transport === 'http') owner = undefined;
      },
    };
    owner = session;
    return session;
  }

  return {
    attach, status, trip,
    stop() {
      stopped = true;
      if (owner?.busy) ledger?.freeze();
      owner?.abort('STOPPED');
    },
  };
}

export function createProxy(options) {
  exactFields(options, ['upstreamPort', 'inspectEnvelope'],
    ['port', 'host', 'upstreamHost', 'maxBytes', 'timeoutMs', 'ledger', 'onReceipt', 'onCircuitOpen']);
  const { port = 0, upstreamPort, maxBytes = maxFragmentBytes, timeoutMs = 10000 } = options;
  requireInput([options.host, options.upstreamHost].every(value => value === undefined || value === host));
  requireInput(Number.isInteger(port) && port >= 0 && port <= 65535 && port !== upstreamPort);
  requireInput(Number.isInteger(upstreamPort) && upstreamPort > 0 && upstreamPort <= 65535);
  requireInput(Number.isInteger(maxBytes) && maxBytes > 0 && maxBytes <= maxFragmentBytes);
  requireInput(Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 120000);
  requireInput(typeof options.inspectEnvelope === 'function' &&
    [options.onReceipt, options.onCircuitOpen].every(fn => fn === undefined || typeof fn === 'function'));
  // 有回调时必须能延迟提交；仅支持直接确认的账本仍可独立使用。
  requireInput(options.ledger === undefined ||
    (['begin', 'confirm', 'freeze'].every(name => typeof options.ledger?.[name] === 'function') &&
      (options.onReceipt === undefined || typeof options.ledger.prepare === 'function')));

  const lane = createLane({ ...options, timeoutMs, maxBytes });
  const config = { lane, upstreamPort, maxBytes, timeoutMs };
  const sockets = new Set();
  const server = createServer({ requestTimeout: timeoutMs, headersTimeout: timeoutMs });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    // 首包等待只限制空连接；正式请求由会话自己的绝对期限负责。
    socket.setTimeout(timeoutMs);
  });
  server.on('request', (request, response) => {
    request.socket.setTimeout(0);
    if (request.method !== 'POST' || request.url !== path) {
      lane.trip('ROUTE');
      return rejectHttp(response, 'ROUTE');
    }
    serveHttp(request, response, config);
  });
  server.on('upgrade', (request, socket, head) => {
    socket.setTimeout(0);
    if (request.method !== 'GET' || request.url !== path) {
      lane.trip('ROUTE');
      return rejectUpgrade(socket);
    }
    serveWebSocket(request, socket, head, config);
  });
  server.on('connect', (_, socket) => {
    lane.trip('ROUTE');
    rejectUpgrade(socket);
  });
  server.on('clientError', (_, socket) => {
    lane.trip('PROTOCOL');
    socket.destroy();
  });

  let started;
  let closed;
  return {
    status: lane.status,
    start() {
      requireInput(!started && !closed);
      started = new Promise((resolve, reject) => {
        server.once('error', () => {
          lane.trip('LISTEN');
          reject(new Error('模拟代理监听失败'));
        });
        server.listen({ host, port }, () => {
          if (server.address().port === upstreamPort) {
            server.close();
            lane.trip('ROUTE');
            reject(new Error('模拟代理与上游端口不能相同'));
          } else {
            resolve(server.address());
          }
        });
      });
      return started;
    },
    async stop() {
      lane.stop();
      closed ??= (async () => {
        await started?.catch(() => {});
        for (const socket of sockets) socket.destroy();
        if (server.listening) await new Promise(resolve => server.close(resolve));
      })();
      return closed;
    },
  };
}
