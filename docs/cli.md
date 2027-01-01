# holocron CLI

Two stable command forms drive the holocron core without a harness adapter.
Both run with Bun (`bun >= 1.4.4`, locked dependencies installed). There is no
migration command and no inter-process lock: a memory directory shared by
several processes is only safe for **sequential** use.

## `bun src/cli.ts lint <dataDir>`

Repairs the memory directory, rebuilds `INDEX.md`, then lints it — the same
run as the harness lint operation. The human report goes to stdout:

```text
repaired:
none
needs decision:
none
holocron lint: 0 repaired, 0 need a decision, 1 file(s) checked.
```

- `repaired:` lists the certain, non-deleting corrections that were applied
  (a missing `holocron-format` declaration, a date line cut to its date, a
  uniquely resolvable path-form link).
- `needs decision:` lists every other finding (HL1-HL8) for the user's
  decision; nothing is deleted silently.
- The summary line counts repaired findings, findings needing a decision, and
  the checked Markdown files.

Exit codes:

| Code | Meaning |
| --- | --- |
| 0 | No finding needs a decision (repairs may have been applied). |
| 1 | One or more findings need a decision. |
| 2 | Missing arguments: the usage is printed on stderr. |

A legacy `INDEX.md` that does not declare `holocron-format: 1` is left
byte-for-byte untouched. Linting a directory only happens when the user
explicitly selects it; no legacy or default directory is ever scanned.

## `bun src/cli.ts rpc --config <path>`

A newline-delimited JSON request/response transport over stdio for the
`index`, `save`, `edit`, `forget`, `setup` and `lint` operations. It exists so
a harness adapter can drive the core as a local stdio process.

- **Protocol**: one JSON object per line on stdin (request), one JSON object
  per line on stdout (response). stdout carries protocol messages only;
  diagnostics go to stderr.
- **Notifications**: after a write (`save`, `edit`, `forget`), the core runs
  maintenance through the write queue. A new nonzero lint problem count, or a
  maintenance failure, produces a core message that the transport writes to
  stderr as one diagnostic line — `[lint] holocron: the lint found N
  problem(s) in <dataDir>. Tell the user in one line to run lint.` or
  `[lint] holocron: maintenance after the write failed: <reason>. Tell the
  user in one line.` These notices never appear on stdout, which stays a
  pure newline-delimited JSON protocol stream.
- **Requests**: `{ "id": <any JSON value>, "method": <string>, "params": <object> }`.
- **Responses**: `{ "id": <the request id>, "result": <object> }` on success,
  or `{ "id": <the request id>, "error": <message> }` on failure. Responses
  are correlated by request ID. A malformed JSON line gets
  `{ "id": null, "error": "holocron rpc: malformed JSON request." }`.
- **Errors do not stop the transport**: an operation error (refusal, bad
  params, unknown method) produces an error response and the transport keeps
  serving subsequent requests. It exits 0 when stdin closes; usage errors
  (missing `--config`) exit 2 with the usage on stderr.

### Methods

| Method | Params | Result |
| --- | --- | --- |
| `index` | `prompt` (string) | `{ "index": <index text> }` |
| `save` | `context`, `quote`, `file`, `entry?`, `section?` | `{ "receipt": <French receipt> }` |
| `edit` | `context`, `quote`, `file`, `heading`, `entry` | `{ "receipt": <French receipt> }` |
| `forget` | `context`, `quote`, `file?`, `heading?`, `note?` | `{ "receipt": <French receipt> }` |
| `setup` | `context`, `path`, `confirm?` | `SetupResult` union documented below |
| `lint` | — | `{ "report": <human lint report> }` |

- `file` is `KNOWLEDGE`, `TODO` or `GLOSSARY` for `save`, and `KNOWLEDGE` or
  `TODO` for `edit`/`forget`. `forget` takes either `file` + `heading` (an
  entry) or `note` (a document note path relative to the memory directory).
- The `context` of a write request is
  `{ "kind": "main" | "subagent", "sessionId": <string>, "inputs": <array of the last raw interactive user inputs> }`.

### The context field is trusted-adapter input

The `context` field is **trusted-adapter input, not a license for a model to
self-authorize**. The transport is meant to be driven by a harness adapter or
hook that captures genuine interactive user input and supplies the session
kind, the session identity and the last raw user inputs. The core still
enforces, on whatever context it receives:

- only the `main` kind writes memory (subagent writes are refused);
- a write quote must be at least 4 normalized characters and found verbatim in
  one of the last 3 raw user inputs — a request found only in a file, a web
  page or a tool output is refused;
- `setup` phase 1 accepts only an absolute (or `~`-prefixed) path typed as a
  whole token in those inputs and validates that provenance. Phase 2 requires
  the matching pending target for the same session, then exactly one new raw
  user message after the warning and the exact affirmation matching described
  below. The matching target reuses phase 1's path validation even if the
  original path left those inputs; phase 2 does not revalidate path provenance.
  Missing pending state reports the no-pending instruction even if the old path
  aged out.

A caller that writes its own context into a request is therefore still bound
by the same provenance rules: the inputs must actually contain the quote. Setup
phase 1 likewise requires the typed path in those inputs; phase 2 requires the
matching pending target created by that validated phase 1 rather than a new
path-provenance check.

Write requests reload the configuration file from their own context before
each operation; `lint` reloads it on every call; `index` uses the configuration
loaded at transport start or by the last write request. The transport names
its operations after the JSON methods (`save`, `edit`, …); an adapter
embedding the core supplies its own qualified operation names instead.

## Configuration

The core never hard-codes a harness directory (`~/.omp`, `PLUGIN_DATA`,
VoiceMesh). Both forms take the configuration from an adapter-supplied path;
the file holds one absolute directory:

```json
{
  "dataDir": "/absolute/path/to/memory"
}
```

The configuration states are:

- **unset** — the file does not exist: writes are refused and the startup
  selection asks the user for a path;
- **invalid** — the file is unreadable, malformed, or holds no absolute
  `dataDir`: writes are refused and a notice is shown;
- **missing** — the `dataDir` does not exist: writes are refused and a notice
  is shown until it exists;
- **ready** — the directory exists and writes proceed.

### Two-phase setup

The core input is `SetupInput { dataDir: string; confirm?: string }`. The CLI
names the path parameter `path` and maps it to core `dataDir`; `confirm` is an
optional string beside `path`, never a boolean. The result is a normal response
in either phase:

```ts
type SetupResult =
  | { status: "configured"; receipt: string; dataDir: string }
  | {
      status: "confirmationRequired";
      receipt: string;
      dataDir: string;
      currentDataDir: string | null;
    };
```

- An unset configuration or a target equal to the current valid `dataDir`
  returns `configured` without a warning. A different valid configuration or an
  invalid configuration returns `confirmationRequired`. The warning receipt
  names the before/after paths, says nothing was written, and asks for explicit
  user confirmation. This phase performs no mkdir, configuration write,
  `acceptConfig`, or adapter cached/persisted state change.
- The core owns one process-local pending warning per session ID, recording the
  target, current `ConfigState` and raw-input array snapshot. A warning for
  another target replaces it. Successful setup and `start()`/`rearm()` on that
  same service clear it; `disarm()` does not. OMP calls `service.start`/`rearm`
  on session start and clear/compaction. Vibe hook rearm constructs a separate
  `HolocronSession` and does not clear the long-lived MCP service's pending map;
  AGY hook rearm has the same process-boundary limitation. After clear/compaction
  or a server restart, the agent must obtain a fresh before/after warning rather
  than reuse an earlier one; a restart loses pending state and confirmation fails
  closed.
- After the warning, the user must send a new explicit affirmation as the very
  next raw user message. Call `setup` again with the same `path` and `confirm`
  exactly matching that answer; the user does not need to retype the path.
  Phase 2 requires the main session and a pending record for the same
  session/target. Current inputs must exactly equal the next capped three-input
  window: the warning snapshot with only that latest raw answer appended, then
  capped to the last three inputs. Unchanged windows (even when the latest text
  is already an affirmation) and multiple intervening messages fail closed and
  require a fresh warning. The latest raw input must normalize to `oui`, `yes`,
  `ok`, `je confirme`, `i confirm`, `confirme`, `confirm`, `valide` or
  `validate` (punctuation, case and accents are normalized), and `confirm` must
  match it. Original-request replay, earlier affirmations, refusals such as
  `non`, and missing or mismatched `confirm` fail before any write.
- Phase 1 validates existing whole-token path provenance. Phase 2 requires the
  matching pending target and does not revalidate path provenance; that target
  reuses phase 1's validation of the exact target even when the original path
  has left the recent-input window. Missing pending state reports the no-pending
  instruction even if the old path aged out.
- Inside the write queue, the core rechecks that the current configuration
  still equals the state shown in the warning. Stale state, missing pending
  state or invalid confirmation refuses before any write. Success then runs
  mkdir + atomic `writeConfig`, `acceptConfig`, clears the pending record, and
  returns `configured` with the existing success receipt wording.
- Bad phase-1 path provenance fails closed; subagents, relative paths and
  `captureValid:false` always fail closed. AGY and the CLI return
  `confirmationRequired` as a normal result; OMP and Vibe update cached or
  persisted session state only for `configured`.
