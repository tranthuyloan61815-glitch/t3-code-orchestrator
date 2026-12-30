import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkDispatch, fingerprint } from '../lib/tasks.mjs';

const fixture = name => JSON.parse(readFileSync(new URL('../fixtures/' + name + '.json', import.meta.url)));
const task = fixture('task');
const prior = fixture('registry')[0];

test('独立工程任务产生稳定指纹，可直接用于会话审计', () => {
  const result = checkDispatch(task, [prior]);
  assert.equal(result.status, 'PASS');
  assert.equal(result.taskHash, fixture('session').taskHash);
  assert.equal(fingerprint('Ａ_B. 甲'), fingerprint('ab甲'));
});

test('短活、只解释或无验收的任务留给 Neon', () => {
  for (const prompt of ['查一行', '只解释' + task.prompt, '开发一个演示应用，支持导入多个文件，包含一个清单页面和一个查看页面']) {
    assert.equal(checkDispatch({ ...task, prompt }, []).status, 'KEEP_NEON');
  }
});

test('已结束的相同任务、仅改标点的提示和近似改写都被拦截', () => {
  const closed = { ...task, status: 'closed' };
  assert.deepEqual(checkDispatch(task, [closed]).reasons, ['DUPLICATE']);
  assert.deepEqual(checkDispatch(task, [{ ...closed, prompt: task.prompt + '！' }]).reasons, ['DUPLICATE']);
  assert.deepEqual(checkDispatch(task, [{ ...closed, prompt: task.prompt + '检查异常路径' }]).reasons, ['SIMILAR']);
});

test('拒绝占位、活跃、冻结范围的精确匹配、父子路径及大小写变体', () => {
  for (const status of ['reserved', 'active', 'frozen']) {
    for (const scope of [['src'], ['Src\\Export\\'], ['src/export/index.mjs']]) {
      assert.deepEqual(checkDispatch(task, [{ ...prior, scope, status }]).reasons, ['SCOPE_CONFLICT']);
    }
  }
  for (const status of ['closed', 'handed_off']) {
    assert.equal(checkDispatch(task, [{ ...prior, status, scope: task.scope }]).status, 'PASS');
  }
  assert.equal(checkDispatch(task, [{ ...prior, scope: ['src/exporter'] }]).status, 'PASS');
});

test('拒绝空范围、目录上跳、含糊路径和无效登记，不能把坏历史当空表', () => {
  for (const scope of [[], ['src/../test'], ['D:\\src'], ['src/*'], ['/tmp'], ['src/./x'], ['src.'], ['src/ ']]) {
    assert.throws(() => checkDispatch({ ...task, scope }, []), TypeError);
  }
  for (const history of [null, {}, [{}], [{ ...prior, status: 'done' }], [{ ...prior, taskHash: '0'.repeat(64) }]]) {
    assert.throws(() => checkDispatch(task, history), TypeError);
  }
});

test('高风险输入优先阻断，不输出任何提示片段或任务指纹', () => {
  const fake = ['脱敏', '例子', '123'].join('');
  for (const [candidate, history] of [
    [{ ...task, prompt: '密码=' + fake }, []],
    [task, [{ ...prior, prompt: '密码=' + fake }]],
  ]) {
    const result = checkDispatch(candidate, history);
    assert.equal(result.status, 'BLOCK_VIOLATION');
    assert.equal(JSON.stringify(result).includes(fake), false);
    assert.equal(Object.hasOwn(result, 'taskHash'), false);
  }
});
