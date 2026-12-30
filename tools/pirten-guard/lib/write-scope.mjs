// 只审计监督器提供的相对路径投影，不解析工作区中的真实文件或链接。
const device = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com\d|lpt\d)(?:\.|$)/i;
const kinds = ['add', 'modify', 'delete', 'move'];
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const ownerId = value => typeof value === 'string' && /^[\w-]{1,80}$/.test(value);

class ScopeFailure extends Error {}

function check(ok, reason = 'INVALID_INPUT') {
  if (!ok) throw new ScopeFailure(reason);
}

function pathKey(value, scope = false) {
  check(typeof value === 'string' && value.length <= 1024, 'INVALID_PATH');
  const path = value.normalize('NFKC').replaceAll('\\', '/').toLowerCase();
  const name = scope && path.endsWith('/') ? path.slice(0, -1) : path;
  const parts = name.split('/');
  check(parts.length <= 128 && parts.every(part => part && part === part.trim() && !part.endsWith('.') &&
    !device.test(part) && !/[\p{C}:*?"<>|~]/u.test(part)), 'INVALID_PATH');
  return path;
}

function validate(item, keys) {
  check(record(item));
  for (const key of Object.keys(item)) {
    if (['alias', 'reparse', 'symlink', 'hardlink'].includes(key)) check(item[key] === false, 'UNSAFE_ALIAS');
    else check(keys.includes(key));
  }
}

function permissions(grants) {
  const rules = [];
  for (const grant of grants) {
    validate(grant, ['owner', 'scope']);
    check(ownerId(grant.owner), 'MISSING_OWNER');
    check(Array.isArray(grant.scope) && grant.scope.length);
    for (const entry of grant.scope) {
      const key = pathKey(entry, true);
      const root = key.replace(/\/$/, '');
      check(rules.length < 1000);
      check(!rules.some(rule => rule.root === root || root.startsWith(rule.root + '/') ||
        rule.root.startsWith(root + '/')), 'OVERLAPPING_SCOPE');
      rules.push({ key, root, owner: grant.owner });
    }
  }
  check(rules.length > 0);
  return (path, owner) => {
    // 仅以斜线结束的授权表示目录；同名前缀和目录本身均不属于其子树。
    const rule = rules.find(({ key }) => key.endsWith('/') ? path.startsWith(key) : path === key);
    check(rule, 'OUT_OF_SCOPE');
    check(owner === undefined || rule.owner === owner, 'OWNER_MISMATCH');
    return rule.owner;
  };
}

function operation(item, authorize, event) {
  validate(item, ['op', 'path', 'to', 'owner']);
  check(kinds.includes(item.op) && (item.op === 'move') === Object.hasOwn(item, 'to'));
  if (event || Object.hasOwn(item, 'owner')) check(ownerId(item.owner), 'MISSING_OWNER');
  const path = pathKey(item.path);
  const owner = authorize(path, item.owner);
  const to = item.op === 'move' ? pathKey(item.to) : undefined;
  if (to !== undefined) {
    authorize(to, owner);
    check(to !== path && !to.startsWith(path + '/') && !path.startsWith(to + '/'), 'INVALID_MOVE');
  }
  return { op: item.op, path, to };
}

function audit(data) {
  validate(data, ['baseline', 'events', 'changes', 'grants']);
  check(['baseline', 'events', 'changes', 'grants'].every(key => Array.isArray(data[key]) && data[key].length <= 10000));
  const authorize = permissions(data.grants);
  const initial = new Set();
  const files = new Map();
  // 同一时刻的文件不能同时是另一个文件的父目录，删除最后一个子项后才释放目录占位。
  const children = new Map();
  function updateParents(path, delta) {
    for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) {
      const parent = path.slice(0, i);
      check(!files.has(parent), 'PATH_CONFLICT');
      const total = (children.get(parent) ?? 0) + delta;
      if (total) children.set(parent, total);
      else children.delete(parent);
    }
  }
  function add(path, file) {
    check(!children.has(path), 'PATH_CONFLICT');
    updateParents(path, 1);
    files.set(path, file);
  }
  for (const entry of data.baseline) {
    if (typeof entry !== 'string') validate(entry, ['path']);
    const path = pathKey(typeof entry === 'string' ? entry : entry.path);
    check(!initial.has(path), 'DUPLICATE_BASELINE');
    initial.add(path);
    add(path, { origin: path, modified: false });
  }

  // 逐次校验归属，即使同一路径最终被还原，也不能跳过中间写入。
  for (const event of data.events) {
    const { op, path, to } = operation(event, authorize, true);
    check(files.has(path) === (op !== 'add'), 'BASELINE_MISMATCH');
    if (op === 'add') add(path, { origin: null, modified: true });
    if (op === 'modify') files.get(path).modified = true;
    if (op === 'move') {
      check(!files.has(to), 'BASELINE_MISMATCH');
      add(to, files.get(path));
    }
    if (op === 'move' || op === 'delete') {
      updateParents(path, -1);
      files.delete(path);
    }
  }

  // 对账净变更；移动可由差异工具表示为一删一增。显式移动还须匹配来源身份。
  const pending = new Map();
  for (const path of initial) if (!files.has(path)) pending.set(path, 'delete');
  for (const [path, file] of files) {
    if (!initial.has(path)) pending.set(path, 'add');
    else if (file.modified || file.origin !== path) pending.set(path, 'modify');
  }
  function consume(path, op) {
    check(pending.get(path) === op, 'CHANGE_MISMATCH');
    pending.delete(path);
  }
  for (const item of data.changes) {
    const { op, path, to } = operation(item, authorize, false);
    if (op === 'move') {
      check(files.get(to)?.origin === path, 'CHANGE_MISMATCH');
      consume(path, 'delete');
      consume(to, 'add');
    } else consume(path, op);
  }
  check(pending.size === 0, 'CHANGE_MISMATCH');
}

// 返回固定分类，禁止将输入路径、归属标识或解析异常传给日志。
export function auditWrites(data) {
  try {
    audit(data);
    return { status: 'PASS', reasons: [] };
  } catch (error) {
    const reason = error instanceof ScopeFailure ? error.message : 'INVALID_INPUT';
    return { status: 'BLOCK_VIOLATION', reasons: [reason] };
  }
}
