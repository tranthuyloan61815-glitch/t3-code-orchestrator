import assert from 'node:assert/strict'
import test from 'node:test'
import { createScope } from '../src/index.mjs'

const id = 'mock-placeholder'
const baselineId = id + '-0'
const owner = (suffix, writeScope, readScope = []) => ({
  id: id + suffix, writeScope, readScope, isolation: 'shared',
})
const first = owner('1', ['src/'])
const second = { ...owner('2', ['src/item']), isolation: 'worktree' }
const reader = owner('3', [], ['src/item'])
const snapshot = { kind: 'snapshot', readerId: reader.id, baselineId }
const ordered = { kind: 'ordered', beforeId: first.id, afterId: reader.id }
const inspect = path => ({ kind: 'directory', id: id + ':' + path })
const scope = createScope({ inspect, baselineId })
const input = {
  candidate: first, potentialOwners: [], readEvidence: [], history: [],
  prompt: '实现工程目录范围的逐段检查并新增多个测试验证文件身份变化',
  isolationEvidence: { isolation: 'shared', processOwnerId: first.id },
  baselineId, parallel: true, exclusionVerified: true, similarityEvidence: 'approved-prompts',
}
const prior = { status: 'active', scope: ['src/item'], prompt: '核对元数据并记录结果' }
const run = changes => scope.preflight({ ...input, ...changes })

async function blocked(changes, code) {
  const result = await run(changes)
  assert.equal(result.decision, 'BLOCK')
  const issue = result.conflicts.find(item => item.code === code)
  assert.ok(issue, code)
  return issue
}

test('按完整段报告双方和父子方向，跨工作树也互斥，兄弟前缀互不占用', async () => {
  const owners = [first, second, owner('3', ['ＳＲＣ\\']), owner('4', ['src2/', 'other/src'])]
  const issues = await scope.checkOwners(owners, [])
  assert.deepEqual(issues.map(c => [c.ownerId, c.code, c.otherOwnerId].join(':')).sort(), [
    first.id + ':ancestor:' + second.id,
    first.id + ':same-path:' + reader.id,
    second.id + ':descendant:' + reader.id,
  ])
  const issue = await blocked({ potentialOwners: [first, second] }, 'ancestor')
  assert.deepEqual([issue.path, issue.otherPath], ['src', 'src/item'])
  await blocked({ potentialOwners: [owner('1', ['other'])] }, 'unverified-ownership')
  await blocked({ potentialOwners: [owner('2', ['other']), owner('3', ['other/sub'])] }, 'ancestor')
})

test('读读兼容，读写须匹配读者与基线或明确顺序，证据不豁免写写冲突', async () => {
  const another = owner('4', [], ['src'])
  assert.deepEqual(await scope.checkOwners([reader, another], []), [])
  for (const evidence of [snapshot, ordered, { ...ordered, beforeId: reader.id, afterId: first.id }]) {
    assert.deepEqual(await scope.checkOwners([first, reader], [evidence]), [])
  }
  for (const evidence of [[], [{ ...snapshot, baselineId: id }], [{ ...snapshot, readerId: another.id }],
    [{ ...ordered, afterId: another.id }]]) {
    await blocked({ potentialOwners: [reader], readEvidence: evidence }, 'read-write')
  }
  await blocked({ potentialOwners: [second], readEvidence: [{ ...ordered, afterId: second.id }] }, 'ancestor')
})

test('并行基线、共享进程、工作树来源、执行互斥分别验证', async () => {
  await blocked({ baselineId: null }, 'unverified-baseline')
  await blocked({ baselineId: id }, 'unverified-baseline')
  await blocked({ isolationEvidence: null }, 'unverified-ownership')
  await blocked({ isolationEvidence: { isolation: 'shared', processOwnerId: second.id } }, 'unverified-ownership')
  await blocked({ parallel: false, exclusionVerified: false }, 'unverified-exclusion')
  const worktree = { candidate: second, isolationEvidence: { isolation: 'worktree', parentCommit: '' } }
  await blocked(worktree, 'unverified-ownership')
  worktree.isolationEvidence.parentCommit = id
  assert.equal((await run(worktree)).decision, 'PASS')
  const serial = createScope({ inspect })
  assert.equal((await serial.preflight({ ...input, baselineId: null, parallel: false })).decision, 'PASS')
})

test('保留、活动和冻结记录占用范围，关闭与交接仅参与任务查重', async () => {
  for (const status of ['reserved', 'active', 'frozen']) {
    const issue = await blocked({ history: [{ ...prior, status }] }, 'occupied')
    assert.deepEqual([issue.path, issue.otherPath, issue.historyIndex], ['src', 'src/item', 0])
  }
  for (const status of ['closed', 'handed_off']) {
    assert.equal((await run({ history: [{ ...prior, status }] })).decision, 'PASS')
    const history = [{ ...prior, status, prompt: '！' + input.prompt + '。' }]
    await blocked({ history }, 'duplicate-task')
  }
})

test('短任务退回控制侧，任务指纹规范化，摘要历史还须有可信近似度证明', async () => {
  assert.equal((await run({ prompt: '仅解释' })).decision, 'KEEP_NEON')
  const pass = await run({ prompt: input.prompt + 'ＡＢ' })
  assert.equal(pass.decision, 'PASS')
  assert.match(pass.taskHash, /^[a-f0-9]{64}$/)
  assert.equal(pass.taskHash, (await run({ prompt: input.prompt + '-a b' })).taskHash)
  assert.deepEqual(pass.writeScope.map(path => path.path), ['src'])
  const history = [{ status: 'closed', scope: ['src'], taskHash: pass.taskHash }]
  await blocked({ history }, 'similarity-unverified')
  await blocked({ history, prompt: input.prompt + 'ab', similarityEvidence: 'manual-review' }, 'duplicate-task')
  for (const similarityEvidence of ['trusted-index', 'manual-review']) {
    assert.equal((await run({ history, similarityEvidence })).decision, 'PASS')
  }
  await blocked({ history: [{ ...prior, taskHash: pass.taskHash }] }, 'similarity-unverified')
})

test('二元组按集合计算，恰好达到 0.75 即阻断', async () => {
  const prompt = '实现测试'.repeat(6)
  const item = { ...prior, status: 'closed', prompt: '实现测试' }
  const issue = await blocked({ prompt, history: [item] }, 'similar-task')
  assert.equal(issue.similarity, 0.75)
  assert.equal((await run({ prompt, history: [{ ...item, prompt: '实现测' }] })).decision, 'PASS')
})

test('上限允许等号，超长正文、声明、历史及其单条投影不截断', async () => {
  const prompt = '实现测试'.repeat(4000)
  const paths = Array.from({ length: 100 }, (_, n) => 'src/' + n)
  const items = Array(5000).fill({ ...prior, status: 'closed' })
  const pass = await run({ prompt, candidate: owner('1', paths), history: items })
  assert.equal(pass.decision, 'PASS')
  assert.equal(pass.writeScope.length, 100)
  for (const changes of [
    { prompt: prompt + '测' }, { candidate: owner('1', [...paths, 'other']) },
    { history: [...items, prior] }, { history: [{ ...prior, scope: [...paths, 'other'] }] },
    { history: [{ ...prior, prompt: prompt + '测' }] },
  ]) await blocked(changes, 'limit-exceeded')
})

test('实体号相同的不同名称与冻结占位也冲突', async () => {
  const aliasScope = createScope({ inspect: path => path === 'other' ? inspect('src') : inspect(path) })
  const result = await aliasScope.preflight({ ...input, history: [{ ...prior, status: 'frozen', scope: ['other'] }] })
  assert.equal(result.decision, 'BLOCK')
  const [issue] = result.conflicts
  assert.deepEqual([issue.code, issue.historyIndex, issue.otherPath], ['occupied', 0, 'other'])
})

test('即使新文件不存在，也按父级身份识别别名和历史占位；同一真实路径的兄弟可并行', async () => {
  const local = createScope({ inspect: path => {
    if (path.includes('/')) return null
    return inspect(path === 'other' ? 'src' : path)
  } })
  const candidate = owner('1', ['src/new'])
  const alias = owner('2', ['other/new'])
  const sibling = owner('3', ['src/another'])
  const [issue] = await local.checkOwners([candidate, alias], [])
  assert.deepEqual([issue?.code, issue?.path, issue?.otherPath], ['alias', 'src/new', 'other/new'])
  assert.deepEqual(await local.checkOwners([candidate, sibling], []), [])
  const history = [{ ...prior, status: 'frozen', scope: ['other/'] }]
  const result = await local.preflight({ ...input, candidate, history })
  assert.equal(result.decision, 'BLOCK')
  assert.equal(result.conflicts[0].code, 'occupied')
})

test('同一次复核期间根目录身份不一致即阻断', async () => {
  let version = 0
  const local = createScope({ inspect: path => path ? null : inspect(String(version++)) })
  const issues = await local.checkOwners([owner('1', ['one']), owner('2', ['two'])], [])
  assert.equal(issues[0]?.code, 'identity-changed')
})

test('审计核对基线、移动两端和逐次写入，目录仅授权子项，文件仅授权自身', async () => {
  const grant = owner('1', ['src/', 'exact'])
  const events = ['added', 'modified', 'deleted', 'staged', 'untracked', 'write']
  const allowed = events.map(kind => ({ kind, path: 'src/item' }))
  allowed.push({ kind: 'moved', from: 'src/one', to: 'exact' })
  assert.deepEqual(await scope.audit(grant, baselineId, allowed), [])
  assert.equal((await scope.audit(grant, id, []))[0].code, 'unverified-baseline')
  const changes = [
    { kind: 'moved', from: 'src2/one', to: 'src/one' },
    { kind: 'moved', from: 'src/one', to: 'exact/sub' },
    { kind: 'moved', from: 'out/one', to: 'out/two' },
    { kind: 'write', path: 'other' }, { kind: 'write', path: 'other' },
    { kind: 'deleted', path: 'src' },
  ]
  const issues = await scope.audit(grant, baselineId, changes)
  assert.ok(issues.every(issue => issue.code === 'out-of-scope'))
  assert.deepEqual(issues.map(issue => issue.path), ['src2/one', 'exact/sub', 'out/one', 'out/two', 'other', 'other', 'src'])
  for (const kind of events) {
    assert.equal((await scope.audit(grant, baselineId, [{ kind, path: 'out' }]))[0].code, 'out-of-scope')
  }
})
