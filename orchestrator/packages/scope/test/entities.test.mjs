import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createScope } from '../src/index.mjs'

const id = 'mock-placeholder'
const owner = (suffix, path) => ({ id: id + suffix, isolation: 'shared', readScope: [], writeScope: [path] })

async function fixture(t) {
  const root = await mkdtemp(join(import.meta.dirname, '.scope-'))
  t.after(async () => {
    assert.equal(dirname(root), import.meta.dirname)
    await rm(root, { recursive: true, force: true })
  })
  await mkdir(join(root, 'src'))
  await writeFile(join(root, 'src', 'one'), id)
  return { root, scope: createScope({ root }) }
}

test('拒绝歧义路径和保留设备名，非法输入不访问文件系统', async () => {
  let calls = 0
  const scope = createScope({ inspect: () => { calls++ } })
  for (const path of [
    '', '/', '..', 'a/./b', 'a//', 'a//b', 'a/．．/b', 'a/b.', 'a/b。/..', ' a', 'a/b ',
    'a/*', 'ａ/？', 'a/[ab]', 'a/{b,c}', 'a/b:c', 'C:folder', 'Ｃ：\\x', '\\\\host\\share',
    '\\root', '／root', 'a/\u0000b', 'a/\u200db', 'a/short~1',
  ]) assert.equal((await scope.resolve(id, path)).code, 'invalid-path', path)
  for (const path of ['NUL', 'x/ａｕｘ.txt', 'con .txt', 'x/Com¹.log', 'lpt0', 'PRN/x', 'conout$', 'clock$']) {
    assert.equal((await scope.resolve(id, path)).code, 'device-name', path)
  }
  assert.equal((await scope.resolve(id, 'a'.repeat(513))).code, 'limit-exceeded')
  assert.equal(calls, 0)
})

test('真实文件：规范化后按段绑定工作根、父级和实体，重开时检出被替换的文件', async t => {
  const { root, scope } = await fixture(t)
  const before = await scope.resolve(id, 'ＳＲＣ\\ＯＮＥ')
  assert.equal(before.path, 'src/one')
  assert.deepEqual(before.segments, ['src', 'one'])
  assert.equal(before.parentIds.length, 2)
  assert.ok(before.fileId)
  assert.deepEqual(await scope.recheckOnOpen(id, before), [])
  await rename(join(root, 'src', 'one'), join(root, 'src', 'old'))
  await writeFile(join(root, 'src', 'one'), id)
  assert.equal((await scope.recheckOnOpen(id, before))[0].code, 'identity-changed')
})

test('真实新文件：只允许缺少末段，父级换名重建和同名抢建均阻断', async t => {
  const { root, scope } = await fixture(t)
  const pending = await scope.resolve(id, 'src/new')
  assert.equal(pending.fileId, null)
  assert.deepEqual(await scope.recheckOnOpen(id, pending), [])
  assert.equal((await scope.resolve(id, 'missing/new')).code, 'unknown-identity')
  assert.equal((await scope.resolve(id, 'src/one/new')).code, 'unknown-identity')
  await rename(join(root, 'src'), join(root, 'old'))
  await mkdir(join(root, 'src'))
  assert.equal((await scope.recheckOnOpen(id, pending))[0].code, 'identity-changed')
  const retry = await scope.resolve(id, 'src/new')
  await writeFile(join(root, 'src', 'new'), id)
  assert.equal((await scope.recheckOnOpen(id, retry))[0].code, 'identity-changed')
})

test('真实硬链接：单端不放行，双端报告双方归属', async t => {
  const { root, scope } = await fixture(t)
  const before = await scope.resolve(id, 'src/one')
  await link(join(root, 'src', 'one'), join(root, 'two'))
  assert.equal((await scope.recheckOnOpen(id, before))[0].code, 'alias')
  const issues = await scope.checkOwners([owner('1', 'src/one'), owner('2', 'two')], [])
  assert.deepEqual(issues.map(c => [c.code, c.ownerId, c.path, c.otherOwnerId, c.otherPath]),
    [['alias', id + '1', 'src/one', id + '2', 'two']])
})

test('真实目录联接：末段和途中链接都拒绝', async t => {
  const { root, scope } = await fixture(t)
  await symlink(join(root, 'src'), join(root, 'ref'), 'junction')
  for (const path of ['ref', 'ref/one', 'ref/new']) {
    assert.equal((await scope.resolve(id, path)).code, 'reparse-point')
  }
})

test('磁盘上的原始名称若指向不同实体或联接，规范化不能掩盖它', async t => {
  const { root, scope } = await fixture(t)
  await symlink(join(root, 'src'), join(root, 'ｒｅｆ'), 'junction')
  await writeFile(join(root, 'src', 'ｏｎｅ'), id)
  assert.equal((await scope.resolve(id, 'ｒｅｆ/one')).code, 'reparse-point')
  assert.equal((await scope.resolve(id, 'src/ｏｎｅ')).code, 'alias')
  const issues = await scope.audit(owner('1', 'src/'), id, [{ kind: 'write', path: 'src/ｏｎｅ' }])
  assert.equal(issues[0]?.code, 'alias')
})

test('注入检查：未知结果、非链接重解析标记及元数据错误均停止，异常内容不外传', async () => {
  for (const [entity, code] of [
    [undefined, 'unknown-identity'], [{ kind: 'file', id }, 'unknown-identity'],
    [{ kind: 'file', id, links: 0 }, 'unknown-identity'],
    [{ kind: 'directory', id, reparse: true }, 'reparse-point'],
  ]) {
    const scope = createScope({ inspect: path => path ? entity : { kind: 'directory', id: id + '0' } })
    assert.equal((await scope.resolve(id, 'one')).code, code)
  }
  const scope = createScope({ inspect() { throw new Error(id + '9') } })
  const issue = await scope.resolve(id, 'one')
  assert.equal(issue.code, 'unknown-identity')
  assert.equal(JSON.stringify(issue).includes(id + '9'), false)
})
