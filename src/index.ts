#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { smartDigest as digest } from './digest.js';
import { compactDiff } from './diff.js';
import { Memory, memoryDisabled } from './memory.js';
import { createServer, sessionContext, VERSION } from './server.js';
import { report, Stats } from './stats.js';
import { estimate, sessionWarning, statusText, update, weeklyDisabled } from './weekly.js';

const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-v')) {
  console.log(VERSION);
  process.exit(0);
}
if (args.includes('--help') || args.includes('-h')) {
  console.log(`token-saver ${VERSION}

MCP server (stdio) that returns compact views of project files to save tokens.

Tools: project_map, file_outline, read_symbol, read_slice, callers, search_compact,
       git_diff, digest_log, data_shape, recall, remember, weekly_limit, savings

Usage:
  token-saver [--root <dir>]          start the MCP server
  <command> 2>&1 | token-saver digest [--max <lines>]
  token-saver digest <file> [--max <lines>]
  git diff | token-saver diff [--max <lines>]
  token-saver stats                   all-time token savings
  token-saver memory [query]          saved solutions of this project (+ global)
  token-saver memory --show <id>      one saved solution in full
  token-saver week [--percent 31] [--at "2026-12-20 21:30"] [--reset "sat 19:00"] [--tz Europe/Berlin]
                                      weekly limit pace (from Claude Code's logs); --percent sets an anchor

Root (the only tree the server may read): --root <dir>, env TOKEN_SAVER_ROOT,
env CLAUDE_PROJECT_DIR, or the current directory.
Env: TOKEN_SAVER_QUIET=1 hides the savings footer,
     TOKEN_SAVER_NO_GITIGNORE=1 disables .gitignore filtering,
     TOKEN_SAVER_NO_CACHE=1 disables "unchanged" answers for repeated reads,
     TOKEN_SAVER_NO_STATS=1 disables the stats file (~/.local/state/token-saver),
     TOKEN_SAVER_NO_MEMORY=1 disables the solution memory (recall/remember),
     TOKEN_SAVER_MEMORY_DIR sets where it is kept (default <stats dir>/memory),
     TOKEN_SAVER_NO_WEEKLY=1 disables the weekly limit pace (tool and SessionStart warning),
     TOKEN_SAVER_LANG=de|en language of the weekly messages (default: system locale).`);
  process.exit(0);
}

if (args[0] === 'stats') {
  process.stdout.write(`${report(new Stats(false), false)}\n`);
  process.exit(0);
}

/** Project root for CLI and hooks: CLAUDE_PROJECT_DIR, TOKEN_SAVER_ROOT or a fallback. */
const cliRoot = (fallback: string): string => {
  const r = process.env.TOKEN_SAVER_ROOT ?? process.env.CLAUDE_PROJECT_DIR ?? fallback;
  try {
    return realpathSync(path.resolve(r));
  } catch {
    return path.resolve(r);
  }
};

if (args[0] === 'week') {
  const opt = (k: string): string | undefined => {
    const i = args.indexOf(`--${k}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  try {
    const p = opt('percent');
    const changes = { percent: p === undefined ? undefined : Number(p.replace('%', '').replace(',', '.')), at: opt('at'), reset: opt('reset'), tz: opt('tz') };
    process.stdout.write(`${Object.values(changes).some((v) => v !== undefined) ? update(changes) : statusText(estimate(Date.now(), 4000))}\n`);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
  process.exit(0);
}

if (args[0] === 'memory') {
  const show = args.indexOf('--show');
  const mem = new Memory(cliRoot(process.cwd()));
  try {
    process.stdout.write(`${show >= 0 ? mem.get(args[show + 1] ?? '') : mem.search(args.slice(1).join(' ') || undefined, 50)}\n`);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
  process.exit(0);
}

// Claude Code SessionStart hook (startup, resume, /clear, compaction): a short usage rule (stdout becomes context).
if (args[0] === 'session-hook') {
  try {
    if ((process.env.TOKEN_SAVER_SESSION_HOOK ?? '').toLowerCase() !== 'off') {
      let cwd = process.cwd();
      try {
        const chunks: Buffer[] = [];
        for await (const c of process.stdin) chunks.push(c as Buffer);
        const input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { cwd?: string };
        if (typeof input.cwd === 'string') cwd = input.cwd;
      } catch {
        /* no or bad input: defaults */
      }
      let note: string | undefined;
      try {
        note = memoryDisabled() ? undefined : new Memory(cliRoot(cwd)).countNote();
      } catch {
        note = undefined;
      }
      let warning: ReturnType<typeof sessionWarning>;
      try {
        warning = weeklyDisabled() ? undefined : sessionWarning(estimate());
      } catch {
        warning = undefined;
      }
      const context = sessionContext(note);
      // With a weekly-limit warning: JSON, so the user sees it (systemMessage) and Claude gets a short note.
      process.stdout.write(
        warning
          ? `${JSON.stringify({ systemMessage: warning.user, hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: `${context} ${warning.claude}` } })}\n`
          : `${context}\n`,
      );
    }
  } catch {
    /* never block a session */
  }
  process.exit(0);
}

// Claude Code UserPromptSubmit hook: names saved solutions that fit the prompt (stdout becomes context).
if (args[0] === 'recall-hook') {
  try {
    if (!memoryDisabled() && (process.env.TOKEN_SAVER_RECALL_HOOK ?? '').toLowerCase() !== 'off') {
      const chunks: Buffer[] = [];
      for await (const c of process.stdin) chunks.push(c as Buffer);
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { prompt?: string; cwd?: string };
      const hint = typeof input.prompt === 'string' ? new Memory(cliRoot(input.cwd ?? process.cwd())).hint(input.prompt.slice(0, 4000)) : '';
      if (hint) process.stdout.write(`${hint}\n`);
    }
  } catch {
    /* never block a prompt */
  }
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
