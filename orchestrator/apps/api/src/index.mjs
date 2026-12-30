import { createServer } from 'node:http'
import { once } from 'node:events'
import { catalogOperation } from './catalog.mjs'
import { cycleOperation } from './cycles.mjs'
import { verifyVersion } from './memory.mjs'
import {
  digest, errorResponse, isRecord, natural, nonempty, requireThat, resolve, validateRequest,
} from './protocol.mjs'

export { createMemoryStore } from './memory.mjs'
export { API_ROUTES } from '../../../spec/api.ts'

function parse(bytes, maxBodyBytes) {
  requireThat(bytes.length <= maxBodyBytes)
  if (!bytes.length) return undefined
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    requireThat(false)
  }
}

async function readBody(request, maxBodyBytes) {
  const chunks = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > maxBodyBytes) {
      request.resume()
      requireThat(false)
    }
    chunks.push(chunk)
  }
  return parse(Buffer.concat(chunks), maxBodyBytes)
}

async function execute(scope, store) {
  const { projectId, method, resolvedPath, body, query, lastEventId } = scope
  const run = scope.collection === 'cycles' ? cycleOperation : catalogOperation
  if (!scope.command) {
    validateRequest(scope, body, lastEventId)
    const response = await run(scope, store.read(projectId))
    return scope.operation === 'events' ? response : structuredClone(response)
  }
  requireThat(isRecord(body) && nonempty(body.clientRequestId), 'invalid_structure', '/clientRequestId')
  // 期望版本已包含在完整请求体内。条件标签只用于新命令，重放不依赖当前资源是否仍在原版本。
  const content = digest({ method, resolvedPath, query, body })
  return store.write(projectId, async project => {
    const existing = project.receipts.get(body.clientRequestId)
    if (existing) {
      requireThat(existing.content === content, 'request_id_conflict')
      return structuredClone(existing.response)
    }
    validateRequest(scope, body, lastEventId)
    verifyVersion(scope, project)
    const response = await run(scope, project)
    project.receipts.set(body.clientRequestId, { content, response })
    return structuredClone(response)
  })
}

async function send(response, reply) {
  const stream = reply.headers?.['Content-Type'] === 'text/event-stream'
  response.writeHead(reply.status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...reply.headers,
  })
  if (!stream) return response.end(JSON.stringify(reply.body))
  response.flushHeaders()
  const iterator = reply.body[Symbol.asyncIterator]()
  const controller = new AbortController()
  const close = () => {
    controller.abort()
    iterator.return?.().catch(() => {})
  }
  response.once('close', close)
  try {
    while (!response.destroyed) {
      const item = await iterator.next()
      if (item.done || response.destroyed) break
      const frame = item.value
      const id = frame.event === 'event' ? 'id: ' + frame.id + '\n' : ''
      const data = JSON.stringify(frame.event === 'event' ? frame.data : frame)
      if (!response.write(id + 'event: ' + frame.event + '\ndata: ' + data + '\n\n')) {
        await once(response, 'drain', { signal: controller.signal })
      }
    }
    response.end()
  } catch {
    response.destroy()
  } finally {
    response.off('close', close)
  }
}

export function createApi({
  projectId, authorize, store, handlers = {}, events, maxBodyBytes = 1024 * 1024, now = Date.now,
}) {
  if (!nonempty(projectId) || typeof authorize !== 'function' || !store
    || !natural(maxBodyBytes) || maxBodyBytes === 0) throw new TypeError('请提供项目、授权检查、存储和有效大小限制。')

  async function handle({ method, path, ifMatch, lastEventId }, loadBody) {
    try {
      const matched = resolve(method, path)
      const { permission, route, params } = matched
      let allowed = false
      try { allowed = await authorize({ projectId, permission, route, params: { ...params } }) } catch {}
      requireThat(allowed === true, 'forbidden')
      const body = await loadBody()
      if (body !== undefined) requireThat(isRecord(body))
      return await execute({
        ...matched, body, projectId, ifMatch, lastEventId, handlers, events, now,
      }, store)
    } catch (error) {
      return errorResponse(error)
    }
  }

  function dispatch(input) {
    return handle(input, () => input.body === undefined ? undefined
      : parse(Buffer.from(JSON.stringify(input.body)), maxBodyBytes))
  }

  async function listen() {
    // 只在本机动态端口接入合成流量，只提取路由所需的协议字段。
    const server = createServer(async (request, response) => {
      const address = '127.0.0.1:' + request.socket.localPort
      try {
        const origin = request.headers.origin
        requireThat(request.socket.remoteAddress === '127.0.0.1' && request.headers.host === address
          && (origin === undefined || origin === 'http://' + address), 'forbidden')
        const reply = await handle({
          method: request.method, path: request.url, ifMatch: request.headers['if-match'],
          lastEventId: request.headers['last-event-id'],
        }, () => readBody(request, maxBodyBytes))
        if (!request.readableEnded) request.resume()
        await send(response, reply)
      } catch (error) {
        request.resume()
        if (response.headersSent) response.destroy()
        else await send(response, errorResponse(error))
      }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    return {
      origin: 'http://127.0.0.1:' + server.address().port,
      close: () => new Promise((resolveClose, reject) => {
        server.close(error => error ? reject(error) : resolveClose())
        server.closeAllConnections()
      }),
    }
  }

  return { dispatch, listen }
}
