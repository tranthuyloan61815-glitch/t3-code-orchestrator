(() => {
  const api = globalThis[Symbol.for('t3.workbench.v1')];
  const { allowedTypes, copyBlueprint, lanes, strings, unique, gaps, freeze, modelNodes } = api;
  const maxBytes = 512 * 1024;
  const maxDepth = 48;
  const invalidKey = key => ['__proto__', 'constructor', 'prototype'].includes(key);
  function fail(reason, line = 1, column = 1) {
    throw Object.assign(new Error(reason), { line, column });
  }
  function numeric(raw, error) {
    const n = Number(raw);
    const canonical = text => {
      const [mantissa, exponent = 0] = text.toLowerCase().split('e');
      const fraction = mantissa.split('.')[1]?.length ?? 0;
      const digits = mantissa.replace(/[-.]/g, '').replace(/^0+/, '');
      const core = digits.replace(/0+$/, '');
      return core ? core + ':' + (Number(exponent) - fraction + digits.length - core.length) : '0';
    };
    if (!Number.isFinite(n) || (Number.isInteger(n) && !Number.isSafeInteger(n)) ||
        canonical(raw) !== canonical(String(n))) error('数值超出安全精度');
    return n;
  }

  // 在对象合并之前识别重复键（包括转义后相同的键），错误保留行列。
  function readJson(text, row = 1, column = 1, initialDepth = 0) {
    let pos = 0;
    const error = reason => {
      const lines = text.slice(0, pos).split('\n');
      fail(reason, row + lines.length - 1, lines.at(-1).length + (lines.length === 1 ? column : 1));
    };
    const skip = () => { while (/[ \r\n\t]/.test(text[pos] ?? '')) pos++; };
    function quoted() {
      const start = pos;
      if (text[pos++] !== '"') error('键名必须使用双引号');
      while (pos < text.length) {
        const ch = text[pos++];
        if (ch === '\\') pos++;
        if (ch === '"') {
          try { return JSON.parse(text.slice(start, pos)); } catch { error('字符串转义无效'); }
        }
      }
      error('字符串未闭合');
    }
    const literal = /true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
    function parse(depth) {
      skip();
      if (depth > maxDepth) error('嵌套过深');
      const ch = text[pos];
      if (ch === '"') return quoted();
      if (ch === '[' || ch === '{') {
        const array = ch === '[', end = array ? ']' : '}';
        const value = array ? [] : {};
        pos++;
        skip();
        if (text[pos] !== end) {
          for (;;) {
            skip();
            if (array) value.push(parse(depth + 1));
            else {
              const key = quoted();
              if (invalidKey(key) || Object.hasOwn(value, key)) error('键名重复或不允许');
              skip();
              if (text[pos] !== ':') error('键名后缺少冒号');
              pos++;
              value[key] = parse(depth + 1);
            }
            skip();
            if (text[pos] === end) break;
            if (text[pos] !== ',') error('缺少逗号或结束符');
            pos++;
          }
        }
        pos++;
        return value;
      }
      literal.lastIndex = pos;
      const token = literal.exec(text)?.[0];
      if (!token) error('缺少有效值');
      pos += token.length;
      return /^[-0-9]/.test(token) ? numeric(token, error) : JSON.parse(token);
    }
    const value = parse(initialDepth);
    skip();
    if (pos !== text.length) error('文档末尾存在多余内容');
    return value;
  }

  // 离线只接受缩进映射、序列和 JSON 行内值，无法无损解释的语法留给正式编解码器。
  function readYaml(input) {
    if (/^\s*[[{]/.test(input)) return readJson(input);
    const rows = [];
    const pair = /^([\w.\-\u0080-\uffff]+):(?:\s+|$)(.*)$/u;
    const list = /^-(?: +|$)/;
    for (const [index, raw] of input.split(/\r?\n/).entries()) {
      const line = index + 1;
      if (/^\s*\t/.test(raw)) fail('请用空格缩进', line);
      let text = raw.trim();
      if (!text || text.startsWith('#') || (!rows.length && text === '---')) continue;
      const indent = raw.length - raw.trimStart().length;
      if (list.test(text) && pair.test(text.replace(list, ''))) {
        rows.push({ indent, text: '-', line });
        const rest = text.replace(list, '');
        rows.push({ indent: indent + text.length - rest.length, text: rest, line });
      } else rows.push({ indent, text, line });
    }
    let at = 0;
    function block(depth) {
      const first = rows[at];
      if (!first) fail('文档为空');
      if (depth > maxDepth) fail('嵌套过深', first.line);
      const array = list.test(first.text);
      const output = array ? [] : {};
      while (at < rows.length && rows[at].indent >= first.indent) {
        const { text, line, indent } = rows[at++];
        const error = message => fail(message, line, indent + 1);
        if (indent !== first.indent || list.test(text) !== array) error('缩进或序列不一致');
        const parts = array ? [null, output.length, text.replace(list, '')] : pair.exec(text);
        if (!parts) error('仅支持普通键名，禁止合并键、别名和标签');
        const [, key, raw] = parts;
        if (invalidKey(key) || Object.hasOwn(output, key)) error('键名重复或不允许');
        if (!raw) {
          if (!rows[at] || rows[at].indent <= indent) error('缺少子项，请显式填写空值');
          output[key] = block(depth + 1);
        } else if (/^["[{]|^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(raw)) {
          output[key] = readJson(raw, line, indent + text.length - raw.length + 1, depth + 1);
        } else if (/^'(?:[^']|'')*'$/.test(raw)) output[key] = raw.slice(1, -1).replace(/''/g, "'");
        else {
          if (/^[!&*|>@%'~+\-?.,#\d]|:\s|\s#|^(?:yes|no|true|false|on|off|null)$/i.test(raw))
            error('不支持此 YAML 值；字符串可加双引号，禁止别名、合并键和标签');
          output[key] = raw;
        }
      }
      return output;
    }
    return block(0);
  }

  const fields = new Set(['schemaVersion', 'name', 'tags', 'variables', 'supervisor',
    'guardrails', 'canvas', 'nodes', 'edges', 'extensions']);
  const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const nonempty = v => typeof v === 'string' && !!v.trim();
  function checkBlueprint(bp) {
    if (!record(bp) || bp.schemaVersion !== 1 || !nonempty(bp.name) ||
        !Array.isArray(bp.nodes) || !bp.nodes.length || !Array.isArray(bp.edges))
      fail('需要版本 1 的蓝图名称、节点和连线数组');
    if (Object.keys(bp).some(k => !fields.has(k))) fail('蓝图含未知顶层字段或运行外壳');
    if (bp.nodes.length > 512 || bp.edges.length > 2048) fail('图规模超限');
    const ids = new Set();
    for (const n of bp.nodes) {
      if (!record(n) || !allowedTypes.has(n.type) || !nonempty(n.id) || ids.has(n.id) ||
          !nonempty(n.name) || invalidKey(n.id)) fail('节点类型、名称或唯一标识无效');
      ids.add(n.id);
      if (n.params !== undefined && !record(n.params)) fail('节点参数须为对象');
      if (n.model !== undefined && typeof n.model !== 'string') fail('模型名无效');
      if (['readScope', 'writeScope'].some(k => n[k] !== undefined &&
          (!Array.isArray(n[k]) || !n[k].every(nonempty)))) fail('读写范围须为路径数组');
      if (n.writeScope?.length && !['Worker', 'Script', 'MCP'].includes(n.type)) fail('节点不允许声明写集');
      if (['Script', 'MCP'].includes(n.type)) {
        const permitted = n.type === 'Script' ? ['scriptRef', 'arguments'] : ['serverRef', 'tool', 'arguments'];
        if (!n.params || Object.keys(n.params).some(k => !permitted.includes(k)) ||
            !nonempty(n.params[permitted[0]]) || (n.type === 'MCP' && !nonempty(n.params.tool))) fail('扩展节点只能引用已登记入口');
      }
      if (['script', 'command', 'code', 'body', 'executable'].some(k => Object.hasOwn(n, k) || Object.hasOwn(n.params ?? {}, k)))
        fail('禁止导入可执行正文');
    }
    const edges = new Set();
    for (const edge of bp.edges) {
      if (!record(edge) || !nonempty(edge.id) || edges.has(edge.id) || !ids.has(edge.source) ||
          !ids.has(edge.target) || edge.source === edge.target) fail('连线标识或端点无效');
      edges.add(edge.id);
    }
    if (!lanes(bp).length) fail('向导需要实现或复核节点');
    return bp;
  }

  function permissionChanges(blueprint) {
    return unique(blueprint.nodes.flatMap(n => [
      ...strings(n.readScope).map(path => n.name + ' · 读取 ' + path),
      ...strings(n.writeScope).map(path => n.name + ' · 申请写入 ' + path),
      ...(['Script', 'MCP', 'Notifier'].includes(n.type) ? [n.name + ' · 申请外部能力'] : []),
    ]));
  }

  function previewImport(input, format = 'json') {
    try {
      if (input instanceof Uint8Array) {
        if (input.length > maxBytes) fail('文件超过 512 KiB');
        try { input = new TextDecoder('utf-8', { fatal: true }).decode(input); }
        catch { fail('文件不是有效的 UTF-8'); }
      }
      if (typeof input !== 'string' || input.length > maxBytes || new TextEncoder().encode(input).length > maxBytes)
        fail('输入须为不超过 512 KiB 的文本');
      if (!input.isWellFormed()) fail('文本编码无效');
      if (!['json', 'yaml'].includes(format)) fail('请选择 JSON 或 YAML');
      const source = format === 'json' ? readJson(input) : readYaml(input);
      if (Number.isSafeInteger(source?.schemaVersion) && source.schemaVersion > 1)
        return freeze({ ok: true, readOnly: true, input, version: source.schemaVersion });
      const preview = copyBlueprint(checkBlueprint(source));
      return freeze({ ok: true, readOnly: false, input, preview, taskCount: modelNodes(preview).length,
        laneCount: lanes(preview).length, permissionChanges: permissionChanges(preview), missingCapabilities: gaps(preview) });
    } catch (error) {
      return freeze({ ok: false, input: typeof input === 'string' ? input : '',
        error: { message: error.line ? error.message : '蓝图格式无效', line: error.line ?? 1, column: error.column ?? 1 } });
    }
  }
  Object.assign(api, { previewImport, permissionChanges, checkBlueprint, maxBytes });
})();
