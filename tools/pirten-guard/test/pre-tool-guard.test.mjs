import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { allowTool } from '../hooks/tool-policy.mjs';

const hook = fileURLToPath(new URL('../hooks/pre-tool-guard.mjs', import.meta.url));
const deny = JSON.stringify({ hookSpecificOutput: {
  hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: '边界校验未通过',
} });
const sample = 'mock-placeholder';
const event = (tool_name, tool_input) => ({
  hook_event_name: 'PreToolUse', session_id: sample, turn_id: sample, tool_use_id: sample,
  cwd: 'D:\\work\\project', tool_name, tool_input,
});
const bash = command => event('Bash', { command });
const patch = body => event('apply_patch', { command: '*** Begin Patch\n' + body + '\n*** End Patch\n' });

function probe(input, output) {
  const result = spawnSync(process.execPath, [hook], { input, encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, output);
}

test('同步协议：不打开记录路径，放行无输出，不改写参数；拒绝只返回固定对象', () => {
  const input = { ...bash('cat README.md'), transcript_path: 'mock-placeholder' };
  const before = JSON.stringify(input);
  assert.equal(allowTool(input), true);
  assert.equal(JSON.stringify(input), before);
  probe(before, '');
  probe(JSON.stringify({ ...input, transcript_path: '"mock-placeholder":'.repeat(3000) }), '');
  probe(JSON.stringify(bash('printenv mock-placeholder')), deny);
  probe(JSON.stringify(event('Read', { file_path: '.env' })), deny);
  probe(JSON.stringify(patch('*** Update File: src/a\n*** Move to: ../mock-placeholder')), deny);
});

test('空输入、截断、重复键、异常编码、过大输入和不完整事件均显式拒绝', () => {
  const good = JSON.stringify(bash('pwd'));
  for (const input of ['', sample, good + good, good.slice(0, -1),
    good.replace('"tool_name"', '"tool_name":"mock-placeholder","tool_name"'),
    Buffer.from([0xff]), Buffer.alloc(256 * 1024 + 1, 32)]) probe(input, deny);
  for (const key of Object.keys(bash('pwd'))) {
    const input = bash('pwd');
    delete input[key];
    assert.equal(allowTool(input), false);
  }
  for (const input of [null, [], { ...bash('pwd'), hook_event_name: sample }, event(sample, {}),
    { ...bash('pwd'), cwd: 'D:\\work\\..\\mock-placeholder' }, event('Bash', { command: 'pwd', extra: sample })]) {
    assert.equal(allowTool(input), false);
  }
});

test('只放行固定查询，拒绝环境枚举、插值、认证字段输出和动态命令', () => {
  for (const command of ['pwd', 'git status --short', 'cat ./README.md', 'rg -n example src/a.mjs',
    'Get-Content -LiteralPath .\\src\\说明.md']) assert.equal(allowTool(bash(command)), true);
  for (const command of ['env', 'set', 'printenv', 'Get-ChildItem Env:', 'echo $env:MOCK', 'echo %MOCK%',
    'echo Authorization: mock-placeholder', 'cat README.md | env', 'pwd; pwd', 'pwd\npwd', 'cat --help',
    'cat *.md', 'pwd > mock-placeholder', 'cat $(pwd)', 'node -e mock-placeholder']) {
    assert.equal(allowTool(bash(command)), false);
  }
  assert.equal(allowTool(event('exec_command', { cmd: 'pwd', workdir: '../mock-placeholder' })), false);
});

test('配置、认证目录、环境文件及 Windows 非标准路径在各入口均受限', () => {
  for (const path of ['config.toml', '.CONFIG/a', '.env.local', 'src/.ENV', '.ssh/mock-placeholder',
    'src/auth.json', 'src/credentials.json', 'src/mock-placeholder.pem', 'logs/a', '.codex/a', 'src/keys/a',
    '../mock-placeholder', 'src\\..\\a', 'src/．．/a', 'C:\\work\\a', '\\\\host\\a', '/root/a',
    'src/a:stream', 'src/NUL.txt', 'src/file~1', 'src/a.', 'src/a ', 'src//a']) {
    assert.equal(allowTool(event('Read', { file_path: path })), false);
    assert.equal(allowTool(event('write_file', { path, content: sample })), false);
    assert.equal(allowTool(patch('*** Delete File: ' + path)), false);
    if (path === path.trim()) assert.equal(allowTool(bash('cat ' + path)), false);
  }
});

test('合法补丁和结构化参数通过，跨文件夹带、移动越界及正文危险操作拒绝', () => {
  const add = '*** Add File: src/a\n+说明环境变量的概念';
  const move = '*** Update File: src/b\n*** Move to: src/c\n@@\n-before\n+after';
  const good = patch(add + '\n' + move + '\n*** Delete File: src/d');
  probe(JSON.stringify(good), '');
  assert.equal(allowTool(event('read_file', { path: 'src/a', limit: 2 })), true);
  assert.equal(allowTool(event('Write', { file_path: 'src/a', content: '环境变量说明' })), true);
  assert.equal(allowTool(event('Edit', { file_path: 'src/a', old_string: sample, new_string: sample })), true);
  for (const body of [add + '\n*** Delete File: .env', move.replace('src/c', 'D:\\mock-placeholder'),
    move.replace('src/b', '../mock-placeholder'), add + '\n*** Move to: src/b', '*** Unknown: src/a',
    add + '\n+printenv mock-placeholder', add + '\n+Authorization: mock-placeholder', '*** Update File: src/a']) {
    assert.equal(allowTool(patch(body)), false);
  }
  assert.equal(allowTool(event('Write', { file_path: 'src/a', content: 'echo $env:MOCK' })), false);
  assert.equal(allowTool(patch(add + '\n+echo "$MOCK"')), false);
  assert.equal(allowTool(event('write_file', { path: 'src/a', content: 'print(os.getenv("MOCK"))' })), false);
  assert.equal(allowTool(event('Read', { file_path: 'src/a', extra: { path: '.env' } })), false);
});
