# Standalone OMP plugin

`src/adapters/omp/index.ts` is the OMP extension boundary of holocron, ported
from the reference extension (`omp-config/agent/extensions/holocron/index.ts:1087-1347`).
It registers the four holocron tools and the `/holocron-lint` command on the OMP
extension API and maps OMP events onto the shared Bun core in `src/core/`. All
memory semantics — formats, entries, scopes, lint, provenance, receipts — live
in the core; the adapter contains no copied rule implementation and imports no
OMP package.

## Prerequisites

- **Bun** (>= 1.4.4, matching the root `package.json`) builds the package. OMP
  runs the generated `index.js`, not the TypeScript sources.
- **No runtime dependency is needed**: the bundle and the core use only `node:`
  builtins. The repository's own `bun install` is still needed to build the
  package — the build formats the generated manifest with the pinned Biome
  devDependency — and to run its tests and lint/format checks.

## Build and link

From the repository root, build the self-contained package and link that one
directory:

```sh
bun run build:omp-package
omp plugin link /absolute/path/to/holocron/omp
```

Restart OMP after linking. The build removes and regenerates only `omp/index.js`,
`omp/package.json`, `omp/LICENSE`, `omp/rules/` and `omp/skills/`; it retains this
README. The script defines, writes and Biome-formats the manifest, bundles the
native adapter and copies the canonical rule and skills, without manual source,
skill, rule or manifest copies. It neither reads nor overwrites the existing
holocron configuration.

## Tarball installation

Create and install a tarball from the generated package directory:

```sh
pack_dir=$(mktemp -d)
cd /absolute/path/to/holocron/omp
bun pm pack --destination "$pack_dir"
omp plugin install "holocron@file:$pack_dir/holocron-<version>.tgz"
```

`<version>` is the root `package.json` version, which the build writes into the
generated manifest.

Restart OMP after installation. The tarball contains only the manifest, bundle,
README, license, rule and the two canonical skills with their references.

## Configuration and migration

Holocron reads `holocron.json` in the active OMP agent directory:
`$PI_CODING_AGENT_DIR/holocron.json` when that variable is set for the active
profile, otherwise `~/.omp/agent/holocron.json`. The file holds
`{ "dataDir": "<absolute path>" }`.

Without configuration, the first prompt asks for the memory directory. Setup
input is `{ dataDir: string; confirm?: string }`, with the path exactly as the
user typed it. OMP retains its native write-tier prompt approval for every setup
call; that approval does not replace the explicit affirmation required after a
warning.

Setup is two-phase:

- An unset configuration or a target equal to the current valid `dataDir`
  returns `configured` without a warning. A different valid configuration or an
  invalid configuration returns `confirmationRequired` with the requested
  `dataDir` and `currentDataDir` (a string or `null`). Its receipt names the
  before/after paths, says nothing was written, and asks for explicit user
  confirmation. The warning phase performs no mkdir, configuration write,
  `acceptConfig`, or adapter cached/persisted state change.
- The core keeps one process-local pending warning per session ID, recording
  the target, current `ConfigState` and raw-input snapshot. A warning for
  another target replaces it. Successful setup and OMP's `service.start`/`rearm`
  calls on session start and clear/compaction clear it; `disarm()` does not.
  After clear/compaction or a server restart, the agent must obtain a
  fresh before/after warning rather than reuse an earlier one; a restart loses
  pending state and confirmation fails closed.
- After the warning, ask for a new explicit affirmation as the very next raw
  user message and call setup again with the same `dataDir` plus `confirm`, a
  string exactly matching that answer. The path need not be retyped. Phase 2
  requires the main session and the same session/target pending record. Current
  inputs must exactly equal the next capped three-input window: the warning
  snapshot with only that latest raw answer appended, then capped to the last
  three inputs. Unchanged windows (even when the latest text is already an
  affirmation) and multiple intervening messages fail closed and require a
  fresh warning. The latest answer must normalize to `oui`, `yes`, `ok`,
  `je confirme`, `i confirm`, `confirme`, `confirm`, `valide` or `validate`
  (punctuation, case and accents are normalized), and `confirm` must match it.
  Original-request replay, earlier affirmations, refusals such as `non`, and
  missing or mismatched `confirm` fail.
- Phase 1 validates whole-token path provenance. Phase 2 requires the matching
  pending target and does not revalidate path provenance; that target reuses
  phase 1's validation of the exact target even if the original path has left
  the recent-input window. Missing pending state reports the no-pending
  instruction even if the old path aged out.
- The write queue rechecks that the current configuration still equals the
  state shown in the warning. Stale state, missing pending state or invalid
  confirmation refuses before any write. Success then runs mkdir + atomic
  `writeConfig`, `acceptConfig`, clears the pending record, and returns
  `configured` with the existing success receipt wording.

Bad phase-1 path provenance fails closed; subagents, relative paths and
`captureValid:false` always fail closed. OMP updates cached session state only
for `configured`, never for `confirmationRequired`.

There is **no automatic migration** from the former manual copy procedure.
Disable the old manual extension and remove any duplicate manually copied
skills or rules yourself. An existing `holocron.json` can be kept: building,
linking, installing and startup do not migrate or rewrite it.

## Behavior

- Tools `holocron_save`, `holocron_edit`, `holocron_forget`, `holocron_setup`
  (label `holocron`, `loadMode: essential`) use OMP's native write-tier prompt
  approval. Save/edit/forget retain the reference schemas, descriptions and
  French receipts. Setup adds optional string `confirm` and the two-phase
  result union: `configured` keeps the existing success receipt, while
  `confirmationRequired` returns the warning receipt. `/holocron-lint` retains
  its reference schema, description and French report. Invoking the lint command
  confirms its certain repairs; approving a mutation covers its certain
  post-write repairs.
- Only interactive and RPC input events are captured; the last three raw user
  inputs in the same OMP session gate write provenance (quotes must appear
  verbatim, at least four normalized characters). Setup confirmation additionally
  requires exactly one new raw user message after the warning, proven by the next
  capped input window, with the latest answer an explicit affirmation exactly
  matched by `confirm`. Only the main session writes memory.
- The first prompt of a session injects the setup instruction, the memory
  index, or a notice; `session_start` clears any pending setup warning and
  `session_start`/`session_switch` reload the configuration.
  `session_clear`/`session_compact` re-arm the injection and clear the pending
  warning; the `agent_start` event disarms injection once the startup message has
  been delivered without clearing that warning.
- After each write, maintenance (certain repairs, `INDEX.md` rebuild, lint)
  runs in the background through the core write queue; only a new nonzero lint
  count or a failure is delivered as a `holocron.lint` message.

## Lint

Use `/holocron-lint` in OMP. The standalone CLI remains available from the
source repository, but is not included in the OMP package:

```sh
bun src/cli.ts lint <memory directory>
```

Exit code 0 means no decision is needed, 1 means problems need a decision, and
2 indicates missing arguments. See `docs/cli.md` for the RPC transport.

## Validation

```sh
bun run build:omp-package
bun test tests/parity/omp-holocron.test.ts   # the 40 reference tests, 10 suites
bun test tests/adapters/omp.test.ts          # the adapter contract tests
bun run typecheck && bun run lint && bun run format:check
```

## Limits

- Writes are serialized only in one process (the core write queue plus
  atomic rename); there is no inter-process lock, so a memory directory shared
  by several processes is only safe for sequential use.
- Tests and manual validation must use newly created temporary directories,
  never a real configured memory.
