import { auditWrites } from './lib/write-scope.mjs';

const help = [
  '用法：node tools/pirten-guard/audit-writes.mjs [--help]',
  '标准输入：一份不超过 1 MiB 的 UTF-8 JSON 对象，包含以下四个数组：',
  '  baseline：基线文件相对路径，或 {path} 记录。',
  '  grants：授权 {owner,scope:[路径]}，以 / 结尾表示目录子树，否则精确匹配文件。',
  '  events：按时间排序的写入 {op,path,owner}，op 为 add、modify、delete、move；移动须另含 to。',
  '  changes：相对基线的净变更，结构同 events，归属可由事件推导。移动也可拆成删除与新增。',
  '别名、重解析点和硬链接须由采集方标记 alias、reparse、symlink 或 hardlink；标记为真即拒绝。',
  '退出码：0 通过，1 审计拒绝，2 命令或输入无法解析。输出不含原始路径。',
].join('\n');

async function readInput() {
  const parts = [];
  let size = 0;
  for await (const part of process.stdin) {
    size += part.length;
    if (size > 1024 * 1024) throw new RangeError();
    parts.push(part);
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts));
  const data = JSON.parse(text);
  // 对比序列化前后的键数，拒绝同名字段覆盖。
  const keys = json => json.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length - 1;
  if (keys(text) !== keys(JSON.stringify(data))) throw new TypeError();
  return data;
}

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log(help);
  } else {
    if (args.length) throw new TypeError();
    const result = auditWrites(await readInput());
    console.log(JSON.stringify(result));
    process.exitCode = result.status === 'PASS' ? 0 : 1;
  }
} catch {
  console.log(JSON.stringify({ status: 'BLOCK_VIOLATION', reasons: ['INVALID_INPUT'] }));
  process.exitCode = 2;
}
