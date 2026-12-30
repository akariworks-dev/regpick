# Regpick product direction before 1.0

29 December 2026 · Rust migration candidate and historical
[Regpick 0.99.1](https://github.com/akariworks-dev/regpick/releases/tag/v0.99.1) verification

**Use one Rust engine for the terminal, CI and SDK before 1.0.** The product
focus remains the next update after a team customizes a component. Show
which changes came from the author, which edits belong to the developer
and which conflicts need a decision. The published 0.99.1 examples below
remain a compatibility baseline.

## What to demonstrate

> You customized a shadcn component. Its author just shipped an update.
> See what merges, what conflicts and what needs review before you apply it.

Start with an existing button. Change its padding locally. A height update
from the registry should preserve the padding. If the author later changes
that same line to a different value, show the conflict and the available
choices. The [merge test](../src/__tests__/e2e/merge.e2e.test.ts) shows how a
file can be locally `modified` and still `up_to_date` with its registry.

| Who needs an answer? | What Regpick can show today | What still needs judgment |
| --- | --- | --- |
| Developer editing an installed component | [Track a verified original](CLI.md#track-files-already-in-your-project) and preview a three-way merge. | If the original cannot be verified, identify the right source before merging. |
| Coding agent preparing an update | Read the proposed changes as JSON and [apply the reviewed plan](CLI.md#apply-the-plan-you-reviewed) only while it still matches. | Inspect the actual scope, ask about conflicts and test the behavior of the application. |
| Registry maintainer | [Compare one candidate across applications](CLI.md#compare-candidate-readiness-across-applications) before publication. | Supply the expected applications, investigate missing results and review each proposed change. |

On a tracked button, `regpick update button --merge --diff` previews the
change. For a live update, `--expect-plan` rejects a different plan at apply
time. A [candidate preview](CLI.md#check-an-unpublished-registry-candidate)
cannot authorize a write. An agent editing a file directly bypasses the
plan check.

### Which changes would a decision discard?

Run `npx regpick@0.99.1 demo` with Node.js 24 or later. Look at the second
update. Both sides changed the padding on line 4, and the registry raised
the minimum height on line 6. Keeping the current file would skip that height
change. [Try combining the changes](src/content/docs/getting-started.mdx#combine-both-versions-by-hand)
in a disposable project. After you edit the height and preview again, only
the padding should differ.

The [conflict comparison](CLI.md#read-a-merge-preview) points into the two
actual files. Overlapping ranges, adjacent edits and competing insertions
can all require review. When matching repeated lines is ambiguous, check
the whole file. The CLI can still identify a separate conflict outside that
region. These labels leave the merge rules and v1 result unchanged.

The [historical button test](DEVELOPMENT.md#replay-historical-button-changes)
replays two overlapping changes and one adjacent change from public Git
history, each with a controlled local padding edit. It checks the files
after a manual decision, then verifies a later update in Chromium.
Observe whether these locations help developers catch other changes before
they choose a file. The test alone cannot answer that question.

### What shipped in 0.98.0

Run `npx regpick@0.98.0 demo` with Node.js 24 or later. The
[released CLI](https://github.com/akariworks-dev/regpick/releases/tag/v0.98.0)
shows which lines each side edited in the verified original. It labels a
proposed merge separately from a conflict comparison. The JSON contract
is unchanged. Even a blocked plan can have an ID in JSON.

The [downloadable example](src/content/docs/getting-started.mdx#review-updates)
uses a longer React button. Its [guide test](scripts/test-demo.mjs) compares
the current walkthrough against the published CLI and checks the actual
files after approval, rejection and a stale plan. The optional
[Chromium test](DEVELOPMENT.md#check-published-buttons-in-chromium) checks
three public buttons with controlled registry edits. Keep those results
separate from observed use by teams.

## When a package manager stops after a merge

A merged component can be current with its registry and still lack a
dependency. In the [reviewed update test](DEVELOPMENT.md#reproduce-interrupted-dependency-installs),
the local label **Zapisz** and the author's height change both survive.
The package manager stops while reading the new development dependency.
After recovery, `update` reports `up_to_date` and `doctor` reports
`missing_package`. A fresh `add` preview preserves the button and proposes
only that dependency.

An interruption after both packages were installed produces a different
result. The journal still needs attention, yet no package needs reinstalling.
Check the [recovery guide](src/content/docs/HOW_TO.md#recover-after-a-dependency-install-fails)
and verify imports. In a separate control, moving an installed package
aside leaves `doctor` reporting `ok` while the application cannot load the module.

## Where a clean merge can go wrong

In a controlled button example, the application replaced the visible text
**Zapisz** (Save) with an icon and kept the `aria-label`. The registry removed
the redundant label and kept the text. Each version had an accessible name.
The edits merged cleanly and passed TypeScript. The merged button had no
accessible name in Chromium.

Keep an application test that finds the button by role and accessible name.
Run the project's own type check after direct edits too. With no pending
registry change, the [TypeScript preview](../examples/ci/README.md#check-proposed-typescript-in-memory)
can return `no_changes` without invoking the compiler. In the same example,
setting `minHeight` to `false` locally produced exactly that result while
`tsc --noEmit` caught the type error.

## Experiment worth running during alpha

**Can a developer undo one agent edit while keeping a later human edit and
a registry update?** Regpick stores [registry originals](CLI.md#share-merge-bases-with-a-team).
It does not record every local iteration. Recovery of an interrupted Regpick
write cannot reconstruct that history.

1. In a disposable checkout, record the affected files immediately before
   and after one agent edit. Preserve any pre-existing uncommitted changes.
2. Make a separate human edit and apply a registry update. Preview the
   inverse of the recorded agent change against the new state using Git.
3. Check that the independent changes survive. Repeat with an overlapping
   edit and require an explicit decision before writing.
4. Compare the effort and mistakes with an ordinary Git revert and the
   agent's own checkpoints. Build a component history feature only if users
   repeatedly benefit from knowing the component's origin and scope.

The [Git rehearsal](../examples/pilot/undo.mjs) preserves the later edits
for an independent change. Both approaches require a decision when the
changes overlap or touch adjacent lines. The comparison with an agent's own
checkpoints and the cost to developers still need field observations.

## Rust, verification and iteration speed

The [Rust workspace](../native/README.md) contains the project API,
merge algorithms, executable policy and terminal. JavaScript handles npm
startup, SDK adaptation, project modules and the compiler. There is one
production planner and writer. The 0.99.1 reference lives in an isolated
test installation. See the [migration checklist](../MIGRATION.md).

Verus checks executable policy against explicit contracts. Filesystem
failures, competing writers, plugins and compiler behavior still need
integration tests. Use focused crate tests for Rust changes and Vitest for
the JS boundary. The [command helper](../src/__tests__/helpers/command.ts)
invokes the Rust handler in a test process. Use `npm run check` during
development and `npm run check:release` plus the CI matrix for a candidate.
Follow the [measurement plan](../native/PERFORMANCE.md) after the migration
passes the correctness and distribution checks.

## Evidence still needed for 1.0

Use the [release roadmap](src/content/docs/roadmap.md) for the release decision.
The following work is independent of the language migration.

| Area | Evidence to collect |
| --- | --- |
| Public compatibility | Decide which CLI, JSON, configuration and SDK contracts are stable. The [API inventory](../scripts/public-api.json) includes `regpick/result` alongside the four earlier entry points. Exercise real consumers as well as the [published baseline](../scripts/test-compatibility.mjs). |
| Upgrades and recovery | Keep the [first installation](../verification/first-install.mjs), [package manager interruption](DEVELOPMENT.md#reproduce-interrupted-dependency-installs) and [upgrade](../scripts/test-upgrade.mjs) checks in CI. Test interrupted writes inside the package manager's own lockfile and loss of power separately. |
| Guides and packaging | Run the documented workflows against the packed candidate in clean projects. Compare the approved changes with the actual files and dependencies. |
| Candidate distribution | Rehearse publishing and installing an exact candidate under npm `next` while keeping `latest` unchanged. The [regular release workflow](../.github/workflows/release.yml) verifies `latest`. Check the candidate separately. |
| Real applications | Review preview discrepancies and remaining limitations with users. Resolve any data loss or unexpected writes before promoting the candidate. |

### Product validation

The [pilot](../examples/pilot/README.md) proposes ten historical changes in
each of three teams. Compare shadcn plus Git with Regpick plus Git, giving
both approaches the same agent, permissions and acceptance tests in separate
sessions. Count manual repairs and blocked cases. Measure setup separately.

Look for at least 30% less median time to a verified result, zero unintended
writes, no missed required operations and reuse by at least two teams at
their next release. For maintainers, also measure how often a review missed
an affected application or raised a false alarm. These are proposed product
targets. Passing the pilot alone cannot establish release safety.
