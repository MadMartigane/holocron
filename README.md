# holocron-agy

Standalone, zero-dependency, multi-harness Markdown memory engine extracted from `omp-config` (`agent/extensions/holocron/index.ts`).

It preserves ISO-functionality with the OMP `holocron-format: 1` memory system:
- Root files: `KNOWLEDGE.md`, `TODO.md`, `GLOSSARY.md`, `INDEX.md`, plus Markdown document notes.
- `#scope` ranking and `behaviour` section in the injected session index (bounded by `200` lines / `25,000` bytes).
- Repairing lint (`HL1`–`HL8`) and `INDEX.md` rebuilding.
- Provenance-checked writes (last 3 user messages, normalized verbatim substring match) and verbatim French receipts.

## Runtime

**Bun (TypeScript)** with **zero external dependencies** (Node built-ins `node:*` only):
- Runs `.ts` natively with no build step (`bun:test` for tests, `bun build` for bundle checks).
- Preserves exact TypeScript/Unicode/regex parity with the `omp-config` reference implementation (`Array.from` codepoint truncation, NFD `\p{M}` folding, `Buffer.byteLength` budget math, verbatim receipts).

## Layout

| Path | Responsibility |
| --- | --- |
| `src/constants.ts` | Format constants, regexes, tool names, messages, and shared TypeScript types |
| `src/text.ts` | Normalization, tokenization, line splitting, truncation, and validation helpers |
| `src/fs.ts` | Atomic file writes, in-process write queue, frontmatter parsing, format guard |
| `src/config.ts` | Isolated XDG/env config and state path resolution |
| `src/entries.ts` | `KNOWLEDGE.md`, `TODO.md`, `GLOSSARY.md` parsing, validation, ranking, mutations |
| `src/index-builder.ts` | Scoped session index builder with line/byte budget fitting |
| `src/lint.ts` | `HL1`–`HL8` repairing lint, `INDEX.md` rebuild, and report formatting |
| `src/provenance.ts` | File-backed cross-process provenance & session state store (`provenance.json`) |
| `src/service.ts` | Orchestration service (`save`, `edit`, `forget`, `setup`, `lint`, `nextStartupNotice`) |
| `src/index.ts` | Public barrel export for direct TypeScript consumers |
| `src/mcp.ts` | Zero-dependency newline-delimited JSON-RPC 2.0 MCP stdio server |
| `src/cli.ts` | CLI and `agy` `PreInvocation` hook adapter |

## Quickstart

```bash
# Run the test suite
bun test

# Bundle/syntax check (no external deps)
bun run check

# Lint a memory directory (exit 0 clean, 1 needs decision, 2 usage/config error)
bun ./src/cli.ts lint /path/to/memory

# Run the MCP stdio server
bun ./src/mcp.ts
```

## Configuration & Environment Variables

`holocron-agy` never defaults to or reads `~/.omp/agent/holocron.json`. All paths are isolated:

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOLOCRON_CONFIG` | `${XDG_CONFIG_HOME:-~/.config}/holocron/holocron.json` | JSON file containing `{ "dataDir": "/abs/path" }` |
| `HOLOCRON_DATA_DIR` | _(unset)_ | Direct absolute path override for the memory directory |
| `HOLOCRON_STATE_DIR` | `${XDG_STATE_HOME:-~/.local/state}/holocron` | Directory holding `provenance.json` |
| `HOLOCRON_ALLOW_WRITES` | _(unset, treated as main)_ | Set to `0` to refuse writes with `REFUSAL_NOT_MAIN` |
| `HOLOCRON_SESSION_ID` | _(unset)_ | Optional conversation/session id passed by MCP hosts |

## Documentation

- [docs/INTEGRATION.md](./docs/INTEGRATION.md) — Multi-harness integration contract (MCP stdio, CLI, `agy` hook, harness matrix, and known limits).
- [REPORT_CRITICAL_GAPS.md](./REPORT_CRITICAL_GAPS.md) — Audited pre-existing bugs, concurrency risks, and `omp-config/README.md` drift deferred to a dedicated follow-up session.

## Manual Migration

This repository keeps live data untouched by design. Migrating an existing memory directory (such as an OMP `holocron.json` target) is a manual step performed by the user once ready.
