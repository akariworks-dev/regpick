# Performance and complexity

The CLI builds one proposal per command. Costs depend on source bytes, the
dependency graph, edits and the requested output. A count of components alone
does not bound any of these. Lookup costs below assume average constant-time
hash table operations on bounded keys. For long paths and identifiers include
the bytes hashed or compared. Parsing, filesystem latency, the TypeScript
compiler and arbitrary plugin or package commands have separate costs.

## Where the work goes

- **Dependency order.** An iterative depth-first traversal over V reachable
  components and E edges takes O(V + E) time and O(V) extra space, plus any
  reported issues. The graph itself takes O(V + E) space. A reusable traversal
  avoids clearing a registry-sized array for every independent shadcn root.
  Asking for many overlapping closures can still visit a shared dependency
  more than once.
- **Interactive selection.** Within a proposal, resolve names to indices
  once per selection. Pack E dependency indices in one array with V row
  boundaries. A forward pass checks which components can still be selected.
  A reverse pass keeps the dependencies of every feasible request. Each
  recalculation takes O(V + E) time, O(V + E) for the graph and O(V) for
  selection flags. An answer covering all remaining files requires at most
  one recalculation. Independent answers can require repeated recalculations.
- **Import validation.** Build a path index and reverse dependency lists.
  Direct imports use membership queries. Group the remaining I imports by
  their ordered candidate providers and run at most one reverse walk per
  group. With F files, G groups and U unsatisfied imports, the bound is
  O(F + V + E + I + (G + U)(V + E) + Σ Aᵢ log Aᵢ) time, where Aᵢ counts
  components reported as affected by finding i. Space is O(F + V + E + I)
  plus the reports. The shared-provider case needs one walk. Distinct groups
  and large diagnostics can still be expensive. There is no all-pairs table.
- **Tracked files.** Hashing B bytes takes O(B) time. Status uses a 32 KiB
  read buffer per streaming hash, plus the state, path index and report.
  Installation keeps input and proposed content for rechecking, review and
  recovery. Immutable text and identical originals share storage. Eight
  slots bound pending and completed file requests together. A slow earlier
  response cannot cause an unbounded queue of later bodies. Scheduling F
  files costs O(F) queue operations and O(1) slots, excluding network
  polling and response bytes. The plan still retains the content it needs.
  Installation cancels the window on a failed read. Validation visits every
  result in input order.
- **Originals.** Auditing a portable or private original streams B bytes in
  O(B) time and O(1) auxiliary space. A 32 KiB buffer keeps at most three
  bytes between reads to validate a split UTF-8 character. Private originals
  also need a checksum over the cache name and payload. The audit memoizes
  a result per distinct storage kind and digest. A merge retains at most
  1 MiB of each original and local input for alignment. Hashing and UTF-8
  validation continue past that limit. The registry body, requested diffs
  and compiler inputs can still require memory proportional to their size.
- **Git history.** One pass over H bytes of tree entries indexes regular
  files by relative path in expected O(H) time and O(H) space. A single
  batch process streams B requested blob bytes in O(B) time, plus per-path
  lookups. Hashing needs a 32 KiB buffer. Parsing a historical document
  also needs its contents. These bounds exclude Git's own object storage
  and decompression work.
- **Shared documents.** JSON pointer overlap checks use a trie over decoded
  path segments. Insertion takes expected linear time and at most linear
  space in their total length. Splicing K CSS or JSON edits into immutable
  source takes O(K log K + B) time and O(K + B) space, where B includes
  source and replacement bytes. Equal insertion positions keep their order.
- **Package ranges.** At each intersection, compare the surviving intervals
  with the next requirement's alternatives. For counts Sᵢ and Tᵢ, this costs
  O(Σ Sᵢ Tᵢ) expected time. Deduplicate as intervals are generated. Peak
  working space depends on the largest input and surviving result, including
  prerelease constraints. Alternative-heavy ranges can cost much more than
  exact versions.
- **Approvals.** Canonical evidence uses JavaScript key ordering. For B
  serialized bytes and object or selection sizes kᵢ, budget O(B + Σ kᵢ log kᵢ)
  time. Stream the next state into the digest to avoid a second serialized
  lockfile. Evidence, sort buffers and the rest of the proposal still take
  space proportional to their size.
- **Line merges.** Intern lines in expected O(B) time. Given N and M lines
  and shortest insertion/deletion distance D, the Myers frontiers and
  divide-and-conquer reconstruction take O((N + M)(D + 1)) comparisons and
  O(N + M) auxiliary space. Pure insertion or deletion needs two linear
  scans. Opposite extremal alignments identify the matches that are certain.
  A merge requires agreement of all considered scripts. The conflict scan
  walks the two ordered scripts and their touching pairs, plus replacement
  comparisons. It stores positions and reported sites. A text merge allows
  up to 1 MiB and 20,000 lines per input, 2,048 edits and a 500 ms search
  budget per side. Ambiguity can suppress a line number. Exceeding the work
  limit leaves the change for review.
- **Publishing.** For F file operations and J bytes of journal and previous
  lockfile, a quiet batch spends O(F + J) on state guards with inotify
  on Linux or kqueue on macOS. The writer compares path identities and
  checks for inode events before each change. It hashes at both batch
  boundaries. Watch loss, file changes and unsupported platforms require
  rechecking or stopping. The fallback hashes both files before every
  mutation at a total cost of O(F × J). In addition, the
  writer reads targets, stages changed bytes and retains backups on disk.
  Saving, validating and restoring a file each stream B bytes in O(B) time
  and O(1) auxiliary space with a 32 KiB buffer. Restoring a lockfile also
  parses its JSON and requires O(J) space. A failed digest check discards
  the staged output. Publication and cleanup check the open file's identity.
  The project lock coordinates Regpick writers. Unrelated programs can still
  race a filesystem operation.

## Reproduce the measurements

Build both implementations from the checkout. The comparisons use GNU
`time` (set `REGPICK_TIME_BIN` to its absolute path if needed).

```sh
npm ci
npm run build
cargo build --locked --release
for n in 1000 5000 10000
do
  node scripts/benchmark-registry.mjs --native target/release/regpick \
    --local --transitive --size "$n" --runs 3 --json
done
node scripts/benchmark-registry.mjs --native target/release/regpick \
  --local --workspace --size 100 --runs 3 --json
node scripts/benchmark-registry.mjs --native target/release/regpick \
  --latency 20 --size 80 --runs 3 --json
node native/benchmark-merge.mjs
node native/benchmark-backups.mjs
node native/benchmark-bases.mjs
python3 -B native/tests/benchmark_choices.py target/release/regpick --sizes 1000 2000 4000 8000
```

The tables below use medians of three fresh processes on a shared Linux
x86-64 machine with Node 24.22.3 and Rust 1.100.1. Unless specified, the
comparison uses Regpick 0.99.0. The timings
include process startup. Peak RSS is GNU time's high-water mark, **not** the
sum of all concurrent processes. Results depend on the machine, filesystem
cache and scheduling. Use the same host to compare revisions.

The registry harness alternates execution order, compares JSON and exit
status, requires identical plan IDs for native comparisons and checks request
counts. Each implementation uses its own HTTP cache. The warm-cache sample
follows one cache fill, measured separately.

### Local registry

These timings include reading and producing the command's report. The shared
import fixture links all but two items to item 1, which supplies item 0
transitively. It isolates the impact of reusing reverse graph walks. It is
not representative of all registries.

| 10,000 components                    |  Rust ms |    npm ms | Rust MiB | npm MiB |
| ------------------------------------ | -------: | --------: | -------: | ------: |
| `--version`, independent of size     |     7.29 |    146.38 |     6.30 |   51.51 |
| `list`                               |    95.19 |    307.49 |    30.00 |   83.73 |
| `add --all --dry-run`                |   435.90 |  1,624.19 |   109.27 |  175.52 |
| `update --check`                     | 1,192.37 |  2,341.33 |   104.25 |  272.06 |
| `doctor`                             |   314.62 |  1,929.55 |    48.42 |  147.57 |
| `validate`                           |   148.64 |  1,059.16 |    32.63 |  115.61 |
| `validate`, shared transitive import |   123.01 | 10,964.82 |    37.13 |  286.77 |

| Components | Rust shared import ms | npm shared import ms | Rust MiB | npm MiB |
| ---------: | --------------------: | -------------------: | -------: | ------: |
|      1,000 |                 18.75 |               349.87 |    12.05 |   81.55 |
|      5,000 |                 77.00 |             2,985.16 |    22.77 |  153.75 |
|     10,000 |                123.01 |            10,964.82 |    37.13 |  286.77 |

### Checking originals

`benchmark-bases.mjs` measures `doctor --bases --json` on a modified
file with one stored original. The fixture puts a four-byte character
across a buffer boundary. The harness compares each result to the complete
npm report, outside the measured process. The baseline uses the 0.99.1
binary from `ae2c274`. Pass an optional binary path as the first argument.

| Storage  | File MiB | Before ms | Streaming ms | Before MiB | Streaming MiB |
| -------- | -------: | --------: | -----------: | ---------: | ------------: |
| Portable |        1 |     11.03 |        11.82 |      10.36 |          9.04 |
| Private  |        1 |     13.80 |        16.73 |      11.16 |          8.85 |
| Portable |       64 |    103.69 |        71.13 |      73.42 |          8.85 |
| Private  |       64 |    320.06 |       117.13 |     137.28 |          8.98 |

The 1 MiB cases were slightly slower on this run. The peak memory for
both storage kinds now stays close to the process startup footprint.

The same benchmark runs `update --merge --dry-run --json` with a 64 MiB
original, a separately edited 64 MiB local file and a short incoming version.
The result must match npm's `too_large` decision and exact approval ID. The
baseline includes the streaming audit, before limiting the merge reader.

| Storage  | Before ms | Bounded ms | Before MiB | Bounded MiB |
| -------- | --------: | ---------: | ---------: | ----------: |
| Portable |    507.22 |     166.03 |     137.73 |       10.93 |
| Private  |    292.01 |     213.03 |     201.72 |       10.16 |

### File backups

`benchmark-backups.mjs` creates one tracked binary asset. It measures
`remove --yes` and a separate `init --yes` recovering a removal interrupted
in the npm writer. Setup and verification run outside the measured process.
The benchmark checks restored bytes, the exact old lockfile and cleanup.

| Operation | File MiB | Before ms | Streaming ms | Before MiB | Streaming MiB |
| --------- | -------: | --------: | -----------: | ---------: | ------------: |
| Remove    |        1 |     32.50 |        24.54 |      10.91 |          8.89 |
| Recover   |        1 |     14.82 |        17.89 |      10.80 |          8.71 |
| Remove    |       64 |    448.67 |       348.45 |      73.91 |          9.02 |
| Recover   |       64 |    237.50 |       248.18 |      73.74 |          8.74 |

The baseline is `4c05234`. Pass the path to a built binary as the first
argument to repeat the comparison. Recovery times varied with disk load.
The memory saving comes from streaming each file even when the last byte
fails verification. Plans and lockfiles still scale with project size.

### Bulk conflict decisions

This 0.99.1 test creates one local file per conflicting component and one
new component. In a POSIX pseudo-terminal it selects “Keep all remaining
local files” for `add --all` and confirms the remaining write. It times
the CLI and the terminal driver. Fixture creation and checks of every file
and the final lockfile are outside the timed interval. Pass a second
executable to the script to alternate the builds.

| Conflicting files | Per-component recalculation (ms) | One recalculation (ms) |
| ----------------: | -------------------------------: | ---------------------: |
|             1,000 |                            96.25 |                  50.40 |
|             2,000 |                           325.54 |                  74.85 |
|             4,000 |                          1011.59 |                 129.45 |
|             8,000 |                          3929.07 |                 256.16 |

The previous build (`d8e10f2`) repeated scope selection for every dropped
component. With V independent one-file components, this could require
O(V²) work for one answer. A bulk choice now consumes the pending file
questions together. For F file decisions on a graph with V changes and E
edges, this step takes expected O(F + V + E) time and O(F + V + E) space,
excluding the cost of processing variable-length names and output.

### Near the merge limit

The merge benchmark at `8f5be44` installs 19,999 lines with a portable base. It inserts a
first line locally, replaces evenly spaced lines and changes the penultimate
line upstream. The last case repeats 23 distinct lines before a unique tail.
Times cover `update --dry-run --json --merge --no-install`.

| Local replacements    | Rust ms |  npm ms | Rust MiB | npm MiB | Rust result | npm result |
| --------------------- | ------: | ------: | -------: | ------: | ----------- | ---------- |
| 8                     |   17.14 |  202.52 |    11.60 |   63.86 | merge       | merge      |
| 1,000                 |   64.74 |  702.77 |    11.45 |   72.25 | merge       | too_large  |
| 1,000 with repetition |   56.52 | 1081.07 |    10.61 |   99.57 | merge       | too_large  |

The last two rows have **different results**. A time budget can expire in
only one runtime or on a slower machine. Run the preview and apply with the
same build. If the result changes, `--expect-plan` refuses the stale ID.
The benchmark compares complete reports for the same outcome, checks refusal
without changing the file or lockfile when the outcomes differ, applies the
merged plan and checks every output byte. The previous Rust implementation
(`9aaba4c`) stored a band of edit costs. A separate run of the 1,000-change
unique-line case used about 50 MiB, now about 11 MiB.

### Workspace and network

The workspace uses 100 components in two catalogs, with a local edit to every
tenth item. Checking a real TypeScript project still incurs compiler startup
and analysis. A previous run on 0.98.0 measured 1,734 ms with the adapter
and 1,629 ms in npm for the last row. Treat the ordering of that row as
sensitive to the machine and load.

| Nested workspace                |  Rust ms |   npm ms | Rust MiB | npm MiB |
| ------------------------------- | -------: | -------: | -------: | ------: |
| Status                          |    13.19 |   260.25 |     8.55 |   56.39 |
| Merge                           |    15.19 |   274.34 |    11.02 |   60.44 |
| Merge and 10 JS transforms      |   324.21 |   477.86 |    76.18 |   84.60 |
| Merge, transforms and typecheck | 1,098.15 | 1,256.51 |   198.07 |  209.57 |

The HTTP fixture uses a loopback server and 20 ms of added latency per
request. Validation of 80 separate files made 81 requests in each runtime
with a peak of eight in flight. Its median was 264 ms and 15 MiB in Rust,
517 ms and 87 MiB in npm. The warm and offline samples made zero requests.
Real network and registry limits can dominate this comparison.

## Edit, test and package costs

The crate boundary matters during development. For an isolated comparison
on 0.98.0 use two scratch checkouts from this branch, `56cf6d5` before the
split and `8526f6d` after it. Use a separate target directory per checkout,
locally cached Cargo dependencies and an installed TypeScript toolchain.

```sh
# Before the split
cargo test --locked --offline --bin regpick never_guess_a_repeated_line_or_process_binary_text
# After the split
cargo test --locked --offline -p regpick-merge --lib never_guess_a_repeated_line_or_process_binary_text
# TypeScript
SKIP_BUILD=1 node_modules/.bin/vitest run src/domain/__tests__/merge.test.ts -t 'withholds ambiguous locations'
```

For each command, measure a no-edit run, change the binary-input rejection
from `unsupported` to `overlap` in the merge function, confirm failure, restore
the line and confirm success. Repeat the triplet three times. The wall time
includes starting the test runner. Each test covers the same regression
within a different set of assertions.

| Focused test                 | No edit (s) | Failing edit (s) | Fix (s) | Peak MiB on failure |
| ---------------------------- | ----------: | ---------------: | ------: | ------------------: |
| Rust CLI binary before split |       0.202 |            3.714 |   4.188 |               1,160 |
| Rust merge crate             |       0.084 |            0.308 |   0.455 |                 152 |
| TypeScript                   |       0.831 |            0.865 |   1.105 |                 130 |

The first run with empty Rust targets took 107 s for the binary and 18 s for
the merge crate. The installed TypeScript test started in 0.63 s. Those are
single observations with dependencies available locally. The Rust targets
occupied about 1.8 GiB and 131 MiB respectively. Changes spanning the full
CLI still pay the larger compile and link costs.

The stripped 0.99.0 Linux x86-64 executable is about 14.1 MiB. The private
archive with SDK and notices is about 6.0 MiB compressed, versus about 389 KiB
for the regular npm package. Measure with `npm run pack:native -- --test` and
`npm pack --dry-run --ignore-scripts --json`. The native package needs a
separate build and test per OS and architecture. These figures exclude
installed npm dependencies and the project's compiler.
