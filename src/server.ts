import { readFileSync, promises as fs } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { MAX_BIG_BYTES, resolveInside, ToolError } from './fsutil.js';
import { lineDelta } from './delta.js';
import { MAX_CONTENT, Memory, memoryDisabled } from './memory.js';
import { report, Stats } from './stats.js';
import { estimate, statusText, update, weeklyDisabled } from './weekly.js';
import { callers, dataShape, digestLog, fileOutline, gitDiffTool, projectMap, readSlice, readSymbol, searchCompact } from './tools.js';

function readVersion(): string {
  try {
    return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string }).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export const VERSION = readVersion();
const MAX_OUTPUT_CHARS = 40_000;

/** Command that condenses piped output, pointing at this very script. */
export function digestCommand(): string {
  const self = process.argv[1];
  return self && /\.(?:m?js|ts)$/.test(self) ? `node "${self}" digest` : 'npx -y token-saver digest';
}

export function instructions(): string {
  return [
    'Use these tools by default instead of the built-ins whenever you do not need a whole file verbatim; they return the same facts for ~10-30% of the tokens.',
    'Instead of Read on a code file: file_outline, then read_symbol (one function/class) or read_slice (line range). Unknown project: project_map.',
    'Instead of Grep/grep with content: search_compact. Who calls a function: callers. Instead of `git diff`: git_diff.',
    `Logs, test or build output: digest_log, or pipe the command: \`npm test 2>&1 | ${digestCommand()}\`.`,
    'JSON/YAML/CSV/large Markdown: data_shape before reading.',
    'A repeated read answers "unchanged" or only the delta; ask again for the full text. To edit, Read with offset/limit around the lines shown.',
    ...(memoryDisabled()
      ? []
      : ['Solution memory: before writing a non-trivial solution, call recall with a few keywords and reuse a fit. After solving something reusable (fix, snippet, command, setup), call remember: short title, tags, the essential solution.']),
    'If these tools are deferred, load them all in one ToolSearch call (query "+token-saver", max_results 12).',
  ].join(' ');
}

/** Short reminder the plugin's SessionStart hook adds to the context (also after /clear and compaction). */
export function sessionContext(memoryNote?: string): string {
  const memory = memoryDisabled() ? '' : ` Before a non-trivial solution: recall; after a reusable one: remember${memoryNote ? ` (${memoryNote})` : ''}.`;
  return `token-saver is active: prefer its MCP tools to whole-file Read, Grep content and raw git diff/test/build output (file_outline, read_symbol, search_compact, git_diff, digest_log, data_shape).${memory}`;
}

interface Out {
  text: string;
  /** Characters the built-in alternative would have returned (for the savings statistic). */
  base?: number | undefined;
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
/** remember/recall write only token-saver's own memory files, never the project. */
const WRITES = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
// Bounds are checked with refine() so they stay out of the JSON schema the model pays for on every request.
const str = (max: number) => z.string().refine((s) => s.length > 0 && s.length <= max, `must be 1-${max} chars`);
const int = (min: number, max: number) => z.number().refine((n) => Number.isInteger(n) && n >= min && n <= max, `must be an integer ${min}-${max}`);
const pathField = (d: string) => str(1024).describe(d);
const optPath = (d: string) => str(1024).optional().describe(d);

/** Size of a file inside root, or undefined. */
async function sizeOf(root: string, p: string | undefined): Promise<{ abs: string; size: number; mtime: number } | undefined> {
  if (!p) return undefined;
  try {
    const r = await resolveInside(root, p);
    const st = await fs.stat(r.abs);
    return st.isFile() && st.size <= MAX_BIG_BYTES ? { abs: r.abs, size: st.size, mtime: st.mtimeMs } : undefined;
  } catch {
    return undefined;
  }
}

interface CacheEntry {
  stamp: string;
  text: string;
  /** The last answer was a stub ("unchanged"/delta): the next identical call gets the full text. */
  stub: boolean;
}

/** `root` is the only directory tree the server may read (symlink-safe). */
export function createServer(root: string, stats = new Stats()): McpServer {
  const server = new McpServer({ name: 'token-saver', version: VERSION }, { instructions: instructions() });
  const cache = new Map<string, CacheEntry>();
  const noCache = Boolean(process.env.TOKEN_SAVER_NO_CACHE);

  async function respond(name: string, args: Record<string, unknown>, run: () => Promise<Out>, cacheable: boolean): Promise<CallToolResult> {
    try {
      const file = cacheable ? await sizeOf(root, args.path as string | undefined) : undefined;
      const key = `${name}\0${JSON.stringify(args)}`;
      const prev = file && !noCache ? cache.get(key) : undefined;
      const stamp = file ? `${file.mtime}:${file.size}` : '';
      let { text, base } = await run();
      if (text.length > MAX_OUTPUT_CHARS) text = `${text.slice(0, MAX_OUTPUT_CHARS)}\n[output truncated – narrow the request]`;
      let reply = text;
      if (prev && !prev.stub) {
        if (prev.stamp === stamp || prev.text === text) {
          reply = `${args.path}: unchanged since your last ${name} call. Call again for the full text.`;
        } else {
          const delta = lineDelta(prev.text, text);
          if (delta.length < text.length * 0.6) reply = `${args.path}: changed since your last ${name} call; delta (- old, + new):\n${delta}\nCall again for the full text.`;
        }
        if (reply !== text) base = text.length;
      }
      if (file && !noCache) cache.set(key, { stamp, text, stub: reply !== text });
      if (name !== 'savings') stats.add(name, reply.length, base);
      return { content: [{ type: 'text', text: reply }] };
    } catch (error) {
      const msg = error instanceof ToolError ? error.message : `Unexpected error: ${error instanceof Error ? error.message : String(error)}`;
      return { isError: true, content: [{ type: 'text', text: msg }] };
    }
  }

  /** Register a tool. File tools are cached; their baseline is the file size. */
  const tool = <A extends Record<string, unknown>>(
    name: string,
    description: string,
    inputSchema: z.ZodRawShape,
    run: (a: A) => Promise<string | Out>,
    opts: { cache?: boolean; base?: (a: A) => Promise<number | undefined>; writes?: boolean } = {},
  ): void => {
    const handler = (a: A) =>
      respond(
        name,
        a,
        async () => {
          const r = await run(a);
          const out = typeof r === 'string' ? { text: r } : r;
          return { text: out.text, base: out.base ?? (opts.base ? await opts.base(a) : undefined) };
        },
        opts.cache ?? false,
      );
    server.registerTool(name, { description, inputSchema, annotations: opts.writes ? WRITES : READ_ONLY }, handler as never);
  };
  const fileBase = async (a: { path?: string }) => (await sizeOf(root, a.path))?.size;

  tool(
    'project_map',
    'Folder tree with token cost per entry (gitignore applied). Use first in an unknown project, instead of ls/find/Glob.',
    { path: optPath('Dir (default root)'), depth: int(1, 8).default(3), maxPerDir: int(5, 200).default(20) },
    (a: { path?: string; depth: number; maxPerDir: number }) => projectMap(root, a),
  );

  tool('file_outline', 'Functions/classes/types/headings of a file with line numbers. Use before Read on any code file.', { path: pathField('File') }, (a: { path: string }) => fileOutline(root, a), {
    cache: true,
    base: fileBase,
  });

  tool(
    'read_symbol',
    'Body of one function/class by name. Use instead of Read when you need one symbol.',
    { path: pathField('File'), symbol: str(200).describe('Name, case-insensitive, partial ok'), maxLines: int(5, 400).default(120) },
    (a: { path: string; symbol: string; maxLines: number }) => readSymbol(root, a),
    { cache: true, base: fileBase },
  );

  tool(
    'read_slice',
    'Lines start-end (1-based, max 400). Use instead of a whole-file Read.',
    { path: pathField('File'), startLine: int(1, 1_000_000), endLine: int(1, 1_000_000) },
    (a: { path: string; startLine: number; endLine: number }) => readSlice(root, a),
    { cache: true, base: fileBase },
  );

  tool(
    'callers',
    'Call sites of a function across the project, each with its enclosing function.',
    { symbol: str(200), path: optPath('Dir or file'), glob: str(200).optional(), maxResults: int(1, 200).default(40) },
    (a: { symbol: string; path?: string; glob?: string; maxResults: number }) => callers(root, a),
  );

  tool(
    'search_compact',
    'Grep the project; hits grouped per file, lines clipped. Literal, case-insensitive by default. Use instead of Grep/grep for matching lines.',
    {
      query: str(500),
      path: optPath('Dir or file'),
      regex: z.boolean().default(false),
      caseSensitive: z.boolean().default(false),
      glob: str(200).optional().describe('e.g. *.ts or src/**/*.cpp'),
      maxResults: int(1, 200).default(30).describe('Hit lines'),
      context: int(0, 5).default(0),
    },
    (a: { query: string; path?: string; regex: boolean; caseSensitive: boolean; glob?: string; maxResults: number; context: number }) => searchCompact(root, a),
  );

  tool(
    'git_diff',
    'Compact git diff: changed lines per function, no context. Default: uncommitted changes vs HEAD. Use instead of `git diff`.',
    {
      ref: str(200).optional().describe('e.g. HEAD~3, main...HEAD'),
      path: optPath('Limit to path'),
      staged: z.boolean().default(false),
      stat: z.boolean().default(false).describe('Files only'),
      maxLines: int(20, 1000).default(200),
    },
    async (a: { ref?: string; path?: string; staged: boolean; stat: boolean; maxLines: number }) => {
      const r = await gitDiffTool(root, a);
      return { text: r.text, base: r.raw };
    },
  );

  tool(
    'digest_log',
    'Condense a log or test output: test failures only, else repeats grouped (×N) with errors kept. Pass path; text only for output you already have.',
    { path: optPath('Log file'), text: z.string().max(2_000_000).optional(), maxLines: int(10, 300).default(60) },
    (a: { path?: string; text?: string; maxLines: number }) => digestLog(root, a),
    { base: fileBase },
  );

  tool('data_shape', 'Structure of JSON/JSONL/YAML/CSV (keys, types, counts, samples) or Markdown sections.', { path: pathField('File') }, (a: { path: string }) => dataShape(root, a), {
    cache: true,
    base: fileBase,
  });

  const memory = memoryDisabled() ? undefined : new Memory(root);
  tool('savings', 'Tokens saved this session and all time.', {}, async () => [report(stats), memory?.summary()].filter(Boolean).join('\n'));

  if (memory) {
    tool(
      'recall',
      'Find solutions saved in earlier sessions (keywords) before solving something again; id loads one in full.',
      { query: str(500).optional(), id: str(20).optional(), limit: int(1, 20).default(5) },
      async (a: { query?: string; id?: string; limit: number }) => (a.id ? memory.get(a.id) : memory.search(a.query, a.limit)),
      { writes: true },
    );
    tool(
      'remember',
      'Save a finished, reusable solution for later sessions. Same title or id updates it. No secrets.',
      {
        title: str(200).optional().describe('What it solves, searchable'),
        content: z.string().max(MAX_CONTENT).optional().describe('The solution: code, commands, steps'),
        tags: z.array(str(40)).max(12).optional().describe("Keywords, also in the user's language"),
        scope: z.enum(['project', 'global']).default('project').describe('global: useful in any project'),
        id: str(20).optional().describe('Update or delete this one'),
        delete: z.boolean().default(false),
      },
      async (a: { title?: string; content?: string; tags?: string[]; scope: 'project' | 'global'; id?: string; delete: boolean }) => {
        if (a.delete) {
          if (!a.id) throw new ToolError('delete needs id.');
          return memory.forget(a.id);
        }
        if (!a.title || !a.content) throw new ToolError('title and content are required.');
        return memory.remember({ title: a.title, content: a.content, tags: a.tags, scope: a.scope, id: a.id });
      },
      { writes: true },
    );
  }

  if (!weeklyDisabled()) {
    tool(
      'weekly_limit',
      "Weekly usage limit pace from Claude Code's logs. When the user states their weekly limit %, pass it: it calibrates the estimate.",
      {
        percent: z.number().refine((n) => n >= 0 && n <= 100, 'must be 0-100').optional().describe('Weekly limit % used'),
        at: str(40).optional().describe('When read, if not now: "YYYY-MM-DD HH:MM"'),
        reset: str(40).optional().describe('e.g. "sat 19:00"'),
        tz: str(60).optional().describe('IANA zone'),
      },
      async (a: { percent?: number; at?: string; reset?: string; tz?: string }) => {
        try {
          return a.percent !== undefined || a.at || a.reset || a.tz ? update(a) : statusText(estimate(Date.now(), 4000));
        } catch (e) {
          throw new ToolError(e instanceof Error ? e.message : String(e));
        }
      },
      { writes: true },
    );
  }

  return server;
}
