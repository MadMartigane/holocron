# Report: Critical Gaps, Bugs, and Doc Drift in `omp-config` Holocron

This report catalogs pre-existing bugs, architectural limits, and documentation drift identified in `/home/mad/workspace/omp-config/agent/extensions/holocron/index.ts` and `/home/mad/workspace/omp-config/README.md` during the `holocron-agy` extraction.

All `holocron-agy` core modules preserve ISO-functionality rather than silently changing behavior. These items are scoped for a dedicated follow-up session.

---

## 1. [CRITICAL] No inter-process file locking / multi-harness write races

- **Source**: `omp-config/agent/extensions/holocron/index.ts:300-307` (`writeQueue`, `enqueueWrite`)
- **Impact**: `writeQueue` is an in-memory promise chain inside one process. Concurrent writes from `omp`, `agy`, and CLI lint against the same `dataDir` can read stale snapshots and silently drop updates despite `writeFileAtomic`.
- **Reproduction**: Launch two processes calling `updateFile` (or `maintain`) on the same `KNOWLEDGE.md` simultaneously; the second rename overwrites the first process's entry.
- **Recommended fix**: Add an advisory inter-process lockfile (e.g., `flock` or `O_CREAT | O_EXCL` lockfile with stale-lock detection and timeout) around read-modify-write and `maintain` sections.

## 2. [HIGH] Symlink escape and TOCTOU in `notePath`, `forgetMemory`, and `memoryFiles`

- **Source**: `omp-config/agent/extensions/holocron/index.ts:691-698` (`notePath`), `index.ts:1180-1192` (`forgetMemory`), `index.ts:785-792` (`memoryFiles`)
- **Impact**:
  - `notePath` checks lexical `relative(dataDir, resolve(dataDir, note))` without resolving symlinks via `realpath`. A symlink inside `dataDir` pointing outside can pass `notePath` and `stat(...).isFile()`.
  - `memoryFiles` filters hidden segments using `.split("/")` instead of `path.sep`.
  - `forgetMemory` performs `statOrUndefined(path)` followed by `rm(path)` non-atomically (TOCTOU window).
- **Reproduction**: Create `dataDir/escape.md -> /tmp/outside.md`; `notePath(dataDir, "escape.md")` returns `"escape.md"`.
- **Recommended fix**: Canonicalize both `dataDir` and the target parent/file with `realpath` (or reject symlinks with `lstat`), use `path.sep` in `memoryFiles`, and check symlink status before `rm`.

## 3. [HIGH] Weak 4-character substring provenance check

- **Source**: `omp-config/agent/extensions/holocron/index.ts:1097-1101` (`assertProvenance`)
- **Impact**: Any normalized substring of at least 4 characters (e.g., `"note"`, `"pour"`, `"that"`, `"dans"`) appearing anywhere in the user's last 3 messages satisfies `assertProvenance`, allowing an indirect prompt injection to borrow a common word as its `quote`.
- **Reproduction**: User sends `"Explique pour demain"`. Tool calls `holocron_save` with `quote: "pour"` and arbitrary `entry`; the write is accepted.
- **Recommended fix**: Require stronger provenance matching (e.g., minimum word count or higher character threshold, and/or explicit confirmation UX for destructive/new entries).

## 4. [HIGH] Missing harness identity isolation in MCP stdio (`agy`)

- **Source**: `omp-config/agent/extensions/holocron/index.ts:676-678` (`assertMainSession` relies on `ctx.agent.kind`)
- **Impact**: Unlike OMP's native extension API, `agy` does not pass `agent.kind` (`main` vs `subagent`) or `conversationId` into global stdio MCP servers. Subagent isolation cannot be cryptographically enforced by the MCP server alone, and concurrent `agy` conversations share `lastActiveConversationId` in `provenance.json`.
- **Recommended fix**: Propagate per-session identity if/when the host harness supports per-call MCP metadata or env scoping; meanwhile keep `HOLOCRON_ALLOW_WRITES=0` available and rule-level enforcement active.

## 5. [MEDIUM] Fire-and-forget `scheduleMaintenance` race & volatile `reportedLintCount`

- **Source**: `omp-config/agent/extensions/holocron/index.ts:1131-1146` (`scheduleMaintenance`), `index.ts:1095` (`reportedLintCount`)
- **Impact**: `scheduleMaintenance` runs asynchronously after the write tool returns; if the process exits immediately, `INDEX.md` rebuild and lint repair may never complete. `reportedLintCount` lives in memory only and resets on every restart.
- **Note**: `holocron-agy`'s `HolocronService` already mitigates this for MCP/CLI by awaiting `maintain(dataDir)` and persisting `reportedLintCount`/`pendingLintNotice` in `provenance.json`; OMP remains affected.
- **Recommended fix**: Migrate OMP to await maintenance (or flush queue on shutdown) and persist `reportedLintCount`.

## 6. [MEDIUM] `writeFileAtomic` missing `fsync` and collision-prone temp suffix

- **Source**: `omp-config/agent/extensions/holocron/index.ts:310-318` (`writeFileAtomic`)
- **Impact**: Temp filename `.${basename}.${pid}.${Date.now()}.tmp` lacks a random nonce (collisions possible if two async calls land in the same ms inside one PID outside the queue). Neither the temp file nor the parent directory is `fsync`ed before/after `rename`, risking zero-byte/lost files on power loss.
- **Recommended fix**: Append `crypto.randomUUID()` (or `randomBytes`), `fsync` the temp file handle before `rename`, and `fsync` the parent directory after `rename`.

## 7. [MEDIUM] `splitProse` fenced-code toggle breaks on nested or mismatched fences

- **Source**: `omp-config/agent/extensions/holocron/index.ts:86` (`FENCE_LINE`), `index.ts:846-855` (`splitProse`)
- **Impact**: `splitProse` toggles a single boolean `inFence` on any line matching `/^\s*(?:```|~~~)/`. A `~~~` line inside a ```` ``` ```` block (or a 4-backtick outer fence wrapping 3-backtick inner fences) inverts prose detection, causing link lint/repair to rewrite code or skip prose.
- **Recommended fix**: Track the opening fence marker character (`` ` `` or `~`) and length, closing only on a matching fence of at least the same length.

## 8. [MEDIUM] CRLF (`\r\n`) line endings break regexes and frontmatter

- **Source**: `omp-config/agent/extensions/holocron/index.ts:72` (`DATE_LINE`), `index.ts:227` (`splitLines`), `index.ts:370-385` (`frontmatterEnd`, `readFrontmatter`), `index.ts:646-648` (`isGlossaryRow`)
- **Impact**: `splitLines` uses `text.split("\n")`, leaving trailing `\r` characters on Windows/CRLF files. Anchored patterns (`DATE_LINE`, `isGlossaryRow`, `FRONTMATTER_PROPERTY`, heading checks) fail silently on CRLF inputs.
- **Recommended fix**: Normalize line endings (`/\r?\n/`) on read or preserve detected EOL on write.

## 9. [MEDIUM] Config staleness, `setupDataDir` `"invalid"` misclassification, and non-atomic config write

- **Source**: `omp-config/agent/extensions/holocron/index.ts:1118-1123` (`startSession`), `index.ts:1198-1220` (`setupDataDir`)
- **Impact**:
  - `startSession` caches `config` once per session, so mid-session edits to `holocron.json` are ignored by write tools until restart.
  - `setupDataDir` checks `if (config !== null)` and throws `"already configured"` even when `config === "invalid"` (corrupt JSON).
  - `setupDataDir` writes `holocron.json` via plain `writeFile` (`index.ts:1215`) rather than `writeFileAtomic`.
- **Note**: `holocron-agy` reloads config fresh on every call and uses `writeFileAtomic` in `saveConfig`, but preserves the `config !== null` check for ISO parity.
- **Recommended fix**: Differentiate `config === "invalid"` from valid config in `setupDataDir`, reload config on write, and use `writeFileAtomic`.

## 10. [MEDIUM] `fitIndex` budget overflow when header + footer exceed cap

- **Source**: `omp-config/agent/extensions/holocron/index.ts:719-731` (`fitIndex`)
- **Impact**: If `header` + omission line + `footer` alone exceed `INDEX_MAX_LINES` (200) or `INDEX_MAX_BYTES` (25,000), `fitIndex` returns `withOmission(0)` without truncating `header` or `footer`, silently breaking the budget invariant.
- **Recommended fix**: Clip or drop optional footer/header lines when `withOmission(0)` still fails `fitsIndexBudget`.

## 11. [LOW] Validation & consistency gaps

- **`knowledgeEntryProblem` matches `DATE_LINE` inside code blocks** (`index.ts:567-579`): A code snippet containing `- **Date**: 2026-01-01` satisfies the required date check.
- **`scopeOf` vs `knowledgeEntryProblem` mismatch** (`index.ts:508-510`, `575-578`): `scopeOf` splits on whitespace and takes only the first token, while `knowledgeEntryProblem` validates the full untrimmed field value.
- **Glossary validation missing** (`index.ts:650-658`): `writeGlossary` checks only `row.startsWith("| ") && row.endsWith(" |") && !row.includes("\n")`; it does not verify table presence or column count, and there is no `HL` lint rule for `GLOSSARY.md`.
- **Redundant directory scans in `maintain`** (`index.ts:1077-1081`): `memoryFiles(dataDir)` is called 3 separate times per maintenance run (once each for repair, rebuild, and lint).

## 12. [LOW] `omp-config/README.md` documentation drift

- **Source**: `omp-config/README.md:25`, `omp-config/README.md:45`
- **Impact**:
  - Line 25 mentions only `holocron_save` and `holocron_setup`, omitting `holocron_edit` and `holocron_forget`.
  - Line 45 still lists `LOG.md` as a root memory file (removed in `omp-config` earlier).
- **Recommended fix**: Update `omp-config/README.md` when `omp-config` is migrated to consume `holocron-agy`.
