import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { NodeFileSystemLive } from "../../src/adapters/fs/node.js";
import { ProjectWriter } from "../../src/adapters/fs/port.js";
import { LockfileReaderLive, readExpectedLockfile } from "../../src/adapters/lockfile/reader.js";
import { LOCKFILE_VERSION } from "../../src/adapters/lockfile/schema.js";
import { computeHash } from "../../src/core/hash.js";
import { JOURNAL_NAME, LOCKFILE_NAME, PROJECT_LOCK } from "../../src/domain/models/state.js";
import {
  rejectPending,
  verifyIdleSession,
  withWriteSession,
} from "../../src/transactions/session.js";
import { initProject } from "./cli.js";

// Observe the real Effect services on a disposable project. A different failure
// (permissions, I/O, etc.) is a broken probe, never evidence of a safe rejection.
function allowed<A, E extends Error, R>(operation: Effect.Effect<A, E, R>, reason: RegExp) {
  return Effect.map(Effect.result(operation), (result) => {
    if (Result.isSuccess(result)) return true;
    const { message, cause } = result.failure;
    if (!reason.test(message) && !(cause instanceof Error && reason.test(cause.message)))
      throw result.failure;
    return false;
  });
}

async function observe() {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "regpick-model-")));
  const lock = join(cwd, PROJECT_LOCK);
  const target = join(cwd, "target.ts");
  const journal = join(cwd, JOURNAL_NAME);
  const acquire = withWriteSession(cwd, rejectPending, Effect.void);
  const probe = Effect.gen(function* () {
    const writer = yield* ProjectWriter;
    const publish = (expected: string) =>
      writer.writeFile(target, "new", { expectedHash: computeHash(expected) });
    const contended = yield* allowed(acquire, /another regpick operation is active/i);
    const idle = yield* allowed(verifyIdleSession(cwd), /pending operation/i);
    yield* Effect.promise(() => writeFile(journal, "pending"));
    const pending = yield* allowed(verifyIdleSession(cwd), /pending operation/i);
    yield* Effect.promise(() => rename(journal, join(cwd, "aside")));

    const lockfile = join(cwd, LOCKFILE_NAME);
    const original = JSON.stringify({ lockfileVersion: LOCKFILE_VERSION, components: {} });
    const check = readExpectedLockfile(cwd, computeHash(original));
    yield* Effect.promise(() => writeFile(lockfile, original));
    const unchanged = yield* allowed(check, /lockfile changed/i);
    yield* Effect.promise(() => writeFile(lockfile, original + "\n"));
    const revised = yield* allowed(check, /lockfile changed/i);

    yield* Effect.promise(() => writeFile(target, "old"));
    const fresh = yield* allowed(publish("old"), /target changed/i);
    assert.equal(yield* Effect.promise(() => readFile(target, "utf8")), "new");
    yield* Effect.promise(() => writeFile(target, "user"));
    const stale = yield* allowed(publish("old"), /target changed/i);
    const [marker] = yield* Effect.promise(() => readdir(lock));
    const displaced = join(cwd, "displaced");
    yield* Effect.promise(() => rename(join(lock, marker), join(lock, "other")));
    const markerLost = yield* allowed(publish("user"), /verify the project lock/i);
    yield* Effect.promise(() => rename(lock, displaced));
    const missing = yield* allowed(publish("user"), /verify the project lock/i);
    const vacant = yield* allowed(acquire, /another regpick operation is active/i);
    // Even a copy of the marker must not confer ownership of a different directory.
    yield* Effect.promise(async () => {
      await mkdir(lock);
      await writeFile(join(lock, marker), "copy");
    });
    const replaced = yield* allowed(publish("user"), /verify the project lock/i);
    return {
      contended,
      idle,
      pending,
      unchanged,
      revised,
      fresh,
      stale,
      markerLost,
      missing,
      vacant,
      replaced,
      marker,
    };
  });
  try {
    const { marker, ...checks } = await Effect.runPromise(
      withWriteSession(cwd, rejectPending, probe).pipe(
        Effect.provide(NodeFileSystemLive),
        Effect.provide(LockfileReaderLive),
      ),
    );
    // The displaced session's finalizer must leave the new owner's marker alone.
    const copy = await readFile(join(lock, marker), "utf8");
    assert.equal(copy, "copy", "Unlock changed the replacement marker");
    assert.equal(await readFile(target, "utf8"), "user", "A rejected write changed the target");
    return checks;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

// The parent holds the lock until the child exits. No sleep or process
// scheduling assumptions are needed to force an overlapping writer.
async function observeHandoff() {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "regpick-handoff-")));
  const file = join(cwd, "regpick.config.json");
  const original = "{}";
  try {
    await writeFile(file, original);
    const first = await Effect.runPromise(
      withWriteSession(
        cwd,
        rejectPending,
        Effect.promise(() => initProject(cwd)),
      ).pipe(Effect.provide(NodeFileSystemLive), Effect.provide(LockfileReaderLive)),
    );
    if (first.exitCode !== 0) {
      assert.equal(first.exitCode, 1, first.stderr);
      assert.match(first.stderr + first.stdout, /another regpick operation is active/i);
      assert.equal(await readFile(file, "utf8"), original);
    }

    // The identical command must succeed after release. Reacquiring the
    // project lock does not renew the parent's old approval.
    const second = await initProject(cwd);
    assert.equal(second.exitCode, 0, second.stderr);
    const fresh = await readFile(file, "utf8");
    assert.notEqual(fresh, original);
    const retry = Effect.gen(function* () {
      const writer = yield* ProjectWriter;
      return yield* allowed(
        writer.writeFile(file, "stale", { expectedHash: computeHash(original) }),
        /target changed/i,
      );
    });
    const staleAfterPeer = await Effect.runPromise(
      withWriteSession(cwd, rejectPending, retry).pipe(
        Effect.provide(NodeFileSystemLive),
        Effect.provide(LockfileReaderLive),
      ),
    );
    if (!staleAfterPeer) assert.equal(await readFile(file, "utf8"), fresh);
    assert.deepEqual(await readdir(cwd), ["regpick.config.json"]);
    return { peerEntered: first.exitCode === 0, peerWrote: fresh !== original, staleAfterPeer };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export const session = { ...(await observe()), ...(await observeHandoff()) };
