(() => {
  const api = globalThis[Symbol.for('t3.workbench.v1')];
  const { ref, limits, freeze, lanes, strings, unique, copyBlueprint, buildBlueprint, permissionChanges, modelNodes } = api;
  const steps = freeze(['目标', '分路与模型', '读写集', '门禁与预算', '校验']);
  const splitPaths = text => String(text).split(/[\n,，]/).map(v => v.trim()).filter(Boolean);
  const validText = s => typeof s === 'string' && !!s.trim() && s !== 'mock-placeholder';
  function vars(bp) {
    const entries = Array.isArray(bp.variables) ? bp.variables.map(v => typeof v === 'string' ? v : v?.name ?? v?.id)
      : Object.keys(bp.variables ?? {});
    return unique(entries.filter(validText));
  }
  function makeDraft(item, project, id) {
    const blueprint = copyBlueprint(item.blueprint);
    const rows = lanes(blueprint);
    const review = rows.every(n => n.type === 'Reviewer');
    return {
      id, revision: 1, projectId: project.id, baseline: project.baseline, mode: 'mock',
      templateRef: item.source ? ref(item) : null, blueprintRef: item.blueprintRef ? ref(item.blueprintRef) : null,
      missingCapabilities: [...item.missingCapabilities], blueprint,
      goal: '', acceptance: '', strategy: review || item.id === 'quick-fix' ? 'general' : 'engineering',
      bindings: Object.fromEntries(vars(blueprint).map(name => [name, ''])),
      review, scopeConfirmed: false, permissionsConfirmed: false, budget: { ...limits },
      rows: rows.map(n => ({ id: n.id, model: n.model ?? '', read: strings(n.readScope).join(', '),
        write: strings(n.writeScope).join(', ') })),
    };
  }

  function editDraft(draft, { field, value, index, key }) {
    const text = String(value ?? '');
    const d = structuredClone(draft);
    if (field === 'goal' || field === 'acceptance') d[field] = text;
    else if (field === 'strategy' && ['general', 'engineering'].includes(value) && (!d.review || value === 'general')) d.strategy = value;
    else if (field === 'binding' && Object.hasOwn(d.bindings, key)) d.bindings[key] = text;
    else if (field === 'budget' && Object.hasOwn(limits, key)) d.budget[key] = Number(text);
    else if (field === 'scopeConfirmed' || field === 'permissionsConfirmed') {
      d[field] = value === true;
      if (!d.scopeConfirmed) d.permissionsConfirmed = false;
      return d;
    } else if (field === 'count' && d.templateRef?.id === 'unattended-16') {
      const count = Number(value);
      if (!Number.isInteger(count) || count < 1 || count > 16 || count === d.rows.length) return draft;
      const bp = buildBlueprint(2, count);
      const old = new Map(d.blueprint.nodes.map(n => [n.id, n]));
      d.rows = lanes(bp).map((node, i) => d.rows[i] ?? { id: node.id, model: node.model, read: '', write: '' });
      bp.nodes = bp.nodes.map(n => n.type === 'Worker' && old.has(n.id) ? old.get(n.id) : n);
      d.blueprint = bp;
    } else if (['model', 'read', 'write'].includes(field) && Number.isInteger(index) && d.rows[index]) {
      if (field === 'write' && d.review) return draft;
      d.rows[index][field] = text;
      const node = lanes(d.blueprint)[index];
      if (field === 'model') node.model = text;
      else node[field + 'Scope'] = splitPaths(text);
    } else return draft;
    d.scopeConfirmed = false;
    d.permissionsConfirmed = false;
    return d;
  }

  // 这里只做即时路径提示。别名、真实目录实体和占用仍须由项目预检判定。
  function normalized(path) {
    const value = path.replaceAll('\\', '/').normalize('NFC').toLowerCase().replace(/\/$/, '');
    if (/[<>:"|?*\u0000-\u001f]/.test(value) || value.split('/').some(p => !p || /[. ]$/.test(p) || p === '.git')) return null;
    return value;
  }
  function validateDraft(d) {
    const issues = [];
    const issue = (step, field, message, extra = {}) => issues.push({ step, field, message, ...extra });
    if (!validText(d.goal)) issue(0, 'goal', '填写任务目标');
    if (!validText(d.acceptance)) issue(0, 'acceptance', '填写验收方案');
    for (const [key, val] of Object.entries(d.bindings)) if (!validText(val)) issue(0, 'binding', '绑定变量：' + key, { key });
    if (d.review && new Set(d.rows.map(r => r.model.trim().toLowerCase())).size !== d.rows.length)
      issue(1, 'model', '交叉审查需使用不同模型', { index: 0 });
    for (const [index, row] of d.rows.entries()) {
      if (!validText(row.model)) issue(1, 'model', '第 ' + (index + 1) + ' 路缺少模型', { index });
      if (!splitPaths(d.review ? row.read : row.write).length)
        issue(2, d.review ? 'read' : 'write', '第 ' + (index + 1) + ' 路缺少' + (d.review ? '只读范围' : '独占写集'), { index });
    }
    const owners = [];
    for (const n of d.blueprint.nodes) {
      const index = d.rows.findIndex(row => row.id === n.id);
      for (const field of ['read', 'write']) {
        for (const path of strings(n[field + 'Scope'])) {
          const key = normalized(path);
          if (!key) issue(2, field, n.name + ' 的相对路径无效：' + path, { index });
          else if (field === 'write') owners.push({ key, index, node: n, path });
        }
      }
    }
    owners.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    const pathOwners = new Map();
    for (const entry of owners) {
      const { key, node, index, path } = entry;
      let ancestor = key;
      while (ancestor) {
        const other = pathOwners.get(ancestor);
        if (other && other.node !== node) {
          issue(2, 'write', other.node.name + ' 与 ' + node.name + ' 写集冲突：' + other.path + ' ↔ ' + path,
            { index: other.index, otherIndex: index, nodeIds: [other.node.id, node.id] });
          break;
        }
        const slash = ancestor.lastIndexOf('/');
        ancestor = slash < 0 ? '' : ancestor.slice(0, slash);
      }
      if (!pathOwners.has(key)) pathOwners.set(key, entry);
    }
    if (!d.scopeConfirmed) issue(2, 'scopeConfirmed', '须重新确认读写范围');
    for (const [key, max] of Object.entries(limits)) {
      if (!Number.isSafeInteger(d.budget[key]) || d.budget[key] <= 0 || d.budget[key] > max)
        issue(3, 'budget', '预算须为 1 至 ' + max + ' 的整数', { key });
    }
    if (!d.permissionsConfirmed) issue(3, 'permissionsConfirmed', '须复核权限差异');
    return freeze(issues.sort((a, b) => a.step - b.step));
  }

  function draftPreview(d, project, validated, preflight) {
    const missingInputs = validateDraft(d).map(i => i.message);
    const invalid = missingInputs.length || !validated;
    const permissionList = permissionChanges(d.blueprint);
    const blocked = reason => ({ enabled: false, reason });
    const start = invalid ? blocked(missingInputs[0] ?? '请重新校验当前版本')
      : !project.baseline || project.baseline !== d.baseline ? blocked('基线缺失或已变化')
      : d.missingCapabilities.length ? blocked('待补齐：' + d.missingCapabilities.join('、'))
      : project.mode !== 'real' ? blocked('模拟环境不允许真实启动')
      : preflight ?? blocked('等待项目预检与独立授权');
    return freeze({ goal: d.goal, permissionChanges: [...permissionList, '未授权本地提交与真实派发'],
      missingInputs, budgetCeiling: Object.entries(limits).every(([key, cap]) =>
        Number.isSafeInteger(d.budget[key]) && d.budget[key] > 0 && d.budget[key] <= cap) ? { ...d.budget } : null,
      simulate: invalid ? blocked(missingInputs[0] ?? '请先校验') : { enabled: true }, start });
  }
  Object.assign(api, { makeDraft, editDraft, validateDraft, draftPreview, steps });
})();
