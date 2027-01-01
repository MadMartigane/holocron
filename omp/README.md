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

Without configuration, the first prompt asks for the memory directory. The
setup operation stores the answer only after OMP's native write approval and
refuses to overwrite an existing configuration; edit `holocron.json` to change
the directory.

There is **no automatic migration** from the former manual copy procedure.
Disable the old manual extension and remove any duplicate manually copied
skills or rules yourself. An existing `holocron.json` can be kept: building,
linking, installing and startup do not migrate or rewrite it.

## Behavior

- Tools `holocron_save`, `holocron_edit`, `holocron_forget`, `holocron_setup`
  (label `holocron`, `loadMode: essential`) use OMP's native write-tier prompt
  approval, and the command `/holocron-lint` uses the reference schemas,
  descriptions and French receipts. Invoking the lint command confirms its
  certain repairs; approving a mutation covers its certain post-write repairs.
- Only interactive and RPC input events are captured; the last three raw user
  inputs in the same OMP session gate write provenance (quotes must appear
  verbatim, at least four normalized characters). Only the main session writes
  memory.
- The first prompt of a session injects the setup instruction, the memory
  index, or a notice; `session_start`/`session_switch` reload the configuration,
  `session_clear`/`session_compact` re-arm the injection, and the `agent_start`
  event disarms it once the startup message has been delivered.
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
