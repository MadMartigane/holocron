# Drop-in OMP adapter

`src/adapters/omp/index.ts` is the OMP extension boundary of holocron, ported
from the reference extension (`omp-config/agent/extensions/holocron/index.ts:1087-1347`).
It registers the four holocron tools and the `/holocron-lint` command on the OMP
extension API and maps OMP events onto the shared Bun core in `src/core/`. All
memory semantics — formats, entries, scopes, lint, provenance, receipts — live
in the core; the adapter contains no copied rule implementation and imports no
OMP package.

## Prerequisites

- **Bun** (>= 1.4.4, matching `package.json`): OMP runs the extension as
  TypeScript directly, with no build step.
- **No npm install is needed for the extension**: the adapter and the core use
  only `node:` builtins. The repository's own `bun install` is only needed to
  run its tests and lint/format checks.

## Drop-in installation

Let `AGENT_DIR` be `PI_CODING_AGENT_DIR`, or `~/.omp/agent` when the variable is
unset. OMP loads extensions from `AGENT_DIR/extensions/<name>/index.ts`.

1. Copy the repository's `src/` tree into `AGENT_DIR/extensions/holocron/src/`,
   preserving the relative layout, so that `src/adapters/omp/index.ts` resolves
   its `../../core/` imports:

   ```sh
   mkdir -p "$AGENT_DIR/extensions/holocron"
   cp -R src "$AGENT_DIR/extensions/holocron/src"
   ```

2. Create the extension entry point `AGENT_DIR/extensions/holocron/index.ts`:

   ```ts
   export { default } from "./src/adapters/omp/index.ts";
   ```

3. Copy the shared skills and the rule (they are the canonical norm, ported
   once in T2 — do not keep a second copy):

   ```sh
   cp -R skills/holocron skills/obsidian-markdown "$AGENT_DIR/skills/"
   cp rules/holocron.md "$AGENT_DIR/rules/holocron.md"
   ```

   The injected index refers to the skill as `skill://holocron`; OMP resolves
   that URI from `AGENT_DIR/skills/`, so the skills copy is required.

4. Configuration: holocron reads `AGENT_DIR/holocron.json`, holding
   `{ "dataDir": "<absolute path>" }`. The file is created at first use by the
   `holocron_setup` tool when the user types the memory directory; until then
   the first prompt asks for it. `PI_CODING_AGENT_DIR` overrides the default
   `~/.omp/agent` location.

This repository never executes the adapter or edits a real OMP checkout: the
steps above are for the user to perform on their own machine.

## Behavior

- Tools `holocron_save`, `holocron_edit`, `holocron_forget`, `holocron_setup`
  (label `holocron`, `loadMode: essential`, `approval: write`) and the command
  `/holocron-lint`, with the reference schemas, descriptions and French
  receipts.
- Only interactive and RPC input events are captured; the last three raw user
  inputs gate write provenance (quotes must appear verbatim, at least four
  normalized characters). Only the main session writes memory.
- The first prompt of a session injects the setup instruction, the memory
  index, or a notice; `session_start`/`session_switch` reload the configuration,
  `session_clear`/`session_compact` re-arm the injection, and the `agent_start`
  event disarms it once the startup message has been delivered.
- After each write, maintenance (certain repairs, `INDEX.md` rebuild, lint)
  runs in the background through the core write queue; only a new nonzero lint
  count or a failure is delivered as a `holocron.lint` message.

## Standalone lint

From the repository (or the copied `src/` tree):

```sh
bun src/cli.ts lint <memory directory>
```

Exit code 0 when no decision is needed, 1 when problems need a decision, 2 for
missing arguments. See `docs/cli.md` for the RPC transport.

## Validation

```sh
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
