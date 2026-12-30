import { gate, limits, models, warningRatio } from './policy.mjs';
import { scan } from './safety.mjs';

const sections = [
  '任务目标与范围', '当前状态与已完成工作', '验证结果与复现步骤',
  '风险、阻塞与剩余预算', '下一步与接手指令',
].map((title, index) => '## ' + (index + 1) + '. ' + title);

export function auditHandoff(text) {
  const reasons = scan(text);
  const headings = [];
  let fence;
  let hasBody = false;
  for (const raw of text.replace(/<!--[\s\S]*?(?:-->|$)/g, '').split(/\r?\n/)) {
    const line = raw.trim();
    const marker = /^([~]{3,}|[\x60]{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && marker === line) fence = undefined;
    } else if (marker) {
      fence = marker;
    } else if (/^##\s/.test(line)) {
      if (headings.length && !hasBody) reasons.push('EMPTY_SECTION');
      headings.push(line);
      hasBody = false;
    } else if (headings.length && /[\p{L}\d]/u.test(line) && !line.startsWith('#')) {
      if (/【填写|^(?:待填(?:写)?|TODO|TBD|占位)[。.…]*$/i.test(line)) reasons.push('PLACEHOLDER');
      else hasBody = true;
    }
  }
  if (!hasBody) reasons.push('EMPTY_SECTION');
  if (fence || headings.length !== sections.length || sections.some((h, i) => headings[i] !== h)) {
    reasons.push('SECTION_LAYOUT');
  }
  return gate(reasons);
}

function installed(text) {
  const body = text.split('<!-- pirten-guard:v1:start -->');
  if (body.length !== 2) return false;
  const parts = body[1].split('<!-- pirten-guard:v1:end -->');
  const rules = [...parts[0].matchAll(/^(\d)\. (.+)$/gm)];
  const required = ['同一会话闭环', '范围互斥', '保留完整历史', '合规接入与失败即停', '保护数据', '提前交接'];
  return parts.length === 2 && rules.length === 6 &&
    required.every((title, i) => rules[i][1] === String(i + 1) && rules[i][2].includes(title)) &&
    sections.every(h => parts[0].includes(h));
}

const provider = 'model_providers.pirten';
const topKeys = ['model', 'model_provider', 'approvals_reviewer', 'model_context_window', 'model_auto_compact_token_limit'];
const providerKeys = ['base_url', 'wire_api', 'supports_websockets'];

// 仅支持脱敏配置投影的一行一键、普通表与简单标量，不把任意 TOML 当成已通过的配置。
// 非白名单键只识别行边界，不提取字段值；不支持的结构与重复键一律拒绝。
function projectConfig(text) {
  const values = new Map();
  const tables = new Set();
  const seen = new Set();
  let table = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (/"""|'''/.test(line)) return null;
    const header = /^\[([\w-]+(?:\.[\w-]+)*)\]\s*(?:#.*)?$/.exec(line);
    if (header) {
      table = header[1];
      if (tables.has(table)) return null;
      tables.add(table);
      continue;
    }
    const key = /^([\w-]+)\s*=/.exec(line)?.[1];
    if (!key || seen.has(table + ':' + key)) return null;
    seen.add(table + ':' + key);
    if (!/^[\w-]+\s*=\s*(?:"[^"\\]*"|'[^']*'|true|false|[+-]?(?:0|[1-9](?:_?\d)*))\s*(?:#.*)?$/.test(line)) return null;
    if (!(table === '' && topKeys.includes(key)) && !(table === provider && providerKeys.includes(key))) continue;
    const value = line.slice(line.indexOf('=') + 1).trimStart();
    const quoted = /^(?:"([^"]*)"|'([^']*)')/.exec(value);
    const scalar = value.split(/[\s#]/, 1)[0];
    values.set(key, quoted ? quoted[1] ?? quoted[2] :
      scalar === 'true' || scalar === 'false' ? scalar === 'true' : Number(scalar.replaceAll('_', '')));
  }
  return values;
}

// 仅核对监督器提供的脱敏投影，不在审计进程中发现端口、读取进程或探测网络。
function validEndpoint(endpoint, route) {
  if (route === undefined) return /^https:\/\/(?:api|free)\.pirten\.com\/v1\/?$/.test(endpoint);
  const keys = ['port', 'processId', 'expectedProcessId', 'upstream', 'http', 'websocket'];
  if (!route || typeof route !== 'object' || Array.isArray(route) ||
      Object.keys(route).length !== keys.length || !keys.every(key => Object.hasOwn(route, key))) return false;
  return Number.isInteger(route.port) && route.port > 0 && route.port <= 65535 &&
    endpoint === 'http://127.0.0.1:' + route.port + '/v1' &&
    Number.isSafeInteger(route.processId) && route.processId > 0 && route.processId === route.expectedProcessId &&
    route.upstream === 'https://api.pirten.com/v1' && route.http === true && route.websocket === true;
}

export function auditConfig(config, agents, route) {
  const values = projectConfig(config);
  const reasons = scan(agents);
  if (!installed(agents)) reasons.push('RULES_MISSING');
  if (!values) return gate([...reasons, 'UNSUPPORTED_CONFIG']);
  const checks = {
    REVIEWER: values.get('approvals_reviewer') === 'user',
    PROVIDER: values.get('model_provider') === 'pirten',
    MODEL: models.has(values.get('model')),
    ENDPOINT: validEndpoint(values.get('base_url'), route),
    WIRE_API: values.get('wire_api') === 'responses',
    WEBSOCKETS: values.get('supports_websockets') === true,
  };
  for (const [key, ok] of Object.entries(checks)) if (!ok) reasons.push(key);
  const window = values.get('model_context_window');
  const threshold = values.get('model_auto_compact_token_limit');
  // 指定哨值只豁免阈值与窗口的大小关系，窗口本身仍须容纳完整工程预算。
  if (!Number.isSafeInteger(window) || window <= limits.inputTokens ||
      !Number.isSafeInteger(threshold) || threshold <= limits.inputTokens * warningRatio ||
      (threshold !== 1_000_000 && threshold >= window)) {
    reasons.push('COMPACTION_RISK');
  }
  return gate(reasons, { notice: '自动压缩阈值不等于禁用压缩，请同时监控有效窗口和累计输入。' });
}
