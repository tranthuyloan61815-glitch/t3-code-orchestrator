import { allowTool } from './tool-policy.mjs';

const rejection = JSON.stringify({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: '边界校验未通过',
  },
});

async function readEvent() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 256 * 1024) throw new RangeError();
    chunks.push(chunk);
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  const event = JSON.parse(text);
  // 重复键会让解析器与实际工具对同一输入产生不同理解。
  const keys = json => json.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length - 1;
  if (keys(text) !== keys(JSON.stringify(event))) throw new TypeError();
  return event;
}

// 同步决策只写固定拒绝对象。解析异常、超限与未知工具均不打印事件或堆栈。
let allowed = false;
try {
  allowed = allowTool(await readEvent());
} catch {
  allowed = false;
}
if (!allowed) process.stdout.write(rejection);
