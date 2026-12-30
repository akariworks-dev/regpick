---
title: Architecture
description: How the native CLI and JavaScript SDK share planning, approvals and recovery in Rust.
---

This page describes Regpick 0.100.0. See the 0.99.1 notes for the [earlier TypeScript architecture](https://github.com/akariworks-dev/regpick/blob/eac575e459ee54d2b7532c31f32c245ad11b314c/website/src/content/docs/architecture.md). A project
can cross that boundary without converting a compatible v5 lockfile. Finish
pending operations with the version that started them before upgrading.

## Project operations

A CLI invocation and an SDK call enter the same library. Both compute the
same changes and bind a write to the same project evidence.

```text
native terminal          npm launcher          JS/TS SDK
      |                       |                    |
      +-----------------------+--------------------+
                              |
                   regpick-cli executable
                  argv / v1 worker protocol
                              |
                         regpick-core ------- JS extension host
                         /           \        (when requested)
                 regpick-merge        |
                         \           /
                        regpick-policy
                      Rust checked by Verus
```

The CLI owns argument parsing, terminal interaction, rendering and process
exit codes. Its guided prompts use `cliclack`. The core accepts typed
operations, including optional interaction and extension capabilities.
A Rust caller can use `Project::open` with neither capability. This is how
the library tests plan, approve and apply changes without a terminal or a
JavaScript runtime.

The npm launcher and SDK resolve the platform package from their own
installation. They check its version, OS, CPU, libc, protocol and executable
digest. The package manager handles distribution and tarball integrity.
A missing or incompatible binary stops the operation. The launcher never
looks for an alternative `regpick` on `PATH`.

Regpick targets Linux x64 and arm64 with glibc and OpenSSL 3, macOS
x64 and arm64, and Windows x64. Direct native use supports JSON settings,
local and remote registries, shadcn, previews and writes. Use the npm
entry point with Node.js 24+ for executable configuration, JS plugins and
the project TypeScript compiler. Git history and package installs need the
corresponding tools.

### Planning and conflict decisions

Use [the Node.js client](/commands_stories/#plan-from-nodejs) for public
read operations. `openProject` provides plans, candidate previews and
conflict reviews. A reader cannot invoke the writer through the query
protocol. The separate `regpick/write` entry point exports `openWriter`.
The SDK snapshots arguments before asynchronous work and exchanges JSON
with one native process per request. Review and plugin helpers keep their
synchronous public operations. A blocking call also blocks the caller's
event loop.

A simple safe update has four steps.

1. Plan an update or inspect a candidate. A candidate comparison can
   describe conflicts but cannot authorize a live write.
2. Resolve a `needs_decision` draft using its current question IDs. Keep
   the complete replay request and earlier answers. Skipping a component
   can remove its now-unused dependencies and their questions. A document
   decision may concern several remaining owners.
3. Review the `ready` view, the exact package commands and the reference.
   Preserve `version`, `request`, `answers` and `planId` together. A hash
   by itself cannot recover a manual choice. An unchanged or stale result
   grants no write permission.
4. Pass that reference and explicit consent to `openWriter().apply`.
   Review the resulting receipt before taking another action. A missing
   consent or unapproved required installation stops the operation before
   file changes. Use `--expect-plan` with the CLI to check a plan the
   command can reproduce. Do not copy just the ID of an interactive draft.

An agent can persist a reference as data. It should acquire fresh approval
after drift and keep package execution permission separate. Never retry
blindly after a lost response. Check the files, lockfile, pending journal
and package state first. `regpick/result` distinguishes malformed JSON,
unsupported schema versions and invalid results. A structurally valid
report is evidence provided by its producer. It cannot establish that the
producer is trustworthy.

### Project inputs

The core observes source bytes, destinations, configuration, installed
state, package metadata and plugin identity where applicable. It checks
aliases and collisions across selected and retained owners. A write
reconstructs the plan with the writer lock held. Before publication,
Regpick rechecks relevant input locations and file hashes. Even a change
outside the selected member of a shared document can invalidate approval.

`track --from` reads regular Git blobs without checking out code or
executing historical modules. The historical layout determines installation
paths. Only the live `components.json` can supply registry endpoints. A
missing inherited compiler preset cannot be filled with newer working
tree contents as historical evidence. Tracking preserves local edits and
writes metadata and requested originals only.

### Write sessions

Regpick coordinates writers with a project lock. Interactive operations
check the lock and approved evidence after a decision. A project writer
encountering an existing journal returns `recovery_required`. Read-only
operations do not attempt recovery. A recovering CLI writer checks
journal, backups and project state before changing files. A separate
editor, a plugin or another program can still modify the filesystem.

### Project state and persistence

`regpick.lock.json` v5 records component identity, hashes, dependency
relationships and ownership of shared resources. Save transformed
originals privately or use portable originals in `.regpick/bases`.
An original must match its recorded digest before it can support a merge.
A hash alone cannot recover lost text. The pending journal and temporary
backups serve a different purpose. Keep both until recovery is complete.

## Registry reads and cancellation

Regpick reads native catalogs and shadcn-compatible items into one plan.
It checks dependencies, detects cycles and resolves file placement before
writing. Up to eight file requests share a bounded window. The core
consumes results in input order. A failure during installation cancels
the remaining requests. Validation can report multiple problems.

The synchronous core creates a Tokio current-thread runtime on demand for
HTTP and process pipes. In an asynchronous Rust application call the
synchronous API on a blocking worker and scope cancellation to the
operation. Different clients have independent cancellation tokens. Git
and other direct children are stopped and reaped during cancellation.
External programs can create their own descendants.

## Cancellation during a write

The project SDK leaves a pipe open after sending a request. Closing it
withdraws permission to continue at the next cancellation boundary.
An abort during planning can stop before file changes. An interrupted
write may leave a journal. Once the files and lockfile are committed,
stopping a package manager does not undo them. A `packages_failed` receipt
can carry `UserCancelled` and the committed plan ID. Inspect the package
manager's state, then follow the [recovery guide](/how_to/#recover-after-a-dependency-install-fails).

## Plugin validation and approval

The JS host loads project modules and calls configured functions. Rust
checks plugin descriptors, versions, resource claims, returned data and
the assembled plan. The compiler adapter overlays proposed text in
memory and asks the project's compiler to check it. An incomplete check
requires review. A passing type check cannot establish visual or runtime
behavior.

Executable configuration, package managers and plugins are trusted code.
Separate processes isolate protocol messages and failures. They share the
invoking user's privileges. A preview, an offline flag or cancellation
cannot constrain arbitrary code that opens its own files or connections.

## Resource ownership

Whole files, CSS variables and JSON properties have different identities.
A new file owner cannot silently take over an occupied destination.
A shared member can have several compatible owners. An unselected owner
can constrain a proposed update or removal. Regpick preserves unrelated
content and groups changes to a shared document before writing.

## Resource handlers

The document planner checks for conflicting claims, locates each member,
computes its ownership transition and renders one proposed replacement
per file. Both content and provenance matter. Removing the last owner of
a project-provided value differs from deleting an unchanged value
created by Regpick.

### Resource definitions

A trusted [resource plugin](/configuration_reference/#resource-definitions)
describes supported claims. Rust validates allowed paths, membership and
overlap. A callback has no operation in the protocol for directly committing
a proposal. Its own unrestricted JS side effects remain the plugin author's
responsibility.

### Resource contract tests

Use `npm test -- resourceContract` to exercise files, CSS, JSON and package
requirements together. Rust tests check overlap, source preservation,
adjacent deletions and restoring original bytes. The SDK and installed
consumer suites also exercise resource plugins, stale references and
manual choices shared across owners.

### Checking sequences of writes

[Try both ownership histories](/production/#remove-and-restore-the-radius).
The final bytes of a document can be identical even when one history
requires keeping a property and another requires removing it. The bounded
models explore ownership, interrupted transactions and restart. A separate
Rust probe executes production decisions on real files. The models include
intentional faults to check that the assertions can detect incorrect
outcomes.

## Execution plans

The project planner computes file changes, member claims, originals,
lockfile changes and any dependency commands together. A deterministic
digest covers the operation and its evidence. Display settings such as
diff rendering do not add permission. The offline result can defer
package commands. A required live command needs explicit permission.

### Recovery after an interrupted write

The writer records a journal, saves backups, applies files, publishes the
lockfile and only then invokes the package manager. Journal acknowledgements
are separate from file publication. A crash can occur between them.
See [recovery limits](#recovery-limits) for which bytes are admissible.
External paths and package manager effects require manual review.

## Shared declarations

Regpick treats a [CSS variable](/commands_stories/#shared-css-variables)
as a resource inside a file. The shadcn adapter maps light and dark tokens to
`:root` and `.dark`, and resolves the stylesheet from `components.json`.
Regpick 0.45.0 also accepts Tailwind v4 theme tokens in a single
`@theme` or `@theme inline` block. Regpick 0.51.0 and later support a single
`@theme static` block and light or dark selectors directly inside a top-level
`@layer base`. The editor checks uniqueness across the whole stylesheet.
Since 0.56.0 the two theme modifiers can appear together. The editor indexes
only direct declarations and leaves project-owned `@keyframes` blocks intact.
Layer placement and line numbers do not change resource identity. Approval
still covers all bytes of the stylesheet. The engine rejects different logical paths
resolving to the same file before editing shared documents.
Each lockfile component stores its own requirements and whether Regpick
created the corresponding declarations. The current lockfile stores both CSS and JSON claims.

The engine compares the old and proposed sets of owners, including owners
outside the selected update. A new owner can share the same value. A different
value requires agreement from every owner. A matching declaration found in
an existing project remains outside Regpick's control. A declaration can only
be deleted when the final requirement goes away and the original text still
matches. Locally edited declarations survive removal.

`native/src/documents` groups edits by file during planning.
The editor records source offsets, preserving unrelated bytes, comments,
line endings and a UTF-8 byte order mark. The writer rechecks the full file
hash and uses one conditional replacement and one backup per changed document.
A removal journal can contain both deletions and document replacements.
Only the former have a null after-hash. Recovery restores both through the
same journal. The review summary counts physical writes and omits individual values.

This is an internal operation. Sources, transforms and resource definitions remain independent
of the journal, deletion rules and write permissions. A future resource type
will need its own evidence for safe adoption, replacement and release before
it can use this write path. The lifecycle tests live in
`src/__tests__/e2e/cssVariables.e2e.test.ts`.

## JSON properties

[Shared JSON properties](/registry_format/#shared-json-properties) use the
same ownership rules as CSS. The shared policy in `native/policy`
decides whether an incoming value can replace the existing one. The JSON
handler supplies scalar equality and an exact serialized representation.
For example, `8` and `8.0` compare equal as numbers. The latter counts as a
local edit to a value that Regpick wrote as `8`.

The host checks `install.jsonTargets` before reading the requested document.
`native/src/documents/json.rs` finds offsets in an immutable parse tree,
checks for duplicate keys and combines adjacent deletions. The project
writer receives one checked replacement per document. The approval digest
includes the original and proposed hashes, so even an edit to an unrelated
property invalidates an approval.

A JSON null is a value. Removing a property is a separate action. The
public review exposes locations, actions, owners and optional patches.
The writer receives the checked replacement for the entire document.

Lockfile version 5 records both JSON and CSS claims. Regpick 0.100.0
keeps version 5 when the last owner leaves. See `src/__tests__/e2e/jsonProperties.e2e.test.ts` for combined
updates, interrupted writes and recovery.

## Where a change belongs

| Change | Implementation | Checks |
| --- | --- | --- |
| Detection, planning, recovery, state, registry and document changes | `native/src` | Rust unit, property, integration and failure tests |
| Diff search, line interning, merge orchestration | `native/merge` | Rust properties and deterministic work limits |
| Safety decisions over supplied evidence | `native/policy` | Verus contracts and Rust tests |
| Commands, signals, prompts, protocol and output | `native/cli` | Terminal, exit code and SDK comparisons |
| SDK value conversion, configuration modules, compiler, plugins | `src` | Vitest and installed consumers |
| Cross-version projects and interleavings | `verification` and `native/tests` | Reference CLI, model exploration and restart tests |

## Services by command

`list` and `validate` read registries. `status` and `doctor` inspect the
project. `add`, `track`, `update` and `remove` share planning and explicit
approval paths. `review` combines machine-readable evidence for multiple
projects. `pack` validates an authoring build before publishing a local
candidate file. `demo` exercises a temporary project. `create` writes a
starter only after checking its destination. See the [command guide](/commands_stories/).

## Keeping package decisions consistent

The core intersects package requirements, considers retained components
and analyzes the selected manager and its inputs. A package change can
invalidate a reviewed plan. The receipt distinguishes installed, deferred
and unnecessary commands. A failed command after file publication needs
manual reconciliation. Removing a component leaves installed packages in
place.

## Installing and updating components

A planner selects eligible roots and orders their dependencies. Exclusions
and manual skips are checked against the closure of remaining roots.
Transformed incoming files are compared with the installed state and
the current working tree. A removed or modified local file can require
a decision. Regpick rechecks the proposal before publishing and retains
verified originals for a subsequent merge if requested.

## Recovery limits

Regpick stages each file replacement in its destination directory. The whole operation spans several files and can
stop between steps. Only one writer per project can run at a time. A concurrent writer fails before reading state. Retry it after the first command finishes. The project lock uses a unique process marker in `.regpick-lock`. A later writer can reclaim it if the local owner is no longer running. A lock from another host requires manual verification. Read-only commands such as `list` leave the journal alone.

After review and at transaction boundaries, Regpick checks the identity of
the lock directory and its process marker. A copied marker in a replacement
directory cannot authorize the next step. If verification fails, Regpick
stops and leaves any pending journal for recovery. These checks do not
prevent another process from changing files during an individual step.

Rust uses `persist_noclobber` for new files. It fails if another writer
created the destination first. The exact publication mechanism depends
on the filesystem and OS. On Unix, replacements preserve the ordinary permission bits. Before replacing a state file,
Regpick compares its current bytes with the hash from the last read. A
lockfile migration or a formatting change can produce different bytes even
when the decoded values agree. Regpick cannot lock out editors between the
last hash check and a rename. Avoid editing files during an installation.

For CLI commands that allow recovery, `native/src/transaction/recover.rs` checks
`.regpick-journal.json` before starting new work.

| Last completed step | Required lockfile state | Next action |
| --- | --- | --- |
| `write_journal` | Original bytes or original absence | Check the entire rollback, then restore overwritten or deleted files and remove newly created files. |
| `commit_files` | Original state or exact planned bytes | Check the entire rollback and restore files. Restore the original lockfile state if needed. |
| `commit_lockfile` | Exact planned bytes | Keep committed files and lock records. Warn if dependency installation may be incomplete. |
| `reconcile_deps` | Exact planned bytes | Clear the remaining journal. |

Before changing the first file, recovery checks every rollback destination,
the checksums of the files it would remove and the backups it needs to
restore. A file already in its original state needs no backup. Two entries
that resolve to the same destination stop recovery. For example, if the
last generated file contains local edits, the first overwritten file
remains untouched until you resolve the conflict.

Regpick checks each destination again when it acts on it. An edit to the
journal or lockfile between two restores or deletions stops the next one.
If an editor changes a later file during rollback, earlier files may already be restored.
Keep the journal and backups, copy your local edits to a separate location
and compare the checkout with a verified checkpoint. Retry only after
reconciling the changed files and lockfile. Regpick skips originals already
restored on the previous attempt.

A new journal records the lockfile path under the physical project directory.
Recovery accepts aliases of that directory and stops if the journal belongs
to another project. Preserve the journal and backups if the original directory
is unavailable. Moving the journal to a checkout with matching files does
not authorize rollback there.

Within a running command, Regpick compares the journal ID and a hash of the
bytes it read or published before advancing a step, publishing the lockfile,
starting package installation or starting cleanup.
Even a formatting change can stop the command. The hash is held in memory.
After a restart, the CLI validates the journal on disk and checks it against
the project. Preserve any journal you suspect was modified for manual review.

A failed rollback leaves the journal in place and stops the command. Regpick
keeps private copies of overwritten project files and the original lockfile
in the system temporary directory until cleanup. Retry from the same project
with the same temporary directory.

The native engine validates the same transaction format as 0.99.1 on write and recovery. Each new file must have exactly one checksum. Missing or extra hash entries, duplicate file names and unknown steps stop recovery before rollback or cleanup.
The four steps are `write_journal`, `commit_files`, `commit_lockfile` and,
when installing packages, `reconcile_deps`. Finish pending operations with
the CLI that started them. Older CLIs cannot read the new transaction marker.

Every journal records the planned lockfile hash. Only an initial `add` can
declare the lockfile absent. In that case the journal must omit both the
original hash and the lockfile backup. All other transactions require both.
A target can appear only once across new files and backups, even when two
paths such as `a.ts` and `./a.ts` resolve to the same location.
Before a full rollback, Regpick checks the current lockfile against both hashes.
If the original is already in place, recovery skips the rewrite. If the planned
replacement is in place, Regpick verifies the backup checksum and compares its
decoded contents with the journal before touching project files. It restores
the original bytes, preserving key order, whitespace and the lockfile version.
A missing or corrupt copy stops recovery when that copy is needed. A third
version, even a formatting-only edit, also stops recovery. Back up your work
and review the journal before retrying.

If the project started without a lockfile, rollback removes the first lockfile
only if its bytes still match the interrupted write.

Regpick refuses to delete files without checksums. External files and package manager operations require manual review.

Removal records the original file hash and permissions, with `after: null`
for a planned deletion. Before deleting the file, Regpick rechecks its path,
permissions and content hash. A permissions change after the backup stops
removal and leaves the journal for recovery. Recovery rejects a deletion
record with missing permissions. On write and recovery, each deletion must
match one file and its checksum in the embedded lockfile. A missing checksum,
multiple claims on the same path or a path skipped by its owner stops the
operation. These checks detect inconsistent records. They cannot authenticate
a journal whose contents and embedded lockfile were both replaced.

Recovery publishes a missing file from a complete staged copy. An
unexpected destination stops it. The historical npm writer could stop
between creating a hard link and removing its temporary name. Recovery
checks the specific name derived from the journal ID and verifies it
still points to the same file before removing it. Unverified temporary
names are left for manual inspection. Never remove backups to force a
retry.

Keep existing work in version control. The update planner compares transformed
registry content with the last installed hash and the current file. Interactive
review and `--diff` use the same patch generator. Skipping a component
recalculates the selection through unchanged dependencies before checking
ownership and package requirements. A batch update stops on conflicts unless
the user explicitly passes `--overwrite`.

### Unsupported recovery journal

A backup in a journal must be v5 even when the current lockfile is already v5.
Both 0.99.1 and the native engine require `currentStep` to be `transaction`. A journal
from 0.78.0 can have `currentStep` set to `write_journal` even after the
component files have been committed. This older marker stops recovery.
The same string remains valid in `lastCompletedStep` for a new transaction.

Keep the original project path and temporary directory. Save a separate
copy of the project, journal and backups. Use the exact CLI that began the
operation to [recover the interrupted write](/how_to/#recover-after-an-interrupted-write).
For example, after a 0.78.0 installation stops just after replacing the
lockfile, use 0.78.0 to recover before upgrading. Compare the restored files
and lockfile with your checkpoint. Changing the marker by hand can lead to
an incorrect rollback. If the original CLI cannot recover, preserve the
failed checkout and restore a verified checkpoint in another directory.

## Three-way merge

Regpick compares the verified original, working copy and transformed
registry text. It preserves line endings. Greedy scans handle pure
insertions and deletions. Mixed edits use a bounded shortest-edit search
and reconstruct opposite extreme alignments. An uncertain line cannot be
used as an anchor. Overlapping edits, ambiguous placements and neighboring
changes without an unchanged separator may require review. The proposed
file contains merged bytes. The new installed hash and saved original
describe the incoming registry content, so later local edits stay visible.

The Rust engine allows 1 MiB and 20,000 lines per text and 2,048
insertions and deletions per side. These limits produce a completed
conflict. The v1 result and SDK question use `too_large` for byte or line
limits and `too_complex` for the edit limit. A different diagnosis changes
the approval ID. Upgrade strict JSON readers and CI collectors together
with the CLI. The search also shares
16,777,216 work units across both sides. A separate 30-second emergency
watchdog can abort an analysis. Exhausting the work budget or watchdog
prevents an approvable plan. An unavailable display patch never decides
the merge.

## HTTP cache

Cache entries are scoped to a digest of the absolute project directory.
Checksums cover keys and payloads. Accidental swaps or damage invalidate
the entry. A checksum cannot authenticate its publisher. The HTTP policy
checks freshness, revalidation, redirects and offline use. Explicit
`--cache` can write to a cache during a project preview.

## Measuring larger registries

See the [complexity analysis](https://github.com/akariworks-dev/regpick/blob/v0.100.0/native/PERFORMANCE.md)
and [Linux x64 measurements](https://github.com/akariworks-dev/regpick/blob/v0.100.0/native/MEASUREMENTS.md).
The pre-release builds checked 1,000-component updates faster than the
0.99.1 reference. Synchronous in-memory review through the SDK still took
longer. The npm launcher, standalone binary and SDK have different startup
costs. Compare the path you use. The historical measurements below predate
the shared engine.

### Large project measurements for the 0.77 candidate

See the [original results and workload](https://github.com/akariworks-dev/regpick/blob/eac575e459ee54d2b7532c31f32c245ad11b314c/website/src/content/docs/architecture.md#large-project-measurements-for-the-077-candidate).

### Path validation and earlier benchmarks

See [earlier validation and scaling work](https://github.com/akariworks-dev/regpick/blob/eac575e459ee54d2b7532c31f32c245ad11b314c/website/src/content/docs/architecture.md#path-validation-and-earlier-benchmarks).

## Architecture review after the transaction changes

The [earlier transaction review](https://github.com/akariworks-dev/regpick/blob/eac575e459ee54d2b7532c31f32c245ad11b314c/website/src/content/docs/architecture.md#architecture-review-after-the-transaction-changes)
records the TypeScript design and its failure boundaries.

## Foundations review before 1.0

The [foundations review](https://github.com/akariworks-dev/regpick/blob/eac575e459ee54d2b7532c31f32c245ad11b314c/website/src/content/docs/architecture.md#foundations-review-before-10) documents the
earlier release criteria. Regpick 0.100.0 adds compiled Rust policy,
a versioned SDK protocol and a five-target distribution gate.

## Architecture and API audit for 0.75.0

See the [0.75.0 audit](https://github.com/akariworks-dev/regpick/blob/eac575e459ee54d2b7532c31f32c245ad11b314c/website/src/content/docs/architecture.md#architecture-and-api-audit-for-0750).

## Architecture and API audit for 0.60.0

See the [0.60.0 audit](https://github.com/akariworks-dev/regpick/blob/eac575e459ee54d2b7532c31f32c245ad11b314c/website/src/content/docs/architecture.md#architecture-and-api-audit-for-0600).

## Verifying a change

Run `npm run check` for everyday edits and `npm run check:release` plus the
GitHub Actions matrix for a release candidate. The verification layers
answer different questions.

- Verus checks contracts on executable Rust policy. Examples include
  preserving a local selection, refusing stale writes, checking dependency
  closure, matching lines and handling interrupted publication under the
  stated assumptions.
- Bounded models explore finite interleavings and replay observations
  against real project operations.
- Rust tests and installed consumers check file operations, fallible
  inputs, terminal interaction, real interruptions and compatibility.

Proofs depend on the supplied evidence and explicitly modeled operations.
They do not prove filesystem behavior, hash correctness, plugin honesty,
compiler completeness, crash durability on every OS or absence of all
races with external programs. Keep backups and review the actual changes.
