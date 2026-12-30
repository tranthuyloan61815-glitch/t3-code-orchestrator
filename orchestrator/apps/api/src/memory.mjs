import { digest, entityTag, natural, nonempty, requireThat } from './protocol.mjs'

const empty = () => ({ revision: 0, entries: new Map() })
const initial = () => ({
  blueprints: empty(), templates: empty(), presets: empty(), cycles: empty(), receipts: new Map(),
})

export function save(collection, id, entry) {
  collection.entries.set(id, entry)
  collection.revision += 1
}

export function lookup(collection, id) {
  const value = collection.entries.get(id)
  requireThat(value !== undefined, 'state_conflict')
  return value
}

export function createMemoryStore() {
  const projects = new Map()
  const queues = new Map()

  // 读者持有已提交的不可变读点；异步校验期间在草本上写，异常直接丢弃草本。
  function read(projectId) {
    return projects.get(projectId) ?? initial()
  }

  async function write(projectId, apply) {
    const before = queues.get(projectId) ?? Promise.resolve()
    const pending = before.then(async () => {
      const draft = structuredClone(read(projectId))
      const result = await apply(draft)
      projects.set(projectId, draft)
      return result
    })
    const done = pending.then(() => {}, () => {})
    queues.set(projectId, done)
    try { return await pending } finally {
      if (queues.get(projectId) === done) queues.delete(projectId)
    }
  }

  // 仅接受可信运行端注入的项目可见快照，不能从 HTTP 创建审批或伪造事故。
  function recordSnapshot(projectId, snapshot) {
    const next = structuredClone(snapshot)
    return write(projectId, ({ cycles }) => {
      requireThat(nonempty(projectId) && nonempty(next.cycleId) && natural(next.revision)
        && natural(next.fence) && natural(next.seq))
      const existing = cycles.entries.get(next.cycleId)
      if (existing) {
        const previous = existing.snapshot
        requireThat(next.revision > previous.revision && next.seq >= previous.seq && next.fence >= previous.fence
          && next.mode === previous.mode && next.baseRevision === previous.baseRevision
          && next.blueprint.id === previous.blueprint.id && next.blueprint.revision === previous.blueprint.revision
          && (!previous.incidentId || previous.incidentId === next.incidentId), 'state_conflict')
      }
      save(cycles, next.cycleId, { ...existing, snapshot: next })
    })
  }

  return { read, write, recordSnapshot }
}

export function result(scope, revision, body, status = 200, id = scope.params.id ?? null) {
  return { status, headers: { ETag: entityTag(scope.projectId, scope.collection, id, revision) }, body }
}

export function list(scope, catalog, matches, project) {
  const { cursor, limit = 50, ...filters } = scope.query
  const { revision: collectionRevision, entries } = catalog
  const encode = offset => offset + '.' + digest([
    scope.projectId, scope.collection, collectionRevision, filters, offset,
  ])
  const start = cursor ? Number(cursor.split('.')[0]) : 0
  requireThat(!cursor || (natural(start) && start > 0 && encode(start) === cursor), 'stale_version')
  const rows = [...entries.values()].filter(row => matches(row, filters))
  const items = rows.slice(start, start + limit).map(project)
  const next = start + items.length
  return result(scope, collectionRevision, {
    items, nextCursor: next < rows.length ? encode(next) : null, collectionRevision,
  })
}

export function verifyVersion(scope, project) {
  const { collection, params, body, projectId, ifMatch } = scope
  const catalog = project[collection]
  const entry = params.id ? lookup(catalog, params.id) : null
  const revision = entry ? (entry.snapshot ?? entry).revision : catalog.revision
  requireThat(body.expectedRevision === revision &&
    ifMatch === entityTag(projectId, collection, params.id ?? null, revision), 'stale_version')
}
