import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { interruptAfter } from "../../src/__tests__/helpers/interrupt.js";
import { computeHash } from "../../src/core/hash.js";
import { BASE_DIRECTORY, JOURNAL_NAME, LOCKFILE_NAME } from "../../src/domain/models/state.js";
import { initProject, runCli } from "./cli.js";
import { type Fixture, withProject } from "./project.js";

const operations = ["add", "update", "retained", "track"] as const;
const edits = ["intact", "missing", "corrupt", "journal"] as const;
type Operation = (typeof operations)[number];
type Edit = (typeof edits)[number];
const registry = "registry.json";
const part = "part.ts";
const sibling = "extra.ts";
const file = (path: string, content: string) => ({ path, target: path, content });

async function observe(fixture: Fixture, operation: Operation, edit: Edit) {
  const { project, cwd, read, write, commit } = fixture;
  const retained = operation === "retained";
  const tracking = operation === "track";
  const publish = (...files: ReturnType<typeof file>[]) =>
    write(registry, JSON.stringify({ items: [{ name: "card", files }] }));
  const contents = async (path: string) =>
    read(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
  if (operation === "update" || retained) {
    await publish(file(part, "old"));
    const first = await project.plan({
      kind: "add",
      registry,
      components: ["card"],
      portable: true,
    });
    assert(first.status === "ready", JSON.stringify(first));
    await commit(first.ref);
  }
  if (retained) {
    await write("regpick.config.json", '{"install":{"overwritePolicy":"skip"}}');
    await write(part, "local");
  }
  if (tracking) await write(part, "new");
  await publish(file(part, "new"), ...(retained ? [file(sibling, "extra")] : []));
  const lock = await contents(LOCKFILE_NAME);
  const local = await contents(part);
  const expected = retained ? "old" : "new";
  const hash = computeHash(expected);
  const original = join(BASE_DIRECTORY, hash);
  const args =
    operation === "update"
      ? ["update", "card"]
      : retained
        ? ["add", registry, "card"]
        : [operation, registry, "card", "--portable"];
  // An ordinary write has a durable commit_files checkpoint. Track publishes
  // only metadata, so intervene immediately after the immutable base is linked.
  const hook =
    edit === "intact"
      ? undefined
      : edit === "journal"
        ? interruptAfter(hash, { journal: join(cwd, JOURNAL_NAME) })
        : interruptAfter(tracking ? hash : "commit_files", {
            base: join(cwd, original),
            edit,
          });
  const result = await runCli(cwd, [...args, "--yes", "--offline"], hook);
  const published = (await contents(LOCKFILE_NAME)) !== lock;
  assert.equal(result.exitCode, published ? 0 : 1, result.stderr || result.stdout);
  if (published) {
    const { card } = JSON.parse(await read(LOCKFILE_NAME)).components;
    assert.equal(card.portableBases, true);
    assert(
      card.files.some((f: { path: string; hash: string }) => f.path === part && f.hash === hash),
    );
  } else assert.match(result.stderr, edit === "journal" ? /pending operation/i : /portable base/i);
  const evidence = edit === "missing" ? null : edit === "corrupt" ? "damaged" : expected;
  assert.equal(await contents(original), evidence);
  assert.equal(await read(part), retained ? "local" : "new");
  assert.equal(await contents(sibling), retained ? "extra" : null);
  const journal = await contents(JOURNAL_NAME);
  // Tracking never owns a journal. Leave another operation's evidence alone.
  if (edit === "journal") assert.equal(journal, "pending");
  else if (journal !== null) {
    assert(!published);
    assert.equal(JSON.parse(journal).lastCompletedStep, "commit_files");
    const retry = await initProject(cwd);
    assert.equal(retry.exitCode, 0, retry.stderr);
    assert.match(retry.stdout, /Recovery completed/);
  }
  assert.equal(await contents(original), evidence);
  assert.equal((await readdir(cwd)).includes(JOURNAL_NAME), edit === "journal");
  const restored =
    (await contents(LOCKFILE_NAME)) === lock &&
    (await contents(part)) === local &&
    (await contents(sibling)) === null;
  return { published, pending: edit !== "journal" && journal !== null, restored };
}

// Collect actual outcomes, including the next command's recovery. The model
// independently checks which operations can publish or require a rollback.
export const publication: Record<string, Record<string, Awaited<ReturnType<typeof observe>>>> = {};
for (const operation of operations) {
  publication[operation] = {};
  for (const edit of edits) {
    if (edit === "journal" && operation !== "track") continue;
    publication[operation][edit] = await withProject(
      `publication ${operation} ${edit}`,
      (fixture) => observe(fixture, operation, edit),
    );
  }
}
