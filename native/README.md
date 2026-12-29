# Regpick in Rust

The native CLI implements the Regpick commands, including the guided terminal,
registry authoring, shadcn, multi-project reviews and recovery. It shares the
v5 lockfile, v1 CLI results, v4 review artifacts and update approval IDs with
the TypeScript CLI. The public JavaScript SDK remains available. The normal
npm release still uses the TypeScript entry point.

## Run from the checkout

Use Rust 1.100.1 and the platform TLS development libraries. On Linux the
build needs `pkg-config` and the OpenSSL headers. Run these commands from
the repository root.

```sh
cargo build --locked
cargo run --locked -- demo
cargo run --locked -- help update
```

The demo uses a temporary project and works offline. For project commands,
replace `npx regpick` in the CLI guide with `target/debug/regpick`
(`target\debug\regpick.exe` on Windows). Set `--cwd` to the project root.
Use `cargo build --release --locked` for performance measurements.

Node.js 24+ and `npm ci && npm run build` provide the adapter for executable
JS/TS configuration, plugins and the project TypeScript compiler. Git history
and installing dependencies also require the corresponding command on PATH.
Plain local registries, JSON settings, inspection and text merges run in Rust.
Treat executable configuration and plugins as project code, including during
previews. A separate process protects the CLI protocol and its lock lifetime.
It does not sandbox that code.

## Install a private build

```sh
npm ci
npm run pack:native -- --test
```

The command prints the archive path and SHA-256, saves both under
`target/native/<host>/<digest>/` and exercises the installed package in a
temporary consumer. Install the printed file in another project with
`npm install --ignore-scripts /absolute/path/to/regpick-<version>.tgz`.
Build on the target OS and architecture. The archive is private, has no
install hook and uses the SDK's version. It includes the executable, JS
exports, schemas, adapter, dependency notices and a compatibility launcher
for scripts that call `node bin/regpick.js`. The package manager's `regpick`
link runs the Rust executable directly.

## Reproducible merge decisions

Each of the three texts is limited to 1 MiB and 20,000 lines. Each side
allows up to 2,048 insertions and deletions combined. Substitution costs
two. Exceeding these caps is a completed conflict. The v1 CLI result keeps
`too_large` for compatibility with existing readers and approval IDs.
Terminal diagnostics and the SDK question's optional `limit` distinguish
`size` from edit `complexity`.

One comparison has 16,777,216 work units across both sides. A frontier
row charges its width and a recursive visit charges both input lengths.
The budget accounts for search structure. Equal-line runs inside a cell
are bounded by input length. There is also a 30-second emergency watchdog
checked between rows, on recursive visits and before returning an analysis.
Exhausting work or tripping the watchdog fails the operation without a
plan or a conflict answer. A slow machine cannot turn a completed merge
into an approvable conflict. The clock is a cooperative stop, with no
hard real-time guarantee. Optional unified diffs have their own budget
and a 4 MiB / 100,000-line cap per input. The public diff is null when
unavailable. The display has no effect on a plan ID.

## How a change reaches disk

Four workspace crates separate project operations, text algorithms, policy
and the user interface. The binary and the SDK worker share one library.

| Crate            | Responsibility                                                                                                                     | Focused check                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `regpick-policy` | Executable functions checked by Verus. Operates on digests, counts, flags and sequences of line IDs.                               | `cargo test --locked -p regpick-policy` |
| `regpick-merge`  | Line interning, shortest scripts, conservative three-way merges and unified diffs. Depends on the policy and the standard library. | `cargo test --locked -p regpick-merge`  |
| `regpick-core` | Registry, shadcn, inspection, planning, conflicts, review, writes, transactions and recovery. | `cargo test --locked -p regpick-core` |
| `regpick-cli` | The `regpick` binary. Parses CLI arguments, renders a terminal, hosts JS extensions and serves SDK requests. | `cargo test --locked -p regpick-cli` |

`Project::open` accepts a directory and an offline flag. Its read paths
are `query`, `conflicts` and `plan`. Applying a reviewed reference requires
a separate `apply` call and explicit consent. `ProjectPlan::NeedsDecision`
provides a draft to resume. A `ProjectPlan::Ready` includes a complete
`ProjectReference`, a view and package execution information. Supply the
reference and a `WriteConsent` to obtain a `ProjectReceipt`. The
[public API test](tests/public_core.rs) runs this sequence with a local
registry and no Node process. Callers can supply a host for
executable configuration via `with_extensions`. Without one, the core
rejects operations that require JS. Interactive commands pass an optional
`Interaction` implementation. The planner validates its answers. The core
has no dependency on the terminal library or signal handlers.

The API is synchronous. In a Tokio application use `spawn_blocking`. To
stop an operation, run it inside `Cancellation::scope` on the worker
and call `cancel()` on a cloned token. Signal handlers and pipe monitoring
are installed in the binary only. A cancelled operation can leave a
journal for recovery. Cancellation cannot undo committed writes or
actions already taken by an external process.

1. `cli` converts arguments to a command and checks its options. `start`
   and `prompt` use [cliclack](https://docs.rs/cliclack/0.5.8/cliclack/) for
   input, selections and confirmations. The planner owns the meaning of each
   answer. JSON commands never ask questions. Command results and exit codes
   are separate so a failed check can still print a valid report.
2. `config`, `inputs`, `state` and `layout` capture project evidence. The
   planner indexes components by source and name and checks both logical
   paths and resolved destinations. `registry` normalizes native and shadcn
   input. `graph` orders dependencies before materialization. A lazy Tokio
   current-thread runtime services HTTP, Git, plugin and package manager
   pipes. File requests share eight permits. Synchronous visitors run
   outside the event loop so a remote file can trigger a Git lookup.
   Cancellation stops and reaps children before releasing the writer.
3. `plan` resolves selection, import aliases, transformations, packages and
   file actions. `documents` groups CSS variables and JSON properties by
   shared document and preserves unrelated source bytes. The proposal owns
   the next state and the expected bytes of each target. Approval evidence
   uses canonical ordering and the same number representation as JavaScript.
   `--expect-plan` checks a recomputed live plan. A candidate comparison
   never authorizes a write.
4. A live operation acquires the project writer lock before planning. The
   writer checks the evidence again, journals the transition, saves backups,
   applies files and checks targets and required originals before publishing
   the lockfile. Package commands run last. `track` has a separate
   metadata-only path. It can save originals and cannot install packages
   or rewrite tracked sources.
5. Recovery checks the entire rollback set before changing a target and
   repeats checks during restoration. A later edit stops recovery. A
   completed lockfile with an interrupted install requires a package review.
   External files require opt-in and manual recovery. Keep the journal and
   backups when a check fails. For real projects finish pending operations
   with the version that started them.

The JS bridge uses the matching installation's `dist/nativeHost.mjs` over
a private JSON Lines protocol. Source callbacks go through Rust's HTTP and
cache policy. The planner closes the plugin process when it finishes building
the proposal. Compiler checks read a proposed overlay in a separate process.
The bridge has no operation to apply a Rust plan. The public JS API keeps its
own TypeScript implementation for existing callers.

## Verify the executable policy

Install [Verus 0.2026.12.27.fb52791](https://github.com/verus-lang/verus/releases/tag/release/0.2026.12.27.fb52791)
on PATH with Rust 1.100.1. The Linux CI workflow pins the download checksum.
The regular Cargo build needs no Verus executable.

```sh
verus --crate-type=lib --edition=2024 native/policy/src/lib.rs
cargo verus verify --locked -p regpick-policy --target-dir target/verus
```

The first command uses the release's precompiled standard library. The second
also checks the locked `vstd` sources. Verus checks the functions compiled by
Cargo. Their contracts cover classification, removal, member ownership,
tracking evidence, path and journal decisions, recovery, approval and review
gates.

The [crash model](policy/src/transaction/crash.rs) uses the specifications
of the same `next`, `recover` and `restore` functions as the writer. It
represents each distinct journaled file by a digest or absence. For every
finite sequence of admitted writes and interrupted retries, completing
recovery restores the old state up to the lockfile marker and preserves the
new state after it. Another recovery gives the same result. Publication of
the lockfile and acknowledgement in the journal are separate steps. A
package install without a completion marker requires a warning. An observed
third version of a file prevents that rollback write. The model assumes
intact backups, correctly indexed files, atomic publication and no other
writes for the convergence proof. The refusal rules are checked separately
for outside edits. External destinations remain outside automatic recovery.

The HTTP policy distinguishes immediate reuse, conditional fetch, a new GET
and an offline miss. Verus checks that offline mode cannot request data, a
stale entry requiring revalidation cannot be served, and a 304 response
needs a validator, an unchanged tag if present and no redirects. A new
body requires a 200 response. Checks cover invalidation and storage given
parsed headers. The adapter verifies UTF-8 and JSON before saving a body.

For a dependency-ordered proposal, Verus checks that the selected
set contains all feasible requests, excludes skipped components and keeps
exactly the dependencies needed by those requests. Invalid edge offsets
or forward references stop selection. This proof assumes the supplied
edges describe the actual proposal. Installed providers outside the scope
are checked separately in the proposed state.

For pure insertion or deletion Verus proves the greedy scans return the
earliest and latest position of every match, or reject exactly when no full
embedding exists. The bounded distance search returns an exact longest
subsequence length, proves that every alignment exceeds the edit limit,
or reports an expired budget. For mixed edits the forward and reverse searches return
minimum deletion counts for every prefix in the edit band, or the search
stops without returning a partial row. The split checks both halves against
all possible alignments and rejects a cheaper path. Recursive reconstruction
returns two longest common subsequences at opposite position extremes. Every
match where they agree occurs at that rank in all longest paths. Every
disagreement belongs to an emitted edit marked as uncertain. Both kinds
of edit scripts reconstruct their input. The verified selector checks the
edit budget and includes a stable script whenever a positional script
is unavailable or longer than a shortest one. Consuming two scripts agrees
with the sequence specification, including rejection of invalid or
overlapping edits. For distinct sides the final decision requires every
pairing to succeed and return identical line IDs. An empty set of
alternatives fails closed. Identical texts pass through unchanged.

The proofs start from supplied evidence and line IDs. They do not establish
the correctness of SHA-256, path resolution, parsers, patch rendering, I/O,
the compiler, plugin code or the operating system. Integration tests exercise
these boundaries. In particular filesystem checks cannot make arbitrary
outside writers participate in a project lock.

## Check compatibility

After building both implementations, run these checks from the repository root.

```sh
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
cargo build --locked
node --import tsx native/sync-assets.mjs
node --test native/tests/parity.mjs
node native/tests/upstream.mjs
```

On POSIX, use Python 3.11+ for the terminal suite. The cross-runtime recovery
test runs on all three platforms after building the JS CLI. It interrupts
Rust after each first-install publication, including shared JSON and CSS
writes, and exercises recovery with each CLI.

```sh
python3 native/tests/terminal.py -v
REGPICK_TEST_NPM_RECOVERY=1 cargo test --locked --bin regpick recovery_cli
```

The comparison suite runs both processes on the same fixtures, parses public
results with the installed schema and compares JSON, exit codes, plan IDs and
cross-applied changes. Rust tests stop actual child processes at durable
write boundaries. They also inject storage and permission errors at file
sync, publication and directory sync and test both recovery paths. The
installed first-install and upgrade scenarios use the bundled TypeScript
entry point for the operation interrupted by a Node filesystem preload.
Recovery, retry and partial package installations run through the native
package. On POSIX a test shim observes the actual package manager while
it fetches a local dependency. It forwards the termination signal to the
Rust CLI. Node-based managers also stop during package reads and at exit.
For a failed command after publication, terminal output includes the exit
status or signal and recovery guidance. The v1 error report omits those
details and the command arguments.

The upstream interoperability runner copies the existing end-to-end tests
to a temporary directory. Ordinary CLI calls run the native executable.
The command helper calls the same Rust handler through Cargo's test
binary, returning structured results before the CLI chooses an exit code.
This preserves write semantics without passing `--json`. Shared interruption
scenarios also use the test binary. The regular binary has no fault
injection hooks. Tests that inspect Node's temporary hard links or intercept
its own filesystem or HTTP calls use the npm writer. Each retry selects its
writer independently. The runner reports separate process counts and never
falls back to Node after a Rust failure. The JS SDK and tests of internal
TypeScript functions still run in TypeScript.

Help, completions and starter templates are checked-in data. After changing
their TypeScript sources run `node --import tsx native/sync-assets.mjs --write`
and review the generated changes. See [performance and complexity](PERFORMANCE.md)
for workload definitions, measurements and algorithmic costs.
