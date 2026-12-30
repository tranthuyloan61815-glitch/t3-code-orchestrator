#!/usr/bin/env node
import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { auditConfig, auditHandoff } from './lib/documents.mjs';
import { checkDispatch } from './lib/tasks.mjs';
import { auditSession } from './lib/session.mjs';
import { gate, requireInput } from './lib/policy.mjs';

const commands = new Map([
  ['audit-config', [['config', 'agents'], auditConfig]],
  ['audit-handoff', [['handoff'], auditHandoff]],
  ['audit-session', [['session', 'registry'], auditSession]],
  ['check-dispatch', [['task', 'registry'], checkDispatch]],
]);
const jsonFields = new Set(['session', 'registry', 'task']);
const maxBytes = 1024 * 1024;
const help = [
  '使用方法：node tools/pirten-guard/cli.mjs 子命令 参数',
  '仅接受明确指定的脱敏文件，禁止传入原始敏感材料。',
  ...Array.from(commands, ([name, [fields]]) =>
    '  ' + name + ' ' + fields.map(f => '--' + f + ' 文件').join(' ')),
].join('\n');

function readText(path) {
  requireInput(lstatSync(path).isFile());
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd);
    requireInput(stat.isFile() && stat.size > 0 && stat.size <= maxBytes);
    const buffer = Buffer.alloc(stat.size + 1);
    let count = 0;
    while (count < buffer.length) {
      const n = readSync(fd, buffer, count, buffer.length - count, null);
      if (!n) break;
      count += n;
    }
    requireInput(count === stat.size);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, count));
    requireInput(!text.includes('\0'));
    return text;
  } finally {
    closeSync(fd);
  }
}

function parseJson(source) {
  // JSON.parse 默认静默覆盖重名键。比较解析前后的键数，禁止覆盖审计字段。
  const data = JSON.parse(source);
  const keys = /"(?:[^"\\]|\\.)*"\s*:/g;
  requireInput((source.match(keys) ?? []).length === (JSON.stringify(data).match(keys) ?? []).length);
  return data;
}

function main([command, ...args]) {
  if (command === '--help' && !args.length) {
    console.log(help);
    return 0;
  }
  requireInput(commands.has(command));
  const [fields, audit] = commands.get(command);
  requireInput(args.length === fields.length * 2);
  const file = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i].slice(2);
    requireInput(args[i].startsWith('--') && fields.includes(key) && !file.has(key));
    requireInput(args[i + 1] && !args[i + 1].startsWith('--'));
    file.set(key, args[i + 1]);
  }
  const inputs = fields.map(key => {
    const text = readText(file.get(key));
    return jsonFields.has(key) ? parseJson(text) : text;
  });
  const result = audit(...inputs);
  console.log(JSON.stringify(result));
  return result.status === 'PASS' ? 0 : 1;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch {
  // 系统异常可能携带文件路径，解析异常可能携带输入片段，一律使用固定诊断。
  console.log(JSON.stringify(gate(['INVALID_INPUT'], {
    notice: '参数、文件或字段不符合要求。用 --help 检查命令，并核对脱敏输入的结构和类型。',
  })));
  process.exitCode = 2;
}
