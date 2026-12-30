# Developing Regpick

Run these commands from the repository root unless a step specifies another directory.

[Project overview](../README.md) · [CLI and API guide](CLI.md)

See the [architecture guide](src/content/docs/architecture.md) for the command flow, code layout, and recovery limits.

The [0.90 foundations review](FOUNDATIONS-0.90.md) and [0.79 foundations
audit](FOUNDATIONS.md) describe earlier TypeScript releases. Use the
[native workspace guide](../native/README.md) for the current engine and the
[release procedure](../.github/release/README.md) for artifact promotion.
The offline `audit:foundations` script inventories the JS and TypeScript
adapters. `audit:exports` also follows direct imports from the native
package and release scripts. Its two lists describe imports, so a type
used by an exported interface in the same file can appear under `noImporter`.

Use Node.js 24+ with npm and Rust 1.100.1 with rustfmt and Clippy. On Linux
install `pkg-config` and OpenSSL headers. CI also runs Node 26 and tests
the package on the minimum Node 24.0.0. Developers need Cargo to build
from source. Consumers install precompiled platform packages.

```bash
npm ci
npm run check
npm run list -- ./examples/simple-utils-registry/registry.json
```

`npm run check` checks formatting, Clippy, dependency direction, builds
the JS and Rust entry points, runs library, protocol and adapter tests and
exercises the native demo. For quick feedback in a single crate, use
`cargo test --locked -p regpick-core`. Run `npm test` to include the full
Vitest end-to-end suite. Only the journal and removal suites need the
old writer to reproduce interruptions between linking and unlinking a
file. Vitest prepares the pinned comparison release in `verification/legacy`
when those suites are selected. The daily check needs no previous release.

For the full local suite on Linux, first install the
[pinned Verus toolchain](../native/README.md), Python 3, Git, pnpm 10,
Yarn 1 and Bun 1.4 and make the executables available on `PATH`.
The completion tests also use `/bin/bash` and `/bin/zsh`. If a shell is
absent its interactive check is skipped locally. Both Node jobs in CI
provide both shells.

```bash
npm ci --prefix website
npm run check:release
```

The release suite includes real interruption and recovery, CLI and SDK
comparisons, pseudo-terminal tests, bounded models, Verus, independent
TypeScript 7 checks, package installs and the guide examples with shadcn
4.24.1. It needs npm registry access. It only checks the local target.
Check all five target hosts in GitHub Actions before release.

After building from source, run `node bin/regpick.js update --explain --cwd /path/to/project`
to see which components are current or pending, which plugins ran and which
targets they handled. This is a preview, even with `--yes`. Add `--diff` to see
patches. Use `update --explain --json` to include local plugin metadata in
JSON. Default previews keep the previous result shape.
The [two-project example](../examples/pilot/plugin-review.mjs) demonstrates
how plugin versions affect approvals.

For repeated HTTP reads, run the loopback tests after building the CLI
and installing the reference with `npm run test:reference`.

```bash
node --test --test-name-pattern="overlapping plugin GETs|HTTP bodies and concurrent" native/tests/parity/registry.mjs
```

The fixture server observes requests from the Rust client, including
plugin calls through `ctx.getText`. It waits for concurrent arrivals before
responding, checks distinct query strings and verifies a subsequent read
gets the new response. A separate case checks the limit of eight in-flight
requests. Node's Undici diagnostics cannot observe this Rust traffic.
Use controlled test data. Real CLI output can contain private details.

After installing the website dependencies, run `npm run test:guides` from the repository root to build the manual and exercise its examples against the documented npm release. Pass `-- --archive /absolute/path/to/regpick-VERSION.tgz` to check a local candidate.

After building, use `npm run test:dx` for an offline lifecycle check across two registries. See the [CLI audit and production pilot checklist](DX-AUDIT.md) for the scenarios, measurements and limits.

To replay the [button experiments](PRODUCT-DIRECTION.md), run `node bin/regpick.js demo`
and `node examples/pilot/undo.mjs` after building. The latter uses Git in
temporary repositories. It compares an inverse edit with a revert, including
an overlap and a change on the next line. Neither is a history command.

The optional [browser exercise](../examples/pilot/README.md#dostępność-przycisku-po-scaleniu)
requires Chromium and separate React, Playwright and TypeScript dependencies.
It checks the accessible name before and after the approved merge, then tests
a direct edit that only the application's compiler sees. Keep browser tooling
outside the CLI install.

## Test the packed CLI

The test setup runs type checking, linting and the build before the unit and end-to-end tests.
Use `npm run test:integration` to run the end-to-end CLI tests on their own.
After `npm run build`, use `npm run test:package` to pack the CLI, install it in
a temporary consumer project, check its public types and run it with npm.
The upgrade checks prepare the pinned writer on demand. They can run
independently of Vitest.
The test checks the entire npm installation, including transitive dependencies.
Keep the bundle allowlist in `tsdown.config.ts` in sync with the libraries
shipped in `dist`. The build copies their licenses. The Rust validator
uses both vendored schemas in `native/assets/shadcn`. The platform package
carries notices collected from the locked Cargo sources. In CI a single
universal archive is tested on all five target hosts. The Linux x64 build
is also installed from the aggregated artifact on the minimum Node runtime.
For each JavaScript entry point, the test compares runtime exports against the
values declared by TypeScript. Missing and unexpected names both fail the test.
Run `npm run --silent audit:api` after building to check names, export kinds and schema hashes against the [alpha snapshot](../scripts/public-api.json).
The package suite compiles the [consumer](../scripts/consumer.mts), [plugins](../scripts/plugins.mts) and [plugin tests](../scripts/plugin-tests.mts) against the installed candidate. It also type-checks each `ts` example in the CLI, command, configuration and registry guides as a separate module without running it. See the [contract review instructions](src/content/docs/roadmap.md#check-the-current-alpha-contracts).

Run `npm run test:package -- --compatibility` to compare the packed build with
[0.96.12](https://github.com/akariworks-dev/regpick/releases/tag/v0.96.12),
[0.97.0](https://github.com/akariworks-dev/regpick/releases/tag/v0.97.0),
[0.98.0](https://github.com/akariworks-dev/regpick/releases/tag/v0.98.0),
[0.99.0](https://github.com/akariworks-dev/regpick/releases/tag/v0.99.0) and
[0.99.1](https://github.com/akariworks-dev/regpick/releases/tag/v0.99.1).
The second release adds the `regpick/result` reader and both of its public types.
The third and fourth cover the CLI before and after the conflict locations
appeared in the terminal.
The test uses npm and tar, checks each archive's SHA-256 before extraction
and compares the registry and configuration schemas. It compiles a
[migration consumer](../scripts/test-compatibility.mjs) that uses earlier
configuration, plugins, project requests, references, consent, v1 results
and review inputs with the new SDK. Current exports and schema hashes are
checked independently. See the [0.100 migration guide](../MIGRATION.md#upgrade-from-0991)
for the intentional breaks and the order for upgrading JSON readers.

Add `--native-types` to the package test to install TypeScript 7.0.2 in
a temporary consumer. The check compares the packed CLI and SDK with
each other and a separate `tsc` run. It verifies read-only previews, plan
IDs, diagnostic locations and incomplete checks. Keep this compiler out
of the repository's development installation, which builds with TypeScript 6.

Keep the v1 output contract aligned with these releases. Its objects reject extra
keys, so even an optional field emitted by default or a new enum member can
break existing readers. For an incompatible result, design a new schema
version and document the transition before changing the reference. Review
configuration, registry, plugin and review formats independently. The Linux
package job and the pre-publication check run this comparison. The check
covers declarations and schema hashes. Keep behavioral tests for exit codes,
diagnostics and write safety.

Use `npm run test:package -- npm pnpm yarn bun` with those tools on your PATH
to exercise automatic detection and installation of local fixture packages.
Add `--examples` to install both [example registries](../examples/README.md) and
the [website demo](src/data/demo.json) in separate temporary npm
projects and compile their source with strict TypeScript. This also runs the
offline lifecycle and Git inverse-edit exercises against the installed CLI.
The examples' dependencies are downloaded with lifecycle scripts disabled.
CI tests the packed CLI on Linux, Windows and macOS, including a separate
Linux check on the minimum supported runtime, Node.js 24.0.0.

The [first install test](../verification/first-install.mjs) interrupts an
offline `add` by the isolated 0.99.1 reference at seven points. The packed
native CLI handles recovery. Cargo tests repeat the interruptions with
the Rust writer and check both recovery implementations. The child exits immediately after publishing
the initial journal, a button, either shared document, the files marker,
the new lockfile or its commit marker. Each case starts in a fresh directory
with local CSS and JSON values and no lockfile. Before the final marker,
recovery must restore the original files byte for byte and remove the new
lockfile and button. The verified portable original was saved before the
journal and stays available. After the final marker, recovery must keep the
installation. The test also checks for leftover backups and temporary files.

### Reproduce interrupted dependency installs

The [dependency tests](../verification/first-install.mjs) install a local
runtime package and interrupt the development install. The CLI must exit
with code 1, report the saved files and point to `regpick doctor`. The
[test preload](../verification/interrupt-manager.mjs) runs only in the
disposable fixture. It waits for the specified operation before stopping
a manager. No public package downloads are required for these cases.

| Case | What happens | Managers in CI |
| --- | --- | --- |
| `malformed` | `add` encounters an invalid local package manifest and the manager reports an ordinary error. | All four |
| `fetch` | A request for a nested tarball reaches a loopback server. The test stops its own development install child and checks for `SIGKILL`. | All four on Linux and npm on macOS |
| `read` | During a reviewed `update --merge`, the manager stops itself at the first read of the development package manifest. | npm on Linux, macOS and Windows, plus pnpm and Yarn on Linux |
| `exit` | The manager stops itself in its successful exit handler after installing both packages, before Regpick receives success. | Same as `read` |

The two self-termination cases use Node's preload support. Bun runs a native
executable. The transfer case needs a direct child process, so it skips
Windows command wrappers.

The tests compare the edited button, portable original, configuration,
manifest and both lockfiles across [recovery](src/content/docs/HOW_TO.md#recover-after-a-dependency-install-fails).
An approval cannot clear a pending operation. After recovery the old plan
is stale. A fresh `add` preview must preserve the local label and request
only missing packages. In the late exit case, a separate control temporarily
moves one installed package aside. `doctor` still passes while Node fails
to load it. After checking both imports, each test uses a fresh cache and
the portable original to merge a new height while retaining the local label.

To run just the installation tests from the repository root, use a
clean commit and install both preview archives into an empty tools
directory. This keeps the interrupted writer on the pinned npm release
and tests recovery with the native candidate. The fixture loads the
[example plugin](../examples/resource-plugin/radius.mjs).

```bash
tools=$(mktemp -d)
npm run pack:preview -- "$tools/candidate"
npm install --prefix "$tools" --ignore-scripts --no-fund --no-audit "$tools/candidate"/*.tgz
node verification/first-install.mjs "$tools"
```

To repeat the dependency tests with all four managers on your PATH, run
`node verification/first-install.mjs "$tools" npm pnpm yarn bun`.

### Verify upgrades

The [upgrade test](../scripts/test-upgrade.mjs) starts with
[saved 0.97.0 project data](../src/__tests__/fixtures/upgrade-0.97.0.json).
It checks rejection of v1–v4 lockfile headers, then interrupts a v5 update
after the lockfile replacement. Recovery must restore the local button, shared
CSS and JSON files and previous lockfile byte for byte. Both verified originals
stay available. A newly reviewed plan must preserve local edits and the shared
values until the last owner leaves. Only the installed candidate executes.

A failed installation, type check or CLI test blocks promotion. Local version
preparation never publishes. See [release verification](#verify-a-release).

## Check the write protocols

After `npm ci`, `npm run test:reference` and `npm run build`, run the bounded
[TLA-ts](https://github.com/aidenybai/tla-ts) checks from the repository root.
The runner locates the Rust binary, command driver and core probes through
Cargo. No Java installation or external model solver is required. Rust and
Verus CI runs the models for engine changes and pushes to `main`.
A push never publishes packages.

```bash
npm run verify:formal
npm run verify:formal -- transaction
npm run verify:formal -- write-session ownership
npm run verify:formal -- packages manifest managers
npm run verify:formal -- skipped review
npm run verify:formal -- portable publication merge
npm run verify:formal -- roster readiness
npm run verify:formal -- layout imports overlay program-coverage
npm run verify:formal -- legacy-recovery alias-retarget
npm run verify:formal -- plan-drift concurrent-writers
npm run verify:formal -- recovery-interleaving dependency-closure
npm run verify:formal -- schema-evolution
```

The models in `verification/models` explore separate finite state graphs.

- **Transaction.** One installation replaces two files, creates two more and can
  request dependencies. The Rust transaction probe supplies the phase and
  recovery tables from the executable policies. The model separates each
  write from its journal marker. Crashes can interrupt commit
  or recovery. From every interrupted state, following recovery alone must
  reach cleanup. The runner recreates each state in temporary projects with
  and without a previous lockfile, runs real recovery twice and compares the
  files, lockfile, journal cleanup and dependency warnings with the model.
  It also checks that a local edit to a file awaiting restoration stops rollback.
  For each lockfile variant the longest rollback runs in five successive CLI
  processes. Each exits immediately after one change on disk. The next one
  continues with the same files, backups, journal and abandoned lock. The
  runner checks each intermediate state against the graph and verifies that
  recovery reports success once, after clearing the journal. Separate runs
  replace the project lock after the first restore. Others edit the journal
  or lockfile between two replacements, creations, restores or deletions.
  The next file must stay untouched. The runner compares each interrupted
  operation with the corresponding crash boundary and retries recovery
  after undoing only the outside change.
- **Write session.** A reviewed writer and a contender exercise pending journals,
  changed lockfile bytes, local edits, marker loss and lock replacement.
  The runner measures the guards in a temporary project and passes their
  outcomes to the model. The model explores orderings at guard boundaries.
  A child process runs `init` while the parent holds the project lock and
  tries again after release. The parent then reacquires the lock and tries
  to write against its old snapshot. The child's edit must survive.
  The runner also replays all eight combinations of a pending journal,
  changed lockfile bytes and a local edit before admission for `add`,
  `track`, `update` and `remove`. It checks the public writer's receipt and
  project files in 32 temporary projects with separate private caches.
  A pending journal takes precedence over a stale approval.
- **Ownership.** The removal planner checks a single whole file. For a CSS
  variable or JSON property, two owners release the same member in sequence.
  The runner follows the graph through 112 offline projects using `openProject`
  and `openWriter`. In 64 of them it installs two owners of a new or pre-existing
  value and exercises all four local states at both removals.
  It compares the preview, exact document bytes and remaining lockfile claims
  after each step. A competing plan made before the first removal must return
  `stale` without changing the project.
  The other 48 paths review an edited, reformatted or missing value with one
  or both owners present. An unrelated whitespace change must invalidate the
  approval. After restoring the reviewed bytes, the runner applies the choice.
  Choosing `local` and then manually restoring the incoming value leaves it
  under project control. Choosing `registry` gives Regpick the same bytes to
  manage. Only the latter value should disappear with the final owner.
  For file updates, two lockfile keys share one display name. The model checks
  that a second owner can claim the path only after a separate release and
  rejects two logical names for the same physical file in a single update.
- **Packages.** Components `a`, `b` and `c` require `1 || 2`, `2 || 3` and
  `1 || 3` of the same package. Only `b` needs it at runtime. Every pair
  has a common version. All three together must be rejected.
  The runner collects seven batch previews in each of four projects. One
  has no declaration, two have different optional overrides and one pins
  major 3. The model checks acceptance, which dependency section to use
  and whether each proposed range admits the expected samples from
  `0.2.3` through `4.2.3`. These samples do not cover all SemVer ranges.
  The runner then replays 57 individual additions and removals, keeping
  one project open for each manifest. After a conflict it can remove one
  owner and retry the blocked addition in the same project. It checks
  the retained requirements, conflict reports, component files and
  unchanged `package.json`. Adding whitespace to the manifest must
  invalidate an approved addition. These offline projects never run
  a package manager.
- **Project manifests.** The runner replays 44 decisions through the
  Project API. It checks which root `package.json` supplies the declarations
  after creation, conflict resolution, update or merge. A second owner
  can still need a declaration when the first changes or removes the file.
- **Package managers.** A second component supplies a lockfile at the
  project root, in a subdirectory or in a component the user skips. The
  runner inspects 75 plans covering the built-in detectors, a custom
  detector, an explicit manager, offline mode and an already satisfied
  dependency. It never runs the generated commands.
- **Skipped files.** A partial installation leaves one local file untracked.
  The registry can omit the path for a revision and offer it again. The
  user can delete the local file. The model checks the next `add` or
  `update` with and without `--overwrite`. The runner captures previews
  after an interactive add decision and replays 48 histories starting
  with an update decision or the configured skip policy. It compares
  file contents and ownership after installation and removal.
- **File decisions.** Two roots share a dependency. One also needs a
  component with two conflicting files. The model checks either answer
  order, a skip after an earlier decision and the difference between
  introducing a component and updating an installed one. A group can
  include a third conflict in a dependency that becomes unnecessary.
  The runner applies 48 plans in temporary projects and checks the new
  files, retained records and requested packages. Only the surviving
  decisions may appear in a replayable reference.
- **Portable originals.** A partial add skips an existing file while
  installing a sibling. The first file can be local, private, portable or
  missing a recorded hash. The model also checks loss and corruption of
  a portable original. The runner replays 36 plans on clean and edited
  files, checks which bytes reach the shared store and previews the next
  merge when a verified original is available.
- **Lockfile publication.** The runner uses 13 CLI scenarios to check
  portable originals between saving them and publishing the lockfile.
  A missing or corrupt original must leave an add or update recoverable,
  including a partial add that retained an older file. Tracking must
  leave the previous state intact when an original changes or a pending
  journal appears. The runner checks the actual rollback on the next
  command and verifies that the external edit survives.
- **Three-way merges.** Two different edit histories can produce the same
  revision of a repeated block. The model checks that an automatic merge
  preserves the edited line under both histories. An ambiguous position or
  possible deletion requires a decision. A uniquely shifted line or an edit
  outside the block can merge. The runner replays 18 distinct inputs with
  local and registry edits exchanged and checks the written bytes and the
  next comparison hash.
- **Review roster.** Two projects may return identical summaries. The CLI
  must reject a repeated file, a link to it or an alias of the same installed
  registry in one checkout. Repeated JSON fields in a roster or candidate
  invalidate the input. A malformed summary leaves a visible incomplete row.
  A local configuration that writes a fresh report must leave the collector's
  original observation of a missing or failed job intact.
- **Readiness evidence.** The preview and inspection can arrive in either
  order. The model combines seven previews with ten inspection outcomes using
  the public review API. It covers a new dependency, a partial selection,
  mismatched projects and contradictory compiler and merge results. A merge
  requires evidence of a local edit to the file in question. An
  explicit failure must still block review when another check is missing.
- **Target layout.** The model checks 17 histories involving a file and
  a path below it. A missing file can still have an owner. The runner tries
  both path orders, a directory link, a second registry, tracking and a shared
  document. It also checks that detaching a file or removing its last owner
  permits a valid move.
- **Directory imports.** Eight relative specifiers each have five possible
  providers. The model pairs registry validation with consumer planning in
  either order. The runner checks each fixture with Node's CommonJS resolver
  in a separate process, without the test runner's TypeScript loader.
- **Legacy recovery.** The runner builds old v5 records for a file and
  a path below it. The model checks agreement between status and doctor,
  the removal preview, retained owners and local edits. It also checks
  dependency refusals and stale approvals after a path becomes accessible.
- **Directory links.** The runner redirects a link between planning and
  application, after a first write, during sync or after publication of a
  second file. It checks creation and replacement, including rollback at
  the original physical path and preservation of the other directory.
- **Plan drift.** For add, update, track and removal by name, the runner
  saves an approved reference, changes one of six inputs and either keeps
  the change or restores the original bytes. It checks the receipt and all
  project files, including unrelated edits and a newly discovered config.
- **Concurrent writers.** A child CLI pauses after publishing a file,
  the lockfile or the commit marker. A second process tries an approved SDK
  operation against the same checkout. The first process then finishes or
  exits abruptly. The runner checks the project lock, journal, recovery and
  replay, both with a direct path and with a directory link.
- **Recovery interleaving.** A CLI exits after committing files. The runner
  edits the second target before rollback, between two changes or immediately
  after the second change. Creation, replacement and deletion each have a
  clean run. After a conflict the runner retries with the edit still present,
  then saves it separately and completes recovery.
- **Dependency closure.** Two acyclic releases can form a cycle when an
  update retains a dependency. The runner tries six installed graphs and
  four choices, including an explicit exclusion, skipping a component and
  keeping a local file. It checks the dependent, an independent root, the
  transitive dependency and its registry identity.
- **Schema evolution.** The model receives an update preview and a doctor
  report in either order. The runner feeds ten variants of each document
  through the public result reader and the release evaluator. Only a
  current project with a clean inspection can pass. The cases include
  contradictory counts or findings, unknown fields, future versions,
  repeated keys and malformed UTF-8.
- **TypeScript previews.** The model combines three destination names,
  three consumer paths and four changes. The runner checks an existing
  consumer and a joint write, installs the file in a temporary project,
  then compares the preview with a fresh compilation. The cases include
  breaking and repairing a caller, creating a nested module and resolving
  `../base` from the root selected by a tsconfig glob.
  To repeat the same model with TypeScript 7.0.2, set
  `REGPICK_TEST_TYPESCRIPT_7` to the absolute path of the installed
  `typescript` package in a trusted, separate directory and run
  `npm run verify:formal -- overlay program-coverage`. This variable only
  affects the verification probes.
- **Program coverage.** The model combines four configurations, four ways
  to reach or omit a proposed type and two possible definitions. It checks
  the update preview, the review and the approval token against
  `tsc --noEmit --listFiles` after applying a separate plan in a temporary
  project. An excluded global declaration can hide a missing type if the
  preview changes the program's roots. Imports and triple-slash references
  must still work when a glob omits the provider.

These checks cover the listed inputs and transition boundaries. Filesystem
calls within a transition, arbitrary process schedules, package manager
effects and other project sizes remain outside the models. Keep the end-to-end
tests for actual CLI operations, path handling and failure injection.

### Investigate a failed check

The runner prints the action sequence and state values for an unexpected
invariant violation. Reproduce the sequence with the corresponding model
name and add a regression test against the affected service or CLI command.
An `SDK diverged` error identifies the operation and review conditions or the
document type, ownership and local changes. For packages, look for the
manifest, installed components and requested operation. The nested error
shows the failed check.
A line starting with `Control caught` reports an expected violation. Each
invariant must catch its own deliberate fault in an in-memory copy of the
transaction policy or probe results. No source file is modified.

When changing a model, review the action arguments, minimum state count,
required reachable states and control faults in `verification/verify.ts`.
Use literal unions or booleans for action parameters so the checker enumerates
the intended values. The runner rejects missing actions, skipped exports,
unexpected constraints, warnings and unfinished searches. It also checks the
`notes` and `exportCounts` diagnostics exposed at runtime by the pinned
`tla` version. Recheck those fields when upgrading. Run the npm script to
include the probes, coverage checks, disk replay and controls.

## Verify a release

Use the [manual promotion workflow](../.github/release/README.md) with
the **Project checks** run ID for a successful main push. It requires the
corresponding **Rust and Verus** result. The read-only dry run is the
default. A separate authorized run promotes all verified native archives
before the universal package.

After publication a separate read-only job checks out the released commit,
waits for the public npm dist-tag and runs `npm run test:package -- --published`.
This mode installs `regpick@latest` into a fresh consumer with a new npm cache
and lifecycle scripts disabled. It compares the installed package version
with the checkout before executing any Regpick commands. A mismatch fails
the job. It cannot undo a publication.

### Compare the published archive with the tag

The following single-package rebuild is historical. Native builds use the
six reviewed tarballs and `SHA256SUMS`. Audit those directly against npm
with `node .github/release/archive.mjs audit 0.100.0`. A rebuild from an
arbitrary local system can have different native dependencies and bytes.

Run `node .github/release/archive.mjs audit 0.99.1` to check the release
archive against its SHA-256 file, npm integrity and the public npm download.
This command only reads published data.

To compare the npm archive with a clean build, start in the repository
with the release tag available. This example reproduced the 0.99.1
archive on Linux with Node.js 24.22.3 and npm 11.19.1.

```bash
(
  set -e
  work=$(mktemp -d)
  npm pack regpick@0.99.1 --ignore-scripts --pack-destination "$work"
  umask 022
  mkdir "$work/source"
  git archive v0.99.1 | tar -x -C "$work/source"
  cd "$work/source"
  npm ci --ignore-scripts --no-audit --no-fund
  npm run build
  npm pack --ignore-scripts
  cmp regpick-0.99.1.tgz ../regpick-0.99.1.tgz
)
```

`cmp` exits with code 0 for identical bytes. If it reports a difference,
compare the extracted files and their modes. With a private umask of
`077`, all 112 files had matching contents but different permissions in
the tar header. Tool versions can also affect the archive.

### Check published buttons in Chromium

The optional [browser test](../verification/browser-buttons.mjs) renders
three public components with their own `cn` helpers. It uses a temporary
React app, a small Tailwind utility set and a local registry for each pair.
Install the tools in a separate directory and use a local Chromium executable.
To test a source build, replace `regpick@0.100.0` with both checked local tarball
paths, the universal package and the matching platform package.

```bash
tools=$(mktemp -d)
npm install --prefix "$tools" --ignore-scripts --no-audit --no-fund --save-exact \
  regpick@0.100.0 esbuild@0.28.2 playwright-core@1.66.1 typescript@6.0.3 \
  react@19.3.1 react-dom@19.3.1 @types/react@19.3.4 @types/react-dom@19.3.0 \
  @base-ui/react@1.9.0 @radix-ui/react-slot@1.2.4 radix-ui@1.4.3 \
  class-variance-authority@0.7.1 clsx@2.1.1 @ngard/tiny-isequal@1.1.0 \
  tailwindcss@4.3.5 tailwind-merge@3.7.1
CHROMIUM_PATH=/usr/bin/chromium node verification/browser-buttons.mjs "$tools" \
  --fetch --output "$tools/results.json"
```

`--fetch` reads just the button and utility module from each pinned GitHub
commit. For an offline run, replace it with `--sources /path/to/checkouts`
containing Git repositories named `shadcn-admin`, `next-shadcn-dashboard-starter`
and `tweakcn` with the referenced blobs available. Both modes check SHA-256
before compiling third-party code. Review the files and hashes together when
changing a pin. The optional JSON output requires a new filename.

| Button source | Original padding per side | Original height |
| --- | ---: | ---: |
| [shadcn-admin](https://github.com/satnaing/shadcn-admin/blob/62734d4c33633f6a81a507d5f64ce6e704d61ef9/src/components/ui/button.tsx) | 16 px | 36 px |
| [next-shadcn-dashboard-starter](https://github.com/Kiranism/next-shadcn-dashboard-starter/blob/52ff8c144d8c169be7f9f1d242bd0caec0d05b2f/src/components/ui/button.tsx) | 10 px | 32 px |
| [tweakcn](https://github.com/jnsahaj/tweakcn/blob/a3b47b37cba97dd637de517aab52c45ec0f83456/components/ui/button.tsx) | 16 px | 36 px |

Check the original button, a local change to 20 px of padding, a reviewed
44 px height update and a blocked padding update. At every step the test
checks TypeScript, rendered dimensions, accessible names, focus, keyboard
and pointer activation and disabled behavior. It also checks the proposed
patch and the files on disk after each approval or rejection. The reviewed
update should change only the button, the lockfile and one portable original.
The host app and both registry updates are controlled examples. Run the
full application's own tests before rollout and keep these trials out of
[team measurements](../examples/pilot/README.md).

### Replay historical button changes

Use the same tools directory as above with Regpick 0.100.0. Add `--history`
to start with each button's previous revision. The script checks the
earlier SHA-256 and uses that file only
as merge input. It never imports the earlier component.

```bash
CHROMIUM_PATH=/usr/bin/chromium node verification/browser-buttons.mjs "$tools" \
  --fetch --history --output "$tools/history.json"
```

In each project the test changes the original default padding from `px-4`
to `px-5` and offers the newer public component as the update.

| Button | Local line | Incoming lines | Reason for review |
| --- | ---: | ---: | --- |
| shadcn-admin | 23 | 24–27 | Overlapping edits |
| next-shadcn-dashboard-starter | 23 | 23–33 | Overlapping edits |
| tweakcn | 24 | 26–27 | Adjacent edits without an unchanged line between them |

The test rejects an attempt to apply each blocked plan, then makes an
explicit decision in the fixture. It keeps the new implementation with
20 px of default padding. A second comparison must show only that padding
difference. The Project API accepts the reviewed local file, updates the
lockfile and saves the incoming original. The next controlled height update
must merge using that original. Chromium checks the reviewed file, the
merged result and the file after the next rejected update.

### Verify an npm candidate separately

Before a candidate publication, record the exact stable version from
`npm view regpick dist-tags.latest`. Retain the reviewed prerelease tarballs for
the CLI and this host together with their `.tgz.sha256` files. The checksum file contains the
SHA-256 digest, two spaces and the archive basename. Use the same registry
for publication and verification.

Once an authorized release has assigned `next`, supply the saved stable
version and the **exact** candidate archive. Substitute your own values for
these illustrative versions.

```bash
npm run test:package -- --archive /path/to/regpick-1.0.0-rc.1.tgz --verify-next 0.100.0
```

This mode checks `next` and `latest` before the install. It installs
`regpick@next` into a fresh consumer with lifecycle scripts disabled and
compares both installed versions and their npm integrity with the reviewed archives
before executing the CLI. A successful run rechecks both tags at the end.
It makes no registry writes. Investigate any mismatch before promotion.
The checks cover the sampled tag values and cannot verify publisher
permissions or detect a temporary tag change between reads.

The normal release workflow continues to verify `latest`. Keep private
`pack:preview` snapshots local. They are for installation tests only.

## Test a local archive

To share a test build, run `npm run pack:preview` on a clean commit. The
script rebuilds the launcher and native executable and writes two private
versioned tarballs with SHA-256 checksums under `dist-preview/`. The private
version includes the OS, CPU and commit. The adapter requests only the
matching platform package. Install both local tarballs together in a fresh
consumer with `npm install --ignore-scripts` and keep them at the same
paths for `npm ci`. Use a separate output directory per build with
`npm run pack:preview -- ./artifacts`. It leaves the checkout version and Git
tags unchanged. On POSIX, the script normalizes permissions in the temporary
copy so the installation umask for bundled licenses does not change the digest.
It refuses to replace a different archive for the same commit in the output
directory. Check the actual archive with
`npm run test:package -- --archive ./dist-preview/regpick-VERSION.tgz`,
using the generated filename.

The public build declares all five native targets. Testing just the public
JS archive or a single public pair before publication can produce a lock
with missing targets. npm 11.19 can accept the install and then refuse
`npm ci`. The combined CI test serves all six archives through a local
registry. It checks each locked version and integrity field and reinstalls
with optional dependencies disabled and enabled using the same lockfile.

To run the website walkthroughs with the same private archive, build the
website and pass an absolute path to the archive. This tests the getting
started demo, the local merge in `HOW_TO.md` and Git tracking in temporary
projects.

```bash
npm run docs:build
npm run test:demo --prefix website -- --archive /absolute/path/to/regpick-VERSION.tgz
```

## Publish to npm

Follow the [release checklist](../.github/release/README.md). Configure
[npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) for
every package. A local checkout and private previews are unsuitable for
publication. Verifying prepared bytes cannot confirm access to a scope.

## Schemas and documentation

Edit the [configuration](../regpick.config.schema.json) and
[registry](../regpick.registry.schema.json) schemas directly. Their tests
compare example inputs with the Rust loader and validator. After changing
the [result contract](../src/contract/results.ts), run `npm run schema:generate`
to update the public JSON schema and SDK result declarations. Tests check
them against packed manifests and actual CLI responses.

The documentation site uses Astro 7 and has a separate lockfile. Use Node.js 24 for this workflow.
Run `npm ci --prefix website` and `npm run docs:dev` from the repository root.
When Astro starts in the background, use `npm --prefix website run dev -- status` to check the server
and `npm --prefix website run dev -- stop` to stop it.
Use `npm run docs:build` to build the static site and check local links and section anchors.
