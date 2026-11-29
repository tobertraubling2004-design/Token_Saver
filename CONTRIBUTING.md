# Contributing

Thanks for helping out!

## Setup

```bash
git clone https://github.com/<your-name>/token-saver-mcp.git
cd token-saver-mcp
npm install
npm test
npm run typecheck
npm run dev -- --root .
```

## Guidelines

- **Read-only and sandboxed.** Every path must go through `resolveInside`. Tools never write, spawn processes or use the network.
- **Fewer tokens is the feature.** New tools should return compact output and, where it makes sense, report the saving via `saved()`.
- **Validate input with Zod** and describe every field.
- **Never crash.** Tool bodies run inside `respond()`; throw `ToolError` for expected problems.
- **stdout is the protocol channel** – log to stderr only.
- Add tests (unit tests in `tests/unit.test.ts`, tool tests in `tests/server.test.ts`).
- Use Conventional Commits (`feat:`, `fix:`, `docs:` ...).

## Pull requests

Keep changes focused, make sure `npm run typecheck && npm test` pass, and explain what changed and why.
