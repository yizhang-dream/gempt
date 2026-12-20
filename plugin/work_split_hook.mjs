import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';

const runtime = existsSync(new URL('./runtime/core/host-context.mjs', import.meta.url)) ? './runtime/' : '../';
const [
  { WORKLOAD },
  { cleanupHookState, gitDirectoryCommand, metadataSegment, stripDiagnosticRedirects },
  { bindToolCwd, readDispatchContext, readHostContext, updateHostContext },
  { atomicJson, isValidSessionId, parseToolArguments, resolvePath, withLock, withinPath },
  { checkWorkSplitDispatch, GEMPT_VERSION, getAutoEffort, getMcpEffort, getPairing, hookStatePath, getConcurrency, resolveEffectiveConfig, getWorkSplit, isWorkSplitExecEnabled, readJsonSafe, resolveConfigPath, resolveSessionsDir, sessionPolicyHost },
  { normalizeWorkspaceCwd },
  { readRunReceiptSnapshot, turnFreshControl },
  { freshHint },
  { formatQuotaFallbackBanner, formatQuotaResumedBanner, resolveQuotaWorkSplit },
] = await Promise.all([
  import(`${runtime}core/assets.mjs`),
  import(`${runtime}core/hook-diagnostics.mjs`),
  import(`${runtime}core/host-context.mjs`),
  import(`${runtime}core/state.mjs`),
  import(`${runtime}core/config.mjs`),
  import(`${runtime}core/workspace-cwd.mjs`),
  import(`${runtime}core/host-fresh.mjs`),
  import(`${runtime}core/fresh-policy.mjs`),
  import(`${runtime}core/codex-guard.mjs`),
]);
const configPath = resolveConfigPath();
const gemptTools = new Set(['gpt_run', 'gpt_swarm', 'gpt_ask', 'gpt_ctl', 'gpt_board']);
const nativeTools = new Set(['invoke_subagent', 'define_subagent', 'run_workflow', 'swarm']);
const hostSubagents = new Set(['browser', 'image-generator']);
const readTools = new Set('read_file view_file view_file_outline view_code_item grep_search list_dir find_by_name'.split(' '));
const directReadLimit = 32 * 1024;
const delegateOutputReadLimit = 8 * 1024;
const generatedToolOutput = /\/\.system_generated\/(?:steps\/[^/]+\/output\.txt|tasks\/[^/]+\.log)$/;
const estimatedBytesPerLine = 64;
const assetExts = new Set('png jpg jpeg webp gif bmp ico svg avif heic tif tiff mp4 mov webm mkv avi wav mp3 ogg flac m4a pdf'.split(' '));
const docExts = new Set('md mdx txt rst adoc'.split(' '));
const configExts = new Set('json toml yaml yml ini cfg conf env'.split(' '));
const sourceExts = new Set('py pyi js mjs cjs ts tsx jsx go rs java kt scala c cc cpp cxx h hpp cs rb php sh bash zsh ps1 psm1 bat cmd css scss less html htm vue svelte sql lua gd swift m mm r jl dart ex exs zig'.split(' '));
const exemptParts = [
  '/.gemini/antigravity/mcp/', '/.gemini/antigravity/brain/', '/.gemini/config/plugins/',
  '/.zcode/skills/', '/agent-skills/', '/.config/gempt/',
];
const override = /自己(?:改|查|做|写|跑|执行|测|处理|修|看|弄|来)|(?:你|请)?直接(?:改|查|做|写|跑|执行|测|处理|修|看|介入)|(?:请你|你来|手动)?介入(?:一下|处理)?|(?:不用|别用|不要用|不要|别派|别转|别走|跳过)\s*(?:使用\s*)?(?:gempt|gpt)|gemini\s*(?:自己|直接)?(?:做|改|查|写|处理|修|跑)|\b(?:no\s+(?:gpt|gempt)|skip\s+gempt|bypass\s+gempt|don'?t\s+use\s+(?:gpt|gempt)|do\s+it\s+yourself|handle\s+(?:it|this)\s+yourself)\b/i;
const parallelOverride = /并行|多工位|多路|并发|开几个\s*worker|多个\s*(?:worker|swarm|工位)|\b(?:parallel\s+workers?|multi[-\s]*workers?|fan[-\s]*out)\b/i;
const delegatableTask = /重构|实现|编写测试|补齐测试|跨文件|多文件|委派|派单|\b(?:implement|refactor|delegate|multi-file|write tests|add tests)\b/i;
const localOrExplanatory = /解释|讲解|如何|怎么|(?:不要|无需|不用|别)\s*(?:委派|派单|分派|并行)|\b(?:explain|how (?:do|to|can|would)|do not delegate|don't delegate|no delegation)\b/i;
const pendingTask = /等待|待审批|\b(?:pending|waiting|queued|running|waiting_gemini|waiting_approval)\b/i;
const verificationTask = /验证|验收|复核|跑测试|\b(?:verify|verifying|verification|validate|validation|run tests)\b/i;
const repairTask = /修复|修正|返工|重试|\b(?:fix|repair|repairing|retry|retrying)\b/i;
const readCommand = /^(?:(?:sudo|command|time)\s+)?(?:Get-Content|Select-String|Get-ChildItem|gc|sls|gci|cat|head|tail|rg|ripgrep|grep|findstr|find|ls|dir|tree|sed|awk|wc|git(?:\.exe)?\s+(?:diff|show|log|grep|status|branch|rev-parse|tag)|type)(?:\.exe)?(?=\s|$)/i;

const projectMarkers = [
  '.git', 'package.json', 'pyproject.toml', 'setup.py', 'Cargo.toml', 'go.mod',
  'CMakeLists.txt', 'Makefile', 'pom.xml', 'build.gradle', 'build.gradle.kts',
  'Gemfile', 'composer.json', 'tsconfig.json', 'justfile', 'Dockerfile',
  'pubspec.yaml', 'project.godot', 'Package.swift', 'mix.exs', 'build.zig',
];
const nonPathRedirTarget = /^(?:&?\d+|-|\/dev\/null|nul|con|prn|aux)$/i;

function isPlausibleWritePath(token) {
  const clean = String(token || '').trim();
  if (!clean || nonPathRedirTarget.test(clean)) return false;
  if (/^[)\]}|,;&=!<>?]+/.test(clean)) return false;
  return /[A-Za-z0-9_./\\-]/.test(clean) && !/^[\[\]()]+$/.test(clean);
}

export function splitShellSegments(command) {
  const src = String(command || '');
  if (!src.trim()) return [];
  const segments = [];
  let raw = '';
  let header = '';
  let quote = null;
  let escape = false;
  let arithDepth = 0;
  let pendingHeredocs = [];
  let activeHeredoc = null;

  const pushSegment = () => {
    const trimmedRaw = raw.trim();
    const trimmedHeader = header.trim();
    if (trimmedRaw) segments.push({ raw: trimmedRaw, header: trimmedHeader || trimmedRaw });
    raw = '';
    header = '';
  };

  let i = 0;
  while (i < src.length) {
    if (activeHeredoc) {
      let lineEnd = src.indexOf('\n', i);
      if (lineEnd === -1) lineEnd = src.length;
      const line = src.slice(i, lineEnd);
      const cleanLine = line.endsWith('\r') ? line.slice(0, -1) : line;
      const candidate = activeHeredoc.stripTabs ? cleanLine.replace(/^\t+/, '') : cleanLine;
      i = lineEnd < src.length ? lineEnd + 1 : src.length;
      if (activeHeredoc.targetSeg) {
        activeHeredoc.targetSeg.raw += '\n' + line;
      } else {
        raw += line + (lineEnd < src.length ? '\n' : '');
      }
      if (candidate === activeHeredoc.delim) {
        activeHeredoc = pendingHeredocs.length ? pendingHeredocs.shift() : null;
        if (!activeHeredoc && !raw.trim() && i < src.length) continue;
        if (!activeHeredoc && raw.trim() && i < src.length) pushSegment();
      }
      continue;
    }

    const ch = src[i];
    if (quote) {
      raw += ch;
      header += ch;
      if (escape) {
        escape = false;
      } else if (quote === '"' && ch === '\\') {
        escape = true;
      } else if (ch === quote) {
        quote = null;
      }
      i++;
      continue;
    }

    if (ch === '\\' && i + 1 < src.length) {
      raw += src.slice(i, i + 2);
      header += src.slice(i, i + 2);
      i += 2;
      continue;
    }

    if (ch === '\'' || ch === '"') {
      quote = ch;
      raw += ch;
      header += ch;
      i++;
      continue;
    }

    // Track $(( ... )) arithmetic expansion so bit-shift `<<` is never mistaken for a heredoc
    if (ch === '$' && src[i + 1] === '(' && src[i + 2] === '(') {
      arithDepth++;
      raw += '$((';
      header += '$((';
      i += 3;
      continue;
    }
    if (arithDepth > 0 && ch === ')' && src[i + 1] === ')') {
      arithDepth--;
      raw += '))';
      header += '))';
      i += 2;
      continue;
    }

    if (arithDepth === 0 && ch === '<' && src[i + 1] === '<' && src[i + 2] !== '<') {
      const rest = src.slice(i);
      const match = /^<<(-?)[ \t]*(?:'([^'\r\n]+)'|"([^"\r\n]+)"|\\?([A-Za-z_][A-Za-z0-9_-]*))/.exec(rest);
      if (match) {
        const delim = match[2] || match[3] || match[4];
        pendingHeredocs.push({ delim, stripTabs: match[1] === '-', targetSeg: null });
        raw += match[0];
        header += match[0];
        i += match[0].length;
        continue;
      }
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      if (pendingHeredocs.length) {
        if (raw.trim()) {
          pushSegment();
          const lastSeg = segments.at(-1);
          for (const h of pendingHeredocs) {
            if (!h.targetSeg) h.targetSeg = lastSeg;
          }
        }
        activeHeredoc = pendingHeredocs.shift();
      } else {
        pushSegment();
      }
      i++;
      continue;
    }

    if (arithDepth === 0 && (ch === ';' || ch === '&' || ch === '|')) {
      const next = src[i + 1];
      const prev = header.at(-1) || '';
      const finalizeBeforeSplit = () => {
        pushSegment();
        const lastSeg = segments.at(-1);
        for (const h of pendingHeredocs) {
          if (!h.targetSeg) h.targetSeg = lastSeg;
        }
      };
      if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
        finalizeBeforeSplit();
        i += 2;
        continue;
      }
      if (ch === ';') {
        finalizeBeforeSplit();
        i++;
        continue;
      }
      if (ch === '|') {
        // Keep noclobber `>|` intact as a redirection operator
        if (prev !== '>') {
          finalizeBeforeSplit();
          i++;
          continue;
        }
      }
      if (ch === '&') {
        // Keep fd redirections `2>&1`, `>&2`, `<&0`, `&>`, `&>>` intact
        if (prev !== '>' && prev !== '<' && next !== '>') {
          finalizeBeforeSplit();
          i++;
          continue;
        }
      }
    }

    raw += ch;
    header += ch;
    i++;
  }
  pushSegment();
  return segments;
}

const nonEngineeringCmdRe = /^(?:(?:sudo|nohup)\s+)*(?:google-chrome(?:-stable)?|chromium(?:-browser)?|chrome|westlake|xdg-open|open)(?=\s|$)/i;

function isConfiguredNonCodeDir(dir, cfg) {
  const list = cfg?.routing_policy?.non_code_workspaces;
  if (!Array.isArray(list) || !list.length || !dir) return false;
  const target = resolvePath(dir);
  return list.some((entry) => {
    if (typeof entry !== 'string' || !entry.trim()) return false;
    try { return withinPath(target, resolvePath(entry.trim())); } catch { return false; }
  });
}

function hasAncestorGitDir(dir) {
  let cur = resolvePath(dir);
  for (let depth = 0; depth < 12; depth++) {
    if (existsSync(join(cur, '.git'))) return true;
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return false;
}

const nonCodeDocExts = new Set(['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'epub']);

function isDefinitelyNonCodeWorkspace(roots, cwd, cfg) {
  const targetDirs = cwd ? [cwd] : (Array.isArray(roots) ? roots.filter(Boolean) : []);
  if (!targetDirs.length) return false;
  if (targetDirs.every((dir) => isConfiguredNonCodeDir(dir, cfg))) return true;
  let sawDocArtifact = false;
  for (const dir of targetDirs) {
    if (hasAncestorGitDir(dir)) return false;
    for (const marker of projectMarkers) {
      if (existsSync(join(dir, marker))) return false;
    }
    try {
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) return false;
        if (!entry.isFile()) continue;
        const suffix = extname(entry.name).toLowerCase().slice(1);
        if (sourceExts.has(suffix) || suffix === 'csproj' || suffix === 'sln') return false;
        if (nonCodeDocExts.has(suffix)) sawDocArtifact = true;
      }
    } catch { /* ignore unreadable dir */ }
  }
  return sawDocArtifact;
}

const curlOutputFlagsRe = /^--(?:output|output-document|upload-file|remote-name|remote-name-all|dump-header|cookie-jar)(?:=|$)/;
const curlShortOutputFlagsRe = /^-[^-]*[oOTDc]/;
const antigravityEnvVarRe = /\$(?:ANTIGRAVITY_(?:LS_ADDRESS|CSRF_TOKEN)\b|\{ANTIGRAVITY_(?:LS_ADDRESS|CSRF_TOKEN)\})/;

function isExemptMaintenancePath(rawToken, target, exempt) {
  if (!target || /^['"]~\//.test(rawToken)) return false;
  if (!isAbsolute(target) && !target.startsWith('~/')) return false;
  const resolved = target.startsWith('~/') ? resolvePath(target) : target;
  return typeof exempt === 'function' && exempt(resolved);
}

function isNonEngineeringCommand(segment, exempt) {
  const clean = stripDiagnosticRedirects(segment);
  if (/[`<>()]|\$[\[{]|\$\(/.test(clean.replace(/\$\{ANTIGRAVITY_(?:LS_ADDRESS|CSRF_TOKEN)\}/g, ''))) return false;
  if (/^env(?:\s|$)/.test(clean)) return /^env(?:\s+-0)?$/.test(clean);
  if (/^(?:true|false|:|echo|printf|du|df|pwd|whoami|id|uname|which|printenv|command\s+-v)(?:\s|$)/.test(clean)) return true;
  if (/^date(?:\s|$)/.test(clean)) return /^date(?:\s+(?:-[uIR]+|--utc|--iso-8601(?:=\w+)?|\+.*))*$/.test(clean);
  if (/^crontab\s+-l$|^systemctl\s+--user\s+(?:status|list-timers|list-units|cat|is-active)(?:\s|$)/.test(clean)) return true;
  if (/^journalctl\s+--user(?:\s|$)/.test(clean)) {
    return clean.split(/\s+/).slice(2).every(arg => !arg.startsWith('-')
      || /^(?:-[unfbrxeoqak]+\d*|--(?:no-pager|no-hostname|user-unit|unit|since|until|lines|output|boot|follow|reverse|grep|priority|list-boots|disk-usage)(?:=.+)?)$/.test(arg));
  }
  if (nonEngineeringCmdRe.test(clean)) return true;
  const rawWords = clean.match(/"[^"]*"|'[^']*'|[^\s"']+/g) || [];
  const activeRawWords = [];
  for (const word of rawWords) {
    if (word.startsWith('#')) break;
    activeRawWords.push(word);
  }
  if (!activeRawWords.length) return false;
  const words = activeRawWords.map((word) => word.replace(/^(['"])(.*)\1$/, '$2'));
  const [first, second] = words;
  if (first === 'agentctl' && !/[/\\]/.test(first)) return true;
  if (/^(?:agentctl|prune-agent-sessions\.py)$/.test(basename(first)) && isExemptMaintenancePath(activeRawWords[0], first, exempt)) {
    return true;
  }
  const isBarePython = !/[/\\]/.test(first) && /^python3?(?:\.exe)?$/i.test(first);
  const isExemptPython = /^python3?(?:\.exe)?$/i.test(basename(first)) && isExemptMaintenancePath(activeRawWords[0], first, exempt);
  if ((isBarePython || isExemptPython) && second
      && /^(?:agentctl|prune-agent-sessions\.py)$/.test(basename(second))
      && isExemptMaintenancePath(activeRawWords[1], second, exempt)) {
    return true;
  }
  if (!/[/\\]/.test(first) && /^(?:curl|wget)(?:\.exe)?$/i.test(first)) {
    if (!activeRawWords.slice(1).some((word) => antigravityEnvVarRe.test(word))) return false;
    let checkingFlags = true;
    for (const arg of words.slice(1)) {
      if (checkingFlags && arg === '--') { checkingFlags = false; continue; }
      if (checkingFlags && (curlOutputFlagsRe.test(arg) || curlShortOutputFlagsRe.test(arg))) return false;
    }
    return true;
  }
  return false;
}

function gemptCliDispatch(command) {
  const invocation = command.replace(/^&[ \t]+/, '').trim();
  const unquoted = invocation.replace(/"[^"`$]*"|'[^']*'/g, '');
  if (/["';&|<>\r\n`$()]/.test(unquoted)) return null;
  const words = [...invocation.matchAll(/"[^"]*"|'[^']*'|[^\s"']+/g)]
    .map(([word]) => word.replace(/^(['"])(.*)\1$/, '$2'));
  if (!words.length) return null;
  const executable = words[0].split(/[/\\]/).at(-1);
  let args;
  if (/^gempt(?:\.(?:cmd|exe|bat))?$/i.test(executable)) {
    args = words.slice(1);
  } else if (/^node(?:\.exe)?$/i.test(executable) && /(?:^|[/\\])bin[/\\]gempt\.mjs$/i.test(words[1] || '')) {
    args = words.slice(2);
  } else return null;
  const [subcommand, action, subaction] = args;
  if (subcommand === 'run' || subcommand === 'ask') {
    const input = {};
    for (let index = 1; index < args.length; index++) {
      const flag = /^--([^=]+)(?:=(.*))?$/.exec(args[index]);
      if (!flag || ['json', 'help'].includes(flag[1])) continue;
      const value = flag[2] ?? args[++index];
      if (flag[1] === 'host') input.host_conversation_id = value;
      if (flag[1] === 'goal') input.goal = value;
      if (flag[1] === 'session') input.session_id = value;
      if (flag[1] === 'max-output-tokens') input.max_output_tokens = Number(value);
      if (flag[1] === 'file') input.file_paths = [value];
      if (flag[1] === 'tier') input.tier = value;
      if (flag[1] === 'access' || flag[1] === 'workspace') input[flag[1]] = value;
    }
    return [subcommand === 'ask' ? 'gpt_ask' : 'gpt_run', input];
  }
  if (subcommand === 'swarm') return ['gpt_swarm', { action }];
  if (subcommand === 'board' && action === 'swarm') return ['gpt_swarm', { action: subaction }];
  return null;
}

function gemptCommand(command) {
  const invocation = command.replace(/^&[ \t]+/, '');
  // A GemPT launcher exempts its own invocation, including quoted payloads. Other shell steps still use the gates.
  const unquoted = invocation.replace(/"[^"`$]*"|'[^']*'/g, '');
  if (/["';&|<>\r\n`$()]/.test(unquoted)) return false;
  const [, launcher = '', script = ''] = /^("[^"]*"|'(?:[^']|'')*'|[^\s"']+)(?=\s|$)(?:[ \t]+("[^"]*"|'(?:[^']|'')*'|[^\s"']+)(?=\s|$))?/.exec(invocation) || [];
  const executable = launcher.replace(/^(['"])(.*)\1$/, '$2').split(/[/\\]/).at(-1);
  return /^gempt(?:-wait)?(?:\.(?:cmd|exe|bat))?$/i.test(executable)
    || /^node(?:\.exe)?$/i.test(executable)
      && /(?:^|[/\\])(?:bin[/\\]gempt\.mjs|core[/\\]wait\.mjs|gempt-wait\.mjs)$/i.test(script.replace(/^(['"])(.*)\1$/, '$2'));
}

function delegateSegments(command) {
  const invocation = command.replace(/^&[ \t]+/, '');
  if (invocation !== command && !gemptCommand(command)) return null;
  const chunks = /"[^"$`\r\n]*"|'[^'\r\n]*'|&&|\|\||[;|\n]|[^"';&|\n<>`$(){}^!#\r]+/gy;
  const segments = [];
  let segment = '';
  let offset = 0;
  for (const [chunk] of invocation.matchAll(chunks)) {
    if (chunk.endsWith('\\') || /\\["'\s]|%[^%\s]+%/.test(chunk)) return null;
    offset += chunk.length;
    if (['&&', '||', '|', ';', '\n'].includes(chunk)) {
      if (!segment.trim()) return null;
      segments.push(segment.trim());
      segment = '';
    } else segment += chunk;
  }
  if (offset !== invocation.length || !segment.trim()) return null;
  return [...segments, segment.trim()];
}

function readRange(input) {
  const candidates = [['StartLine', 'EndLine'], ['start_line', 'end_line'], ['offset', 'limit'],
    ['ByteOffset', 'ByteLength'], ['ByteOffset', 'ByteLimit'], ['ByteOffset', 'EndByte'],
    ['start_byte', 'end_byte'], ['byte_offset', 'byte_limit']]
    .filter(([start, end]) => start === 'ByteOffset'
      ? start in input && (end in input || !['ByteLength', 'ByteLimit', 'EndByte'].some((key) => key in input))
      : start in input || end in input);
  const ranges = candidates.filter(([start], index) => candidates.findIndex(([key]) => key === start) === index);
  if (ranges.length > 1) {
    const lineRanges = ranges.filter(([start]) => !/byte/i.test(start) && start !== 'offset');
    if (lineRanges.length === 1) ranges.splice(0, ranges.length, ...lineRanges);
  }
  if (ranges.length !== 1) return null;
  const [[start, end]] = ranges;
  const first = input[start], last = input[end];
  const bytes = /byte/i.test(start);
  if (!Number.isSafeInteger(first) || first < 0 || last !== undefined && (!Number.isSafeInteger(last) || last < 0)) return null;
  const count = last === undefined ? Number.MAX_SAFE_INTEGER : end.endsWith('limit') || end === 'ByteLength' ? last : last - first + 1;
  if (count <= 0 || (!bytes && start !== 'offset' && first === 0)) return null;
  return bytes ? { offset: first, bytes: count, narrow: count <= directReadLimit }
    : { offset: 0, bytes: count * estimatedBytesPerLine, narrow: count <= 200,
      skipLines: start === 'offset' ? first : first - 1, lines: count };
}

function estimateReadBytes(path, cwd, range) {
  try {
    const stat = statSync(resolve(cwd, path));
    if (!stat.isFile()) return 0;
    if (stat.size > directReadLimit && !range?.narrow) return Infinity;
    return range ? Math.min(range.bytes, Math.max(0, stat.size - range.offset)) : stat.size;
  } catch { return 0; }
}

function lineReadExceedsBudget(fd, { skipLines, lines }, budget) {
  const buffer = Buffer.allocUnsafe(budget + 1);
  let bytes = 0;
  while (true) {
    const length = readSync(fd, buffer, 0, buffer.length - bytes, null);
    if (!length) return false;
    const chunk = buffer.subarray(0, length);
    let start = 0;
    while (skipLines > 0) {
      const newline = chunk.indexOf(10, start);
      if (newline === -1) break;
      start = newline + 1;
      skipLines--;
    }
    if (skipLines) continue;
    let end = start;
    while (lines > 0) {
      const newline = chunk.indexOf(10, end);
      if (newline === -1) break;
      end = newline + 1;
      lines--;
    }
    bytes += (lines ? length : end) - start;
    if (!lines || bytes > budget) return bytes > budget;
  }
}

function generatedReadExceedsBudget(path, range) {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size <= delegateOutputReadLimit) return false;
    if (!range) return true;
    if (!range.lines) return Math.min(range.bytes, Math.max(0, stat.size - range.offset)) > delegateOutputReadLimit;
    const fd = openSync(path, 'r');
    try { return lineReadExceedsBudget(fd, range, delegateOutputReadLimit); }
    finally { closeSync(fd); }
  } catch { return false; }
}

function exemptWorkspacePath(target, roots, cwd) {
  if (!target) return false;
  try {
    const path = resolvePath(isAbsolute(target) || !cwd ? target : resolve(cwd, target));
    return exemptPath(path) || roots.length > 0 && roots.every((root) => !withinPath(path, resolvePath(root)));
  } catch {
    return false;
  }
}

function externalReadSegment(segment, outside) {
  segment = stripDiagnosticRedirects(segment);
  // Exempt only statically identifiable operands. Expansions, redirections,
  // and options with unknown operands keep the normal exploration gate.
  if (/[`$(){}<>]/.test(segment)) return false;
  const words = segment.match(/"[^"]*"|'[^']*'|[^\s"']+/g);
  if (!words?.length || words.some((word) => word.includes('\\') && process.platform !== 'win32')) return false;
  if (words.some(word => /^['"]~\//.test(word))) return false;
  const resolveExternalTarget = (target) => target.startsWith('~/') ? resolvePath(target) : target;
  const [verb, ...args] = words.map((word) => word.replace(/^(['"])(.*)\1$/, '$2'));
  if (/^find(?:\.exe)?$/i.test(verb)) {
    const [root, ...predicates] = args;
    if (!root || root.startsWith('-') || /[*?]/.test(root) || !outside(resolveExternalTarget(root))) return false;
    for (let index = 0; index < predicates.length; index++) {
      const op = predicates[index];
      if (op === '-print' || op === '-print0') continue;
      if (!['-name', '-iname', '-type', '-maxdepth', '-mindepth'].includes(op) || !predicates[++index]) return false;
    }
    return true;
  }
  if (/[*?]/.test(segment)) return false;
  if (/^sed(?:\.exe)?$/i.test(verb)) {
    const [quiet, script, ...paths] = args;
    return quiet === '-n' && /^\d+(?:,\d+)?p$/.test(script)
      && paths.length > 0 && paths.every((path) => !path.startsWith('-') && outside(resolveExternalTarget(path)));
  }
  const read = /^(?:cat|head|tail|wc|Get-Content|gc|type)(?:\.exe)?$/i.test(verb);
  const rgFiles = /^(?:rg|ripgrep)(?:\.exe)?$/i.test(verb) && args.includes('--files');
  const listing = /^(?:ls|dir|Get-ChildItem|gci|tree)(?:\.exe)?$/i.test(verb) || rgFiles;
  const search = !rgFiles && /^(?:rg|ripgrep|grep)(?:\.exe)?$/i.test(verb);
  if (!read && !search && !listing) return false;
  const paths = [];
  let flags = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (flags && arg === '--') {
      flags = false;
    } else if (flags && arg.startsWith('-')) {
      if (/^(?:head|tail)(?:\.exe)?$/i.test(verb) && ['-n', '-c', '--lines', '--bytes'].includes(arg)) {
        if (!/^[+-]?\d+$/.test(args[++i])) return false;
        continue;
      }
      const known = listing ? /^(?:-[alh1RFdtu]+|--(?:files|hidden|no-ignore|all)|-(?:Path|LiteralPath|Force|Recurse|Name|Directory|File))$/i
        : search ? /^(?:-[inlFvwrHUS]+|--(?:hidden|no-ignore|line-number|ignore-case|fixed-strings))$/
        : /^(?:-\d+|-[lwc]+|--(?:lines|bytes)=\d+)$/;
      if (!known.test(arg)) return false;
    } else {
      paths.push(arg);
    }
  }
  if (search) paths.shift(); // The first operand is the pattern.
  if (listing && !paths.length) return outside('.');
  return paths.length > 0 && paths.every((path) => path !== '-' && outside(path.startsWith('~/') ? resolvePath(path) : path));
}

const reviewRoute = 'For 1–5 known files use synchronous gpt_ask(file_paths). Use gpt_run(access="inspect", workspace="inherit") only for purely read-only reviews or audits where no edits or test runs are expected, including large repos, call chains across >2–3 files, long logs or ledgers. Request compact findings with file:line references.';
const changeRoute = 'For balanced/delegate tasks that may edit files or run tests/commands, dispatch gpt_run(access="change", workspace="inherit") directly so one worker investigates, edits and verifies.';
const waitHint = 'Run gpt_run wait_command via run_command(WaitMsBeforeAsync=500, NotificationTimeoutSeconds=1800).';
const milestones = [120, 200, 280];
const offBanner = '[GemPT OFF] GemPT is turned OFF. Handle all work directly in Gemini. Do not call gpt_run, gpt_swarm, or gpt_ask (blocked by policy).';
const assistBanner = `${reviewRoute} Reserve the one read-only gpt_run per user turn (access="inspect", workspace="inherit") for large-input exploration. Gemini leads implementation.`;
const copilotBanner = 'Gemini leads, retains writes and native helpers, and can assign substantial exploration, edits or verification to a GPT worker with gpt_run. Use compact receipts.';
const autopilotBanner = 'Gemini handles the human conversation, translation and acceptance. Dispatch one GPT lead with gpt_run and wait for its report. The lead owns work breakdown, helper dispatch and validation. Use gpt_ask only for brief questions.';
const workSplitBanners = {
  balanced: 'Use the 2 workspace reads/searches per turn only as a spot-check ceiling. Offload multi-file reads early. Gemini can run 1 non-metadata command. Delegate source edits and engineering to one worker through investigation, edits and tests by default.',
  delegate: 'Default to one worker for discovery, edits and tests. Gemini gets 0 workspace reads, writes, or non-metadata commands per turn.',
};
function hasActiveRoot(host, snapshot) {
  return snapshot.receipts.some(run => {
    if (run.parent_run_id || (run.host_conversation_id || null) !== (host || null)
        || !['queued', 'running', 'waiting_gemini'].includes(run.state)) return false;
    if (!run.pid) return Date.now() - run.mtimeMs < 60_000;
    try { process.kill(run.pid, 0); return true; }
    catch (error) { return error.code === 'EPERM'; }
  });
}

const modeTags = {
  gemini: 'OFF',
  assist: 'Assist',
  copilot: 'Copilot',
  balanced: 'Balanced',
  delegate: 'Delegate',
  autopilot: 'Autopilot',
};
const concurrencyBanners = {
  solo: 'Keep at most 1 active GPT worker. Use gpt_run or a single gpt_swarm worker and skip helper fan-out unless the user explicitly requests parallel workers for this turn.',
  auto: 'Default to one worker through investigation, edits and tests to reuse thread cache. Use 2–3 workers only for independent parallel modules or a high-risk independent verifier. Start a short scout only for parallel forks into multiple worktrees; use @peer [handoff] on gpt_board.',
  parallel: 'Proactively use 2–4 workers where work can run independently, up to 6 active GPT workers. Use 1-to-N gpt_swarm and @peer [handoff] on gpt_board to close the loop without waking Gemini.',
};
const now = () => Date.now() / 1000;
const text = (value) => typeof value === 'string' ? value.trim() : '';
const step = (systemMessage) => ({ systemMessage: { systemMessage } });


function truthyEnv(value) {
  const raw = text(value).toLowerCase();
  return Boolean(raw) && !['0', 'false', 'no', 'off', 'solo', 'none'].includes(raw);
}

function envSwarmSignal(env = process.env) {
  return truthyEnv(env.GEMPT_SWARM_MODE) || truthyEnv(env.GEMPT_IS_SWARM) || truthyEnv(env.GEMPT_SWARM_ROLE);
}

function workerSignal(payload) {
  const parent = text(payload.parentConversationId) || text(payload.parent_conversation_id);
  const role = [payload.swarmRole, payload.swarm_role, payload.agentRole, payload.agent_role, payload.role, process.env.GEMPT_SWARM_ROLE]
    .map((value) => text(value).toLowerCase()).find(Boolean);
  return payload.isSubagent === true || payload.is_subagent === true || Boolean(text(payload.subagentType) || text(payload.subagent_type))
    || Boolean(parent && parent !== (payload.conversationId || payload.conversation_id)) || ['worker', 'verifier', 'narrator', 'subagent', 'member'].includes(role)
    || (!role && envSwarmSignal()) || hostSubagentSignal(payload.conversationId || payload.conversation_id);
}

function hostSubagentSignal(conversation) {
  if (!text(conversation)) return false;
  const ctx = readHostContext(configPath);
  return Array.isArray(ctx?.subagent_conversations) && ctx.subagent_conversations.includes(conversation);
}

function stateFilePath(conversation) {
  return hookStatePath(configPath, conversation);
}

async function updateState(conversation, operation, { requirePersistence = false } = {}) {
  if (!text(conversation)) return requirePersistence ? false : operation({});
  const file = stateFilePath(conversation);
  try {
    return await withLock(`${file}.node.lock`, async () => {
      const stored = readJsonSafe(file);
      const state = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
      const previous = JSON.stringify(state);
      const result = await operation(state);
      if (JSON.stringify(state) !== previous) atomicJson(file, state);
      return result;
    });
  } catch {
    return requirePersistence ? false : operation(readJsonSafe(file) || {}, false);
  }
}

function resetTurnUsage(state) {
  state.explore_count = 0;
  state.read_bytes = 0;
  state.cmd_count = 0;
  state.inspect_run_count = 0;
  state.non_chore_ask_count = 0;
  state.native_subagent_count = 0;
  delete state.fresh_note_shown;
  delete state.fresh_bypass_turn;
  delete state.assist_dispatch;
}

function updateTurn(state, payload, event, promptHash) {
  const turnId = payload.turnId ?? payload.turn_id;
  const invocation = payload.invocationNum ?? payload.invocation_num;
  const invocationId = payload.invocationId ?? payload.invocation_id;
  const steps = payload.initialNumSteps ?? payload.initial_num_steps;
  const marker = turnId != null ? `turn:${turnId}` : '';
  const restart = event === 'PreInvocation' && (invocation === 0 || invocation === 1)
    && state.last_invocation_num > invocation && (!marker || marker !== state.turn_marker);
  const entry = event === 'PreInvocation' && (invocation === 0 || invocation == null || restart);
  const invocationMarker = entry && invocationId != null ? `invocation:${invocationId}` : '';
  const invocationChanged = invocationMarker && invocationMarker !== (state.entry_invocation ?? state.turn_marker);
  const promptChanged = promptHash && state.prompt_hash && promptHash !== state.prompt_hash;
  const legacyEntry = entry && invocation === 0 && !marker && !invocationMarker && steps != null && state.turn_steps != null
    && steps !== state.turn_steps && state.last_invocation_num === 0;
  const lateMarker = marker && !state.turn_marker?.startsWith('turn:') && !promptChanged && !restart && !invocationChanged;
  const identityChanged = marker ? marker !== state.turn_marker && !lateMarker : invocationChanged || promptChanged;
  if (!state.turn_serial || identityChanged || restart || legacyEntry) {
    state.turn_serial = (Number(state.turn_serial) || 0) + 1;
    state.turn_marker = marker || invocationMarker;
    state.entry_invocation = invocationMarker;
    state.turn_key = `${state.turn_serial}:${state.turn_marker || 'prompt'}`;
    state.turn_steps = entry ? steps ?? null : null;
    state.prompt_hash = promptHash;
    delete state.revoked_bypass_prompt;
    resetTurnUsage(state);
  } else {
    if (lateMarker) state.turn_marker = marker;
    if (invocationMarker) state.entry_invocation = invocationMarker;
  }
  if (entry && invocation === 0 && steps != null) state.turn_steps = steps;
  if (promptHash) state.prompt_hash = promptHash;
  if (event === 'PreInvocation' && invocation != null) state.last_invocation_num = invocation;
  return state.turn_key;
}

function recentFailures(getRunSnapshot, { conversationId = '' } = {}) {
  try {
    const { latest, strictError } = getRunSnapshot();
    if (strictError) return false;
    const configured = Number(text(process.env.GEMPT_CIRCUIT_WINDOW_SEC) || 600);
    const window = Number.isNaN(configured) ? 600 : configured;
    let failures = 0;
    for (const record of latest) {
      if (!['finished', 'failed', 'outcome_unknown'].includes(record?.state)) continue;
      // Scope failure breaker to the current conversation when records carry host_conversation_id
      // so quota/errors in one session never cross-lock unrelated sessions.
      if (conversationId && record.host_conversation_id && record.host_conversation_id !== conversationId) continue;
      const finished = typeof record.finished_at === 'number' ? record.finished_at : record.mtimeMs / 1000;
      if (now() - finished > window || record.state === 'finished') break;
      // Upstream quota/cooldown/gateway errors mean GPT is unavailable, not broken locally; never lock Gemini tools.
      if (record.infra_failure) continue;
      if (++failures >= 2) return true;
    }
  } catch {}
  return false;
}

function sessionModelHint(cfg, family, leadMode) {
  const policy = cfg?.routing_policy;
  const paired = getPairing(policy, family);
  const active = paired === 'default' || paired === 'auto' ? null : paired;
  const ids = [
    ...Object.values(policy?.pairings || {}),
    ...Object.values(cfg?.tiers || {}).flatMap(t => [t?.exec_model, t?.consult_model, t?.escalate_model]),
    cfg?.utility?.model,
  ];
  const valid = id => typeof id === 'string' && /^[\w./:@+-]{1,80}$/.test(id) && id.includes('/');
  const others = [...new Set(ids.filter(id => valid(id) && id !== active))].slice(0, 4);
  return {
    modelMeta: valid(active) ? `, model=${active}` : '',
    hint: ` Set model="..." on gpt_run/gpt_ask${leadMode ? '' : '/gpt_swarm'} or omit for pairing/default.`
      + (others.length ? ` Options: ${others.join(', ')}.` : '')
      + (leadMode ? '' : ' List via gpt_swarm(action="models", all=true).'),
  };
}

async function runnerProblem(family, cfg) {
  const [{ resolveRunnerId }, { pidAlive }] = await Promise.all([
    import(`${runtime}core/runners/registry.mjs`),
    import(`${runtime}magpie_plugin/lib/app-server-process.mjs`),
  ]);

  const policy = cfg?.routing_policy;
  const pairing = policy?.pairings?.[family];
  const tier = cfg?.tiers?.[policy?.default_tier || 'sonnet'];
  const model = pairing && pairing !== 'default' ? pairing : tier?.exec_model || tier?.consult_model;
  const runner = resolveRunnerId({ cfg: cfg || {}, model });
  if (!runner.ok && !['auto', 'codex'].includes(cfg?.execution?.default_cli || 'auto')) return runner.error;
  if (!runner.ok || runner.cli === 'codex') {
    const overridePath = text(process.env.GEMPT_APP_SERVER_STATE);
    let state;
    try {
      state = readJsonSafe(overridePath ? resolvePath(overridePath) : join(dirname(configPath), 'app-server.json'));
    } catch {
      return null;
    }
    const pid = Math.trunc(Number(state?.pid));
    if (!state) return 'Codex app-server state is unavailable. Check gpt_ctl status.';
    if (state.status !== 'running' || state.healthy === false || !state.ws_url || !pidAlive(pid)) {
      const cause = state.status !== 'running' ? `status=${state.status || 'unknown'}` : state.healthy === false
        ? 'health check failed' : !state.ws_url ? 'missing WebSocket endpoint' : `PID ${pid} is not running`;
      return `GemPT runner is unhealthy (${cause}). Use gpt_ctl(action="restart_server") or request an explicit override.`;
    }
  }
  return null;
}

function normalizedPath(path) {
  return path.replaceAll('\\', '/').toLowerCase();
}

function exemptPath(path) {
  const normalized = normalizedPath(path);
  return basename(normalized) === 'skill.md' || exemptParts.some((part) => `${normalized}/`.includes(part))
    || assetExts.has(extname(normalized).slice(1));
}

function sourceWrite(path, args) {
  if (!path) return false;
  const normalized = normalizedPath(path);
  const suffix = extname(normalized).slice(1);
  if (docExts.has(suffix)) return false;
  if (configExts.has(suffix)) {
    return ['Target', 'Replacement', 'Content', 'OldString', 'NewString'].some((key) => {
      if (typeof args[key] !== 'string' || !args[key]) return false;
      const lines = args[key].split(/\r\n|[\r\n\v\f\x1c-\x1e\x85\u2028\u2029]/);
      return lines.length - (lines.at(-1) === '' ? 1 : 0) > 15;
    });
  }
  return sourceExts.has(suffix) || ['dockerfile', 'makefile', 'cmakelists.txt', 'justfile', 'procfile'].includes(basename(normalized));
}

export function shellWriteTargets(segment) {
  const source = typeof segment === 'string' ? segment : String(segment?.header || '');
  if (!source.trim()) return [];
  const words = [];
  let i = 0;
  while (i < source.length) {
    while (i < source.length && /\s/.test(source[i])) i++;
    if (i >= source.length) break;
    // Match top-level redirection operators (>, >>, >|, 1>, 2>, &>, &>>)
    const redir = /^(?:\d+|&)?(?:>>|>\||>)/.exec(source.slice(i));
    if (redir) {
      words.push({ type: 'redir', value: redir[0] });
      i += redir[0].length;
      continue;
    }
    let token = '';
    let hasContent = false;
    while (i < source.length && !/\s/.test(source[i])) {
      const ch = source[i];
      if (ch === '\\' && i + 1 < source.length) {
        token += source[i + 1];
        hasContent = true;
        i += 2;
        continue;
      }
      if (ch === '\'' || ch === '"') {
        hasContent = true;
        const q = ch;
        i++;
        while (i < source.length && source[i] !== q) {
          if (q === '"' && source[i] === '\\' && i + 1 < source.length) {
            token += source[i + 1];
            i += 2;
          } else {
            token += source[i++];
          }
        }
        if (i < source.length) i++;
        continue;
      }
      if (ch === '>') break;
      token += ch;
      hasContent = true;
      i++;
    }
    if (hasContent) words.push({ type: 'word', value: token });
  }
  const targets = [];
  const redirTargetIndices = new Set();
  for (let idx = 0; idx < words.length; idx++) {
    if (words[idx].type === 'redir' && words[idx + 1]?.type === 'word') {
      redirTargetIndices.add(idx + 1);
      const candidate = words[idx + 1].value;
      if (isPlausibleWritePath(candidate)) targets.push(candidate);
    }
  }
  const plainWords = words
    .filter((w, idx) => w.type === 'word' && !redirTargetIndices.has(idx))
    .map((w) => w.value);
  const [verb = '', ...args] = plainWords;
  const operands = args.filter(arg => !arg.startsWith('-'));
  if (/^(?:tee|touch|rm)(?:\.exe)?$/i.test(verb)) targets.push(...operands.filter(isPlausibleWritePath));
  if (/^(?:cp|mv)(?:\.exe)?$/i.test(verb) && operands.length >= 2 && isPlausibleWritePath(operands.at(-1))) targets.push(operands.at(-1));
  if (/^sed(?:\.exe)?$/i.test(verb) && args.some(arg => /^-i|^--in-place/.test(arg)) && operands.length && isPlausibleWritePath(operands.at(-1))) targets.push(operands.at(-1));
  return targets;
}

function contextTokens(path) {
  if (!text(path)) return 0;
  let fd;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const tail = Buffer.alloc(Math.min(size, 65_536));
    const length = readSync(fd, tail, 0, tail.length, size - tail.length);
    for (const line of tail.toString('utf8', 0, length).split(/\r?\n/).reverse()) {
      if (!line.includes('PLANNER_RESPONSE')) continue;
      let value;
      try { value = JSON.parse(line); } catch { continue; }
      if (value?.type === 'PLANNER_RESPONSE') {
        return ['input_tokens', 'output_tokens', 'cache_read_tokens']
          .reduce((sum, key) => sum + (Math.trunc(Number(value[key])) || 0), 0);
      }
    }
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return 0;
}

function toolRequest(payload) {
  const { name: rawName, args } = payload.toolCall || { name: payload.tool_name, args: payload.tool_input };
  const name = rawName === 'Read' ? 'read_file' : rawName;
  const input = parseToolArguments(args);
  const toolName = name === 'call_mcp_tool' && input.ServerName === 'gempt_gempt' ? input.ToolName
    : typeof name === 'string' ? name.replace(/^mcp_gempt_gempt_/, '') : name;
  const command = name === 'run_command' ? text(input.CommandLine ?? input.command) : '';
  const parsedSegments = splitShellSegments(command);
  const segments = parsedSegments.map((seg) => seg.header);
  const toolInput = gemptTools.has(toolName) ? parseToolArguments(name === 'call_mcp_tool' ? input.Arguments : input) : input;
  const dispatches = gemptTools.has(toolName) ? [[toolName, toolInput]] : segments.map(gemptCliDispatch).filter(Boolean);
  return { name, input, toolName, command, segments, parsedSegments, toolInput, dispatches };
}

export async function handle(payload) {
  const { workspacePaths = payload.workspace_paths, modelName } = payload;
  const hookEventName = payload.hookEventName ?? payload.hook_event_name ?? (payload.toolCall ? 'PreToolUse' : undefined);
  const request = hookEventName === 'PreToolUse' ? toolRequest(payload) : null;
  const dispatchArgs = request?.dispatches[0]?.[1];
  const payloadHost = text(payload.conversationId) || text(payload.conversation_id);
  const sessionId = text(dispatchArgs?.session_id);
  const prior = isValidSessionId(sessionId) && readJsonSafe(join(resolveSessionsDir(), `${sessionId}.json`));
  const dispatchCwd = text(dispatchArgs?.cwd) || text(prior?.cwd);
  const context = !payloadHost && dispatchCwd && readDispatchContext(configPath,
    resolve(process.env.GEMPT_WORKSPACE_ROOT || '.', dispatchCwd));
  const fallback = payloadHost || (context?.recorded_at_ms ? context.conversation_id : '');
  const conversationId = dispatchArgs ? sessionPolicyHost(dispatchArgs, prior, fallback) : payloadHost;
  if (conversationId) cleanupHookState(stateFilePath(conversationId));
  const family = modelName === 'gemini-pro-orchestrator' ? 'carbon'
    : /(?:^|[^a-z0-9])(hydrogen|neon|carbon)(?:$|[^a-z0-9])/i.exec(String(modelName))?.[1]?.toLowerCase();
  if (payloadHost && (hookEventName !== 'PreToolUse' || workspacePaths?.length)) {
    await updateHostContext(payloadHost, workspacePaths, { geminiFamily: family, configPath });
  }
  const cfg = resolveEffectiveConfig(readJsonSafe(configPath), conversationId);
  const quotaSwitch = resolveQuotaWorkSplit(cfg, {
    configPath, env: process.env, model: dispatchArgs?.model, cli: dispatchArgs?.cli,
  });
  const ordinary = quotaSwitch.effective;
  const profile = WORKLOAD.profiles[ordinary];
  const leadMode = profile.orchestrator === 'gpt_lead';
  const quotas = profile.workspace_budget;
  const execEnabled = isWorkSplitExecEnabled(ordinary);
  const modeTag = modeTags[ordinary] || 'Balanced';
  const concurrency = getConcurrency(cfg);
  const concurrencyHint = concurrencyBanners[concurrency] ?? concurrencyBanners.auto;
  const scoped = Boolean(cfg.scope_meta.profile || cfg.scope_meta.has_overrides);
  const scopeSource = cfg.scope_meta.sources?.['routing_policy.work_split'] || 'global';
  const scopeTag = scoped ? ` [scope=${conversationId ? 'conversation' : 'workspace'}; work_split_source=${scopeSource}]` : '';
  const bindingHint = scoped
    ? ' Include host_conversation_id=' + JSON.stringify(conversationId) + ' on new GemPT dispatches.' + scopeTag
    : '';
  const guidance = leadMode ? `${autopilotBanner} ${waitHint}`
    : ordinary === 'copilot' ? `${copilotBanner} ${waitHint}`
    : execEnabled ? `${workSplitBanners[ordinary]} ${changeRoute} ${reviewRoute} ${concurrencyHint} ${waitHint}` : '';
  let isWorker = workerSignal(payload);
  const syncState = state => {
    const previous = state.active_work_split ?? state.routing_key?.split(':')[0];
    if (previous && previous !== ordinary) {
      if (state.fresh_bypass_turn && state.prompt_hash) state.revoked_bypass_prompt = state.prompt_hash;
      resetTurnUsage(state);
    }
    state.active_work_split = ordinary;
    if (isWorker) state.is_worker = true;
    else isWorker = Boolean(state.is_worker);
  };
  const userInput = String(payload.lastUserInput || '');
  const explicitBypass = override.test(userInput);
  let bypass = explicitBypass;
  const promptHash = userInput.trim() ? createHash('sha1').update(userInput.trim()).digest('hex').slice(0, 16) : '';
  let runSnapshot;
  const getRunSnapshot = () => runSnapshot ??= readRunReceiptSnapshot(resolveSessionsDir());
  const freshOptions = { profile: ordinary, transcriptPath: payload.transcriptPath, getRunSnapshot };
  const prepareTurn = state => {
    const active = parallelOverride.test(userInput);
    if (text(payload.transcriptPath)) state.transcript_path = resolve(payload.transcriptPath);
    const priorKey = state.turn_key;
    const priorPrompt = state.prompt_hash;
    const key = updateTurn(state, payload, hookEventName, promptHash);
    if (conversationId && !isWorker) {
      turnFreshControl(conversationId, state, freshOptions, hookEventName === 'PreInvocation');
      if (explicitBypass && !state.revoked_bypass_prompt && (key !== priorKey || !priorPrompt)) state.fresh_bypass_turn = key;
      bypass = state.fresh_bypass_turn === key && Boolean(key);
    }
    if (promptHash && (active || state.parallel_bypass?.turn_key !== promptHash)) {
      state.parallel_bypass = { active, turn_key: promptHash, host_turn: key, at: now() };
    }
    if (bypass && execEnabled && !state.bypass_turns?.[key]) {
      const at = now();
      const turns = state.bypass_turns ||= {};
      for (const [prior, time] of Object.entries(turns)) {
        if (time < at - 7 * 86400) delete turns[prior];
      }
      turns[key] = at;
      state.bypass_count = (Number(state.bypass_count) || 0) + 1;
      state.updated_at = at;
    }
  };
  if (request) {
    await updateState(conversationId, state => {
      syncState(state);
      prepareTurn(state);
    });
    const allow = { decision: 'allow' };
    const { name, input, toolName, command, segments, toolInput, dispatches } = request;
    if (nativeTools.has(name) && !bypass && profile.native_subagents !== 'allow') {
      const subagent = text(input.SubagentName ?? input.SubagentType ?? input.AgentName ?? input.Name
        ?? input.Subagent ?? input.subagent_name ?? input.subagent_type ?? input.subagent ?? input.agent ?? input.name ?? input.type);
      if (name === 'invoke_subagent' && hostSubagents.has(subagent)) return allow;
      if (profile.native_subagents === 'host_only') {
        return { decision: 'deny', reason: `[GemPT ${modeTag}] Native dispatch is limited to browser and image-generator.` };
      }
      const reserved = await updateState(conversationId, state => {
        const count = state.native_subagent_count || 0;
        if (count >= profile.native_subagent_limit) return false;
        state.native_subagent_count = count + 1;
        return true;
      }, { requirePersistence: true });
      return reserved ? allow : { decision: 'deny', reason: `[GemPT ${modeTag}] Native subagent quota used this turn.` };
    }
    if (leadMode && !bypass) {
      const roots = dispatches.filter(([dispatch]) => dispatch === 'gpt_run').length;
      if (roots > 1 || (roots === 1 && hasActiveRoot(conversationId, getRunSnapshot()))) {
        return { decision: 'deny', reason: '[GemPT Autopilot] One active GPT lead per conversation. Use the current lead or wait for its receipt.' };
      }
    }
    for (const [dispatch, params] of dispatches) {
      const policy = checkWorkSplitDispatch(ordinary, dispatch, params, { bypass });
      if (!policy.allowed) {
        return { decision: 'deny', reason: quotaSwitch.autoSuspended ? formatQuotaFallbackBanner(quotaSwitch) : policy.reason };
      }
    }
    const inspectRuns = dispatches.filter(([dispatch, params]) => dispatch === 'gpt_run' && params.access === 'inspect').length;
    if (inspectRuns && quotas.inspect_runs !== null) {
      if (!conversationId) return { decision: 'deny', reason: '[GemPT Assist] Provide host_conversation_id for the per-turn inspect allowance.' };
      const reserved = await updateState(conversationId, (state) => {
        const inspections = (state.inspect_run_count || 0) + inspectRuns;
        if (inspections > quotas.inspect_runs) return false;
        state.inspect_run_count = inspections;
        return true;
      }, { requirePersistence: true });
      if (!reserved) return { decision: 'deny', reason: `[GemPT ${modeTag}] Each host conversation can reserve ${quotas.inspect_runs} read-only gpt_run per user turn. Inspect allowance used. For 1–5 known files use synchronous gpt_ask(file_paths) for compact findings and line references.` };
    }
    if (gemptTools.has(toolName)) {
      const parentId = text(toolInput?.host_conversation_id);
      if (toolName !== 'gpt_ctl' && parentId && payloadHost && parentId !== payloadHost) {
        await updateHostContext(payloadHost, workspacePaths, { parentId, geminiFamily: family, configPath });
      }
      if (payloadHost && payloadHost === conversationId && !isWorker && text(toolInput?.cwd)) {
        const root = text(process.env.GEMPT_WORKSPACE_ROOT);
        const cwd = root ? resolve(root, text(toolInput.cwd)) : text(toolInput.cwd);
        let validatedCwd;
        try {
          validatedCwd = normalizeWorkspaceCwd(cwd, { configPath });
        } catch {
          // Invalid working directories must not create a conversation binding.
        }
        if (validatedCwd) await bindToolCwd(conversationId, validatedCwd, { geminiFamily: family, configPath });
      }
      return allow;
    }
    if (name === 'call_mcp_tool') return allow;
    if (!execEnabled || bypass) return allow;
    const write = name === 'edit_file' || name === 'write_file';
    if (!write && name !== 'run_command' && !readTools.has(name)) return allow;
    const strictShell = name === 'run_command' && quotas.workspace_reads === 0 && quotas.non_metadata_commands === 0 && profile.native_subagents === 'host_only';
    if (name === 'run_command' && !strictShell) {
      if (!command || gemptCommand(command)) return allow;
      // Manual Swarm workers can pass a file as the goal on stdin without exempting arbitrary shell pipelines.
      const stdin = isWorker && /^((?:cat|Get-Content|gc)\s+[^|;&\r\n]+)\|\s*(gempt(?:\.cmd)?\s+run\s+(?:.*\s)?--goal\s+-)$/i.exec(command);
      if (stdin && externalReadSegment(stdin[1].trim(), () => true) && gemptCommand(stdin[2])) return allow;
    }
    const host = readHostContext(configPath);
    const context = Object.values(host.by_workspace || {}).find((entry) => entry?.conversation_id === conversationId)
      || (host.conversation_id === conversationId ? host : null);
    const roots = [workspacePaths, context?.workspace_paths, [text(process.env.GEMPT_WORKSPACE_ROOT)], [text(payload.cwd)]]
      .map((paths) => Array.isArray(paths) ? paths.map(text).filter(Boolean) : []).find((paths) => paths.length) || [];
    const baseCwd = text(payload.cwd) || roots[0];
    const toolCwd = text(input.Cwd) || text(input.WorkingDirectory);
    const readCwd = toolCwd && baseCwd ? resolve(baseCwd, toolCwd) : toolCwd || baseCwd;
    const exempt = (path) => exemptWorkspacePath(path, roots, readCwd);
    const targets = ['Path', 'TargetFile', 'AbsolutePath', 'file_path', 'absolute_path', 'path', 'SearchPath', 'DirectoryPath', 'Directory', 'SearchDirectory', 'DirectoryToList']
      .map((key) => text(input[key])).filter(Boolean);
    if (profile.native_subagents === 'host_only' && (name === 'read_file' || name === 'view_file')) {
      const range = readRange(input);
      const oversized = targets.find(path => {
        const absolute = resolve(readCwd || '.', path);
        return generatedToolOutput.test(normalizedPath(absolute)) && generatedReadExceedsBudget(absolute, range);
      });
      if (oversized) {
        return { decision: 'deny', reason: `[GemPT Delegate] Generated tool output ${JSON.stringify(oversized)} exceeds the 8 KiB direct-read budget. `
          + 'Retry with ByteOffset and ByteLength (or ByteLimit) covering at most 8 KiB, StartLine/EndLine covering at most 8 KiB, '
          + 'or give the absolute path to the active GPT worker or gpt_run(access="inspect", workspace="inherit") and ask for a short error summary with line references.' };
      }
    }
    if (name !== 'run_command' && targets.length && targets.every(exempt)) return allow;
    const cwd = readCwd || (targets[0] && dirname(targets[0])) || '.';
    const writes = write ? targets : segments.flatMap(shellWriteTargets);
    const gatedWrite = writes.find(path => !exempt(path) && (quotas.workspace_writes === 0 || (quotas.source_writes === 0 && sourceWrite(path, input))));
    if (gatedWrite || (write && !targets.length && quotas.workspace_writes === 0)) {
      const problem = await runnerProblem(family, cfg).catch(() => null);
      if (problem) return { decision: 'deny', reason: `[GemPT ${modeTag} Write Gate] ${problem}` };
      return { decision: 'deny', reason: `[GemPT ${modeTag} Write Gate] Workspace edit (${gatedWrite || cwd}) routed to GemPT execution. `
        + `Use gpt_run(access="change", workspace="inherit")${leadMode ? ' for the GPT lead' : ' or gpt_swarm'} with cwd=${JSON.stringify(cwd)} and access="change". ${leadMode ? '' : concurrencyHint} ${waitHint}` };
    }
    if (write) return allow;
    // Domain-aware relaxation: do not hijack non-code everyday/admin workspaces (e.g. course selection, PDFs, browser ops)
    // under balanced/copilot modes unless touching source files, while retaining the 32 KiB direct-read cap.
    const hasSourceTarget = targets.some((target) => sourceWrite(target, input));
    const localMode = !strictShell && ['balanced', 'copilot'].includes(ordinary);
    const nonEngineeringAllow = localMode && !hasSourceTarget && isDefinitelyNonCodeWorkspace(roots, cwd, cfg);
    if (nonEngineeringAllow && !['read_file', 'view_file'].includes(name)) return allow;
    let readBytes = 0;
    if (ordinary === 'balanced' && ['read_file', 'view_file'].includes(name)) {
      const range = readRange(input);
      for (const path of new Set(targets)) {
        if (!exempt(path)) readBytes += estimateReadBytes(path, readCwd || '.', range);
      }
      if (readBytes === Infinity) return { decision: 'deny', reason: 'File exceeds the 32 KiB balanced direct-read limit. Request a narrow line range (<=200 lines) or use gpt_ask(file_paths) / gpt_run.' };
    }
    if (nonEngineeringAllow) return allow;
    const checked = strictShell ? delegateSegments(command) : segments;
    const charges = { explore_count: Number(readTools.has(name)), cmd_count: Number(checked === null) };
    for (const segment of checked || []) {
      if (metadataSegment(segment, readCwd) || gemptCommand(segment) || (!strictShell && externalReadSegment(segment, exempt))) continue;
      if (localMode && !writes.length && isNonEngineeringCommand(segment, exempt)) continue;
      const counter = readCommand.test(gitDirectoryCommand(segment)) ? 'explore_count' : 'cmd_count';
      charges[counter] = strictShell ? charges[counter] + 1 : 1;
    }
    if (!charges.explore_count && !charges.cmd_count) return allow;
    const recent = recentFailures(getRunSnapshot, { conversationId });
    const problem = recent && await runnerProblem(family, cfg).catch(() => null);
    const failureNotice = 'Two recent runs failed or have unknown outcomes. Inspect their receipts with gpt_ctl.';
    const exceeded = await updateState(conversationId, (state) => {
      const limits = { explore_count: quotas.workspace_reads, cmd_count: quotas.non_metadata_commands };
      for (const [counter, charge] of Object.entries(charges)) {
        const limit = limits[counter];
        const count = (state[counter] || 0) + charge;
        if (charge && limit !== null && count > limit) {
          if (limit === 0) state[counter] = count;
          return { counter, count, limit };
        }
      }
      const totalReadBytes = (state.read_bytes || 0) + readBytes;
      if (readBytes >= 4 * 1024 && totalReadBytes > directReadLimit) {
        return { counter: 'read_bytes', count: totalReadBytes, limit: directReadLimit };
      }
      if (recent) return null;
      if (readBytes) state.read_bytes = totalReadBytes;
      for (const [counter, charge] of Object.entries(charges)) state[counter] = (state[counter] || 0) + charge;
      state.updated_at = now();
      return null;
    });
    if (!exceeded) return recent ? { decision: 'deny', reason: `[GemPT ${modeTag}] ${problem || failureNotice}` } : allow;
    const { counter, count, limit } = exceeded;
    if (counter === 'read_bytes') return { decision: 'deny', reason: `[GemPT Balanced] This read would use ${count} bytes this turn (budget ${limit}). Request a smaller range or use gpt_ask(file_paths) / gpt_run.` };
    const exploring = counter === 'explore_count';
    const gate = exploring ? 'Explore Stop-Loss' : 'Command Gate';
    const activity = exploring ? 'workspace content read/search' : 'non-meta command';
    if (leadMode) return { decision: 'deny', reason: `[GemPT Autopilot ${gate}] ${autopilotBanner} ${waitHint}` };
    return { decision: 'deny', reason: `[GemPT ${modeTag} ${gate}] Attempt ${count} for a ${activity} this turn (limit ${limit}). ${recent ? failureNotice + ' ' : ''}${reviewRoute} `
      + `${changeRoute} For repo work, use gpt_run(access="change", workspace="inherit") or gpt_ask(file_paths) (cwd=${JSON.stringify(cwd)}). ${concurrencyHint} ${waitHint}` };
  }
  if (!conversationId) return {};
  const route = execEnabled ? `${ordinary}:${concurrency}` : ordinary;
  const routingKey = route + (scoped ? ':scoped' : '');
  const rememberRouting = (state) => {
    if (state.routing_key?.split(':')[0] === ordinary) return false;
    state.routing_key = routingKey;
    state.updated_at = now();
    return true;
  };
  if (hookEventName === 'SessionStart') {
    if (!await updateState(conversationId, state => {
      syncState(state);
      if (text(payload.transcriptPath)) state.transcript_path = resolve(payload.transcriptPath);
      if (conversationId && !isWorker) turnFreshControl(conversationId, state, freshOptions);
      return rememberRouting(state);
    })) return {};
    const effortMode = getAutoEffort(cfg?.routing_policy) ? 'auto' : getMcpEffort(cfg?.routing_policy);
    const { modelMeta, hint } = sessionModelHint(cfg, family, leadMode);
    const effortMeta = ` [effort=${effortMode}${modelMeta}]`;
    if (ordinary === 'gemini') return { injectSteps: [step(quotaSwitch.autoSuspended ? formatQuotaFallbackBanner(quotaSwitch) : offBanner)] };
    const resumedPrefix = quotaSwitch.autoResumed ? `${formatQuotaResumedBanner(quotaSwitch)}\n` : '';
    if (ordinary === 'assist') {
      return { injectSteps: [step(`${resumedPrefix}GemPT v${GEMPT_VERSION} active: assist (Gemini leads${family ? `, family=${family}` : ''})${effortMeta}.\n`
        + assistBanner + bindingHint + hint)] };
    }
    return { injectSteps: [step(`${resumedPrefix}GemPT v${GEMPT_VERSION} active: ${ordinary} (concurrency=${concurrency}${family ? `, family=${family}` : ''})${effortMeta}.\n`
      + guidance + bindingHint + hint)] };
  }
  const tokens = Math.floor(contextTokens(payload.transcriptPath) / 1000);
  const steps = await updateState(conversationId, (state, persistent = true) => {
    syncState(state);
    const priorTurn = state.turn_key;
    if (hookEventName === 'PreInvocation') prepareTurn(state);
    const result = [];
    const shown = new Set((Array.isArray(state.milestones_shown) ? state.milestones_shown : []).filter(Number.isFinite));
    const highest = milestones.findLast((value) => tokens >= value && !shown.has(value));
    if (highest) {
      milestones.filter((value) => value <= highest).forEach((value) => shown.add(value));
      state.milestones_shown = [...shown].sort((left, right) => left - right);
      state.updated_at = now();
      result.push({ systemMessage: { systemMessage: '', metadata: {
        user_markdown: `⚠️ 当前会话上下文已达 **${tokens}k tokens**（越过 ${highest}k 里程碑），继续多轮对话将成倍重放 Gemini 缓存。建议输入 \`/compact\` 压缩上下文，或开新对话继续。`,
      } } });
    }
    if (hookEventName === 'PreInvocation' && rememberRouting(state)) {
      const modeMsg = ordinary === 'gemini'
        ? (quotaSwitch.autoSuspended ? formatQuotaFallbackBanner(quotaSwitch) : offBanner)
        : ordinary === 'assist' ? `[GemPT Assist] ${assistBanner}`
        : `[GemPT ${modeTag}] concurrency=${concurrency}. ${guidance}`;
      result.push(step(quotaSwitch.autoResumed ? `${formatQuotaResumedBanner(quotaSwitch)}\n${modeMsg}` : modeMsg));
    }
    const invocation = payload.invocationNum ?? payload.invocation_num ?? 0;
    const entry = invocation === 0 || (invocation === 1 && priorTurn !== state.turn_key);
    if (persistent && hookEventName === 'PreInvocation' && entry && !isWorker && !bypass && ordinary !== 'gemini'
        && state.fresh_control?.low && !state.fresh_control.hinted && !localOrExplanatory.test(userInput)) {
      const task = `${payload.taskPhase ?? payload.task_phase ?? payload.phase ?? ''} ${userInput}`;
      const hint = freshHint(state.fresh_control, {
        serial: state.turn_serial,
        delegatable: payload.delegatable == null ? delegatableTask.test(userInput) : payload.delegatable === true,
        pending: payload.pending || pendingTask.test(task) || getRunSnapshot().receipts.some(run =>
          run.host_conversation_id === conversationId && (pendingTask.test(run.state) || verificationTask.test(run.state) || repairTask.test(run.state))),
        verification: payload.verification || verificationTask.test(task),
        repair: payload.repair || repairTask.test(task),
      });
      if (hint) {
        state.fresh_control = hint.control;
        result.push(step(hint.message));
      }
    }
    return result;
  });
  return steps.length ? { injectSteps: steps } : {};
}

if (process.argv[1] && existsSync(process.argv[1]) && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  console.log(JSON.stringify(await handle(JSON.parse(Buffer.concat(chunks).toString('utf8')))));
}
