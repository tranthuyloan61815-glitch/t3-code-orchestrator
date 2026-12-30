import { isAsyncFunction } from 'node:util/types';
import { exactFields } from '../lib/policy.mjs';
import { check, checkSession, digest, identifier, makeIntent, parseFragment, Rejection } from './history.mjs';

const placeholder = 'mock-placeholder';
const replacement = Buffer.from('"mock-placeholder"');

function textParts(content, field) {
  if (content.text !== undefined) return [{ node: content, field }];
  check(content.items?.length);
  return content.items.map(part => {
    exactFields(part.fields, ['type', 'text']);
    check(part.fields.type.text === 'input_text' && part.fields.text.text !== undefined);
    return { node: part.fields.text, field };
  });
}

function addedItem(node, expectedCall) {
  const fields = node.fields;
  if (expectedCall) {
    check(fields?.type?.text === 'function_call_output', 'CALL_MISMATCH');
    exactFields(fields, ['type', 'call_id', 'output'], ['id']);
    check(identifier(fields.call_id.text) === expectedCall, 'CALL_MISMATCH');
    return textParts(fields.output, 'function_call_output');
  }
  if (node.text !== undefined) return textParts(node, 'user');
  check(fields?.type?.text !== 'function_call_output', 'CALL_MISMATCH');
  exactFields(fields, ['role', 'content'], ['id', 'type']);
  check(fields.role.text === 'user' && (!fields.type || fields.type.text === 'message'));
  return textParts(fields.content, 'user');
}

// 完成全部续接、顺序、重复项和调用校验后，分类器才有机会见到本轮新增的文本。
function project(bytes, options, history) {
  const { fields } = parseFragment(bytes);
  const ws = options.transport === 'websocket';
  exactFields(fields, ws ? ['type', 'input'] : ['input'], ['previous_response_id', 'model']);
  if (ws) check(fields.type.text === 'response.create', 'UNKNOWN_EVENT');
  if (fields.model) check(fields.model.text === 'gpt-6.3-astra', 'POLICY_MISMATCH');
  const model = fields.model ? digest(fields.model.raw) : null;
  check(!history.sequence || history.model === model, 'POLICY_MISMATCH');

  const incremental = Boolean(fields.previous_response_id);
  if (incremental) {
    check(history.sequence && identifier(fields.previous_response_id.text) === history.receipts.at(-1).response,
      'HISTORY_MISMATCH');
  }
  const prefix = incremental ? [] : history.items;
  const input = fields.input;
  if (input.text !== undefined) {
    check(options.stringInputIsUser === true && !prefix.length && !history.calls.length);
  }
  const nodes = input.text !== undefined ? [input] : input.items;
  check(nodes?.length > prefix.length && nodes.length <= 4096, 'HISTORY_MISMATCH');
  for (let i = 0; i < prefix.length; i++) {
    check(digest(nodes[i].raw) === prefix[i].raw, 'HISTORY_MISMATCH');
  }

  const fresh = nodes.slice(prefix.length);
  check(fresh.length >= history.calls.length, 'CALL_MISMATCH');
  const seen = new Set(history.items.flatMap(item => [item.raw, item.id, item.identity]));
  const targets = [];
  const added = fresh.map((node, index) => {
    check(node.fields || node === input);
    const call = history.calls[index] ?? null;
    const parts = addedItem(node, call);
    const kind = parts[0].field;
    const id = node.fields?.id ? identifier(node.fields.id.text) : null;
    const raw = digest(node.raw);
    const identity = digest(JSON.stringify([kind, call, parts.map(part => part.node.text)]));
    for (const key of [raw, id, identity].filter(Boolean)) {
      check(!seen.has(key), 'DUPLICATE_ITEM');
      seen.add(key);
    }
    targets.push(...parts);
    return { kind, raw, id, call, identity };
  });
  return { targets, added, model };
}

// 分类桩只接收单个解码后的新增文本和字段类别。只有明确可整字段替换才允许映射。
function classifyAll(targets, { classify, mode }) {
  check(typeof classify === 'function' && !isAsyncFunction(classify), 'CLASSIFICATION_FAILED');
  const changes = [];
  for (const { node, field } of targets) {
    let verdict;
    try {
      verdict = classify(node.text, field);
    } catch {
      throw new Rejection('CLASSIFICATION_FAILED');
    }
    if (verdict === 'allow') continue;
    check(verdict === 'replace-field' && mode === 'deterministic-redact' &&
      node.text !== placeholder, 'RISK_BLOCKED');
    changes.push(node);
  }
  return changes;
}

function rewrite(bytes, changes) {
  const segments = [];
  let start = 0;
  for (const node of changes) {
    segments.push(bytes.subarray(start, node.start), replacement);
    start = node.start + node.raw.length;
  }
  segments.push(bytes.subarray(start));
  return Buffer.concat(segments);
}

// 二次解析后从新位置逆向核对所有间隙，包含历史、字段名、数组界限和尾部字节。
function verifyRewrite(before, after, original, updated, changes) {
  check(original.length === updated.length, 'REWRITE_FAILED');
  const changed = new Set(changes);
  let left = 0;
  let right = 0;
  for (let i = 0; i < original.length; i++) {
    const prev = original[i].node;
    const next = updated[i].node;
    check(original[i].field === updated[i].field &&
      before.subarray(left, prev.start).equals(after.subarray(right, next.start)) &&
      next.raw.equals(changed.has(prev) ? replacement : prev.raw), 'REWRITE_FAILED');
    left = prev.start + prev.raw.length;
    right = next.start + next.raw.length;
  }
  check(before.subarray(left).equals(after.subarray(right)), 'REWRITE_FAILED');
}

export function inspectEnvelope(bytes, supplied) {
  try {
    const options = Object.freeze({ ...supplied });
    const history = checkSession(options);
    check(Buffer.isBuffer(bytes) && bytes.length <= 1024 * 1024, 'LIMIT_EXCEEDED');
    const original = Buffer.from(bytes);
    let projection = project(original, options, history);
    const changes = classifyAll(projection.targets, options);
    let approved = original;
    if (changes.length) {
      approved = rewrite(original, changes);
      const next = project(approved, options, history);
      verifyRewrite(original, approved, projection.targets, next.targets, changes);
      check(classifyAll(next.targets, options).length === 0, 'REWRITE_FAILED');
      projection = next;
    }
    const pending = makeIntent(history, approved, projection.added, projection.model);
    return { ok: true, bytes: approved, pending };
  } catch (error) {
    return { ok: false, reason: error instanceof Rejection ? error.message : 'INVALID_STRUCTURE' };
  }
}
