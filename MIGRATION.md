# One engine before 1.0

This log records the migration to the shared Rust engine in `0.100.0`.
The [final report](MIGRATION_REPORT.md) covers the architecture, trust
boundaries and [release evidence](MIGRATION_REPORT.md#published-release-and-limits).
The API remains pre-1.0.

## Upgrade from 0.99.1

Keep the CLI, platform package, SDK and CI collector on the same build.
The [examples](examples/ci/README.md) use the new calls. The
[0.99.1 examples](https://github.com/akariworks-dev/regpick/tree/v0.99.1/examples/ci)
remain available for the previous TypeScript release.

1. Complete any interrupted write with the original version. Test on a
   copy and keep `regpick.lock.json` v5, `.regpick` and the saved originals.
2. Update strict [v1 readers](#handle-merge-conflicts) and
   [review scripts](#review-a-release) before switching the producers.
   Recompute reports from the saved summaries.
3. Run `npm install --save-dev --save-exact --include=optional regpick@0.100.0`
   on Node 24 or newer. For a local preview,
   [install both matching archives](native/README.md#install-or-test-a-build).
   Check `npx --offline regpick --version` and run
   `npx --offline regpick doctor --bases`.
4. Review `npx --offline regpick update --merge --check --json`. Pending
   updates also exit 1, so inspect the result. A changed `package.json`
   or merge diagnosis may invalidate a saved approval. Review the new
   plan before authorizing a write.

### Update project script types

`openProject` still returns a reader. Use `openWriter` with explicit
consent to apply a reviewed reference. Existing stored references keep
their v1 format. The type names in source code change as follows.

| Previous type | Current type |
| --- | --- |
| `AddPlan`, `UpdatePlan`, `TrackPlan`, `RemovePlan` | `ProjectPlan<"add">`, `ProjectPlan<"update">`, `ProjectPlan<"track">`, `ProjectPlan<"remove">` |
| `UpdateDraft` | `ProjectDraft<"update">` |
| `UpdateReference` | `ProjectReference<"update">` |
| `UpdateReceipt` from `regpick/write` | `ProjectReceipt` from `regpick/write` |
| `FileAnswer` | `ProjectDecision` for one recorded choice |
| `FileAnswerGroup` | `ProjectSelection` for an input with `id` or `ids` |

Prefer the inferred type from `await project.plan(request)`. For explicit
annotations, `ProjectRequest<K>` and `ProjectPlan<K>` use the same operation
name. The status now narrows the view, package execution and reference.
For example, a blocked tracking plan contains an `unverified` view and
a ready removal has no package commands.

```ts
import type { ProjectDraft, ProjectSelection } from "regpick"

function firstFile(draft: ProjectDraft): string | undefined {
  if (draft.documents) return undefined  // review the shared members instead
  return draft.questions[0].path
}

function keep(id: string): ProjectSelection {
  return { id, choice: "local" }
}
```

The draft has either file questions or shared document questions. Pass
selected IDs to `project.resolve`. Review each new round before continuing.
Keep every recorded decision in order when storing the resulting reference.

Rust callers now match `&draft.questions` on `DraftQuestions::Files` or
`DraftQuestions::Documents` from `regpick_core::questions`. The separate
`draft.documents` field is gone in Rust. The SDK keeps the v1 JSON shape,
including an empty `questions` list when `documents` is present.

### Check an unpublished registry

Supply `registry` whenever you pass `candidate` to `planUpdate` or
`previewCandidate`. Previously an empty project returned `up_to_date`
with `reason: "no_components"` and the CLI exited 1. The native CLI and
SDK now return `status: "error"` with `error.code: "ValidationError"`
when the selected registry has no installed components. The CLI still
exits 1. An unfiltered update without a candidate keeps `no_components`.

For a project with no tracked components, `error.details.reason` is
`no_components`. Review still classifies the project as `untracked` and
blocks approval. If the project tracks another registry, the failure
does not carry this reason. Check the registry selection in that case.
Upgrade the v1 result reader first. Version 0.99.1 reports `invalid_result`
for this new detail. The current reader accepts both representations.

Both `openProject().previewCandidate` and `createRegpick().planUpdate`
with a candidate return a failure or a `CandidatePreview`.
After handling `status === "error"` you can read `candidateId`, `scope`
and `externalDependencies` directly. Compare the ID with the trusted
artifact and check compiler results when requested. A candidate has no
`planId`. Review a new plan against the installed registry before writing.

For the [Rust API](native/README.md#embedding-the-engine), replace
`Query::Candidate` with `Query::Update`. Set `UpdatePreview.source` to
`UpdateSource::Candidate { registry, path }`. This replaces the two
optional fields `registry` and `candidate`. Use `UpdateSource::Registry`
or the default `UpdateSource::All` to inspect live sources. Both existing
SDK command tags still work with their v1 fields.

### Review a release

Pass one policy object to `regpick/review`. Collect the target digest and
approval from trusted inputs. Keep each expected project in the roster
even if its summary is missing. For example, migrate this collector.

```diff
-const report = evaluateRelease(roster, digest, { approval, requireDoctor: true })
+const report = evaluateRelease(roster, { candidate: digest, approval })
-const table = reviewTable(roster, undefined, { requireExternalRevisions: true })
+const table = reviewTable(roster, { requireExternalRevisions: true })
-const checks = evaluateReadiness(readinessRoster, digest)
+const checks = evaluateReadiness(readinessRoster, { candidate: digest })
```

For TypeScript annotations, import the policy and result types from
`regpick/review`. Use `ReleasePolicy` with `evaluateRelease` or `reviewTable`.
The former returns a `ReleaseReport` with one `ReleaseRow` per project.
The latter returns a `ReviewTable` with counts and Markdown. Use
`ReadinessPolicy` with `evaluateReadiness` to get a `ReadinessEvaluation`.

- A passing doctor check is mandatory. Remove `requireDoctor` and use
  `report.passedDoctor` to count passing checks. A third argument or an
  unknown policy field is an error. Omit unused properties, including
  `candidate` and `approval`. Passing `null` or `undefined` for a field is invalid.
- Release comparisons can infer the candidate. A specified target or approval
  requires revision evidence. Readiness always requires an explicit candidate.
  In Rust pass `ReleasePolicy` or `ReadinessPolicy::new(digest)` respectively.
- Existing v1–v3 release summaries and v4 readiness summaries retain their
  meanings. Recompute final reports from the roster and summaries. Old
  computed reports include the removed flag. Optional evidence is now absent
  when unavailable, including after a JSON round trip.

The [migration check](scripts/test-compatibility.mjs) compiles a consumer of
stored inputs against five pinned npm archives. It also checks the config
and registry schemas. The [current API snapshot](scripts/public-api.json)
tracks the exported names and schema hashes for the new build.

### Handle merge conflicts

The v1 result envelope now carries one additional code. Match
`mergeIssue` in a file preview, `reason` in a file conflict or `issue`
on an SDK `FileQuestion`. For ordinary local edits the conflict reason
is `local` and the SDK question omits `issue`.

| Code | Completed decision |
| --- | --- |
| `too_large` | A text exceeds 1 MiB or 20,000 lines. |
| `too_complex` | A side exceeds 2,048 insertions and deletions combined. |

Use the exported `MergeIssue` type. The intermediate preview helper
`getMergeLimit` and its `limit` field are gone. An interrupted or
over-budget search returns an error without a plan. Never translate
that error into a completed conflict.

The new reader accepts saved v1 results. An old `too_large` result alone
cannot tell you which cap was reached. Update strict readers, validators
and exhaustive switches **before** the producer. The 0.99.1 reader reports
`invalid_result` for `too_complex`. No change to lockfile v5 or saved
originals is needed. If a changed diagnosis makes a draft or approval
stale, plan again and review the new question. Reusing the old answer by
path would bypass the review.

### Create a registry or plugin

The generated `package.json` pins `devDependencies.regpick` to the CLI
version that created the project. During private testing, install the
[matching pair of local archives](native/README.md#install-or-test-a-build)
in that project before running its tests. The public registry does not
contain this alpha build.

## Baseline audit

The audit compares `47df0fa` with main `eac575e` (0.99.1). Main is an ancestor.
The branch added 225 changed paths, including the native workspace, machine
adapters and comparison suites. All four GitHub workflows passed on that head.
The local interoperability run passed 774 cases in 45 files. It exercised
711 native CLI invocations, 587 Rust command results, 61 interrupted Rust
writers and 36 Node-specific preload invocations. These are counts of calls,
not independent proofs or a claim that the old engine can already be deleted.

| Area | Finding at the audit | Consequence |
| --- | --- | --- |
| Cargo | `regpick` is one binary. `regpick-merge` and `regpick-policy` are libraries. Registry, shadcn, inspection, planning, review and transaction modules live under the binary. Some import parser options, prompts or output. | Extract a reusable library. Keep terminal and process adapters at its edges. |
| CLI and state | The native command enum covers 18 commands plus help. The JSON result contract is v1. The implementation reads lockfile v5, private and portable originals, and transaction journals. | Preserve preview and exit semantics. Compare cross-version data and recovery with a pinned reference. |
| SDK | Private adapters already call native `createRegpick` and `openProject` operations. Drafts reconstitute file and shared member decisions. `openWriter` and the ordinary npm entry points still use TypeScript. | Complete a reviewed update first, then all four operations. No retry through another engine. |
| Remaining TypeScript | `src/application`, `planning`, `domain`, `engine`, `transactions`, CLI and filesystem adapters form a second engine. `regpick/review` evaluates policy in JS. Plugin test helpers also import domain code. | Move decisions to Rust. Retain JS callbacks, type declarations, wire validation, compiler integration and configuration loading. |
| Configuration | `nativeHost` runs executable config, source, resource, transform and package manager callbacks, and the project's TS compiler. Rust owns project effects. | Keep module identity, input evidence, cancellation, typed failures and explicit trust boundaries. |
| Merge | The alignment search has a 500 ms deadline per side. Byte, line, edit and time limits collapse into `too_large`. Display patches have a separate deadline. | Replace scheduling-dependent decisions with a deterministic work budget. Treat emergency cancellation as an incomplete analysis. |
| Verification | Verus checks executable policy, graph selection, text alignment and transaction decisions. The 24 tla-ts models explore bounded state spaces. Some model probes call TS internals. | Run probes against production Rust or equivalent Rust tests before deleting those internals. Document trusted assumptions. |
| Tests | Vitest mixes domain, SDK, mock-adapter, process and filesystem tests. Native tests include parity, pseudo-terminals, real interruptions and old/new state interchange. | Retain behavioral coverage and use a pinned external reference for migration tests. |
| Distribution | The production launcher currently loads JS. `native/pack.mjs` builds a private, single-host archive with the native executable and both JS engines. Release automation assumes a single package. | Stage exact-version platform packages and test the public package as installed. Prevent accidental single-package publishing. |

## SDK boundary decision

Use a versioned subprocess protocol. One request sends typed JSON on a
dedicated pipe. The caller retains the pipe to cancel by closing it and waits
for the child to exit. Read and write entry points are distinct. A write accepts
only a versioned project reference and explicit consent. The worker rebuilds the
plan inside the project lock. Terminal text is never a protocol. The package
selects a matching executable, and missing or inconsistent artifacts fail closed.

N-API would reduce process creation and allow in-process values. It would also
tie cancellation and callback lifetimes to a loaded addon, share native failures
with the JS process and require shipping another native entry point per target.
The process design reuses the CLI binary, isolates failures, allows the same
fixtures on every OS and works with the existing JS host. Its costs include
startup, JSON copies and explicit stream management. No timing comparison is
needed for this choice. Keep synchronous public functions synchronous.

## Stages and acceptance criteria

1. [x] Audit the active branch and identify ownership, compatibility and test boundaries.
2. [x] Complete the SDK update vertical slice. Exchange the full v1 reference,
   separate project and package consent, reject drift and incomplete plans,
   exercise merge, both manual answers, cancellation, interruption and recovery.
   Run the same writer for add, track and remove. Depends on 1.
3. [x] Make merge decisions reproducible. Exercise exact work boundaries, size,
   complexity and emergency cases, replay a large fixture and reject incomplete
   approvals without weakening `--expect-plan`. Depends on 1.
4. [x] Split out Rust Core. Compile and drive it without the terminal or machine
   transport. Keep business decisions out of argument parsing, prompts and the
   JS host. Enforce dependency direction. Depends on 2 and 3.
5. [x] Move remaining review, readiness, plugin and SDK decisions into the
   library. Check JSON schemas, public subpaths, types, config callbacks and
   the existing TypeScript compiler integration. Depends on 4.
6. [x] Check safety and compatibility. Cover concurrent writers, aliases,
   changed links, ownership, edits during apply, interrupted writes, damaged
   state, legacy recovery, partial packages and repeated recovery. Re-run
   Verus and bounded models. Identify proof and I/O boundaries. Depends on 2–5.
7. [x] Port useful test responsibilities, verify equivalent coverage, remove
   the old engine, obsolete dependencies and fallback paths. Pin npm 0.99.1
   outside the production package. Provide fast local and full release checks.
   Depends on 5 and 6.
8. [x] Build and install exact-version npm packages for Linux x64 and arm64,
   macOS x64 and arm64, and Windows x64. Exercise npx, local and global CLI,
   Node-free native CLI, SDK, integrity and license checks. Distinguish tested
   platforms from CI configuration. Depends on 4, 5 and 7.
9. [x] Re-run the release checks against the final tree, update user and
   developer docs, PR and migration report. Record blockers and prepare a
   separate benchmark plan. Depends on all previous stages.

## Evidence by stage

- Stage 2 passed all 12 SDK integration tests, 41 project and concurrency
  tests through the native adapter, and the workspace tests with npm recovery
  enabled. The fault harness stopped a real SDK writer mid-transaction,
  recovered via the CLI and repeated recovery. Verus checked `reviewed_write`
  on the production path. There is no permission implicit in a plan ID.
  The adapter is staged separately until the production package cutover.
  The full mixed suite also passed 774 cases in 45 files.
- Stage 3 replaced the two 500 ms searches with a shared deterministic
  budget. The 19,999-line fixture with 1,000 substitutions produced identical
  plan IDs in concurrent SDK calls, a diff and a CLI preview. The CLI applied
  that exact plan. A concentrated edit band exhausted the work budget and
  blocked preview, SDK replay and `--expect-plan` without changing the target
  or lockfile. Unit tests cover the last allowed cell and a simulated
  watchdog on the first row, second side and final publication. Verus
  checked the reservation arithmetic and the alignment contracts.

- Stage 4 builds `regpick-core` independently. Its 46 unit tests include
  a project opened, planned and written without a terminal, JS runtime or
  argument parser. The library rejects executable config without a host.
  The workspace tests (including recovery across engines), 18 terminal
  tests and 13 SDK tests passed. CI checks the normal core dependency tree
  for terminal libraries, signal handlers and the CLI. After the split,
  774 interoperability and 83 direct comparison cases passed. The external
  library test now drives typed decisions, references and receipts. It
  checks pre-cancellation, stale answers, rejection of malformed inputs
  and a complete conflict resolution through the public Rust API.

- Stage 5. All 13 synchronous `regpick/review` exports now
  have Rust implementations. Native checkout review and imported artifacts
  use the same evidence checks. The staged SDK passed 67 review and
  readiness cases, 16 SDK integration cases and the three public Rust
  review tests. Verus checked `compare_revision`, `release_passes` and
  readiness with an explicit approval gate. Plugin descriptors and fixtures
  now use the same Rust manifest and resource validators. The 99 plugin,
  config and project cases passed. Query options are command-specific in the
  core, with malformed requests rejected on a direct reader pipe. The 774
  interoperability cases and 18 terminal tests passed again. Regenerating
  config, registry and result schemas and TypeScript declarations produced
  no changes. The compiler integration, exports, build, typecheck and lint
  passed. The release entry points change at cutover in stages 7 and 8.
- Stage 6. `npm run test:reference` installs the external 0.99.1
  release with its own integrity-pinned lock in `verification/legacy`. It
  cannot provide a binary on the project's PATH. All 83 comparison cases,
  both directions of result parsing, the 16 SDK cases and interrupted
  native writes recovered by published 0.99.1 passed.

  All 24 bounded models passed against Rust in a single run (2,090 states
  and 165 detected negative controls). The
  transaction table now comes from the actual Verus-checked Rust functions.
  Replays include 46 interrupted states with and without a previous lockfile,
  10 exits during rollback, 112 shared member paths, 18 ambiguous and
  independent text edits, real competing processes, link changes after sync
  and publication, and edits between restores. A read failure before a
  removal now requires an explicit refusal in the model. The extra compiler
  checks passed with TypeScript 7.0.2 alongside the project's 6.0.3.

  Cargo Verus verified 221 conditions in the policy crate with no errors.
  Unchanged-side merge identities and explicit file choices are checked on
  production code. This does not verify hashing, I/O or all text merges.
  The SDK suite expanded to 20 passing cases including project and approval
  round trips in both directions with 0.99.1 for private and portable bases.
  The strict installed API check passed against 0.96.12, 0.97.0, 0.98.0,
  0.99.0 and 0.99.1. That intermediate build exposed `getMergeLimit`.
  The [0.100 contract](#handle-merge-conflicts) replaces it with a typed issue.

- Stage 7 progress. Rust tests now enumerate pairs of replacements across
  repeated braces and blank lines, competing text histories, Unicode and
  exact work boundaries. State tests reject duplicate keys, corrupt metadata,
  invalid digests and truncated files without modifying the input. The
  project tests use the same libtest drivers as model replay. Real fsync,
  permission, alias, signal, concurrent editor and unlock failures are tested
  at explicit boundaries. The 0.99.1 reference is used only for legacy
  comparisons, including a crash between hard link and unlink.
  All 774 transitional cases passed before removing TS-specific tests.
  The command tests now use the native test process directly. Rust checks
  grouped choices and document approval against the interactive plan ID.
  The 24 pseudo-terminal tests include configuration or package edits at
  a prompt, displacing the writer, changing a symlink without evaluating
  its new module, and a change to an inherited tsconfig. Starter fault
  injection exposed an untracked publication on directory sync failure.
  Rollback now uses the original open handle, mode and digest to protect
  replacements, including identical content written to a new file.

- Stages 7 and 8, entry point cutover. The CLI, project SDK, review and
  plugin helpers use one exact-version platform dependency. The public
  entry points passed 20 SDK comparisons and 115 targeted API tests.
  Rust enumerates all 81 keep, replace and delete combinations for
  adjacent members and checks byte-exact reversal, including BOM and CRLF.
  The JS engine and separate private SDK build are gone. Only the result
  schema and SDK result types are generated. The declarative config and
  registry schemas are checked against the Rust loader and validator.
  The first Linux x64 package pair passed npm local, npx and global
  installation with scripts disabled, a Node-free status check, starter
  projects, all four writer operations, migration and recovery.
  The reduced suite passed 859 checks across 57 Vitest files. Local Linux
  checks passed with Node 24.0.0 and 24.22.3, all four package managers
  and TypeScript 7.0.2. The strict declarations match all five reference
  releases. The platform selection tests also corrupt and remove files in
  a disposable installation. The public manifest is staged during packing
  to avoid resolving unpublished binaries in a clean contributor checkout.
  CI now tests the same JS archive on all five target hosts and verifies
  the combined package set. At this stage only Linux x64 had been confirmed.

- Distribution and migration follow-up. Running the downloadable examples
  against the installed package exposed a difference in `track --from`.
  Git could select a revoked registry, or a compiler preset added after
  installation could be counted as historical evidence. Two differential
  regressions failed before the fix. All 14 tracking and shadcn comparisons
  passed afterwards, as did the built walkthrough with shadcn 4.24.1.
  CI exercises both the documented release and the candidate. A release
  is now a separate manual promotion of tested archives. Eight offline
  release tests check source identity, order, partial failure, retries
  and registry integrity. No registry writes were attempted.

- The SDK worker now checks a v1 envelope on both sides of the pipe.
  The public result version is independent. A cancellation during package
  installation preserves the plan ID in a `packages_failed` receipt.
  The regression first reproduced a generic cancellation after publication,
  then verified that retry sees `recovery_required`. All 22 SDK comparisons
  and 47 focused project and protocol checks passed. The first `npm run check`
  completed with 180 Vitest tests before the two protocol tests were added.

- Stage 7 completed. The full local `npm run check:release` run passed on
  Linux x64. Cargo ran 117 tests across the workspace. Its two ignored
  subprocess drivers were invoked by the E2E and model suites. The run
  included 859 Vitest tests, 24 pseudo-terminal tests, 85 differential
  cases, 22 SDK cases, 24 bounded models, Verus and packaged installs with
  npm, pnpm, Yarn and Bun. Installed guide examples passed. The Linux
  package also passed three isolated Chromium applications with both
  historical and synthetic upstream changes. The pilot reproduced a
  successful compile with a lost accessible name, then verified the repair.
  This illustrates why compiler checks cannot establish UI correctness.

  The stricter Verus `--no-cheating` check passed all 221 obligations
  and now runs in CI and the release suite. Two follow-up build tests
  first reproduced staging through a linked directory and overwriting a
  hard-linked file. Staging now checks each directory and destination
  before publishing new files. All 24 SDK and staging tests passed.

- A malformed worker response could pass the SDK status check even
  with an incomplete reference or view. The SDK now checks the full
  view against the shared CLI schema and the operation it requested.
  Question IDs, package commands, conflict reports and replay data have
  explicit wire checks. The new negative test failed before the change.
  All 183 fast Vitest checks and 24 SDK and staging cases passed after
  it. The API audit and regeneration left public declarations and schemas
  unchanged.

- Stage 8 progress. The platform package runs for Linux x64 and arm64
  and Windows x64 passed on `76a84b6`. The macOS arm64 job was cancelled
  before a runner started. The next run moved that job to macOS 26.
  [The measurement plan](native/PERFORMANCE.md#measurement-plan-after-migration)
  now uses only the pinned npm release as the old reference. The manual
  scripts passed syntax checks. No new benchmark has been run.

- Native embedders can now read typed file and document questions,
  including IDs, reasons, owner choices and patch availability. V1 JSON
  remains unchanged. Cargo passed 119 workspace tests with npm recovery,
  including a compiled example that plans in a disposable project. Rustdoc
  and Clippy passed with warnings denied. Consolidating workspace dependency
  settings left the full and core-only Cargo feature trees identical.
  The TypeScript write sample compiled against the candidate installation.
  All three MPL 2.0 crate source archives matched the locked checksums.

- A correctly checksummed Linux x64 package labelled as arm64 initially
  passed the archive gate. The same fixture now fails. Staging, the
  launcher and aggregation check the executable header. The five format
  samples matched only their intended OS and architecture. The installed
  CLI and SDK refused a damaged file even with a matching digest.

- Two filesystem tests reproduced silent changes during staging. An
  in-place edit to the temporary file could become the published data.
  Changing destination permissions from `0644` to `0600` could be undone.
  The writer now reads back the staged bytes and rechecks permissions
  before replacement. The tests cover the same length and modification
  time, new and existing destinations and a changed staged lockfile.
  Recovery after that refusal restores both targets and is repeatable.

- The package report used to skip the private checkout. Six fixture
  tests now cover the published root and its exact platform versions,
  including a partial promotion. The PR runs only those fixtures.

- The SDK used to check only the operation kind in a returned request.
  Deliberately changing a registry, component or overwrite flag now fails
  validation, even within the same operation. Strict v1 reply shapes reject
  receipts combining success and error fields. The independent program
  coverage replay on TypeScript 6.0.3 passed all 203 states and seven
  negative controls.

- Stage 8 completed on `002dd2e`. [Project checks](https://github.com/akariworks-dev/regpick/actions/runs/52437709555)
  installed one universal package and the corresponding native dependency
  on Ubuntu 22.04 x64 and arm64, macOS 15 Intel, macOS 26 Apple Silicon
  and Windows x64. All five hosts passed. CI verified six archives and
  their checksums, then reinstalled from the combined set on Ubuntu 24.04
  with Node 24.0.0. [Rust and Verus](https://github.com/akariworks-dev/regpick/actions/runs/52437709468)
  passed on the same revision. Later changes require their own checks.

- The Undici preload reported zero requests while a local server received
  a real registry request. A native loopback test now exercises concurrent
  GETs and distinct query targets through a source plugin. The JS import
  inventory also checks `bin/regpick.js`, which uses `semver` to verify
  the required Node version. It reported no unreachable source modules
  or unused runtime dependencies.

- The final adapter review reproduced two problems with values supplied
  to the SDK. Clone errors could expose function source and a throwing
  getter could impersonate an engine error. Readers and writers now
  return a stable `ValidationError` before dispatch. The JS adapter no
  longer needs a class hierarchy duplicating the Rust error codes.

- A separate Cargo project depended only on `regpick-core` at runtime.
  Its dependency tree excluded the CLI, terminal and signal handlers
  and did not activate test support. The five tests from
  [public_core.rs](native/tests/public_core.rs) and
  [decisions.rs](native/tests/decisions.rs) also passed in this consumer
  with an empty PATH. They are already counted in the workspace total.

- A separate replay at exactly 20,000 lines changed every twentieth
  line upstream and the second line locally. Four previews ran at a
  time, twelve via the SDK and twelve via the standalone CLI, including
  requests with and without a diff. All 24 returned `merge` and one
  plan ID. The target and lockfile stayed byte-identical until the
  approved `--expect-plan` write. Its result matched all 1,001 edits.

- The [SDK round-trip fixture](native/tests/sdk.mjs) also ran locally
  against all five npm releases pinned by SHA-256 in
  [the compatibility check](scripts/test-compatibility.mjs). Each isolated
  installation used the reference lockfile's `jiti` and `semver`. All
  20 combinations passed (five versions × two directions × private or
  portable originals). They covered a cross-applied tracking plan,
  `doctor`, a merge, a resolved conflict, removal and retention of
  unknown v5 fields. The regular CI fixture runs both directions with
  0.99.1. The four additional releases were a separate local check.

- The same five releases also passed 60 process interruptions on Linux.
  The [older writer hook](verification/legacy/interrupt.ts) and the
  [Rust test driver](native/cli/src/atomic/failures.rs) stopped `add` after
  `write_journal`, replacement, creation, `commit_files`, lockfile
  publication or `commit_lockfile`. In each direction the other CLI ran
  `init --yes` twice. All 120 invocations succeeded. Before the final
  journal step they restored the exact prior CRLF lockfile and original
  content. After that step they retained the new files. A second run
  did not change the result. The interruption hooks are test-only.

- The [review command comparisons](native/tests/parity/review.mjs) and
  two SDK review fixtures passed against the same five npm versions.
  All 30 cases agreed on the results under test, including artifact
  handling, exit status, revision approvals, redaction and Markdown.

- Stage 9 completed the local release checks in a fresh Linux x64 clone of
  [`7914ed8`](https://github.com/akariworks-dev/regpick/commit/7914ed8b7c6b4f0063e23ca9271bb5670efcf560).
  After clean root and website installs, `npm run check`, `npm run test:dx`
  and `npm run check:release` passed. The API and import audits passed.
  Regenerating the schemas and types left the tree clean.
  The [report](MIGRATION_REPORT.md) records
  the current totals and platform results. See
  [PR 85](https://github.com/akariworks-dev/regpick/pull/85) for the
  checks on the latest revision. The
  [measurement plan](native/PERFORMANCE.md#measurement-plan-after-migration)
  remains a separate step.

## API review after the cutover

- The CLI and embedded projects validate the supplied root before
  filesystem lookup and the physical project directory after resolving
  links. Tests distinguish a malformed name from an existing directory
  containing the literal Unicode replacement character. On macOS, the
  filesystem returned `EILSEQ` when creating a non-UTF-8 name. Tests
  always check the supplied name. Where the volume accepts such entries,
  Unix tests also exercise the process working directory and a link with
  a UTF-8 name that resolves to a non-UTF-8 directory.
- With both directories present, the JS reader previously followed a
  valid alias to an invalid name and previewed the other project's
  registry. SDK constructors now check the physical directory bytes before
  decoding them. They resolve a single root per client. On POSIX, parent
  steps follow links and a missing component before `..` remains an
  error. The npm launcher refuses U+FFFD in arguments because Node has
  already decoded them. A literal U+FFFD works through the native CLI
  and SDK. All three entry points produced the same add preview for that
  directory without changing either project.
- Command adapters use `commands::run` for project reports. The command
  chooses its implementation. A preview or machine request cannot enter
  a transaction, including recovery, or invoke a standalone writer. The
  embedding API retains separate `Project` readers and a reviewed writer.
- Interactive hosts receive a borrowed `Proposal` and `ReviewContext`.
  Their decisions distinguish cancellation, application, caching private
  originals and package execution. The core denies unnameable types and
  private signatures at compile time. The standalone command tests,
  embedded decision tests and 24 pseudo-terminal tests passed.
- The project bridge rejects contradictory receipts and replayed answers.
  It checks the ordered decision prefix and selected choices without
  rebuilding the dependency graph. A local group can omit later members
  made inactive by keeping a file. Protocol tests include both cases and
  the installed-worker suite exercises a shared dependency.
- Rust callers match `error::ErrorCode`. A test checks every serialized
  variant against the published v1 JSON schema. The CLI maps child status
  to an exit code. The writer recognizes package failure evidence recorded
  after publication independently of terminal guidance.
- A Verus-checked fold keeps the first tracking blocker across the whole
  selection. The engine classifies the batch before rendering CLI or SDK
  output. Approval borrows the inspection rows without copying display
  diffs. The v1 SDK round trips and all 125 three-item combinations passed.
- Updating an unpruned conflict queue touches only the selected prefix or
  the remaining questions. Embedded tests compare plan IDs for prefix,
  sparse and suffix groups. Drafts take ownership of the operation,
  prior answers and remaining document questions.
- Rust project callers choose a named network mode and a positive write
  grant. The SDK adapter checks both v1 consent fields before forwarding
  the reviewed reference. The policy checks stale, absent and insufficient
  permission separately. Verus with `--no-cheating` reported 225 verified
  and zero errors.
- The embedding API accepts `Add`, `Update`, `Track` and `Remove` directly.
  `UpdatePreview` holds query-only options. A separate Cargo consumer with
  no CLI dependency exercised all four operations, persisted the complete
  reference and applied it. The reader now rejects prior answers without
  a draft. The v1 SDK cross-version suite passed.
- Conflict inspection shares typed evidence between the command and
  project protocols. `ConflictReview` exposes resource conflicts and an
  optional resumable draft directly. Package ownership storage scales
  with the disputed packages and their distinct owners. Tests cover
  duplicated dependency declarations, warnings and redacted drafts.
- The planner computes the reason for an unchanged selection once, when
  constructing the new state. The compiler adapter can report passed,
  failed or incomplete. Only the planner can report no changes. The
  approval policy consumes the typed result before JSON serialization.
- Markdown renderers now reject contradictory headlines, duplicate roster
  members and decisions inconsistent with retained row evidence. Both
  regression suites failed before the checks. The renderer cannot establish
  who produced a consistent report or recover discarded revision evidence.
- The Rust review API takes an explicit roster, a typed release policy
  and validated revision approvals. It returns typed reports with checked
  Markdown methods. The v1 SDK adapter rejects misspelled options, null
  policies and non-boolean flags. Previously, a string in place of
  `requireExternalRevisions: true` could silently allow a v2 summary.
- Review artifacts require named objects and string statuses. Positional
  arrays previously counted as valid project health, scope, revision or
  plugin evidence. Collection and rendering share one status/count check.
  The renderer reindexes retained and divergent revisions per profile.
  It can bound the number of shared, matching revisions, since the wire
  format discards their IDs. All 58 review and readiness tests passed.
- The private project pipe now validates named requests, references and
  consent before opening the project. Given a valid plan, Serde previously
  accepted a positional pair in place of the grant. The public JS writer
  already rejected it. The direct worker regression requires a validation
  error and a project directory containing only the original registry.
- The interaction boundary checks both component and update selections
  for empty, repeated and out-of-range indices. One flag per offered
  option preserves registry order in O(n + k) time for k picks. This
  replaces two update vectors plus a hash set. All 24 terminal cases
  and the independent interactive-host tests passed.
- All 13 review calls and four plugin fixture methods select their reply
  schema from their method tag. The data channel no longer casts an
  unchecked value to the requested result. Rebuilding the public CLI
  schema and generated TypeScript declarations produced no change.
- `Project::conflicts` accepts add or update requests directly. A negative
  compilation test keeps removal outside that API. The same restriction
  applies to dynamic operations and the project reader protocol.
- Each review summary now has a Rust return type. The older projections
  construct exactly their exported fields, avoiding a full candidate JSON
  object and subsequent field removal. The CLI and SDK share the same v4
  producer. A standalone Rust test checks all four projections and the
  plugin comparison contract.
- File-based review returns a typed evaluation. The CLI validates output
  flags before running checkouts and streams the JSON report directly.
  CLI rosters now follow the SDK whitespace rules. Previously a leading
  U+FEFF in a project or profile could produce JSON rejected by the SDK
  renderer. Candidate inference keeps a single observed digest and stops
  comparing when it finds a disagreement.
- A second protocol check used an authentic plan and explicit project
  consent. Positional answers or an object in place of a choice could
  still be interpreted as a decision by Serde. The reader and writer
  now require named records and literal choices. Persisted Rust references
  reject these alternate forms and duplicate fields too. Tests check the
  untouched original after rejection, followed by a successful write with
  the reviewed object. The SDK and staging suite passed all 25 cases.
- The raw query decoder is private. A remote Serde derive on `Query`
  exposed an inherent method alongside `Deserialize`. Direct callers could
  miss tag validation by using that method. An external Cargo test now
  checks both entry paths, including duplicate keys with different escapes.
  The external crate passed 25 cases without CLI dependencies, including a
  separate enumeration of 5,000 four-project revision and profile combinations.
- The export inventory follows the Node scripts that build and inspect the
  platform packages. It previously missed two imports and classified two
  more as test-only. A small fixture checked each script group, public
  re-exports, test-only uses and an unused export.
- Six plugin integration tests launch several CLI and SDK requests
  inside one test. The five-second Vitest default could start teardown
  while the last worker was still using the project. The six cases now
  use the existing 15-second integration timeout. Their assertions, the
  default for other tests and the engine's work limits are unchanged.
- On the [Node 24 and 26 runners](https://github.com/akariworks-dev/regpick/actions/runs/52524441372),
  the shell test skipped Zsh when `/bin/zsh` was missing. The Ubuntu
  jobs now provide Zsh and check for both supported shells before the
  suite runs. Local tests still exercise each available shell.
- Rechecked the [implementation](https://github.com/akariworks-dev/regpick/commit/8fe18dd556185ecd77902ebc9c286bafc225f23f)
  against the five npm releases from 0.96.12 through 0.99.1. All 20 v5
  round trips and 30 review comparisons passed. In both directions each
  of six write interruptions per release was followed by two recoveries.
  The checks compared the expected file and lockfile bytes, including
  CRLF and non-ASCII text, and checked journal and backup cleanup.
- The [single-engine checks](https://github.com/akariworks-dev/regpick/commit/3ddcaef553cd5d2d278a9e3de28ecda2f1682368)
  cover the CLI, both JS readers, an approved write, release evaluation
  and a plugin check. Seven forms of missing or incompatible native
  installation left the same test project untouched. Restoring the engine
  allowed the original approval to apply. This passed on Node 24.0.0
  and 24.22.3. The last three files in `src/core` were protocol codecs.
  They now live in `src/contract` with the other wire checks.
- A fresh checkout exposed an eager import of the comparison release
  during package argument validation. After [deferring the import](https://github.com/akariworks-dev/regpick/commit/971089a5dfa2b34d9a46468a19bf71eb19e41464),
  the daily check and the argument E2E suite passed without installing
  npm 0.99.1. The two suites that exercise its interrupted hard-link
  writes installed the isolated copy once and passed all 82 tests.
- A direct pack could include an unused module from an earlier build.
  The [archive check](https://github.com/akariworks-dev/regpick/commit/6a2281d1db57b0545f8b8e211f09bb82e7115e3b)
  rejected a test `dist/retired.mjs` before creating the tarball. The
  clean universal tarball stayed byte-identical.
- Running the full package test without any earlier Vitest run exposed a
  separate implicit prerequisite in the first-install fixture. A shared
  [test helper](verification/legacy/cli.ts) now prepares the pinned writer
  only when required. CLI-only checks resolve the executable without
  importing the old SDK. From a fresh install, `npm run pack:native -- --test`
  passed installation, upgrade, recovery, plugin, compiler and example checks.
- [Moving schema generation to the build scripts](https://github.com/akariworks-dev/regpick/commit/bfa2c26a4dcac85ab34cf6d26ecbb0c1f288a0fc)
  removed the last exception in the source inventory. All 45 non-test
  modules in `src` are reachable from the eight bindings and host entries.
  Regeneration, the public API check and the export inventory showed no
  change. The universal archive matched its previous bytes.
- A local install of an earlier private pair succeeded, but npm 11.19.1
  rejected its lock on `npm ci` because four advertised native builds did
  not exist. The [private manifest](https://github.com/akariworks-dev/regpick/commit/aa0ebe8a0c8e03683d49fc5251726e890612f7f6)
  now names only the supplied target. The public matrix stays at five
  targets. With all six CI tarballs the local registry tests locked every
  version and digest, omitted the optional engine, then installed it again
  using the same lockfile on npm 11.3.0 and 11.19.1.
- [Repeated document decisions](https://github.com/akariworks-dev/regpick/commit/fda9026cfbbb28152a9aeca72757d47cae2f5f69)
  exposed an approval mismatch. Skipping another component reopened 32
  JSON questions with their original IDs. Both SDKs returned the same 65
  answers, but an unstable sort could reverse answers with equal IDs.
  The original npm reference came back as `stale`. Stable sorting restored
  that exact approval. Changing even a superseded answer still blocked
  the write. A separate local run verified shared references and final
  values across all five npm releases in both directions. The Rust writer
  replayed 65 answers and each earlier writer replayed 97.
- The [standalone Rust decoders](https://github.com/akariworks-dev/regpick/commit/bda1043004eae6837812671da0e52ebc333423c1)
  used Serde's positional form when an embedder loaded an individual
  operation. An empty array became an `Update` for the entire project.
  A preview still required separate approval to write. The higher-level
  SDK already refused an array. The Rust inputs now require named fields
  at either entry point and accept only strings for an `Answer`.
  A separate Cargo consumer passed 28 tests without CLI or prompt
  dependencies. It checked 16 malformed inputs both as text and as
  `serde_json::Value` and repeated the 5,000 four-project report cases.
- The [implementation snapshot](https://github.com/akariworks-dev/regpick/commit/bda1043004eae6837812671da0e52ebc333423c1)
  passed `npm run check`, `npm run test:dx` and `npm run check:release`
  from a clean Linux x64 checkout with fresh root and website installs.
  All 144 Cargo tests, 877 Vitest cases and 28 SDK and staging tests passed.
  Both interactive shell tests ran locally. Verus reported 225 verified
  and zero errors. The 24 bounded models caught all 165 negative controls.
  The installed Linux pair matched the five-version compatibility
  results, including the 60 interruptions and 120 recoveries.

## Verification of the native API

The [0.100 implementation](https://github.com/akariworks-dev/regpick/commit/1e3668947ce16cba3cd9908cfa020987818edda9)
passed `npm run check` without a historical engine, `npm run test:dx`
and `npm run check:release` on Linux x64. Schema generation left the
checkout clean. The [report](MIGRATION_REPORT.md#what-the-tests-cover)
lists the checks by layer and distinguishes local experiments from CI.

- A separate Cargo application built the [candidate example](native/README.md#embedding-the-engine).
  The previous Rust decoder accepted `candidate` with a registry but no
  path and deferred rejection until execution. The new decoder rejects
  incomplete pairs immediately. Both v1 tags produce the same preview
  for a complete pair. The compiler rejects the candidate field on
  writable updates.
- The [five pinned archives](scripts/test-compatibility.mjs) were checked
  against the installed Linux preview in both directions. The additional
  local checks covered 20 v5 project round trips, 30 review comparisons,
  10 repeated document decisions and 60 interrupted writes with recovery
  twice per case. The tests compared decisions and Markdown after moving
  to named review policies and dropping the constant `requireDoctor` flag.
- In ten projects we installed the native package pair over an earlier
  npm version and then restored the earlier version. A manifest change
  correctly made a stored approval stale. The approved merge preserved
  both edits. The previous SDK resumed the saved draft.
- The [platform tests](https://github.com/akariworks-dev/regpick/actions/runs/52597039066)
  installed the packages on both supported Linux and macOS architectures
  and Windows x64. [Rust and Verus](https://github.com/akariworks-dev/regpick/actions/runs/52597039201)
  checked the implementation, including the executable policy with
  `--no-cheating`. These checks cover an unpublished build.

## Test ownership and release evidence

- Rust tests own algorithms, properties, protocol invariants, real file
  operations, races, restart, recovery and command behavior.
- Verus owns stated contracts of compiled policy functions. Bounded models
  check finite interleavings. Neither proves OS behavior, plugin honesty,
  external programs, cryptographic assumptions or the entire application.
- TypeScript tests own public signatures, adapters, JS/TS configuration,
  plugin interaction, typechecking and machine contract decoding.
- Installed-package tests own binary selection, native startup, cross-version
  projects, npm launchers, manager integration and host-specific behavior.

## Measurements after the cutover

The [separate measurement pass](native/MEASUREMENTS.md) uses the verified
`ee1158f` packages for the direct CLI, npm launcher and SDK. The comparison
checks plans and outcomes before recording performance. The measurements
include both a faster installed update check and a slower synchronous
review API. No elapsed time threshold is an acceptance test for a merge
result.

The review measurements exposed two extra JSON trees between the pipe
and the typed roster and report. The data worker now decodes named
project records directly and writes typed results. The SDK rejects
non-string roster labels before a JSON hook can replace one. Data calls
can borrow text while selecting a request from a bounded prefix.
Larger messages keep streaming. The project channels retain their separate
cancellation and write protocol.

The [paired follow-up](native/MEASUREMENTS.md#review-after-changing-the-worker)
compared `52d912f` with `ee1158f` and 0.99.1. All three returned the same
decisions and Markdown on the measured inputs. The updated Rust SDK
improved the median for 10,000 projects and remained slower than 0.99.1
for in-memory review.
