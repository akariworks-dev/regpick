[![AKARI Works — Regpick](https://raw.githubusercontent.com/akariworks-dev/regpick/main/assets/regpick-banner.svg)](https://akariworks.dev/regpick/)

Regpick installs source files from shadcn-compatible registries into your project.
Customize a component, preview the next upstream update and choose which edits to keep.

[Documentation](https://akariworks.dev/regpick/) · [Playground](https://akariworks.dev/regpick/playground/) · [AI & Agents](https://akariworks.dev/ai/#regpick-update)

**Upgrading Regpick.** Regpick requires v5 lockfiles with explicit component
names, `regpick.config.*` standalone files and direct plugin exports. The
[0.92.1 migration notes](https://github.com/akariworks-dev/regpick/blob/main/website/src/content/docs/changelog.mdx#regpick-0921)
cover the readiness API and shadcn import rules. See [native builds](#native-builds)
for the changes after 0.99.1.

## Installation

Use Node.js 24 or newer. To try [Regpick from npm](https://www.npmjs.com/package/regpick)
without adding it to your project, use `npx regpick@latest`. npm downloads
the CLI and its dependencies to its own cache on first use.

Check `node --version` in your terminal and CI before upgrading. If you still
use Node.js 22.13 or later in the 22.x line, pin `regpick@0.95.0` until you upgrade.

To pin the CLI as a development dependency, run the following in a project
with a `package.json`.

```bash
npm install --save-dev --save-exact regpick@latest
npx regpick --version
```

**Regpick requires lockfile v5.** It also checks lockfile
backups in recovery journals. For other formats, preserve the project and
use a matching CLI. Finish pending writes with the CLI that started them.
Never change the version number by hand or delete the lockfile.

If a package manifest or package manager lockfile changes while you approve
an installation with new dependencies, review a fresh plan. If Regpick loses
the project lock, check for another writer and preserve any pending journal
and backups before retrying.

### Native builds

The CLI and JS SDK in this checkout (`0.100.0-alpha.0`) share one Rust
engine. Before switching CI or project scripts, review the
[SDK changes since 0.99.1](https://github.com/akariworks-dev/regpick/blob/1e3668947ce16cba3cd9908cfa020987818edda9/MIGRATION.md#upgrade-from-0991)
and [install both native archives](https://github.com/akariworks-dev/regpick/blob/1e3668947ce16cba3cd9908cfa020987818edda9/native/README.md#install-or-test-a-build)
in a test project. Run `npx --offline regpick --version` to check the
installed version. The `npx regpick@latest` examples below use the
published TypeScript release (0.99.1). To try them with the local build,
replace `npx regpick@latest` with `npx --offline regpick`.

The native npm distribution uses a matching optional package for Linux
x64 or arm64 (glibc and OpenSSL 3), macOS x64 or arm64, or Windows x64.
Keep optional dependencies enabled. An installed package needs no Rust
compiler or install script. Unsupported or mismatched installations stop
with a diagnostic.

The standalone executable handles JSON configuration, local registries,
previews and writes without Node. Use the npm launcher for JS or TS
configuration, plugins and TypeScript checks. Trust project code before
running it, even for previews. Git and package installation require their
own tools.

## Quick start

Try a complete update without changing your project or connecting to a registry.

```bash
npx regpick@latest demo
```

The demo tracks an existing shadcn button in a temporary project. Watch
your `px-5` padding survive a height update. When the registry changes
the same padding, **Overlap** points to line 4 in each file. **Also review**
flags a second height change on line 6 that you would skip by keeping the
entire local file. The demo leaves the conflict pending, checks that removal
preserves your file and deletes the temporary project. It runs offline after installation.

### Install a component

Download `demo.json` from the [sample registry walkthrough](https://akariworks.dev/regpick/getting-started/#want-the-button-from-the-demo)
and save it one directory above your project as `../demo.json`. Keep that file
available for updates. You can also use a registry URL. From your project,
list the available components and preview the button.

```bash
npx regpick@latest list ../demo.json
npx regpick@latest preview add ../demo.json button --diff
```

In a React TypeScript project with `react` and `@types/react` already declared,
run this command in a terminal and confirm the file preview.

```bash
npx regpick@latest add ../demo.json button
```

With the default paths, commit these two files.

- `src/components/ui/button.tsx` contains the component.
- `regpick.lock.json` records its source, file hash and package requirements.

No Regpick configuration is required. If packages are missing, Regpick asks
before installing them. Interactive `add` saves a private original in your local
cache for future merges. For a shared project, see [sharing merge bases](https://github.com/akariworks-dev/regpick/blob/main/website/CLI.md#share-merge-bases-with-a-team).

If the package manager stops, Regpick may have already saved your files
and `regpick.lock.json`. Keep the journal and backups. Run `regpick doctor`
in the affected project and [check the installation before retrying](https://github.com/akariworks-dev/regpick/blob/main/website/src/content/docs/HOW_TO.md#recover-after-a-dependency-install-fails).

### Review an update

In `src/components/ui/button.tsx`, change `px-3` to `px-5`. Follow the
[update walkthrough](https://akariworks.dev/regpick/getting-started/#review-updates)
to replace `../demo.json` with the height update. Preview the merge without writing files.

```bash
npx regpick@latest update button --merge --diff
```

The preview shows your edit on line 6 and the registry edit on line 8 of
the original. The patch changes `minHeight` from 40 to 44 and keeps `px-5`.
Try the padding update to see both edits on line 6. The conflict diff
only compares the files. Run `npx regpick update button --merge` in a terminal
to review both files, choose one, skip the button or cancel. To combine
changes by hand, cancel, edit and preview again before choosing **Keep local changes**.

After applying a merge, check both `regpick status` and `regpick update --check`.
A file can still be locally modified while its registry is up to date. Run
your application's type check and tests, including a check that the button
can still be found by role and accessible name.

## More workflows

- **Existing components.** Run `npx regpick track` to verify the original source
  of a [customized shadcn component](https://akariworks.dev/regpick/preview/#track-interactively).
- **Registry authors.** Run `npx regpick create` to start a
  [registry or plugin](https://akariworks.dev/regpick/commands_stories/#create-a-registry-or-plugin).
- **Scripts.** On `add` and `update`, `--yes` approves package installs. Use
  `--yes --no-install` to manage packages yourself. Add `--save-base` to keep
  private originals. [Check what gets written](https://github.com/akariworks-dev/regpick/blob/main/website/CLI.md#manage-package-dependencies-yourself).
- **CI.** Read `npx regpick update --check --json` even on exit 1. Pass stdout
  to `parseRegpickResult` from `regpick/result` to distinguish malformed
  input from a failed command. Check the reported scope. On an empty project,
  a regular update check exits 0 with `reason: "no_components"`. The native
  CLI exits 1 with `ValidationError` when asked to assess a candidate there.
- **Multiple applications.** Compare [candidate readiness across projects](https://github.com/akariworks-dev/regpick/blob/main/website/CLI.md#compare-candidate-readiness-across-applications)
  before rolling out a registry update.

## Roll out a private release

[Rehearse a lockfile migration](https://akariworks.dev/regpick/production/#rehearse-a-lockfile-migration)
before adding shared values to an existing application. Check the retained owners
and verify portable originals in a fresh checkout.

For a prepared candidate and a [project roster](https://akariworks.dev/regpick/preview/#compare-candidate-readiness), run

```bash
npx regpick review projects.json --candidate release.json --check --format json
```

Check each application's `decision`. Even a `current` upstream status can be
blocked by missing originals in Git. Exit 2 means a blocked or incomplete
review. Exit 1 indicates an error. On exit 0, review the proposed changes
and run the application tests before applying an update.

## Documentation

[Getting started](https://akariworks.dev/regpick/getting-started/) · [CLI and API guide](https://github.com/akariworks-dev/regpick/blob/main/website/CLI.md) · [Changelog](https://akariworks.dev/regpick/changelog/)

## Development

[Build, test and release Regpick](https://github.com/akariworks-dev/regpick/blob/main/website/DEVELOPMENT.md) · [Report an issue](https://github.com/akariworks-dev/regpick/issues)

For the workspace layout, proof boundaries and local tests, see the [Rust CLI and Verus checks](https://github.com/akariworks-dev/regpick/blob/1e3668947ce16cba3cd9908cfa020987818edda9/native/README.md).

## License

[MIT](https://opensource.org/licenses/MIT)
