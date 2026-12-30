# Regpick migration report

In `0.100.0` the native CLI and JavaScript SDK use one Rust engine.
The previous npm release `0.99.1` supplies the TypeScript reference
for compatibility tests. The measurements below record the indicated
pre-release revisions. The [upgrade guide](MIGRATION.md#upgrade-from-0991)
covers changes for existing users.

[Migration log](MIGRATION.md) · [Rust guide](native/README.md) ·
[Development checks](website/DEVELOPMENT.md) · [Release procedure](.github/release/README.md)

## Architecture

```text
standalone executable    npm CLI                  JavaScript / TypeScript SDK
         │                  │                               │
         │              verified launcher              verified v1 pipes
         └──────────────────┴──────────────┬────────────────┘
                                           ▼
                                 regpick-cli (regpick)
                               terminal, signals, protocol
                                           │
Rust callers ────────────────────────────► regpick-core
                                           │    │
                                           │    └──► regpick-merge
                                           │                │
                                           └────────┬───────┘
                                                    ▼
                                              regpick-policy
                                          executable Verus rules
```

The arrows show calls and crate dependencies. The CLI can also supply an
optional `ExtensionHost` to the core. That host runs trusted JS configuration,
plugins and the project's compiler in a separate Node process. JSON projects
using local registries can be inspected, planned and changed with the native
executable alone. Git and dependency installation need their own tools.

- [`regpick-core`](native/src/lib.rs) owns registry and shadcn interpretation,
  dependency closure, project state, planning, conflict decisions, approvals,
  originals, transactions, recovery and review. A Rust caller can use
  `Project` with no terminal, Node host or argument parser. Plans, questions,
  selections, references, consent and receipts are Rust types. Command views
  and query reports use the versioned JSON contract.
- [`regpick-cli`](native/cli/src/main.rs) owns dispatch, terminal rendering,
  `cliclack` prompts, interrupts and the four [machine entry points](native/cli/src/sdk).
  The core provides a synchronous API and an optional interaction interface.
  A lazy current-thread Tokio runtime drives network and child I/O. A file
  fetch window holds at most eight pending or completed requests. The planner
  consumes them in input order. A blocking caller can scope a cancellation
  token to an operation. Async hosts should use a blocking worker.
- [`regpick-merge`](native/merge/src/lib.rs) interns lines, limits search
  work and renders optional patches. [`regpick-policy`](native/policy/src/lib.rs)
  supplies rules compiled into the shipping binary. The merge crate and the
  core both call these functions directly.
- A [versioned subprocess](MIGRATION.md#sdk-boundary-decision) reuses the
  native executable, can isolate process failures, and accepts cancellation
  via EOF. It costs process startup and JSON copies. Synchronous review
  calls block the JS thread. There is no N-API addon or second protocol
  crate to publish. The extension host is a separate capability.

## Cutover and remaining JavaScript

The [cutover](https://github.com/akariworks-dev/regpick/commit/6d5aae5afbdd816ebb719f42c1b8df2bc57b0846)
removed the TypeScript domain, command handlers, filesystem writer, planning,
merge, transaction and recovery implementations. It removed the engine
switch, the parallel SDK build and implementation-specific mocks. The
root dropped seven direct development dependencies, including Clack, Babel's
parser and types, PostCSS, `ansi-regex`, `defu` and `nano-spawn`. Other build tools
still depend on some of them. The [source graph test](src/__tests__/architecture.test.ts)
checks which native channel each adapter uses and excludes the old package
and its aliases from the checkout lockfile. The [external 0.99.1 reference](verification/legacy)
has a separate lockfile, no installed bin links and no production import.
`npm run check` works without that installation. Only the journal and
removal suites in Vitest require the previous writer. The package checks
can also prepare it independently for interrupted upgrades. Only comparison
tests load the previous SDK.

The [installed-package test](scripts/test-engine.mjs) obtains a real
approval and then removes, mismatches or damages the native package.
The CLI, SDK reader and writer, release evaluator and plugin test all
refuse to proceed. The project remains unchanged and the plugin callback
never runs. The same approval applies after the native package is restored.
Configuration declarations and `regpick/result` still work independently.

JavaScript retains the npm launcher, public TypeScript declarations, capture
of caller-owned values, JSON and protocol validation, JS module loading,
plugin callbacks, the compiler overlay and test and release tooling.
`jiti` loads project modules and `semver` checks Node's version in the
launcher. These are the only direct runtime dependencies besides the
platform packages. The adapters bundle Effect and `jsonc-parser`. Bundled
libraries and the native dependency tree have separate notices.

The shared [contract modules](src/contract) validate UTF-8, JSON keys
and digest syntax. Rust decides which changes to authorize, apply or
recover. Executable configuration is arbitrary user code and has the
invoking user's operating system privileges.

## Where the lines went

The [implementation snapshot](https://github.com/akariworks-dev/regpick/compare/eac575e459ee54d2b7532c31f32c245ad11b314c...1e3668947ce16cba3cd9908cfa020987818edda9)
has 59,544 insertions and 31,170 deletions across 709 files. Switching
languages makes most of a replaced file show up on both sides of the diff.
The net increase is 28,374 lines. About 40.8% of that increase is in the
production source trees.

| Area | Net lines |
| --- | ---: |
| Rust engine, CLI, merge and executable policy, less the reduction in production TS | +11,585 |
| Tests, integration drivers and verification outside the policy tree | +5,771 |
| Policy specifications, proofs, comments and layout | +3,572 |
| Cargo and npm lockfiles | +2,946 |
| Help, starter and completion assets and license notices | +1,991 |
| Build scripts, CI, development tools and Cargo manifests | +1,265 |
| Documentation | +1,244 |

The old `src` tree contained 22,336 production TS lines. The snapshot
has approximately 29,649 Rust lines and 4,272 TS lines. The combined
33,921 is about 51.9% larger. This includes the standalone executable, process
adapters, public declarations, checked protocols and recovery logic.
Language verbosity cannot be isolated from the added behavior.

All 45 non-test modules in `src` are reachable from the bindings, launcher
or integration helpers, including type-only and lazy imports. Of the 4,272
lines, 1,076 declare SDK types (514 generated), 741 validate wire formats,
740 adapt client requests and replies, and 637 integrate the TypeScript
compiler. The remaining 1,078 cover public entries, platform selection,
module loading, the extension host and test helpers for plugin authors.
`npm run audit:foundations` reports the inventory.

Counts use `git diff --numstat eac575e 1e36689` with rename detection.
The table reclassifies the 32 lines of the [schema generator](scripts/result-schema.ts)
from the old CLI to build tooling. Lockfiles include the isolated npm
reference. Test drivers include the registry fixture, package and website
tests and the release checks against simulated registries. The source
estimate excludes test directories, drivers and inline Rust test items.
It includes ordinary comments and blank lines. The Verus `line_count`
tool classified 1,202 executable lines, 1,552 specification
lines and 1,341 proof lines in `native/policy/src`. Its handling of
`let ... else` is incomplete, so the split within the policy is approximate.

From that snapshot to the [measured worker update](https://github.com/akariworks-dev/regpick/compare/1e36689...52d912f)
the net increase was another 940 lines. Benchmark tools and data account
for 472, documentation for 370 and tests for 53, including 30 lines in
the Rust SDK test module. The production increase was 41 lines of Rust
and four lines of TypeScript. The binding inventory at `52d912f` has
4,276 lines in 45 modules, with no unreachable module or unused candidate.
The subsequent results tables and observations are outside that count.

| Earlier dependency | Current implementation |
| --- | --- |
| `@clack/prompts` | [cliclack](native/cli/src/prompt.rs) handles input and selection. The prompt adapter occupies 134 lines compared with 187 in the previous prompt directory. |
| Babel parser and types | [Oxc](native/src/imports/syntax.rs) parses JS and TS. Regpick checks import targets and proposes JSX edits. |
| PostCSS and the npm JSONC parser | [cssparser](native/src/documents/css.rs) and the `jsonc-parser` crate handle syntax. The engine owns document edits and ownership checks. |
| `nano-spawn` | Tokio drives child I/O. Regpick handles cancellation, diagnostics and the installation receipt. |
| `diff` | The [165-line Myers implementation](native/merge/src/myers.rs) preserves tie breaking for display, limits work and avoids storing a quadratic trace. The merge crate contains 594 production lines in total. |
| npm `semver` | [nodejs-semver and range intersection](native/src/packages/ranges.rs) preserve npm prerelease rules and deterministic branch order. The range module grew from 70 to 331 lines. The JS runtime still uses `semver`. |

A [small defaults function](native/src/config/mod.rs) replaces `defu` for
configuration precedence. Regpick implements only the behavior it needs
from these packages. For instance, the 165 lines handle alignment for
display. The [verified policy](native/policy/src/extreme.rs) handles
ambiguity when merging.

The [OpenCode CLI](https://github.com/anomalyco/opencode/tree/bcbf7e735e99d0f4d0736d651742da4e5c8e36d8/packages/cli-rs/crates/cli/src/prompt)
implements blocking prompts in a private module of its Rust binary.
Its [workspace](https://github.com/anomalyco/opencode/blob/bcbf7e735e99d0f4d0736d651742da4e5c8e36d8/packages/cli-rs/Cargo.toml)
uses OpenTUI for the full-screen interface. Regpick needs a small set of
questions, handled by [`cliclack`](https://docs.rs/cliclack/0.5.8/cliclack/).
The adapter owns cancellation and terminal-safe labels.

## Contracts and data safety

The CLI supports help, status, doctor, list, validate, conflicts, add,
update, track, remove, cache, review, init, config, registry, create,
completion, pack and demo. The [CLI guide](website/CLI.md) documents
outputs and exit behavior. The public exports include `regpick`,
`regpick/write`, `regpick/plugin`, `regpick/review`, `regpick/result` and
the existing schema and metadata subpaths. `createRegpick`, `openProject`,
`openWriter`, planning, conflict review, resolution and application retain
their JS entry points. All 25 JavaScript export names remain available
across five import paths. The [API snapshot](scripts/public-api.json)
contains 69 type exports, down from 71. Nine names were removed and
seven added. The [migration table](MIGRATION.md#update-project-script-types)
maps the removed names to their replacements.
`ProjectPlan<K>` now ties each state and view to its
operation. `ProjectSelection` represents one choice or a group and
`ProjectDecision` records one ordered answer. A draft can ask about files
or shared members in a given round. Candidate checks use the same registry
selection as live updates. An empty project fails a candidate check in
both interfaces. The machine-readable `no_components` error detail preserves
`untracked` in the review summary. The [upgrade notes](MIGRATION.md#check-an-unpublished-registry)
describe how to handle the response. All 13 synchronous review functions call Rust.
`evaluateRelease`, `reviewTable` and `evaluateReadiness` now accept a named
policy object. [Upgrade the collector](MIGRATION.md#upgrade-from-0991)
before switching producers. Doctor evidence remains mandatory.
[File questions and v1 results](MIGRATION.md#handle-merge-conflicts)
share a closed set of merge issues. The 0.99.1 reader rejects both the new
`too_complex` code and the new error detail. Upgrade readers before producers.

The Rust API has intentional pre-1.0 changes. In the
[embedding guide](native/README.md#embedding-the-engine), `Network` replaces
the offline boolean. `Project::plan` takes any of the four declarative
operations directly. `UpdatePreview` keeps candidate and compiler options
on the read path. `UpdateSource::Candidate` pairs an installed registry
with its proposed replacement. Both SDK query tags decode to this same
Rust value when given a candidate. `Project::apply` takes a reference and
a named `WriteConsent`.
`ProjectDraft` stores one `DraftQuestions` enum. A Rust host handles
files or shared document members in each round. The serializer preserves
the v1 wire fields and the draft ID still covers the active members.
The wire envelope belongs to the CLI. Rust hosts match `error::ErrorCode`
and use `ReviewDecision` to cancel an interactive proposal explicitly.
Release collectors supply a roster of `ReviewProject` values and a typed
`ReleasePolicy` or `ReadinessPolicy` with an optional `RevisionApproval`. The
returned reports have checked Markdown methods. The renderer rechecks
decisions, totals, profile-scoped differences and retained revisions.
It can only bound the number of matching shared revisions after redaction.
Consistency does not identify the producer of a report.

Two cases from the [API audit](MIGRATION.md#api-review-after-the-cutover)
illustrate these boundaries. A Rust host could call the former `init` or
`pack` handler directly with preview enabled and still write a file. The
CLI already rejected these flags. The [command adapter](native/src/commands.rs)
now rejects incompatible requests before acquiring a project lock or
attempting recovery. In a separate test, changing the totals of an
incomplete readiness report made it appear ready for review. Both the
SDK and Rust renderer now reject that report.

Standalone Rust inputs use the same named fields as SDK requests. The
[public contract test](native/tests/public_core.rs) reproduces a Serde
default that treated `[]` as a request to update all components. Use `{}`
for a standalone `Update` or `{"kind":"update"}` for a tagged `Operation`.
The [record decoder](native/src/json/record.rs) forwards fields directly
to Serde and preserves duplicate-key detection. An external Cargo project
passed 34 tests without the CLI, including the candidate example from the
embedding guide. It checked 16 malformed records as text and JSON values,
5,000 combinations of revision evidence across four projects and 1,536
sets of preview options through the direct decoder and both SDK tags.
Serialization preserved all 3,005 combinations of optional fields tested
on the four operations, including explicit false values. All 23,666
substitutions of an explicit null were rejected. In a separate negative
compilation check, Rust rejected a candidate without a registry, the
former `Query::Candidate` and a candidate in a writable `Update`.

Project roots must be representable as UTF-8 both as supplied and after
resolving links. The engine returns `ValidationError` on an invalid name.
Replacing malformed input with U+FFFD could select another directory.
A literal U+FFFD in a valid project name remains usable.
SDK constructors check the physical directory bytes and throw `TypeError`
for an invalid path encoding. The npm launcher refuses arguments containing
U+FFFD because Node may have substituted it for invalid bytes. Use the
native CLI or SDK when supplying that character intentionally. Omit `cwd`
in the SDK to preserve the inherited working directory. Callers must
provide lossless strings for explicit paths.

1. The private v1 envelope and public `schemaVersion: 1` are independent.
   The SDK snapshots project inputs. It reports a generic `ValidationError`
   if a getter throws or the data cannot be cloned. The worker receives
   project data on stdin. Both stored Rust references and the SDK writer
   require named decisions with literal choices. A positional array cannot
   authorize a write or substitute for a reviewed answer. The SDK rejects
   malformed UTF-8, duplicate keys, wrong versions, mismatched command views, invalid
   references, altered replay requests and contradictory receipts. A receipt
   with a plan ID must match the submitted ID. Each synchronous method
   also has a [review](src/contract/review.ts) or [plugin](src/contract/plugin.ts)
   result schema. The SDK never parses terminal text.
   The CLI result schema and generated public result types share one source.
   Config and registry schemas are checked against the Rust implementation.
2. `Project::plan` returns a preview or a draft. The caller resumes a draft
   with explicit IDs and choices. The [file and document questions](native/src/questions.rs)
   carry typed fields. `Project::conflicts` returns a typed `ConflictReview`
   that can provide the same resumable draft. Unverified package specs
   remain separate from conflicts. Shared document questions omit private
   values. A ready reference contains `version`, `request`, `answers` and `planId`.
   Retain all four. An ID alone cannot reconstruct a manual decision.
   After an owner is skipped, a document question can return with the same
   ID. Preserve both answers in order. Collecting answers in a map keyed
   by ID would lose part of the approval history.
3. The [reviewed writer](native/src/plan/project/writer.rs) acquires the
   project lock, refuses pending journals, rebuilds the operation and checks
   the complete digest and independent project and package permissions.
   A stale plan cannot apply. A known mismatch calls for a new preview.
   Unattended CLI use of `--expect-plan` still requires write approval.
   A plan ID establishes equality under the digest assumption. It grants
   no permission.
4. The [transaction layer](native/src/transaction) checks target identities,
   journal and lockfile revisions and backups around publication. Recovery
   distinguishes a pre-commit interruption from an already published
   lockfile. A third file version stops the conflicting restore. An interrupted
   package manager can leave committed files and a `packages_failed` receipt.
   A retry with a pending journal yields `recovery_required`. Inspect the
   state after losing a worker or its final response. Do not retry blindly.
5. The migration keeps lockfile v5, `.regpick`, portable and private
   originals, supported journals, configuration, registries and review
   artifacts. No destructive format upgrade runs. Bidirectional tests cover
   0.99.1 and this candidate in CI. A separate local check covered four
   earlier v5 releases too. Older unsupported formats remain refusals.
   Finish a real interrupted operation with the originating version when
   possible. Preserve damaged journals and backups for inspection.

## Determinism and cost

Each merge input permits 1 MiB and 20,000 lines. Each side permits 2,048
insertions and deletions combined. Size and edit refusals use `too_large`
and `too_complex` respectively. These codes enter the approval digest.
Reclassified conflicts require fresh decisions. The two sides share
16,777,216 frontier-cell and recursive
input units. Budget exhaustion or a cooperative 30-second emergency stop
aborts the analysis without an approvable plan. Display diffs have a
separate budget. The clock cannot turn an incomplete search into a
reviewable conflict.

Reachable dependency traversal takes O(V + E) time and O(V) additional
space. Sorting K decisions uses O(K log K) time and O(K) pointers. For N
and M lines and insertion/deletion distance D, the bounded line search
uses O((N + M)(D + 1)) comparisons and O(N + M) auxiliary space. Storage
of the proposal itself, JSON transport, compiler programs and filesystem
backups have separate costs. [The detailed analysis](native/PERFORMANCE.md)
also covers import grouping, transaction guards and fallback rehashing.

## Verification and trust boundaries

### What Verus covers

The direct check with Verus `0.2026.12.27.fb52791` and `--no-cheating`
reported 225 verified and zero errors. Cargo Verus checked the pinned
`vstd` sources separately (2,408 verified, zero errors). The project count
excludes these library checks. CI verifies the executable policy with
the pinned archive.
The flag rejects assumptions, admissions and external bodies in the project
proofs. The meaningful guarantees are the individual contracts.

| Production rule | Scope of the guarantee |
| --- | --- |
| [Files](native/policy/src/files.rs), [answers](native/policy/src/choices.rs) and [shared members](native/policy/src/members.rs) | Classification from observed hashes, preservation or replacement under a selected choice, and which JSON or CSS changes require a decision. |
| [Tracking](native/policy/src/tracking.rs) | A new record requires evidence for every file. Git selection requires the requested blob. A blocking component prevents the entire batch from recording changes, regardless of later evidence. |
| [Selection](native/policy/src/scope.rs) | Feasible requests retain their dependency closure. Skipped components cannot be silently reintroduced. The input graph must describe the proposal. |
| [Text alignment](native/policy/src/extreme.rs) and [three-way composition](native/policy/src/three_way.rs) | Exact bounded distance on completion, extremal longest alignments, certain versus ambiguous matches, script reconstruction and agreement of the considered alternatives. Unchanged-side identities hold on line IDs. |
| [Review and application](native/policy/src/review.rs) | Equality of observed and expected digests, write permissions, explicit package authorization and refusal when no current plan exists. |
| [Recovery](native/policy/src/transaction/crash.rs) | For every finite prefix admitted by the model, completing recovery converges to the appropriate side of the lockfile commit point and is repeatable. A later unrecognized edit cannot be overwritten by rollback. |
| [Paths](native/policy/src/paths.rs), [cache](native/policy/src/http.rs) and [readiness](native/policy/src/readiness.rs) | Decisions over supplied path evidence, parsed cache facts and approval evidence. Offline policy cannot request a fetch. |

See the [proof boundaries](native/README.md#verify-the-executable-policy).
The trusted inputs include correct line interning, byte encoding, observed
hashes, graph construction, path identities and parsed metadata. The
proofs assume Verus, its libraries and solver, and Rust compilation work as
specified. They do not prove the hash function, the semantic intent of a
merge, the JavaScript compiler or plugins, or filesystem and network I/O.
The convergence theorem assumes distinct indexed files, intact backups,
atomic publication and no intervening outside writes. Refusal after an
outside edit is a separate property. An unrelated editor can still race
a final filesystem operation. External destinations require manual recovery.
Tests exercise real interruptions. Power-loss and storage failures can exceed this coverage.

### What the tests cover

A clean Linux x64 checkout of [`1e36689`](https://github.com/akariworks-dev/regpick/commit/1e3668947ce16cba3cd9908cfa020987818edda9)
passed the daily checks, all five `test:dx` scenarios and the full release
suite. Rebuilding the schemas and types left the checkout clean. The [test plan](MIGRATION.md#test-ownership-and-release-evidence)
splits ownership by layer. The 774 cases in the last transitional suite
overlap with the checks below. Counts across suites are not additive.

| Check | Evidence on Linux x64 |
| --- | --- |
| Cargo | 147 passed in the workspace with npm recovery enabled. These include the Rust example, a negative compilation test, core without a terminal, public embedding, fault injection, real locks, streaming and property tests. The two ignored libtest drivers run explicitly from the command tests and models. |
| Vitest | 885 passed across 57 files, including 206 fast checks. Both Bash and Zsh ran locally. Coverage includes public contracts, plugins, compiler integration and E2E behavior through the Rust entry points. |
| Process and terminal | The 87 CLI tests, 31 SDK and staging tests, and 24 pseudo-terminal tests passed. Real subprocesses, exit codes, cancellation and redirected streams are exercised. |
| [Bounded models](verification/models) | 24 models, 2,090 states and 294 action variants. All 165 negative controls were caught. Overlay and program coverage also ran with TypeScript 7.0.2. These are finite explorations with [Rust and process replay](verification/probes). |
| Installation | Local, global and npx installs with scripts disabled, a standalone executable with empty PATH, and deliberate missing, corrupt and mismatched native artifacts. Project integration covered npm, pnpm, Yarn and Bun. |
| Compatibility | The declaration and schema checks passed against 0.96.12, 0.97.0, 0.98.0, 0.99.0 and 0.99.1. A separate local run passed all 20 v5 project round trips across these releases, both directions and both original storage modes. The same five versions passed 60 interrupted writes with recovery in the other CLI and a second run to check idempotence. All 30 CLI and SDK review comparisons passed. Another 10 cases exercised repeated document decisions in both directions. |
| Release and guides | Eight offline release tests and six package reporting fixtures. Installed starter projects, examples and the Git tracking walkthrough with shadcn 4.24.1. Chromium checked three isolated projects with historical and synthetic updates. The separate pilot exposed a lost accessible name despite a passing compile, and checked a repair. |

The [measured worker update](https://github.com/akariworks-dev/regpick/commit/52d912fa2000355f0e86f57a63020e31c575450f)
passed the daily, CLI walkthrough and full release checks again in a clean
Linux x64 clone. The new totals are **148 Cargo tests** in the workspace
and **886 Vitest tests** across 57 files. The added cases cover stream
boundaries and label substitution. The 87 CLI, 31 SDK and 24 terminal
tests also passed. [Rust and Verus](https://github.com/akariworks-dev/regpick/actions/runs/52636172742)
confirmed 225 verified project obligations, zero errors and the same
24 bounded models. These counts describe overlapping checks.

The [Linux x64 CI packages](https://github.com/akariworks-dev/regpick/actions/runs/52636172700)
from this revision passed the 30 review comparisons and 20 v5 round trips
against all five pinned archives. Both directions and both storage modes
were exercised. All nine attempts to replace a project, owner or profile
via a JSON hook failed before the hook ran. These tests cover the data
formats and the named-policy adapter. The older SDK call signatures remain
deliberately unsupported.

A strict TypeScript consumer compiled both [migration examples](MIGRATION.md#upgrade-from-0991)
against installed declarations on TypeScript 6.0.3 and 7.0.2. The check
enabled `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess`.
It also confirmed that passing a candidate as a write reference, omitting
write consent and using the old review calls are type errors.

Reproduce the daily path with `npm ci` and `npm run check`. The [full
suite](scripts/check.mjs) uses `npm run check:release` with the tools in
the [development guide](website/DEVELOPMENT.md). Run both after changing
the boundary. The release suite checks only the host on which it runs.

Six plugin tests start several processes. They now use the 15-second
integration timeout because the five-second default could start teardown
while a worker still used the project. The assertions and production limits
are unchanged.

In a local run at reduced scheduling priority alongside another build,
two package-manager scenarios hit Vitest's default five-second timeout.
The two files passed all 55 tests in a separate run. The complete release
suite then passed with the original timeouts and assertions.

The [cross-version checks](MIGRATION.md#verification-of-the-native-api) ran outside the
normal CI matrix for four earlier releases. The interrupted writes used
a local registry, one replacement, one new file and a v5 lockfile.
They do not establish compatibility with arbitrary damaged journals
or all historical versions.

An in-place npm test also replaced each of the five historical packages
with the private Linux x64 build in a project and in its parent. In all
ten cases, the installed files exactly matched the new universal tarball
before and after `npm ci`. Updating `package.json` made the previous
approval stale. Changing only that file back in a test copy restored the
old preview. After a fresh review the merge retained a local edit and
the registry change. Reinstalling the older CLI and SDK allowed them to
resume the new draft, read the portable originals and keep the v5 state.

A separate Git exercise used 0.99.1 and the Linux preview in both
directions. In a fresh clone with its own cache, both CLIs verified the
committed lockfile and original with `doctor --bases`. They agreed on the
merge plan and one applied the other's approval. After committing that
result and cloning again, both CLIs reported `up_to_date`. The file
retained both edits and the working tree stayed clean.

Two more local upgrades from 0.99.1 used `regpick.config.ts` with a file
transform on TypeScript 6.0.3 and 7.0.2. The CLI and SDK agreed
on the successful preview and the diagnostic for an invalid edit (TS2322).
The failed typecheck returned no plan ID. Both previews left the source,
configuration, manifest and lockfiles unchanged. After the approved merge,
both project compilers passed and 0.99.1 detected no pending change.

A [separate replay](MIGRATION.md#evidence-by-stage) of the reported
nondeterministic merge case used 20,000 lines with 1,000 upstream edits
and one independent local edit. All 12 CLI and 12 SDK previews chose
`merge` with the same plan ID. Only the approved command changed the
target and lockfile. Its output preserved both sets of edits. Tests
also force work exhaustion and a simulated watchdog without relying on
processor speed.

The [document replay test](native/tests/sdk.mjs) caught an unstable
ordering of distinct answers to a reopened question. Both implementations
agreed on all 65 answers but produced different plan IDs. The writer
refused the older approval. A stable sort by ID preserves the relative
order of tied answers and restored interoperability. The original approval
applied without changing the skipped local value. Editing a superseded
answer still caused a stale result. This serialization rule is checked by
tests and lies outside the Verus proofs. If an earlier experimental Rust
build produced a different ID for a repeated question, generate and review
a new plan. The writer never accepts an alternate ID.

Notable regressions caught during migration include a published starter
left behind after directory sync failed, a historical shadcn config
selecting revoked registry access, a missing historical compiler preset
being taken from the working tree, and cancellation hiding a package
failure after files were committed. Regression tests also protect linked
staging paths, precise plan drift, refused restores, damaged originals,
truncated lockfiles and changes to a plugin target while a prompt is open.
Two filesystem tests reproduced permission changes being undone and edits
to staged bytes being published. The writer now checks the staged digest
and destination permissions. A modified staged lockfile blocks commit and
the project can recover from the intact journal. These are filesystem
tests, outside the formal model.

## Distribution

The checkout is private. [Staging](native/pack.mjs) produces one universal
npm package and one native package per OS, CPU and, on Linux, libc. The
root requests exact versions through `optionalDependencies`. npm users
need Node 24 or newer. No local Rust compiler, build script, runtime
download or PATH lookup is required. For an unpublished trial use both
archives from [`pack:preview`](native/README.md#install-or-test-a-build).
Its version includes the host OS, CPU and commit. The private manifest
requests only the native package built for that host. Installing a partial
public set before publication can leave a lockfile that npm 11.19 accepts
during install but rejects on `npm ci`. The [registry test](scripts/platform-registry.mjs)
uses all available tarballs. With a complete set it checks every locked
platform version and integrity field, verifies refusal without optional
dependencies, and reinstalls the engine from the unchanged lockfile.

| Target | Build and test evidence |
| --- | --- |
| Linux x64 and arm64 | Candidate package installation passed on both Ubuntu 22.04 hosts. Distribution builds check the glibc 2.35 ceiling. They require OpenSSL 3. |
| Windows x64 | Candidate installation and Rust filesystem tests passed with MSVC on a GitHub runner. |
| macOS x64 and arm64 | Installed packages and Rust filesystem tests passed on macOS 15 Intel and macOS 26 Apple Silicon. |

The [platform run](https://github.com/akariworks-dev/regpick/actions/runs/52597039066)
on `1e36689` used the same universal package on all five hosts. All six
archives passed aggregation. GitHub cancelled three Apple Silicon jobs
before a runner was available. A retry of that job on the same revision
completed the platform checks. A fresh Ubuntu 24.04 runner installed from
the combined set on Node 24.0.0 and verified `npm ci` with and without
the native package using one unchanged lockfile. On both Node 24 and 26,
206 fast tests passed without an installed reference and 679 E2E cases
passed with the comparison writer available. [Rust and Verus](https://github.com/akariworks-dev/regpick/actions/runs/52597039201)
also passed. See [PR 85](https://github.com/akariworks-dev/regpick/pull/85)
for checks on the latest revision.

The launcher checks the package version, protocol, OS, CPU, libc and
executable digest. Both the launcher and release gate compare the machine
type in the ELF, Mach-O or PE header with the advertised target. A matching
checksum alone cannot detect an x64 executable labelled as ARM64. Authenticity
still depends on the package source and npm integrity. An attacker able to
rewrite both metadata and executable is outside that protection. Each
native package includes its project license, third-party notices and
links to the versioned crate sources. For the six archives from `1e36689`,
a local check matched the notices to each target's external Cargo packages.
Each Linux target had 252 entries, each macOS target 250 and Windows 246.
All 274 distinct cached source archives matched their SHA-256 values in
`Cargo.lock`, including `cssparser`, `cssparser-macros` and `dtoa-short`
(MPL 2.0). The universal package contained the four JS and shadcn notices.

The [artifact gate](.github/release/artifacts.mjs) checks all six archives,
executable modes, notices, digests and manifests before aggregation.
The [packer](native/archives.mjs) follows the emitted JavaScript and
declaration imports from the public exports and three internal entry
points. It refuses missing or unused modules, including leftovers from
another build. The check visits each module once and uses space for the
file names, the current module and its imports.

The [manual release workflow](.github/workflows/release.yml) defaults to
a read-only preflight. It requires the current main push, both successful
workflow runs and the tested package set. A separate authorized promotion
checks conflicts first, publishes and verifies native packages before the
universal package and checks a clean install. Publication is not atomic
across six npm names. A retry must reuse matching artifacts. The
[offline tests](.github/release/check-promote.mjs) simulate delayed
availability, conflicts and interrupted uploads.

## Published release and limits

[Regpick 0.100.0 on npm](https://www.npmjs.com/package/regpick/v/0.100.0)
and the [GitHub release](https://github.com/akariworks-dev/regpick/releases/tag/v0.100.0)
use the same six archives from [`33ad0bf`](https://github.com/akariworks-dev/regpick/commit/33ad0bfc11a85b3cf91261561b620f7346074db5).

- [Project checks](https://github.com/akariworks-dev/regpick/actions/runs/52749916812)
  tested the packages on all five platforms. [Rust and Verus](https://github.com/akariworks-dev/regpick/actions/runs/52749916786)
  checked the workspace and the compiled policy on the same commit.
- The [read-only preflight](https://github.com/akariworks-dev/regpick/actions/runs/52757167982)
  validated the release set. The [publication workflow](https://github.com/akariworks-dev/regpick/actions/runs/52761936274)
  resumed from verified downloads while npm processed new package names.
  It tested `regpick@latest` in a clean project and compared the GitHub
  archives and `SHA256SUMS` with the downloads and SHA-512 digests on npm.
- The [release checklist](.github/release/README.md) covers publisher
  access and recovery. The API remains pre-1.0. Validate upgrades on real
  projects before making a 1.0 stability commitment.

Linux musl, Windows ARM64 and other architectures are outside the five
requested targets. Each would need its own ABI, package, resolver entry
and installation and recovery tests. Local Linux builds may need newer
system libraries than the CI builds. Plugin sandboxing, whole-system
proofs, arbitrary external-editor exclusion and rollback of package manager
side effects are outside the guarantees. There is no AI session store, undo
service or MCP server. Automated clients use the same typed API, conflict
answers, explicit consent and recovery statuses as other callers.

## Final performance work

[The benchmark plan](native/PERFORMANCE.md#measurement-plan-after-migration)
runs separately after the single-engine cutover. The
[results](native/MEASUREMENTS.md) use the same verified release binary for
the CLI, npm launcher and SDK. The data includes the 0.99.1 comparison,
build times, the size of the native distribution, and
measurements of both successful operations and refusals. Each fixture
checks its output before comparing performance. Times on a shared Linux
host cannot establish latency on other platforms or predict the old
clock-dependent merge verdict.

The [paired follow-up](native/MEASUREMENTS.md#review-after-changing-the-worker)
compared three installed SDKs. On 10,000 projects, decoding the typed
roster and streaming the reply reduced the median for evaluation and
Markdown by 23.7% across the two Rust builds. The updated SDK still took
4.4 times as long as 0.99.1 for that operation. The synchronous boundary
remains a cost for consumers that need only in-memory review.
