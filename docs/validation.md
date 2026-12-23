# Validation

The exact automatic and manual validation matrix for holocron. **Deferred
limit:** writes are serialized only **in one process** (the core write queue
plus same-directory temporary-file-plus-rename atomic writes). There is **no
inter-process lock, conflict detection or reliable concurrent-writer
semantics**: a memory directory shared by several processes is only safe for
**sequential** use. The sequential cross-harness scenario
(`tests/e2e/shared-memory.test.ts`) proves sequential sharing; simultaneous
writers are never an acceptance test, and no document or report may claim
reliable concurrent writers.

## Automatic validation matrix (run from the repository root)

All commands run from `/home/mad/workspace/holocron` on the final diff. Each
must exit 0 (except where an exit code is the expected result).

| # | Command | Expected result |
| --- | --- | --- |
| A1 | `bun install --frozen-lockfile` | exit 0; the lockfile is unchanged |
| A2 | `bun run lint` | exit 0, no lint finding (`biome lint --error-on-warnings .`) |
| A3 | `bun run format:check` | exit 0, no formatting difference (`biome format .`) |
| A4 | `bun run typecheck` | exit 0, no TypeScript error (`tsc --noEmit`) |
| A5 | `bun test tests/parity/omp-holocron.test.ts` | exit 0; exactly **40/40** reference tests passing in 10 suites, **0 skipped** |
| A6 | `bun test` | exit 0; all core, adapter, CLI, security-refusal, parity and sequential cross-harness tests pass |
| A7 | `bun test tests/e2e/shared-memory.test.ts tests/e2e/cli.test.ts` | exit 0; the sequential OMP → Vibe → CLI → OMP scenario and the CLI contracts pass using temporary directories only; cleanup leaves no `holocron-test-*` directory |
| A8 | `bun run build` | exit 0; all four bundles exist and are current (see B1) |
| A9 | `git diff --check` | exit 0 |
| A10 | `git status --short` | only intended source/docs/config changes; **no** memory data, local `holocron.json`, secret, temp file, `node_modules/` or `dist/` artifact (both are gitignored) |

## Targeted D1/D2 validation (audit fix)

The narrow D1 (failed/stale Vibe capture can authorize an old quote) and D2
(dual Vibe maintenance and split lint dedup) fixes are validated by these
targeted commands, run from the repository root (in addition to the complete
matrix above):

| # | Command | Expected result |
| --- | --- | --- |
| D1 | `bun test tests/adapters/vibe/state.test.ts tests/adapters/vibe/hooks.test.ts tests/adapters/vibe/mcp.test.ts tests/core/service.test.ts tests/core/session.test.ts tests/e2e/shared-memory.test.ts` | exit 0 — the narrow D1/D2 regressions pass: a failed later user capture invalidates old validity (`captureValid:false`) and old quotes are denied by `handlePreTool` and by a direct MCP call without any memory byte change; the finalization error path fails the turn non-zero with best-effort invalidation; old records missing `captureValid` fail closed and a later successful capture sets it `true`; the existing context-turn and retention tests pass unchanged; sequential lint → save dedups through one persisted count |
| D2 | `bun test tests/adapters/omp.test.ts tests/e2e/cli.test.ts` | exit 0 — OMP/CLI default automatic maintenance, lint dedup, receipts and transport behavior unchanged |

Expected sequential lint → save / call-count results (pinned by
`tests/adapters/vibe/mcp.test.ts`, "holocron vibe MCP maintenance ownership
(D2)"): Vibe MCP save/edit/forget perform **0** `maintain` calls before
`post_tool` and exactly **1** in `post_tool`; explicit Vibe lint performs
exactly **1** and its `post_tool` **0**; the sequential lint → save →
post_tool totals **2** `maintain` calls, not 3 (no dual maintenance); failed,
setup and lint `post_tool` calls perform **0**. The call-count regression uses
a Bun module spy (`spyOn` on the `src/core/maintenance.ts` namespace with
`mockRestore()` in `finally`) as its observation mechanism — an
implementation-phase feasibility check: `mock.module` was found to
self-recurse and is not usable, and test files run sequentially in one process,
so a restored spy does not contaminate other files. Handler/module fault tests
of this kind are **not live Vibe fault injection**, and no real-session
validation has been performed.

## Build entries (final, T7)

`bun run build` produces, from `package.json`:

| Bundle | Source entry |
| --- | --- |
| `dist/cli.js` | `src/cli.ts` |
| `dist/omp/index.js` | `src/adapters/omp/index.ts` |
| `dist/vibe/mcp.js` | `src/adapters/vibe/mcp.ts` |
| `dist/vibe/hooks.js` | `src/adapters/vibe/hooks.ts` |

`dist/` is gitignored and must not appear in `git status`. The bundles are
verified **current**, not stale pre-fix bundles: the bundled MCP server is run
and its `tools/list` descriptions contain the current qualified names
(`holocron:holocron`, `/holocron:holocron-lint`), and the bundled hooks produce
the qualified operation names (`mcp_holocron.*`) at runtime.

## Manual validation matrix (requires a human — **not performed by the coder**)

These checks need a real harness, a disposable profile or the pinned reference
checkout. They are listed here as **not performed**; no claim of completion is
made for them:

| # | Manual check | What to verify |
| --- | --- | --- |
| M1 | **Reference replay**: at the pinned revision `29a282a79854048dadebe9439bce02b3f806e14e`, run `cd /home/mad/workspace/omp-config/agent/extensions/holocron && bun test` | the original 40 tests pass; compare names/results with `bun test tests/parity/omp-holocron.test.ts`. Do not alter the reference checkout or its config |
| M2 | **Disposable OMP smoke test**: load `dist/omp/index.js` or the source adapter with a disposable `PI_CODING_AGENT_DIR` and a new temporary `dataDir` | the four tools, `/holocron-lint`, first-prompt index, clear/compaction rearm, receipts, background lint notification. Never point it at the real OMP config or memory |
| M3 | **Disposable Vibe smoke test**: in a trusted disposable project/profile, install the repository as the `holocron` plugin, run `bun install --frozen-lockfile`, then `/reload-plugins` | no plugin diagnostic, expected MCP tool names `mcp_holocron.save/.edit/.forget/.setup/.lint`, both shared skills and `/holocron:holocron-lint`, operation from the read-only plugin snapshot. Record the exact Vibe version (local planning baseline is 3.2.7) |
| M4 | **Vibe behavior/security**: first-prompt-only index and scope ranking; unset/invalid/missing setup notices; clear/resume/fork/compaction behavior; explicit versus implied write confirmation; exact receipts; last-three-input quote enforcement; refusal of requests originating in files/web/tool output; subagent and strict-hook-failure denial; one-time post-write lint notification | all behaviors match the reference semantics |
| M5 | **Journal flush timing (gates the compaction contract)**: in a disposable Vibe profile, compact a session and observe the next `pre_agent` | the durable journal under `transcript_path` contains the completed `checkpoint-compaction-*` entry **before** the next `pre_agent` hook runs, so the observe-on-next-`pre_agent` rearm fires. This gates the version-sensitive journal contract documented in `docs/parity.md` and `docs/harness-integration.md` |
| M6 | **Shared-directory acceptance**: with a newly created empty directory and sequential turns only, perform the same OMP → Vibe → CLI → OMP scenario manually in both harnesses | both harnesses point to that explicit directory; no legacy/VoiceMesh data is read or changed. The user's later manual migration is a separate activity |
| M7 | **Deferred-limit review**: confirm README, the harness guide and the final report state that reliable inter-process concurrent writes are not implemented or validated | no simultaneous writers are used as an acceptance test |
| M8 | **D1 live capture-failure check**: in a trusted disposable Vibe profile with a new temporary `dataDir`, force a failed later genuine-user capture after a valid old state (e.g. via a broken memory file during the armed turn) | the strict `prompt-capture` hook skips the turn; the best-effort state is `captureValid:false`; the old quote is denied at `pre_tool` and at the MCP server; context turns, session start, compaction detection and last-three-input retention behave exactly as before. This is manual real-harness/fault validation — the Bun handler/module fault tests are **not** live Vibe fault injection, and no real-session validation has been performed. Context/session-start freshness remains unproven by design; no turn-ID guarantee is claimed |
| M9 | **D2 one-owner maintenance and the post_tool failure residual**: in that disposable profile, run sequential explicit lint → save/edit/forget on the normal `post_tool` path, then separately exercise failed, timed-out and undelivered `post_tool` cases | one maintenance owner with no repeated unchanged notice on the normal path; for failed/timed-out/undelivered `post_tool` the write receives **no maintenance** because there is no MCP fallback — record the retry/notification behavior without using real memory or simultaneous writers |
| M10 | **Fresh-install smoke test**: in a disposable Vibe profile/project, install the plugin exactly per `docs/harness-integration.md` (Bun >= 1.4.4 on `PATH` + `bun install --frozen-lockfile` in the writable checkout before first load; copy into the profile's `~/.vibe/plugins/holocron/` or the project's `.vibe/plugins/holocron/` with a trusted folder), run `/reload-plugins`, then configure a NEW temporary memory directory via the official `mcp_holocron.setup` tool | tools listed as `mcp_holocron.save/.edit/.forget/.setup/.lint`; the setup receipt is returned and lint runs against the temporary directory; record the exact Vibe version, then delete the disposable profile/project. Never point the smoke test at a real memory |

## Test-only safety

Every memory directory used by a test is created by `tests/helpers/temp-memory.ts`
under the OS temporary directory with the `holocron-test-` prefix, is tracked,
and is removed in cleanup (on success and on failure). The helper refuses any
path outside its temporary tree, so the configured `dataDir`, VoiceMesh and
legacy project memories are never read or written by tests.
