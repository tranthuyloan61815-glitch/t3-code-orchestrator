// 第一层只消费工具参数投影；不打开会话文件，不访问网络，不向审批链写回参数。
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identifier = value => typeof value === 'string' && value.length <= 256 && value.trim() && !/\p{C}/u.test(value);
const normalize = value => value.normalize('NFKC').replaceAll('\\', '/').toLowerCase();
const protectedNames = new Set([
  '.codex', '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.config', '.git',
  '.npmrc', '.netrc', '.pypirc', '.gitconfig', 'appdata', 'user data', 'cookies', 'login data',
  'history', '.bash_history', '.zsh_history', '.mozilla', 'chrome', 'firefox', 'logs', 'sessions',
  '.pirten-autopilot', 'orchestrator',
  'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', 'private', 'keys', 'keyrings', 'secrets',
]);
const forbiddenFile = /(?:^|[._-])(?:config|env|environment|auth|authentication|credentials?|tokens?|secrets?|private[-_]?keys?|passwd|passwords?|headers?)(?:[._-]|$)|\.(?:pem|key|pfx|p12|ppk|jks|log|sqlite|jsonl)$/;
const device = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com\d|lpt\d)(?:\.|$)/;

function safeParts(path) {
  return path.split('/').every(part => part && part === part.trim() && !part.endsWith('.') &&
    !/[\p{C}:*?"<>|~%$]/u.test(part) && !device.test(part) &&
    !protectedNames.has(part) && !forbiddenFile.test(part));
}

function safePath(value) {
  if (typeof value !== 'string' || !value || value.length > 1024) return false;
  const path = normalize(value).replace(/^\.\//, '');
  return safeParts(path);
}

function safeDirectory(value) {
  if (typeof value !== 'string' || value.length > 1024) return false;
  const path = normalize(value);
  return /^(?:[a-z]:)?\//.test(path) && safeParts(path.replace(/^(?:[a-z]:)?\//, '').replace(/\/$/, ''));
}

function safeText(text) {
  if (typeof text !== 'string' || text.includes('\0')) return false;
  const value = text.normalize('NFKC').toLowerCase();
  const environment = /\$\{?env[:.]|%[a-z_]\w*%|\bprocess\s*\.\s*env\b|\bos\s*\.\s*(?:environ|getenv)\b|\bprintenv\b|\b(?:get-childitem|get-item|gci|dir)\s+env:/;
  const output = value.split(/[\r\n]/).some(line =>
    /\b(?:echo|printf|write-output|write-host)\b/.test(line) && /\$\{?[a-z_]/.test(line));
  const headers = /\b(?:proxy-)?authorization\b|\b(?:cookie|x-api-key)\s*:/;
  return !environment.test(value) && !output && !headers.test(value);
}

// 仅接受无求值、无管道、无重定向的固定命令子集。其余语法不尝试猜测。
function shell(command) {
  if (typeof command !== 'string' || command.length > 4096 || !safeText(command) ||
      !/^[\p{L}\p{N} ._:/\\-]+$/u.test(command)) return false;
  const line = command.trim();
  if (['pwd', 'git status --short', 'git status --porcelain'].includes(line)) return true;
  const args = line.split(/ +/);
  const name = args.shift();
  if (name === 'Get-Content' && args[0] === '-LiteralPath') args.shift();
  if (name === 'cat' || name === 'Get-Content') {
    return args.length > 0 && args.every(arg => !arg.startsWith('-') && safePath(arg));
  }
  if (name === 'rg') {
    if (args[0] === '-n') args.shift();
    const term = args.shift();
    return /^[\p{L}\p{N}_]+$/u.test(term ?? '') && args.length === 1 &&
      !args[0].startsWith('-') && safePath(args[0]);
  }
  return false;
}

function patch(command) {
  if (!safeText(command) || /\r(?!\n)/.test(command)) return false;
  const lines = command.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  if (lines[0] !== '*** Begin Patch' || lines.at(-1) !== '*** End Patch' || lines.length < 3) return false;
  let i = 1;
  while (i < lines.length - 1) {
    const header = /^\*\*\* (Add|Delete|Update) File: (.+)$/.exec(lines[i++]);
    if (!header || !safePath(header[2])) return false;
    const kind = header[1];
    if (kind === 'Delete') continue;
    const move = kind === 'Update' && lines[i].startsWith('*** Move to: ');
    if (move && !safePath(lines[i++].slice('*** Move to: '.length))) return false;
    let changed = false;
    while (i < lines.length - 1 && !lines[i].startsWith('*** ')) {
      const line = lines[i++];
      if (kind === 'Add' ? !line.startsWith('+') : !/^(?:[ +\-]|@@(?: |$))/.test(line)) return false;
      if (/^[+-]/.test(line)) changed = true;
    }
    if (!changed && !move) return false;
    if (kind === 'Update' && lines[i] === '*** End of File') i++;
  }
  return i === lines.length - 1;
}

function fields(input, required, optional = []) {
  return required.every(key => Object.hasOwn(input, key)) &&
    Object.keys(input).every(key => required.includes(key) || optional.includes(key));
}

function read(input, key) {
  return fields(input, [key], ['offset', 'limit']) && safePath(input[key]) &&
    ['offset', 'limit'].every(k => !Object.hasOwn(input, k) || (Number.isSafeInteger(input[k]) && input[k] >= 0));
}

export function allowTool(event) {
  if (!object(event) || event.hook_event_name !== 'PreToolUse' ||
      ![event.session_id, event.turn_id, event.tool_use_id, event.tool_name].every(identifier) ||
      !safeDirectory(event.cwd) || !object(event.tool_input)) return false;
  const input = event.tool_input;
  switch (event.tool_name) {
    case 'Bash':
      return fields(input, ['command']) && shell(input.command);
    case 'exec_command':
      return fields(input, ['cmd']) && shell(input.cmd);
    case 'apply_patch':
      return fields(input, ['command']) && patch(input.command);
    case 'Read':
      return read(input, 'file_path');
    case 'read_file':
      return read(input, 'path');
    case 'Write':
      return fields(input, ['file_path', 'content']) && safePath(input.file_path) && safeText(input.content);
    case 'write_file':
      return fields(input, ['path', 'content']) && safePath(input.path) && safeText(input.content);
    case 'Edit':
      return fields(input, ['file_path', 'old_string', 'new_string']) && safePath(input.file_path) &&
        safeText(input.old_string) && safeText(input.new_string);
    default:
      return false;
  }
}
