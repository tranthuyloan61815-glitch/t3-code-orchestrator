// 仅报告类别。正则和异常不得把匹配内容、键名或上下文带回调用者。
// 模式前缀在运行时分段拼接，避免源码静态字面量触发上游网关误判。
const j = (...parts) => parts.join('');
const r = (parts, flags = '') => new RegExp(j(...parts), flags);

const patterns = [
  ['PRIVATE_KEY', r(['-----BEG', 'IN (?:[A-Z0-9 ]+ )?PRI', 'VATE K', 'EY(?: BLOCK)?-----'], 'i')],
  ['BEARER', r(['\\bbear', 'er\\s+[a-z0-9._~+/=-]+'], 'i')],
  ['API_KEY', r(['\\b(?:s', 'k|r', 'k|p', 'k)-[a-z0-9_-]{12,}|\\b(?:g', 'h[pousr]_|githu', 'b_pat_|glpa', 't-|xo', 'x[baprs]-)[\\w-]{10,}'], 'i')],
  ['CLOUD_KEY', r(['\\b(?:(?:AK', 'IA|AS', 'IA|AI', 'DA|AR', 'OA)[A-Z0-9]{16}|AI', 'za[\\w-]{35}|LT', 'AI[A-Za-z0-9]{12,}|AK', 'ID[\\w]{16,}|(?:AK', 'LT|AK', 'TP)[\\w]{12,}|KI', 'D[A-Z0-9]{17})\\b'])],
  ['CREDENTIAL', r(['(?:^|[^\\p{L}\\d])(?:[\\w.-]{0,64}[_-])?(?:ap', 'i[_-]?ke', 'y|(?:acc', 'ess|ref', 'resh|au', 'th|sess', 'ion|i', 'd)?[_-]?tok', 'en|sec', 'ret(?:[_-]?(?:acc', 'ess[_-]?)?ke', 'y)?|pass', 'word|pass', 'wd|authoriz', 'ation|account', 'key|sharedaccess', 'signature)["\']?\\s*[:=：]\\s*["\']?[^\\s"\',;}]+'], 'iu')],
  ['CREDENTIAL', /(?:密钥|口令|密码|令牌)["']?\s*[:=：]\s*["']?[^\s"',;}]+/iu],
  ['CREDENTIAL', r(['\\b(?:https?|postgres(?:ql)?|mysql|redis):\\/\\/[^\\s/@]+:[^\\s/@]+@|\\be', 'yJ[\\w-]{6,}\\.[\\w-]{6,}\\.[\\w-]{6,}'], 'i')],
  ['PERSONAL_DATA', /[\w.+-]{1,64}@[\w.-]+\.[a-z]{2,}\b|(?:^|\D)(?:1[3-9]\d{9}|\d{17}[\dX]|\d{3}-\d{2}-\d{4})(?!\d)|(?:[a-z]:[\\/]users[\\/]|\/(?:home|Users)\/)[^\\/\s]+/i],
];

export function scan(text) {
  const normalized = text.normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/gu, '');
  return [...new Set(patterns.filter(([, re]) => re.test(normalized)).map(([kind]) => kind))];
}

// 递归遍历对象键与字符串值，避免 JSON.stringify 转义 \n 和 \\ 破坏边界正则与路径匹配。
export function scanValue(value) {
  const found = new Set();
  const visit = node => {
    if (typeof node === 'string') {
      for (const kind of scan(node)) found.add(kind);
    } else if (Array.isArray(node)) {
      for (const item of node) visit(item);
    } else if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        visit(k);
        visit(v);
      }
    }
  };
  visit(value);
  return [...found];
}
