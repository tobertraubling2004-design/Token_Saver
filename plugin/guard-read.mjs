#!/usr/bin/env node
// Claude Code PreToolUse hook for `Read`: the first full read of a large text file in a session is
// blocked once with a hint to use the cheaper token-saver tools. Repeating the same Read is allowed.
// Never blocks on errors. Env: TOKEN_SAVER_GUARD=off, TOKEN_SAVER_GUARD_TOKENS (default 6000).
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const SKIP_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|pdf|ipynb)$/i;

function main() {
  if ((process.env.TOKEN_SAVER_GUARD ?? '').toLowerCase() === 'off') return 0;
  const limitTokens = Number(process.env.TOKEN_SAVER_GUARD_TOKENS) || 6000;
  const event = JSON.parse(readFileSync(0, 'utf8') || '{}');
  const input = event.tool_input ?? {};
  const file = input.file_path;
  if (typeof file !== 'string' || input.offset != null || input.limit != null || SKIP_EXT.test(file)) return 0;
  const info = statSync(file);
  if (!info.isFile()) return 0;
  const tokens = Math.ceil(info.size / 3.7);
  if (tokens < limitTokens) return 0;

  const dir = path.join(tmpdir(), 'token-saver-guard');
  const state = path.join(dir, `${String(event.session_id ?? 'default').replace(/[^\w-]/g, '_')}.json`);
  let seen = [];
  try {
    seen = JSON.parse(readFileSync(state, 'utf8'));
  } catch {
    /* first time */
  }
  if (seen.includes(file)) return 0;
  mkdirSync(dir, { recursive: true });
  writeFileSync(state, JSON.stringify([...seen, file].slice(-500)));

  const k = tokens >= 10000 ? `${Math.round(tokens / 1000)}k` : `${(tokens / 1000).toFixed(1)}k`;
  process.stderr.write(
    `token-saver: ${path.basename(file)} is ~${k} tokens. Cheaper: file_outline + read_symbol, search_compact, json_shape/digest_log (token-saver MCP), or Read with offset/limit. Need all of it? Repeat this Read.`,
  );
  return 2;
}

let code = 0;
try {
  code = main();
} catch {
  code = 0;
}
process.exit(code);
