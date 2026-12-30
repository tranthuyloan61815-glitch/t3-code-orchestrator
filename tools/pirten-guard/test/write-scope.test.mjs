import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { auditWrites } from '../lib/write-scope.mjs';

const owner = 'unit';
const grants = [{ owner, scope: ['src/', 'note.md'] }];
const base = { baseline: ['src/a', 'src/b', 'note.md'], grants, events: [], changes: [] };
const run = patch => auditWrites({ ...base, ...patch });
const blocked = (patch, code) => assert.deepEqual(run(patch), { status: 'BLOCK_VIOLATION', reasons: [code] });

test('大小写、分隔符和兼容字符统一后核对四类事件与净变更', () => {
  const changes = [
    { op: 'modify', path: 'note.md' }, { op: 'move', path: 'src/a', to: 'src/c' },
    { op: 'delete', path: 'src/b' }, { op: 'add', path: 'src/sub/new' },
  ];
  const events = changes.map(item => ({ ...item, owner }));
  events[1].path = 'ＳＲＣ\\A';
  events[3].path = 'SRC/SUB/NEW';
  assert.equal(run({ events, changes }).status, 'PASS');
  const split = [...changes];
  split.splice(1, 1, { op: 'delete', path: 'src/a' }, { op: 'add', path: 'src/c' });
  assert.equal(run({ events, changes: split }).status, 'PASS');
  blocked({ events, changes: changes.slice(1) }, 'CHANGE_MISMATCH');
  blocked({ events, changes: [...changes, changes[0]] }, 'CHANGE_MISMATCH');
  blocked({ changes }, 'CHANGE_MISMATCH');
});

test('移动两端、跨归属、父子路径和相似前缀不能越界', () => {
  for (const [path, to] of [['src/a', 'other/a'], ['other/a', 'src/a']]) {
    blocked({ events: [{ op: 'move', path, to, owner }] }, 'OUT_OF_SCOPE');
  }
  const other = { owner: 'second', scope: ['other/'] };
  blocked({ grants: [...grants, other], events: [{ op: 'move', path: 'src/a', to: 'other/a', owner }] }, 'OWNER_MISMATCH');
  for (const path of ['src', 'src2/a', 'note.md/a']) {
    blocked({ changes: [{ op: 'delete', path }] }, 'OUT_OF_SCOPE');
  }
  for (const path of ['SRC/sub', 'src', 'note.md/child']) {
    blocked({ grants: [...grants, { ...other, scope: [path] }] }, 'OVERLAPPING_SCOPE');
  }
});

test('删除、短暂写入和净变更均须有可核对的归属与基线', () => {
  const item = { op: 'delete', path: 'src/a' };
  blocked({ events: [item] }, 'MISSING_OWNER');
  blocked({ events: [{ ...item, owner: 'second' }] }, 'OWNER_MISMATCH');
  blocked({ baseline: [], events: [{ ...item, owner }] }, 'BASELINE_MISMATCH');
  blocked({ baseline: ['src/a', 'SRC\\A'] }, 'DUPLICATE_BASELINE');
  blocked({ changes: [{ ...item, owner: 'second' }] }, 'OWNER_MISMATCH');
  const transient = path => ['add', 'delete'].map(op => ({ path, op, owner }));
  assert.equal(run({ events: transient('src/temp') }).status, 'PASS');
  blocked({ events: transient('other/temp') }, 'OUT_OF_SCOPE');
  blocked({ events: [{ op: 'add', path: 'src/a', owner }] }, 'BASELINE_MISMATCH');
});

test('基线和事件中的父文件与子文件不能并存，目录清空后可替换为文件', () => {
  for (const baseline of [['src/a', 'src/a/b'], ['src/a/b', 'src/a']]) {
    blocked({ baseline }, 'PATH_CONFLICT');
  }
  blocked({ events: [{ op: 'add', path: 'src/a/b', owner }] }, 'PATH_CONFLICT');
  const changes = [{ op: 'delete', path: 'src/a/b' }, { op: 'add', path: 'src/a' }];
  const events = changes.map(item => ({ ...item, owner }));
  assert.equal(run({ baseline: ['src/a/b'], events, changes }).status, 'PASS');
  blocked({ baseline: ['src/a/b', 'src/a/c'], events, changes }, 'PATH_CONFLICT');
});

test('路径上跳、设备、别名及重解析占位一律阻断', () => {
  for (const path of ['../a', 'src/../a', 'src/．．/a', 'src//a', 'src/x.', 'src/a:b',
    'src/aux.txt', 'src/file~1', 'D:\\src\\a', '\\\\host\\src']) {
    blocked({ events: [{ op: 'add', path, owner }] }, 'INVALID_PATH');
  }
  for (const key of ['alias', 'reparse', 'symlink', 'hardlink']) {
    const item = { path: 'src/a', [key]: true };
    blocked({ baseline: [item] }, 'UNSAFE_ALIAS');
    blocked({ events: [{ ...item, op: 'delete', owner }] }, 'UNSAFE_ALIAS');
    blocked({ changes: [{ ...item, op: 'modify' }] }, 'UNSAFE_ALIAS');
  }
});

test('命令区分审计拒绝和输入错误，不回显路径、异常或占位内容', () => {
  const cli = fileURLToPath(new URL('../audit-writes.mjs', import.meta.url));
  for (const [input, status] of [
    [JSON.stringify(base), 0],
    [JSON.stringify({ ...base, changes: [{ op: 'add', path: 'mock-placeholder' }] }), 1],
    ['{"baseline":[],"baseline":[]}', 2], ['mock-placeholder', 2], [Buffer.from([255]), 2],
    [Buffer.alloc(1024 * 1024 + 1, 32), 2],
  ]) {
    const result = spawnSync(process.execPath, [cli], { input, encoding: 'utf8' });
    assert.equal(result.status, status);
    assert.equal(result.stderr, '');
    assert.equal(JSON.parse(result.stdout).status, status ? 'BLOCK_VIOLATION' : 'PASS');
    assert.doesNotMatch(result.stdout, /mock-placeholder/);
  }
});
