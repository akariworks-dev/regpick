---
title: How-to guides
description: Review an update, choose CI checks, recover an interrupted write and try a local merge.
---

:::caution[Use Regpick 0.100.0]
[Choose a pinned CLI version](/getting-started/) before running previews. Version 0.22.0 can ignore `--dry-run` and `--diff` and write files.
:::

For a tracked project, [review an update](#review-an-update-in-an-existing-project), [choose a CI check](#choose-a-ci-check) or [recover after an interrupted write](#recover-after-an-interrupted-write). For a new project, try the example below.

## Try a local update

You’ll edit a file in two places, then merge the changes. Start with a fresh project and [choose how to run Regpick](/getting-started/).

Save this as `catalog/registry.json`.

```json
{
  "items": [
    {
      "name": "label",
      "files": [{ "path": "label.ts", "target": "src/label.ts" }]
    }
  ]
}
```

Save the source as `catalog/label.ts`.

```ts
const prefix = "Item";

export function label(value: string) {
  return prefix + " " + value;
}
```

Check the registry and preview the file.

```bash frame=none wrap
npx regpick validate ./catalog
npx regpick add ./catalog label --diff
```

Install it with `--save-base` so Regpick keeps the original for comparison.

```bash frame=none wrap
npx regpick add ./catalog label --save-base
```

Make two edits.

- In `src/label.ts`, change `"Item"` to `"Task"`.
- In `catalog/label.ts`, change `value` to `value.trim()` on the return line. Leave `"Item"` alone.

```bash frame=none wrap
npx regpick status
npx regpick update label --merge --diff
```

The preview adds `.trim()` and keeps `"Task"`. Apply the merge.

```bash frame=none wrap
npx regpick update label --merge
```

Now `label(" 42 ")` returns `"Task 42"`. The file still shows up as `modified` because your prefix differs from the registry. A [removal preview](/commands_stories/#remove-components) will say `keep_modified`.

## Review an update in an existing project

Start in the package containing `regpick.lock.json`. Check the working tree and save a checkpoint of your changes. Replace `button` with a tracked component. For an untracked component, [verify its original](/preview/#verify-the-original) first.

```bash frame=none wrap
npx regpick status
npx regpick doctor --bases
npx regpick conflicts update button --merge --check
npx regpick update button --merge --diff
```

Read each result before continuing. A file can be locally modified even when the registry is current. The conflict check can pass when an update is pending.

| What you see | Next step |
| --- | --- |
| Missing original | Find a verified original for the locked revision. [Check private and portable copies](/commands_stories/#merge-local-edits) before saving a new one. |
| Overlapping edits | Inspect both changes in [interactive review](/commands_stories/#review-conflicting-files). Avoid overwriting a file just to clear a conflict. |
| Disputed CSS or JSON value | Check every owner in [shared value review](/commands_stories/#review-shared-values). File overwrite flags cannot settle a shared value. |
| Conflicting package ranges | Compare the requested ranges with `package.json`. Adjust the component selection or agree on compatible requirements. |
| Clean merge | Check the diff, new dependencies and other selected files. Proceed only if you approve them. |

For a clean proposal, replace `REVIEWED_PLAN_ID` with the 64-character ID from the diff. Keep the same project, selection and merge flags.

```bash frame=none wrap
npx regpick update button --merge --expect-plan REVIEWED_PLAN_ID
npx regpick update button --check
npx regpick doctor
```

If the plan no longer matches, preview again and inspect what changed. After applying, compare the working diff with your checkpoint and run the application's tests. An up-to-date registry check alone cannot confirm that your customization still works.

### Check the merged button

Suppose your app replaces the text **Zapisz** (Save) with an icon hidden from assistive technology. Your local button keeps `aria-label="Zapisz"`. The registry removes the redundant label but keeps the text. Both versions have accessible names. A clean merge can drop both sources of the name and still compile.

In an existing Playwright Test, use the action's actual name on the page under test. Run the same assertion before and after the update.

```ts
await expect(page.getByRole("button", { name: "Zapisz", exact: true })).toBeVisible();
```

If the assertion fails, restore a visible label or a suitable accessible name and rerun the test. Check the button's action too. After editing a file directly, run the application's own type check. [`--typecheck`](/commands_stories/#check-proposed-typescript-changes) can return `no_changes` without compiling local edits when there is no registry update.

### Choose a CI check

| Question | Command | Exit codes |
| --- | --- | --- |
| Is any update pending? | `regpick update --merge --check --json` | 0 current, 1 pending or error. Read `status` and check coverage. |
| Would the update conflict? | `regpick conflicts update --merge --check --json` | 0 no reported conflicts, 2 conflicts, 1 error. Inspect `unverifiedPackages` too. |
| Is the installed project healthy? | `regpick doctor --bases --json` | 0 no failing issues, 1 issues or error. Inspect base readiness separately. |
| Can our apps review one candidate? | `regpick review projects.json --candidate release.json --check --format json` | 0 passes, 2 blocked or incomplete, 1 invalid input or error. |

Capture stdout and the exit code separately. Keep stderr for diagnostics. A zero exit from a conflict check can also mean nothing was selected. Check [update coverage](/commands_stories/#check-for-updates) and the [application roster](/preview/#compare-candidate-readiness). Keep raw reports private.

## Recover after an interrupted write

1. Stop other writers. Run `npx regpick doctor` in the affected package. It reports pending work without starting recovery.
2. Save your current files, lockfile and `.regpick-journal.json` outside the project. Preserve the original temporary directory and backups. Use the same CLI version that started the operation. An older CLI may reject the transaction journal created by 0.100.0. Regpick 0.100.0 also stops on [older recovery journals](/architecture/#unsupported-recovery-journal), even when it supports the lockfile version. Avoid cleaning caches or editing the journal.
3. Check the [last completed step](/architecture/#recovery-limits). Before lockfile commit, the next ordinary CLI write can roll back interrupted changes. After commit, check missing dependencies separately.
4. Retry a write only when you intend to run that operation. Recovery can continue into the requested work. If a changed file or a backup mismatch stops recovery, preserve the evidence and compare it with your checkpoint. Do not delete the journal to bypass the check.
5. Inspect the diff, run `npx regpick doctor --bases` and preview the next update again.

If recovery stops because Regpick cannot verify the project lock, check
for an active writer before retrying. Leave its lock in place. Some files
may already be restored. Regpick checks the remaining files on the next
attempt and skips originals that already match.

If Regpick reports a changed journal or lockfile, check which files were
already written or restored. Compare both state files with the copies you
saved. A formatting change alone can stop the next file operation. Keep
the backups until you have verified the project and completed recovery.

### Recover after a dependency install fails

An `add` or `update` can exit with code 1 after saving the component and
`regpick.lock.json`. A merged button may already contain your local label
and the author's new height. Check the files before running another write.

1. Follow the [backup steps above](#recover-after-an-interrupted-write).
   Include `package.json` and your package manager's lockfile. Use the same
   version of Regpick in the affected package.
2. Run `npx regpick doctor --json`. Reading the report leaves the journal in
   place. Check for `pending_operation`. You may also see `missing_package`
   if a dependency is still undeclared.
3. Check that the journal records `lastCompletedStep` as `commit_lockfile`
   and `installDependencies` as `true`. For any other step, follow the
   [recovery table](/architecture/#recovery-limits). If the project already
   has a Regpick configuration, `npx regpick init --yes` can finish recovery
   while keeping that configuration. Expect a warning that dependency
   installation may be incomplete.
4. Run `npx regpick doctor --json` again and compare both lockfiles and
   `package.json` with the copies you saved.

| What you see after recovery | What to do |
| --- | --- |
| `pending_operation` remains | Stop writes. Check for an active writer or a recovery error. Keep the journal and backups. |
| `missing_package` | Fix the original installation problem. Preview the missing dependency as shown below or install it with your package manager. |
| The dependency is declared | Verify that your application can load it. If files are missing, use your project's normal install procedure with its reviewed package manager lockfile. |

Suppose the original command installed `button` from `./registry.json`
with portable originals. After an interrupted update, `update --diff --json`
can report `up_to_date` because the registry revision is already recorded.
Discard the old plan ID. Preview `add` with the same source, item and options.

```bash frame=none wrap
npx regpick add ./registry.json button --portable --dry-run --json
```

Look for `preserve` on the edited button. If only a development dependency
is missing, expect that one entry in `packages.devDependencies` and an
empty `packages.dependencies`. Review the whole plan. If it matches, run
the command without `--dry-run --json` and confirm the preview.

Check `doctor` again and inspect any `unverified` warning. A status of `ok`
can coexist with missing files in `node_modules`. Verify the installed
packages and run the application's build and tests before the next update.

## Install a utility without React

Save <a href="/registry.json" download>the sample registry</a> as `registry.json` next to `package.json`.

```bash frame=none wrap
npx regpick list ./registry.json
npx regpick add ./registry.json format-date --dry-run
```

The registry also has a React hook. This command installs just the date formatter in `src/formatDate.ts` and saves the original for [future merges](/commands_stories/#merge-local-edits).

```bash frame=none wrap
npx regpick add ./registry.json format-date --save-base
```

## Install selected components in CI

Use <a href="/demo.json" download>demo.json</a> or your own registry. Name the components or pass `--all`. With the default policy, **`--yes` approves package installs and stops the entire plan on a file conflict.** Set [`install.overwritePolicy`](/configuration_reference/#installation) to `"skip"` to keep existing files. Use `--overwrite` only after reviewing the proposed replacements.

```bash frame=none wrap
npx regpick add ./demo.json button card --yes
```

To leave package installation to a separate CI step, add [`--no-install`](/commands_stories/#manage-packages-yourself) after `--yes`. Check undeclared requirements with `npx regpick doctor` before building.

## Target a package in a monorepo

Save <a href="/demo.json" download>demo.json</a> in `apps/frontend`.

```bash frame=none wrap
npx regpick add ./demo.json button --cwd=./apps/frontend --dry-run
```

Regpick looks for configuration there and resolves registry paths and output files from that directory. Use `init --cwd=./apps/frontend`
to create a package-specific config while keeping any parent config in place.

## Rewrite import paths

Suppose a component imports a utility from `@/lib/utils` and your project keeps it in
`~/src/helpers/utils`. Add this mapping to `regpick.config.json`.

```json
{
  "resolve": {
    "aliases": { "@/lib/utils": "~/src/helpers/utils" }
  }
}
```

Regpick applies the longest matching prefix once, before running transform plugins.
For example, with `@/` mapped to `./` and `@/ui/` mapped to `./components/`,
`import '@/ui/button'` becomes `import './components/button'`. The same
transformations apply to previews and updates.

The built-in transform reads JavaScript and TypeScript files, including JSX and TSX.
It rewrites quoted module paths in imports, re-exports, `import()` and direct
`require()` calls. Comments, example strings, JSX text and computed paths keep
their original contents. For other file formats, use a transform plugin.

## Use a local registry

Point Regpick at any folder containing `registry.json`.

```bash frame=none wrap
npx regpick list ./packages/ui/registry
```

To call it `ui`, add this to `regpick.config.json`.

```json
{
  "registry": {
    "sources": { "ui": "./packages/ui/registry" }
  }
}
```

Run `npx regpick list ui` to see the available items and
`npx regpick add ui` to select components.

[Create a registry from a folder of TypeScript files](/registry_format/#the-pack-command).

## Split a registry into component manifests

An item without inline files can point to a separate component JSON file.

```json
{
  "items": [{ "name": "card", "path": "./items/card.json" }]
}
```

The keys `path`, `url`, and `href` are supported. Each reference must resolve to one
component with a `files` array. Use the name in the catalog to give the component
an alias. Relative file paths inside the component resolve from its own JSON file.
Remote catalogs can only reference HTTP or HTTPS resources. Regpick rejects nested
references and duplicate names before installation.
