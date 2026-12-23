# holocron

holocron keeps agent memory as Markdown files in a directory **the user chooses**.
One shared Bun/TypeScript core (`src/core/`) implements every memory semantic —
formats, entries, scopes, the injected index, provenance, receipts, lint HL1-HL8,
repairs and `INDEX.md` — and two thin adapters map it onto their harness:

- **OMP**: a drop-in extension (`src/adapters/omp/index.ts`) registering the four
  holocron tools and the `/holocron-lint` command, with the reference schemas,
  receipts and configuration contract. See `omp/README.md`.
- **Vibe**: a native Agent Plugins 1.0 package at the repository root
  (`plugin.json`, `mcp.json`, `ai.mistral.vibe/hooks.toml`) exposing five MCP
  tools, four hooks and three plugin skills (`skills/holocron`,
  `skills/holocron-lint`, `skills/obsidian-markdown`). See
  `docs/harness-integration.md`.
- **Antigravity (`agy`)**: a native `agy` plugin under `agy-plugin/`
  (`plugin.json`, `hooks.json`, `mcp_config.json`, symlinks to shared `rules/`
  and `skills/`) exposing five MCP tools (`holocron_save`, `holocron_edit`,
  `holocron_forget`, `holocron_setup`, `holocron_lint`) and three lifecycle
  hooks (`SessionStart`, `PreInvocation`, `PreToolUse`). See
  `docs/harness-integration.md`.

A **CLI** (`src/cli.ts`) drives the same core without a harness: a standalone
lint form and a newline-delimited JSON RPC transport. See `docs/cli.md`.

Both harnesses and the CLI can point at **one shared memory directory**, used
**sequentially**. There is no automatic discovery or migration of legacy
memories, and there is no inter-process lock: reliable concurrent writers are
deferred (see `docs/validation.md`). Manual migration of a legacy memory into a
new directory is a later, user-driven activity and is **not** performed here.

## Layout

```text
src/core/            harness-neutral memory core (formats, storage, lint, service, session)
src/adapters/omp/    OMP drop-in extension
src/adapters/vibe/   Vibe plugin: MCP server, hooks, per-session state, fixed names
src/cli.ts           standalone lint + JSON-lines RPC transport
skills/, rules/      shared, harness-neutral skill and rule text
docs/                format, CLI, harness integration, parity, validation
tests/               core, adapter, parity (40 reference tests), e2e suites
plugin.json, mcp.json, ai.mistral.vibe/hooks.toml   Vibe Agent Plugins 1.0 manifests
omp/README.md        OMP drop-in installation
```

## Prerequisites and install

- **Bun >= 1.4.4** (`package.json` pins `bun@1.4.4`). Vibe does not supply Bun;
  a missing runtime produces a clear diagnostic.
- Locked dependencies: `bun install --frozen-lockfile` from the repository root.
  The only runtime dependency is `@modelcontextprotocol/sdk`, used by the Vibe
  MCP adapter; the core, the OMP adapter and the CLI use only `node:` builtins.

```sh
bun install --frozen-lockfile
```

## Validation

```sh
bun run lint && bun run format:check && bun run typecheck
bun test                      # all suites, including the 40 reference parity tests
bun test tests/e2e/shared-memory.test.ts   # sequential OMP → Vibe → CLI → OMP sharing
bun run build                 # dist/cli.js, dist/omp/index.js, dist/vibe/mcp.js, dist/vibe/hooks.js
```

The exact automatic and manual validation matrix, and the checks that remain
manual (not performed by the coder), are in `docs/validation.md`.

## Documentation

| File | Content |
| --- | --- |
| `docs/format.md` | Harness-neutral memory format: file set, entries, notes, scope tags, HL1-HL8 |
| `docs/cli.md` | The CLI lint form and the RPC transport |
| `docs/harness-integration.md` | Install, trust, snapshot, sharing, safety and diagnostics for OMP and Vibe |
| `docs/parity.md` | 40/40 reference-test traceability and the OMP tool/event/command/rule matrix |
| `docs/validation.md` | Automatic and manual validation matrix, deferred limits, build entries |
| `omp/README.md` | OMP drop-in installation |
| `skills/holocron/SKILL.md`, `rules/holocron.md` | The shared agent-facing norm and behavior rules |
| `skills/holocron-lint/SKILL.md` | The user-invocable lint skill (Vibe: `/holocron:holocron-lint`) |
| `skills/obsidian-markdown/SKILL.md` | The Obsidian Flavored Markdown standard the memory files follow |

## Safety

Git is the safety net: a deleted or rewritten entry is recovered from the
history of the memory directory when that directory is under version control.
holocron **never commits** — the user commits. Back up the memory directory
before experimenting. Tests and validation use only newly created temporary
directories, never a real configured memory.
