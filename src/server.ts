import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { ToolError } from './fsutil.js';
import { digestLog, estimateTokens, fileOutline, jsonShapeTool, projectMap, readSlice, readSymbol, searchCompact } from './tools.js';

function readVersion(): string {
  try {
    return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string }).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export const VERSION = readVersion();
const MAX_OUTPUT_CHARS = 40_000;

export const INSTRUCTIONS = [
  'These tools return compact views of project files to save tokens. Prefer them over reading whole files or dumping command output:',
  '1) project_map to orient (shows token cost per folder); 2) file_outline to see a file\'s structure;',
  '3) read_symbol or read_slice to read only the needed part; 4) search_compact instead of broad grep output;',
  '5) digest_log for long logs/build output; 6) json_shape for big JSON; 7) estimate_tokens before reading something large.',
  'Read a full file only when you really need all of it.',
].join(' ');

async function respond(run: () => Promise<string>): Promise<CallToolResult> {
  try {
    let text = await run();
    if (text.length > MAX_OUTPUT_CHARS) text = `${text.slice(0, MAX_OUTPUT_CHARS)}\n[output truncated – narrow the request]`;
    return { content: [{ type: 'text', text }] };
  } catch (error) {
    const msg = error instanceof ToolError ? error.message : `Unexpected error: ${error instanceof Error ? error.message : String(error)}`;
    return { isError: true, content: [{ type: 'text', text: msg }] };
  }
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const pathField = (d: string) => z.string().min(1).max(1024).describe(d);
const optPath = (d: string) => z.string().min(1).max(1024).optional().describe(d);

/** `root` is the only directory tree the server may read (symlink-safe). */
export function createServer(root: string): McpServer {
  const server = new McpServer({ name: 'token-saver-mcp', version: VERSION }, { instructions: INSTRUCTIONS });

  server.registerTool(
    'project_map',
    {
      title: 'Project map',
      description: 'Compact folder tree with estimated token cost per folder/file. Use first to orient and to see what is expensive to read.',
      inputSchema: {
        path: optPath('Directory relative to the root. Default: root.'),
        depth: z.number().int().min(1).max(8).default(3).describe('Tree depth (1–8, default 3).'),
        maxPerDir: z.number().int().min(5).max(200).default(25).describe('Entries per folder before collapsing (default 25).'),
      },
      annotations: READ_ONLY,
    },
    (a) => respond(() => projectMap(root, a)),
  );

  server.registerTool(
    'file_outline',
    {
      title: 'File outline',
      description: 'List classes, functions, types and headings of a source file with line numbers instead of reading it. Supports TS/JS, Python, C/C++/C#/Java, Go, Rust, Lua, Markdown.',
      inputSchema: { path: pathField('File path relative to the root.') },
      annotations: READ_ONLY,
    },
    (a) => respond(() => fileOutline(root, a)),
  );

  server.registerTool(
    'read_symbol',
    {
      title: 'Read one symbol',
      description: 'Read only the body of a function/class/type by name (found via the outline). Much cheaper than reading the whole file.',
      inputSchema: {
        path: pathField('File path relative to the root.'),
        symbol: z.string().min(1).max(200).describe('Name of the function, class or type (case-insensitive; partial names match).'),
        maxLines: z.number().int().min(5).max(400).default(120).describe('Maximum lines per match (default 120).'),
      },
      annotations: READ_ONLY,
    },
    (a) => respond(() => readSymbol(root, a)),
  );

  server.registerTool(
    'read_slice',
    {
      title: 'Read line range',
      description: 'Read a line range of a file (1-based, inclusive) with line numbers. Max 400 lines per call.',
      inputSchema: {
        path: pathField('File path relative to the root.'),
        startLine: z.number().int().min(1).describe('First line (1-based).'),
        endLine: z.number().int().min(1).describe('Last line (inclusive).'),
      },
      annotations: READ_ONLY,
    },
    (a) => respond(() => readSlice(root, a)),
  );

  server.registerTool(
    'search_compact',
    {
      title: 'Compact search',
      description: 'Search text/regex across the project. Results grouped per file, lines clipped, capped. Case-insensitive literal by default.',
      inputSchema: {
        query: z.string().min(1).max(500).describe('Text or regular expression to find.'),
        path: optPath('Directory or file relative to the root. Default: root.'),
        regex: z.boolean().default(false).describe('Treat query as a regular expression.'),
        caseSensitive: z.boolean().default(false),
        glob: z.string().min(1).max(200).optional().describe('Only files matching this glob, e.g. "*.ts" or "src/**/*.cpp".'),
        maxResults: z.number().int().min(1).max(200).default(30).describe('Maximum hit lines shown (default 30).'),
        context: z.number().int().min(0).max(5).default(0).describe('Context lines around each hit (default 0).'),
      },
      annotations: READ_ONLY,
    },
    (a) => respond(() => searchCompact(root, a)),
  );

  server.registerTool(
    'digest_log',
    {
      title: 'Digest log',
      description: 'Condense a long log or build/test output: groups repeated lines (×N), keeps errors and warnings, head and tail. Pass a file path or the text itself.',
      inputSchema: {
        path: optPath('Log file relative to the root.'),
        text: z.string().max(2_000_000).optional().describe('Raw text to condense (alternative to path).'),
        maxLines: z.number().int().min(10).max(300).default(60).describe('Output budget in lines (default 60).'),
      },
      annotations: READ_ONLY,
    },
    (a) => respond(() => digestLog(root, a)),
  );

  server.registerTool(
    'json_shape',
    {
      title: 'JSON shape',
      description: 'Show the structure of a large JSON/JSONL file (keys, types, array lengths, one sample value per field) instead of its content.',
      inputSchema: { path: pathField('JSON file relative to the root.') },
      annotations: READ_ONLY,
    },
    (a) => respond(() => jsonShapeTool(root, a)),
  );

  server.registerTool(
    'estimate_tokens',
    {
      title: 'Estimate tokens',
      description: 'Estimate how many tokens files or folders would cost if read completely, largest first.',
      inputSchema: {
        paths: z.array(z.string().min(1).max(1024)).min(1).max(50).describe('Files or folders relative to the root.'),
        top: z.number().int().min(1).max(100).default(15).describe('How many of the largest files to list (default 15).'),
      },
      annotations: READ_ONLY,
    },
    (a) => respond(() => estimateTokens(root, a)),
  );

  return server;
}
