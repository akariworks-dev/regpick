# Measurements after the Rust migration

The comparison uses the [verified build of `ee1158f`](https://github.com/akariworks-dev/regpick/actions/runs/52612420038)
and the published `regpick@0.99.1` from the isolated
[reference lockfile](../verification/legacy/package-lock.json). The candidate
is the unpublished `0.100.0-alpha.0`. [The measurement tools](https://github.com/akariworks-dev/regpick/tree/e98b89f8ae3667a0dbb5b820deeee3ca67262f75)
changed after that build. The engine, SDK and package inputs stayed the same.

## What was measured

- Debian 13, Linux x64, glibc 2.41, OpenSSL 3.5.7, overlayfs, AMD EPYC
  9V74, five CPUs in the affinity mask, four CPUs of quota and a 16 GiB
  memory limit. This was a shared cloud host. Use the results to identify
  large differences and scaling behavior. Small changes can be noise.
- Node 24.22.3, npm 11.19.1, pnpm 10.34.10 and TypeScript 6.0.3.
  **Direct** invokes the installed release binary. **Launcher** runs the
  matching npm entry through Node. **Reference** invokes the published JS
  CLI. The programmatic comparison uses the installed SDKs. CLI samples
  include process creation, output collection and the GNU time wrapper.
- Medians use all successful trials in each group. Refusals have their
  own groups. The scripts rotate the first participant, compare complete
  JSON results and check approval IDs where present. Workspace setup,
  making fixtures and checking results take place outside the timed interval.
  Fresh processes can still benefit from OS caches. Reported MiB use
  1,048,576 bytes.

[Reproduction commands](PERFORMANCE.md#entry-points-for-the-final-measurement-pass)
and [individual observations](measurements/ee1158f-linux-x64.jsonl)
are separate from the [complexity analysis](PERFORMANCE.md#where-the-work-goes).
The observations store times in ms to three decimal places and memory in
KiB. Archive records include SHA-256 digests. Session records give the
one-minute load averages at the start and end of each run.

## Local commands

One thousand components with short TypeScript files. The pnpm workspace
has two catalogs, 100 local edits and a consumer of a workspace dependency.
The last two rows include ten transforms. The last row also checks the
planned files in the TypeScript compiler. Each cell reports the median of
six fresh CLI processes in ms.

| Operation                          |   Direct | Launcher | Reference |
| ---------------------------------- | -------: | -------: | --------: |
| Version                            |    13.38 |   148.95 |    184.15 |
| List                               |    17.89 |   124.07 |    255.37 |
| Add preview                        |    58.55 |   159.48 |    798.05 |
| Update check                       |   103.57 |   190.43 |    934.67 |
| Doctor                             |    46.76 |   174.12 |    539.95 |
| Validate                           |    25.58 |   128.16 |    489.08 |
| Validate shared transitive imports |    26.18 |   126.56 |    505.75 |
| Validate a wide root               |    22.51 |   112.23 |    455.83 |
| Workspace status                   |    46.95 |   134.01 |    504.68 |
| Workspace merge preview            |   125.50 |   218.44 |  1,440.10 |
| With transforms                    |   458.63 |   583.41 |  1,687.46 |
| With transforms and type checking  | 1,509.21 | 1,751.36 |  2,588.67 |

The typical user entering through npm pays for Node startup, selecting and
checking the installed binary and starting the engine. With this workload,
the npm update check took about one fifth as long as 0.99.1. Transform
and compiler work reduced the relative gain. For context, a separate
30-run calibration through the same driver measured 4.25 ms for `/bin/true`
and 36.68 ms for an empty Node command. The latter reached 830 ms once.
All observations were retained. No constant has been subtracted.

## Merges and refusals

The fixture uses 19,999 base lines, a leading insertion and dispersed
replacements on one side, with a non-overlapping change near the end on
the other side. The incoming case swaps the sides. Each of six trials
gave the outcome shown. Times are medians in ms for the preview.

| Pattern                 | Direct | Launcher | Reference | Native outcome | Reference outcome |
| ----------------------- | -----: | -------: | --------: | -------------- | ----------------- |
| 8 replacements          |  19.59 |   105.86 |    242.99 | Merge          | Merge             |
| 1,000 replacements      |  81.24 |   195.42 |  1,032.67 | Merge          | `too_large`       |
| 1,000 on repeated lines |  68.42 |   189.55 |  1,026.75 | Merge          | `too_large`       |
| 1,000 incoming          |  63.38 |   175.33 |    802.37 | Merge          | `too_large`       |
| 1,024 replacements      |  26.99 |   137.07 |    707.59 | `too_complex`  | `too_large`       |

Only the first row compares two completed merges. The reference has a
clock-dependent cutoff. These timings cannot predict the outcome of that
cutoff on another host. The last fixture needs 2,049 edits on one side,
one over the native cap. When proposals differed, passing the reference
ID to the native writer always failed without changing the file or lock.
When the native proposal merged, applying its own ID produced the exact
expected text.

## Large files and interrupted writes

Each entry is **ms / MiB**. Memory is the median largest process peak
RSS reported by GNU time on Linux. It can miss simultaneous allocations
in different processes. The table uses six runs per cell. The 64 MiB
merge case has an oversized original and an oversized local file. All
three commands returned `too_large`. For recovery, each run started
with a new interruption of the published 0.99.1 writer just after it
removed the target. Each reader had to restore the previous lockfile
and file contents and remove the journal and backup.

| Operation                     |         Direct |       Launcher |         Reference |
| ----------------------------- | -------------: | -------------: | ----------------: |
| Audit portable, 1 MiB         |   14.72 / 9.22 | 113.26 / 35.08 |    188.59 / 48.89 |
| Audit portable, 64 MiB        |  109.98 / 9.19 | 206.79 / 35.08 |   761.74 / 238.45 |
| Audit private, 1 MiB          |   18.13 / 9.24 | 111.56 / 35.08 |    192.42 / 51.49 |
| Audit private, 64 MiB         |  132.24 / 9.23 | 273.11 / 35.20 |   949.62 / 436.05 |
| Refuse portable merge, 64 MiB | 205.90 / 11.26 | 458.81 / 35.01 | 1,353.13 / 431.08 |
| Refuse private merge, 64 MiB  | 236.21 / 10.34 | 356.07 / 35.08 | 1,322.75 / 434.84 |
| Remove, 64 MiB                |  473.67 / 9.38 | 579.58 / 35.07 | 1,337.36 / 113.75 |
| Recover, 64 MiB               |  403.16 / 9.11 | 552.08 / 35.08 |   850.47 / 112.86 |

Increasing the original from 1 to 64 MiB increased native audit time
while leaving process memory near 9 MiB. This is consistent with the
streaming implementation. Other operations retain proposed content and
can have different memory costs.

## Grouped terminal choices

A real POSIX terminal selected **Keep all remaining local files**, then
approved one new file. The harness checked every original and that the
lock tracked only the new file. Six runs per size, in ms.

| Conflicting files | Direct | Launcher |
| ----------------: | -----: | -------: |
|             1,000 |  46.90 |   146.46 |
|             2,000 |  81.64 |   161.43 |
|             4,000 | 214.33 |   334.81 |

## Synchronous SDK review

The synchronous review calls were slower than the previous in-process
implementation. The roster has five profiles and 12 revisions per
project. The full operation evaluates readiness and renders all rows
as Markdown. Collection instead reads a synthetic update and doctor
result with one tracked file per component. Each value is the median
of six calls in ms after checking equivalence.

| Projects or components | Evaluate | Old eval. | With Markdown | Old with Markdown | Collect | Old collection |
| ---------------------: | -------: | --------: | ------------: | ----------------: | ------: | -------------: |
|                    100 |    15.34 |      2.03 |         23.82 |              4.04 |   29.72 |           2.44 |
|                  1,000 |   105.76 |     15.98 |        131.30 |             24.28 |   67.38 |           9.68 |
|                 10,000 | 1,438.57 |    204.69 |      2,007.81 |            244.79 |  558.87 |          94.07 |

A separate profile of 10,000 projects counted 23,324,045 input bytes and
3,214,079 reply bytes for evaluation alone. A median 959 ms elapsed inside
`spawnSync`, including the pipes and the child process. The parent also
copies evidence without invoking JSON hooks, serializes it and validates
the worker result. Rendering starts another worker.

## Download size

The universal tarball shrank from 330,117 to 73,884 bytes (−77.6%).
The installed native release also needs **one** platform archive.
The last column counts both tarballs before their shared npm dependencies.
Only sizes were measured on all five targets. Runtime results use Linux x64.

| Platform        | Executable MiB | Platform archive MiB | With universal MiB |
| --------------- | -------------: | -------------------: | -----------------: |
| Linux x64 GNU   |         15.330 |                6.151 |              6.221 |
| Linux arm64 GNU |         13.851 |                5.883 |              5.953 |
| macOS x64       |         14.191 |                6.016 |              6.086 |
| macOS arm64     |         13.630 |                5.766 |              5.837 |
| Windows x64     |         16.426 |                6.254 |              6.325 |

## Build and edit cost

Local Cargo 1.100.1 used four jobs, a populated offline crate cache and
a locked dependency graph. Each of five release trials started with a
fresh target directory, then retained it for two rebuilds. The release
profile uses thin LTO, strips symbols and has incremental compilation off.
The edit appended a comment to one file. This measures invalidation and
linking for an unchanged API. A real type or dependency change can trigger
more work. The JS command includes type checking, linting and bundling.

| Release task                                   | Median s |       Range s | Median largest process MiB |
| ---------------------------------------------- | -------: | ------------: | -------------------------: |
| `cargo build --release --locked --bin regpick` |   198.49 | 187.14–206.41 |                      1,112 |
| After a CLI edit                               |    70.81 |   67.30–71.86 |                        626 |
| After a policy edit                            |   112.14 | 100.05–112.68 |                      1,108 |
| `npm run build:js` with no `dist`              |    16.27 |   13.07–17.80 |                        678 |
| After an adapter edit                          |    17.52 |   17.11–18.98 |                        679 |

Each development series used a separate target directory. After warm-up,
the same edit was applied five times. Sources were restored and targets
rebuilt before the next iteration. CLI edits rebuild one crate. Policy edits
invalidate `regpick-policy`, `regpick-merge`, `regpick-core` and `regpick-cli`.
The merge test runs all 15 library tests after an edit in that crate.

| Warm development command            | Edit   | Local s | With `CI=true` s |
| ----------------------------------- | ------ | ------: | ---------------: |
| `cargo check --bin regpick`         | None   |    0.24 |             0.26 |
| `cargo check --bin regpick`         | CLI    |    0.55 |             2.47 |
| `cargo check --bin regpick`         | Policy |    2.78 |            10.52 |
| `cargo build --bin regpick`         | None   |    0.23 |             0.26 |
| `cargo build --bin regpick`         | CLI    |    2.65 |             7.18 |
| `cargo build --bin regpick`         | Policy |    7.06 |            29.83 |
| `cargo test -p regpick-merge --lib` | Merge  |    1.72 |             2.31 |

On this toolchain, with `CARGO_INCREMENTAL` unset, `CI=true` disabled
incremental code generation in the development profile. A separate
`cargo check -v` probe showed `-C incremental` with `CI` unset and with
`CARGO_INCREMENTAL=1`. The CI column uses the same machine and source
as the local one. GitHub runner times will differ.
