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
| `setup` | `context`, `path` | `{ "receipt": <French receipt>, "dataDir": <stored path> }` |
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
- `setup` accepts only an absolute (or `~`-prefixed) path typed as a whole
  token in those inputs.

A caller that writes its own context into a request is therefore still bound
by the same provenance rules: the inputs must actually contain the quote or
the typed path.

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

`setup` stores a new configuration only while none exists; to change the
memory directory afterwards, edit the configuration file.
