import { types } from 'node:util';
import { exactFields, gate, requireInput } from './policy.mjs';
import { canonicalScope, preflight } from './preflight.mjs';
import { fingerprint, isHash } from './tasks.mjs';

function blocked(reason) {
  return { ok: false, ...gate([reason]) };
}

// 同一进程内，可信项目编号唯一确定登记表。客户端对象只作发行凭据，不决定表身份。
const projects = new Map();
const issued = new WeakMap();

export function isProjectRegistry(registry, projectId) {
  return typeof projectId === 'string' && issued.get(registry) === projectId;
}

function projectIdentity(options) {
  exactFields(options, [], ['projectId', 'project', 'classify']);
  const direct = Object.hasOwn(options, 'projectId');
  let id = direct ? options.projectId : undefined;
  if (Object.hasOwn(options, 'project')) {
    const project = options.project;
    requireInput(project && typeof project === 'object' && !Array.isArray(project) &&
      Object.hasOwn(project, 'projectId'));
    const nested = project.projectId;
    requireInput(!direct || id === nested);
    id = nested;
  }
  // 与控制面快照的 id 约束一致；不从待登记请求中推断归属。
  requireInput(typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(id));
  return id;
}

// 历史正文仅在内存中用于近似匹配；从摘要恢复后，缺失的正文必须先由可信来源补齐。
function initialize(history) {
  const records = structuredClone(history);
  // 兼容仅有正文的旧登记；不能让去掉正文后的快照丢失任务身份。
  const seen = new Set();
  for (const item of records) {
    if (Object.hasOwn(item, 'prompt')) {
      const hash = fingerprint(item.prompt);
      requireInput(item.taskHash === undefined || item.taskHash === hash);
      item.taskHash = hash;
    }
    requireInput(isHash(item.taskHash) && !seen.has(item.taskHash));
    seen.add(item.taskHash);
  }
  return { records, receipts: new Map(), transactions: new Map(), busy: false, closing: null };
}

// 只有首次接入才用历史初始化；新客户端和新周期不能清空冻结或已关闭记录。
export function createReservations(history, options = {}) {
  requireInput(Array.isArray(history) && history.length <= 5000);
  const projectId = projectIdentity(options);
  const { classify } = options;
  if (!projects.has(projectId)) {
    const initial = initialize(history);
    requireInput(!projects.has(projectId));
    projects.set(projectId, initial);
  }
  const state = projects.get(projectId);

  function exclusive(fn) {
    if (state.busy) return blocked('RESERVATION_BUSY');
    state.busy = true;
    try {
      return fn();
    } catch {
      return blocked('INVALID_PREFLIGHT');
    } finally {
      state.closing = null;
      state.busy = false;
    }
  }

  function reserveBatch(requests, options = {}) {
    return exclusive(() => {
      requireInput(Array.isArray(requests) && requests.length > 0 && requests.length <= 16);
      if (state.records.length + requests.length > 5000) return blocked('REGISTRY_FULL');
      exactFields(options, [], ['release', 'transactionId', 'commit']);
      const transactional = 'transactionId' in options || 'commit' in options;
      const { transactionId, commit } = options;
      if (transactional) {
        requireInput(Object.hasOwn(options, 'transactionId') && Object.hasOwn(options, 'commit'));
        requireInput(typeof transactionId === 'string' && transactionId.trim().length > 0 &&
          typeof commit === 'function' && !types.isAsyncFunction(commit));
        if (state.transactions.has(transactionId)) return blocked('TRANSACTION_COMMITTED');
      }
      // 仅可信控制面可在核实退役或交接后传入此清单，不从派发请求中读取。
      const requestedRelease = Object.hasOwn(options, 'release') ? options.release : [];
      requireInput(Array.isArray(requestedRelease) && requestedRelease.length <= state.records.length);
      const release = [...requestedRelease];
      const releasing = new Set(release);
      requireInput(releasing.size === release.length);
      const records = state.records.slice();
      const entries = new Map(state.receipts);
      const closing = [];
      for (let i = 0; i < records.length && releasing.size; i++) {
        const item = records[i];
        if (!releasing.delete(item.taskHash)) continue;
        if (item.status === 'frozen') return blocked('FROZEN');
        if (['closed', 'handed_off'].includes(item.status)) continue;
        requireInput(['reserved', 'active'].includes(item.status));
        closing.push(item);
        records[i] = { ...item, status: 'closed' };
        entries.delete(item.taskHash);
      }
      requireInput(!releasing.size);

      // 前槽立即进入本批的历史。全部通过后再发布，任一失败时旧许可和写集均保留。
      const receipts = [];
      for (const draft of structuredClone(requests)) {
        const result = preflight(draft, records, classify);
        if (!result.ok) return result;
        const record = {
          status: 'reserved', scope: canonicalScope(draft.scope),
          taskHash: result.taskHash, prompt: draft.payload.task,
        };
        // 历史只追加，记录序号不因其他槽的新增、退役或冻结而变化。
        const version = records.push(record);
        entries.set(result.taskHash, { record, ...result, version });
        receipts.push({ ...result, version });
      }
      // 冻结优先于交接；分类器重入时可能冻结正在交接的旧记录。
      if (closing.some(item => item.status === 'frozen')) return blocked('FROZEN');
      if (transactional) {
        // 写日志期间只锁定即将关闭的旧项；其他占位仍可冻结。回调看不到未提交的新表。
        state.closing = new Set(closing);
        const transaction = Object.freeze({
          release: Object.freeze(release),
          receipts: Object.freeze(receipts.map(Object.freeze)),
        });
        try {
          if (commit(transaction.receipts) !== true) return blocked('RESERVATION_COMMIT_FAILED');
        } catch {
          return blocked('RESERVATION_COMMIT_FAILED');
        }
        state.transactions.set(transactionId, transaction);
      }
      state.records = records;
      state.receipts = entries;
      return { ok: true, receipts };
    });
  }

  function reserve(request) {
    const result = reserveBatch([request]);
    return result.ok ? result.receipts[0] : result;
  }

  function freeze(taskHash) {
    const record = state.records.find(item => item.taskHash === taskHash);
    if (!record || state.closing?.has(record) || !['reserved', 'active', 'frozen'].includes(record.status)) {
      return false;
    }
    record.status = 'frozen';
    return true;
  }

  // 发前重算最终载荷，和内部占位核对，不能用调用方提供的新摘要替换原凭据。
  function verify(taskHash, request, version) {
    return exclusive(() => {
      const entry = state.receipts.get(taskHash);
      if (!entry) return blocked('NOT_RESERVED');
      if (entry.record.status !== 'reserved') return blocked('FROZEN');
      if (arguments.length > 2 && version !== entry.version) return blocked('RESERVATION_MISMATCH');
      const result = preflight(request, [], classify);
      if (!result.ok) return result;
      if (entry.record.status !== 'reserved') return blocked('FROZEN');
      if (result.taskHash !== taskHash || result.scopeDigest !== entry.scopeDigest ||
          result.payloadDigest !== entry.payloadDigest) return blocked('RESERVATION_MISMATCH');
      return { ...result, version: entry.version };
    });
  }

  function snapshot() {
    return state.records.map(({ status, scope, taskHash }) => ({ status, scope: [...scope], taskHash }));
  }

  // 对账只返回已确认的历史凭据，不重新写日志，也不代表当前仍可领用。
  function getTransaction(transactionId) {
    return state.transactions.get(transactionId);
  }

  const registry = Object.freeze({ reserve, reserveBatch, freeze, verify, snapshot, getTransaction });
  issued.set(registry, projectId);
  return registry;
}
