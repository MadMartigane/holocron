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
| A7 | `bun test tests/e2e/shared-memory.test.ts tests/e2e/cli.test.ts` | exit 0; the automatic sequential **fake-OMP** → Vibe → CLI → OMP scenario and the CLI contracts pass using temporary directories only; cleanup leaves no `holocron-test-*` directory. This does not satisfy real-harness M2/M6 |
| A8 | `bun run build` | exit 0; all **seven build outputs** exist and are current: six `dist/` bundles plus the autonomous `omp/` package (see Build entries) |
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

## Build entries (seven outputs)

`bun run build` produces, from the seven-script chain in `package.json`:

| Output | Source entry |
| --- | --- |
| `dist/cli.js` | `src/cli.ts` |
| `dist/omp/index.js` | `src/adapters/omp/index.ts` |
| `dist/vibe/mcp.js` | `src/adapters/vibe/mcp.ts` |
| `dist/vibe/hooks.js` | `src/adapters/vibe/hooks.ts` |
| `dist/agy/mcp.js` | `src/adapters/agy/mcp.ts` |
| `dist/agy/hooks.js` | `src/adapters/agy/hooks.ts` |
| Autonomous `omp/` package | `scripts/build-omp-package.ts` bundles `src/adapters/omp/index.ts` to `omp/index.js` and copies `LICENSE`, `rules/holocron.md`, `skills/holocron/` and all of `skills/obsidian-markdown/`; the script writes and Biome-formats generated `omp/package.json` declaring `./index.js`, while only hand-written `omp/README.md` is retained |

`dist/` and the generated OMP bundle/license/rule/skill outputs are gitignored
and must not appear in `git status`. The bundles are verified **current**, not
stale pre-fix bundles: the bundled MCP server is run and its `tools/list`
descriptions contain the current qualified names (`holocron:holocron`,
`/holocron:holocron-lint`), and the bundled hooks produce the qualified operation
names (`mcp_holocron.*`) at runtime. A8 also requires the OMP package to contain
its manifest, bundle, README, license, canonical rule, both required skills and
all three `obsidian-markdown` references, with no Vibe/AGY, MCP, Python,
configuration or memory assets.

## Manual validation matrix (requires a human — **not performed by the coder**)

These checks need a real harness, a disposable profile or the pinned reference
checkout. They are listed here as **not performed**; no claim of completion is
made for them:

| # | Manual check | What to verify |
| --- | --- | --- |
| M1 | **Reference replay**: at the pinned revision `29a282a79854048dadebe9439bce02b3f806e14e`, run `cd /home/mad/workspace/omp-config/agent/extensions/holocron && bun test` | the original 40 tests pass; compare names/results with `bun test tests/parity/omp-holocron.test.ts`. Do not alter the reference checkout or its config |
| M2 | **Disposable real OMP smoke test — MANUAL, NOT PERFORMED**: build, one-link and restart the autonomous `omp/` package using the isolated protocol below | target measured **OMP 19.9.1**, not cached 18.20.2; record `omp --version` before loading and observe every approval, setup, index/scope, session, config A→B, receipt, maintenance, lint, `skill://holocron` and sequential real OMP/Vibe/CLI sharing check below. Never point it at real OMP config or memory |
| M3 | **Disposable Vibe smoke test**: in a trusted disposable project/profile, install the repository as the `holocron` plugin, run `bun install --frozen-lockfile`, then `/reload-plugins` | no plugin diagnostic, expected MCP tool names `mcp_holocron.save/.edit/.forget/.setup/.lint`, both shared skills and `/holocron:holocron-lint`, operation from the read-only plugin snapshot. Record the exact Vibe version (local planning baseline is 3.2.7) |
| M4 | **Vibe behavior/security**: first-prompt-only index and scope ranking; unset/invalid/missing setup notices; two-phase setup warning, exactly-one-next-message affirmation and exact `confirm`; clear/resume/fork/compaction rearm behavior and the requirement to obtain a fresh before/after warning after clear/compaction or restart instead of reusing an earlier one; explicit versus implied write confirmation; exact receipts; last-three-input quote enforcement; refusal of requests originating in files/web/tool output; subagent, `captureValid:false` and strict-hook-failure denial; one-time post-write lint notification | all behaviors match the shared contract, including no automatic invalidation of the long-lived MCP service's pending map by Vibe hook rearm; restart loses pending state and confirmation fails closed; the intentional two-phase setup difference from the pinned reference is checked explicitly |
| M5 | **Journal flush timing (gates the compaction contract)**: in a disposable Vibe profile, compact a session and observe the next `pre_agent` | the durable journal under `transcript_path` contains the completed `checkpoint-compaction-*` entry **before** the next `pre_agent` hook runs, so the observe-on-next-`pre_agent` rearm fires. This gates the version-sensitive journal contract documented in `docs/parity.md` and `docs/harness-integration.md` |
| M6 | **Shared-directory acceptance — MANUAL, NOT PERFORMED**: after M2, with a newly created empty directory and sequential turns only, perform the full real OMP → Vibe → CLI → OMP scenario manually | OMP, Vibe and the CLI point to that explicit directory; exact receipts and memory contents survive each sequential handoff; no legacy/VoiceMesh data is read or changed and no simultaneous writers are used. The automatic fake-OMP A7 scenario does not mark this complete. The user's later manual migration is a separate activity |
| M7 | **Deferred-limit review**: confirm README, the harness guide and the final report state that reliable inter-process concurrent writes are not implemented or validated | no simultaneous writers are used as an acceptance test |
| M8 | **D1 live capture-failure check**: in a trusted disposable Vibe profile with a new temporary `dataDir`, force a failed later genuine-user capture after a valid old state (e.g. via a broken memory file during the armed turn) | the strict `prompt-capture` hook skips the turn; the best-effort state is `captureValid:false`; the old quote is denied at `pre_tool` and at the MCP server; context turns, session start, compaction detection and last-three-input retention behave exactly as before. This is manual real-harness/fault validation — the Bun handler/module fault tests are **not** live Vibe fault injection, and no real-session validation has been performed. Context/session-start freshness remains unproven by design; no turn-ID guarantee is claimed |
| M9 | **D2 one-owner maintenance and the post_tool failure residual**: in that disposable profile, run sequential explicit lint → save/edit/forget on the normal `post_tool` path, then separately exercise failed, timed-out and undelivered `post_tool` cases | one maintenance owner with no repeated unchanged notice on the normal path; for failed/timed-out/undelivered `post_tool` the write receives **no maintenance** because there is no MCP fallback — record the retry/notification behavior without using real memory or simultaneous writers |
| M10 | **Fresh-install smoke test**: in a disposable Vibe profile/project, install the plugin exactly per `docs/harness-integration.md` (Bun >= 1.4.4 on `PATH` + `bun install --frozen-lockfile` in the writable checkout before first load; copy into the profile's `~/.vibe/plugins/holocron/` or the project's `.vibe/plugins/holocron/` with a trusted folder), run `/reload-plugins`, then configure a NEW temporary memory directory via the official `mcp_holocron.setup` tool | tools listed as `mcp_holocron.save/.edit/.forget/.setup/.lint`; the setup receipt is returned and lint runs against the temporary directory; record the exact Vibe version, then delete the disposable profile/project. Never point the smoke test at a real memory |
| M11 | **Two-phase setup manual matrix — NOT PERFORMED**: using only disposable configuration and newly created temporary data directories, exercise initial setup, same-target setup, a different target, an invalid current configuration, original-request replay, an unchanged warning window, multiple intervening messages, `non`, missing/mismatched `confirm`, a valid next-message affirmation, the original path leaving the input window, `confirm` without pending state, a config change after the warning, session start, clear/compaction, server restart, and a confirmation attempted from another session; where exposed, also try subagent, relative/bad path provenance and `captureValid:false` | unset and same-target setup return `configured` without warning; different valid/invalid config returns `confirmationRequired` with before/after receipt and no config, directory or adapter-state change; only exactly one new same-session raw user message after the warning, proven by the next capped input window, with an explicit affirmation, exact `confirm` and unchanged warned config succeeds, without retyping the path; unchanged windows and multiple intervening messages fail closed and need a fresh warning; a matching pending target reuses phase 1 path validation when the original path leaves the window, phase 2 does not revalidate path provenance, and missing pending state reports the no-pending instruction even if the old path aged out; OMP session start, success and clear/compaction `service.start`/`rearm` calls clear pending warnings, while `disarm()` does not; Vibe/AGY hook rearm does not automatically clear the long-lived MCP service's pending map; after clear/compaction or restart the agent obtains a fresh before/after warning rather than reusing an earlier one, and restart loses pending state so confirmation fails closed; replay, refusal, invalid, stale, cross-session and fail-closed cases write nothing; AGY/CLI warnings are normal results and OMP native approval remains visible |

### M2 disposable real-OMP protocol — not performed

No real OMP 19.9.1 approval UI, lifecycle ordering, compaction, custom-message
persistence, notification delivery or `skill://holocron` resolution has been
observed. The following is the required manual protocol, **not a report of
completed checks**. Cached OMP 18.20.2 source is API evidence only and must not
be substituted for the measured 19.9.1 runtime.

1. Create a disposable named profile and isolate every root before running OMP.
   The explicit agent directory below is the one derived for profile
   `holocron-smoke`; both memory directories are new and empty:

   ```sh
   sandbox=$(mktemp -d)
   export HOME="$sandbox/home"
   export XDG_CONFIG_HOME="$sandbox/xdg/config"
   export XDG_DATA_HOME="$sandbox/xdg/data"
   export XDG_CACHE_HOME="$sandbox/xdg/cache"
   export XDG_STATE_HOME="$sandbox/xdg/state"
   export OMP_PROFILE=holocron-smoke
   export PI_CODING_AGENT_DIR="$HOME/.omp/profiles/$OMP_PROFILE/agent"
   export HOLOCRON_SMOKE_DATA="$sandbox/memory-a"
   export HOLOCRON_SMOKE_OTHER_DATA="$sandbox/memory-b"
   mkdir -p "$HOME" "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" \
     "$XDG_CACHE_HOME" "$XDG_STATE_HOME" "$PI_CODING_AGENT_DIR" \
     "$HOLOCRON_SMOKE_DATA" "$HOLOCRON_SMOKE_OTHER_DATA"
   ```

2. **Before loading the extension or package**, run `omp --version` and record
   its exact output; it must identify **19.9.1**. From
   `/home/mad/workspace/holocron`, run `bun run build:omp-package` and
   `omp plugin link /home/mad/workspace/holocron/omp`, then start or restart
   `omp --profile "$OMP_PROFILE"`. Do not substitute `dist/omp/index.js`, the
   source adapter or a manual file copy for the package-link path.
3. When the first prompt asks for setup, type the exact absolute
   `$HOLOCRON_SMOKE_DATA` path and approve `holocron_setup`. Confirm that only
   `$PI_CODING_AGENT_DIR/holocron.json` stores that new `dataDir` and that the
   result is `configured`. Repeat the same target and confirm idempotent success
   without a warning. For config A→B, request
   `$HOLOCRON_SMOKE_OTHER_DATA`: verify the `confirmationRequired` receipt names
   A as before and B as after, says nothing was written, and leaves the temporary
   config and both memory directories byte-identical. Then send a new explicit
   affirmation such as `oui` as the very next raw user message, with no
   intervening message, and approve the second `holocron_setup` call with the
   same `dataDir` and `confirm` exactly `oui`; the user does not retype the path.
   Verify that the current inputs are exactly the next capped three-input window,
   the `configured` receipt arrives, and only the temporary config now stores B.
   Never touch a real profile's configuration.
4. Observe and record every item below. Until each observation exists, M2 remains
   **not performed**, not passed:

   - **Prompt denial/approval:** all four mutation tools show the native explicit
     write prompt. Denial changes no memory or config bytes; approval performs
     only the requested operation. No bare-write or silent auto-approval is
     accepted, and native approval never substitutes for the new post-warning
     affirmation.
   - **Setup:** the first-prompt instruction, exact `configured` and
     `confirmationRequired` receipts, before/after paths, no-write warning,
     same-target idempotence and configured path match the contract. Replaying the
     original request, reusing an unchanged warning window (including a full window
     whose latest text is already `oui`/`yes`/`ok`), sending multiple intervening
     messages before confirmation, answering `non`, supplying missing/mismatched
     `confirm`, or using a stale or cross-session warning writes nothing; unchanged
     windows and multiple intervening messages need a fresh warning. A valid
     affirmation as the very next raw user message succeeds without retyping the
     path, including when it pushes the original path out of the recent-input
     window.
   - **Index and scopes:** the first prompt injects the index once; a known
     `#tag` becomes the current scope and ranks first, while an unknown tag does
     not. Returning to a session restores its own startup and retained-input
     state.
   - **Session switch:** quotes, setup paths, affirmations and pending warnings
     cannot cross sessions; session start clears the pending warning. Startup
     flags and equal lint counts remain independent. A completion while another
     session is active emits nothing to that session and is delivered once, in
     FIFO order, on return to its origin.
   - **Clear/compaction:** each operation re-arms the next prompt's index and
     calls `service.rearm`, clearing the pending setup warning with the actual OMP
     19.9.1 lifecycle ordering and custom-message persistence; disarm alone does
     not clear it. After either operation, obtain a fresh before/after warning
     rather than reuse an earlier one.
   - **Config A→B:** after confirmed two-phase setup, without clear/restart, the
     next prompt injects B's index and the next write lands in B, never A.
     Rewriting equivalent B config injects no duplicate index. Changing the
     temporary config after a warning but before confirmation makes that warning
     stale and refuses the write.
   - **Exact receipts:** save, edit, forget and `configured` setup return the
     canonical French success receipts; `confirmationRequired` returns its warning
     receipt, and the write receipt arrives without waiting for maintenance.
   - **Background maintenance:** certain repairs, `INDEX.md` rebuild and lint run
     after the write; only a new nonzero lint count or failure notifies once as a
     `nextTurn` message, an unchanged count stays silent, a failed send is
     contained, and shutdown suppresses late delivery.
   - **Lint:** voluntary `/holocron-lint` invocation confirms certain repairs
     with no second dialog, displays the exact report and handles configuration
     errors through the UI. Post-write certain repairs are covered by the write
     approval.
   - **Packaged skill:** `skill://holocron` resolves from the linked `omp/`
     package, with the canonical rule and complete `obsidian-markdown` skill and
     no manually copied assets.
   - **Sequential real sharing:** using only sequential turns and disposable
     OMP/Vibe/CLI configuration under the same sandbox, point all three at the
     same new directory and perform real OMP → Vibe → CLI → OMP handoffs. Record
     the exact receipts and contents at each step; this observation is still
     required even though automatic A7 passes with fake OMP. M6 remains the
     separate full acceptance run.

5. Remove only the disposable sandbox after recording results. Never use real
   OMP/Vibe/CLI configuration, VoiceMesh, legacy project memory or any real
   configured `dataDir`; never run simultaneous writers.

### Two-phase setup manual details — not performed

For M11 in each applicable harness, record the before/after config bytes and
directory listings for every no-op case. Use a fresh warning for each no-op case:
replay the original request; reuse an unchanged input window (including a full
window whose latest text is already `oui`/`yes`/`ok`); answer `non`; or supply an
invalid or mismatched `confirm`. None may write. After another fresh warning, send
multiple intervening raw user messages before confirmation; it must fail closed
and require another fresh warning. Request the warning again if needed, send
exactly one new explicit affirmation as the very next raw user message, and pass
that exact raw answer as string `confirm` with the same target. Verify that the
current inputs equal the next capped three-input window, the path is not retyped,
the queued config recheck passes, and only then the directory and atomic config
write occur. Include a full warning window where the path is oldest and `oui`
pushes it out; the matching pending target must still authorize confirmation.
Phase 2 does not revalidate path provenance. Verify that `confirm` without
pending state reports the no-pending instruction even when the old path has aged
out, and leaves the config bytes unchanged. Repeat with a config change between
warning and confirmation to prove stale-warning refusal, and from another session
to prove session scoping. For OMP, verify that session start and clear/compaction
call `service.start`/`rearm` and clear the pending warning, while `disarm()` alone
does not. For Vibe, do not expect hook rearm to clear the long-lived MCP
service's pending map: it constructs a separate `HolocronSession`. AGY hook rearm
has the same process-boundary limitation and does not clear that map either.
After clear/compaction or a server restart, obtain a fresh before/after warning
rather than reuse an earlier one; verify that restart loses pending state and
confirmation fails closed without writes. A warning for another target must
replace the older pending record. Do not use simultaneous independent writers as
a manual acceptance test; queued concurrency belongs to the targeted automatic
tests.

## Test-only safety

Every memory directory used by an automatic test is created by
`tests/helpers/temp-memory.ts` under the OS temporary directory with the
`holocron-test-` prefix, is tracked, and is removed in cleanup (on success and on
failure). The helper refuses any path outside its temporary tree, so the
configured `dataDir`, VoiceMesh and legacy project memories are never read or
written by tests. Manual M2/M6 use the separate disposable-profile protocol
above and are not represented as automatic-test coverage.
