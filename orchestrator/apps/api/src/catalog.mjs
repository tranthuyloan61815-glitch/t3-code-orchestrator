import { randomUUID } from 'node:crypto'
import { digest, isRecord, natural, nonempty, requireThat, select, strings } from './protocol.mjs'
import { list, lookup, result, save } from './memory.mjs'

// 端口只接收当前项目和业务参数。返回空值表示未通过当前内容的复验。
export async function invoke(scope, name, args) {
  const handler = scope.handlers[name]
  requireThat(typeof handler === 'function', 'state_conflict')
  const value = await handler(structuredClone({ projectId: scope.projectId, ...args }))
  requireThat(value != null && value !== false, 'invalid_semantics')
  return structuredClone(value)
}

async function inspect(scope, blueprint) {
  requireThat(isRecord(blueprint), 'invalid_structure', '/blueprint')
  const info = await invoke(scope, 'inspectBlueprint', { blueprint, operation: scope.operation })
  requireThat(nonempty(info.name) && strings(info.tags) && natural(info.laneCount) && natural(info.scopeCount),
    'invalid_semantics', '/blueprint')
  return info
}

const hasTags = (row, tags) => !tags || tags.every(tag => row.tags?.includes(tag))

function matchesBlueprint({ state, info }, filter) {
  return hasTags(info, filter.tags) && (!filter.state || filter.state === state)
    && (!filter.role || info.roles?.includes(filter.role))
    && (!filter.model || info.models?.includes(filter.model))
    && (filter.parallelism === undefined || info.parallelism === filter.parallelism)
    && (!filter.risk || info.risk === filter.risk)
}

export function versionAt(project, id, revision) {
  const record = lookup(project.blueprints, id)
  return lookup({ entries: record.versions }, revision ?? record.revision)
}

async function update(scope, project) {
  const { body, operation, params } = scope
  const previous = params.id && lookup(project.blueprints, params.id)
  requireThat(previous?.state !== 'archived', 'state_conflict')
  const id = params.id ?? randomUUID()
  const revision = (previous?.revision ?? 0) + 1
  const versions = previous?.versions ?? new Map()
  const blueprint = body.blueprint ?? versions.get(previous.revision).blueprint
  const response = { id, revision }
  let state = 'draft'
  if (operation === 'publish') {
    requireThat(previous.state === 'draft' && body.draftRevision === previous.revision, 'state_conflict')
    state = 'published'
    response.frozen = true
    response.digest = digest(blueprint)
  } else if (operation === 'archive') {
    state = 'archived'
    response.archived = true
  }
  const info = state === 'archived' ? previous.info : await inspect(scope, blueprint)
  versions.set(revision, { id, revision, blueprint, state })
  save(project.blueprints, id, { id, revision, state, info, versions })
  return result(scope, revision, response, previous ? 200 : 201, id)
}

function differences(before, after, pointer = '', changes = []) {
  if (before === after) return changes
  if (isRecord(before) && isRecord(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)])
    for (const key of keys) {
      const path = pointer + '/' + key.replaceAll('~', '~0').replaceAll('/', '~1')
      if (!Object.hasOwn(before, key)) changes.push({ pointer: path, change: 'add' })
      else if (!Object.hasOwn(after, key)) changes.push({ pointer: path, change: 'remove' })
      else differences(before[key], after[key], path, changes)
    }
  } else if (digest(before) !== digest(after)) {
    changes.push({ pointer, change: 'replace' })
  }
  return changes
}

async function preview(scope, project) {
  const { format, input, compareTo } = scope.body
  let blueprint
  if (format === 'json' && !scope.handlers.decode) {
    try { blueprint = JSON.parse(input) } catch { requireThat(false, 'invalid_structure', '/input') }
  } else {
    blueprint = await invoke(scope, 'decode', { format, input })
  }
  digest(blueprint)
  await inspect(scope, blueprint)
  const before = compareTo && versionAt(project, compareTo.id, compareTo.revision).blueprint
  return result(scope, project.blueprints.revision, {
    preview: blueprint, differences: before ? differences(before, blueprint) : [],
  })
}

async function catalogVersion(scope, project) {
  const { body, collection } = scope
  const resource = { id: randomUUID(), revision: 1 }
  let item
  if (collection === 'templates') {
    const document = body.blueprint
    const version = versionAt(project, document.id, document.revision)
    requireThat(digest(version.blueprint) === digest(document.blueprint), 'invalid_semantics', '/blueprint')
    await inspect(scope, document.blueprint)
    item = await invoke(scope, 'templateMetadata', { document, resource })
    requireThat(isRecord(item), 'invalid_semantics')
  } else {
    const { preset } = body
    const valid = await invoke(scope, 'validatePreset', { preset })
    requireThat(valid === true, 'invalid_semantics', '/preset')
    item = { ...preset, ...resource }
  }
  save(project[collection], resource.id, { item, content: body.blueprint ?? body.preset })
  return result(scope, resource.revision, { ...resource, immutable: true }, 201, resource.id)
}

export async function capabilities(scope) {
  const data = await invoke(scope, 'capabilities', { query: scope.query })
  const projection = select(data, [
    'revision', 'source', 'crossProvider', 'completionNotifications', 'routeEvidence', 'meteringEvidence', 'gaps',
  ])
  requireThat(natural(data.revision) && strings(data.gaps) && Array.isArray(data.targets), 'state_conflict')
  projection.targets = data.targets.map(target => select(target, ['providerInstanceId', 'model', 'options']))
  return projection
}

export async function catalogOperation(scope, project) {
  const { body, collection, operation, params, query } = scope
  switch (operation) {
    case 'blueprints':
      return list(scope, project.blueprints, matchesBlueprint, ({ id, revision, state, info }) => ({
        id, revision, state, ...select(info, ['name', 'tags', 'laneCount', 'scopeCount']),
      }))
    case 'createBlueprint':
    case 'updateBlueprint':
    case 'archive':
    case 'publish':
      return update(scope, project)
    case 'document':
    case 'export': {
      const { id, revision, blueprint } = versionAt(project, params.id, query.revision)
      if (operation === 'document') return result(scope, revision, { id, revision, blueprint })
      const { format } = query
      const content = format === 'json' && !scope.handlers.encode ? JSON.stringify(blueprint)
        : await invoke(scope, 'encode', { blueprint, format })
      requireThat(nonempty(content), 'invalid_semantics')
      return result(scope, revision, { format, content })
    }
    case 'import':
      return preview(scope, project)
    case 'draft': {
      const { candidate, permissionChanges } = await invoke(scope, 'draft', { body })
      await inspect(scope, candidate)
      requireThat(strings(permissionChanges), 'invalid_semantics')
      return result(scope, project.blueprints.revision, { candidate, permissionChanges })
    }
    case 'validate':
    case 'checkScopes': {
      const checked = await invoke(scope, 'check', { operation, body })
      const keys = ['issues', 'diagnostics', 'conflicts', 'capabilityGaps']
      requireThat(keys.every(key => Array.isArray(checked[key])), 'state_conflict')
      return result(scope, body.draftSeq, { draftSeq: body.draftSeq, ...select(checked, keys) })
    }
    case 'templates':
    case 'presets':
      return list(scope, project[collection], ({ item }, filters) =>
        hasTags(item, filters.tags) && (!filters.type || (item.type ?? item.role) === filters.type), row => row.item)
    case 'createTemplate':
    case 'createPreset':
      return catalogVersion(scope, project)
    case 'capabilities': {
      const visible = await capabilities(scope)
      return result(scope, visible.revision, visible)
    }
    default:
      requireThat(false)
  }
}
