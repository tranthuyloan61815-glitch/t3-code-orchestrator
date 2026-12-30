// 各模块也能作为本地经典脚本按序加载；入口在加载完毕后回收临时命名空间。
(() => {
  const api = globalThis[Symbol.for('t3.workbench.v1')] = {};
  function freeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      for (const item of Object.values(value)) freeze(item);
      Object.freeze(value);
    }
    return value;
  }

  const BUILTIN_TEMPLATES = freeze([
    { id: 'quick-fix', name: '单路快修', source: 'builtin', revision: 1 },
    { id: 'parallel-4', name: '4 路并行开发 + 串行构建', source: 'builtin', revision: 1 },
    { id: 'unattended-16', name: '16 路全自动无人值守闭环', source: 'builtin', revision: 1 },
    { id: 'cross-model-review', name: '多模型交叉审查', source: 'builtin', revision: 1 },
  ]);
  const descriptions = [
    ['聚焦单个缺陷，构建与冒烟后判定本地提交。', '短活走通用策略，完整工程才申请工程泳道。', '低', ['修复', '串行']],
    ['四个模块独立实现，汇合复核后串行构建。', '先划分四个独占写集，冲突时调整双方范围。', '中', ['并行', '构建']],
    ['按事件调度，预警接力，汇合集成后通知。', '最多 16 路，默认模拟。审批点始终由人工裁决。', '高', ['并行', '无人值守']],
    ['同一基线独立取证，保留分歧，交由人工裁决。', '只读复核，使用不同模型和通用策略，不计入工程泳道。', '低', ['只读', '复核']],
  ];
  const roles = freeze({ Planner: '规划', Worker: '实现', Reviewer: '复核' });
  const limits = freeze({ calls: 100, assistantTurns: 100, inputTokens: 250000 });
  const ref = ({ id, revision }) => ({ id, revision });
  const same = (a, b) => !!a && !!b && a.id === b.id && a.revision === b.revision;
  const strings = values => Array.isArray(values) ? values.filter(v => typeof v === 'string') : [];
  const unique = values => [...new Set(values.filter(Boolean))];
  const modelNodes = bp => bp.nodes.filter(n => Object.hasOwn(roles, n.type));
  const lanes = bp => {
    const workers = bp.nodes.filter(n => n.type === 'Worker');
    return workers.length ? workers : bp.nodes.filter(n => n.type === 'Reviewer');
  };
  const gateNames = { Gate: '构建与回归', SmokeTest: '冒烟', HumanApproval: '人工裁决', Commit: '本地提交判定' };
  const allowedTypes = new Set([...Object.keys(roles), ...Object.keys(gateNames),
    'Trigger', 'FanOut', 'Join', 'Notifier', 'Script', 'MCP']);

  // 只复制设计文档，不复制运行外壳。嵌套扩展、参数和选项同样不能恢复旧权限。
  const transient = /^(?:(?:last|active|current|bound|previous)?(?:run|runtime|execution|cycle|thread|childthread|session|lane|attempt|task|delivery|dispatch|action|approval|lease|grant|request|event|fence|receipt|evidence|operator|guardproof|preflight|admission|binding|permission|capabilityproof|routingevidence|metering)(?:s|id|ids|ref|refs|state|status|digest|binding|bindings|snapshot|context|proof|evidence|result|results|history)?|bindings|variabl[e]bindings|plandigest|baserevision|checkedtree|published|canstart|canrun|enabled|authorized|approved|confirmed|realmode|mock|allowreal|allowcommit|cancommit|canpublish|autostart|autoapprove|unattended|permissionsconfirmed|scopeconfirmed|writescopes?confirmed|clientrequestid|__proto__|prototype|constructor)$/;
  function scrub(value) {
    if (Array.isArray(value)) return value.map(scrub);
    if (!value || typeof value !== 'object') return value;
    const clean = {};
    for (const [key, item] of Object.entries(value)) {
      const k = key.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (k === 'proto' || transient.test(k) || /authoriz|authoris|approved|^allow|^grant|^can(?:dispatch|execute)|confirmed$/.test(k)) continue;
      if (k === 'mode' && item === 'real') continue;
      clean[key] = scrub(item);
    }
    return clean;
  }

  function copyBlueprint(input) {
    const result = {};
    for (const key of ['schemaVersion', 'name', 'tags', 'variables', 'supervisor', 'guardrails', 'canvas', 'nodes', 'edges', 'extensions']) {
      if (Object.hasOwn(input, key)) result[key] = scrub(input[key]);
    }
    for (const node of result.nodes) {
      if (node.type === 'Trigger') node.params = { kind: 'manual' };
      if (node.type === 'Commit') node.params = { ...node.params, paths: [], localOnly: true };
    }
    return result;
  }

  // 本地候选图用于预览和交接，发布前由正式编解码器与项目预检复核。
  function buildBlueprint(index, count) {
    const review = index === 3;
    const nodes = [], edges = [];
    let previous = [], column = 0;
    function stage(entries) {
      const ids = [];
      for (const [row, [type, name, params, id = type.toLowerCase()]] of entries.entries()) {
        const node = {
          id, type, name, params, position: { x: column * 220, y: row * 120 },
          readScope: [], writeScope: [], isolation: 'worktree', retryPolicy: { maxRetries: 0 },
          pirtenGuard: { mode: 'off' },
        };
        if (Object.hasOwn(roles, type)) Object.assign(node, {
          providerInstanceId: 'mock-placeholder', model: review && row ? '模型乙' : '模型甲',
          options: {}, promptTemplate: name, budgetPolicy: { ...limits },
        });
        nodes.push(node);
        ids.push(id);
        for (const source of previous) edges.push({
          id: source + '-' + id, source, target: id, sourceHandle: 'out', targetHandle: 'in',
        });
      }
      previous = ids;
      column++;
    }
    const add = (...entry) => stage([entry]);
    add('Trigger', '手动触发', { kind: 'manual' });
    if (!review) add('Planner', '规划', { output: 'tasks', maxTasks: count });
    if (count > 1) add('FanOut', '分流', { limit: count, joinId: 'join' });
    stage(Array.from({ length: count }, (_, i) => review
      ? ['Reviewer', '复核 ' + (i + 1), { reviewOf: ['trigger'], criteria: [], blocking: true }, 'review-' + (i + 1)]
      : ['Worker', '实现 ' + (i + 1), { acceptance: [], testRefs: [] }, 'worker-' + (i + 1)]));
    const targets = previous;
    if (count > 1) add('Join', '汇合', { fanOutId: 'fanout', waitFor: 'allRequired' });
    if (review) {
      add('HumanApproval', '人工裁决', { action: 'review', timeoutMs: 3600000, onTimeout: 'reject' });
    } else {
      if (index) add('Reviewer', '集成复核', { reviewOf: targets, criteria: [], blocking: true });
      add('Gate', '串行构建与回归', { checks: ['build', 'regression'], exclusive: true });
      add('SmokeTest', '本地冒烟', { suiteRef: 'mock-placeholder', exclusive: true });
      add('Commit', '本地提交判定', { paths: [], localOnly: true, messageTemplate: '' });
      if (index === 2) add('Notifier', '本地通知', { channelRef: 'local', event: 'completed', summaryOnly: true });
    }
    return {
      schemaVersion: 1, name: BUILTIN_TEMPLATES[index].name, tags: descriptions[index][3],
      variables: [], supervisor: { maxParallel: count }, guardrails: {},
      canvas: { viewport: { x: 0, y: 0, zoom: 1 }, groups: [] }, nodes, edges,
    };
  }

  const builtins = freeze(BUILTIN_TEMPLATES.map((meta, i) => {
    const [description, guidance, risk, tags] = descriptions[i];
    const blueprint = buildBlueprint(i, [1, 4, 16, 2][i]);
    const requirements = i === 2 ? ['无人值守授权', '看门狗', '真实计量', '三层证明']
      : i === 3 ? ['跨模型路由'] : ['路由证明'];
    return { ...meta, description, guidance, tags, risk, blueprint, requirements,
      baselineRequirement: '当前项目的可达基线', versionDiff: ['初始版本 · 手动触发'], lastRun: null };
  }));

  function gaps(bp) {
    return unique(bp.nodes.flatMap(n => {
      if (['Script', 'MCP', 'Notifier'].includes(n.type)) return [n.name + '：待核验工具绑定'];
      if (Object.hasOwn(roles, n.type) && !n.model) return [n.name + '：模型未绑定'];
      return [];
    }));
  }
  function card(item, project) {
    const bp = item.blueprint;
    const missingCapabilities = unique([
      ...item.requirements.filter(r => !project.capabilities.includes(r)),
      ...strings(item.missingCapabilities), ...(bp && item.source === 'team' ? gaps(bp) : []),
      ...(!bp ? ['指定蓝图版本不可用'] : []),
    ]);
    return { ...item, missingCapabilities,
      laneCount: bp ? lanes(bp).length : 0,
      exclusiveScopeCount: bp ? (item.source === 'builtin' ? bp.nodes.filter(n => n.type === 'Worker').length
        : unique(bp.nodes.flatMap(n => strings(n.writeScope))).length) : 0,
      gates: bp ? unique(bp.nodes.map(n => gateNames[n.type])) : [],
      roles: bp ? unique(modelNodes(bp).map(n => n.type)) : [],
      models: bp ? unique(modelNodes(bp).map(n => n.model)) : [],
    };
  }

  Object.assign(api, { freeze, BUILTIN_TEMPLATES, builtins, roles, limits, ref, same, strings, unique,
    modelNodes, lanes, gateNames, allowedTypes, copyBlueprint, buildBlueprint, card, gaps, scrub });
})();
