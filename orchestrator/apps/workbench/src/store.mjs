(() => {
  const api = globalThis[Symbol.for('t3.workbench.v1')];
  const { freeze, builtins, roles, limits, ref, same, strings, unique, modelNodes, scrub, card, checkBlueprint,
    copyBlueprint, previewImport, makeDraft, editDraft, validateDraft, draftPreview, steps } = api;

  const sections = freeze({ recent: '最近使用', builtin: '内置模板', team: '团队蓝图', presets: '角色预设', archived: '归档版本', favorites: '我的收藏' });
  const examples = [
    { id: 'local', name: '示例项目', baseline: 'main · 本地示例', environment: '本地沙盒' },
    { id: 'lab', name: '实验项目', baseline: 'dev · 本地示例', environment: '实验沙盒' },
  ];
  const starterPresets = Object.entries(roles).map(([role, title]) => ({
    id: 'role-' + role, revision: 1, name: title + '助手', role, tags: [title],
    goal: { Planner: '拆分独立任务', Worker: '在约定范围内实现变更', Reviewer: '只读检查变更与证据' }[role],
    promptTemplate: title + '并归纳证据', acceptance: ['列出验证结果和未覆盖项'], budgetPolicy: limits,
  }));
  const validRef = value => typeof value?.id === 'string' && !!value.id.trim() && Number.isSafeInteger(value.revision) && value.revision > 0;
  function location(value) {
    if (!value || typeof value.cycleId !== 'string' || !Number.isSafeInteger(value.seq)) return null;
    const result = { cycleId: value.cycleId, seq: value.seq };
    for (const key of ['nodeId', 'laneId', 'attemptId']) if (typeof value[key] === 'string') result[key] = value[key];
    return result;
  }

  function catalog(project, templates, blueprints) {
    const local = item => item && (item.projectId === undefined || item.projectId === project.id);
    const result = builtins.map(item => card(item, project));
    for (const t of templates.filter(local)) {
      if (!validRef(t) || !validRef(t.blueprintRef) || t.source !== 'team' || typeof t.name !== 'string' ||
          builtins.some(b => b.id === t.id) || result.some(item => same(item, t))) continue;
      const docs = blueprints.filter(bp => local(bp) && same(t.blueprintRef, bp));
      let blueprint = null;
      if (docs.length === 1) {
        try { blueprint = copyBlueprint(checkBlueprint(docs[0].blueprint)); } catch { /* 保留不可用版本的位置。 */ }
      }
      result.push(card({ ...ref(t), name: t.name, source: 'team', blueprintRef: ref(t.blueprintRef),
        archived: t.archived === true, tags: strings(t.tags ?? blueprint?.tags), risk: t.risk ?? '未知',
        description: t.description ?? '团队共享蓝图', guidance: '使用固定蓝图版本创建独立草稿。',
        requirements: strings(t.requirements), missingCapabilities: strings(t.missingCapabilities),
        baselineRequirement: t.baselineRequirement ?? '当前项目的可达基线', versionDiff: strings(t.versionDiff),
        lastRun: location(t.lastRun), blueprint }, project));
    }
    return result;
  }

  function initialize(input) {
    const project = { id: input.id, name: input.name ?? input.id, environment: input.environment ?? '本地',
      baseline: input.baseline ?? '', mode: input.mode === 'real' ? 'real' : 'mock',
      capabilities: strings(input.capabilities), drafts: [], recent: [], favorites: [],
      presets: (input.presets ?? starterPresets)
        .filter(v => validRef(v) && (!v.projectId || v.projectId === input.id) && Object.hasOwn(roles, v.role))
        .map(v => ({ ...ref(v), role: v.role, name: v.name, tags: strings(v.tags), goal: v.goal,
          acceptance: strings(v.acceptance), promptTemplate: scrub(v.promptTemplate), budgetPolicy: scrub(v.budgetPolicy) })),
    };
    project.catalog = catalog(project, input.templates ?? [], input.blueprints ?? []);
    return project;
  }
  const currentProject = state => state.projects.find(p => p.id === state.projectId);
  const currentDraft = state => currentProject(state).drafts.find(d => d.id === state.draftId) ?? null;
  const selected = state => currentProject(state).catalog.find(t => same(t, state.selectedTemplate));
  function matches(item, search, f) {
    const keys = [item.name, item.id, item.description, ...item.tags, ...(item.models ?? []),
      ...(item.roles ?? [item.role]).map(role => roles[role])].join(' ').toLowerCase();
    return search.trim().toLowerCase().split(/\s+/).every(word => keys.includes(word))
      && (!f.tag || item.tags.includes(f.tag)) && (!f.role || (item.roles ?? [item.role]).includes(f.role))
      && (!f.model || item.models?.includes(f.model)) && (!f.risk || f.risk === item.risk)
      && (!f.parallelism || Number(f.parallelism) === item.laneCount);
  }
  function visible(state) {
    const project = currentProject(state);
    const items = project.catalog.filter(item => {
      if (state.section === 'archived') return item.archived;
      if (state.section === 'recent' || state.section === 'favorites') return project[state.section].some(v => same(v, item));
      return !item.archived && item.source === state.section;
    });
    if (state.section === 'recent') {
      const rank = t => project.recent.findIndex(r => same(t, r));
      items.sort((a, b) => rank(a) - rank(b));
    }
    return items.filter(item => matches(item, state.search, state.filters));
  }
  const visiblePresets = state => currentProject(state).presets.filter(p => matches(p, state.search, state.filters));
  function selectWorkbench(state) {
    const project = currentProject(state), item = selected(state), draft = currentDraft(state);
    const templates = visible(state).map(t => ({
      ...ref(t), name: t.name, source: t.source, ...(t.blueprintRef ? { blueprintRef: t.blueprintRef } : {}),
      laneCount: t.laneCount, exclusiveScopeCount: t.exclusiveScopeCount, gates: t.gates,
      missingCapabilities: t.missingCapabilities,
    }));
    return freeze({
      projectId: project.id, environment: project.environment, baseline: project.baseline, mode: project.mode,
      search: state.search, templates, selectedTemplate: state.selectedTemplate,
      versionDiff: item?.versionDiff ?? [], lastRun: item?.lastRun ?? null,
      preview: draft ? draftPreview(draft, project, state.validatedRevision === draft.revision, state.preflight) : null,
    });
  }

  const blank = () => ({ draftId: null, step: 0, validatedRevision: null, preflight: null,
    history: [], future: [], simulation: null, importDialog: null, preset: null, notice: '', issues: [] });
  const initialView = () => ({ ...blank(), section: 'builtin', filters: {}, search: '', selectedTemplate: null });
  function createStore(options = {}) {
    const projects = structuredClone(options.projects ?? examples).map(initialize);
    if (!projects.length || projects.some(p => !p.id || typeof p.id !== 'string') ||
        new Set(projects.map(p => p.id)).size !== projects.length) throw new Error('项目标识必须非空且唯一');
    let state = freeze({ ...initialView(), projects, projectId: options.projectId ?? projects[0].id,
      selectedTemplate: ref(builtins[0]) });
    if (!currentProject(state)) throw new Error('找不到当前项目');
    let nextId = 1;
    const listeners = new Set();
    const getState = () => state;
    const subscribe = listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    function update(partial, patch) {
      const next = patch ? { ...partial, projects: state.projects.map(p =>
        p.id === state.projectId ? { ...p, ...patch } : p) } : partial;
      state = freeze({ ...state, ...next });
      for (const listener of [...listeners]) listener(state);
      return state;
    }
    function dispatch(action) {
      const p = currentProject(state), d = currentDraft(state), chosen = selected(state);
      if (!action || (action.projectId !== undefined && action.projectId !== p.id && action.type !== 'switchProject')) return state;
      if (action.draftId !== undefined && action.draftId !== d?.id && action.type !== 'openDraft') return state;
      const notice = message => update({ notice: message });
      const replace = draft => p.drafts.map(v => v.id === draft.id ? draft : v);
      function create(item) {
        if (!item?.blueprint) return notice('所选模板或指定蓝图版本不可用，请重新选择。');
        const draft = makeDraft(item, p, 'draft-' + nextId++);
        const recent = item.source ? [ref(item), ...p.recent.filter(t => !same(t, item))].slice(0, 12) : p.recent;
        return update({ ...blank(), draftId: draft.id, selectedTemplate: draft.templateRef,
          notice: '已创建模拟草稿，请重新确认范围与权限。' }, { drafts: [draft, ...p.drafts], recent });
      }
      function change(value, history = [...state.history, d].slice(-40), future = []) {
        if (value === d) return state;
        const next = { ...value, revision: d.revision + 1 };
        return update({ history, future, issues: [], preflight: null, validatedRevision: null, simulation: null,
          preset: null, notice: state.validatedRevision ? '内容已修改，上次校验已过期。' : '' }, { drafts: replace(next) });
      }

      switch (action.type) {
        case 'switchProject':
          if (action.projectId === p.id || !state.projects.some(v => v.id === action.projectId)) return state;
          return update({ ...initialView(), projectId: action.projectId });
        case 'refresh': {
          if (action.projectId !== p.id) return state;
          const next = catalog(p, action.templates ?? [], action.blueprints ?? []);
          const missing = state.selectedTemplate && !next.some(t => same(t, state.selectedTemplate) && t.blueprint);
          return update({ preflight: null, notice: missing ? '原版本已不可用，复制被阻止。' : '' }, { catalog: next });
        }
        case 'section':
          return Object.hasOwn(sections, action.section)
            ? update({ ...blank(), section: action.section, selectedTemplate: null, filters: {}, search: '' }) : state;
        case 'search': return update({ search: String(action.value ?? '') });
        case 'filter':
          return ['tag', 'role', 'model', 'parallelism', 'risk'].includes(action.key)
            ? update({ filters: { ...state.filters, [action.key]: String(action.value ?? '') } }) : state;
        case 'clearFilters': return update({ filters: {}, search: '' });
        case 'select':
          return p.catalog.some(t => same(t, action)) ? update({ ...blank(), selectedTemplate: ref(action) }) : state;
        case 'favorite':
          if (!p.catalog.some(t => same(t, action))) return state;
          return update({}, { favorites: p.favorites.some(t => same(t, action))
            ? p.favorites.filter(t => !same(t, action)) : [...p.favorites, ref(action)] });
        case 'copy': return create(action.id === undefined ? chosen : p.catalog.find(t => same(t, action)));
        case 'openDraft': {
          const draft = p.drafts.find(v => v.id === action.draftId);
          return draft ? update({ ...blank(), draftId: draft.id, selectedTemplate: draft.templateRef }) : state;
        }

        case 'openImport': return update({ importDialog: { format: 'json', input: '', result: null }, notice: '' });
        case 'importText': {
          if (!state.importDialog) return state;
          const { input, format } = state.importDialog;
          return update({ importDialog: { input: action.input ?? input, format: action.format ?? format, result: null } });
        }
        case 'previewImport': {
          const dialog = state.importDialog;
          if (!dialog) return state;
          const result = previewImport(action.input ?? dialog.input, action.format ?? dialog.format);
          return update({ importDialog: { format: action.format ?? dialog.format, input: result.input, result } });
        }
        case 'confirmImport': {
          const result = state.importDialog?.result;
          if (!result?.ok || result.readOnly) return state;
          return create({ blueprint: result.preview, missingCapabilities: result.missingCapabilities });
        }
        case 'escape':
          if (state.importDialog) return update({ importDialog: null });
          if (state.preset) return update({ preset: null });
          return update({ ...blank(), selectedTemplate: d ? d.templateRef : null });
      }
      if (!d) return state;
      switch (action.type) {
        case 'edit': return change(editDraft(d, action));
        case 'undo':
          return state.history.length ? change(state.history.at(-1), state.history.slice(0, -1), [d, ...state.future]) : state;
        case 'redo':
          return state.future.length ? change(state.future[0], [...state.history, d], state.future.slice(1)) : state;
        case 'save':
          options.onSave?.(d);
          return notice('草稿已保留在当前项目内存中 · 版本 ' + d.revision);
        case 'previous': return update({ step: Math.max(0, state.step - 1), notice: '' });
        case 'goTo':
          return Number.isInteger(action.step) && action.step >= 0 && action.step <= state.step
            ? update({ step: action.step }) : state;
        case 'next':
        case 'validate': {
          const all = validateDraft(d);
          const final = action.type === 'validate' || state.step >= steps.length - 2;
          const issues = final ? all : all.filter(issue => issue.step <= state.step);
          if (issues.length) return update({ issues, step: issues[0].step, validatedRevision: null,
            preflight: null, simulation: null, notice: '还有 ' + issues.length + ' 项待补齐。' });
          if (!final) return update({ step: state.step + 1, issues: [], notice: '' });
          const check = options.preflight?.(d);
          if (currentDraft(state) !== d) return state;
          const preflight = check?.enabled === true && typeof options.onStart === 'function'
            ? { enabled: true } : { enabled: false, reason: check?.reason ?? '等待项目预检与独立授权' };
          return update({ step: 4, issues: [], validatedRevision: d.revision, preflight,
            notice: '本地校验通过，待核对最终差异。' });
        }
        case 'simulate': {
          const eligibility = selectWorkbench(state).preview.simulate;
          if (!eligibility.enabled) return notice(eligibility.reason);
          return update({ simulation: { mode: 'mock', revision: d.revision, laneCount: d.rows.length,
            nodes: d.blueprint.nodes.map(n => n.name) }, notice: '模拟展开完成，仅预览流程，无实际派发。' });
        }
        case 'start': {
          if (state.importDialog || state.step !== 4) return state;
          const eligibility = selectWorkbench(state).preview.start;
          if (!eligibility.enabled) return notice(eligibility.reason);
          update({ preflight: null, notice: '已提交启动意图，等待服务端确认。' });
          options.onStart(d);
          return state;
        }
        case 'previewPreset': {
          const preset = p.presets.find(v => same(v, action));
          const node = modelNodes(d.blueprint).find(n => n.id === action.nodeId && n.type === preset?.role);
          return node ? update({ preset: { ...ref(preset), nodeId: node.id } }) : state;
        }
        case 'applyPreset': {
          const preset = p.presets.find(v => same(v, state.preset));
          if (!preset || !action.fields?.length) return state;
          const next = structuredClone(d);
          const node = next.blueprint.nodes.find(n => n.id === state.preset.nodeId);
          const fields = action.fields;
          if (fields.includes('goal')) next.goal = preset.goal;
          if (fields.includes('acceptance')) next.acceptance = preset.acceptance.join('\n');
          for (const key of ['promptTemplate', 'budgetPolicy']) if (fields.includes(key)) node[key] = structuredClone(preset[key]);
          node.presetRef = ref(preset);
          next.scopeConfirmed = next.permissionsConfirmed = false;
          return change(next);
        }
        default: return state;
      }
    }
    return Object.freeze({ getState, subscribe, dispatch });
  }

  Object.assign(api, { createStore, selectWorkbench, currentProject, currentDraft, selected, visible, visiblePresets, sections });
})();
