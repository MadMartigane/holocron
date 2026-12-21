# Multi-Harness Integration Guide

This document defines the contract between `holocron-agy` and any host harness (`agy`, future `omp`, or any MCP/hook-capable client).

## Separation of Concerns

- **`holocron-agy` owns**: Markdown format (`holocron-format: 1`), parsing, validation, `#scope` ranking, `HL1`–`HL8` repairing lint, `INDEX.md` rebuild, atomic writes, in-process write serialization, provenance storage (`provenance.json`), and verbatim French receipts.
- **Each harness owns thin glue only**:
  - Wiring the MCP stdio server (or importing `src/index.ts` directly in TypeScript hosts).
  - Recording user input and injecting the one-time startup notice / scoped index / lint notice.
  - Shipping the behavioral rule and skill (`holocron`, `obsidian-markdown`).

## Config & State Isolation

Resolution order (highest precedence first):

1. Explicit CLI flag (`--data-dir`, `--config`, `--state-dir`) or `HolocronOptions` field.
2. Environment variables (`HOLOCRON_DATA_DIR`, `HOLOCRON_CONFIG`, `HOLOCRON_STATE_DIR`).
3. XDG defaults:
   - Config: `${XDG_CONFIG_HOME:-~/.config}/holocron/holocron.json`
   - State: `${XDG_STATE_HOME:-~/.local/state}/holocron/provenance.json`

`~/.omp/agent/holocron.json` is never read automatically.

### `provenance.json` Schema (`version: 1`)

```json
{
  "version": 1,
  "lastActiveConversationId": "conv-id",
  "reportedLintCount": 0,
  "pendingLintNotice": "optional one-line notice",
  "sessions": {
    "conv-id": {
      "rawInputs": ["last", "three", "user messages"],
      "lastTurnKey": "conv-id:0",
      "indexInjected": true,
      "setupInjected": false,
      "noticeInjected": false
    }
  }
}
```

MCP write/setup calls read `provenance.json` fresh from disk on every invocation and **fail closed** when the file is missing, empty, unreadable, or corrupt.

## MCP Stdio Contract (`src/mcp.ts`)

Transport: **newline-delimited JSON-RPC 2.0** over `stdin`/`stdout`. All diagnostics go to `stderr` only.

Supported CLI flags: `--config <path>`, `--data-dir <path>`, `--state-dir <path>`.

Supported methods:
- `initialize` — negotiates `2025-06-18`, `2025-03-26`, or `2024-11-05` (defaults to `2025-03-26`), advertises `{ tools: {} }`.
- `notifications/initialized` — notification (no reply).
- `ping` — returns `{}`.
- `tools/list` — returns the 5 tools below.
- `tools/call` — validates arguments, delegates to `HolocronService`, returns `{ content: [{ type: "text", text }] }` on success or `{ content: [{ type: "text", text }], isError: true }` on refusal/error.

### Exposed Tools

| Tool | Required Args | Optional Args | Success Response |
| --- | --- | --- | --- |
| `holocron_save` | `quote` (string), `file` (`KNOWLEDGE` \| `TODO` \| `GLOSSARY`), `entry` (string) | `section` (string) | `holocron · ajouté à <FILE> · <summary>` |
| `holocron_edit` | `quote` (string), `file` (`KNOWLEDGE` \| `TODO`), `heading` (string), `entry` (string) | — | `holocron · remplacé dans <FILE> · <old> → <new>` |
| `holocron_forget` | `quote` (string) | `file` (`KNOWLEDGE` \| `TODO`), `heading` (string), `note` (string) | `holocron · supprimé de <FILE> · <heading>` or `holocron · supprimé · <relPath>` |
| `holocron_setup` | `dataDir` (string) | — | `holocron · dossier mémoire : <dataDir>` |
| `holocron_lint` | — | — | `formatLintReport(result)` |

`holocron_save`, `holocron_edit`, and `holocron_forget` await `maintain(dataDir)` before returning so short-lived MCP processes never drop `INDEX.md` rebuilds or lint notices.

## CLI & Hook Adapter (`src/cli.ts`)

Global flags: `--config <path>`, `--data-dir <path>`, `--state-dir <path>`, `--session <id>`.

| Command | Behavior & Exit Code |
| --- | --- |
| `lint [directory]` | Runs `maintain` on `[directory]` or configured `dataDir`, prints report (`0` clean, `1` problems need decision, `2` usage/config error) |
| `<directory>` | Backward-compatible alias for `lint <directory>` |
| `index [--prompt <text>]` | Prints scoped `buildIndex(dataDir, prompt)` to stdout (`1` if unconfigured/invalid/missing) |
| `setup <path>` | Expands `~`, verifies absolute path, creates directory, saves config atomically |
| `record-input --session <id> [--turn-key <key>] <text \| ->` | Appends user message to `ProvenanceStore` (reads stdin when `-`) |
| `hook agy-pre-invocation` | Reads `agy` `PreInvocation` JSON payload from stdin, writes strict `PreInvocationHookResult` JSON (`{"injectSteps":[...],"terminationBehavior":""}`) |
| `mcp` | Starts the MCP stdio server |

### `agy` `PreInvocation` Hook Logic

1. If `invocationNum !== 0`: emit `{"injectSteps":[],"terminationBehavior":""}` immediately (zero disk I/O).
2. On `invocationNum === 0`:
   - Key session state by `conversationId` (fallback `"default"`).
   - If `lastUserInput` is non-blank, record it with `turnKey = ${conversationId}:${initialNumSteps}` (when `initialNumSteps` is numeric) so repeated invocations on the same step never evict earlier messages.
   - Emit at most one `systemMessage` in priority order:
     1. `SETUP_INSTRUCTION` (when unconfigured, once per session).
     2. `invalid` / `missing` config notice (once per session).
     3. Scoped `buildIndex(dataDir, lastUserInput)` (once per session).
     4. Pending lint notice from `provenance.json` (once per new nonzero count).

## Harness Mapping

| Harness | Tool Transport | Input / Startup Hook | Governance Glue |
| --- | --- | --- | --- |
| `agy` | Global stdio MCP (`config/mcp_config.json`) | `PreInvocation` hook (`config/hooks.json`) calling `src/cli.ts hook agy-pre-invocation` | `config/rules/holocron.md` (`always_on`), `config/skills/holocron/`, `config/skills/obsidian-markdown/`, surgical `clarify` update |
| `omp` (future migration) | Direct TypeScript import (`src/index.ts`) | Native `pi.on("input")` & `before_agent_start` | Existing `agent/rules/holocron.md` & `agent/skills/` |
| Generic MCP + hook client | `bun src/mcp.ts` | Host hook calling `src/cli.ts record-input` and `src/cli.ts index` | Host system prompt / skill |

## Known Harness Limitations

1. **No `agent.kind` in `agy` MCP tool calls**: `agy` does not pass `main` vs `subagent` metadata to global stdio MCP servers. Enforcement relies on rule discipline, fail-closed provenance, and optional `HOLOCRON_ALLOW_WRITES=0`.
2. **No `conversationId` in `agy` MCP tool calls**: Concurrent `agy` conversations share `lastActiveConversationId` inside `provenance.json`.
3. **In-process write serialization only**: `enqueueWrite` protects only a single process. Do not point `omp` and `agy` concurrently at the same `dataDir` until inter-process locking is implemented (see `REPORT_CRITICAL_GAPS.md`).
