import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { join, resolve as absolute } from 'node:path'
import { SCOPE_OCCUPYING_STATUSES, SCOPE_PREFLIGHT_LIMITS as limits } from '../../../spec/scope.ts'

const messages = {
  'invalid-path': '路径必须是无歧义的相对路径',
  'device-name': '路径含保留设备名',
  'reparse-point': '路径经过链接或重解析点',
  'unknown-identity': '无法核实实体或父目录身份',
  'identity-changed': '实体或父目录身份已变化',
  'same-path': '两个所有者声明了同一路径',
  ancestor: '本路径是对方路径的父级',
  descendant: '本路径是对方路径的子级',
  alias: '实体存在硬链接或其他路径别名',
  'read-write': '读写重叠缺少匹配的只读快照或先后关系',
  occupied: '历史记录仍占用该范围',
  'unverified-baseline': '无法核实基线',
  'unverified-ownership': '无法核实所有者或隔离来源',
  'unverified-exclusion': '无法核实执行互斥',
  'out-of-scope': '写入超出授权范围',
  'duplicate-task': '历史已有相同任务',
  'similar-task': '任务与历史题目过于相似',
  'similarity-unverified': '缺少可验证的题目或近似度证据',
  'limit-exceeded': '输入超出范围预检上限',
}

const conflict = (code, ownerId, fields) => ({ code, message: messages[code], ownerId, ...fields })
const present = value => typeof value === 'string' && value.trim().length > 0
const device = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com\d|lpt\d)$/u

function parse(ownerId, raw, grant = true) {
  const invalid = () => conflict('invalid-path', ownerId)
  if (typeof raw !== 'string' || !raw) return invalid()
  if (raw.length > 512) return conflict('limit-exceeded', ownerId)
  const key = raw.normalize('NFKC').replaceAll('\\', '/').toLowerCase()
  const directory = key.endsWith('/')
  if (directory && !grant) return invalid()
  const path = directory ? key.slice(0, -1) : key
  const segments = path.split('/')
  if (segments.length > 128 || path.length > 512) return conflict('limit-exceeded', ownerId)
  for (const part of segments) {
    if (!part || part.trim() !== part || part.endsWith('.') || /[\p{C}:*?"<>|~\[\]{}]/u.test(part)) return invalid()
    if (device.test(part.split('.', 1)[0].trimEnd())) return conflict('device-name', ownerId)
  }
  const original = raw.replace(/[\\＼／]/gu, '/').replace(/\/$/u, '').split('/')
  if (original.length !== segments.length) return invalid()
  return { ownerId, path, segments, directory, original }
}

// 根由调用方指定。只取逐段元数据；不能把权限错误或失效的中间目录视作新文件。
function localInspector(root) {
  if (!present(root)) throw new TypeError('请指定受信工作根或提供实体检查函数')
  const base = absolute(root)
  async function metadata(path) {
    let stat
    try {
      stat = await lstat(join(base, path), { bigint: true })
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
    if (stat.isSymbolicLink()) return { kind: 'reparse-point' }
    if ((!stat.isDirectory() && !stat.isFile()) || stat.ino <= 0n) return undefined
    return {
      kind: stat.isDirectory() ? 'directory' : 'file',
      id: String(stat.dev) + ':' + String(stat.ino),
      links: Number(stat.nlink),
    }
  }
  // 文件系统未必做 NFKC。原名确实存在时，不能用另一个规范名称的元数据替它作证。
  return async (path, original) => {
    const current = await metadata(path)
    if (path === original || current?.kind === 'reparse-point') return current
    const actual = await metadata(original)
    if (actual === null || actual?.id && actual.id === current?.id) return current
    if (actual?.kind === 'reparse-point') return actual
    if (actual?.id && current?.id) return { kind: 'alias' }
    return undefined
  }
}

async function identify(inspect, entry) {
  const { ownerId, path, segments, directory } = entry
  const fail = code => conflict(code, ownerId, { path })
  const parentIds = []
  let prefix = ''
  let original = ''
  for (let depth = 0; depth <= segments.length; depth++) {
    const leaf = depth === segments.length
    let entity
    try {
      entity = await inspect(prefix, original)
    } catch {
      return fail('unknown-identity')
    }
    if (entity?.kind === 'reparse-point' || entity?.reparse === true) return fail('reparse-point')
    if (entity?.kind === 'alias') return fail('alias')
    if (entity === null && leaf) return { path, segments, parentIds, fileId: null }
    if (!present(entity?.id) || !['directory', 'file'].includes(entity.kind)) return fail('unknown-identity')
    if (parentIds.includes(entity.id)) return fail('alias')
    if (entity.kind === 'file') {
      if (!leaf || directory || !Number.isSafeInteger(entity.links) || entity.links < 1) return fail('unknown-identity')
    }
    if (leaf) {
      return { path, segments, parentIds, fileId: entity.id, linked: entity.kind === 'file' && entity.links > 1 }
    }
    parentIds.push(entity.id)
    prefix = prefix ? prefix + '/' + segments[depth] : segments[depth]
    original = original ? original + '/' + entry.original[depth] : entry.original[depth]
  }
}

function projection({ path, segments, parentIds, fileId }) {
  return Object.freeze({ path, segments: Object.freeze(segments), parentIds: Object.freeze(parentIds), fileId })
}

const equalList = (a, b) => Array.isArray(a) && a.length === b.length && b.every((value, i) => a[i] === value)

// 每个节点只保存恰好结束于该段的声明，查询只走祖先链和命中的子树。
class PathIndex {
  children = new Map()
  entries = [];

  *overlaps(segments) {
    let node = this
    for (const segment of segments) {
      for (const entry of node.entries) yield [entry, 'descendant']
      node = node.children.get(segment)
      if (!node) return
    }
    for (const entry of node.entries) yield [entry, 'same-path']
    for (const child of node.children.values()) yield* child.descendants()
  }

  *descendants() {
    for (const entry of this.entries) yield [entry, 'ancestor']
    for (const child of this.children.values()) yield* child.descendants()
  }

  add(entry) {
    let node = this
    for (const segment of entry.segments) {
      if (!node.children.has(segment)) node.children.set(segment, new PathIndex())
      node = node.children.get(segment)
    }
    node.entries.push(entry)
  }
}

function readAllowed(reader, writer, evidence, baselineId) {
  return evidence.some(proof => {
    if (proof?.kind === 'snapshot') {
      return proof.readerId === reader.ownerId && present(proof.baselineId) &&
        (baselineId === undefined || proof.baselineId === baselineId)
    }
    // 历史投影没有真实所有者，不能根据下标推断执行顺序。
    return writer.historyIndex === undefined && proof?.kind === 'ordered' &&
      ((proof.beforeId === reader.ownerId && proof.afterId === writer.ownerId) ||
       (proof.afterId === reader.ownerId && proof.beforeId === writer.ownerId))
  })
}

function compare(a, b, relation, evidence, baselineId) {
  if (a.read && b.read) return
  if (b.historyIndex === undefined && a.ownerId === b.ownerId) return
  const fields = { path: a.path, otherPath: b.path }
  if (b.historyIndex !== undefined) fields.historyIndex = b.historyIndex
  else fields.otherOwnerId = b.ownerId
  if (a.read || b.read) {
    if (readAllowed(a.read ? a : b, a.read ? b : a, evidence, baselineId)) return
    return conflict('read-write', a.ownerId, fields)
  }
  return conflict(b.historyIndex === undefined ? relation : 'occupied', a.ownerId, fields)
}

function declarations(owners, conflicts) {
  const entries = []
  const seen = new Map()
  for (const owner of owners) {
    const id = owner?.id
    if (!present(id) || !['shared', 'worktree'].includes(owner.isolation) ||
        !Array.isArray(owner.readScope) || !Array.isArray(owner.writeScope)) {
      conflicts.push(conflict('unverified-ownership', id ?? ''))
      continue
    }
    if (owner.readScope.length > limits.scopeEntries || owner.writeScope.length > limits.scopeEntries) {
      conflicts.push(conflict('limit-exceeded', id))
      continue
    }
    const previous = seen.get(id)
    if (previous) {
      if (previous.isolation !== owner.isolation || !equalList(previous.readScope, owner.readScope) ||
          !equalList(previous.writeScope, owner.writeScope)) conflicts.push(conflict('unverified-ownership', id))
      continue
    }
    seen.set(id, owner)
    for (const read of [false, true]) {
      for (const raw of read ? owner.readScope : owner.writeScope) {
        const entry = parse(id, raw)
        if (entry.code) conflicts.push(entry)
        else entries.push({ ...entry, read })
      }
    }
  }
  return entries
}

// 先查规范路径，再查实体。即使路径在不同工作树中也不能绕过第一步。
async function evaluate(inspect, owners, evidence, baselineId, occupied = []) {
  const conflicts = []
  const entries = declarations(owners, conflicts)
  const all = new PathIndex()
  const candidate = new PathIndex()
  for (const entry of entries.toReversed()) {
    for (const [other, relation] of all.overlaps(entry.segments)) {
      const issue = compare(entry, other, relation, evidence, baselineId)
      if (issue) conflicts.push(issue)
    }
    all.add(entry)
    if (entry.ownerId === owners[0].id) candidate.add(entry)
  }
  for (const prior of occupied) {
    for (const [entry] of candidate.overlaps(prior.segments)) {
      const issue = compare(entry, prior, 'occupied', evidence, baselineId)
      if (issue) conflicts.push(issue)
    }
  }
  if (conflicts.length) return { conflicts }

  const namesById = new Map()
  const idsByName = new Map()
  const writeScope = []
  const linked = new Set()
  for (const group of [entries, occupied]) {
    for (const entry of group) {
      const current = await identify(inspect, entry)
      if (current.code) {
        conflicts.push(entry.historyIndex === undefined ? current : { ...current, historyIndex: entry.historyIndex })
        continue
      }
      if (current.linked) linked.add(entry)
      // 同名换实体与同实体异名是两个方向的检查。新文件没有末段身份，仍须比对各级父目录。
      const aliases = new Set()
      let prefix = ''
      for (const [depth, id] of [...current.parentIds, current.fileId].entries()) {
        if (depth) prefix += (depth === 1 ? '' : '/') + current.segments[depth - 1]
        if (idsByName.has(prefix) && idsByName.get(prefix) !== id) {
          conflicts.push(conflict('identity-changed', entry.ownerId, { path: entry.path }))
          break
        }
        if (group === entries) idsByName.set(prefix, id)
        if (id === null) continue
        const names = namesById.get(id) ?? new Map()
        for (const [name, matches] of names) {
          if (name !== prefix) for (const other of matches) aliases.add(other)
        }
        if (group === entries) {
          if (!names.has(prefix)) names.set(prefix, [])
          names.get(prefix).push(entry)
          namesById.set(id, names)
        }
      }
      for (const other of aliases) {
        if (group === occupied && other.ownerId !== owners[0].id) continue
        const issue = compare(other, entry, 'alias', evidence, baselineId)
        if (issue) {
          conflicts.push(issue)
          linked.delete(other)
          linked.delete(entry)
        }
      }
      if (group === entries && !entry.read && entry.ownerId === owners[0].id) writeScope.push(projection(current))
    }
  }
  // 即便另一端未声明，也不能放行指向未知范围的硬链接。
  for (const entry of linked) {
    const fields = { path: entry.path }
    if (entry.historyIndex !== undefined) fields.historyIndex = entry.historyIndex
    conflicts.push(conflict('alias', entry.ownerId, fields))
  }
  return { conflicts, writeScope }
}

// 与旧派发接口保持相同的规范化、摘要和字符二元组口径。输入仅限已核准的提示投影。
function taskText(prompt) {
  return prompt.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
}

function substantial(prompt, text) {
  const short = /只(?:需|要)?(?:查|看|解释|回答|改一行|修正错别字)|不用(?:改代码|测试|工具)|无需(?:测试|修改)|仅(?:查询|解释|回复)|\b(?:typo|just explain|no tests?)\b/i
  const edit = /修复|实现|重构|修改|改造|开发|新增|迁移|优化|\b(?:fix|implement|refactor|migrate|build)\b/i
  const verify = /测试|验证|回归|断言|复验|补测|\b(?:test[s]?|verify|regression)\b/i
  return text.length >= 24 && !short.test(prompt) && edit.test(prompt) && verify.test(prompt)
}

const digest = text => createHash('sha256').update(text).digest('hex')

function pairs(text) {
  const chars = Array.from(text)
  return new Set(chars.slice(1).map((ch, i) => chars[i] + ch))
}

function similarity(a, b) {
  let common = 0
  for (const pair of b) if (a.has(pair)) common++
  return common / (a.size + b.size - common || 1)
}

function checkHistory({ history, candidate, similarityEvidence }, text, taskHash, conflicts) {
  const occupied = []
  const grams = pairs(text)
  for (const [historyIndex, item] of history.entries()) {
    const fail = (code, fields) => conflicts.push(conflict(code, candidate.id, { historyIndex, ...fields }))
    const active = SCOPE_OCCUPYING_STATUSES.includes(item?.status)
    if (!active && !['closed', 'handed_off'].includes(item?.status)) {
      fail('unverified-exclusion')
      continue
    }
    if (!Array.isArray(item.scope) || !item.scope.length) {
      fail('invalid-path')
      continue
    }
    if (item.scope.length > limits.scopeEntries || item.prompt?.length > limits.promptCharacters) {
      fail('limit-exceeded')
      continue
    }
    if (Object.hasOwn(item, 'taskHash') === Object.hasOwn(item, 'prompt') ||
        Object.keys(item).some(key => !['status', 'scope', 'taskHash', 'prompt'].includes(key))) {
      fail('similarity-unverified')
      continue
    }
    if (Object.hasOwn(item, 'prompt')) {
      const prior = typeof item.prompt === 'string' && taskText(item.prompt)
      if (!prior) fail('similarity-unverified')
      else if (digest(prior) === taskHash) fail('duplicate-task')
      else {
        const score = similarity(grams, pairs(prior))
        if (score >= limits.similarityThreshold) fail('similar-task', { similarity: score })
      }
    } else if (item.taskHash === taskHash) fail('duplicate-task')
    else if (typeof item.taskHash !== 'string' || !/^[a-f0-9]{64}$/.test(item.taskHash) ||
             !['manual-review', 'trusted-index'].includes(similarityEvidence)) fail('similarity-unverified')

    for (const raw of item.scope) {
      const entry = parse(candidate.id, raw)
      if (entry.code) fail(entry.code)
      else if (active) occupied.push({ ...entry, historyIndex, read: false })
    }
  }
  return occupied
}

function isolationVerified(owner, proof) {
  if (!proof || proof.isolation !== owner.isolation) return false
  if (owner.isolation === 'shared') return present(owner.id) && proof.processOwnerId === owner.id
  return owner.isolation === 'worktree' && present(proof.parentCommit)
}

const block = conflicts => ({ decision: 'BLOCK', conflicts })

// 每个实例对应一个工作根。预检不写历史；占位与更新历史由调用方在同一把短锁内完成。
export function createScope({ root, inspect: injected, baselineId: trustedBaseline } = {}) {
  const inspect = injected ? path => injected(path) : localInspector(root)
  const verified = id => present(id) && (trustedBaseline === undefined || trustedBaseline === id)

  async function resolve(ownerId, path) {
    const entry = parse(ownerId, path)
    if (entry.code) return entry
    const current = await identify(inspect, entry)
    if (current.code) return current
    if (current.linked) return conflict('alias', ownerId, { path: current.path })
    return projection(current)
  }

  async function checkOwners(owners, evidence) {
    return (await evaluate(inspect, owners, evidence, trustedBaseline)).conflicts
  }

  async function preflight(input) {
    const { candidate, prompt, history, readEvidence, potentialOwners, baselineId } = input
    const id = candidate.id
    const conflicts = []
    const fail = code => conflicts.push(conflict(code, id))
    if (!Array.isArray(history) || !Array.isArray(potentialOwners) || input.exclusionVerified !== true) {
      fail('unverified-exclusion')
    }
    if (!isolationVerified(candidate, input.isolationEvidence)) fail('unverified-ownership')
    if ((input.parallel !== false || baselineId !== null || trustedBaseline !== undefined) && !verified(baselineId)) {
      fail('unverified-baseline')
    }
    if (!Array.isArray(candidate.writeScope) || !candidate.writeScope.length) fail('invalid-path')
    if (!Array.isArray(readEvidence)) fail('read-write')
    if (typeof prompt !== 'string') fail('similarity-unverified')
    if (history?.length > limits.historyEntries || prompt?.length > limits.promptCharacters ||
        candidate.writeScope?.length > limits.scopeEntries) fail('limit-exceeded')
    if (conflicts.length) return block(conflicts)
    const text = taskText(prompt)
    if (!text) return block([conflict('similarity-unverified', id)])
    const taskHash = digest(text)
    const occupied = checkHistory(input, text, taskHash, conflicts)
    if (conflicts.length) return block(conflicts)
    const result = await evaluate(inspect, [candidate, ...potentialOwners], readEvidence, baselineId, occupied)
    if (result.conflicts.length) return block(result.conflicts)
    if (!substantial(prompt, text)) return { decision: 'KEEP_NEON', reason: '任务过短或缺少实施和验证目标' }
    return { decision: 'PASS', taskHash, writeScope: result.writeScope }
  }

  async function recheckOnOpen(ownerId, expected) {
    const current = await resolve(ownerId, expected.path)
    if (current.code) return [current]
    // 新文件须在独占创建前复核，第三方抢先创建同名文件也算身份变化。
    if (current.path !== expected.path || !equalList(expected.segments, current.segments) ||
        !equalList(expected.parentIds, current.parentIds) || current.fileId !== expected.fileId) {
      return [conflict('identity-changed', ownerId, { path: current.path })]
    }
    return []
  }

  async function audit(owner, baselineId, changes) {
    if (!verified(baselineId)) return [conflict('unverified-baseline', owner.id)]
    const conflicts = []
    const grants = new PathIndex()
    for (const entry of declarations([owner], conflicts)) if (!entry.read) grants.add(entry)

    async function check(raw) {
      const entry = parse(owner.id, raw, false)
      if (entry.code) {
        conflicts.push(entry)
        return
      }
      for (const [grant, relation] of grants.overlaps(entry.segments)) {
        if (grant.directory ? relation === 'descendant' : relation === 'same-path') {
          const current = await resolve(owner.id, raw)
          if (current.code) conflicts.push(current)
          return entry.path
        }
      }
      conflicts.push(conflict('out-of-scope', owner.id, { path: entry.path }))
    }

    // 必须逐事件核验；结果相抵的写入也不能被净差异覆盖。
    for (const change of changes) {
      if (change?.kind === 'moved') {
        const from = await check(change.from)
        const to = await check(change.to)
        if (from && to && (from === to || to.startsWith(from + '/') || from.startsWith(to + '/'))) {
          conflicts.push(conflict('invalid-path', owner.id, { path: from, otherPath: to }))
        }
      } else if (['added', 'modified', 'deleted', 'staged', 'untracked', 'write'].includes(change?.kind)) {
        await check(change.path)
      } else conflicts.push(conflict('invalid-path', owner.id))
    }
    return conflicts
  }

  return Object.freeze({ resolve, checkOwners, preflight, recheckOnOpen, audit })
}
