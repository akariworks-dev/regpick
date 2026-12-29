# Regpick in Rust

Regpick has one Rust project engine. It serves the native terminal, the
npm launcher, CI and the public JavaScript SDK. The comparison suite
installs the former TypeScript engine (0.99.1) only under `verification/legacy`.
It checks v5 lockfiles, v1 CLI results, v4 review artifacts, approvals and
interrupted operations in both directions. This branch is a release candidate
for review. The npm registry still serves the TypeScript release. Use the
private snapshot below to test the Rust engine before publication.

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

## Install or test a build

```sh
npm ci
npm run pack:native -- --test
# From a clean Git revision, create a private snapshot with a prerelease ID.
npm run pack:preview
```

`pack:native` prints a pair of tarballs with SHA-256 files under
`target/native/<host>/<digest>/`. The universal package contains the launcher,
SDK, JS host, types, schemas and license notices. Its platform dependency
contains `bin/regpick` (`bin/regpick.exe` on Windows) and its own notices.
`pack:preview` stages a private pair under `dist-preview`. Its version names
the OS, CPU and commit. The JS package requests only the accompanying
native build. Neither command modifies release metadata.

For a reproducible local install use `pack:preview`. Pass **both** tarball
paths together to `npm install --ignore-scripts` in a fresh test project.
Keep both files in place for `npm ci`. The filenames for Linux
x64 are `regpick-VERSION.tgz` and
`artur-wojtowicz-regpick-linux-x64-gnu-VERSION.tgz`. Keep the matching
`.sha256` files. To replay the consumer suite, supply only the universal
archive to `npm run test:package -- --archive /absolute/path/to/regpick-VERSION.tgz`.
The harness checks the adjacent platform archive and uses a private loopback
registry to exercise npm's own selection with scripts disabled.
Both `--test` and `test:package` prepare the isolated comparison release
when the interrupted upgrade checks need it. Building or installing the
candidate alone requires no earlier version.

To try an upgrade, use a copy of the project and finish interrupted writes
with the original version first. Keep `regpick.lock.json`, `.regpick` and
the private originals. Install the two preview archives together. Check
that `npx --offline regpick --version` matches the preview, then run
`npx --offline regpick doctor --bases`. Installing Regpick can change
`package.json` in the project or a parent directory. If a saved approval
is stale, review a new preview before applying it.

The public manifest requests Linux x64 and arm64 with glibc, macOS x64 and
arm64 and Windows x64 through `optionalDependencies`. See the [target
table](../src/platform.ts). Until every native package is available, a
local install of the public pair can leave an incomplete npm lockfile.
The aggregate test serves all six reviewed packages to exercise `npm ci`.
Linux distribution builds target Ubuntu 22.04
(glibc 2.35 and OpenSSL 3). Local builds can require newer system libraries.
musl and Windows ARM64 would each need a separate native build, resolver
entry and installation and recovery tests on that target. Unsupported targets
or missing binaries fail with diagnostics. The launcher checks package name,
version, protocol, OS, CPU, libc, executable hash and the machine type in
the ELF, Mach-O or PE header. These checks detect
mismatches and damage. They rely on npm integrity and the package source
for authenticity. A local attacker who can replace the launcher or both
binary and metadata is outside this guarantee.

No runtime download, postinstall script, Cargo or compiler is required for
an installed package. `npx regpick` and the global npm command start the
small Node launcher. To run without Node, invoke the platform executable
directly. A direct release executable cannot evaluate JS configuration,
plugins or compiler checks. Use the npm entry point for those operations.
See [release verification and promotion](../.github/release/README.md).

Use UTF-8 paths. Node converts malformed argument bytes to U+FFFD before
launching JavaScript. The npm launcher rejects ambiguous arguments with
`ValidationError`. For a literal U+FFFD use the native CLI, the SDK or
run the command from the project directory without passing its name.
The SDK checks the directory bytes before decoding them. Its constructors
throw `TypeError` for a malformed project directory. Omit `cwd` to use
the current directory without first converting it to a JS string.

## Reproducible merge decisions

Each of the three texts is limited to 1 MiB and 20,000 lines. Each side
allows up to 2,048 insertions and deletions combined. Substitution costs
two. Exceeding a byte or line cap yields `too_large`. Exceeding the edit cap
yields `too_complex`. The same code appears in the CLI preview, the file
conflict report, the SDK question and the approval inputs. Upgrade
[strict v1 readers](../MIGRATION.md#handle-merge-conflicts) with the CLI.
Previously approved decisions whose diagnosis changes must be reviewed again.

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

### Embedding the engine

Choose `Network::Offline` or `Network::Online` when opening a project.
Pass a declarative request to `plan`. Use `Plan::new(request).with_diff()`
or `.with_explanation()` to request extra detail. These display settings
do not affect the approval ID. The [crate example](src/lib.rs) runs
against a temporary project as a doctest.

```rust
use regpick_core::{Add, Network, Project, ProjectPlan, WriteConsent};

let project = Project::open(root, Network::Offline)?;
let plan = project.plan(Add::new("ui.json", ["button"]))?;
if let ProjectPlan::Ready { reference, view, execution } = plan {
    // The host chooses how to present the proposal and obtain approval.
    if approve_project(&view, &execution) {
        let receipt = project.apply(reference, WriteConsent::ProjectOnly)?;
        report_receipt(receipt);
    }
}
```

`Track::new("ui.json", ["button"])` and `Remove::new(["button"])`
also require a selection. `Update::default()` selects the whole project.
For a subset, use `Update { components: Some(names), ..Update::default() }`.
An empty selection is an error. Optional settings preserve an explicit
`Some(false)` across replay. For candidate registries and typechecking use
the read-only `project.query(Query::Update(UpdatePreview { … }))`.
The default `UpdateSource::All` searches the installed registries. Choose
`UpdateSource::Registry(registry)` to restrict the search. For a local
candidate the registry and file path travel together.

```rust
use regpick_core::{Query, UpdatePreview, UpdateSource};

let preview = project.query(Query::Update(UpdatePreview {
    source: UpdateSource::Candidate {
        registry: "ui.json".into(),
        path: "next.json".into(),
    },
    ..Default::default()
}))?;
```

A successful candidate preview carries its digest and installed scope.
It never produces a plan ID. For any source set `typecheck` to
`Some(Typecheck::Default)` for the project tsconfig,
`Some(Typecheck::Project(file))` for a named file or `None` to skip it.
When checking a live update, only a complete successful compiler check
permits the requested preview to display a plan ID.

When loading JSON, deserialize a tagged `Operation` or the expected input
type. An empty object `{}` is a valid standalone `Update` for the whole
project. An array `[]` is invalid. All project requests use named fields,
even when read separately from the SDK envelope. An `Answer` is a string
such as `"local"`. Only `Project::apply` takes write consent.

Use `project.conflicts(request)` to inspect an add or update. For a
dynamic `Operation` use `ConflictRequest::try_from(operation)?`. Tracking
and removal have previews through `project.plan(request)`. The typed
`ConflictReview` exposes `counts()`, `conflicts()` and `unverified_packages()`.
Match `questions::ResourceConflict` on each resource. Use `review.draft`
to make the first choices when a draft is present.

A `ProjectPlan::NeedsDecision` contains a draft with stable IDs, available
choices and redacted CSS or JSON metadata. Match `&draft.questions` on
`questions::DraftQuestions::Files(files)` or `questions::DraftQuestions::Documents(members)`.
Borrow the questions so the draft can still be consumed by `resume`.
Use `Selection::single(id, choice)`
or `Selection::group(ids, choice)` and pass `draft.resume([selection])?` to
`project.plan`. Only a ready plan has a `ProjectReference`. Inspect the
returned `ProjectReceipt` before reporting success or retrying. Use
`WriteConsent::ProjectAndPackages` only after approval of the installation.

The [public API test](tests/public_core.rs) runs this sequence with a local
registry and no Node process. For trusted executable configuration supply
a host via `with_extensions`. Without one, the core rejects operations
that require JS. Interactive commands pass an optional `Interaction`
implementation. The planner validates its answers. The core has no
dependency on the terminal library or signal handlers.

Use the [command adapter](src/commands.rs) only when implementing command
interactions. Construct a `commands::Invocation` with a canonical
`project_root` and call `commands::run` for reports. Creation, settings and
review have separate result types. `commands::review` returns the complete
`ReadinessEvaluation`. The CLI handles `--format`, `--max-rows` and the
exit status for `--check`. The adapter rejects conflicting command and
writer intent before recovery. `Project` callers never need an invocation.

An [interactive host](src/interaction.rs) receives a borrowed proposal.
Use `ReviewContext::diff` to request a checked diff. A guided review returns
`ReviewDecision::Cancel`, `Apply` or `ApplyAndCacheOriginals`. A separate
`PackageChoice::Skip` skips the interactive installation after the project
was approved. A denied SDK installation permission blocks a required
installation and the entire reviewed write.

Match `error::ErrorCode` for structured failures. A planning error such as
`InstallError` can occur before any writes. A reviewed writer returns
`ProjectReceipt::PackagesFailed` when a package command fails after publication.
Consult that receipt before deciding how to recover.

For CI, pass `review::ReviewProject` values to `evaluate_release` with a
`ReleasePolicy`, or to `evaluate_readiness` with a
`ReadinessPolicy::new(candidate)`. Both policies accept an optional
`RevisionApproval`. Read the expected project names, profiles
and approval from a trusted source. Set `summary` to `Value::Null` for
a missing observation. Removing the project would change the roster.
Match `ReadinessDecision` and `ReadinessBlocker` on each returned row.
`ReleaseReport::markdown()` and `ReadinessEvaluation::markdown(limit)`
recheck the retained evidence and totals before rendering saved reports.
This consistency check cannot authenticate a producer. The optional
`NonZeroUsize` row limit changes only the display.

The summary functions accept versioned CLI JSON and return `UpdateSummary`
(v1), `ProjectSummary` (v2), `CandidateSummary` (v3) and `ReadinessSummary`
(v4). Serialize these values with Serde when exporting to a collector.
`summarize_provenance` produces an artifact with opaque plugin digests.
Keep `review_provenance` local because it can disclose paths and names.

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
   the lockfile. Before renaming a temporary file, the writer reads back
   its contents through the open handle, checks the digest and confirms
   that the name still refers to the same file. A permissions change to
   the destination during staging stops replacement. Package commands
   run last. `track` can save originals and metadata without rewriting
   tracked sources or installing packages.
5. Recovery checks the entire rollback set before changing a target and
   repeats checks during restoration. A later edit stops recovery. A
   completed lockfile with an interrupted install requires a package review.
   External files require opt-in and manual recovery. Keep the journal and
   backups when a check fails. For real projects finish pending operations
   with the version that started them.

## SDK and extension boundaries

The SDK chooses a versioned child process over N-API. It can reuse the CLI
artifact, isolate process failures and preserve cancellation and JS callbacks
without a second native addon. Each call pays startup and JSON serialization
costs. See the [decision record](../MIGRATION.md#sdk-boundary-decision).

The npm launcher supplies its absolute package root and Node executable
before dispatch. The Rust worker validates the matching host and never
searches the project for an executable. The private SDK protocol uses v1
envelopes on stdin and stdout. It has four separate entry points.

| Channel | Operation | Authority |
| --- | --- | --- |
| `--regpick-project-read-v1` | `query`, `conflicts`, `plan` and resuming a draft | No project writer |
| `--regpick-project-write-v1` | `apply` with a reference and consent | One recomputed operation |
| `--regpick-review-v1` | Summaries, comparisons, checks and formatting | Data only |
| `--regpick-plugin-v1` | Test fixture and callback result checks | Data only |

The project client takes a snapshot of the caller's data before dispatch.
A throwing getter or an uncloneable input returns `ValidationError` without
including the exception or function source. The worker does not start for
that request. Executing a getter can still run code in the calling process.

A project request carries `version`, `cwd`, `offline` and `request` as one
line. The SDK keeps the pipe open and closes it to signal cancellation.
A data-only call carries `version` and `request` and ends at EOF. Review
rosters decode directly into named records. The adapter checks label types
before JSON serialization so a hook cannot substitute a name. An invalid
observation still keeps its project in the report. Replies have a version
and exactly one of `value` and `error`. Public APIs keep their
own result shapes. The adapter rejects malformed UTF-8, duplicate keys,
wrong versions and receipts for a different plan. Query and plan views
must match their command and the public CLI result schema. A returned
replay request must match the complete operation, including the registry,
selection and flags. The SDK also validates references, question IDs,
document and file answers, package execution data and conflict report
shapes. The data channels select an output schema for each method. A
successful envelope alone cannot establish that the value is a report
or a list of claims. The SDK waits for the worker to exit. It never
interprets terminal prose or retries a write.

A `ProjectReference` contains `version`, `request`, `answers` and `planId`.
Preserve the complete object after resolving a draft. The ID alone cannot
recreate manual choices. `WriteConsent` explicitly authorizes project writes
and allows or denies dependency installation separately. No partial project
write is authorized by a refusal of required package access. A stale input
requires a new preview. A pending journal produces `recovery_required`.
The bridge checks the operation, ordered replay answers, offline mode and
package permission against worker replies. A group that keeps local files
may cause later questions in that group to become inactive. Rust determines
which questions are active and rechecks every decision before writing.
After publication, a failed or cancelled package command can return
`packages_failed` with the original ID. Inspect the files, package state
and journal before retrying. Loss of the process or its final response can
leave the outcome unknown. Check the project before any repeat operation.

Executable modules run in a separate JS host using `dist/nativeHost.mjs`
and private JSON Lines. The supplied HTTP callback uses Rust's cache policy.
The project compiler checks an overlay. This host has no command to apply
a plan. A plugin still runs with the invoking user's OS privileges and can
use its own network or filesystem APIs. Trust the project before loading it.

## Verify the executable policy

Install [Verus 0.2026.12.27.fb52791](https://github.com/verus-lang/verus/releases/tag/release/0.2026.12.27.fb52791)
on PATH with Rust 1.100.1. The Linux CI workflow pins the download checksum.
The regular Cargo build needs no Verus executable.

```sh
verus --no-cheating --crate-type=lib --edition=2024 native/policy/src/lib.rs
cargo verus verify --locked -p regpick-policy --target-dir target/verus
```

CI and `npm run check:release` use the first command. It uses the release's
precompiled standard library and rejects `assume`, `admit`, `external_body`,
`assume_specification` and options that skip checks. The second command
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

The same production functions check that a reviewed write needs a current
digest and all required permissions, that local and registry answers have
distinct effects and that consuming a work budget cannot revive an exhausted
search. The three-way decision also has identity cases when either side is
unchanged. Approval and readiness checks consume parsed facts supplied by
the core. The byte encoding of a reference and its digest are covered by
compatibility tests.

The proofs start from supplied evidence and line IDs. They do not establish
the correctness of SHA-256, path resolution, parsers, patch rendering, I/O,
the compiler, plugin code or the operating system. Integration tests exercise
these boundaries. In particular filesystem checks cannot make arbitrary
outside writers participate in a project lock.

## Check compatibility

Run `npm run check` for everyday edits and `npm run check:release` for the
host suite. See the [development guide](../website/DEVELOPMENT.md) for
prerequisites. To exercise individual boundaries after `npm ci`, use

```sh
npm run test:reference
npm run build
cargo test --locked --workspace
node --test native/tests/parity.mjs
node --test native/tests/sdk.mjs
python3 native/tests/terminal.py -v
REGPICK_TEST_NPM_RECOVERY=1 cargo test --locked --bin regpick recovery_cli
npm run verify:formal
```

Rust tests drive a library caller, real file operations, fault injection,
different publication boundaries and interrupted children. The test binary
provides a structured command driver for Vitest and a second driver for
bounded policy probes. Production workers contain neither test driver.
The POSIX terminal suite uses a real pseudo-terminal. The JS suites exercise
public subpaths, declarations, configuration, callbacks and migrations.
Parity checks compare status, JSON, plan IDs and observed changes with the
pinned npm release. Tests of legacy interruption use the historical process
and separate disposable projects. Both versions consume each other's data.

The [verification suite](../verification/) checks bounded interleavings
against executable policy and observed project behavior. Passing all model
states does not prove arbitrary schedules. Installed tests include local,
nested, global and npx installs, a standalone executable, manager failures,
migration and clean recovery. GitHub Actions also checks the actual tarballs
on every supported OS and architecture.

Help, completions and starter templates are checked-in data under
[assets](assets/). Update those files directly and rerun their contract and
consumer tests. See [performance and complexity](PERFORMANCE.md) for cost
bounds and [measurements](MEASUREMENTS.md) for the installed CLI and SDK.
