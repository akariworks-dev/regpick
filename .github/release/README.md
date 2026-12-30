# Regpick npm distribution

Each native release consists of the `regpick` package and five exact-version
optional dependencies. The main package carries the launcher, JS adapters,
schemas and types. Each platform package contains an executable, its SHA-256
in `package.json`, the project license and third-party notices. The naming
table is in [src/platform.ts](../../src/platform.ts).

## Prepare and verify

1. Confirm publishing rights to `regpick` and all five names under
   `@artur-wojtowicz`. Configure [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)
   for each package. Select GitHub Actions, repository `akariworks-dev/regpick`,
   workflow filename `release.yml` and permission to publish. Leave the environment
   blank. The release job uses no GitHub environment. For a new name, see
   [first publication](#first-publication).
2. On a clean preparation branch, `npm run release -- <stable-version>` edits
   the local changelog and npm files. The bump hook synchronizes the Cargo
   workspace and lock file. Inspect those changes, run `npm run check:release`
   and submit them for review. The checkout is private. Local preparation
   leaves committing, pushing and tagging disabled.
3. After the approved version is on main, wait for **Project checks** and
   **Rust and Verus** to succeed on that exact push. The checks test one
   shared JS archive with each runner's own native package. The aggregation
   job validates names, optional dependencies, versions, protocols, platform
   metadata, binaries, file modes, licenses and SHA-256 files. It keeps
   `regpick-npm` for 14 days. To check a downloaded artifact locally,
   use `node .github/release/artifacts.mjs <directory>` on Linux with Node 24.
4. Use **Release** manually on main, supplying the exact stable version
   without `v` and the numeric **Project checks** run ID. Leave `dry_run`
   enabled to check the source, tag, artifact set and registry in a read-only
   job. An existing version with different bytes stops the run. The old
   TypeScript version 0.99.1 cannot be replaced with this build.

## First publication

A new package name can require an owner to publish once before setting up
trusted publishing. A successful preflight checks the files and registry
state. It cannot confirm npm write access. If an owner needs a temporary
granular npm token, limit its lifetime and write permissions to the
required packages and scope. Store it in the repository under **Settings →
Secrets and variables → Actions**.

- In **Secrets → Repository secrets**, set `NPM_TOKEN` to the token.
- In **Variables → Repository variables**, set `NPM_AUTH_MODE` to the
  literal value `token`. This variable is visible to workflows. Keep the
  credential exclusively in the secret.

Only the publish step reads the secret when token mode is enabled. If npm
returns `ENEEDAUTH`, check both locations and names. Start a new **Release**
run with the same inputs after correcting the settings. Do not print the
token in diagnostics. After the first release, configure trusted publishing
for the new packages, remove the temporary variable and secret, and revoke
the temporary token on npm.

## Promotion and recovery

Only a separate, explicitly authorized run with `dry_run` disabled may
publish. No PR or push event starts this workflow. The publisher rechecks
the source, refuses a downgrade and checks **all** six archives for registry
conflicts before its first write. It publishes the tested tarballs with
scripts disabled and provenance enabled. Each platform package must be
visible at its exact version and match the npm SHA-512 and downloaded bytes
before the universal package is sent.

npm can accept a new package and keep it in processing for several minutes.
After each upload the publisher retries reads with up to ten minutes of
backoff. For each native package it checks both the exact download and the
entry used by `npm install`. It stops on a checksum mismatch or an
unexpected registry error. If confirmation times out, wait for the exact
version to become downloadable before retrying. A temporary `0.0.0-stage`
entry does not confirm the requested version.

If a platform upload fails, fix the cause and reuse the **same artifact**
while its commit is still current. Matching published packages are skipped.
A checksum mismatch, lost artifact or diverged history requires investigation.
Never substitute a local rebuild for reviewed bytes. A partially published
set may require a new version. npm has no cross-package atomic transaction.

The clean consumer checks `regpick@latest`. After it passes, the workflow
creates or verifies the release tag, attaches the six archives and a combined
`SHA256SUMS` and independently compares the public downloads with npm.
An upload retry can add missing assets. It refuses to overwrite a different
asset. Rerun just the failed jobs for an attachment failure.

For older single-archive releases, use **Audit Regpick release** on main or
`node .github/release/archive.mjs audit 0.72.0`. The audit detects native
packages through their registry metadata.

Run `node --test .github/release/check-*.mjs` for offline regression tests.
They inject a fake registry and GitHub release. They never publish.
