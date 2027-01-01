# Parity with the OMP reference

The functional reference is the clean Holocron material in `omp-config` at
revision **`29a282a79854048dadebe9439bce02b3f806e14e`**:
`agent/extensions/holocron/index.ts`, `holocron.test.ts` (40 tests in 10
suites), `agent/skills/holocron/SKILL.md`, `agent/rules/holocron.md` and
`agent/skills/obsidian-markdown/`. No reference file was modified.

**Rule of this document:** only unavoidable transport wording/timing differences
and the brief-approved native OMP differences in section 3 are recorded below.
**Any other semantic difference is drift to fix, not something to document as
acceptable.**

## 1. Reference tests: 40/40 traceability

Every reference test is ported 1:1 — same suite, same name, same assertions — in
`tests/parity/omp-holocron.test.ts` (verified: `bun test
tests/parity/omp-holocron.test.ts` runs exactly 40 tests, 0 skipped). Only the
imports changed (core modules instead of the reference `index.ts`), the
temporary directories come from the shared T1 helper, the ported `buildIndex`
calls pass the OMP operation names as a third argument (`INDEX_NAMES`:
`holocron_save`, `holocron_edit`, `holocron_forget`, `skill://holocron`) because
the core `buildIndex` (`src/core/context-index.ts`) takes them as an
`IndexNames` argument while the reference hard-coded them, one assertion expects
the harness-neutral wording "the edit operation named in the injected index"
instead of the literal `holocron_edit` (documented at the test site), and one
indexed access is guarded with `?.` for `noUncheckedIndexedAccess`.

| # | Suite (reference = ported) | Reference test | Ported test |
| --- | --- | --- | --- |
| 1 | holocron write queue | concurrent queued appends lose no line | `tests/parity/omp-holocron.test.ts` — same name |
| 2 | holocron write queue | a failed job rejects alone and the next job still runs | same name |
| 3 | holocron write queue | writeFileAtomic leaves no temp file behind | same name |
| 4 | holocron TODO parsing | a section heading is never listed as an entry | same name |
| 5 | holocron TODO parsing | a level-3 entry under a level-2 heading is listed | same name |
| 6 | holocron TODO parsing | level-2 headings are the sections of TODO.md | same name |
| 7 | holocron TODO parsing | a bare section title is refused and the valid sections are listed | same name |
| 8 | holocron message tokens | an unquoted path loses its trailing full stop and is a whole token | same name |
| 9 | holocron message tokens | a quoted path keeps its spaces | same name |
| 10 | holocron index scope and behaviour | a known #tag in the prompt is the current scope and ranks its entries first | same name |
| 11 | holocron index scope and behaviour | a prompt without a known tag keeps file order and names no scope | same name |
| 12 | holocron index scope and behaviour | a behaviour entry is listed under the behaviour section and not under KNOWLEDGE | same name |
| 13 | holocron index scope and behaviour | the index holds no LOG section and lists TODO entry headings | same name |
| 14 | holocron index scope and behaviour | promptScope takes the first known tag and skips unknown ones | same name |
| 15 | holocron format version | a new file starts with the frontmatter that declares the format | same name |
| 16 | holocron format version | a file declaring another format is refused; a legacy or current file is accepted | same name |
| 17 | holocron KNOWLEDGE validation | a valid entry with an allowed category and scope is accepted | same name |
| 18 | holocron KNOWLEDGE validation | a category outside the five values is refused | same name |
| 19 | holocron KNOWLEDGE validation | a scope that is not a lowercase tag is refused | same name |
| 20 | holocron KNOWLEDGE validation | an entry without a Date line is refused | same name |
| 21 | holocron KNOWLEDGE validation | a topic that another entry already holds is refused, and the refusal names the edit tool | same name (harness-neutral wording, see above) |
| 22 | holocron TODO entry format | a new entry starts with a ### heading | same name |
| 23 | holocron TODO entry format | a new entry without a Date line is refused | same name |
| 24 | holocron TODO entry format | an entry with a Date line is accepted under its section | same name |
| 25 | holocron entry edit and removal | replaceEntry rewrites the entry in its place and keeps the blank line after it | same name |
| 26 | holocron entry edit and removal | replaceEntry may keep the topic of the KNOWLEDGE entry it replaces | same name |
| 27 | holocron entry edit and removal | replaceEntry refuses a KNOWLEDGE topic that another entry holds | same name |
| 28 | holocron entry edit and removal | replaceEntry refuses an entry that breaks the TODO format | same name |
| 29 | holocron entry edit and removal | removeEntry deletes one entry and leaves the others as they were | same name |
| 30 | holocron entry edit and removal | removeEntry refuses a heading that no entry carries | same name |
| 31 | holocron entry edit and removal | removeEntry refuses a heading that two entries share | same name |
| 32 | holocron GLOSSARY rows | a row is appended to the last table of the file | same name |
| 33 | holocron GLOSSARY rows | a row that is not one table row is refused | same name |
| 34 | holocron lint | maintain lists what needs a decision and repairs nothing | same name |
| 35 | holocron lint | maintain repairs a missing format, a date suffix and a path-form link with one certain correction | same name |
| 36 | holocron lint | two files sharing a name in different folders both get HL7 | same name |
| 37 | holocron lint | a note with a type outside the five values is reported | same name |
| 38 | holocron lint | a handoff or review file in memory is reported as temporary | same name |
| 39 | holocron lint | a legacy INDEX.md without holocron-format is left byte-identical | same name |
| 40 | holocron lint | the report lists the repaired, then the decisions, then the summary | same name |

**Result: 40/40 reference tests traced, 0 skipped.**

## 2. OMP tools, command, events, messages and rules → core/Vibe equivalents

| OMP reference (index.ts) | Core equivalent | Vibe equivalent |
| --- | --- | --- |
| Tool `holocron_save` | `HolocronService.save` (`src/core/service.ts`) | MCP tool `mcp_holocron.save` (`src/adapters/vibe/mcp.ts`) |
| Tool `holocron_edit` | `HolocronService.edit` | MCP tool `mcp_holocron.edit` |
| Tool `holocron_forget` | `HolocronService.forget` | MCP tool `mcp_holocron.forget` |
| Tool `holocron_setup` | `HolocronService.setup` | MCP tool `mcp_holocron.setup` |
| Command `/holocron-lint` | `HolocronService.lint` (`lintWithCount` + recording wrapper) + CLI `lint <dataDir>` (`src/cli.ts`) | MCP tool `mcp_holocron.lint` (`lintWithCount` + the shared persisted decision) + user skill `/holocron:holocron-lint` (see deviation below) |
| Event `input` (interactive/RPC) | adapter captures the last three raw inputs (`RECENT_INPUTS`, `src/core/provenance.ts`) | `pre_agent` hook `prompt-capture` (`input_kind: "user"`, strict) captures them under `PLUGIN_DATA`; the persisted `captureValid` bit records whether the last attempted genuine-user capture finalized (D1 — error-path invalidation only, no turn freshness) |
| Event `session_start` / `session_switch` | `HolocronService.start` (`src/core/session.ts`) | `session_start` hook `session-arm` |
| Event `session_clear` / `session_compact` | `HolocronService.rearm` | `session_start` (clear/fork) re-arms; compaction is observed at the next `pre_agent` via the session journal (see below) |
| Event `agent_start` (disarm) | `HolocronService.disarm` | Vibe has no `agent_start` hook: the disarm is persisted after the hook output is delivered, before the model call of the same turn (same ordering) |
| Event `before_agent_start` (first-prompt injection) | `HolocronService.startupMessage` | `pre_agent` hook `prompt-capture` injects shared rules + startup output as `additional_context` |
| Custom messages `holocron.setup` / `holocron.index` / `holocron.notice` / `holocron.lint` | `ServiceMessage` types (`src/core/session.ts`) | injected as `additional_context` / appended to the tool result; core diagnostics go to stderr of the MCP/hook processes |
| Rule `agent/rules/holocron.md` | `rules/holocron.md` (shared, harness-neutral) | same file, injected by the `pre_agent` hook |
| Skill `agent/skills/holocron/SKILL.md` | `skills/holocron/SKILL.md` (shared) | plugin skill `holocron:holocron` |
| Skill `agent/skills/obsidian-markdown/` | `skills/obsidian-markdown/` (shared) | same plugin skill directory |
| Format reference | `docs/format.md` (harness-neutral source of truth) | same file |

Native OMP retains the reference's unqualified `holocron_save`, `holocron_edit`,
`holocron_forget` and `holocron_setup` tools, native `/holocron-lint`, shared
formats and exact receipts. The brief-approved OMP changes below make **no
functional Vibe or AGY change**: Vibe retains its qualified MCP tools,
`/holocron:holocron-lint`, strict hooks, journal-observed compaction and single
persisted maintenance owner; AGY retains its five MCP tools (`holocron_save`,
`holocron_edit`, `holocron_forget`, `holocron_setup`, `holocron_lint`), its
`SessionStart`/`PreInvocation`/`PreToolUse` hooks and in-process post-write
maintenance.

## 3. Recorded transport differences and brief-approved native OMP differences (only these)

1. **Lint command name (specification deviation, required by the Vibe 3.2.7
   naming contract).** OMP retains `/holocron-lint`. Vibe resolves plugin skills
   only by their qualified name, so the user-invocable command is
   **`/holocron:holocron-lint`** (`SKILL_NAMES.lint` in
   `src/adapters/vibe/constants.ts`). The shared rule/skill/format text refers
   generically to "the lint command named in the holocron message" and never
   hard-codes either command (pinned by contract tests); each harness's canonical
   notice names its own command.
2. **Qualified tool names.** OMP registers `holocron_save` etc.; Vibe qualifies
   the same leaf tools as `mcp_holocron.<tool>` — derivation rule `mcp_<server>`,
   with the server name taken from the `mcp.json` source id `holocron`
   (`TOOL_GROUP` in `src/adapters/vibe/constants.ts`, pinned by contract
   tests). The injected index names whichever operations the harness exposes.
3. **Injection transport.** OMP injects through `before_agent_start` custom
   messages (`holocron.index` etc.); Vibe injects through the `pre_agent` hook's
   `additional_context`. Wording of the injected content is identical (same core
   builders); only the delivery channel differs.
4. **Tool error transport.** In Vibe, an MCP tool failure is returned as an
   `isError` tool result (MCP transport convention); in OMP, a refused tool call
   rejects the tool handler. The refusal messages come from the same core.
5. **Compaction rearm (not event-driven — do not claim event-driven parity).**
   OMP rearms on the `session_compact` event. Vibe 3.2.7 exposes no compaction
   hook, payload field or session-id change, so the `pre_agent` hook observes the
   durable session journal under `transcript_path` for the newest completed
   `checkpoint-compaction-*` entry (`generationStatus: "completed"`) and re-arms
   when it is newer than the persisted marker. This journal contract is
   **version-sensitive** and its flush timing is gated by a manual validation
   (see `docs/validation.md`).
6. **Post-write maintenance has a single Vibe owner (D2).** The Vibe MCP server
   is constructed with `autoMaintenance: false`, so after a successful
   save/edit/forget only the `post_tool` hook process runs maintenance — the
   MCP server only writes. Explicit lint runs one maintenance
   (`HolocronService.lintWithCount`) and routes its problem count through the
   same persisted `HolocronSession.recordMaintenance` decision as `post_tool`
   (`recordPersistedMaintenanceDecision` in `src/adapters/vibe/state.ts`,
   which reloads the latest state before saving), so lint and post_tool share
   one dedup decision instead of two. OMP and the CLI keep the default
   automatic service path with its in-memory dedup. **Residual risk:** a
   failed, timed-out or undelivered `post_tool` means no maintenance for that
   write — there is no MCP fallback. Reliable inter-process concurrent writes
   remain **deferred** and are not claimed.
7. **OMP `/holocron-lint` handler errors.** The reference handler notifies
   configuration problems through `ctx.ui.notify` and lets any other failure —
   an unexpected maintenance error — reject the command handler
   (`index.ts:1337-1345`). The port now mirrors this exactly (T7 correction in
   `src/adapters/omp/index.ts`, pinned by `tests/adapters/omp.test.ts`): config
   problems are notified, unexpected maintenance failures reject the handler.
8. **Explicit OMP mutation approval (brief-approved).** All four mutation tools
   now declare exactly `approval: { tier: "write", policy: "prompt" }` instead of
   relying on a bare write tier. OMP must prompt for each mutation; denial changes
   no bytes. Tool names, schemas, load mode and receipts are unchanged. Voluntary
   `/holocron-lint` invocation confirms its certain repairs without a second
   dialog, and mutation approval covers that write's certain post-write repairs.
9. **Session-keyed OMP state and asynchronous delivery (brief-approved).** The
   reference's singleton input/service state is replaced by bindings keyed by
   agent kind, agent ID and session ID. Each binding owns its last-three inputs,
   startup selection, lint-dedup count, effective-config snapshot and FIFO
   pending notifications, so session A's quote, setup path, index or notice cannot
   leak into B. Receipts return without awaiting background maintenance;
   `nextTurn` notices go only to their active originating session, wait in FIFO
   order while it is inactive, retain a failed head message and are suppressed
   after shutdown. Native unqualified tools, `/holocron-lint`, shared formats and
   receipts remain intact.
10. **Effective-config reload and rearm (brief-approved).** Before each main OMP
    prompt, the adapter reloads `holocron.json` and compares the effective config
    with the session snapshot. A different `dataDir`, including
    unset↔invalid↔valid transitions, restarts the session selection with no index
    assumed to be present and re-arms injection. An unchanged unset config,
    unchanged invalid config or equivalent `dataDir` leaves selection untouched
    and does not rearm. Thus config A→B makes the next prompt inject B's index and
    subsequent writes use B without clear/restart, while an equivalent rewrite
    does not duplicate the index. This reloads configuration; it does not migrate
    data.

## 4. Functional requirements traceability

| Requirement | Where |
| --- | --- |
| Format `holocron-format: 1`, templates, refusal of other formats | `src/core/markdown.ts`, `src/core/constants.ts`; tests 15-16 |
| KNOWLEDGE/TODO/GLOSSARY entry rules, uniqueness | `src/core/entries.ts`; tests 4-7, 17-33 |
| Scope selection and index ranking (reference scope/behaviour cases) | `src/core/context-index.ts`; tests 10-14 |
| Index budgets and omission marker (200 lines, 25,000 UTF-8 bytes, 400 code points per line) | `src/core/context-index.ts`; the `holocron index ordering and budgets` cases in `tests/core/context-index.test.ts`: full current/all/other ordering with `#pof`, exactly-200-line and 201-line trimming, exactly-25,000-byte and just-over-25,000-byte trimming including multibyte lines, 400/401-code-point line clipping, exact marker text with actual omission counts. The pinned reference suite has no budget cases, so the parity suite stays at exactly 40 tests |
| Atomic writes, in-process queue | `src/core/storage.ts`; tests 1-3 |
| Lint HL1-HL8, certain repairs, INDEX rebuild, report | `src/core/lint.ts`, `src/core/maintenance.ts`; tests 34-40 |
| Provenance (main session, quote in last three raw inputs, whole-token setup path) | `src/core/provenance.ts`; `tests/core/provenance.test.ts` |
| Configuration states and adapter-supplied paths | `src/core/config.ts`; `tests/core/config.test.ts` |
| Startup selection, rearm, disarm, notification dedup | `src/core/session.ts`; `tests/core/session.test.ts` |
| Write service and receipts | `src/core/service.ts`; `tests/core/service.test.ts` |
| OMP adapter contract, including explicit approval, session isolation and config rearm | `src/adapters/omp/index.ts`; `tests/adapters/omp.test.ts` |
| Vibe adapter contract (MCP, hooks, state, manifests), unchanged | `src/adapters/vibe/`; `tests/adapters/vibe/` |
| AGY adapter contract (MCP, hooks, state, manifests), unchanged | `src/adapters/agy/`; `tests/adapters/agy/`; `agy-plugin/` |
| CLI transport | `src/cli.ts`; `tests/e2e/cli.test.ts` |
| Automatic sequential cross-harness sharing | `tests/e2e/shared-memory.test.ts` (fake OMP → Vibe → CLI → OMP); real OMP/Vibe/CLI sharing remains manual M2/M6 |
