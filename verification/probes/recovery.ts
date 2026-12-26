import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { NodeFileSystemLive } from "../../src/adapters/fs/node.js";
import { discardBackups, saveBackups } from "../../src/adapters/journal/backups.js";
import type { JournalEntry } from "../../src/adapters/journal/schema.js";
import { LockfileReaderLive } from "../../src/adapters/lockfile/reader.js";
import { LOCKFILE_VERSION } from "../../src/adapters/lockfile/schema.js";
import { computeHash } from "../../src/core/hash.js";
import { JOURNAL_NAME, LOCKFILE_NAME } from "../../src/domain/models/state.js";
import { transactionSteps } from "../../src/domain/transaction.js";
import { withWriteSession } from "../../src/transactions/session.js";
import type { State, Step } from "../check.js";

// Materialize one interrupted state with real backup bytes. Exercise both
// branches of lockfile recovery for the same abstract "before" bit.
async function replay(start: State, end: State, absent: boolean) {
  const lastCompletedStep = transactionSteps.find((step) => step === start.lastCompletedStep);
  assert(lastCompletedStep);
  assert(typeof start.installDependencies === "boolean");
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "regpick-recovery-")));
  const file = join(cwd, "button.ts");
  const extra = join(cwd, "new.ts");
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
    backups: [{ path: "button.ts", before: computeHash("old"), after: computeHash("new") }],
    plannedFiles: [extra],
    plannedHashes: { [extra]: computeHash("added") },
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
  const recover = {
    warn: (message: string) =>
      Effect.sync(() => {
        warnings.push(message);
      }),
    success: () => Effect.void,
  };
  const run = () =>
    Effect.runPromise(
      withWriteSession(cwd, { recover }, Effect.void).pipe(
        Effect.provide(NodeFileSystemLive),
        Effect.provide(LockfileReaderLive),
      ),
    );
  try {
    await writeFile(file, "old");
    if (!absent) await writeFile(lock, original);
    await saveBackups(cwd, entry);
    const bytes = JSON.stringify(entry);
    await writeFile(journal, bytes);
    if (start.replaced) await writeFile(file, "new");
    if (start.created) await writeFile(extra, "added");
    if (start.published) await writeFile(lock, updated);

    // Check an intervening local edit before letting rollback proceed.
    if (!end.published && start.replaced) {
      await writeFile(file, "user");
      await assert.rejects(run, /file has changed since installation/i);
      assert.equal(await readFile(file, "utf8"), "user");
      assert.equal(await readFile(journal, "utf8"), bytes);
      await writeFile(file, "new");
    }

    // Check the first recovery and a second startup independently.
    for (let attempt = 0; attempt < 2; attempt++) {
      await run();
      const expected = ["button.ts"];
      assert.equal(await readFile(file, "utf8"), end.replaced ? "new" : "old");
      if (end.created) {
        expected.push("new.ts");
        assert.equal(await readFile(extra, "utf8"), "added");
      }
      if (end.published || !absent) {
        expected.push(LOCKFILE_NAME);
        assert.equal(await readFile(lock, "utf8"), end.published ? updated : original);
      }
      assert.deepEqual((await readdir(cwd)).sort(), expected.sort());
    }
    assert.equal(
      warnings.filter((w) => w.includes("installation may be incomplete")).length,
      end.warned ? 1 : 0,
    );
  } finally {
    await discardBackups(cwd, entry);
    await rm(cwd, { recursive: true, force: true });
  }
}

export async function replayRecovery(steps: Step[]) {
  const retries = new Map<State, State>();
  const interrupted = new Set<State>();
  for (const { from, to, action } of steps) {
    if (action === "crash") interrupted.add(to);
    if (action === "recover") {
      assert(!retries.has(from) || retries.get(from) === to, "Ambiguous recovery step");
      retries.set(from, to);
    }
  }
  assert(interrupted.size > 0);
  for (const start of interrupted) {
    let end = start;
    const visited = new Set<State>();
    while (end.phase !== "done") {
      assert(!visited.has(end), "Recovery loop without another crash");
      visited.add(end);
      const next = retries.get(end);
      assert(next, "Recovery cannot finish");
      end = next;
    }
    for (const absent of [false, true]) {
      try {
        await replay(start, end, absent);
      } catch (cause) {
        throw new Error(`Recovery diverged for ${JSON.stringify({ start, end, absent })}`, {
          cause,
        });
      }
    }
  }
  console.log(
    `  Replayed ${interrupted.size} interrupted states with and without a previous lockfile`,
  );
}
