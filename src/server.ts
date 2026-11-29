import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { ToolError } from './fsutil.js';
import { digestLog, fileOutline, jsonShapeTool, projectMap, readSlice, readSymbol, searchCompact } from './tools.js';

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
  return self && /\.(?:m?js|ts)$/.test(self) ? `node "${self}" digest` : 'npx -y token-saver-mcp digest';
}

export function instructions(): string {
  return [
    'Cheap read-only views; prefer them to full reads.',
    'project_map: orient. file_outline: see a file. read_symbol/read_slice: read only what you need.',
    'search_compact: grep. json_shape: big JSON. digest_log: logs.',
    `Long command output: pipe it, e.g. \`npm test 2>&1 | ${digestCommand()}\`.`,
    'To edit, Read with offset/limit taken from the line numbers shown.',
  ].join(' ');
}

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
// Bounds are checked with refine() so they stay out of the JSON schema the model pays for on every request.
const str = (max: number) => z.string().refine((s) => s.length > 0 && s.length <= max, `must be 1-${max} chars`);
const int = (min: number, max: number) => z.number().refine((n) => Number.isInteger(n) && n >= min && n <= max, `must be an integer ${min}-${max}`);
const pathField = (d: string) => str(1024).describe(d);
const optPath = (d: string) => str(1024).optional().describe(d);

/** `root` is the only directory tree the server may read (symlink-safe). */
export function createServer(root: string): McpServer {
  const server = new McpServer({ name: 'token-saver-mcp', version: VERSION }, { instructions: instructions() });

  const tool = (name: string, description: string, inputSchema: z.ZodRawShape, run: (a: never) => Promise<string>): void => {
    server.registerTool(name, { description, inputSchema, annotations: READ_ONLY }, ((a: never) => respond(() => run(a))) as never);
  };

  tool(
    'project_map',
    'Folder tree with token cost per entry (gitignore applied). Use first.',
    {
      path: optPath('Dir (default root)'),
      depth: int(1, 8).default(3),
      maxPerDir: int(5, 200).default(20),
    },
    (a: { path?: string; depth: number; maxPerDir: number }) => projectMap(root, a),
  );

  tool('file_outline', 'Functions/classes/types/headings of a file with line numbers.', { path: pathField('File') }, (a: { path: string }) =>
    fileOutline(root, a),
  );

  tool(
    'read_symbol',
    'Body of one function/class by name.',
    {
      path: pathField('File'),
      symbol: str(200).describe('Name, case-insensitive, partial ok'),
      maxLines: int(5, 400).default(120),
    },
    (a: { path: string; symbol: string; maxLines: number }) => readSymbol(root, a),
  );

  tool(
    'read_slice',
    'Lines start-end (1-based, max 400).',
    { path: pathField('File'), startLine: int(1, 1_000_000), endLine: int(1, 1_000_000) },
    (a: { path: string; startLine: number; endLine: number }) => readSlice(root, a),
  );

  tool(
    'search_compact',
    'Grep the project; hits grouped per file, lines clipped. Literal, case-insensitive by default.',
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
    'digest_log',
    'Condense a log: repeats grouped (×N), errors/warnings kept. Pass path; text only for output you already have.',
    {
      path: optPath('Log file'),
      text: z.string().max(2_000_000).optional(),
      maxLines: int(10, 300).default(60),
    },
    (a: { path?: string; text?: string; maxLines: number }) => digestLog(root, a),
  );

  tool('json_shape', 'Structure of a JSON/JSONL file: keys, array lengths, sample values.', { path: pathField('File') }, (a: { path: string }) =>
    jsonShapeTool(root, a),
  );

  return server;
}
