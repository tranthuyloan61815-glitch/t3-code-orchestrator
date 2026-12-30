import { request as send } from 'node:http';
import { isUtf8 } from 'node:buffer';
import { parseFragment } from './history.mjs';

const events = new Set([
  'response.created', 'response.in_progress', 'response.output_item.added',
  'response.output_item.done', 'response.content_part.added', 'response.content_part.done',
  'response.output_text.delta', 'response.output_text.done',
  'response.function_call_arguments.delta', 'response.function_call_arguments.done',
]);

export function failure(status) {
  if (status === 400 || status === 403) return 'UPSTREAM_' + status;
  if (status >= 300 && status < 400) return 'REDIRECT';
  return 'UPSTREAM_FAILURE';
}

// 仅投影允许的回执字段。客户端收到的应用字节始终取自原缓冲区。
export function projectEvent(bytes, name, allowJson = false) {
  if (!isUtf8(bytes)) throw new Error('事件编码无效');
  const data = JSON.parse(bytes.toString('utf8'));
  if (name && data.type !== name) throw new Error('事件名称不符');
  if (events.has(data.type)) return {};
  if (data.type === 'error' || data.type === 'response.failed') {
    return { error: failure(data.status ?? data.error?.status ?? data.status_code) };
  }
  const response = data.type === 'response.completed' ? data.response :
    allowJson && !Object.hasOwn(data, 'type') && data.status === 'completed' ? data : null;
  if (!response) return { error: 'UNKNOWN_EVENT' };
  if (typeof response.id !== 'string' || !response.id.trim() || response.id.length > 256 ||
      (response.status !== undefined && response.status !== 'completed')) {
    return { error: 'MISSING_RECEIPT' };
  }
  const receipt = { id: response.id, status: 'completed' };
  if (response.usage) {
    receipt.usage = {};
    for (const field of ['input_tokens', 'output_tokens', 'total_tokens']) {
      const value = response.usage[field];
      if (Number.isSafeInteger(value) && value >= 0) receipt.usage[field] = value;
    }
  }
  // 仅凭编号无法证明后续历史。严格解析终态事件，保留输出的字节切片交给账本。
  const { fields } = parseFragment(bytes);
  const body = data.type === 'response.completed' ? fields.response.fields : fields;
  return { receipt, output: body.output?.raw };
}

export function rejectHttp(response, category) {
  if (response.destroyed || response.writableEnded) return;
  if (response.headersSent) return response.destroy();
  response.shouldKeepAlive = false;
  response.statusCode = category === 'TOO_LARGE' ? 413 :
    category === 'BLOCKED' || category === 'ROUTE' ? 403 :
    category === 'CIRCUIT_OPEN' ? 503 : 502;
  response.end(category);
}

// 按空行切分模拟事件流，保留换行、转义及跨块的 UTF-8 字节；仅缓存一个有界事件。
async function* readEvents(source, maxBytes) {
  const buffer = Buffer.allocUnsafe(maxBytes);
  let length = 0;
  let lineStart = 0;
  let streaming = false;
  for await (const chunk of source) {
    for (const value of chunk) {
      if (length === maxBytes) {
        yield { error: 'TOO_LARGE' };
        return;
      }
      buffer[length++] = value;
      if (value !== 10) continue;
      const blank = length - lineStart === 1 ||
        (length - lineStart === 2 && buffer[lineStart] === 13);
      lineStart = length;
      if (!blank) continue;
      streaming = true;
      const raw = Buffer.from(buffer.subarray(0, length));
      length = lineStart = 0;
      if (!isUtf8(raw)) throw new Error('流事件编码无效');
      let name;
      const lines = [];
      for (const line of raw.toString('utf8').split(/\r?\n/)) {
        if (!line || line.startsWith(':')) continue;
        if (line.startsWith('event:') && !name) name = line.slice(6).trim();
        else if (line.startsWith('data:')) lines.push(line.slice(line.startsWith('data: ') ? 6 : 5));
        else throw new Error('流事件格式无效');
      }
      const payload = lines.join('\n');
      if (payload === '[DONE]' && !name) yield { raw, done: true };
      else yield { raw, ...projectEvent(Buffer.from(payload), name) };
    }
  }
  if (length && !streaming) {
    const raw = buffer.subarray(0, length);
    yield { raw, ...projectEvent(raw, undefined, true) };
  } else if (length) throw new Error('流事件未完整结束');
}

async function forward(source, response, session, maxBytes) {
  if (source.statusCode !== 200) {
    session.fail(failure(source.statusCode));
    source.destroy();
    return;
  }
  let terminal;
  let tail;
  try {
    for await (const event of readEvents(source, maxBytes)) {
      if (!session.current()) return;
      if (event.error) return session.fail(event.error);
      if (event.done && terminal && !tail) tail = event.raw;
      else if (terminal || event.done) return session.fail('PROTOCOL');
      else if (event.receipt) terminal = event;
      else {
        // 等待本次写完成后再从上游读取下一条，慢客户端不会形成无界写队列。
        await new Promise((resolve, reject) =>
          response.write(event.raw, err => err ? reject(err) : resolve()));
      }
    }
    if (!source.complete || !terminal) return session.fail('MISSING_RECEIPT');
    if (!await session.confirm(terminal) || !session.current()) return;
    response.end(tail ? Buffer.concat([terminal.raw, tail]) : terminal.raw, () => session.finish());
  } catch {
    session.fail('TRANSPORT');
  }
}

export async function serveHttp(request, response, { lane, upstreamPort, maxBytes }) {
  let upstream;
  const session = lane.attach('http', category => {
    upstream?.destroy();
    rejectHttp(response, category);
  });
  if (!session) return rejectHttp(response, 'CIRCUIT_OPEN');
  if (!session.begin()) return;
  const disconnect = () => session.fail('DISCONNECTED');
  request.on('error', disconnect);
  response.on('error', disconnect);
  response.on('close', () => {
    if (!response.writableFinished) disconnect();
  });

  try {
    const buffer = Buffer.allocUnsafe(maxBytes);
    let length = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      if (!session.current()) return;
      if (chunk.length > maxBytes - length) return session.fail('TOO_LARGE');
      length += chunk.copy(buffer, length);
    }
    if (!request.complete) return disconnect();
    const approved = await session.inspect(buffer.subarray(0, length));
    if (!approved || !session.current() || response.destroyed) return;
    upstream = send({
      host: '127.0.0.1', port: upstreamPort, path: '/v1/responses', method: 'POST',
      agent: false, headers: { 'Content-Length': approved.length },
    }, source => forward(source, response, session, maxBytes));
    upstream.on('error', disconnect);
    upstream.on('upgrade', (_, socket) => {
      socket.destroy();
      session.fail('PROTOCOL');
    });
    upstream.end(approved);
  } catch {
    session.fail('TRANSPORT');
  }
}
