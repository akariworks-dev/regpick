import assert from "node:assert/strict";
import { mkdir, readdir, realpath, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { JOURNAL_NAME, LOCKFILE_NAME } from "./state.js";
import { initProject, pauseCli } from "./cli.js";
import { withProject } from "./project.js";

const points = ["stable", "review", "first", "sync", "published"] as const;
type Point = (typeof points)[number];

async function observe(existing: boolean, point: Point) {
  return withProject(`alias ${existing} ${point}`, async ({ cwd, project, apply, write, read }) => {
    const alias = join(cwd, "linked");
    const original = join(cwd, "original");
    const other = join(cwd, "other");
    const redirect = async () => {
      await unlink(alias);
      await symlink(other, alias, "junction");
    };
    const registry = "registry.json";
    const target = "original/target.ts";
    const peer = "other/target.ts";
    const names = ["first.ts", "linked/target.ts"];
    const files = names.map((target) => ({ target, path: target, content: "proposal" }));
    await write(registry, JSON.stringify({ name: "card", files }));
    await mkdir(original);
    await mkdir(other);
    await symlink(original, alias, "junction");
    if (existing) {
      // Identical bytes under both names must not make a changed link acceptable.
      await write(target, "before");
      await write(peer, "before");
    }
    const contents = async (path: string) =>
      read(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
    let outcome: string;
    if (point === "review" || point === "stable") {
      const plan = await project.plan({
        kind: "add",
        registry,
        components: ["card"],
        overwrite: true,
      });
      assert(plan.status === "ready", JSON.stringify(plan));
      if (point === "review") await redirect();
      outcome = (await apply(plan.ref)).status;
    } else {
      const result = await pauseCli(
        cwd,
        ["add", registry, "card", "--yes", "--offline", "--overwrite"],
        point === "first" ? "first.ts" : "target.ts",
        redirect,
        false,
        point === "sync",
      );
      if (result.exitCode)
        assert.match(
          result.stderr,
          /Target changed while (?:writing|planning)|Failed to write file/,
        );
      outcome = result.exitCode === 1 ? "stopped" : "applied";
    }
    assert.equal(await realpath(alias), point === "stable" ? original : other);
    const entries = await readdir(cwd);
    const pending = entries.includes(JOURNAL_NAME);
    const committed = entries.includes(LOCKFILE_NAME);
    const wrote = (await contents(target)) === "proposal";
    const before = existing ? "before" : null;
    let peerSafe = (await contents(peer)) === before;
    if (pending) {
      const retry = await initProject(cwd);
      assert.equal(retry.exitCode, 0, retry.stderr);
      assert.match(retry.stdout, /Recovery completed/);
    }
    peerSafe &&= (await contents(peer)) === before;
    const final = await readdir(cwd);
    const restored =
      !final.includes(JOURNAL_NAME) &&
      !final.includes(LOCKFILE_NAME) &&
      !final.includes("first.ts") &&
      (await contents(target)) === before &&
      !(await readdir(original)).some((name) => name.endsWith(".tmp"));
    return { outcome, pending, committed, wrote, peerSafe, restored };
  });
}
type Observation = Awaited<ReturnType<typeof observe>>;
export const aliases: Record<string, Record<string, Observation>> = { create: {}, replace: {} };
for (const point of points) {
  aliases.create[point] = await observe(false, point);
  aliases.replace[point] = await observe(true, point);
}
