# holocron

holocron keeps agent memory as Markdown files in a directory **the user chooses**.
One shared Bun/TypeScript core (`src/core/`) implements every memory semantic —
formats, entries, scopes, the injected index, provenance, receipts, lint HL1-HL8,
repairs and `INDEX.md` — and three thin adapters map it onto their harnesses:

- **OMP**: an autonomous package in `omp/` (manifest, generated native bundle,
  license, canonical rule and skills) registering the four holocron tools and
  the `/holocron-lint` command, with native write approval, canonical receipts
  and the shared two-phase setup contract. See `omp/README.md`.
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

OMP, Vibe, AGY and the CLI can point at **one shared memory directory**, used
**sequentially**. There is no automatic discovery or migration of legacy
memories, and there is no inter-process lock: reliable concurrent writers are
deferred (see `docs/validation.md`). Manual migration of a legacy memory into a
new directory is a later, user-driven activity and is **not** performed here.

## Layout

```text
src/core/            harness-neutral memory core (formats, storage, lint, service, session)
src/adapters/omp/    native OMP adapter source
src/adapters/vibe/   Vibe plugin: MCP server, hooks, per-session state, fixed names
src/adapters/agy/    AGY plugin: MCP server, hooks and per-session state
src/cli.ts           standalone lint + JSON-lines RPC transport
skills/, rules/      canonical, harness-neutral skill and rule text
omp/                 autonomous OMP package: manifest, bundle, license, rule and skills
docs/                format, CLI, harness integration, parity, validation
tests/               core, adapter, parity (40 reference tests), e2e suites
plugin.json, mcp.json, ai.mistral.vibe/hooks.toml   Vibe Agent Plugins 1.0 manifests
agy-plugin/          AGY native plugin manifests and shared-asset links
```

## Prerequisites and install

- **Bun >= 1.4.4** (`package.json` pins `bun@1.4.4`). OMP already runs on Bun;
  Vibe and AGY do not supply Bun, so it must be installed and on `PATH`. Vibe
  reports a missing runtime with a clear diagnostic.
- Locked dependencies: `bun install --frozen-lockfile` from the repository root.
  The only runtime dependency is `@modelcontextprotocol/sdk`, used by the Vibe
  and AGY MCP adapters; the core, OMP adapter, CLI and hook entry points use only
  `node:` builtins.

Build and install the autonomous OMP package with one link, then restart OMP:

```sh
bun install --frozen-lockfile
bun run build:omp-package
omp plugin link /absolute/path/to/holocron/omp
```

The single `omp/` link installs the native bundle, shared core, canonical rule
and both required skills; never copy core, adapter, skill or rule files
individually. The build does not read or overwrite an existing `holocron.json`
or memory directory. See `omp/README.md` for configuration and the optional
tarball installation.

## Validation

```sh
bun run lint && bun run format:check && bun run typecheck
bun test                      # all suites, including the 40 reference parity tests
bun test tests/e2e/shared-memory.test.ts   # sequential fake-OMP → Vibe → CLI → OMP sharing
bun run build
```

`bun run build` produces the six existing bundles:

- `dist/cli.js`
- `dist/omp/index.js`
- `dist/vibe/mcp.js`
- `dist/vibe/hooks.js`
- `dist/agy/mcp.js`
- `dist/agy/hooks.js`

It also produces the seventh output, the autonomous `omp/` package: generated
`omp/index.js`, `omp/package.json`, `omp/LICENSE`, `omp/rules/` and
`omp/skills/`, alongside hand-written `omp/README.md`.

The exact automatic and manual validation matrix, and the checks that remain
manual (not performed by the coder), are in `docs/validation.md`.

## Documentation

| File | Content |
| --- | --- |
| `docs/format.md` | Harness-neutral memory format: file set, entries, notes, scope tags, HL1-HL8 |
| `docs/cli.md` | The CLI lint form and the RPC transport |
| `docs/harness-integration.md` | Install, trust, snapshot, sharing, safety and diagnostics for OMP, Vibe and AGY |
| `docs/parity.md` | 40/40 reference-test traceability and the OMP tool/event/command/rule matrix |
| `docs/validation.md` | Automatic and manual validation matrix, deferred limits, seven build outputs |
| `omp/README.md` | Autonomous OMP package build, one-link installation and configuration |
| `skills/holocron/SKILL.md`, `rules/holocron.md` | The shared agent-facing norm and behavior rules |
| `skills/holocron-lint/SKILL.md` | The user-invocable lint skill (Vibe: `/holocron:holocron-lint`) |
| `skills/obsidian-markdown/SKILL.md` | The Obsidian Flavored Markdown standard the memory files follow |

## Safety

Git is the safety net: a deleted or rewritten entry is recovered from the
history of the memory directory when that directory is under version control.
holocron **never commits** — the user commits. Back up the memory directory
before experimenting. Tests and validation use only newly created temporary
directories, never a real configured memory.
