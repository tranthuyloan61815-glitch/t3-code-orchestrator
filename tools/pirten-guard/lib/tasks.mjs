import { createHash } from 'node:crypto';
import { decision, exactFields, gate, requireInput } from './policy.mjs';
import { scanValue } from './safety.mjs';

function normalize(prompt) {
  requireInput(typeof prompt === 'string' && prompt.length <= 16000);
  const text = prompt.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  requireInput(text.length > 0);
  return text;
}

export function fingerprint(prompt) {
  return createHash('sha256').update(normalize(prompt)).digest('hex');
}

export function isHash(hash) {
  return typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash);
}

function grams(text) {
  const chars = Array.from(text);
  return new Set(chars.slice(1).map((ch, i) => chars[i] + ch));
}

function similar(a, b) {
  const x = grams(a);
  const y = grams(b);
  let common = 0;
  for (const pair of x) if (y.has(pair)) common++;
  const union = x.size + y.size - common;
  return union > 0 && common / union >= 0.75;
}

// Windows 下按大小写不敏感的相对路径处理，拒绝通配符、盘符、上跳和含糊的尾点。
function paths(scope) {
  requireInput(Array.isArray(scope) && scope.length > 0 && scope.length <= 100);
  return scope.map(path => {
    requireInput(typeof path === 'string' && path.length <= 512);
    const value = path.normalize('NFKC').toLowerCase().replaceAll('\\', '/').replace(/\/$/, '');
    requireInput(!/[:*?"<>|\x00-\x1f]/.test(value) &&
      value.split('/').every(part => part && part.trim() === part && !part.endsWith('.')));
    return value;
  });
}

function overlaps(a, b) {
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}

// 记录可只保留摘要。提示文本可选，用于对经过人工脱敏的旧任务进行近似匹配。
export function checkHistory(history, hash, prompt, scope) {
  requireInput(Array.isArray(history) && history.length <= 5000);
  const reasons = new Set();
  for (const item of history) {
    exactFields(item, ['status', 'scope'], ['taskHash', 'prompt']);
    requireInput(['reserved', 'active', 'closed', 'frozen', 'handed_off'].includes(item.status));
    const priorScope = paths(item.scope);
    const hasPrompt = Object.hasOwn(item, 'prompt');
    if (Object.hasOwn(item, 'taskHash')) requireInput(isHash(item.taskHash));
    if (hasPrompt) {
      const computed = fingerprint(item.prompt);
      requireInput(item.taskHash === undefined || item.taskHash === computed);
      if (computed === hash) reasons.add('DUPLICATE');
      else if (prompt && similar(normalize(prompt), normalize(item.prompt))) reasons.add('SIMILAR');
    } else {
      requireInput(isHash(item.taskHash));
      if (item.taskHash === hash) reasons.add('DUPLICATE');
    }
    if (scope && !['closed', 'handed_off'].includes(item.status) &&
        scope.some(a => priorScope.some(b => overlaps(a, b)))) reasons.add('SCOPE_CONFLICT');
  }
  return [...reasons];
}

function substantial(prompt) {
  const short = /只(?:需|要)?(?:查|看|解释|回答|改一行|修正错别字)|不用(?:改代码|测试|工具)|无需(?:测试|修改)|仅(?:查询|解释|回复)|\b(?:typo|just explain|no tests?)\b/i;
  const edit = /修复|实现|重构|修改|改造|开发|新增|迁移|优化|\b(?:fix|implement|refactor|migrate|build)\b/i;
  const verify = /测试|验证|回归|断言|复验|补测|\b(?:test[s]?|verify|regression)\b/i;
  return normalize(prompt).length >= 24 && !short.test(prompt) && edit.test(prompt) && verify.test(prompt);
}

export function checkDispatch(task, history) {
  exactFields(task, ['prompt', 'scope']);
  const risk = scanValue([task, history]);
  if (risk.length) return gate(risk);
  const scope = paths(task.scope);
  const taskHash = fingerprint(task.prompt);
  const reasons = checkHistory(history, taskHash, task.prompt, scope);
  if (reasons.length) return gate(reasons);
  if (!substantial(task.prompt)) return decision('KEEP_NEON', ['SHORT_OR_UNCLEAR']);
  return gate([], { taskHash });
}
