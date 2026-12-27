import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { interruptAfter } from "../../src/__tests__/helpers/interrupt.js";
import { NodeFileSystemLive } from "../../src/adapters/fs/node.js";
import { discardBackups, saveBackups } from "../../src/adapters/journal/backups.js";
import type { JournalEntry } from "../../src/adapters/journal/schema.js";
import { LockfileReaderLive } from "../../src/adapters/lockfile/reader.js";
import { LOCKFILE_VERSION } from "../../src/adapters/lockfile/schema.js";
import { computeHash } from "../../src/core/hash.js";
import { JOURNAL_NAME, LOCKFILE_NAME, PROJECT_LOCK } from "../../src/domain/models/state.js";
import { transactionSteps } from "../../src/domain/transaction.js";
import type { RecoveryReporter } from "../../src/transactions/recover.js";
import { withWriteSession } from "../../src/transactions/session.js";
import type { State, Step } from "../check.js";
import { initProject, runCli } from "./cli.js";
import { withProject } from "./project.js";

// Exercise the normal recovery policy without starting a subsequent CLI command.
export function recoverProject(
  cwd: string,
  recover: RecoveryReporter = {
    warn: () => Effect.void,
    success: () => Effect.void,
  },
) {
  return Effect.runPromise(
    withWriteSession(cwd, { recover }, Effect.void).pipe(
      Effect.provide(NodeFileSystemLive),
      Effect.provide(LockfileReaderLive),
    ),
  );
}

// Edit one state document after the first replacement or creation. The CLI
// must leave exactly the prefix of files from the corresponding crash.
async function interruptCommit(stop: State, edit: "editJournal" | "editLockfile") {
  const targets = ["a.ts", "b.ts", "c.ts", "d.ts"];
  const first = stop.created ? "c.ts" : "a.ts";
  await withProject(`${edit} after writing ${first}`, async ({ cwd, write, read, snapshot }) => {
    const original = JSON.stringify({ lockfileVersion: LOCKFILE_VERSION, components: {} });
    await write(LOCKFILE_NAME, original);
    await write("a.ts", "old");
    await write("b.ts", "old");
    const files = targets.map((target) => ({ path: target, target, content: "new" }));
    await write("registry.json", JSON.stringify({ items: [{ name: "card", files }] }));
    const child = await runCli(
      cwd,
      ["add", "registry.json", "card", "--yes", "--overwrite", "--offline"],
      interruptAfter(first, edit),
    );
    assert.equal(child.exitCode, 1, child.stderr || child.stdout);
    const outside = edit === "editJournal" ? JOURNAL_NAME : LOCKFILE_NAME;
    assert.match(child.stderr, edit === "editJournal" ? /Journal changed/ : /lockfile changed/);
    const pending = await snapshot();
    assert.equal(pending["a.ts"], stop.replaced ? "new" : "old");
    assert.equal(pending["b.ts"], stop.secondReplaced ? "new" : "old");
    assert.equal(pending["c.ts"], stop.created ? "new" : undefined);
    assert.equal(pending["d.ts"], stop.secondCreated ? "new" : undefined);
    assert.equal(JSON.parse(pending[JOURNAL_NAME]).lastCompletedStep, stop.lastCompletedStep);
    assert.equal(pending[LOCKFILE_NAME], original + (outside === LOCKFILE_NAME ? "\n" : ""));
    assert(pending[outside].endsWith("\n"));
    await write(outside, pending[outside].slice(0, -1));
    const retry = await initProject(cwd);
    assert.equal(retry.exitCode, 0, retry.stderr);
    assert.match(retry.stdout, /Recovery completed/);
    assert.equal(await read(LOCKFILE_NAME), original);
    const after = await snapshot();
    assert.equal(after["a.ts"], "old");
    assert.equal(after["b.ts"], "old");
    for (const name of ["c.ts", "d.ts", JOURNAL_NAME]) assert(!(name in after));
  });
}

// Materialize one interrupted state with real backup bytes. Exercise both
// branches of lockfile recovery for the same abstract "before" bit.
async function replay(
  start: State,
  end: State,
  absent: boolean,
  stops: State[] = [],
  action: "exit" | "replaceLock" | "editJournal" | "editLockfile" = "exit",
) {
  const lastCompletedStep = transactionSteps.find((step) => step === start.lastCompletedStep);
  assert(lastCompletedStep);
  assert(typeof start.installDependencies === "boolean");
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "regpick-recovery-")));
  const file = join(cwd, "button.ts");
  const second = join(cwd, "theme.ts");
  const extra = join(cwd, "new.ts");
  const other = join(cwd, "other.ts");
  const lock = join(cwd, LOCKFILE_NAME);
  const journal = join(cwd, JOURNAL_NAME);
  const before = { lockfileVersion: LOCKFILE_VERSION, components: {} } as const;
  const original = JSON.stringify(before, null, 2) + "\n";
  const updated = JSON.stringify({ ...before, revision: "new" });
  const entry: JournalEntry = {
    id: randomUUID(),
    status: "pending",
    currentStep: "transaction",
    command: "add",
    lastCompletedStep,
    installDependencies: start.installDependencies,
    hasExternalFiles: false,
    backups: [
      { path: "button.ts", before: computeHash("old"), after: computeHash("new") },
      { path: "theme.ts", before: computeHash("light"), after: computeHash("dark") },
    ],
    plannedFiles: [extra, other],
    plannedHashes: { [extra]: computeHash("added"), [other]: computeHash("other") },
    lockfilePath: lock,
    lockfileAfterHash: computeHash(updated),
    ...(absent
      ? { lockfileWasAbsent: true }
      : {
          lockfileWasAbsent: false,
          lockfileBeforeHash: computeHash(original),
          lockfileBackup: before,
        }),
  };
  const warnings: string[] = [];
  let successes = 0;
  const recover = {
    warn: (message: string) =>
      Effect.sync(() => {
        warnings.push(message);
      }),
    success: () =>
      Effect.promise(async () => {
        assert(!(await readdir(cwd)).includes(JOURNAL_NAME), "Recovery reported before cleanup");
        successes++;
      }),
  };
  const run = () => recoverProject(cwd, recover);
  try {
    await writeFile(file, "old");
    await writeFile(second, "light");
    if (!absent) await writeFile(lock, original);
    await saveBackups(cwd, entry);
    const bytes = JSON.stringify(entry);
    await writeFile(journal, bytes);
    if (start.replaced) await writeFile(file, "new");
    if (start.secondReplaced) await writeFile(second, "dark");
    if (start.created) await writeFile(extra, "added");
    if (start.secondCreated) await writeFile(other, "other");
    if (start.published) await writeFile(lock, updated);

    // Check an intervening local edit before letting rollback proceed.
    if (!end.published && start.replaced) {
      await writeFile(file, "user");
      await assert.rejects(run, /file has changed since installation/i);
      assert.equal(await readFile(file, "utf8"), "user");
      assert.equal(await readFile(journal, "utf8"), bytes);
      await writeFile(file, "new");
    }

    async function checkFiles(state: State) {
      const expected = ["button.ts", "theme.ts"];
      assert.equal(await readFile(file, "utf8"), state.replaced ? "new" : "old");
      assert.equal(await readFile(second, "utf8"), state.secondReplaced ? "dark" : "light");
      if (state.created) {
        expected.push("new.ts");
        assert.equal(await readFile(extra, "utf8"), "added");
      }
      if (state.secondCreated) {
        expected.push("other.ts");
        assert.equal(await readFile(other, "utf8"), "other");
      }
      if (state.published || !absent) {
        expected.push(LOCKFILE_NAME);
        assert.equal(await readFile(lock, "utf8"), state.published ? updated : original);
      }
      if (state.phase === "interrupted") {
        expected.push(JOURNAL_NAME);
        if (action === "exit" || action === "replaceLock") expected.push(PROJECT_LOCK);
        assert.equal(await readFile(journal, "utf8"), bytes);
      }
      assert.deepEqual((await readdir(cwd)).sort(), expected.sort());
    }
    // Restart from the previous process's files, including its abandoned
    // lock. Never reconstruct the intermediate snapshots for this path.
    const targets = {
      replaced: "button.ts",
      secondReplaced: "theme.ts",
      created: "new.ts",
      secondCreated: "other.ts",
      published: LOCKFILE_NAME,
    };
    let previous = start;
    for (const stop of stops) {
      const changed = Object.entries(targets).filter(([key]) => previous[key] !== stop[key]);
      assert.equal(changed.length, 1, "Expected one durable recovery operation");
      const child = await initProject(cwd, interruptAfter(changed[0][1], action));
      if (action === "replaceLock") {
        assert.equal(child.exitCode, 1, child.stderr || child.stdout);
        assert.match(child.stderr, /Cannot verify the project lock/);
        const displaced = join(cwd, "old-lock");
        const replacement = join(cwd, PROJECT_LOCK);
        const [marker] = await readdir(displaced);
        assert.equal(await readFile(join(replacement, marker), "utf8"), "replacement");
        // Put back the abandoned lock so the same retry path can resume.
        await rm(replacement, { recursive: true });
        await rename(displaced, replacement);
      } else if (action === "editJournal" || action === "editLockfile") {
        assert.equal(child.exitCode, 1, child.stderr || child.stdout);
        const editingJournal = action === "editJournal";
        assert.match(child.stderr, editingJournal ? /Journal changed/ : /lockfile changed/);
        const path = editingJournal ? journal : lock;
        const prior = editingJournal ? bytes : updated;
        assert.equal(await readFile(path, "utf8"), prior + "\n");
        // Undo only the outside edit and resume with the original evidence.
        await writeFile(path, prior);
      } else assert.equal(child.exitCode, 86, child.stderr || child.stdout);
      await checkFiles(stop);
      previous = stop;
    }

    // Check the first recovery and a second startup independently.
    for (let attempt = 0; attempt < 2; attempt++) {
      await run();
      assert.equal(successes, 1, "Recovery must report success exactly once");
      await checkFiles(end);
    }
    assert.equal(
      warnings.filter((w) => w.includes("installation may be incomplete")).length,
      end.warned ? 1 : 0,
    );
  } catch (cause) {
    const interruption = stops.length ? action : "none";
    throw new Error(
      `Recovery diverged for ${JSON.stringify({ start, end, absent, interruption })}`,
      {
        cause,
      },
    );
  } finally {
    await discardBackups(cwd, entry);
    await rm(cwd, { recursive: true, force: true });
  }
}

export async function replayRecovery(steps: Step[]) {
  const retries = new Map<State, State>();
  const crashes = new Map<State, State>();
  for (const { from, to, action } of steps) {
    if (action === "crash") crashes.set(from, to);
    if (action === "recover") {
      assert(!retries.has(from) || retries.get(from) === to, "Ambiguous recovery step");
      retries.set(from, to);
    }
  }
  const interrupted = new Set(crashes.values());
  assert(interrupted.size > 0);
  let commits = 0;
  for (const [from, stop] of crashes) {
    if (from.phase !== "writing" || from.installDependencies) continue;
    if (from.replaced === from.secondReplaced && from.created === from.secondCreated) continue;
    for (const edit of ["editJournal", "editLockfile"] as const) {
      await interruptCommit(stop, edit);
      commits++;
    }
  }
  assert.equal(commits, 4);
  console.log("  Verified " + commits + " journal and lockfile edits during installation");
  let restarts = 0;
  let edits = 0;
  for (const start of interrupted) {
    let end = start;
    const visited = new Set<State>();
    const stops: State[] = [];
    while (end.phase !== "done") {
      assert(!visited.has(end), "Recovery loop without another crash");
      visited.add(end);
      const next = retries.get(end);
      assert(next, "Recovery cannot finish");
      if (end.phase === "recovering" && next.phase === "recovering") {
        const stop = crashes.get(next);
        assert(stop, "Missing crash after a recovery mutation");
        assert.equal(retries.get(stop), next, "Restart did not resume the same recovery");
        stops.push(stop);
      }
      end = next;
    }
    for (const absent of [false, true]) {
      await replay(start, end, absent);
      // The longest rollback crosses all five durable boundaries.
      // Installing packages has not begun, so exercise one scheduling choice.
      if (stops.length === 5 && !start.installDependencies) {
        await replay(start, end, absent, stops);
        restarts += stops.length;
        // Losing ownership after the first restore must leave exactly
        // the same files as a crash at that boundary, including the journal.
        assert.equal(stops[0].secondReplaced, true);
        await replay(start, end, absent, [stops[0]], "replaceLock");
      }
      // The published lockfile still exists at both boundaries. Compare
      // each interrupted CLI with a crash before the next restore or unlink.
      if (
        start.published &&
        !start.installDependencies &&
        (stops.length === 5 || stops.length === 3)
      ) {
        assert(stops[0].secondCreated);
        assert.equal(stops[0].secondReplaced, stops.length === 5);
        for (const edit of ["editJournal", "editLockfile"] as const) {
          await replay(start, end, absent, [stops[0]], edit);
          edits++;
        }
      }
    }
  }
  assert.equal(restarts, 10, "Expected two complete interrupted rollback sequences");
  assert.equal(edits, 8, "Expected both edits between restores and between deletions");
  console.log("  Verified " + restarts + " process exits during rollback");
  console.log("  Verified " + edits + " journal and lockfile edits during rollback");
  console.log("  Verified lock replacement between restores with and without a prior lockfile");
  console.log(
    `  Replayed ${interrupted.size} interrupted states with and without a previous lockfile`,
  );
}
