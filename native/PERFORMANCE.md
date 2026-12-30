# Performance and complexity

The CLI builds one proposal per command. Costs depend on source bytes, the
dependency graph, edits and the requested output. A count of components alone
does not bound any of these. Lookup costs below assume average constant-time
hash table operations on bounded keys. For long paths and identifiers include
the bytes hashed or compared. Parsing, filesystem latency, the TypeScript
compiler and arbitrary plugin or package commands have separate costs.

## Where the work goes

- **npm launcher and SDK.** One worker handles one request. Verifying an
  executable of S bytes takes O(S) time and a 64 KiB read buffer. A JS
  process can reuse a digest when the file identity, size and timestamps
  still match. Query and reply transport take O(B) time and space in their
  combined JSON size, apart from object validation and domain work. Both
  sides can hold serialized and decoded values simultaneously. The data-only
  channels buffer up to 32 MiB to borrow strings during deserialization.
  Larger messages stream through the same parser starting at the buffered
  prefix. The decoded tree and the full message can both be larger. The
  worker serializes typed reports directly into the reply. Synchronous
  review helpers block their calling JS thread. A terminal command or a
  direct call to the Rust library does not use this SDK protocol.
  Checking replay decisions takes one pass over prior answers and new
  selections, O(A) time for A submitted IDs and O(1) extra space. The
  decoder does not build dependency graphs or copy the replay list.
- **Dependency order.** An iterative depth-first traversal over V reachable
  components and E edges takes O(V + E) time and O(V) extra space, plus any
  reported issues. The graph itself takes O(V + E) space. A reusable traversal
  avoids clearing a registry-sized array for every independent shadcn root.
  Asking for many overlapping closures can still visit a shared dependency
  more than once.
- **Interactive selection.** Validate K component or update picks against
  N displayed options in O(N + K) time and O(N) flags. The flag order
  matches the offer, independent of click order. Within a proposal,
  resolve names to indices once per selection. Pack E dependency indices
  in one array with V row boundaries. A forward pass checks which components can still be selected.
  A reverse pass keeps the dependencies of every feasible request. Each
  recalculation takes O(V + E) time, O(V + E) for the graph and O(V) for
  selection flags. An answer covering all remaining files requires at most
  one recalculation. Independent answers can require repeated recalculations.
  For a group of K out of P pending file questions, when no component is
  pruned, updating the queue takes O(K) for a prefix or O(P) for a sparse
  group and O(1) extra space. The planner only rescans all components and
  files to rebuild the queue if pruning invalidates their indices.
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
- **Review collection.** For P projects, R observed plugin and external
  revisions and A approved entries, the collector builds indexes by
  profile and then evaluates each row. This costs expected O(P + R + A)
  time and space, plus input decoding, label bytes and sorting the
  emitted findings. Sorting D identifiers across all lists costs at most
  O(D log D). No pairwise project comparison is needed. Release Markdown
  reindexes the retained problems and checks counters in expected linear
  time in the report size. A readiness row limit bounds the presentation.
  Checking the input and computing the headline still visit every project.
- **Approvals.** Canonical evidence uses JavaScript key ordering. For B
  serialized bytes and object or selection sizes kᵢ, budget O(B + Σ kᵢ log kᵢ)
  time. Stream the next state into the digest to avoid a second serialized
  lockfile. Evidence, sort buffers and the rest of the proposal still take
  space proportional to their size. K explicit conflict answers use
  O(K log K) time for canonical sorting and O(K) extra pointers. Sorting
  by ID is stable because skipping an owner can reopen a document question
  with the same ID. Earlier and later answers must stay in replay order. The
  writer re-evaluates the operation before consuming an approval. A stored
  plan ID does not make the second evaluation constant time.
- **Line merges.** Intern lines in expected O(B) time. Given N and M lines
  and shortest insertion/deletion distance D, the Myers frontiers and
  divide-and-conquer reconstruction take O((N + M)(D + 1)) comparisons and
  O(N + M) auxiliary space. Pure insertion or deletion needs two linear
  scans. Opposite extremal alignments identify the matches that are certain.
  A merge requires agreement of all considered scripts. The conflict scan
  walks the two ordered scripts and their touching pairs, plus replacement
  comparisons. It stores positions and reported sites. A text merge allows
  up to 1 MiB and 20,000 lines per input and 2,048 insertions and
  deletions combined per side. The two sides share a budget of 16,777,216
  units charged for frontier cells and recursive input lengths. A matching
  run can involve many comparisons within one cell. The work count is not
  an instruction count. Exceeding the byte, line or edit caps gives a
  completed conflict. Exhausting work or reaching the cooperative 30-second
  watchdog aborts analysis without a plan. Optional diffs have a separate
  budget and 4 MiB / 100,000-line caps. See [merge decisions](README.md#reproducible-merge-decisions).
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
  parses its JSON and requires O(J) space. Reading back each staged file
  before publication adds one O(B) pass with the same fixed buffer size.
  A digest mismatch discards the staged output. Publication and cleanup
  check the open file's identity.
  The project lock coordinates Regpick writers. Unrelated programs can still
  race a filesystem operation.

## Measurement plan after migration

See [the results and individual samples](MEASUREMENTS.md) for the separate
post-migration pass. Performance runs are independent of correctness and
package promotion. The [pre-cutover
measurements](https://github.com/akariworks-dev/regpick/blob/47df0faf4553d0f2a429ab6aeecac03a9480793c/native/PERFORMANCE.md)
used different entry points and limits. Do not mix them with a new run.

1. Choose one verified commit and archive set. Record OS, architecture,
   libc, storage, CPU quota, available memory, Rust, Node, npm, pnpm and
   TypeScript versions, Cargo profile and archive hashes. Use a quiet
   dedicated host for latency comparisons. Preserve the raw samples.
2. Run the same workload via the direct release CLI, npm launcher and,
   where applicable, the installed SDK. Compare success, action counts,
   diagnostics, request counts, canonical plan IDs and written bytes before
   interpreting numbers. Use npm 0.99.1 from `verification/legacy` as the
   independent reference for compatible cases. Separate historical timeouts,
   completed conflicts and incomplete analyses. A changed answer is a
   correctness finding even if the run was faster.
3. Isolate cold startup and warm invocations. Alternate the order of the
   implementations, reset fixtures between mutations and keep caches separate.
   Collect at least five trials for the initial medians. Use at least 30
   samples per cell for a follow-up latency distribution. Report outliers
   and machine load. GNU time's `%M` reports the largest process peak in
   KiB on Linux. For simultaneous worker and JS host memory, also measure
   the whole process tree in a fresh cgroup. Report these metrics separately.
4. Scale local registry size through 1,000, 5,000 and 10,000 components.
   Vary dependency fan-out, transitive imports, workspace configuration,
   repeated lines, the location of edits, the number of manual answers,
   transaction length and original size. Use a loopback server to distinguish
   inline, split, fill, warm and offline requests. Measure TypeScript and
   plugin overhead separately. Include refusal and recovery paths.
5. Check fresh and incremental build time for a policy edit, a CLI edit
   and a JS adapter edit. Report the compressed size of the universal
   package, its one installed dependency and the uncompressed executable
   per target. Measure a cold install in an empty npm cache and a repeat
   install. Do not add all five binaries together as one user's download.
6. If a repeatable regression appears, profile the failing case, preserve
   the fixture and repeat correctness checks before accepting a change.
   Treat manual workflow thresholds as investigation triggers. Never change
   a consent, integrity or recovery check to meet a latency target.

### Entry points for the final measurement pass

Use Linux with GNU `time` or set `REGPICK_TIME_BIN` to its absolute path.
Use Node 24, the pinned Rust toolchain, pnpm 10 for workspaces and Python
3 for a real terminal. The optional [manual workflow](../.github/workflows/benchmark.yml)
covers only the direct native registry and workspace comparison. Timing
is outside `npm run check` and `npm run check:release`.

Start with a clean checkout. Use the universal and matching platform
package from a verified CI run or build a local preview pair as below.
Keep `verification/legacy` in a disposable checkout. Neither engine is
resolved from the user's PATH.

```sh
npm ci
npm run test:reference
work=$(mktemp -d)
npm run pack:preview -- "$work/packages"
mkdir "$work/consumer"
echo '{"private":true}' > "$work/consumer/package.json"
npm install --prefix "$work/consumer" --ignore-scripts --offline --no-audit --no-fund \
  "$work/packages/"*.tgz
host="$work/consumer/node_modules/regpick"
engine=$(node --input-type=module -e \
  'import { installedPair } from "./scripts/benchmark-utils.mjs"; console.log(installedPair(process.argv[1]).rust)' "$host")
```

`--installed` resolves the platform dependency from that consumer and
checks the executable digest before the run. The same file runs directly,
via the installed launcher and through the SDK. Plugin and compiler
measurements provide the direct CLI with the matching JS host. Each
CLI sample starts a new process. Timings include GNU time and process
creation. Fixture setup and output comparisons are outside the interval.

```sh
for size in 1000 5000 10000; do
  node scripts/benchmark-registry.mjs --installed "$host" --size "$size" \
    --local --workspace --pnpm --transitive --runs 6 --json > "$work/local-$size.json"
done
node scripts/benchmark-registry.mjs --installed "$host" --size 1000 --local \
  --workspace --runs 6 --json > "$work/nested.json"
node scripts/benchmark-registry.mjs --installed "$host" --size 1000 \
  --latency 20 --runs 6 --json > "$work/loopback.json"
node scripts/benchmark-registry.mjs --installed "$host" --size 1000 \
  --local --runs 30 --json > "$work/repeated.json"
for task in merge bases backups; do
  node "native/benchmark-$task.mjs" --installed "$host" --runs 6 > "$work/$task.log"
done
python3 native/tests/benchmark_choices.py --runs 6 -- "$engine" "$host/bin/regpick.js" \
  > "$work/choices.jsonl"
```

The CLI comparison rotates the starting command, checks proposals
including their IDs and records all elapsed times and process peaks.
The loopback server counts actual requests. Each cache fill starts empty.
Warm and offline calls reuse only the corresponding fill. Merge samples
are grouped by outcome so a historical timeout cannot count as a
successful merge. Recovery starts from a real interrupted 0.99.1 removal.
The terminal test exercises the current prompts, including retaining all
local files and publishing one new file.

```sh
for size in 1 100 1000; do
  node scripts/benchmark-project.mjs --installed "$host" --size "$size" \
    --runs 5 > "$work/project-$size.json"
done
for count in 1 100; do
  node scripts/benchmark-project.mjs --installed "$host" --size 100 \
    --decisions "$count" --runs 6 > "$work/answers-$count.json"
done
node scripts/benchmark-review.mjs --installed "$host" --runs 6 > "$work/review.jsonl"
```

The project run times `plan`, one grouped `resolve` when needed and
`apply` separately. Each sample starts from the same v5 project. The
first call, including separate SDK import and setup, is reported apart
from repeated calls in one JS process. The CLI comparison requires zero
manual answers. The scripts check drafts, ready references, receipts,
written bytes and the lockfile apart from its verified installation
timestamp. Review runs check serialized results and Markdown against the
previous API before collecting samples. The synchronous review helpers
include bridge validation and worker startup in every call.

For a change to the review worker, pass `--previous /path/to/other/node_modules/regpick`
along with `--installed` to `scripts/benchmark-review.mjs`. Use a second
installation with the same native SDK contract. The comparison rotates
all three builds, checks the two native results directly and reports
the other native timing under `previous`. The `baseline` stays at 0.99.1.

Use a separate run for whole-tree memory, builds and installs. Keep the
platform archive hashes and raw samples with the results. `--native` on the
registry script and an optional binary path on the three native scripts
still support a release build without the installed launcher.
