// 经典脚本与原生模块共用实现，双击预览无需跨域加载本地模块。
(() => {
  const roleNames = Object.freeze({
    observer: '观察者', editor: '编辑者', operator: '操作者', approver: '审批者',
  });
  const hidden = '权限受限';
  const meters = ['calls', 'assistantTurns', 'inputTokens'];
  const fields = ['cycleId', 'policyVersion', 'risk', 'laneId'];
  const list = value => Array.isArray(value) ? value : [];
  const number = value => Number.isSafeInteger(value) && value >= 0;
  const choice = (value, values, fallback) => values.includes(value) ? value : fallback;

  function freeze(value) {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
    Object.values(value).forEach(freeze);
    return Object.freeze(value);
  }

  function permissions(role) {
    const run = role === 'operator';
    const approval = role === 'approver';
    return {
      scope: role === 'editor' || run || approval,
      run, approval, receipts: run || approval, export: run || approval,
    };
  }

  // 上游先按项目与角色签发投影。二次检查可见短文本，不复制任意对象和附加字段。
  function safeText(value, max = 160) {
    if (typeof value !== 'string' || !value.trim() || value.length > max) return false;
    const normalized = value.normalize('NFKC');
    return !/[\p{C}<>@\\]|[A-Za-z0-9_-]{48,}|\d{10,}|(?:secret|bearer|password|cookie|private.key|api.?key|access.?token|凭据|密码|私钥|密钥)/iu.test(normalized);
  }

  const summary = value => safeText(value) ? value : '摘要不可用';
  const id = value => safeText(value, 96) && !value.includes('/') ? value : null;
  const flag = value => typeof value === 'string' && /^[a-z][\w.-]{0,47}$/i.test(value) ? value : 'unknown';

  // 不从明细拼接导出。只接收服务端已复扫的摘要；任一行异常则整份拒绝。
  function exportSummary(view) {
    if (!permissions(view?.role).export) return null;
    const report = view.exportSummary;
    if (report?.rescanned !== true || !Array.isArray(report.entries) || !report.entries.length) return null;
    const entries = [];
    for (const entry of report.entries) {
      const { category, count, summary: text } = entry ?? {};
      if (!number(count) || !safeText(category, 48) || !safeText(text)) return null;
      if (!/^[\p{L}\p{N}_.-]+$/u.test(category) ||
          !/^[\p{L}\p{N} ，。；、：！？（）·.,_%-]+$/u.test(text)) return null;
      entries.push({ category, count, summary: text });
    }
    return freeze({ rescanned: true, entries });
  }

  function proof(raw, visible) {
    const status = choice(raw?.status, ['verified', 'failed'], 'unknown');
    return { status, summary: visible ? summary(raw?.summary) : hidden };
  }

  function meter(raw, visible) {
    if (!visible) return { status: 'unknown', reason: hidden };
    if (raw?.status !== 'measured' || !number(raw.used) || !number(raw.limit) || !raw.limit) {
      return { status: 'unknown', reason: raw?.status === 'unknown' ? summary(raw.reason) : '未收到有效计量' };
    }
    return { status: 'measured', used: raw.used, limit: raw.limit };
  }

  function countsOf(raw) {
    if (!number(raw?.terminated)) throw new TypeError('缺少有效的终止会话统计');
    if (raw.terminated === 0) return { terminated: 0, passed: 0, passRate: null };
    if (!number(raw.passed) || raw.passed > raw.terminated ||
        !Number.isFinite(raw.passRate) || raw.passRate < 0 || raw.passRate > 1) {
      throw new TypeError('服务端通过统计无效');
    }
    return { terminated: raw.terminated, passed: raw.passed, passRate: raw.passRate };
  }

  function locationOf(raw) {
    if (!id(raw?.cycleId) || !number(raw.seq)) return null;
    const location = { cycleId: raw.cycleId, seq: raw.seq };
    for (const key of ['nodeId', 'laneId', 'attemptId']) {
      if (raw[key] == null) continue;
      if (!id(raw[key])) return null;
      location[key] = raw[key];
    }
    return location;
  }

  function attemptOf(row) {
    const countedAsTerminated = row.countedAsTerminated === true;
    return {
      laneId: row.laneId, attemptId: row.attemptId, status: flag(row.status),
      engineering: flag(row.engineering), sessionVerdict: flag(row.sessionVerdict),
      countedAsTerminated, countedAsPassed: countedAsTerminated && row.countedAsPassed === true,
    };
  }

  function evidenceOf(rows, access, filters) {
    const seen = new Set();
    const events = [];
    for (const item of list(rows)) {
      const location = locationOf(item?.location);
      if (!location || !id(item.eventId)) continue;
      if (filters.cycleId && location.cycleId !== filters.cycleId) continue;
      if (filters.laneId && location.laneId !== filters.laneId) continue;
      const key = JSON.stringify([location.cycleId, item.eventId]);
      if (seen.has(key)) continue;
      seen.add(key);
      events.push({
        location, eventId: item.eventId,
        occurredAt: safeText(item.occurredAt, 40) && Number.isFinite(Date.parse(item.occurredAt)) ? item.occurredAt : '',
        reasonCode: summary(item.reasonCode), summary: summary(item.summary),
        authorizationBasis: access.approval ? summary(item.authorizationBasis) : hidden,
        intentReceiptDiff: access.receipts ? summary(item.intentReceiptDiff) : hidden,
      });
    }
    return events.sort((a, b) => (Date.parse(b.occurredAt) || 0) - (Date.parse(a.occurredAt) || 0)
      || b.location.seq - a.location.seq);
  }

  function handoffOf(row) {
    return {
      attemptId: row.attemptId, predecessorId: id(row.predecessorId),
      verifiedSections: Array.from({ length: 5 }, (_, i) => row.verifiedSections?.[i] === true),
      stopReceipt: choice(row.stopReceipt, ['pending', 'confirmed'], 'unknown'),
      outcome: choice(row.outcome, ['passed', 'retired', 'failed'], 'pending'),
    };
  }

  function createViewModel(input) {
    if (!id(input?.projectId) || typeof input.role !== 'string' || !Object.hasOwn(roleNames, input.role)) {
      throw new TypeError('需要已授权的项目和审计角色');
    }
    const access = permissions(input.role);
    const filters = Object.fromEntries(fields.map(key => {
      const value = input.filters?.[key] ?? null;
      if (value !== null && !id(value)) throw new TypeError('审计筛选条件无效');
      return [key, value];
    }));
    const attempts = list(input.attempts).filter(row => id(row?.laneId) && id(row.attemptId)
      && (!filters.laneId || row.laneId === filters.laneId)).map(attemptOf);
    const evidence = evidenceOf(input.evidence, access, filters);
    const selection = evidence.find(item => item.location.cycleId === input.selection?.cycleId &&
      item.location.seq === input.selection.seq)?.location ?? null;
    return freeze({
      projectId: input.projectId, role: input.role, filters, selection,
      proofs: [0, 1, 2].map(i => proof(input.proofs?.[i], [access.scope, access.run, access.receipts][i])),
      reservation: proof(input.reservation, access.scope), route: proof(input.route, access.run),
      budget: Object.fromEntries(meters.map(key => [key, meter(input.budget?.[key], access.run)])),
      counts: countsOf(input.counts), attempts,
      handoffs: access.receipts ? list(input.handoffs).filter(row => id(row?.attemptId)).map(handoffOf) : [],
      evidence, exportSummary: exportSummary(input),
    });
  }

  globalThis[Symbol.for('t3.audit.model')] = Object.freeze({
    roleNames, permissions, createViewModel, exportSummary, freeze,
  });
})();
