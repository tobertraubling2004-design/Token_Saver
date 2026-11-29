import path from 'node:path';

export interface Symbol {
  line: number; // 1-based
  kind: string;
  name: string;
  sig: string;
}

interface Rule {
  re: RegExp;
  kind: string;
  name: number;
}

const CONTROL = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'else', 'do', 'sizeof', 'new', 'delete', 'throw', 'case', 'using', 'typedef']);

const JS: Rule[] = [
  { re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+(\w+)/, kind: 'function', name: 1 },
  { re: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+(\w+)/, kind: 'class', name: 1 },
  { re: /^\s*(?:export\s+)?(?:declare\s+)?(interface|type|enum)\s+(\w+)/, kind: 'type', name: 2 },
  { re: /^\s*(?:export\s+)?(?:const|let|var)\s+(\w+)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*(?::[^=]+)?=>/, kind: 'function', name: 1 },
  { re: /^\s{2,}(?:(?:public|private|protected|static|async|override|readonly|get|set)\s+)*(\w+)\s*(?:<[^>]*>)?\([^)]*\)\s*(?::\s*[^{;]+)?\{\s*(?:\}\s*)?$/, kind: 'method', name: 1 },
];

const PY: Rule[] = [
  { re: /^\s*(?:async\s+)?def\s+(\w+)/, kind: 'function', name: 1 },
  { re: /^\s*class\s+(\w+)/, kind: 'class', name: 1 },
];

const CLIKE: Rule[] = [
  { re: /^\s*(?:template\s*<[^>]*>\s*)?(class|struct|enum(?:\s+class)?|interface|namespace|union)\s+(?:\w+_API\s+)?(\w+)/, kind: 'type', name: 2 },
  {
    re: /^\s{0,8}(?:(?:public|private|protected|internal|static|virtual|override|inline|constexpr|explicit|friend|FORCEINLINE|async|extern|final|abstract|sealed|const|unsigned)\s+)*[\w:<>,*&~[\]\s]+?[\s*&]+([A-Za-z_~][\w:]*)\s*\(/,
    kind: 'function',
    name: 1,
  },
];

const GO: Rule[] = [
  { re: /^func\s+(?:\([^)]*\)\s*)?(\w+)/, kind: 'function', name: 1 },
  { re: /^type\s+(\w+)\s+(?:struct|interface)/, kind: 'type', name: 1 },
];

const RUST: Rule[] = [
  { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+(\w+)/, kind: 'function', name: 1 },
  { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|impl(?:<[^>]*>)?)\s+(\w+)/, kind: 'type', name: 1 },
];

const LUA: Rule[] = [{ re: /^\s*(?:local\s+)?function\s+([\w.:]+)/, kind: 'function', name: 1 }];

/** GDScript (Godot): `func`, `static func`, `class_name`, inner `class`, `signal`, `enum`. */
const GD: Rule[] = [
  { re: /^\s*(?:@\w+\s+)*(?:static\s+)?func\s+(\w+)/, kind: 'function', name: 1 },
  { re: /^\s*class_name\s+(\w+)/, kind: 'class', name: 1 },
  { re: /^\s*class\s+(\w+)/, kind: 'class', name: 1 },
  { re: /^\s*signal\s+(\w+)/, kind: 'signal', name: 1 },
  { re: /^\s*enum\s+(\w+)/, kind: 'type', name: 1 },
];

const RUBY: Rule[] = [
  { re: /^\s*def\s+((?:self\.)?[\w?!=]+)/, kind: 'function', name: 1 },
  { re: /^\s*(?:class|module)\s+([\w:]+)/, kind: 'class', name: 1 },
];

const PHP: Rule[] = [
  { re: /^\s*(?:(?:public|private|protected|static|abstract|final)\s+)*function\s+&?(\w+)/, kind: 'function', name: 1 },
  { re: /^\s*(?:(?:abstract|final|readonly)\s+)*(?:class|interface|trait|enum)\s+(\w+)/, kind: 'class', name: 1 },
];

const SH: Rule[] = [{ re: /^\s*(?:function\s+([\w-]+)|([\w-]+)\s*\(\)\s*\{?)/, kind: 'function', name: 1 }];
const MD: Rule[] = [{ re: /^(#{1,6})\s+(.+?)\s*#*\s*$/, kind: 'heading', name: 2 }];

const BY_EXT: Record<string, Rule[]> = {
  '.ts': JS, '.tsx': JS, '.js': JS, '.jsx': JS, '.mjs': JS, '.cjs': JS,
  '.py': PY,
  '.c': CLIKE, '.h': CLIKE, '.cpp': CLIKE, '.hpp': CLIKE, '.cc': CLIKE, '.cs': CLIKE, '.java': CLIKE, '.kt': CLIKE, '.swift': CLIKE, '.m': CLIKE, '.mm': CLIKE,
  '.gd': GD, '.rb': RUBY, '.php': PHP, '.sh': SH, '.bash': SH,
  '.go': GO, '.rs': RUST, '.lua': LUA, '.md': MD, '.mdx': MD,
};

const HEADER_EXT = new Set(['.h', '.hpp']);
/** Languages where `#` starts a comment. */
const HASH_COMMENT = new Set([PY, GD, RUBY, SH]);
/** Blocks delimited by indentation (Python, GDScript) or by a closing `end` (Ruby, Lua). */
const INDENT_EXT = new Set(['.py', '.gd']);
const END_EXT = new Set(['.rb', '.lua']);

export function supportsOutline(file: string): boolean {
  return path.extname(file).toLowerCase() in BY_EXT;
}

/** Regex based outline: fast, dependency free and good enough to navigate. Not a full parser. */
export function outline(file: string, lines: string[]): Symbol[] {
  const ext = path.extname(file).toLowerCase();
  const rules = BY_EXT[ext];
  if (!rules) return [];
  const isHeader = HEADER_EXT.has(ext);
  const out: Symbol[] = [];
  let inBlockComment = false;
  lines.forEach((raw, i) => {
    const line = raw.trimEnd();
    if (inBlockComment) {
      if (line.includes('*/')) inBlockComment = false;
      return;
    }
    const trimmed = line.trimStart();
    if (trimmed.startsWith('/*') && !trimmed.includes('*/')) {
      inBlockComment = true;
      return;
    }
    if (trimmed.startsWith('//') || trimmed.startsWith('#!') || (HASH_COMMENT.has(rules) && trimmed.startsWith('#'))) return;
    for (const rule of rules) {
      const m = rule.re.exec(line);
      if (!m) continue;
      const name = m[rule.name] ?? m[rule.name + 1];
      if (!name || CONTROL.has(name) || CONTROL.has(trimmed.split(/[\s(]/)[0] ?? '')) continue;
      // C-like function rule: skip prototypes in source files and statements.
      if (rules === CLIKE && rule.kind === 'function' && (/;\s*$/.test(line) && !isHeader)) continue;
      if (rules === CLIKE && rule.kind === 'function' && /[=]/.test(line.slice(0, line.indexOf('(')))) continue;
      const kind = rule.kind === 'heading' ? `h${(m[1] ?? '#').length}` : rule.kind;
      // Keep nesting visible with one space per level, drop trailing `{`.
      const lead = line.length - trimmed.length;
      const level = line.startsWith('\t') ? lead : Math.floor(lead / (lead % 4 === 0 ? 4 : 2));
      let sig = trimmed.replace(/\s*\{\s*\}?\s*$/, '');
      if (sig.length > 100) sig = `${sig.slice(0, 100)}…`;
      out.push({ line: i + 1, kind, name, sig: ' '.repeat(Math.min(level, 6)) + sig });
      break;
    }
  });
  return out;
}

/**
 * Find the last line (1-based, inclusive) of the block starting at `startLine`.
 * Python: by indentation. Others: by brace balance. Capped at `maxLines`.
 */
export function blockEnd(file: string, lines: string[], startLine: number, maxLines = 400): number {
  const start = startLine - 1;
  const limit = Math.min(lines.length, start + maxLines);
  const ext = path.extname(file).toLowerCase();
  if (INDENT_EXT.has(ext) || END_EXT.has(ext)) {
    const indent = (s: string): number => s.length - s.trimStart().length;
    const base = indent(lines[start] ?? '');
    let end = start;
    for (let i = start + 1; i < limit; i++) {
      const l = lines[i] ?? '';
      if (l.trim() === '') continue;
      if (indent(l) <= base) {
        // Ruby/Lua: include the closing `end` (or `end)` / `end,`).
        if (END_EXT.has(ext) && indent(l) === base && /^end\b/.test(l.trim())) end = i;
        break;
      }
      end = i;
    }
    return end + 1;
  }
  let depth = 0;
  let opened = false;
  for (let i = start; i < limit; i++) {
    const l = (lines[i] ?? '').replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""').replace(/\/\/.*$/, '');
    for (const ch of l) {
      if (ch === '{') {
        depth++;
        opened = true;
      } else if (ch === '}') {
        depth--;
      }
    }
    if (opened && depth <= 0) return i + 1;
    if (!opened && i - start >= 6) return start + 1; // one-liner / prototype
    if (!opened && /;\s*$/.test(l)) return i + 1;
  }
  return limit;
}
