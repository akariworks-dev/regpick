---
title: Road to 1.0
description: How Regpick will evaluate API stability, migration safety and documentation before 1.0.
---

[Regpick 0.100.0](/changelog/) includes a [production rollout guide](/production/) and checks for lockfile migrations and application readiness. Each stage has a concrete check to complete before the next release. Dates and version numbers for intermediate releases are open.

## Review foundations before freezing contracts

Use 0.78.0 as a reference for [compatibility experiments](/architecture/#foundations-review-before-10).
No pre-1.0 release sets a permanent compatibility floor. Decide separately
which saved records, callback protocols and reports to carry forward. Document
any cutoff before release. Older reports can be regenerated. A project with
unrecognized state or an unfinished journal must remain intact.

Before adopting a new writer, verify the first installation, recovery after
each commit step, shared ownership and local edits on all supported platforms.
Test rejection of unsupported formats independently from rollback. Review the API and command surface after those boundaries are
settled.

## Validate guided updates

Exercise [shared value review](/commands_stories/#review-shared-values) in projects with several owners. Verify that local overrides survive removal, that skipping a dependency excludes its consumers and that changing a document during review prevents stale writes. Package conflicts still require compatible requirements.

## Define the public API

The following scope is proposed for 1.x. Regpick is still on 0.x. Experimental interfaces may change before 1.0.

| Surface | Proposed compatibility commitment |
| --- | --- |
| [CLI](/commands_stories/) | Keep documented commands, long options and exit codes. Preserve preview behavior for `--dry-run`, `--diff` and `update --check`. Human-readable labels and help text can change. |
| [JSON results](/commands_stories/#read-json-in-scripts) | Preserve the meaning and types of `schemaVersion`, `command`, `status`, existing command fields, `error.code` and documented error details. Scripts should branch on codes, never on message text. |
| [Result reader](/commands_stories/#read-json-in-scripts) | Keep `parseRegpickResult` from `regpick/result`, its string and byte inputs and its result discriminants. A parsed report still requires a separate check of the command outcome. |
| [Configuration](/configuration_reference/) | Preserve the documented meanings and defaults of `registry.sources`, `registry.preferManifestTarget`, `resolve.targets`, `resolve.aliases`, `install.packageManager`, `install.overwritePolicy`, `install.jsonTargets` and `install.allowOutsideProject`. |
| [TypeScript client](/commands_stories/#plan-from-nodejs) | Keep `defineConfig`, `createRegpick`, their documented option types, read methods and result discriminants. Import through package exports. Internal filenames and bundle names can change. |
| Review | Preserve `summarizeUpdate`, `summarizeProject`, `summarizeCandidate`, `evaluateRelease`, `renderMarkdown` and `reviewTable` from `regpick/review`. Version summary formats separately from CLI results. |

**Experimental** features include `openProject`, `regpick/write`, `regpick/plugin`, resource declarations, `install.cssTargets` along with plugin reports and `--explain`. Plan IDs are opaque. Recompute a plan after upgrading, then review it before approving a write.

**Proposed deprecation policy for 1.x** — Announce a replacement in the changelog and mark deprecated TypeScript declarations with `@deprecated`. Keep the old form working through the rest of the major version. Document the migration before removing it in a new major. A breaking change to default JSON results also requires a new schema version. Diagnostics must keep JSON stdout machine-readable.

### Compatibility audit for 0.100.0

Regpick 0.100.0 exposes 25 JavaScript values and 69 type-only exports across five import paths. Review the [plugin migration](/configuration_reference/#migrate-unversioned-plugins) before upgrading.

| Import | Values / types | Decision |
| --- | --- | --- |
| `regpick` | 3 / 38 | Use `DocumentQuestion` for opt-in [document review](/commands_stories/#resolve-css-and-json-conflicts-in-nodejs). Validate JSON sources before merging. Retain parent files, package settings and executable modules because they have distinct loading behavior. |
| `regpick/plugin` | 7 / 9 | Keep the versioned source, transform and resource protocols. The helper version follows the kind of plugin. |
| `regpick/write` | 1 / 3 | Keep writes separate from planning. Recompute plan references after an upgrade. |
| `regpick/review` | 13 / 17 | Keep the exporters and renderers. [Require sufficient evidence](/commands_stories/#choose-a-review-summary) before accepting a release. |
| `regpick/result` | 1 / 2 | Read one raw CLI document with `parseRegpickResult`. Review changes to `ParsedRegpickResult` and `RegpickResult` together with the wire format. |

The registry and configuration schemas still match 0.99.1. The v1 result schema adds `too_complex` for an edit limit and `error.details.reason: "no_components"` for a candidate check of an empty project. Upgrade strict readers before changing the CLI. The v5 lockfile remains in use. A strict validator from 0.96.11 rejects the `blocked` and `path_conflict` results added in 0.96.12 for [inspection of older projects](/commands_stories/#recover-a-path-blocked-by-a-file). Keep the reader and CLI on the same release.

The packed consumer test compares three exports of the same current candidate. Only v3 includes external revisions. The v4 readiness collector remains separate because it can accept changes ready for review.

### Plugin compatibility before 1.0

Regpick 0.100.0 requires versioned plugins and direct module exports.
[Follow the migration guide](/configuration_reference/#migrate-unversioned-plugins)
before loading a project with these hooks. Compatibility tests below exercise
versioned sources, file transforms and resource definitions.

Use the [plugin contracts](/configuration_reference/#plugin-contract-reference)
as the review checklist for changes to `regpick/plugin`. The current 0.x
compatibility target covers documented calls with valid inputs. Check both
TypeScript compilation and the behavior of previously compiled JavaScript.
The order of transforms, the meaning of `null`, inline source loading and
ownership of valid claims are part of that review. Exact diagnostic wording,
callback counts during planning and plan IDs across releases are outside it.

Run `npm run build` and `npm run test:package`. The suite compiles consumer and plugin fixtures against the installed package. It exercises installation, rejection of stale approval after a resolver version change, update and removal. Unrelated local fields must survive. Test third-party plugins against their own dependency versions as well.

**Proposed change policy for 0.x.** Allow deliberate breaking changes during the foundations review. For an incompatible
callback protocol, introduce a new `apiVersion` and provide an example migration.
During alpha, document the replacement and test that retired configurations
fail with migration guidance. Once a contract is stable, follow the 1.x policy. A safety fix may immediately reject
previously accepted unsafe declarations. Document the rejected input and how
to correct it. Experimental exports have no fixed support period. Apply the
1.x policy above only to contracts explicitly promoted to stable.

### Check the current alpha contracts

After `npm run build`, run `npm run --silent audit:api`. It compares exported names, value and type classifications and three JSON schema hashes with `scripts/public-api.json`. To review an intentional change, run `node scripts/audit-api.mjs --snapshot` and inspect the differences before updating the file.

In the Rust checkout, `npm run test:package -- --compatibility` checks the installed package against the published 0.96.12, 0.97.0, 0.98.0, 0.99.0 and 0.99.1 archives. The test checks archive digests, verifies the registry and configuration schemas and compiles migration examples with older project, plugin, result and review inputs. The installed consumer fixtures exercise the current calls and compare runtime exports with declarations. Keep separate tests for behavior, exit codes and unintended writes.

[Regpick 0.100.0](/changelog/#regpick-01000) takes named review policies and uses operation-specific `ProjectPlan` types. Strict v1 JSON readers must recognize `too_complex` before the producer starts returning it. Recheck stale approvals after a changed merge diagnosis. The lockfile stays at v5.

## Verify upgrades and recovery

Regpick 0.100.0 reads and writes only v5. The CLI rejects v1–v4
and unknown versions before applying changes. A journal that embeds a
retired lockfile also stops recovery. Run `npm test -- src/__tests__/e2e/upgrade.e2e.test.ts`
to check rejection, local edits, dependency identity and interrupted v5 updates.

After building the CLI, run `npm run test:package` to exercise the installed
package. The first-install test stops an offline installation at seven points
while two components share CSS and JSON values. It checks rollback before
the lockfile commit marker and cleanup after it. The upgrade test repeats
the lockfile interruption with an existing v5 project and a locally edited
button.

The [dependency tests](https://github.com/akariworks-dev/regpick/blob/main/website/DEVELOPMENT.md#reproduce-interrupted-dependency-installs)
cover a malformed package, a stopped transfer and interruptions while
reading a package manifest or reporting success. They check the
[recovery decision](/how_to/#recover-after-a-dependency-install-fails),
load both packages and merge another update with an empty cache. CI uses
npm on Linux, macOS and Windows and repeats the applicable cases with pnpm,
Yarn and Bun on Linux. Test interruptions during a package manager lockfile
write and power loss separately.

### Check the lockfile before upgrading

Check `lockfileVersion` in `regpick.lock.json`. If it differs from 5, keep
the original checkout and its matching CLI. Save the full project, including
ignored files and originals. Finish any [interrupted operation](/architecture/#unsupported-recovery-journal)
with the CLI that started it. There is no automatic conversion in this build.
Never delete the file or edit the version to bypass the check. A new project
without a lockfile can start directly with v5.

### Migrate a v1 or v2 lockfile

This historical procedure applies only to earlier releases. Regpick 0.78.0
could read compatible v1 and v2 records. Regpick 0.89.0 could read v3 and
v4 and write v5 on an applied change. A preview or a no-op can leave the
old format in place. If preserving an older project, work in a separate
copy with compatible tools and verify the resulting version, ownership
and local edits before using this build. Never rely on preview flags in 0.22.0.

### Upgrade an existing project

1. Save a clean checkpoint or a complete backup, including local edits, `regpick.lock.json`, any portable bases, package manifests and package manager lockfiles. Pause other writers. If a journal is present, [check the interrupted operation](/how_to/#recover-after-an-interrupted-write) first.
2. [Install the chosen release](/getting-started/) and confirm it with `npm ls regpick --depth=0`. **Never rely on preview flags in 0.22.0.** That release can ignore them and write files.
3. Run `npx regpick doctor --json` and `npx regpick update --merge --check --json` separately. In CI, capture both outputs even on exit 1. Resolve missing dependencies and check file conflicts locally with `npx regpick update --merge --diff`. Use `--registry` when names repeat.
4. Apply the reviewed plan with the same selection and merge options. Check the [expected lockfile format](#review-the-lockfile-diff) for your CLI. Run the project tests and repeat the preview. Commit the lockfile with the project changes.
5. If verification fails, stop writes and preserve the failed copy for diagnosis. Restore the entire checkpoint in a separate directory, including the previous CLI version and matching lockfiles. Reinstall dependencies from the restored package manager lockfile and verify the project before resuming work.

### Review the lockfile diff

Regpick 0.100.0 requires v5 for every resource combination.
[Check the format](#check-the-lockfile-before-upgrading) before switching versions.
Previews leave the lockfile untouched.

Regpick 0.100.0 requires valid UTF-8 and unique JSON keys in lockfiles, journals and lockfile backups. A repeated key can hide an earlier file hash or ownership record. If you see `Duplicate JSON property`, preserve the original bytes before opening the file in a formatter. Compare the raw text with a verified checkpoint. For an interrupted operation, keep the journal and backups together and follow the [recovery guidance](/architecture/#recovery-limits).

`add`, `update`, `track` and `remove` always write v5. Check the records when removing an owner. The released claim should disappear and other owners should retain their records. Never edit the version number to force an older CLI to accept a newer file.

For a retained component, local extension fields on a CSS variable follow its stylesheet, selector and name. Fields on a JSON property follow its document and JSON pointer. Changing the value or reordering declarations keeps those fields. Renaming a member or moving it to another document creates a different identity. Keep a backup of local annotations before upgrading from a release that may have omitted them. Regpick cannot reconstruct fields that an earlier write already removed.

If the process stops during migration, follow the [recovery guide](/architecture/#recovery-limits). After a full rollback from a journal created by 0.72.0 or later, compare the restored lockfile with your checkpoint byte for byte. Recompute the plan before retrying.

## Test the documentation

Run the [getting started guide](/getting-started/) and [local merge example](/how_to/#try-a-local-update) in clean projects using the packed release. [Rehearse a lockfile migration](/production/#rehearse-a-lockfile-migration) and [check shared ownership](/production/#rehearse-shared-ownership). Verify the CI checks against a blocked release and restore a pilot project from its checkpoint.

**Ready when** every documented example runs with the packaged CLI and readers can verify the outcome from the files and output shown in the guide.

## Validate a release candidate

Record the stable `latest` version and the reviewed candidate archive before publishing under npm `next`. [Check both tags and install the exact candidate](https://github.com/akariworks-dev/regpick/blob/main/website/DEVELOPMENT.md#verify-an-npm-candidate-separately) separately from the stable release job. Invite users to test it on real projects and report differences between previews and actual changes. Document any remaining limitations.

**Ready for 1.0** when the compatibility checks pass, the release process can publish and install a verified package, and there are no unresolved issues involving data loss or unexpected writes.
