import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const resolve = rel => fileURLToPath(new URL(rel, import.meta.url));

function runCli(args) {
  try {
    const stdout = execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    return { code: 0, stdout };
  } catch (err) {
    return { code: err.status, stdout: err.stdout ?? '' };
  }
}

test('CLI --help 返回退出码 0 并列出 4 个子命令', () => {
  const res = runCli(['--help']);
  assert.equal(res.code, 0);
  for (const cmd of ['audit-config', 'audit-handoff', 'audit-session', 'check-dispatch']) {
    assert.ok(res.stdout.includes(cmd), cmd);
  }
});

test('CLI 四个子命令对脱敏夹具均返回 PASS 与退出码 0', () => {
  const cases = [
    ['audit-config', '--config', resolve('../fixtures/config.toml'), '--agents', resolve('../../../templates/codex-agents-pirten.md')],
    ['audit-handoff', '--handoff', resolve('../fixtures/HANDOFF.md')],
    ['check-dispatch', '--task', resolve('../fixtures/task.json'), '--registry', resolve('../fixtures/registry.json')],
    ['audit-session', '--session', resolve('../fixtures/session.json'), '--registry', resolve('../fixtures/registry.json')],
  ];
  for (const args of cases) {
    const res = runCli(args);
    assert.equal(res.code, 0, args[0]);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.status, 'PASS', args[0]);
  }
});

test('CLI 对缺失文件或非法参数返回退出码 2 且不回显路径', () => {
  const secretPath = 'nonexistent-secret-marker-98765.json';
  const res = runCli(['audit-handoff', '--handoff', secretPath]);
  assert.equal(res.code, 2);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.status, 'BLOCK_VIOLATION');
  assert.deepEqual(payload.reasons, ['INVALID_INPUT']);
  assert.equal(res.stdout.includes(secretPath), false);
});

test('CLI 对未替换占位符模板返回退出码 1 与 BLOCK_VIOLATION', () => {
  const res = runCli(['audit-handoff', '--handoff', resolve('../../../templates/HANDOFF.template.md')]);
  assert.equal(res.code, 1);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.status, 'BLOCK_VIOLATION');
  assert.ok(payload.reasons.includes('PLACEHOLDER'));
});
