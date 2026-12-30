import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { exactFields, gate, requireInput } from './policy.mjs';
import { scanValue } from './safety.mjs';
import { checkDispatch } from './tasks.mjs';

function digest(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// 与 checkDispatch 的路径规则一致；摘要与登记都不依赖写集的排列顺序。
export function canonicalScope(scope) {
  requireInput(Array.isArray(scope) && scope.length > 0 && scope.length <= 100);
  const paths = Array.from({ length: scope.length }, (_, index) => {
    const path = scope[index];
    requireInput(typeof path === 'string' && path.length <= 512);
    const value = path.normalize('NFKC').toLowerCase().replaceAll('\\', '/').replace(/\/$/, '');
    const parts = value.split('/');
    requireInput(!/[:*?"<>|\x00-\x1f\x7f]/.test(value) &&
      parts.every(part => part && part.trim() === part && !part.endsWith('.')) &&
      parts[0] !== '.pirten-autopilot');
    return value;
  });
  requireInput(new Set(paths).size === paths.length);
  return paths.sort();
}

function describeScope(scope) {
  const paths = canonicalScope(scope);
  return { paths, hash: digest(JSON.stringify(paths)) };
}

// 控制面也必须用实际写集计算摘要，不能直接采信上送的摘要。
export function scopeDigest(scope) {
  return describeScope(scope).hash;
}

// payload 是送给派发器的完整参数。只从最终 task 取正文，不接受另传的模板。
// 分类器与 scanValue 一样同步返回分类数组，异常和非数组均不能放行。
export function preflight(request, history, classify = scanValue) {
  try {
    exactFields(request, ['payload', 'scope']);
    const bytes = JSON.stringify(request.payload);
    // 按实际字节自底向上冻结分类副本。拒绝序列化时会丢失或变形的字段，
    // 防止摘要只覆盖空对象，而执行器拿到仍可变的集合或日期。
    const payload = JSON.parse(bytes, (_, value) => Object.freeze(value));
    requireInput(payload && typeof payload.task === 'string' && isDeepStrictEqual(request.payload, payload));
    const { paths, hash } = describeScope(request.scope);
    const task = { prompt: payload.task, scope: paths };
    let risks;
    try {
      risks = classify(payload);
    } catch {
      return { ok: false, ...gate(['CLASSIFIER_UNAVAILABLE']) };
    }
    if (!Array.isArray(risks)) return { ok: false, ...gate(['CLASSIFIER_UNAVAILABLE']) };
    if (risks.length) return { ok: false, ...gate(['LOCAL_BLOCK']) };

    const result = checkDispatch(task, history);
    if (result.status !== 'PASS') return { ok: false, ...result };
    // 仅有指纹时，原检查仍能识别完全重复和范围冲突，但不能证明没有近似任务。
    if (history.some(item => !Object.hasOwn(item, 'prompt'))) {
      return { ok: false, ...gate(['SIMILARITY_UNAVAILABLE']) };
    }
    // 同步分类器也可能经闭包改写待发参数，不能给已变化的请求签发旧回执。
    if (JSON.stringify(request.payload) !== bytes || !isDeepStrictEqual(request.payload, payload) ||
        scopeDigest(request.scope) !== hash) {
      return { ok: false, ...gate(['RESERVATION_MISMATCH']) };
    }
    return {
      ok: true,
      taskHash: result.taskHash,
      scopeDigest: hash,
      payloadDigest: digest(bytes),
    };
  } catch {
    return { ok: false, ...gate(['INVALID_PREFLIGHT']) };
  }
}
