# Measurements after the Rust migration

The main comparison uses the [verified build of `ee1158f`](https://github.com/akariworks-dev/regpick/actions/runs/52612420038)
and the published `regpick@0.99.1` from the isolated
[reference lockfile](../verification/legacy/package-lock.json). The candidate
is the unpublished `0.100.0-alpha.0`. [The measurement tools](https://github.com/akariworks-dev/regpick/tree/e98b89f8ae3667a0dbb5b820deeee3ca67262f75)
changed after that build. The engine, SDK and package inputs stayed the same
for the main run.

## Findings

- For 1,000 components, the npm launcher checked an update in 190 ms
  against 935 ms for 0.99.1. In a separate 30-run series those medians
  were 217 and 566 ms. Direct execution avoids Node startup.
- A 1,000-file SDK plan took 57 ms against 162 ms. A one-file plan
  took 11.5 ms against 8.6 ms. Both projects took less time to apply.
- CLI memory savings narrowed when TypeScript ran in a separate
  process. With the compiler and ten transforms, sampled peak memory
  across processes was 243 MiB through npm against 235 MiB in 0.99.1.
- The universal JS package shrank by 78%. With the Linux x64 engine
  and common dependencies, a fresh install transferred 8.83 times
  as many archive bytes.
- Synchronous SDK review remained slower than in-process JS. A
  [follow-up](#review-after-changing-the-worker) measured the improvement
  from decoding the same roster directly into typed records.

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
The compact data stores durations in ms to three decimal places and
memory in KiB. Archive records include SHA-256 digests. Session records give the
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

### Startup and latency spread

A separate run repeated each local command 30 times for 1,000 components.
Values are **median / empirical p95 / max** in ms. The p95 is the 29th
ordered result. The spread between runs, especially for the reference,
is a reason to compare participants within the same series.

| Operation    |                   Direct |                 Launcher |                  Reference |
| ------------ | -----------------------: | -----------------------: | -------------------------: |
| Version      |     9.23 / 21.04 / 22.25 | 101.78 / 212.12 / 362.30 |   150.42 / 390.86 / 574.48 |
| Add preview  |  53.40 / 240.23 / 243.45 | 151.77 / 267.39 / 380.57 |   400.47 / 793.42 / 916.24 |
| Update check | 105.45 / 376.82 / 378.09 | 217.36 / 475.55 / 546.31 | 565.63 / 913.72 / 1,004.06 |
| Validate     |   26.32 / 51.37 / 123.13 | 130.14 / 166.35 / 184.55 |   489.44 / 704.20 / 740.36 |

### Scaling with the registry

Each cell gives the median for **1,000 / 5,000 / 10,000** components
in ms, using six runs per size. The ordinary registry has disjoint
chains of five components. The shared import case redirects all but
two components through the same dependency to one provider. The wide
root lists every other component as a direct dependency. The workspace
cases retain one local edit per ten files.

| Operation                         |                         Direct |                       Launcher |                      Reference |
| --------------------------------- | -----------------------------: | -----------------------------: | -----------------------------: |
| Add preview                       |        58.55 / 311.77 / 856.70 |       159.48 / 445.78 / 857.24 |   798.05 / 1,132.05 / 2,115.53 |
| Update check                      |     103.57 / 813.93 / 1,276.84 |     190.43 / 708.70 / 1,360.36 |   934.67 / 2,090.69 / 2,913.43 |
| Validate                          |         25.58 / 79.45 / 166.89 |       128.16 / 177.71 / 279.76 |     489.08 / 947.05 / 1,483.70 |
| Shared transitive imports         |         26.18 / 86.30 / 189.29 |       126.56 / 196.41 / 371.49 |  505.75 / 3,871.18 / 15,873.83 |
| Wide root                         |        22.51 / 130.47 / 166.78 |       112.23 / 228.00 / 277.58 |   455.83 / 1,493.36 / 1,475.64 |
| Workspace merge preview           |     125.50 / 710.21 / 1,760.61 |     218.44 / 770.41 / 1,909.51 | 1,440.10 / 3,597.82 / 7,532.62 |
| With transforms                   |   458.63 / 1,054.24 / 1,994.12 |   583.41 / 1,034.38 / 2,106.28 | 1,687.46 / 4,358.64 / 7,376.21 |
| With transforms and type checking | 1,509.21 / 2,918.31 / 3,540.19 | 1,751.36 / 3,046.54 / 3,809.53 | 2,588.67 / 6,834.74 / 7,650.60 |

At 10,000 components, shared import validation took 371 ms through npm
against 15.87 s in the reference. Direct peak RSS grew from 12.27 to
37.05 MiB between the smallest and largest such fixtures. All imports
in this case can share one reverse walk. Constructing the graph and
visiting this one group takes expected O(V + E + F + I) time and
O(V + E + F + I) space for V vertices, E edges, F files and I imports
with bounded paths and component names.
Other provider groups and diagnostics can require additional walks.
See [import validation](PERFORMANCE.md#where-the-work-goes) for the
general bound. Three input sizes cannot establish an asymptotic bound.

The 5,000-component update is an example of run-to-run variation.
The direct command ranged from 556 to 1,029 ms and the launcher from
606 to 1,134 ms. The launcher still invokes that same native executable.
The ordering of these two medians does not show that the extra process
speeds up an update.

## Nested projects and remote registries

A separate run used the same two catalogs, 1,000 files, 100 edits and
a nested project without the pnpm link or NodeNext resolution. Each
value is the median of six commands in ms. The workspace configuration
changes more than one variable, so subtracting the pnpm
results would not isolate package manager overhead.

| Operation                         |   Direct | Launcher | Reference |
| --------------------------------- | -------: | -------: | --------: |
| Workspace status                  |    37.17 |   109.16 |    332.90 |
| Workspace merge preview           |   114.51 |   226.82 |  1,096.53 |
| With transforms                   |   351.40 |   502.65 |  1,118.79 |
| With transforms and type checking | 1,707.18 | 1,974.61 |  2,528.95 |

The loopback server added 20 ms per response for 1,000 components.
The last two columns count requests and the maximum number in flight.
Both counts matched across all six trials of every implementation.
Times are medians in ms.

| Operation        |   Direct | Launcher | Reference | Requests | Peak |
| ---------------- | -------: | -------: | --------: | -------: | ---: |
| Validate inline  |    72.60 |   157.31 |    442.30 |        1 |    1 |
| Validate split   | 2,853.68 | 3,049.81 |  3,469.29 |    1,001 |    8 |
| Fill cache       | 4,506.28 | 4,218.94 |  4,245.06 |    1,001 |    8 |
| Validate warm    |    45.05 |   138.53 |    782.16 |        0 |    0 |
| Validate offline |    52.40 |   171.77 |    988.54 |        0 |    0 |

The split registry needs a manifest followed by at least 125 waves of
file requests at this concurrency. Even without local work that costs
about 2.52 s in simulated latency. Cache fill times overlap. Avoiding
the requests entirely had a much larger effect than changing engines.

## Memory across processes

GNU time's maximum RSS can obscure the cost of the JS launcher and a
simultaneously running compiler. A read-only cgroup hierarchy prevented
creating a separate memory cgroup per command. Two additional Linux passes
read `Pss` from `/proc/<pid>/smaps_rollup` for the 1,000-component pnpm
workload. PSS apportions shared pages between processes. The sampler
adds the values in one sweep and keeps the largest observed sum, excluding
GNU time and the test harness. Timings from these passes are excluded
from the latency tables.

Each cell gives **largest process RSS / sampled tree PSS** in MiB.
The first number uses the original six runs. The second uses six new
runs in private POSIX sessions with a 2 ms pause after each sweep.
The median elapsed time per nonempty sample for the three merge
workloads ranged from 12.9 to 19.6 ms, including scanning and the pause.
Processes can change between reads, so these samples can miss short peaks.

| Operation                         |          Direct |        Launcher |       Reference |
| --------------------------------- | --------------: | --------------: | --------------: |
| Update check                      |   18.87 / 16.65 |   35.08 / 41.04 |   80.31 / 64.75 |
| Workspace merge preview           |   19.76 / 18.00 |   35.08 / 42.83 |   82.83 / 72.34 |
| With transforms                   |   66.93 / 74.03 |   65.37 / 92.65 |  106.23 / 91.86 |
| With transforms and type checking | 203.66 / 221.38 | 209.37 / 242.78 | 246.40 / 234.53 |

In the last row the launcher used three processes at once. Its tree
was slightly larger than the reference even though no single process
reached the reference peak. A cross-check using recursive process
enumeration with 5 ms between sweeps gave 217.84, 239.63 and 233.99 MiB
for that row. Both samplers missed some short commands, especially direct
startup. The data uses `null` for a missing reading.

## Reviewed updates

One component owns the requested number of short files. A fresh temporary
project and v5 state are recreated before each attempt. The SDK times
`plan`, one grouped answer when applicable and `apply` individually.
The CLI checks an approval with `--expect-plan`. No packages are installed.
Each case checks the full proposal, approval, final bytes and hashes.
The installation timestamp must be valid but can differ across trials.

The median of five first calls on a one-file update was 19.70 ms to
import and open the new SDK, 52.91 ms to plan and 26.78 ms to apply.
The old SDK took 71.25, 37.27 and 88.73 ms respectively. Both SDKs are
loaded in each fresh JS process, with the candidate first. The next table
uses subsequent calls in a shared JS process, each with a new worker on
the native side. CLI measurements always start new processes.

Each cell gives **plan ms / apply ms**, using 30 observations at one
file and five each at 100 and 1,000. The SDK and CLI do different work
at their boundaries. Within each row they use the same ready plan ID.

| Files |              SDK |        SDK 0.99.1 |           Direct |          Launcher |        CLI 0.99.1 |
| ----: | ---------------: | ----------------: | ---------------: | ----------------: | ----------------: |
|     1 |    11.51 / 24.06 |      8.63 / 45.87 |    14.01 / 30.53 |   115.68 / 140.50 |   214.96 / 295.25 |
|   100 |   17.16 / 170.09 |    24.35 / 425.55 |   16.35 / 251.74 |   112.45 / 371.19 | 199.55 / 1,232.89 |
| 1,000 | 57.14 / 2,942.64 | 161.79 / 6,767.18 | 67.62 / 3,347.55 | 161.20 / 4,705.43 | 543.76 / 6,249.16 |

The one-file SDK plan was slower in the native build. The empirical
95th percentile of the 30 repeated plans was 27.91 ms (reference 33.64).
For the apply calls it was 62.25 ms (reference 87.12). The 29th ordered
sample is a noisy indicator of the tail. A longer run on a quiet host
would be needed to set a latency target.

For explicit SDK decisions, each project has the listed number of edited
files. One grouped `registry` answer covers all of them. The comparison
checks the draft and ordered answers in addition to the ready reference.

| Files | Decisions | Plan ms | Resolve ms | Apply ms | 0.99.1 plan / resolve / apply ms |
| ----: | --------: | ------: | ---------: | -------: | -------------------------------: |
|   100 |         1 |   18.22 |      21.42 |   353.51 |         21.69 / 26.34 / 1,098.81 |
|   100 |       100 |   16.92 |      20.71 |   304.18 |           27.28 / 28.13 / 719.62 |
| 1,000 |     1,000 |   45.90 |      66.85 | 4,045.00 |       133.69 / 172.94 / 5,653.26 |

These are six trials per cell. Timing a write also measures storage
latency, re-evaluation under the lock, staging and recovery preparation.
Comparing two runs with different answers does not isolate a per-answer
cost. The grouped decision here requires one call to `resolve`, regardless
of the number of submitted IDs.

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

In the first build the synchronous review calls were slower than
the previous in-process implementation. The roster has five profiles and 12 revisions per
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
3,214,079 reply bytes for evaluation alone. Across 12 evaluation calls,
a median 959 ms elapsed inside `spawnSync`, including the pipes and the child process. The parent also
copies evidence without invoking JSON hooks, serializes it and validates
the worker result. Rendering starts another worker.

### Review after changing the worker

The worker now decodes named roster records directly and writes typed
replies. For data-only calls it borrows text during request selection
from a prefix capped at 32 MiB. Longer inputs continue through the same
decoder. This cap limits temporary buffering. Total memory and accepted
messages can exceed it. Project reads and writes keep their own protocol.
The SDK also checks the types of project, owner and profile before a
JSON hook could replace a label.

The [updated CI build](https://github.com/akariworks-dev/regpick/actions/runs/52636172700)
was installed in a separate consumer alongside `ee1158f` and 0.99.1.
[All observations](measurements/52d912f-linux-x64.jsonl) use the same
Linux host. The comparison rotates the three installed APIs for 30
calls per cell. Every result matched the expected value. The comparison
between the two native versions uses strict equality of complete
structures. The reference comparison uses JSON semantics to omit
`undefined` properties. Markdown must match exactly.

Each cell gives the **median / empirical p95** in ms. The last column
counts rounds in which the new SDK took less time than `ee1158f`.
It describes variation within this series. It cannot establish a
latency target on a shared machine.

| Projects or components | Operation     |          0.99.1 |             ee1158f |             52d912f | Faster rounds |
| ---------------------: | ------------- | --------------: | ------------------: | ------------------: | ------------: |
|                    100 | Evaluate      |     3.37 / 5.54 |       28.75 / 49.94 |       22.54 / 51.72 |            21 |
|                    100 | With Markdown |    4.04 / 22.63 |       39.86 / 93.68 |       39.40 / 88.06 |            21 |
|                    100 | Collect       |    3.13 / 18.81 |       32.79 / 65.59 |       32.16 / 51.03 |            20 |
|                  1,000 | Evaluate      |   25.27 / 46.57 |     144.33 / 344.81 |     118.66 / 233.08 |            24 |
|                  1,000 | With Markdown |   33.40 / 73.66 |     225.64 / 446.47 |     177.86 / 276.56 |            24 |
|                  1,000 | Collect       |   13.15 / 36.27 |     105.50 / 360.74 |      95.07 / 155.94 |            21 |
|                 10,000 | Evaluate      | 287.49 / 603.94 | 1,605.07 / 2,013.99 | 1,239.19 / 1,781.11 |            25 |
|                 10,000 | With Markdown | 362.00 / 680.18 | 2,071.82 / 2,634.53 | 1,580.86 / 2,171.97 |            30 |
|                 10,000 | Collect       | 153.06 / 260.18 |   814.33 / 1,239.24 |   738.32 / 1,116.97 |            20 |

For 10,000 projects the median time to evaluate and render fell by 23.7%
between the two native builds. It was still 4.4 times the 0.99.1 median.
At 100 projects the median for the same operation changed by just 1.1%.
The variation across rounds was much larger than that difference.

A separate six-run check passed identical recorded requests to both
release binaries with GNU time, a file as standard input and a pipe for
the reply. This avoids the JS evidence copy, stringification and
validation. It also changes the input transport. Subtracting these
results from the SDK timings would not isolate JS cost. Each row gives
**elapsed ms / largest process RSS in MiB** at 10,000 rows or components.
Every reply matched the captured bytes.

| Method                    | Request bytes | Reply bytes |           ee1158f |         52d912f |
| ------------------------- | ------------: | ----------: | ----------------: | --------------: |
| `evaluateReadiness`       |    23,324,045 |   3,214,079 | 1,085.02 / 178.98 | 853.44 / 153.89 |
| `renderReadinessMarkdown` |     3,214,139 |   1,024,380 |    186.42 / 59.98 |  166.43 / 50.35 |
| `summarizeReadiness`      |     6,524,103 |         623 |   623.24 / 115.94 | 433.04 / 104.22 |

A 37,325,045-byte request exercised the streaming path. Both versions
returned byte-identical evaluations with 16,000 ready projects. Separate
probes on the review and plugin channels accepted a valid document padded
to one byte below the cutoff, exactly at it and one byte above it. Both
rejected a second document after the cutoff. The Rust test also exercises
every split of a small request with multibyte text and invalid packets.

The installed SDKs also agreed on the policy decisions and the complete
1,629,345-byte Markdown report for the 16,000-project case.

## Download and installation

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

A local npm registry served the exact tarballs including `jiti@2.7.0`
and `semver@7.8.6`. Ten alternating pairs on Linux x64 installed into
empty projects with scripts, audit and funding messages disabled.
The repeat used the preceding install's npm cache. Each lockfile was
then exercised with `npm ci --offline` and checked for the expected CLI
version. The new lock listed all five platform alternatives and installed
only Linux x64. Installed size sums regular package files, excluding the
generated npm lock and links.

| Version         | Cold archive bytes |  Cold ms | Repeat ms | Installed bytes |
| --------------- | -----------------: | -------: | --------: | --------------: |
| 0.99.1          |            791,003 | 1,033.53 |    741.07 |       3,020,789 |
| 0.100.0-alpha.0 |          6,984,496 |   857.22 |    867.44 |      18,796,000 |

Both repeat installs made zero requests. The candidate needed 8.83 times
the archive bytes on an empty cache. Cold ranges overlapped and a loopback
registry has no meaningful download distance. These times do not predict
an install from the public registry.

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
