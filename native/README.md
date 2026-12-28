# Regpick in Rust

Work on the native CLI lives in this workspace. The npm CLI and the public
JavaScript API remain available during migration.

## Check the policy

Run these commands from the repository root with Rust 1.100.1 and the
[Verus 0.2026.12.27.fb52791 release](https://github.com/verus-lang/verus/releases/tag/release/0.2026.12.27.fb52791)
on PATH.

```sh
cargo test --locked
verus --crate-type=lib --edition=2024 native/policy/src/lib.rs
```

Cargo builds the executable functions in `regpick-policy`. Verus checks their
contracts and loop invariants in the same source. The direct invocation uses
the release's precompiled standard library. To rebuild it, use
`cargo verus verify --locked -p regpick-policy`.

The proofs reason over all supplied digests and ownership counts. Computing
SHA-256, reading bytes, choosing owners and checking the filesystem remain
outside these proofs. The caller must take a fresh snapshot before a write.

## Try a local installation

From the repository root with Node.js 24+, npm, Rust and the system TLS
development libraries installed, run the following commands.

```sh
npm ci
npm run pack:native -- --test
```

This creates a private archive and checksum under
`target/native/<host>/<digest>/` and runs the consumer tests in a
temporary directory. Install that specific archive with
`npm install --ignore-scripts /absolute/path/to/regpick-<version>.tgz`.
The package has the same version as the SDK, targets the build machine
and has no lifecycle scripts. It is for local evaluation. The usual
`npm pack` and release workflow continue to build the TypeScript CLI.

The npm executable link points to Rust. The package also supports older
scripts that run `node bin/regpick.js` directly. The JS SDK, config and
plugin helpers, schemas and project compiler bridge are included.
