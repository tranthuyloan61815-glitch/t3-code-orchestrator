export const models = new Set(['gpt-6.3-astra', 'gpt-6.2-sol']);
export const limits = { calls: 100, assistantTurns: 100, inputTokens: 250000 };
export const warningRatio = 0.75;
export const budgetStages = Object.freeze([
  [1, 'HARD_STOP'], [0.85, 'RELAY_85'], [warningRatio, 'WARN_75'], [0.70, 'CHECKPOINT_70'],
].map(stage => Object.freeze(stage)));

const actions = {
  PASS: '本地检查通过，仍须核对真实工程与运行证据。',
  KEEP_NEON: '短活或工程闭环不明确，留给 Neon。',
  NEED_SECOND_TURN: '轮次不足。仅在有实质工程需要时复查原会话，不补造轮次。',
  HANDOFF_NOW: '停止扩展并交接；达到硬限时旧会话不得再调用。',
  BLOCK_VIOLATION: '停止自动化，核对原因码，禁止自动重试。',
};

export function decision(status, reasons = [], details = {}) {
  return { status, action: actions[status], reasons: [...new Set(reasons)], ...details };
}

export function gate(reasons, details) {
  return decision(reasons.length ? 'BLOCK_VIOLATION' : 'PASS', reasons, details);
}

export function requireInput(condition) {
  if (!condition) throw new TypeError('输入格式无效或证据不完整');
}

export function exactFields(data, required, optional = []) {
  requireInput(data && typeof data === 'object' && !Array.isArray(data));
  requireInput(required.every(key => Object.hasOwn(data, key)));
  requireInput(Object.keys(data).every(key => required.includes(key) || optional.includes(key)));
}
