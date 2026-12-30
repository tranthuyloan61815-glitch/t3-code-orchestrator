import { budgetStages, decision, exactFields, gate, limits, models, requireInput, warningRatio } from './policy.mjs';
import { checkHistory, isHash } from './tasks.mjs';
import { scanValue } from './safety.mjs';

const metrics = ['userTurns', 'assistantTurns', 'toolCalls', 'calls', 'inputTokens'];
const flags = ['sameSession', 'compacted', 'historyModified', 'automationFailed', 'evidenceComplete'];
const levels = ['ok', 'warn', 'rotate_required'];

const count = value => Number.isSafeInteger(value) && value >= 0;

// 输入为已经归属到同一会话的有效活动计数，用户轮次只计真实用户。
// 工程闭环和遗留数由监督器显式提供，缺失时不能自行推断已完成。
export function assessLifecycle(data) {
  const missing = Object.keys(limits).filter(key => !count(data[key]));
  if (data.handoffStatus !== undefined && !levels.includes(data.handoffStatus)) missing.push('handoffStatus');
  const serverFloor = data.handoffStatus === 'rotate_required' ? 1 : data.handoffStatus === 'warn' ? warningRatio : 0;
  // 只比较整数阈值。缺测不能掩盖已知预警、交接或硬停。
  const stage = budgetStages.find(([ratio]) => serverFloor >= ratio ||
    Object.entries(limits).some(([key, max]) => count(data[key]) && data[key] >= Math.round(max * ratio)));
  const budget = missing.length && (!stage || stage[0] < warningRatio) ? 'UNKNOWN' : stage?.[1] ?? 'NORMAL';
  const activityMet = count(data.assistantTurns) && count(data.toolCalls) &&
    data.assistantTurns + data.toolCalls >= 15;
  const completed = data.evidenceComplete === true && data.unresolvedIssues === 0 &&
    !data.automationFailed && !data.compacted && !data.historyModified && data.sameSession !== false;
  const hasUser = count(data.userTurns) && data.userTurns >= 1;
  return {
    budget, missing, activityMet,
    retire: hasUser && activityMet && completed,
    scoreEligible: hasUser && data.userTurns >= 2 && activityMet && completed,
  };
}

export function auditSession(data, history) {
  exactFields(data, [...metrics, ...flags, 'provider', 'models', 'taskHash'], ['handoffStatus']);
  requireInput(metrics.every(k => Number.isSafeInteger(data[k]) && data[k] >= 0));
  requireInput(flags.every(k => typeof data[k] === 'boolean'));
  requireInput(isHash(data.taskHash) && typeof data.provider === 'string');
  requireInput(Array.isArray(data.models) && data.models.length > 0 &&
    data.models.every(m => typeof m === 'string' && m.length > 0));
  requireInput(data.handoffStatus === undefined || levels.includes(data.handoffStatus));

  const reasons = scanValue([data, history]);
  reasons.push(...checkHistory(history, data.taskHash));
  if (!data.evidenceComplete) reasons.push('MISSING_EVIDENCE');
  if (!data.sameSession) reasons.push('SESSION_CHANGED');
  if (data.compacted) reasons.push('COMPACTED');
  if (data.historyModified) reasons.push('HISTORY_MODIFIED');
  if (data.automationFailed) reasons.push('AUTOMATION_FAILED');
  if (data.provider !== 'pirten') reasons.push('PROVIDER');
  if (data.models.some(m => !models.has(m))) reasons.push('MODEL');
  if (new Set(data.models).size > 1) reasons.push('MODEL_CHANGED');

  // 服务端枚举只能提高交接级别，不能把已越线的本地指标降级。
  let level = levels.indexOf(data.handoffStatus ?? 'ok');
  const triggers = [];
  for (const [key, max] of Object.entries(limits)) {
    if (data[key] > max) reasons.push('LIMIT_EXCEEDED');
    if (data[key] >= max * warningRatio) {
      level = Math.max(level, data[key] >= max ? 2 : 1);
      triggers.push(key);
    }
  }
  const details = { handoffStatus: levels[level], triggers };
  const gaps = [];
  if (data.userTurns < 2) gaps.push('USER_TURNS');
  if (data.assistantTurns + data.toolCalls < 15) gaps.push('ACTIVITY_COUNT');
  if (reasons.length) return gate([...reasons, ...gaps], details);
  if (level > 0) return decision('HANDOFF_NOW', gaps, details);
  if (gaps.length) return decision('NEED_SECOND_TURN', gaps, details);
  return gate([], details);
}
