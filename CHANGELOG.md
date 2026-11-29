# Changelog

## 1.1.0

- **Claude Code plugin**: install with `/plugin marketplace add tobertraubling2004-design/Token_Saver`. Bundles the server (`plugin/server.mjs`, no `npm install` needed) and a `Read` hook that suggests the cheaper tools once per session before a large file is read in full.
- **GDScript** is outlined properly (`func`, `static func`, `class_name`, inner `class`, `signal`, `enum`). 1.0 used Python rules and missed most Godot functions.
- New outline languages: Ruby, PHP, shell, Objective-C. Ruby and Lua blocks now end at their `end`.
- **`.gitignore` support** (nested files, globs, `**`, negation, dir-only rules); lockfiles, `*.min.js`, `*.map` and Godot `*.import` files are skipped.
- `search_compact`: `maxResults` counts hit lines only (file headers no longer eat the budget), max 8 hits per file, long lines clipped around the match, files beyond the budget listed in one line.
- `digest` CLI: `cmd 2>&1 | token-saver-mcp digest` condenses command output before it reaches the context. The server instructions give the exact command.
- `json_shape` detects maps (versions, ids, dates) and merges their values; terser notation. Large JSON and logs (up to 64 MB) are accepted.
- Terser output everywhere and a much smaller tool surface: tool definitions are about half the tokens of 1.0 (608 vs 1,185 o200k tokens), which is paid on every request.
- `estimate_tokens` removed: `project_map` shows the same numbers and also accepts a file path.
- Root falls back to `CLAUDE_PROJECT_DIR`. `TOKEN_SAVER_QUIET=1` hides the savings footer, `TOKEN_SAVER_NO_GITIGNORE=1` turns off gitignore filtering.
- `npm run bench`: reproducible measurement against real repositories.

## 1.0.0

- Initial release: 8 read-only tools.
