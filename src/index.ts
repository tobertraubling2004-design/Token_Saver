#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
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
       digest_log, json_shape, estimate_tokens

Usage:
  token-saver-mcp [--root <dir>]

The server can only read inside the root directory:
  --root <dir>        or env TOKEN_SAVER_ROOT, default: current directory`);
  process.exit(0);
}

const flag = args.indexOf('--root');
const requested = (flag >= 0 ? args[flag + 1] : undefined) ?? process.env.TOKEN_SAVER_ROOT ?? process.cwd();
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
