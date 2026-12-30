import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { auditConfig, auditHandoff } from '../lib/documents.mjs';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const config = read('../fixtures/config.toml');
const agents = read('../../../templates/codex-agents-pirten.md');
const handoff = read('../fixtures/HANDOFF.md');

test('已安装的规则、有效标量和正确配置作用域通过且提示压缩风险', () => {
  const sample = config.replace('250000', '250_000 # 已核对').replace('"responses"', "'responses'");
  const result = auditConfig(sample, '请用中文回复。\n' + agents);
  assert.equal(result.status, 'PASS');
  assert.match(result.notice, /压缩/);
  assert.equal(auditConfig(config.replace('gpt-6.3-astra', 'gpt-6.2-sol'), agents).status, 'PASS');
  assert.equal(auditConfig(config.replace('free.pirten.com', 'api.pirten.com'), agents).status, 'PASS');
});

test('复现缺人工审查、未安装规则的快照；不接受只包含标识符的规则', () => {
  const result = auditConfig(config.replace('approvals_reviewer', '# approvals_reviewer'), '请用中文回复。');
  assert.deepEqual(result.reasons, ['RULES_MISSING', 'REVIEWER']);
  for (const bad of [agents.replace('范围互斥', ''), agents + agents, agents.replace('下一步与接手指令', '')]) {
    assert.ok(auditConfig(config, bad).reasons.includes('RULES_MISSING'));
  }
});

test('不能用注释、错误层级、错误提供商和字符串形式的布尔值放行', () => {
  for (const [before, after, reason] of [
    ['approvals_reviewer', '[wrong]\napprovals_reviewer', 'REVIEWER'],
    ['"user"', '"auto_review" # "user"', 'REVIEWER'],
    ['"pirten"', '"other"', 'PROVIDER'],
    ['gpt-6.3-astra', 'other', 'MODEL'],
    ['free.pirten.com', 'free.pirten.com.invalid', 'ENDPOINT'],
    ['[model_providers.pirten]', '[model_providers.other]', 'WIRE_API'],
    ['"responses"', '"chat"', 'WIRE_API'],
    ['true', '"true"', 'WEBSOCKETS'],
    ['250000', '187500', 'COMPACTION_RISK'],
    ['250000', '272000', 'COMPACTION_RISK'],
    ['250000', '0', 'COMPACTION_RISK'],
    ['model_auto_compact_token_limit', '# model_auto_compact_token_limit', 'COMPACTION_RISK'],
  ]) {
    const result = auditConfig(config.replace(before, after), agents);
    assert.equal(result.status, 'BLOCK_VIOLATION');
    assert.ok(result.reasons.includes(reason), reason);
  }
});

test('指定的大阈值不掩盖窗口、低阈值或其他越界值', () => {
  for (const value of ['1000000', '1_000_000']) {
    assert.equal(auditConfig(config.replace('250000', value), agents).status, 'PASS');
  }
  for (const value of ['187499', '187500', '272000', '999999', '1000001', '"1000000"']) {
    assert.ok(auditConfig(config.replace('250000', value), agents).reasons.includes('COMPACTION_RISK'));
  }
  for (const value of ['-1', '0', '250000', '"272000"', '9007199254740992']) {
    const sample = config.replace('250000', '1000000').replace('272000', value);
    assert.ok(auditConfig(sample, agents).reasons.includes('COMPACTION_RISK'));
  }
});

test('显式回环路由必须与端口、进程、上游和双通道投影一致，禁止直连回退', () => {
  const route = { port: 4100, processId: 7, expectedProcessId: 7,
    upstream: 'https://api.pirten.com/v1', http: true, websocket: true };
  const local = config.replace('https://free.pirten.com/v1', 'http://127.0.0.1:4100/v1');
  assert.equal(auditConfig(local, agents, route).status, 'PASS');
  assert.ok(auditConfig(config, agents, route).reasons.includes('ENDPOINT'));
  for (const invalid of [undefined, null, {}, { ...route, port: 4200 }, { ...route, processId: 8 },
    { ...route, http: false }, { ...route, websocket: 'true' }, { ...route, upstream: 'https://free.pirten.com/v1' },
    { ...route, extra: 'mock-placeholder' }]) {
    assert.ok(auditConfig(local, agents, invalid).reasons.includes('ENDPOINT'));
  }
  for (const host of ['localhost', '0.0.0.0', '127.0.0.1.invalid']) {
    assert.ok(auditConfig(local.replace('127.0.0.1', host), agents, route).reasons.includes('ENDPOINT'));
  }
  assert.ok(auditConfig(local.replace('4100', '65536'), agents, { ...route, port: 65536 }).reasons.includes('ENDPOINT'));
});

test('不支持的 TOML 和重复定义不会静默覆盖', () => {
  for (const line of ['wire_api = "responses"', '[model_providers.pirten]', 'other = """', 'not_toml', 'key = []']) {
    assert.deepEqual(auditConfig(config + '\n' + line, agents).reasons, ['UNSUPPORTED_CONFIG']);
  }
});

test('五节顺序、完整性、正文和未替换占位符都必须校验', () => {
  assert.equal(auditHandoff(handoff).status, 'PASS');
  const template = read('../../../templates/HANDOFF.template.md');
  assert.ok(auditHandoff(template).reasons.includes('PLACEHOLDER'));
  const second = '## 2. 当前状态与已完成工作';
  for (const bad of [
    handoff.replace(second, ''), handoff + '\n' + second, handoff.replace(second, '## 3. 验证结果与复现步骤'),
    handoff.replace(second, '<!-- ' + second + ' -->'), handoff.replace(second, '~~~\n' + second + '\n~~~'),
    handoff.replace(/示例基线.+/, '   '), handoff.replace(/独立验证.+/, 'TODO'), handoff + '\n~~~',
  ]) assert.equal(auditHandoff(bad).status, 'BLOCK_VIOLATION');
});
