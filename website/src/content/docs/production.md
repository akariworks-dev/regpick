---
title: Roll out Regpick to a team
description: Adopt an existing component, rehearse shared ownership, check a private release in CI and restore a verified checkpoint.
---

Start with one application and a component whose local behavior you can test. This guide uses Regpick 0.96.12, Node.js 24 or newer and npm. Run commands in the package that owns the components. In a workspace, run dependency installation where the package manager keeps its lockfile.

## Establish a checkpoint

1. Record the current Git commit and inspect both staged and unstaged changes with `git status --short`. Save local work, including untracked files, in a private checkpoint. Run the application tests and record any existing failures.
2. Keep the corresponding registry revision, project configuration, plugin versions, package manager lockfile, `regpick.lock.json` and any `.regpick/bases` together with the source. Back up ignored local inputs separately. Check that you can build a second checkout before changing the first.
3. Review configuration and plugin code before running even a preview. Both can run JavaScript with your account's permissions. If a journal is pending, [handle the interrupted operation first](/how_to/#recover-after-an-interrupted-write).
4. [Install the exact CLI version](/getting-started/) on a migration branch. Check `node --version` and `npx regpick --version` in the package and in CI. Older clients such as 0.22.0 can write during previews.

| Starting point | First review |
| --- | --- |
| Customized shadcn files | [Verify the installation commit](/preview/#verify-the-original) with the original manifest and aliases. Track each installation group separately. Stop on `unverified`. |
| Existing Regpick lockfile | Run `npx regpick status` and `npx regpick doctor --bases`. Compare the component names, registry identities and originals with the checkpoint. |
| New private registry | [Validate the built items](/registry_format/#try-a-built-registry), review the target paths and choose a pilot item. Keep credentials outside manifests and reports. |

For a shared checkout, review the contents and redistribution rights of originals before choosing `--portable`. Commit the required originals with the lockfile. [Check them in a fresh clone](/preview/#check-merge-bases-in-another-checkout) where the author's private cache is unavailable.

If an input changes during confirmation, check the configuration, plugin paths, target files and package manager lockfiles. Review the new preview before approving it. If Regpick cannot verify the project lock, check for another writer before retrying. Keep any recovery journal and backups in the original checkout.

## Rehearse shared ownership

Use an empty disposable npm project with the verified CLI installed. Create `tokens.json` containing `{"theme":{"density":"compact"}}`. Save this as `regpick.config.json`.

```json
{"install":{"jsonTargets":["tokens.json"]}}
```

Save this as `catalog.json`. The utility keeps one tracked file through the entire exercise.

```json
{
  "items": [
    {"name":"label","files":[{"path":"label.ts","target":"src/label.ts","content":"export const label = 'Item';\n"}]},
    {"name":"button","files":[],"jsonProperties":[{"path":"tokens.json","pointer":"/theme/radius","value":8}]},
    {"name":"card","files":[],"jsonProperties":[{"path":"tokens.json","pointer":"/theme/radius","value":8}]}
  ]
}
```

Start with no Regpick lockfile in this disposable project. Keep existing project lockfiles intact.

Run one command at a time. Inspect `lockfileVersion` in `regpick.lock.json` and the contents of `tokens.json` after each step. The confirmations below apply only to this fixture.

```bash
npx regpick add ./catalog.json label --portable --yes
npx regpick add ./catalog.json button card --diff
npx regpick add ./catalog.json button card --yes
npx regpick remove button --yes
npx regpick remove card --yes
```

| After | Lockfile | Expected result |
| --- | --- | --- |
| Add label | v5 | Only the utility is tracked. |
| Preview button and card | v5 | Both documents remain byte-for-byte unchanged. |
| Add both owners | v5 | The radius is 8. Both components claim it. |
| Remove button | v5 | Card still owns the radius. |
| Remove card | v5 | The managed radius disappears. The original density and utility remain. |

### Remove and restore the radius

Repeat the last three commands in the same disposable project. Pause between commands to simulate a local edit.

1. After adding both owners, save a copy of `tokens.json`. Replace the working file's contents with the original `{"theme":{"density":"compact"}}`. Only the `radius` property should disappear.
2. Remove `button`. The radius stays absent. In `regpick.lock.json`, check that `components.card.jsonProperties[0].managed` is still `true`. Restore the saved copy of `tokens.json`.
3. Remove `card`. The restored value exactly matches the one Regpick created, so the radius disappears. Density and the label file remain intact.

Now restore that saved copy **before** adding both owners and repeat the same steps. The radius belongs to the project from the start. The entry for `card` records `managed: false`, and the restored radius survives the final removal. The [write checks](/architecture/#checking-sequences-of-writes) exercise both histories.

## Rehearse a lockfile migration

Work in a separate copy of the [checkpoint](#establish-a-checkpoint). Check `lockfileVersion` in `regpick.lock.json` before switching tools. Regpick 0.96.12 requires v5. For an older format, keep the matching CLI and [review the migration path](/roadmap/#check-the-lockfile-before-upgrading). Changing the version number by hand can hide incompatible records.

For a v5 project, run `npx regpick doctor --bases` with the current CLI and repeat it with the new CLI in the copy. Compare the owners and originals with the checkpoint. Resolve any issues before applying [one reviewed update](/roadmap/#upgrade-an-existing-project). Inspect the lockfile diff, verify that local edits survived and run the application tests. Repeat the preview to check for unexpected changes.

### Upgrade a shared project

Upgrade all writers and CI jobs together. Resolve pending operations with the original CLI first. Recreate approvals after switching versions or reformatting the lockfile. [Review the format and resource identities](/roadmap/#review-the-lockfile-diff) after an applied change. Moving a pointer can orphan custom annotations. Save those separately before moving it.

For a [blocked file](/commands_stories/#recover-a-path-blocked-by-a-file), save the local data before changing the layout. Review the removal preview for the entire component. Update [CI validators](/commands_stories/#read-json-in-scripts) to recognize `blocked` and `path_conflict` before rolling out the new CLI.

## Review a private release across applications

Keep an immutable copy of the proposed release and its revision. Assign an owner to each application in the [project roster](/preview/#compare-candidate-readiness). For separate repositories, collect version 4 summaries for the same candidate. Keep detailed diffs in the application repositories.

```bash
npx regpick review projects.json --candidate release.json --check --format json
```

Check the roster against the expected applications even on exit 0. For `incomplete`, regenerate missing evidence. For `blocked`, give the application owner the conflict or failed check. Both outcomes exit 2. Exit 1 requires investigating the command or its inputs. For `ready`, [review and approve the specific application plan](/how_to/#review-an-update-in-an-existing-project). Read each row’s `decision` before relying on its `status`. Even `status: "current"` can be blocked if portable originals have yet to reach Git HEAD. A `current` decision still needs application tests.

A file can have a clean merge while the application is blocked. For example, a tracked button with a private original and an incomplete TypeScript check can produce `status: "merge"`, `decision: "blocked"` and blockers `bases` and `types`. [Verify portable originals in Git](/preview/#share-a-review), install the application's compiler and dependencies, then [repeat the candidate check](/preview/#compare-candidate-readiness). Regenerate the summary before rerunning the review.

### Check the candidate in GitHub Actions

Use this job in a trusted review repository with a committed npm lockfile, Regpick in devDependencies and the roster, summaries and candidate in the checkout. The job checks a prepared release. It performs no application updates. Restrict who can change the workflow and inputs. Keep secrets out of untrusted checkouts.

```yaml
name: Review design system candidate
on: workflow_dispatch
permissions:
  contents: read
jobs:
  readiness:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v6
        with:
          persist-credentials: false
      - uses: actions/setup-node@v6
        with:
          node-version: 24
      - run: npm ci --ignore-scripts
      - name: Check every application
        run: |
          ./node_modules/.bin/regpick review projects.json --candidate release.json --check --format json > "$RUNNER_TEMP/readiness.json"
```

The last command passes the CLI exit code to the job. The JSON stays on the runner until cleanup. To inspect individual decisions, rerun the same command locally against the same inputs without redirection. For a single application, use the [project checks and exit codes](/how_to/#choose-a-ci-check).

## Accept or restore the pilot

Inspect the source diff and all shared documents. Test the customized behavior, run the application build and repeat the update check. A merged file can remain locally modified. Expand the rollout only after a second checkout reproduces the result.

If validation fails after a completed write, pause the rollout. For a pending journal, [preserve the backups and inspect the last completed step](/architecture/#recovery-limits) before attempting recovery. A retry can continue into a new write.

For a completed migration, keep the failed checkout intact. Restore a separate copy of the checkpoint from before the migration, including local files, originals and both lockfiles. Restore the matching dependency tree with the project's locked install command. Compare files with the checkpoint, run the baseline tests and verify the tracked ownership again. If the checkpoint predates Regpick, use the original application's tests and source diff. Preserve any later independent edits separately and reapply them after verification. Never force a downgrade by changing only `lockfileVersion`.
