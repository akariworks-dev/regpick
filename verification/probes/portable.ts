import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { computeHash } from "../../src/core/hash.js";
import { BASE_DIRECTORY, LOCKFILE_NAME, type ProjectState } from "../../src/domain/models/state.js";
import type { Step } from "../check.js";
import { type Fixture, withProject } from "./project.js";

const origins = ["private", "portable", "local", "unknown", "missing", "corrupt"] as const;
const requests = ["ordinary", "convert", "same"] as const;
type Origin = (typeof origins)[number];
type Request = (typeof requests)[number];
const selection = { registry: "registry.json", components: ["card"] };
const part = "part.ts";
const sibling = "new.ts";
const original = "red\nspace\nsmall\n";
const local = "blue\nspace\nsmall\n";
const incoming = "red\nspace\nlarge\n";
const base = (content: string) => join(BASE_DIRECTORY, computeHash(content));
const file = (path: string, content: string) => ({ path, target: path, content });

async function record({ read }: Fixture) {
  const state: ProjectState = JSON.parse(await read(LOCKFILE_NAME));
  return state.components.card;
}

async function setup(fixture: Fixture, origin: Origin, edited: boolean) {
  const { project, write, commit, erase } = fixture;
  const publish = (...files: ReturnType<typeof file>[]) =>
    write(selection.registry, JSON.stringify({ items: [{ name: "card", files }] }));
  if (origin !== "local") {
    await publish(file(part, original));
    const portable = origin !== "private" && origin !== "unknown";
    const first = await project.plan({ ...selection, kind: "add", portable, saveBase: true });
    assert(first.status === "ready", JSON.stringify(first));
    await commit(first.ref);
    if (origin === "missing") await erase(base(original));
    if (origin === "corrupt") await write(base(original), "damaged");
    if (origin === "unknown") {
      const card = await record(fixture);
      await write(
        LOCKFILE_NAME,
        JSON.stringify({
          lockfileVersion: 5,
          components: { card: { ...card, files: [{ path: part }] } },
        }),
      );
    }
  }
  await write(part, edited ? local : original);
  await write("regpick.config.json", '{"install":{"overwritePolicy":"skip"}}');
  return async (request: Request) => {
    const content = request === "same" ? original : "sibling";
    await publish(file(part, incoming), file(sibling, content));
    const plan = await project.plan({
      ...selection,
      kind: "add",
      portable: request !== "ordinary",
    });
    if (plan.status === "error") {
      assert.match(plan.error.message, /portable base/i);
    } else {
      assert(plan.status === "ready", JSON.stringify(plan));
      assert.deepEqual(plan.view.skipped, [part]);
    }
    return { plan, content };
  };
}

// Read actual plans for an edited target. Replay every edge on both edited
// and clean files so local equality cannot accidentally establish ownership.
export const portable: Record<string, Record<string, boolean>> = {};
for (const origin of origins) {
  const offers: Record<string, boolean> = {};
  await withProject("portable " + origin, async (fixture) => {
    const preview = await setup(fixture, origin, true);
    for (const request of requests)
      offers[request] = (await preview(request)).plan.status === "ready";
  });
  portable[origin] = offers;
}

async function originals({ cwd, read }: Fixture) {
  const names = await readdir(join(cwd, BASE_DIRECTORY)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return Promise.all(
    names.sort().map(async (name) => [name, await read(join(BASE_DIRECTORY, name))]),
  );
}

export async function replayPortable(steps: Step[]) {
  const seen = new Set<string>();
  for (const { from, to, action } of steps) {
    if (!action.startsWith("offer(")) continue;
    const origin = origins.find(
      (key) => key === (from.damage === "none" ? from.origin : from.damage),
    );
    const request = requests.find((key) => key === to.request);
    assert(origin && request);
    for (const edited of [true, false]) {
      const label = `portable ${origin} ${request} edited=${edited}`;
      assert(!seen.has(label));
      seen.add(label);
      await withProject(label, async (fixture) => {
        const { read, commit, cwd, project } = fixture;
        const preview = await setup(fixture, origin, edited);
        const before = await originals(fixture);
        const lock = origin === "local" ? undefined : await read(LOCKFILE_NAME);
        const { plan, content } = await preview(request);
        assert.equal(plan.status === "ready", to.accepted);
        assert.deepEqual(await originals(fixture), before);
        assert(!(await readdir(cwd)).includes(sibling));
        if (lock) assert.equal(await read(LOCKFILE_NAME), lock);
        assert.equal(await read(part), edited ? local : original);
        if (plan.status !== "ready") return;
        await commit(plan.ref);
        const card = await record(fixture);
        const shared = request !== "ordinary" || from.origin === "portable";
        assert.equal(!!card.portableBases, shared);
        assert.deepEqual(card.skippedPaths, origin === "local" ? [part] : []);
        assert.equal(await read(sibling), content);
        assert.equal(await read(part), edited ? local : original);
        const retained = card.files.find((f) => f.path === part);
        assert.equal(!!retained, origin !== "local");
        if (retained)
          assert.equal(retained.hash, origin === "unknown" ? undefined : computeHash(original));
        const contents = new Set(shared ? [content] : []);
        if (shared && retained) contents.add(original);
        assert.deepEqual(
          await originals(fixture),
          [...contents].map((c) => [computeHash(c), c]).sort(),
        );
        if (edited && retained?.hash) {
          const update = await project.plan({ kind: "update", merge: true });
          assert(update.status === "ready", JSON.stringify(update));
          assert.equal(
            update.view.components[0].files.details.find((f) => f.path === part)?.action,
            "merge",
          );
        }
      });
    }
  }
  assert.equal(seen.size, origins.length * requests.length * 2);
  console.log(`  Replayed ${seen.size} partial adds through the Project API`);
}
