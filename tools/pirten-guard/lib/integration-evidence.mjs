import { isDeepStrictEqual } from 'node:util';
import { exactFields, requireInput } from './policy.mjs';
import { isHash } from './tasks.mjs';

// 每次进门（含返工）都重新取证。此对象可直接投影到快照的 gates。
export function emptyGates() {
  return {
    writeAudit: 'PENDING', build: 'PENDING', smoke: 'PENDING',
    checkedTree: null, commit: 'PENDING', commitId: null,
  };
}

export function isId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);
}

// 路径实体、写入归属和既有用户改动由写集审计器核实；这里复核用于集成的显式清单。
function pathKey(path) {
  requireInput(typeof path === 'string' && path.length <= 512 && path === path.normalize('NFKC'));
  requireInput(!/[:*?"<>|\\\x00-\x1f\x7f]/.test(path));
  const key = path.toLowerCase();
  for (const part of key.split('/')) {
    requireInput(part && part.trim() === part && !part.endsWith('.'));
    requireInput(part !== '.git' && part !== '.pirten-autopilot');
  }
  return key;
}

export function integrationScope(lanes) {
  const roots = new Set();
  for (const { scope } of lanes) {
    requireInput(Array.isArray(scope) && scope.length > 0 && scope.length <= 100);
    for (const path of scope) {
      const key = pathKey(path);
      requireInput(!roots.has(key));
      roots.add(key);
    }
  }
  for (const key of roots) {
    for (let i = key.indexOf('/'); i !== -1; i = key.indexOf('/', i + 1)) {
      requireInput(!roots.has(key.slice(0, i)));
    }
  }
  return roots;
}

function manifest(paths) {
  requireInput(Array.isArray(paths));
  const keys = new Set();
  for (const path of paths) {
    const key = pathKey(path);
    requireInput(!keys.has(key));
    keys.add(key);
  }
  return Object.freeze([...paths].sort());
}

function samePaths(left, right) {
  return left.length === right.length && left.every((path, i) => path === right[i]);
}

// writtenPaths 包含写后复原和重命名两端，changedPaths 只含待提交的净变更。
export function inspectEvidence(snapshot, context, scope, previous) {
  exactFields(snapshot, [
    'fence', 'baseRevision', 'tree', 'writeAudit', 'writtenPaths', 'changedPaths', 'commitAuthorized',
  ]);
  if (snapshot.fence !== context.fence || snapshot.baseRevision !== context.baseRevision) {
    return { reason: 'STATE' };
  }
  if (snapshot.writeAudit === 'FAIL') return { reason: 'SCOPE' };
  requireInput(snapshot.writeAudit === 'PASS' && isHash(snapshot.tree) &&
    typeof snapshot.commitAuthorized === 'boolean');
  const written = manifest(snapshot.writtenPaths);
  const paths = manifest(snapshot.changedPaths);
  const observed = new Set(written);
  for (const path of written) {
    let key = pathKey(path);
    while (!scope.has(key)) {
      const index = key.lastIndexOf('/');
      if (index < 0) return { reason: 'SCOPE' };
      key = key.slice(0, index);
    }
  }
  if (paths.some(path => !observed.has(path))) return { reason: 'SCOPE' };
  if (previous && (snapshot.tree !== previous.tree || !samePaths(paths, previous.paths) ||
      !samePaths(written, previous.written))) return { reason: 'STATE' };
  // 本轮中只允许收紧授权，防止后来的许可覆盖此前已撤回的决定。
  const commitAuthorized = (previous ?? context).commitAuthorized && snapshot.commitAuthorized;
  return { tree: snapshot.tree, written, paths, commitAuthorized };
}

export function checkReceipt(receipt, checkedTree) {
  exactFields(receipt, ['ok', 'tree'], ['reason']);
  requireInput(isHash(receipt.tree));
  if (receipt.tree !== checkedTree) return 'STATE';
  if (receipt.ok === true && !Object.hasOwn(receipt, 'reason')) return null;
  // 这里只分类本次动作；返工次数和熔断由控制面归并回执时决定。
  if (receipt.ok === false && receipt.reason === 'ENGINEERING') return 'ENGINEERING';
  return 'GATE';
}

// 构建首次产生目标树，冒烟必须沿用领票时的构建树。熔断后不能再从已清空的门禁取证。
export function isEngineeringFailure(kind, result, checkedTree) {
  const tree = result?.gates?.checkedTree;
  if (!isHash(tree) || (kind !== 'BUILD' && kind !== 'SMOKE')) return false;
  if ((kind === 'SMOKE' || checkedTree !== null) && checkedTree !== tree) return false;
  return isDeepStrictEqual(result, {
    ok: false, reason: 'ENGINEERING',
    gates: {
      ...emptyGates(), writeAudit: 'PASS', checkedTree: tree,
      build: kind === 'BUILD' ? 'FAIL' : 'PASS', smoke: kind === 'BUILD' ? 'PENDING' : 'FAIL',
    },
  });
}

export function commitReceipt(receipt, target) {
  if (receipt?.ok === false) return 'GATE';
  exactFields(receipt, ['ok', 'baseRevision', 'tree', 'paths', 'commitId']);
  requireInput(receipt.ok === true && isHash(receipt.tree) && isId(receipt.commitId));
  if (receipt.baseRevision !== target.baseRevision || receipt.tree !== target.checkedTree) return 'STATE';
  if (!samePaths(manifest(receipt.paths), target.paths)) return 'SCOPE';
  return null;
}
