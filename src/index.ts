#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { digest } from './digest.js';
import { createServer, VERSION } from './server.js';

const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-v')) {
  console.log(VERSION);
  process.exit(0);
}
if (args.includes('--help') || args.includes('-h')) {
  console.log(`token-saver-mcp ${VERSION}

MCP server (stdio) that returns compact views of project files to save tokens.

Tools: project_map, file_outline, read_symbol, read_slice, search_compact,
       digest_log, json_shape

Usage:
  token-saver-mcp [--root <dir>]          start the MCP server
  <command> 2>&1 | token-saver-mcp digest [--max <lines>]
  token-saver-mcp digest <file> [--max <lines>]

Root (the only tree the server may read): --root <dir>, env TOKEN_SAVER_ROOT,
env CLAUDE_PROJECT_DIR, or the current directory.
Env: TOKEN_SAVER_QUIET=1 hides the savings footer,
     TOKEN_SAVER_NO_GITIGNORE=1 disables .gitignore filtering.`);
  process.exit(0);
}

if (args[0] === 'digest') {
  const m = args.indexOf('--max');
  const max = m >= 0 ? Math.max(10, Number(args[m + 1]) || 60) : 60;
  const file = args.slice(1).find((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--max');
  let input: string;
  try {
    input = readFileSync(file ?? 0, 'utf8');
  } catch (e) {
    console.error(`[token-saver-mcp] cannot read ${file ?? 'stdin'}: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  process.stdout.write(`${digest(input, max).text}\n`);
  process.exit(0);
}

const flag = args.indexOf('--root');
const requested = (flag >= 0 ? args[flag + 1] : undefined) ?? process.env.TOKEN_SAVER_ROOT ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
let root: string;
try {
  root = realpathSync(path.resolve(requested));
} catch {
  console.error(`[token-saver-mcp] root directory not found: ${requested}`);
  process.exit(1);
}

process.on('unhandledRejection', (r) => console.error('[token-saver-mcp] unhandled rejection:', r));
process.on('uncaughtException', (e) => console.error('[token-saver-mcp] uncaught exception:', e));

await createServer(root).connect(new StdioServerTransport());
console.error(`[token-saver-mcp] v${VERSION} ready, root: ${root}`);
