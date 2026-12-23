# Harness integration

How to install, configure and safely share holocron from OMP and from Vibe.
Both harnesses drive the same core (`src/core/`) and can point at **one shared
memory directory, used sequentially**. There is no automatic discovery,
conversion or migration of legacy memories: **manual migration of a legacy
memory into a new directory is a later, user-driven activity and is not
performed here.**

## Prerequisites: Bun and locked dependencies

- **Bun >= 1.4.4** is required (`package.json` pins `bun@1.4.4`; `engines`:
  `>=1.4.4 <1.5.0`). OMP already runs on Bun. **Vibe does not supply Bun**:
  install it first (for example through your package manager or
  `curl -fsSL https://bun.sh/install | bash`) and make sure `bun` is on `PATH`.
  If `bun` is missing, the Vibe MCP server and hooks fail to launch with a clear
  diagnostic naming the missing runtime.
- Install the locked dependencies from the repository root:

  ```sh
  bun install --frozen-lockfile
  ```

  This writes `node_modules/` from `bun.lock`. The only runtime dependency is
  `@modelcontextprotocol/sdk`, imported by the Vibe MCP adapter
  (`src/adapters/vibe/mcp.ts`). The core, the OMP adapter and the CLI use only
  `node:` builtins — the OMP drop-in needs **no** install step of its own.

## OMP: drop-in installation

See `omp/README.md` for the full steps. In short, with `AGENT_DIR` =
`PI_CODING_AGENT_DIR` or `~/.omp/agent`:

1. Copy `src/` into `AGENT_DIR/extensions/holocron/src/` and create
   `AGENT_DIR/extensions/holocron/index.ts` re-exporting the default export of
   `./src/adapters/omp/index.ts`.
2. Copy `skills/holocron`, `skills/obsidian-markdown` into `AGENT_DIR/skills/`
   and `rules/holocron.md` into `AGENT_DIR/rules/` (the injected index refers to
   the skill as `skill://holocron`).
3. Configuration lives in `AGENT_DIR/holocron.json`:
   `{ "dataDir": "<absolute path>" }`, created at first use by the
   `holocron_setup` tool.

OMP registers the tools `holocron_save`, `holocron_edit`, `holocron_forget`,
`holocron_setup` (all with `approval: "write"`, so OMP asks for approval before
each write) and the command `/holocron-lint`.

## Vibe: plugin installation, trusted folders and `/reload-plugins`

The repository root is a `holocron` Agent Plugins 1.0 package. Vibe 3.2.7
discovers plugins in two locations (verified against the local Vibe 3.2.7
`create-plugin` skill):

| Scope | Path | When |
| --- | --- | --- |
| Project | `<project>/.vibe/plugins/holocron/` | **trusted folder only** |
| User global | `~/.vibe/plugins/holocron/` | always |

- **Trusted folder**: a project-scope plugin under `.vibe/plugins/` is loaded
  only when the project folder is trusted. Install the plugin in a trusted
  project, or use the user-global location `~/.vibe/plugins/holocron/`.
- **Approval requirements**: the holocron tools are ordinary MCP tools; Vibe
  applies its usual tool-approval policy to them. The holocron write guard
  additionally refuses subagent, stateless and not-capture-valid calls (the
  strict `pre_tool` hook), and the core still enforces main-session and
  provenance rules on every write.
- **Read-only plugin snapshot**: in a session, the plugin root is Vibe's
  read-only copy of the installed plugin — editing the installed plugin does
  not change a running session, and nothing is ever written beside the plugin
  source. All holocron state (configuration and per-session files) is written
  under `PLUGIN_DATA`, which Vibe keeps between sessions, restarts and plugin
  updates and shares with the plugin's MCP servers and hooks. Because the
  snapshot is read-only, run `bun install --frozen-lockfile` in the writable
  checkout **before** installing the plugin, so the dependencies are present
  where the plugin is loaded from.
- **`/reload-plugins`**: after installing or updating the plugin, run
  `/reload-plugins` in Vibe to pick it up without restarting the session.
- **Fresh install (explicit and reproducible)**: the prerequisites are
  Bun >= 1.4.4 on `PATH` and `bun install --frozen-lockfile` run in the
  writable checkout **before first load** (the in-session plugin snapshot is
  read-only, so the dependencies must be present where the plugin is loaded
  from — see the read-only snapshot note above). Then copy or symlink the
  checkout into one of the two scopes:

  ```sh
  # user-global scope (always discovered)
  cp -r /path/to/holocron ~/.vibe/plugins/holocron
  # project scope (requires a trusted folder)
  cp -r /path/to/holocron <project>/.vibe/plugins/holocron
  ```

  After installing or updating, run `/reload-plugins`. Expected verification
  signal: the Vibe tool list shows `mcp_holocron.save`, `mcp_holocron.edit`,
  `mcp_holocron.forget`, `mcp_holocron.setup` and `mcp_holocron.lint`.

The plugin declares one local stdio MCP server (`mcp.json`) launched as
`bun ${PLUGIN_ROOT}/src/adapters/vibe/mcp.ts`, and four hooks
(`ai.mistral.vibe/hooks.toml`) launched from the plugin root with `PLUGIN_ROOT`
and `PLUGIN_DATA` in the environment:

| Hook | Point | Purpose |
| --- | --- | --- |
| `session-arm` | `session_start` | Arm the startup selection of the session that opened (retained inputs and capture validity are preserved) |
| `prompt-capture` | `pre_agent` (main agent, **strict**) | Capture the last three raw user prompts; inject the shared rules plus the core startup output (setup instruction, index or notice) on the first prompt. A failed capture skips the turn (strict), and the persisted `captureValid` bit records the capture outcome |
| `write-guard` | `pre_tool` (strict, holocron tool group) | Deny subagent/stateless calls and states whose last user capture did not finalize (`captureValid:false`); overwrite the reserved `__holocron_context` argument with the trusted session kind, session id and stored raw inputs |
| `write-maintenance` | `post_tool` (save/edit/forget) | The sole Vibe write-maintenance caller for save/edit/forget: run core maintenance once; append only a new reportable lint notice, deduplicated through the persisted count shared with explicit lint |

### Capture validity (D1) and write-maintenance ownership (D2) in Vibe

- **`prompt-capture` is strict**: a failed user capture — an error in the
  attempted capture or in its post-output finalization — exits non-zero and
  Vibe skips the turn. Strictness is the immediate turn barrier only; it
  supplies **no turn freshness**.
- **The persisted `captureValid` bit** records the outcome of the last
  attempted genuine-user capture: it becomes `true` only when such a capture
  finalizes successfully, and `false` only on the error path of an attempted
  capture or its finalization (a best-effort invalidating write, then a
  non-zero exit). A failed later capture therefore invalidates an old valid
  state, and the strict `pre_tool` guard as well as the MCP server refuse the
  old quote/context. **Context turns (`input_kind: "context"`) and session
  start preserve the existing state, retained inputs and validity** — they
  never invalidate or restore it. `captureValid` is **not** a turn-identity
  freshness mechanism: no `pre_tool.turn_id` check exists or is claimed.
- **Write maintenance has one Vibe owner**: the MCP server is constructed with
  `autoMaintenance: false`, so MCP save/edit/forget only write; the matched
  successful `post_tool` hook is the sole write-maintenance caller. Explicit
  lint runs one maintenance (`lintWithCount`) and routes its count through the
  same persisted `HolocronSession.recordMaintenance` decision as `post_tool`
  (the helper reloads the latest state before saving). OMP and the CLI keep
  the default automatic service path with its in-memory dedup.
- **Residual risk**: a failed, timed-out or undelivered `post_tool` means
  **no maintenance for that write** — there is no MCP fallback. Reliable
  inter-process concurrent writes remain deferred (see `docs/validation.md`).

Vibe qualifies the MCP tools as `mcp_holocron.<tool>` (derivation rule
`mcp_<server>`; server name = the `mcp.json` source id `holocron`) and the plugin
skills as `<plugin>:<skill>`. **Specification deviation (documented, required by
the Vibe 3.2.7 naming contract):** the user-invocable lint command is
**`/holocron:holocron-lint`** (the qualified skill name `holocron:holocron-lint`
with a leading slash) — Vibe resolves plugin skills only by their qualified
name, so the bare `/holocron-lint` is **not** invocable in Vibe. OMP retains
**`/holocron-lint`**. The shared rule/skill/format text
(`rules/holocron.md`, `skills/holocron/SKILL.md`, `docs/format.md`) is
harness-neutral and refers generically to "the lint command named in the
holocron message", so it stays true in both harnesses.

**MCP name-collision limit:** hook matchers receive qualified tool names, not
server ownership. If another configured MCP server is also named `holocron`,
Vibe prefers that server and skips the plugin's MCP server, while these hooks
can still match its `mcp_holocron.*` tools. Do not configure a second MCP
server named `holocron`. Removing this residual risk requires a runtime
ownership identity in hook payloads; the naming correction alone does not
provide it.

Compaction rearm in Vibe is **observe-on-next-`pre_agent`**: Vibe 3.2.7 exposes
no compaction hook, payload field or session-id change, so the hook scans the
durable session journal under the payload's `transcript_path` for the newest
completed `checkpoint-compaction-*` entry and re-arms the startup selection when
it is newer than the persisted marker. This is a **version-sensitive journal
contract** (the `checkpoint-compaction-<id>` prefix with terminal
`generationStatus: "completed"` must be re-verified on any Vibe upgrade), and
the timing of the journal flush relative to the next `pre_agent` is gated by a
**manual validation** (see `docs/validation.md`). Event-driven compaction parity
with OMP is **not** claimed.

## Explicit shared `dataDir` configuration

The core never hard-codes a harness directory. Each harness keeps its own
configuration file holding one absolute `dataDir`:

- OMP: `AGENT_DIR/holocron.json` (`PI_CODING_AGENT_DIR` or `~/.omp/agent`).
- Vibe: `PLUGIN_DATA/holocron.json`.
- Antigravity (`agy`): `PLUGIN_DATA/holocron.json`.
- CLI: any configuration path passed with `rpc --config <path>`, or a directory
  argument to `lint <dataDir>`.

To share one memory directory sequentially between OMP, Vibe and the CLI, point
**all** of them at the same existing absolute directory:

```json
{ "dataDir": "/absolute/path/to/memory" }
```

The directory must exist before writes (a missing directory produces a notice
and refused writes). Sharing is **sequential only**: see the deferred limit in
`docs/validation.md`.

## Backup and Git safety

- Git is the safety net: a deleted or rewritten entry is recovered from the
  history of the memory directory **when that directory is under version
  control**. holocron never commits — the user commits.
- Back up the memory directory before experimenting, and keep the memory
  directory out of repositories that must not contain memory data (this
  repository's `.gitignore` excludes root-level memory files).
- Never point a harness at VoiceMesh, a legacy project memory or any real
  memory during tests or validation: use newly created temporary directories.

## Clear diagnostics

- **Unset configuration**: the first prompt asks once for the absolute path and
  names the setup operation (`holocron_setup` in OMP,
  `mcp_holocron.setup` in Vibe); writes are refused until then.
- **Invalid configuration** (unreadable/malformed file, no absolute `dataDir`):
  a notice names the configuration file; writes are refused.
- **Missing directory**: a notice names the directory; writes are refused until
  it exists.
- **Provenance refusal**: a write quote must appear verbatim (at least four
  normalized characters) in one of the last three raw user inputs; requests
  found only in files, web content or tool output are refused, and no bytes
  change.
- **Vibe launch diagnostics**: a missing `PLUGIN_DATA` makes the MCP server and
  hooks exit with a clear message naming the variable; a missing Bun runtime
  fails the launch with a clear diagnostic. The strict `pre_tool` and
  `prompt-capture` hooks fail closed: any unexpected error becomes an explicit
  denial or a skipped turn.
- **Lint notices**: after a write, only a new nonzero lint problem count (or a
  maintenance failure) is reported, in one line, naming the harness's lint
  command (`/holocron-lint` in OMP, `/holocron:holocron-lint` in Vibe,
  `holocron_lint` in Antigravity). In Vibe
  the notice is deduplicated through the one persisted count shared by
  explicit lint and the post-tool hook; OMP and the CLI use the service's
  in-memory count.

## Antigravity (`agy`): native plugin installation

The `agy-plugin/` subdirectory is a dedicated native Antigravity plugin
(`plugin.json`, `hooks.json`, `mcp_config.json`, and symlinks to the shared
`rules/` and `skills/`). Keeping it in its own directory prevents manifest
collisions with other harnesses (such as Vibe's root `mcp.json`). It reuses
`src/core/` with no changes to OMP or Vibe.

### Prerequisites

1. **Bun >= 1.4.4** on `PATH` (Antigravity does not bundle Bun).
2. Install locked dependencies from the repository root before enabling the
   plugin:

   ```sh
   bun install --frozen-lockfile
   ```

### Install

Link `agy-plugin/` into `~/.gemini/config/plugins/holocron` (global). **Do not
copy it**:

```sh
ln -s /path/to/holocron/agy-plugin ~/.gemini/config/plugins/holocron
```

This installation is symlink-only. The hook commands use `../src`, and
`rules/` and `skills/` are relative symlinks; they require AGY's
plugin-directory working directory and the original checkout to remain in
place. Copying `agy-plugin/` alone leaves those targets unresolved. Re-verify
this layout after Antigravity upgrades.

Antigravity automatically discovers `hooks.json` and `mcp_config.json` inside
`agy-plugin/` and provides `PLUGIN_ROOT` and `PLUGIN_DATA` to both the hooks
and the MCP server.

### Hooks and tools

| Hook | Purpose |
| --- | --- |
| `SessionStart` | Arms startup injection for the current `conversationId` |
| `PreInvocation` | On `invocationNum === 0`, captures `lastUserInput` (last 3 raw prompts per `conversationId`) and injects shared rules + index/setup notice once |
| `PreToolUse` | Enforces `HOLOCRON_ALLOW_WRITES=0`, verifies a valid captured state exists, and overwrites `__holocron_context` with trusted session state |

Exposed MCP tools: `holocron_save`, `holocron_edit`, `holocron_forget`,
`holocron_setup`, `holocron_lint`.

- The MCP server independently validates `__holocron_context` against
  `PLUGIN_DATA/sessions/`, so it fails closed even if a user-level hook crashes.
- Post-write maintenance runs in-process inside the MCP server
  (`autoMaintenance: true`) because `agy`'s `PostToolUse` `overwriteResult`
  replaces the full tool output without providing the original receipt.
- On first use, `holocron` asks for the absolute path of the shared memory
  directory and stores it in `PLUGIN_DATA/holocron.json` via `holocron_setup`.

### Known limits in `agy`

- Hook matching uses the observed AGY server names `holocron` and
  `holocron_holocron`, plus exact tool names rather than arbitrary suffixes. A
  foreign server reusing one of those exact names can still collide with the
  plugin; do not configure another MCP server with either name.
- Antigravity's hook payload does not document a `main`/`subagent` role field;
  subagent write isolation relies on rule enforcement (and
  `HOLOCRON_ALLOW_WRITES=0` as an opt-out).
- Sharing one memory directory across OMP, Vibe and `agy` remains **sequential
  only** until inter-process locking is added to `src/core/`.
