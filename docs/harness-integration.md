# Harness integration

How to install, configure and safely share holocron from OMP, Vibe and
Antigravity (AGY). All harnesses drive the same core (`src/core/`) and can point
at **one shared memory directory, used sequentially**. There is no automatic
discovery, conversion or migration of legacy memories: **manual migration of a
legacy memory into a new directory is a later, user-driven activity and is not
performed here.**

## Prerequisites: Bun and locked dependencies

- **Bun >= 1.4.4** is required (`package.json` pins `bun@1.4.4`; `engines`:
  `>=1.4.4 <1.5.0`). OMP already runs on Bun. **Vibe and AGY do not supply Bun**:
  install it first (for example through your package manager or
  `curl -fsSL https://bun.sh/install | bash`) and make sure `bun` is on `PATH`.
  If `bun` is missing, the Vibe MCP server and hooks fail to launch with a clear
  diagnostic naming the missing runtime; AGY also requires Bun for its MCP server
  and hooks.
- Install the locked dependencies from the repository root:

  ```sh
  bun install --frozen-lockfile
  ```

  This writes `node_modules/` from `bun.lock`. The only runtime dependency is
  `@modelcontextprotocol/sdk`, imported by the Vibe and AGY MCP adapters
  (`src/adapters/vibe/mcp.ts` and `src/adapters/agy/mcp.ts`). The core, OMP
  adapter, CLI and hook entry points use only `node:` builtins — the autonomous
  OMP package needs **no** runtime install step of its own.

## OMP: autonomous package build, one link and restart

From the repository root, build the self-contained package and link that one
directory:

```sh
bun install --frozen-lockfile
bun run build:omp-package
omp plugin link /absolute/path/to/holocron/omp
```

Restart OMP after linking. The build regenerates `omp/index.js`,
`omp/package.json`, `omp/LICENSE`, `omp/rules/` and `omp/skills/`.
Hand-written `omp/README.md` is the only surviving file and is never
regenerated. The package bundles the native adapter and shared core and
contains the canonical rule, `holocron` skill and complete `obsidian-markdown`
skill. This one package link is the entire installation: do not copy core,
adapter, skill or rule files individually. See `omp/README.md` for the optional
tarball installation.

The build does not read or overwrite existing configuration or memory.
Installation preserves an existing `holocron.json` and its data; there is **no
automatic migration** from the former manual-copy layout. Disable the old manual
extension and remove any duplicate manually copied skills or rules yourself.

Configuration lives in the active OMP agent directory:
`$PI_CODING_AGENT_DIR/holocron.json` when that variable is set for the active
profile, otherwise `~/.omp/agent/holocron.json`. Its format is
`{ "dataDir": "<absolute path>" }`. Without configuration, the first prompt asks
for the memory directory and `holocron_setup` stores the answer after native
write approval. Setup follows the shared two-phase contract below: an unset or
same-target configuration succeeds directly, while a different valid or invalid
configuration returns a no-write warning until a new explicit affirmation.

- **Explicit approvals and lint confirmation.** OMP registers `holocron_save`,
  `holocron_edit`, `holocron_forget` and `holocron_setup` as essential tools,
  each with exactly `approval: { tier: "write", policy: "prompt" }`. OMP asks for
  native approval before each mutation; a bare write tier is not automatic
  approval, and native approval never replaces the post-warning affirmation.
  Save/edit/forget schemas, descriptions and French receipts remain unchanged.
  Setup adds optional string `confirm` and the `configured` /
  `confirmationRequired` result union; its success receipt wording is unchanged.
  `/holocron-lint` remains a native command: voluntarily invoking it confirms
  its certain repairs, with no second dialog, while approving a mutation covers
  that write's certain post-write repairs.
- **Per-session provenance and state.** Each agent-kind/agent-ID/session-ID
  binding owns its last-three raw-input window, service and startup selection,
  lint-dedup count, effective-config snapshot, one pending setup warning and
  FIFO pending notifications. Only main-session interactive/RPC input is
  captured. A quote, setup path, affirmation or pending warning from session A
  cannot authorize a write in session B; subagent input and lifecycle events
  cannot alter main state or write memory. Session start clears the pending
  warning; `disarm()` does not.
- **Startup and effective-config reload.** `session_start` and `session_switch`
  activate that session and reload its configuration; `session_clear` and
  `session_compact` re-arm injection and clear any pending setup warning, and
  `agent_start` disarms injection after delivery without clearing that warning.
  Before every main prompt the adapter reloads the effective configuration. A
  different `dataDir`, including unset↔invalid↔valid transitions, restarts session
  selection and re-arms injection: after a config A→B change, the next prompt
  injects B's index and subsequent writes land in B without a clear or restart.
  An unchanged unset config, unchanged invalid config or equivalent `dataDir`
  leaves selection untouched and does not rearm, so an equivalent rewrite causes
  no duplicate index.
- **Asynchronous maintenance and notification state.** Write receipts return
  without waiting for maintenance. Certain repairs, `INDEX.md` rebuild and lint
  run in the background through the in-process core queue. Only a new nonzero
  lint count or a failure produces a notice, delivered as `nextTurn` only while
  the originating main session is active; otherwise it waits in that session's
  FIFO queue until return. A failed send retains the current message, and
  shutdown suppresses late notifications.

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
  provenance rules on every write. Setup phase 2 also requires exactly one new
  captured raw user message after the warning, proven by the next capped input
  window, with a latest answer that is an explicit affirmation exactly matched by
  `confirm`; unchanged windows and multiple intervening messages fail closed.
  `captureValid:false` fails closed. Vibe updates cached or persisted session
  state only when setup returns `configured`, never for `confirmationRequired`.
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
  (the helper reloads the latest state before saving). OMP keeps the default
  automatic service path with per-session in-memory dedup; the CLI keeps its
  service-local in-memory dedup.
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
it is newer than the persisted marker. This hook rearm constructs a separate
`HolocronSession`; it does **not** clear the long-lived MCP service's
process-local pending-warning map. After clear/compaction, the agent must obtain
a fresh before/after warning rather than reuse an earlier one. A server restart
loses pending state, and confirmation fails closed. This is a **version-sensitive
journal contract** (the `checkpoint-compaction-<id>` prefix with terminal
`generationStatus: "completed"` must be re-verified on any Vibe upgrade), and
the timing of the journal flush relative to the next `pre_agent` is gated by a
**manual validation** (see `docs/validation.md`). Event-driven compaction parity
with OMP is **not** claimed.

## Explicit shared `dataDir` configuration

The core never hard-codes a harness directory. Each harness keeps its own
configuration file holding one absolute `dataDir`:

- OMP: `$PI_CODING_AGENT_DIR/holocron.json` for the active profile, or
  `~/.omp/agent/holocron.json` when the variable is unset. A named profile uses
  its profile-derived agent directory, normally
  `~/.omp/profiles/<name>/agent/holocron.json`.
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

## Two-phase setup contract

All harnesses and the CLI use core input
`SetupInput { dataDir: string; confirm?: string }`. The CLI exposes the path as
`path` and places optional string `confirm` beside it; there is no boolean
confirmation flag.

- **Direct success:** an unset configuration or a target equal to the current
  valid `dataDir` returns `{ status: "configured", receipt, dataDir }` without a
  warning. **Warning:** a different valid configuration or an invalid
  configuration returns `{ status: "confirmationRequired", receipt, dataDir,
  currentDataDir }`, where `currentDataDir` is a string or `null`. The receipt
  names the before/after paths, says nothing was written, and asks for explicit
  user confirmation. The warning performs no mkdir, configuration write,
  `acceptConfig`, or adapter cached/persisted state change.
- **Pending warning:** the core owns one process-local warning per session ID,
  recording target, current `ConfigState` and the raw-input array snapshot. A
  warning for another target replaces it. Successful setup and `start()`/`rearm()`
  on that same service clear it; `disarm()` does not. OMP calls
  `service.start`/`rearm` on session start and clear/compaction. Vibe hook rearm
  constructs a separate `HolocronSession` and does not clear the long-lived MCP
  service's pending map; AGY hook rearm has the same process-boundary limitation.
  After clear/compaction or a server restart, the agent must obtain a fresh
  before/after warning rather than reuse an earlier one; a restart loses pending
  state and confirmation fails closed.
- **New affirmation:** after relaying the warning, ask the user for a new
  explicit affirmation as the very next raw user message, then call setup with
  the same target and `confirm` exactly matching that answer. The user does not
  need to retype the path. Phase 2 requires the main session and a pending record
  for the same session/target. Current inputs must exactly equal the next capped
  three-input window: the warning snapshot with only that latest raw answer
  appended, then capped to the last three inputs. Unchanged windows (even when
  the latest text is already an affirmation) and multiple intervening messages
  fail closed and require a fresh warning. The latest raw input must normalize to
  `oui`, `yes`, `ok`, `je confirme`, `i confirm`, `confirme`, `confirm`, `valide`
  or `validate` (punctuation, case and accents are normalized), and `confirm`
  must match it. Original-request replay, earlier affirmations, refusals such as
  `non`, and missing or mismatched `confirm` fail before any write.
- **Path provenance:** phase 1 validates existing whole-token path provenance.
  Phase 2 requires the matching pending target and does not revalidate path
  provenance; that target reuses phase 1's validation of the exact target even
  when the original path has left the recent-input window. Missing pending state
  reports the no-pending instruction even if the old path aged out.
- **Queued recheck and commit:** inside the existing write queue, the core
  rechecks that the current configuration still equals the `ConfigState` shown
  in the warning. Stale state, missing pending state or invalid confirmation
  refuses before any write. Only then does setup run mkdir + atomic
  `writeConfig`, `acceptConfig`, clear the pending record, and return
  `configured` with the existing success receipt wording.
- **Harness behavior:** OMP keeps native write-tier prompt approval. OMP and
  Vibe update cached or persisted session state only for `configured`, never for
  `confirmationRequired`. AGY and the CLI return the warning as a normal result.
  Bad phase-1 path provenance fails closed; subagents, relative paths and
  `captureValid:false` always fail closed.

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
  explicit lint and the post-tool hook; OMP keeps the count in each session
  binding, and the CLI uses the service's in-memory count.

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
  Setup follows the shared two-phase contract above: a different valid or invalid
  configuration returns `confirmationRequired` as a normal tool result and writes
  nothing until a new explicit affirmation is supplied with matching `confirm`.

### Known limits in `agy`

- AGY hook rearm has the same process-boundary limitation as Vibe and does not
  clear the long-lived MCP service's pending map. After clear/compaction or a
  server restart, the agent must obtain a fresh before/after warning rather than
  reuse an earlier one; a restart loses pending state and confirmation fails
  closed.
- Hook matching uses the observed AGY server names `holocron` and
  `holocron_holocron`, plus exact tool names rather than arbitrary suffixes. A
  foreign server reusing one of those exact names can still collide with the
  plugin; do not configure another MCP server with either name.
- Antigravity's hook payload does not document a `main`/`subagent` role field;
  subagent write isolation relies on rule enforcement (and
  `HOLOCRON_ALLOW_WRITES=0` as an opt-out).
- Sharing one memory directory across OMP, Vibe and `agy` remains **sequential
  only** until inter-process locking is added to `src/core/`.
