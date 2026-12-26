import { execa } from "execa";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach } from "vitest";
import type { RegpickLockfile } from "@/adapters/lockfile/schema.js";
import { LOCKFILE_NAME } from "@/domain/models/state.js";

const bin = path.resolve("bin/regpick.js");

// Keep all project files and private originals inside one test-owned directory.
export function useProject(directory = "project") {
  let root: string;
  const file = (...parts: string[]) => path.join(root, directory, ...parts);
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "regpick-"));
    await mkdir(file());
    const previous = process.env.REGPICK_CACHE_DIR;
    process.env.REGPICK_CACHE_DIR = path.join(root, "cache");
    return () => {
      if (previous === undefined) delete process.env.REGPICK_CACHE_DIR;
      else process.env.REGPICK_CACHE_DIR = previous;
      return rm(root, { force: true, recursive: true });
    };
  });

  const read = (name: string) => readFile(file(name), "utf8");
  const write = (name: string, value: unknown) =>
    writeFile(
      file(name),
      typeof value === "string" || value instanceof Uint8Array ? value : JSON.stringify(value),
    );
  const json = (name: string, value: unknown) => write(name, JSON.stringify(value));
  return {
    file,
    read,
    write,
    json,
    get cwd() {
      return file();
    },
    get cache() {
      return path.join(root, "cache");
    },
    get root() {
      return root;
    },
    lock: async (): Promise<RegpickLockfile> => JSON.parse(await read(LOCKFILE_NAME)),
    files: async () => (await readdir(file())).sort(),
    manifest: (...items: unknown[]) => json("registry.json", { items }),
    // Exercise the binary only when the process, its output or exit status matters.
    cli: (...args: string[]) => execa(process.execPath, [bin, ...args], { cwd: file() }),
    attempt: (...args: string[]) =>
      execa(process.execPath, [bin, ...args], { cwd: file(), reject: false }),
    command: async (...args: string[]) => (await import("./command.js")).command(file(), ...args),
  };
}
