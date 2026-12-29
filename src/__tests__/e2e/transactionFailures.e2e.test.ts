import { execa } from "execa";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, expect, it } from "vitest";
import { JOURNAL_NAME, LOCKFILE_NAME, PROJECT_LOCK } from "@/__tests__/helpers/state.js";
import { interruptAfter, runInterrupted, pauseCli } from "../helpers/interrupt.js";

const cli = path.resolve("dist/index.mjs");
let root: string;
let cwd: string;
const write = (file: string, value: string) => writeFile(path.join(cwd, file), value);
const read = (file: string) => readFile(path.join(cwd, file), "utf8");
const backups = async () => (await readdir(root)).filter((file) => file.endsWith(".bak"));
const testEnv = () => ({ TMPDIR: root, TMP: root, TEMP: root });
const stopWriter = (at: ReturnType<typeof interruptAfter>, ...args: string[]) =>
  runInterrupted(at, args, { cwd, env: testEnv() });
const invoke = (...args: string[]) =>
  execa(process.execPath, args, {
    cwd,
    reject: false,
    env: testEnv(),
  });
const add = [cli, "add", "registry.json", "--all", "--yes", "--overwrite"];
const retry = [cli, "init", "--yes"];

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "regpick-failure-"));
  cwd = path.join(root, "project");
  await mkdir(cwd);
  await write("one.ts", "original");
  await write(
    "registry.json",
    JSON.stringify([
      {
        name: "demo",
        files: ["one.ts", "two.ts"].map((target) => ({ path: target, target, content: target })),
      },
    ]),
  );
  return () => rm(root, { force: true, recursive: true });
});

// Inject failures only in a child, after a real backup or replacement has
// reached the filesystem. No quotas, permission changes or sleep-based races.
it.each(["backup full", "file full", "link denied", "journal edited"] as const)(
  "preserves recovery evidence and retries after %s",
  async (scenario) => {
    const fault = {
      "backup full": interruptAfter("backup", "storageFull"),
      "file full": interruptAfter("two.ts", "storageFull"),
      "link denied": interruptAfter("two.ts", "denyPublication"),
      "journal edited": interruptAfter("one.ts", "editJournal", true),
    }[scenario];
    const failure = await stopWriter(fault, ...add.slice(1));
    expect(failure.exitCode, failure.stderr).toBe(1);
    const pending = await read(JOURNAL_NAME);
    expect(JSON.parse(pending).lastCompletedStep).toBe("write_journal");
    if (scenario === "journal edited") {
      expect(failure.stderr).toContain("Journal changed");
      expect(pending.endsWith("\n")).toBe(true);
    }
    const beforeWrites = scenario === "backup full" || scenario === "journal edited";
    expect(await read("one.ts")).toBe(beforeWrites ? "original" : "one.ts");
    // A backup that failed to sync must never acquire its final name.
    expect(await backups()).toHaveLength(scenario === "backup full" ? 0 : 1);
    const files = await readdir(cwd);
    for (const file of ["two.ts", LOCKFILE_NAME, PROJECT_LOCK]) expect(files).not.toContain(file);
    expect(files.filter((file) => file.endsWith(".tmp"))).toEqual([]);
    const recovered = await invoke(...retry);
    expect(recovered.exitCode, recovered.stderr).toBe(0);
    expect(await read("one.ts")).toBe("original");
    expect(await backups()).toEqual([]);
    for (const file of ["two.ts", LOCKFILE_NAME, PROJECT_LOCK, JOURNAL_NAME])
      expect(await readdir(cwd)).not.toContain(file);
  },
  15000,
);

it("preserves committed files and backups if the lockfile changes before cleanup", async () => {
  const stopAt = interruptAfter("commit_lockfile");
  const stopped = await stopWriter(stopAt, ...add.slice(1));
  expect(stopped.exitCode, stopped.stderr).toBe(86);
  const pending = await read(JOURNAL_NAME);
  const committed = await read(LOCKFILE_NAME);
  await write(LOCKFILE_NAME, committed + "\n");
  const failed = await invoke(...retry);
  expect(failed.exitCode).toBe(1);
  expect(failed.stderr).toContain("lockfile changed");
  expect(await read(LOCKFILE_NAME)).toBe(committed + "\n");
  expect(await read(JOURNAL_NAME)).toBe(pending);
  expect(await backups()).toHaveLength(1);
  await write(LOCKFILE_NAME, committed);
  const recovered = await invoke(...retry);
  expect(recovered.exitCode, recovered.stderr).toBe(0);
  expect(await read("one.ts")).toBe("one.ts");
  expect(await read("two.ts")).toBe("two.ts");
  expect(await read(LOCKFILE_NAME)).toBe(committed);
  expect(await backups()).toEqual([]);
  expect(await readdir(cwd)).not.toContain(JOURNAL_NAME);
}, 15000);

it("rechecks a new file edited after rollback validation and can resume", async () => {
  const stopAt = interruptAfter("commit_files");
  const stopped = await stopWriter(stopAt, ...add.slice(1));
  expect(stopped.exitCode, stopped.stderr).toBe(86);
  const pending = await read(JOURNAL_NAME);
  const failed = await pauseCli(
    cwd,
    retry.slice(1),
    "one.ts",
    () => write("two.ts", "editor"),
    false,
    false,
    testEnv(),
  );
  expect(failed.exitCode).toBe(1);
  expect(failed.stderr).toContain("File has changed");
  expect(await read("one.ts")).toBe("original");
  expect(await read("two.ts")).toBe("editor");
  expect(await read(JOURNAL_NAME)).toBe(pending);
  expect(await backups()).toHaveLength(1);
  await write("two.ts", "two.ts");
  const recovered = await invoke(...retry);
  expect(recovered.exitCode, recovered.stderr).toBe(0);
  expect(await read("one.ts")).toBe("original");
  expect(await readdir(cwd)).not.toContain("two.ts");
  expect(await backups()).toEqual([]);
  expect(await readdir(cwd)).not.toContain(JOURNAL_NAME);
}, 15000);

it("detects an edit immediately after lockfile publication before clearing backups", async () => {
  const failed = await stopWriter(interruptAfter(LOCKFILE_NAME, "editLockfile"), ...add.slice(1));
  expect(failed.exitCode).toBe(1);
  expect(failed.stderr).toContain("lockfile changed while writing");
  const edited = await read(LOCKFILE_NAME);
  expect(edited.endsWith("\n")).toBe(true);
  expect(JSON.parse(await read(JOURNAL_NAME)).lastCompletedStep).toBe("commit_lockfile");
  expect(await backups()).toHaveLength(1);
  await write(LOCKFILE_NAME, edited.slice(0, -1));
  const recovered = await invoke(...retry);
  expect(recovered.exitCode, recovered.stderr).toBe(0);
  expect(await read("one.ts")).toBe("one.ts");
  expect(await read("two.ts")).toBe("two.ts");
  expect(await backups()).toEqual([]);
  expect(await readdir(cwd)).not.toContain(JOURNAL_NAME);
}, 15000);

// Deliver a real signal immediately after the first durable publication.
it.skipIf(process.platform === "win32").each(["SIGINT", "SIGTERM"] as const)(
  "finishes the active rename and releases the lock on %s",
  async (signal) => {
    const result = await stopWriter(interruptAfter("one.ts", signal), ...add.slice(1));
    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.stderr).toContain("Operation cancelled.");
    expect(await read("one.ts")).toBe("one.ts");
    expect(JSON.parse(await read(JOURNAL_NAME)).lastCompletedStep).toBe("write_journal");
    const files = await readdir(cwd);
    for (const file of ["two.ts", PROJECT_LOCK, LOCKFILE_NAME]) expect(files).not.toContain(file);
    expect(files.filter((file) => file.endsWith(".tmp"))).toEqual([]);
    const recovered = await invoke(...retry);
    expect(recovered.exitCode, recovered.stderr).toBe(0);
    expect(await read("one.ts")).toBe("original");
    expect(await readdir(cwd)).not.toContain(JOURNAL_NAME);
    expect(await backups()).toEqual([]);
  },
  15000,
);

it.skipIf(process.platform === "win32")(
  "returns one cancellation result when a JSON source is interrupted",
  async () => {
    await write(
      "regpick.config.mjs",
      `export default { plugins: [{
    type: "source", apiVersion: 1, name: "test", scheme: "fixture", version: "1",
    load: (_, context) => new Promise((_, reject) => {
      const timeout = setTimeout(() => process.exit(90), 3000);
      context.signal.addEventListener("abort", () => { clearTimeout(timeout); reject(context.signal.reason); }, {once: true});
      process.kill(process.pid, "SIGTERM");
    }),
  }] };`,
    );
    const result = await invoke(cli, "list", "fixture://demo", "--json");
    expect(result.exitCode, result.stderr).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({
      schemaVersion: 1,
      status: "error",
      error: { code: "UserCancelled", message: "Operation cancelled." },
    });
  },
);

it("keeps local edits and recovery evidence when files change before lockfile publication", async () => {
  const failed = await pauseCli(
    cwd,
    add.slice(1),
    "commit_files",
    () => write("one.ts", "editor"),
    false,
    false,
    testEnv(),
  );
  expect(failed.exitCode, failed.stderr).toBe(1);
  expect(failed.stderr).toContain("Target changed while writing: one.ts");
  expect(await readdir(cwd)).not.toContain(LOCKFILE_NAME);
  const pending = await read(JOURNAL_NAME);
  expect(JSON.parse(pending).lastCompletedStep).toBe("commit_files");
  expect((await invoke(...retry)).exitCode).toBe(1);
  expect(await read("one.ts")).toBe("editor");
  expect(await read("two.ts")).toBe("two.ts");
  expect(await read(JOURNAL_NAME)).toBe(pending);
  expect(await backups()).toHaveLength(1);
  await write("one.ts", "one.ts");
  const recovered = await invoke(...retry);
  expect(recovered.exitCode, recovered.stderr).toBe(0);
  expect(await read("one.ts")).toBe("original");
  expect(await readdir(cwd)).not.toContain("two.ts");
  expect(await backups()).toEqual([]);
}, 15000);

it("reports both the original CLI error and a failed lock release", async () => {
  const result = await stopWriter(
    interruptAfter(PROJECT_LOCK, "denyUnlock"),
    "add",
    "registry.json",
    "unknown",
    "--yes",
  );
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toMatch(/Unknown components: unknown/);
  expect(result.stderr).toContain("Cannot unlock project");
  expect(result.stderr).not.toContain("private unlock diagnostic");
  expect(await read("one.ts")).toBe("original");
  expect(await readdir(cwd)).not.toContain(JOURNAL_NAME);
});
