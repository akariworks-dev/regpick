import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openProject, type ProjectReference } from "../../src/config.js";
import { openWriter } from "../../src/write.js";

function fixture(cwd: string) {
  const options = { cwd, offline: true };
  const project = openProject(options);
  const write = (name: string, text: string) => writeFile(join(cwd, name), text);
  const read = (name: string) => readFile(join(cwd, name), "utf8");
  const erase = (name: string) => unlink(join(cwd, name));
  // Fixtures are flat. Include unexpected files and fail on leftover
  // directories such as an abandoned project lock.
  async function snapshot() {
    const files: Record<string, string> = {};
    for (const name of (await readdir(cwd)).sort()) files[name] = await read(name);
    return files;
  }
  const apply = (ref: ProjectReference) =>
    openWriter(options).apply(JSON.parse(JSON.stringify(ref)), { project: true, packages: "deny" });
  async function commit(ref: ProjectReference) {
    const receipt = await apply(ref);
    assert(receipt.status === "applied", JSON.stringify(receipt));
    assert.equal(receipt.planId, ref.planId);
  }
  return { cwd, project, write, read, erase, snapshot, apply, commit };
}

export type Fixture = ReturnType<typeof fixture>;

// Replays run serially. Track saves originals even in an offline project.
export async function withProject<T>(label: string, test: (fixture: Fixture) => Promise<T>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "regpick-model-")));
  const cwd = join(root, "project");
  const previous = process.env.REGPICK_CACHE_DIR;
  try {
    await mkdir(cwd);
    process.env.REGPICK_CACHE_DIR = join(root, "cache");
    return await test(fixture(cwd));
  } catch (cause) {
    throw new Error("SDK diverged for " + label, { cause });
  } finally {
    if (previous === undefined) delete process.env.REGPICK_CACHE_DIR;
    else process.env.REGPICK_CACHE_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
}
