#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { smartDigest as digest } from './digest.js';
import { compactDiff } from './diff.js';
import { createServer, VERSION } from './server.js';
import { report, Stats } from './stats.js';

const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-v')) {
  console.log(VERSION);
  process.exit(0);
}
if (args.includes('--help') || args.includes('-h')) {
  console.log(`token-saver ${VERSION}

MCP server (stdio) that returns compact views of project files to save tokens.

Tools: project_map, file_outline, read_symbol, read_slice, callers, search_compact,
       git_diff, digest_log, data_shape, savings

Usage:
  token-saver [--root <dir>]          start the MCP server
  <command> 2>&1 | token-saver digest [--max <lines>]
  token-saver digest <file> [--max <lines>]
  git diff | token-saver diff [--max <lines>]
  token-saver stats                   all-time token savings

Root (the only tree the server may read): --root <dir>, env TOKEN_SAVER_ROOT,
env CLAUDE_PROJECT_DIR, or the current directory.
Env: TOKEN_SAVER_QUIET=1 hides the savings footer,
     TOKEN_SAVER_NO_GITIGNORE=1 disables .gitignore filtering,
     TOKEN_SAVER_NO_CACHE=1 disables "unchanged" answers for repeated reads,
     TOKEN_SAVER_NO_STATS=1 disables the stats file (~/.local/state/token-saver).`);
  process.exit(0);
}

if (args[0] === 'stats') {
  process.stdout.write(`${report(new Stats(false), false)}\n`);
  process.exit(0);
}

if (args[0] === 'digest' || args[0] === 'diff') {
  const m = args.indexOf('--max');
  const max = m >= 0 ? Math.max(10, Number(args[m + 1]) || 60) : 60;
  const file = args.slice(1).find((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--max');
  let input: string;
  try {
    if (file) input = readFileSync(file, 'utf8');
    else {
      // Async read: readFileSync(0) fails with EAGAIN when stdin is a non-blocking pipe.
      const chunks: Buffer[] = [];
      for await (const c of process.stdin) chunks.push(c as Buffer);
      input = Buffer.concat(chunks).toString('utf8');
    }
  } catch (e) {
    console.error(`[token-saver] cannot read ${file ?? 'stdin'}: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  process.stdout.write(`${args[0] === 'diff' ? compactDiff(input, { maxLines: m >= 0 ? max : 200 }) : digest(input, max).text}\n`);
  process.exit(0);
}

const flag = args.indexOf('--root');
const requested = (flag >= 0 ? args[flag + 1] : undefined) ?? process.env.TOKEN_SAVER_ROOT ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
let root: string;
try {
  root = realpathSync(path.resolve(requested));
} catch {
  console.error(`[token-saver] root directory not found: ${requested}`);
  process.exit(1);
}

process.on('unhandledRejection', (r) => console.error('[token-saver] unhandled rejection:', r));
process.on('uncaughtException', (e) => console.error('[token-saver] uncaught exception:', e));

await createServer(root).connect(new StdioServerTransport());
console.error(`[token-saver] v${VERSION} ready, root: ${root}`);
