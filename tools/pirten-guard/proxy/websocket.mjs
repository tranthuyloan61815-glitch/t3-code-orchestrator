import { createHash, randomBytes } from 'node:crypto';
import { request as connect } from 'node:http';
import { failure, projectEvent } from './http.mjs';

function acceptValue(key) {
  return createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}

export function rejectUpgrade(socket) {
  if (!socket.destroyed) socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
}

// 仅供模拟连接和本地双端测试构造帧；控制帧不会传到另一条连接。
export function encodeFrame(bytes, { mask = false, opcode = 1, fin = true } = {}) {
  const size = bytes.length;
  const extra = size < 126 ? 0 : size < 65536 ? 2 : 8;
  const start = 2 + extra + (mask ? 4 : 0);
  const frame = Buffer.allocUnsafe(start + size);
  frame[0] = (fin ? 128 : 0) | opcode;
  frame[1] = (mask ? 128 : 0) | (extra === 0 ? size : extra === 2 ? 126 : 127);
  if (extra === 2) frame.writeUInt16BE(size, 2);
  if (extra === 8) frame.writeBigUInt64BE(BigInt(size), 2);
  bytes.copy(frame, start);
  if (mask) {
    const key = randomBytes(4);
    key.copy(frame, start - 4);
    for (let i = 0; i < size; i++) frame[start + i] ^= key[i % 4];
  }
  return frame;
}

function reader(socket, head) {
  const input = socket.iterator({ destroyOnReturn: false });
  let rest = head;
  return async function read(target) {
    let offset = 0;
    while (offset < target.length) {
      if (!rest.length) {
        const next = await input.next();
        if (next.done) throw new Error('模拟连接已断开');
        rest = next.value;
      }
      const count = rest.copy(target, offset);
      offset += count;
      rest = rest.subarray(count);
    }
    return target;
  };
}

async function readFrames(socket, head, peer, client, handlers) {
  const { maxBytes, onStart, onText, onFailure } = handlers;
  const read = reader(socket, head);
  const header = Buffer.alloc(8);
  const message = Buffer.allocUnsafe(maxBytes);
  let fragments = 0;
  let length = 0;
  while (!socket.destroyed && !socket.writableEnded) {
    await read(header.subarray(0, 2));
    const fin = Boolean(header[0] & 128);
    const opcode = header[0] & 15;
    const masked = Boolean(header[1] & 128);
    if (masked === client || header[0] & 112) return onFailure('PROTOCOL');
    if (opcode === 2) return onFailure('BINARY');
    if (![0, 1, 8, 9, 10].includes(opcode)) return onFailure('PROTOCOL');
    let size = header[1] & 127;
    const control = opcode >= 8;
    if (control && (!fin || size > 125)) return onFailure('PROTOCOL');
    if (!control) {
      if ((opcode === 0) !== (fragments > 0)) return onFailure('PROTOCOL');
      if (opcode === 1 && onStart?.() === false) return;
      if (++fragments > 4096) return onFailure('TOO_LARGE');
    }
    if (size === 126) {
      await read(header.subarray(0, 2));
      size = header.readUInt16BE();
      if (size < 126) return onFailure('PROTOCOL');
    } else if (size === 127) {
      await read(header);
      const wide = header.readBigUInt64BE();
      if (wide < 65536n || wide >> 63n) return onFailure('PROTOCOL');
      if (wide > BigInt(maxBytes)) return onFailure('TOO_LARGE');
      size = Number(wide);
    }
    if (!control && size > maxBytes - length) return onFailure('TOO_LARGE');
    const key = masked ? await read(header.subarray(0, 4)) : null;
    const bytes = await read(control ? Buffer.allocUnsafe(size) : message.subarray(length, length + size));
    if (key) {
      for (let i = 0; i < size; i++) bytes[i] ^= key[i % 4];
    }
    if (opcode === 8) return onFailure('DISCONNECTED');
    if (opcode === 9) await peer.send(bytes, 10);
    if (control) continue;
    length += size;
    if (fin) {
      await onText(Buffer.from(message.subarray(0, length)));
      fragments = length = 0;
    }
  }
}

function attachSocket(socket, head, client, handlers) {
  let closed = false;
  const fail = category => {
    if (closed) return;
    closed = true;
    handlers.onFailure(category);
    if (!socket.writableEnded) socket.destroy();
  };
  socket.on('error', () => fail('DISCONNECTED'));
  socket.once('close', () => fail('DISCONNECTED'));
  socket.setTimeout(handlers.timeoutMs, () => {
    if (closed) socket.destroy();
    else fail('TIMEOUT');
  });
  const peer = {
    socket,
    send(bytes, opcode = 1) {
      return new Promise((resolve, reject) => {
        socket.write(encodeFrame(bytes, { mask: client, opcode }),
          err => err ? reject(err) : resolve());
      });
    },
    close(category) {
      closed = true;
      if (socket.destroyed || socket.writableEnded) return;
      const bytes = Buffer.concat([Buffer.from([3, 240]), Buffer.from(category)]);
      socket.end(encodeFrame(bytes, { mask: client, opcode: 8 }));
    },
    destroy() {
      closed = true;
      socket.destroy();
    },
  };
  handlers.onOpen?.(peer);
  readFrames(socket, head, peer, client, { ...handlers, onFailure: fail })
    .catch(() => fail('DISCONNECTED'));
  return peer;
}

// 仅模拟握手层使用协议必需字段。两端各自协商，不复制元数据，不启用扩展。
export function acceptWebSocket(request, socket, head, handlers) {
  const key = request.headers['sec-websocket-key'];
  if (request.method !== 'GET' || request.url !== '/v1/responses' ||
      request.headers.upgrade?.toLowerCase() !== 'websocket' ||
      request.headers['sec-websocket-version'] !== '13' ||
      request.headers['sec-websocket-extensions'] !== undefined ||
      typeof key !== 'string' || !/^[a-zA-Z0-9+/]{22}==$/.test(key)) {
    rejectUpgrade(socket);
    handlers.onFailure('PROTOCOL');
    return;
  }
  socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\n' +
    'Upgrade: websocket\r\nSec-WebSocket-Accept: ' + acceptValue(key) + '\r\n\r\n');
  return attachSocket(socket, head, false, handlers);
}

export function connectWebSocket(port, handlers) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('模拟端口无效');
  const key = randomBytes(16).toString('base64');
  const request = connect({
    host: '127.0.0.1', port, path: '/v1/responses', agent: false,
    headers: {
      Connection: 'Upgrade', Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key,
    },
  });
  let peer;
  let closed = false;
  const fail = category => {
    if (closed) return;
    closed = true;
    request.destroy();
    handlers.onFailure(category);
  };
  request.once('upgrade', (response, socket, head) => {
    if (closed || response.statusCode !== 101 || response.headers.upgrade?.toLowerCase() !== 'websocket' ||
        response.headers['sec-websocket-accept'] !== acceptValue(key) ||
        response.headers['sec-websocket-extensions'] !== undefined ||
        response.headers['sec-websocket-protocol'] !== undefined) {
      socket.destroy();
      return fail('PROTOCOL');
    }
    peer = attachSocket(socket, head, true, { ...handlers, onFailure: fail });
  });
  request.on('response', response => {
    fail(failure(response.statusCode));
    response.destroy();
  });
  request.on('error', () => fail('DISCONNECTED'));
  request.setTimeout(handlers.timeoutMs, () => fail('TIMEOUT'));
  request.end();
  return {
    destroy() {
      closed = true;
      peer?.destroy();
      request.destroy();
    },
  };
}

export function serveWebSocket(request, socket, head, { lane, upstreamPort, maxBytes, timeoutMs }) {
  let local;
  let remote;
  let connection;
  let sent = false;
  const session = lane.attach('websocket', category => {
    connection?.destroy();
    local?.close(category);
  });
  if (!session) return rejectUpgrade(socket);
  const transport = { maxBytes, timeoutMs, onFailure: session.fail };

  async function receive(bytes) {
    if (!session.current() || !sent) return session.fail('PROTOCOL');
    try {
      const event = projectEvent(bytes);
      if (event.error) return session.fail(event.error);
      if (event.receipt && !await session.confirm(event)) return;
      if (!session.current()) return;
      await local.send(bytes);
      if (event.receipt) {
        sent = false;
        session.finish();
      }
    } catch {
      session.fail('PROTOCOL');
    }
  }

  function sendApproved(bytes) {
    if (!session.current() || socket.destroyed || socket.readableEnded) return;
    sent = true;
    remote.send(bytes).catch(() => session.fail('DISCONNECTED'));
  }

  async function inspect(bytes) {
    const approved = await session.inspect(bytes);
    if (!approved || !session.current() || socket.destroyed) return;
    if (remote) return sendApproved(approved);
    // 握手回调只返回连接；首条应用数据不保存在长连接的回调中。
    const opened = Promise.withResolvers();
    connection = connectWebSocket(upstreamPort, {
      ...transport,
      onOpen: opened.resolve,
      onFailure(category) {
        opened.resolve(null);
        session.fail(category);
      },
      onStart: () => {
        if (sent) return true;
        session.fail('PROTOCOL');
        return false;
      },
      onText: receive,
    });
    remote = await opened.promise;
    if (remote) sendApproved(approved);
  }

  local = acceptWebSocket(request, socket, head, {
    ...transport, onStart: session.begin,
    onText(bytes) {
      // 判定期间继续处理控制帧和检测并发，新应用帧不能被静默排队到下一轮。
      inspect(bytes).catch(() => session.fail('TRANSPORT'));
    },
  });
}
