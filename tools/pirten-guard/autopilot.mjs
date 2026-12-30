import { pathToFileURL } from 'node:url';
import { requireInput } from './lib/policy.mjs';
import { reduce } from './lib/reducer.mjs';
import { createStateStore } from './lib/state-store.mjs';

export { versionOf, validateSnapshot, fileStorage } from './lib/state-store.mjs';

// 入口只接受受信任的本地投影，生产执行器、调度服务和真实路由均不在这里接入。
export function createAutopilot(storage, options) {
  const store = createStateStore(storage, reduce, options);
  return {
    ...store,
    async simulate(version, intent, perform, request) {
      requireInput(intent.type === 'INTENT' && typeof perform === 'function');
      const issued = store.apply(version, intent);
      if (!issued.ticket) return issued;
      const effect = store.consume(issued.ticket, request);
      let result;
      try {
        // 派发器直接使用第三参中的已核验请求，不再读取调用方的可变对象。
        result = await perform(effect, structuredClone(issued.ticket), effect.request);
      } catch {
        result = { ok: false, reason: 'TRANSPORT' };
      }
      return store.receive(issued.ticket, result);
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length === 3 && process.argv[2] === '--help') {
    console.log('用法：node tools/pirten-guard/autopilot.mjs --help\n' +
      '自主编排控制面，仅供本地模拟。通过 createAutopilot 注入存储和脱敏投影。\n' +
      '支持快照校验、意图与回执归并、交接、串行门禁及最多两轮修复。');
  } else {
    console.error('仅支持 --help；未启动任何调度。');
    process.exitCode = 2;
  }
}
