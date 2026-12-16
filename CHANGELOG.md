# Changelog

## 1.4.0

Claude picks the tools more often by itself (an analysis of 73 sessions found them used in only 2).

- **SessionStart hook** (plugin): one short rule (~70 tokens) at session start, after `/clear` and after compaction, so the habit survives long sessions. Names how many solutions are saved. `TOKEN_SAVER_SESSION_HOOK=off` turns it off.
- **Bash hook** (plugin): blocks once, with the cheaper alternative, `git diff` without a summary flag (use `git_diff`), test/build/lint runs whose output is not piped or redirected (pipe into `digest`, exact command included) and `cat` of a large file. Repeating the command always goes through. `TOKEN_SAVER_GUARD_BASH=off` turns it off.
- Read hook threshold lowered from ≈6k to ≈4k tokens.
- Server instructions and tool descriptions now say which built-in each tool replaces ("instead of Read/Grep/git diff"), and how to load the tools when Claude Code defers them (ToolSearch "+token-saver").
- Hook file is now `plugin/guard.mjs`; `guard-read.mjs` still works. `npm run overhead` measures the fixed context cost: 1,523 o200k tokens (tool definitions 1,196, instructions 256, SessionStart 71), +198 vs 1.3.

## 1.3.0

- **Solution memory**: `remember` saves a finished solution (title, tags, content) for later sessions, `recall` finds it again by keywords (one line per hit) and loads one in full by `id`. Reuse instead of solving and writing the same thing again.
- Per project by default, `scope: "global"` for every project. Stored outside the project in `~/.local/state/token-saver/memory/`. Same title or id updates instead of duplicating; content with API keys, tokens or private keys is refused.
- **Prompt hook** (plugin): names up to three saved solutions that fit the prompt in one short line; adds nothing when none fits. `TOKEN_SAVER_RECALL_HOOK=off` turns it off.
- `token-saver memory [query]` and `token-saver memory --show <id>` on the command line; `savings` reports how often saved solutions were reused.
- `TOKEN_SAVER_NO_MEMORY=1` turns the feature off entirely (tool definitions stay at the 1.2 size).

## 1.2.0

- **`git_diff`**: changed lines per function without context, lockfile bodies skipped, long hunks shortened (−64% vs `git diff` on 40 real commits). Also as CLI: `git diff | token-saver diff`.
- **Test output filter**: `digest_log` and `token-saver digest` recognise test runs (vitest, jest, mocha, pytest, unittest, go, cargo, rspec, phpunit …) and keep only failures with their error and location plus the summary.
- **Read cache**: repeated `file_outline`/`read_symbol`/`read_slice`/`data_shape` calls answer "unchanged" or only the changed lines; the third identical call returns the full text. The `Read` hook also skips an unchanged full re-read once.
- **`callers`**: call sites of a function across the project, each with its enclosing function.
- **`data_shape`** replaces `json_shape` and adds YAML and CSV/TSV (column types, empties, value sets). Markdown outlines show the token cost per section.
- **`savings`** tool and `token-saver stats`: tokens saved per session and all time, including the Read hook.
- npm package renamed to `token-saver` (`token-saver-mcp` was taken); both commands are installed. `server.json` and the release workflow publish to the official MCP Registry.

## 1.1.0

- **Claude Code plugin**: install with `/plugin marketplace add tobertraubling2004-design/Token_Saver`. Bundles the server (`plugin/server.mjs`, no `npm install` needed) and a `Read` hook that suggests the cheaper tools once per session before a large file is read in full.
- **GDScript** is outlined properly (`func`, `static func`, `class_name`, inner `class`, `signal`, `enum`). 1.0 used Python rules and missed most Godot functions.
- New outline languages: Ruby, PHP, shell, Objective-C. Ruby and Lua blocks now end at their `end`.
- **`.gitignore` support** (nested files, globs, `**`, negation, dir-only rules); lockfiles, `*.min.js`, `*.map` and Godot `*.import` files are skipped.
- `search_compact`: `maxResults` counts hit lines only (file headers no longer eat the budget), max 8 hits per file, long lines clipped around the match, files beyond the budget listed in one line.
- `digest` CLI: `cmd 2>&1 | token-saver digest` condenses command output before it reaches the context. The server instructions give the exact command.
- `json_shape` detects maps (versions, ids, dates) and merges their values; terser notation. Large JSON and logs (up to 64 MB) are accepted.
- Terser output everywhere and a much smaller tool surface: tool definitions are about half the tokens of 1.0 (608 vs 1,185 o200k tokens), which is paid on every request.
- `estimate_tokens` removed: `project_map` shows the same numbers and also accepts a file path.
- Root falls back to `CLAUDE_PROJECT_DIR`. `TOKEN_SAVER_QUIET=1` hides the savings footer, `TOKEN_SAVER_NO_GITIGNORE=1` turns off gitignore filtering.
- `npm run bench`: reproducible measurement against real repositories.

## 1.0.0

- Initial release: 8 read-only tools.
