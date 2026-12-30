import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { exactFields, limits } from '../lib/policy.mjs';

export const digest = data => createHash('sha256').update(data).digest('hex');
const summarize = value => digest(JSON.stringify(value));
const maxItems = 4096;
// 与策略入口的单包上限一致，传输层也以此限制单个请求或事件。
export const maxFragmentBytes = 1024 * 1024;

export class Rejection extends Error {}
export function check(condition, reason = 'INVALID_STRUCTURE') {
  if (!condition) throw new Rejection(reason);
}

export function identifier(value) {
  check(typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,256}$/.test(value));
  return digest(value);
}

// 请求与回执共用同一个有界解析器。索引是字节位置，不是字符串的 UTF-16 下标。
export function parseFragment(bytes) {
  check(Buffer.isBuffer(bytes) && bytes.length > 0, 'INVALID_JSON');
  check(bytes.length <= maxFragmentBytes, 'LIMIT_EXCEEDED');
  check(isUtf8(bytes), 'INVALID_UTF8');
  let cursor = 0;
  let count = 0;
  const space = () => {
    while ([32, 9, 10, 13].includes(bytes[cursor])) cursor++;
  };
  function string() {
    const start = cursor;
    check(bytes[cursor++] === 34, 'INVALID_JSON');
    while (cursor < bytes.length) {
      const ch = bytes[cursor++];
      if (ch === 92) cursor++;
      if (ch !== 34) continue;
      const value = JSON.parse(bytes.toString('utf8', start, cursor));
      check(!/[\uD800-\uDFFF]/u.test(value), 'INVALID_JSON');
      return value;
    }
    throw new Rejection('INVALID_JSON');
  }

  function read(depth) {
    check(depth <= 64 && ++count <= 65536, 'LIMIT_EXCEEDED');
    space();
    const start = cursor;
    const node = { start };
    const ch = bytes[cursor];
    if (ch === 123 || ch === 91) {
      const object = ch === 123;
      const end = object ? 125 : 93;
      if (object) node.fields = Object.create(null);
      else node.items = [];
      cursor++;
      space();
      if (bytes[cursor] !== end) {
        for (;;) {
          if (object) {
            const key = string();
            check(!Object.hasOwn(node.fields, key), 'DUPLICATE_KEY');
            space();
            check(bytes[cursor++] === 58, 'INVALID_JSON');
            node.fields[key] = read(depth + 1);
          } else {
            node.items.push(read(depth + 1));
          }
          space();
          if (bytes[cursor] !== 44) break;
          cursor++;
          space();
        }
      }
      check(bytes[cursor++] === end, 'INVALID_JSON');
    } else if (ch === 34) {
      node.text = string();
    } else {
      while (cursor < bytes.length && ![32, 9, 10, 13, 44, 93, 125].includes(bytes[cursor])) cursor++;
      const part = bytes.toString('utf8', start, cursor);
      check(/^(?:null|true|false|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(part), 'INVALID_JSON');
    }
    node.raw = bytes.subarray(start, cursor);
    return node;
  }

  try {
    const node = read(0);
    space();
    check(cursor === bytes.length, 'INVALID_JSON');
    return node;
  } catch (error) {
    if (error instanceof Rejection) throw error;
    throw new Rejection('INVALID_JSON');
  }
}

function binding(options) {
  const { cycleId, laneId, attemptId, sessionRef, transport, policyVersion,
    mode = 'block-locally', stringInputIsUser = false } = options;
  const names = [cycleId, laneId, attemptId, sessionRef, policyVersion];
  check(names.every(s => typeof s === 'string' && s.trim() && s.length <= 256), 'INVALID_BINDING');
  check(['http', 'websocket'].includes(transport) && typeof stringInputIsUser === 'boolean', 'INVALID_BINDING');
  check(mode === 'block-locally' || (mode === 'deterministic-redact' &&
    options.redactionApproved === true && options.replayVerified === true &&
    options.clientStoresSanitized === true), 'POLICY_MISMATCH');
  return summarize(['v1', ...names, transport, mode, stringInputIsUser]);
}

function outputPart(part) {
  const f = part.fields;
  if (f?.type?.text === 'output_text') {
    exactFields(f, ['type', 'text'], ['annotations', 'logprobs']);
    return f.text.text !== undefined && (!f.annotations || f.annotations.items) &&
      (!f.logprobs || f.logprobs.items);
  }
  exactFields(f, ['type', 'refusal']);
  return f.type.text === 'refusal' && f.refusal.text !== undefined;
}

function reasoningParts(node, kind) {
  return !node || node.items?.every(({ fields }) => {
    exactFields(fields, ['type', 'text']);
    return fields.type.text === kind && fields.text.text !== undefined;
  });
}

// 回执必须提供可逐字节重放的原始输出数组。只认结构与调用标识，不解释输出内容。
function readOutput(bytes, known) {
  const { items } = parseFragment(bytes);
  check(items && known.length + items.length <= maxItems);
  const seen = new Set(known.flatMap(row => [row.raw, row.id, row.call]));
  const calls = [];
  const output = items.map(node => {
    const f = node.fields;
    const kind = f?.type?.text ?? (f?.role?.text === 'assistant' && !f.type ? 'message' : null);
    const id = f?.id ? identifier(f.id.text) : null;
    let call = null;
    if (kind === 'message') {
      exactFields(f, ['role', 'content'], ['type', 'id', 'status', 'phase']);
      check(f.role.text === 'assistant');
      check(f.content.text !== undefined || f.content.items?.every(outputPart));
      check(!f.phase || ['commentary', 'final_answer'].includes(f.phase.text));
    } else if (kind === 'function_call') {
      exactFields(f, ['type', 'call_id', 'name', 'arguments'], ['id', 'status']);
      check(f.name.text && f.arguments.text !== undefined);
      call = identifier(f.call_id.text);
      calls.push(call);
    } else {
      check(kind === 'reasoning');
      exactFields(f, ['type'], ['id', 'summary', 'encrypted_content', 'content', 'status']);
      check(f.encrypted_content || f.summary || f.content);
      check(!f.encrypted_content || f.encrypted_content.text !== undefined);
      check(reasoningParts(f.summary, 'summary_text') && reasoningParts(f.content, 'reasoning_text'));
    }
    check(!f.status || f.status.text === 'completed');
    const raw = digest(node.raw);
    for (const key of [raw, id, call].filter(Boolean)) {
      check(!seen.has(key));
      seen.add(key);
    }
    return { kind, raw, id, call };
  });
  return { output, calls };
}

function immutable(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    for (const value of Object.values(obj)) immutable(value);
    Object.freeze(obj);
  }
  return obj;
}

class Snapshot {
  constructor(data) {
    Object.assign(this, data);
    immutable(this);
  }
}

export function checkSession(options) {
  const history = options.history;
  check(history instanceof Snapshot && history.phase !== 'frozen', 'SESSION_FROZEN');
  check(history.phase === 'ready' && history.pending === null, 'REQUEST_PENDING');
  check(history.binding === binding(options), 'POLICY_MISMATCH');
  check(history.sequence === history.receipts.length && history.sequence < limits.calls, 'LIMIT_EXCEEDED');
  check(history.items.length < maxItems, 'LIMIT_EXCEEDED');
  return history;
}

function requestIdentifier({ base, sequence, requestDigest, added, model }) {
  return summarize([base, sequence, requestDigest, added, model]);
}

export function makeIntent(history, bytes, added, model) {
  check(added.length && history.items.length + added.length <= maxItems, 'LIMIT_EXCEEDED');
  const base = summarize(history);
  const sequence = history.sequence + 1;
  const requestDigest = digest(bytes);
  const pending = { base, sequence, requestDigest, added, model };
  return immutable({ ...pending, requestId: requestIdentifier(pending) });
}

// 只在控制面已证实空白时传 blank。恢复的 checkpoint 必须来自独立保存的最新确认记录。
export function createLedger(options, recovery) {
  let state;
  let staged;
  function freeze() {
    if (state?.phase === 'frozen') return false;
    // 合法终态证明请求已送达。丢弃候选历史，保留原占位和禁止重试的事实。
    const delivery = staged?.next ? { delivered: true, retryAllowed: false } : {};
    staged = undefined;
    state = new Snapshot({ ...state, ...delivery, phase: 'frozen' });
    return false;
  }

  try {
    const key = binding(options);
    if (options.blank === true) {
      check(recovery === undefined);
      state = new Snapshot({
        binding: key, phase: 'ready', sequence: 0, receipts: [], items: [], calls: [],
        pending: null, model: null,
      });
    } else {
      const saved = structuredClone(recovery.snapshot);
      check(saved.phase === 'ready' && saved.pending === null && saved.binding === key);
      check(saved.sequence > 0 && saved.sequence === saved.receipts.length);
      check(summarize(saved) === recovery.checkpoint);
      state = new Snapshot(saved);
    }
  } catch {
    freeze();
  }

  // 先占位，再放行。并发、过期判定、字节漂移或本地拒绝都不能自动重试。
  function begin(decision) {
    try {
      const { ok, pending, bytes } = decision;
      check(ok === true && state.phase === 'ready' && Buffer.isBuffer(bytes));
      exactFields(pending, ['base', 'sequence', 'requestDigest', 'added', 'model', 'requestId']);
      check(pending.base === summarize(state) && pending.sequence === state.sequence + 1);
      check(pending.requestDigest === digest(bytes));
      check(pending.requestId === requestIdentifier(pending));
      state = new Snapshot({ ...state, phase: 'pending', pending });
      return true;
    } catch {
      return freeze();
    }
  }

  // 只把本轮一次性的提交函数交给调用者。校验和等待期间，重入确认都要冻结。
  function prepare(receipt) {
    const before = state;
    try {
      check(before.phase === 'pending' && !staged);
      staged = {};
      exactFields(receipt, ['requestId', 'sequence', 'responseId', 'output']);
      const pending = before.pending;
      check(pending.requestId === receipt.requestId);
      check(pending.sequence === receipt.sequence);
      const response = identifier(receipt.responseId);
      check(!before.receipts.some(entry => entry.response === response));
      const confirmed = [...before.items, ...pending.added];
      const { output, calls } = readOutput(receipt.output, confirmed);
      const record = { requestId: pending.requestId, response, through: confirmed.length + output.length };
      check(state === before);
      staged.next = new Snapshot({
        binding: before.binding, phase: 'ready', sequence: pending.sequence,
        receipts: [...before.receipts, record], items: [...confirmed, ...output], calls,
        pending: null, model: pending.model,
      });
      return () => {
        if (state !== before) return false;
        state = staged.next;
        staged = undefined;
        return true;
      };
    } catch {
      return freeze();
    }
  }

  function confirm(receipt) {
    const commit = prepare(receipt);
    return commit && commit();
  }

  return Object.freeze({
    snapshot: () => state,
    checkpoint: () => state.phase === 'ready' && state.sequence ? summarize(state) : null,
    begin, prepare, confirm, freeze,
  });
}
