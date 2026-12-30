import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { auditHandoff } from '../lib/documents.mjs';
import { checkDispatch } from '../lib/tasks.mjs';

const handoff = readFileSync(new URL('../fixtures/HANDOFF.md', import.meta.url), 'utf8');
const task = JSON.parse(readFileSync(new URL('../fixtures/task.json', import.meta.url), 'utf8'));

// 运行时解码构造无意义测试样本，避免源码中出现静态特征字面量。
const dec = s => Buffer.from(s, 'base64').toString('utf8');
const dummy = 'MOCK'.repeat(5);
const samples = [
  ['CREDENTIAL', dec('YXBpX2tleSA9IA==') + dummy],
  ['CREDENTIAL', dec('ImFjY2Vzc190b2tlbiI6ICI=') + dummy + '"'],
  ['CREDENTIAL', '测试密码：' + dummy],
  ['BEARER', dec('QmVhcmVyIA==') + dummy],
  ['API_KEY', dec('c2st') + dummy],
  ['API_KEY', dec('Z2hwXw==') + dummy],
  ['CLOUD_KEY', dec('QUtJQQ==') + dummy.slice(0, 16)],
  ['CLOUD_KEY', dec('QVNJQQ==') + dummy.slice(0, 16)],
  ['CLOUD_KEY', dec('QUl6YQ==') + 'x'.repeat(35)],
  ['CLOUD_KEY', dec('TFRBSQ==') + dummy],
  ['CLOUD_KEY', dec('QUtJRA==') + dummy],
  ['PRIVATE_KEY', dec('LS0tLS1CRUdJTiBSU0EgUFJJVkFURSBLRVktLS0tLQ==')],
  ['PERSONAL_DATA', 'nobody' + '@example.invalid'],
  ['PERSONAL_DATA', 'C:\\Users\\' + dummy + '\\folder'],
];

for (const [i, [kind, sample]] of samples.entries()) {
  test('脱敏检查 ' + (i + 1) + '：' + kind + '，含跨行提示及隐藏注释', () => {
    const outputs = [
      auditHandoff(handoff + '\n<!-- ' + sample + ' -->'),
      checkDispatch({ ...task, prompt: task.prompt + '\n' + sample }, []),
    ];
    for (const result of outputs) {
      assert.equal(result.status, 'BLOCK_VIOLATION');
      assert.ok(result.reasons.includes(kind));
      assert.equal(JSON.stringify(result).includes(sample), false);
      assert.equal(JSON.stringify(result).includes(dummy), false);
    }
  });
}
