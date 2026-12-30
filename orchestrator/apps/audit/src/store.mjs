(() => {
  const { createViewModel, freeze } = globalThis[Symbol.for('t3.audit.model')];
  const dimensions = ['projectId', 'cycleId', 'risk', 'policyVersion'];
  const distinct = values => [...new Set(values)];
  const field = (view, key) => key === 'projectId' ? view.projectId : view.filters[key];

  function buildHandoffChain(handoffs, attemptId) {
    const index = new Map();
    for (const row of handoffs) index.set(row.attemptId, index.has(row.attemptId) ? null : row);
    const seen = new Set();
    const rows = [];
    let issue = null;
    let cursor = attemptId;
    while (cursor != null) {
      if (seen.has(cursor)) { issue = '前序存在循环'; break; }
      if (!index.has(cursor)) { if (rows.length) issue = '前序证据缺失'; break; }
      const row = index.get(cursor);
      if (!row) { issue = '尝试重复登记'; break; }
      rows.push(row);
      seen.add(cursor);
      cursor = row.predecessorId;
    }
    return { rows: rows.reverse(), issue };
  }

  function lanesOf(view) {
    if (view.filters.laneId) return [view.filters.laneId];
    return distinct([null, ...view.attempts.map(row => row.laneId),
      ...view.evidence.map(row => row.location.laneId).filter(Boolean)]);
  }

  function filterLane(source, laneId) {
    if (laneId === source.filters.laneId) return source;
    const attempts = source.attempts.filter(row => row.laneId === laneId);
    const evidence = source.evidence.filter(row => row.location.laneId === laneId);
    const ids = new Set([...attempts, ...evidence.map(row => row.location)].map(row => row.attemptId));
    return {
      ...source, filters: { ...source.filters, laneId }, evidence, attempts,
      handoffs: source.handoffs.filter(row => ids.has(row.attemptId)),
      // 当前泳道没有单独签发的复扫摘要，不把全周期报告当作筛选结果。
      exportSummary: null,
    };
  }

  function createStore(input) {
    const sources = (Array.isArray(input) ? input : [input]).map(createViewModel);
    if (!sources.length || sources.some(view => view.role !== sources[0].role)) {
      throw new TypeError('同一审计工作区只接受一个已授权角色的快照');
    }
    const listeners = new Set();
    function open(source, laneId = source.filters.laneId) {
      const project = sources.filter(v => v.projectId === source.projectId);
      const options = Object.fromEntries(dimensions.map(key => [
        key, distinct((key === 'projectId' ? sources : project).map(view => field(view, key))),
      ]));
      options.laneId = lanesOf(source);
      const data = filterLane(source, laneId);
      const selection = data.evidence.find(row => row.location === data.selection)?.location ??
        data.evidence[0]?.location ?? null;
      const attemptId = selection?.attemptId ?? data.attempts[0]?.attemptId ?? data.handoffs[0]?.attemptId ?? null;
      return freeze({ view: { ...data, selection }, options, attemptId });
    }
    let current = sources[0];
    let state = open(current);

    function filter(key, value) {
      if (!Object.hasOwn(state.options, key) || !state.options[key].includes(value)) return state;
      if (field(state.view, key) === value) return state;
      if (key === 'laneId') return open(current, value);
      // 只切换至已签发的筛选组合，其他条件优先延用兼容的值。
      let matches = sources.filter(view => field(view, key) === value &&
        (key === 'projectId' || view.projectId === current.projectId));
      if (key !== 'projectId') {
        for (const other of dimensions) {
          const same = matches.filter(view => field(view, other) === field(current, other));
          if (same.length) matches = same;
        }
      }
      current = matches[0];
      return open(current);
    }

    function select(selection, attemptId = selection?.attemptId ?? null) {
      if (selection === state.view.selection && attemptId === state.attemptId) return state;
      return freeze({ ...state, view: { ...state.view, selection }, attemptId });
    }

    function reduce(action) {
      const { evidence, attempts, handoffs, selection } = state.view;
      switch (action?.type) {
        case 'filter': return filter(action.key, action.value);
        case 'reset':
          current = sources[0];
          return open(current);
        case 'event': {
          const event = evidence.find(row => row.eventId === action.eventId &&
            row.location.cycleId === action.cycleId);
          return event ? select(event.location) : state;
        }
        case 'attempt': {
          const chosen = action.attemptId;
          if (![...attempts, ...handoffs].some(row => row.attemptId === chosen)) return state;
          return select(evidence.find(row => row.location.attemptId === chosen)?.location ?? null, chosen);
        }
        case 'step': {
          if (!evidence.length || ![1, -1].includes(action.delta)) return state;
          const index = evidence.findIndex(row => row.location === selection);
          const next = Math.max(0, Math.min(index + action.delta, evidence.length - 1));
          return select(evidence[next].location);
        }
        case 'clear': return select(null);
        default: return state;
      }
    }

    return Object.freeze({
      getState: () => state,
      subscribe(listener) {
        if (typeof listener !== 'function') throw new TypeError('需要订阅回调');
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      dispatch(action) {
        const next = reduce(action);
        if (state !== next) {
          state = next;
          for (const listener of [...listeners]) listener(state);
        }
        return state;
      },
    });
  }
  globalThis[Symbol.for('t3.audit.store')] = Object.freeze({ createStore, buildHandoffChain });
})();
