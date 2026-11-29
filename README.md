# token-saver-mcp

[![CI](https://github.com/<your-name>/token-saver-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/<your-name>/token-saver-mcp/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/token-saver-mcp.svg)](https://www.npmjs.com/package/token-saver-mcp)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

An [MCP](https://modelcontextprotocol.io) server that makes Claude **read less and still understand more**. Instead of dumping whole files, long logs or giant JSON into the context window, Claude gets compact views: outlines, single functions, grouped search hits and log digests.

## The problem

Most tokens in coding sessions are wasted on reading: a 1,000-line file to find one function, a 5,000-line build log to find one error, a 2 MB JSON to learn its structure. That costs money, fills the context window and makes long sessions drift.

## The solution

`token-saver-mcp` offers cheap, read-only tools and tells Claude (via MCP server instructions) to prefer them over full reads. Every answer also states what it cost and how much was saved:

```
≈226 tokens (full file ≈2.0k, saved 89%)
```

Typical savings: **85–98 %** per lookup compared with reading the whole file or log.

| Tool | Replaces | How it saves |
| --- | --- | --- |
| `project_map` | `ls -R`, opening files to "get a feeling" | Folder tree with estimated token cost per folder/file; ignores `node_modules`, build output, binaries |
| `file_outline` | Reading a file to see what is in it | Classes, functions, types, headings with line numbers |
| `read_symbol` | Reading a file to see one function | Returns only the body of the named symbol |
| `read_slice` | Reading a file to see lines X–Y | Line range with numbers, max 400 lines |
| `search_compact` | Raw `grep` dumps | Grouped per file, long lines clipped, capped, optional context |
| `digest_log` | Pasting logs / build output | Collapses repeated lines (`[×200]`), keeps errors and warnings, head and tail |
| `json_shape` | Reading big JSON/JSONL | Keys, types, array lengths and one sample per field |
| `estimate_tokens` | Guessing | Token estimate for files/folders, largest first |

Outline support: TypeScript/JavaScript, Python, C/C++ (incl. Unreal-style `UCLASS` headers), C#, Java, Kotlin, Swift, Go, Rust, Lua, GDScript, Markdown. Outlines are regex based (fast, no dependencies) – good for navigation, not a full parser.

## Safety

- **Read-only.** No writes, no shell, no network.
- **Sandboxed to a root directory.** Paths outside the root – including symlinks pointing out – are rejected.
- Binary files, huge files and typical build/cache folders are skipped.
- Bad input never crashes the server; errors come back as tool results.

## Requirements

Node.js 20 or newer.

## Installation

### npx (recommended)

```bash
npx -y token-saver-mcp --help
```

### Local

```bash
git clone https://github.com/<your-name>/token-saver-mcp.git
cd token-saver-mcp
npm install && npm run build
node dist/index.js --help
```

## Configuration

The server can only read inside its **root**: `--root <dir>`, or env `TOKEN_SAVER_ROOT`, or the current directory.

### Claude Code

```bash
# root = the folder you start Claude Code in
claude mcp add token-saver -- npx -y token-saver-mcp

# fixed root
claude mcp add token-saver -- npx -y token-saver-mcp --root /path/to/project
```

### Claude Desktop

`claude_desktop_config.json` (Settings → Developer → Edit Config):

```json
{
  "mcpServers": {
    "token-saver": {
      "command": "npx",
      "args": ["-y", "token-saver-mcp", "--root", "/absolute/path/to/project"]
    }
  }
}
```

Restart Claude Desktop afterwards. For a local build use `"command": "node"` and `"args": ["/path/to/token-saver-mcp/dist/index.js", "--root", "/path/to/project"]`.

## Example prompts

- *"Give me an overview of this project and tell me which folders are expensive to read."*
- *"What does `src/player.ts` contain? Don't read the whole file."*
- *"Show me how `calculateDamage` is implemented."*
- *"Find all usages of `SpawnEnemy`."*
- *"Here is my build log – what went wrong?"* (point at the log file)
- *"What is the structure of `save.json`?"*

## Tool reference

| Tool | Parameters |
| --- | --- |
| `project_map` | `path?`, `depth` (1–8, 3), `maxPerDir` (5–200, 25) |
| `file_outline` | `path` |
| `read_symbol` | `path`, `symbol`, `maxLines` (5–400, 120) |
| `read_slice` | `path`, `startLine`, `endLine` (max 400 lines) |
| `search_compact` | `query`, `path?`, `regex` (false), `caseSensitive` (false), `glob?`, `maxResults` (1–200, 30), `context` (0–5, 0) |
| `digest_log` | `path?` or `text?`, `maxLines` (10–300, 60) |
| `json_shape` | `path` |
| `estimate_tokens` | `paths[]`, `top` (1–100, 15) |

Token numbers are estimates (≈3.7 characters per token), good enough to compare options.

## Development

```bash
npm install
npm test            # vitest
npm run typecheck
npm run build
npx @modelcontextprotocol/inspector node dist/index.js --root .
```

## Contributing

Contributions are welcome – see [CONTRIBUTING.md](CONTRIBUTING.md). Ideas: more outline languages, `.gitignore` support, smarter ranking in `search_compact`.

## License

[MIT](LICENSE)
