import { execa } from "execa";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, expect, it } from "vitest";
import { interruptAfter } from "../helpers/interrupt.js";
import { readResult } from "../helpers/jsonResult.js";
import { computeHash } from "@/core/hash.js";
import { BASE_DIRECTORY, JOURNAL_NAME, LOCKFILE_NAME } from "@/domain/models/state.js";

const bin = path.resolve("bin/regpick.js");
const original = "export const tone = 'red'\n\nexport const size = 14\n";
const local = original.replace("red", "green");
const incoming = original.replace("14", "16");
let root: string, cwd: string;
const cli = (...args: string[]) =>
  execa(process.execPath, [bin, ...args], {
    cwd,
    env: { REGPICK_CACHE_DIR: path.join(root, path.basename(cwd) + "-cache") },
  });
const json = async (...args: string[]) => readResult((await cli(...args, "--json")).stdout);
const git = (...args: string[]) =>
  execa(
    "git",
    [
      "-c",
      "user.name=Regpick Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "core.autocrlf=false",
      ...args,
    ],
    { cwd },
  );
const write = (file: string, data: string) => writeFile(path.join(cwd, file), data);
const read = (file: string) => readFile(path.join(cwd, file), "utf8");
const manifest = (content: string, target = "card.ts") =>
  write(
    "registry.json",
    JSON.stringify({
      items: [{ name: "card", files: [{ path: "card.ts", target, content }] }],
    }),
  );
const basePath = (text: string) => path.join(BASE_DIRECTORY, computeHash(text));
const add = (...args: string[]) => cli("add", "registry.json", "card", "--yes", ...args);
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "regpick-portable-"));
  cwd = path.join(root, "source-project");
  await mkdir(cwd);
  await manifest(original);
  return () => rm(root, { force: true, recursive: true });
});

it("merges from a second checkout after cache cleanup and shares only verified upstream bytes", async () => {
  // Checkouts need not be at the same depth below an inherited manifest.
  const workspace = path.join(root, "package.json");
  await writeFile(workspace, '{"private":true}');
  await write("card.ts", original);
  const args = ["track", "registry.json", "card", "--portable"];
  expect(await json(...args, "--dry-run")).toMatchObject({ status: "ready", bases: "portable" });
  expect(await readdir(cwd)).not.toContain(".regpick");
  await cli(...args, "--yes");
  await write("card.ts", local);
  await manifest(incoming);
  await cli("cache", "clean", "--yes");
  expect(await read(basePath(original))).toBe(original);
  await write(".gitattributes", "* -text\n");
  await git("init", "-q");
  await git("add", "--", ".");
  await git("commit", "-qm", "Share original");
  const check = () => json("update", "card", "--merge", "--diff");
  const first = await check();
  expect(first.components[0]).toMatchObject({
    portableBases: true,
    files: { details: [{ action: "merge" }] },
  });
  const destination = path.join(root, "packages", "clean-clone");
  await git("clone", "-q", "--no-local", cwd, destination);
  cwd = destination;
  expect(await check()).toEqual(first);
  await writeFile(workspace, '{"private":true}\n');
  expect((await check()).planId).not.toEqual(first.planId);
  await writeFile(workspace, '{"private":true}');
  expect((await git("status", "--porcelain")).stdout).toBe("");
  expect(first.planId).toMatch(/^[a-f0-9]{64}$/);
  await cli("update", "card", "--merge", "--expect-plan", first.planId, "--yes");
  expect(await read("card.ts")).toBe(local.replace("14", "16"));
  expect(await read(basePath(incoming))).toBe(incoming);
  expect(await readdir(path.join(cwd, BASE_DIRECTORY))).toHaveLength(2);
  expect((await json("update", "--merge", "--check")).status).toBe("up_to_date");
  expect(await readdir(root)).not.toContain("clean-clone-cache");
}, 20000);

it("enables portable storage for an existing clean version without adopting a local edit", async () => {
  await add("--save-base");
  await write("card.ts", local);
  const before = await read(LOCKFILE_NAME);
  const plan = await json("update", "card", "--portable", "--dry-run");
  expect(plan.components[0]).toMatchObject({
    portableBases: true,
    files: { details: [{ action: "preserve" }] },
  });
  expect(await read(LOCKFILE_NAME)).toBe(before);
  expect(await readdir(cwd)).not.toContain(".regpick");
  await cli("update", "card", "--portable", "--yes");
  expect(await read(basePath(original))).toBe(original);
  expect(await read("card.ts")).toBe(local);
  expect(JSON.parse(await read(LOCKFILE_NAME)).components.card.portableBases).toBe(true);
});

it("keeps the private merge base usable when a partial add cannot convert the whole component", async () => {
  await add("--save-base");
  await write("card.ts", local);
  await write("regpick.config.json", '{"install":{"overwritePolicy":"skip"}}');
  const before = await read(LOCKFILE_NAME);
  const twoFiles = (content: string) =>
    write(
      "registry.json",
      JSON.stringify({
        items: [
          {
            name: "card",
            files: [
              { path: "card.ts", target: "card.ts", content },
              { path: "badge.ts", target: "badge.ts", content: "badge" },
            ],
          },
        ],
      }),
    );
  await twoFiles(original);
  for (const flags of [["--dry-run"], []])
    await expect(add("--portable", ...flags)).rejects.toThrow(
      /portable base.*card.ts.*update --portable --diff/i,
    );
  expect(await read(LOCKFILE_NAME)).toBe(before);
  expect(await read("card.ts")).toBe(local);
  expect(await readdir(cwd)).not.toContain("badge.ts");
  expect(await readdir(cwd)).not.toContain(".regpick");
  await twoFiles(incoming);
  await cli("update", "card", "--merge", "--portable", "--yes");
  expect(await read("card.ts")).toBe(local.replace("14", "16"));
  expect(await read("badge.ts")).toBe("badge");
  expect(await read(basePath(incoming))).toBe(incoming);
  expect(await read(basePath("badge"))).toBe("badge");
  expect((await json("doctor", "--bases")).mergeBases).toMatchObject({
    total: 2,
    verified: 2,
    portable: 2,
  });
}, 15000);

it("refuses corrupt originals even with a valid private cache and never repairs them", async () => {
  await add("--save-base");
  await cli("update", "--portable", "--yes");
  await write(basePath(original), "tampered");
  await expect(cli("doctor")).rejects.toThrow(/invalid portable base for card.ts/);
  const before = await read(LOCKFILE_NAME);
  await write("card.ts", local);
  await manifest(incoming);
  await expect(cli("update", "--merge", "--yes")).rejects.toThrow(/Checksum mismatch/);
  expect(await read(basePath(original))).toBe("tampered");
  expect(await read(LOCKFILE_NAME)).toBe(before);
  expect(await read("card.ts")).toBe(local);
  await rm(path.join(cwd, basePath(original)));
  const plan = await json("update", "--merge", "--dry-run");
  expect(plan.components[0].files.details[0]).toMatchObject({
    action: "conflict",
    mergeIssue: "missing_base",
  });
});

it("protects the base directory against redirected paths and registry targets", async () => {
  const other = path.join(root, "other");
  await mkdir(other);
  await symlink(other, path.join(cwd, ".regpick"), "junction");
  await expect(add("--portable")).rejects.toThrow(/portable base/);
  expect(await readdir(other)).toEqual([]);
  expect(await readdir(cwd)).not.toContain("card.ts");
  await manifest(incoming, ".regpick/bases/file");
  await expect(add("--overwrite")).rejects.toThrow(/state files|outside project/);
  expect(await readdir(other)).toEqual([]);
});

it("keeps private configuration files out of portable storage", async () => {
  await manifest("private-value", ".env.local");
  await expect(add("--portable")).rejects.toThrow(/sensitive portable base/);
  expect(await readdir(cwd)).toEqual(["registry.json"]);
});

it("rolls back a merge if its new portable original disappears before publication", async () => {
  await add("--portable");
  await write("card.ts", local);
  await manifest(incoming);
  const before = await read(LOCKFILE_NAME);
  const base = path.join(cwd, basePath(incoming));
  await write("interrupt.mjs", interruptAfter("commit_files", { base, edit: "missing" }));
  const result = await execa(
    process.execPath,
    ["--import", "./interrupt.mjs", bin, "update", "--merge", "--yes"],
    { cwd, reject: false },
  );
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toMatch(/missing portable base.*card.ts/i);
  expect(await read("card.ts")).toBe(local.replace("14", "16"));
  expect(await read(LOCKFILE_NAME)).toBe(before);
  expect(JSON.parse(await read(JOURNAL_NAME)).lastCompletedStep).toBe("commit_files");
  expect((await cli("init", "--yes")).stdout).toContain("Recovery completed.");
  expect(await read("card.ts")).toBe(local);
  expect(await read(LOCKFILE_NAME)).toBe(before);
  expect(await read(basePath(original))).toBe(original);
  await expect(readFile(base)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readdir(cwd)).not.toContain(JOURNAL_NAME);
});

it.each(["corrupt", "journal"] as const)(
  "stops track before publishing the lockfile after a late change (%s)",
  async (edit) => {
    await write("card.ts", original);
    const journal = path.join(cwd, JOURNAL_NAME);
    const base = path.join(cwd, basePath(original));
    await write(
      "interrupt.mjs",
      interruptAfter(computeHash(original), edit === "journal" ? { journal } : { base, edit }),
    );
    const result = await execa(
      process.execPath,
      ["--import", "./interrupt.mjs", bin, "track", "registry.json", "card", "--portable", "--yes"],
      { cwd, reject: false },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(edit === "journal" ? /pending operation/i : /portable base/i);
    expect(await read("card.ts")).toBe(original);
    expect(await readdir(cwd)).not.toContain(LOCKFILE_NAME);
    expect(await readFile(base, "utf8")).toBe(edit === "journal" ? original : "damaged");
    if (edit === "journal") expect(await read(JOURNAL_NAME)).toBe("pending");
    else expect(await readdir(cwd)).not.toContain(JOURNAL_NAME);
  },
);

it("checks only selected originals and accepts an empty portable file", async () => {
  await add("--portable");
  await write(basePath(original), "damaged");
  await write(
    "registry.json",
    JSON.stringify({
      items: [{ name: "other", files: [{ path: "other.ts", target: "other.ts", content: "" }] }],
    }),
  );
  await cli("add", "registry.json", "other", "--portable", "--yes");
  expect(await read("other.ts")).toBe("");
  expect(await read(basePath(""))).toBe("");
  expect(await read(basePath(original))).toBe("damaged");
  expect(JSON.parse(await read(LOCKFILE_NAME)).components.other.portableBases).toBe(true);
});

it("reports extra portable files separately from checkout readiness without reading their content", async () => {
  await git("init", "-q");
  await write(".gitattributes", "* -text\n");
  await add("--portable");
  await write(basePath("old"), "old");
  await git("add", ".");
  await git("commit", "-qm", "Share bases");
  await write(basePath("other"), "private-value");
  await write(path.join(BASE_DIRECTORY, "notes.txt"), "ignore");
  await mkdir(path.join(cwd, basePath("directory")));
  const before = (await git("status", "--porcelain")).stdout;
  const report = await json("doctor", "--bases");
  expect(report.mergeBases).toMatchObject({
    ready: true,
    total: 1,
  });
  expect(report.mergeBases).not.toHaveProperty("unreferenced");
  const output = (await cli("doctor", "--bases")).stdout;
  expect(output).not.toContain("private-value");
  expect(output).toContain("outside the current lockfile: 2. Present in Git HEAD: 1");
  expect(await json("doctor")).not.toHaveProperty("mergeBases");
  expect((await git("status", "--porcelain")).stdout).toBe(before);
  expect(await read(basePath("other"))).toBe("private-value");
});

it("distinguishes unavailable history and skips the inventory during recovery", async () => {
  await add("--portable");
  await write(basePath("other"), "other");
  expect((await cli("doctor", "--bases")).stdout).toContain(
    "outside the current lockfile: 1. Present in Git HEAD: unknown",
  );
  await write(".regpick-journal.json", "pending");
  const pending = await execa(process.execPath, [bin, "doctor", "--bases"], {
    cwd,
    reject: false,
  });
  expect(pending.exitCode).toBe(1);
  expect(pending.stdout).not.toContain("outside the current lockfile");
  expect(await read(".regpick-journal.json")).toBe("pending");
});

it("does not inventory a redirected portable directory", async () => {
  const other = path.join(root, "other");
  await mkdir(other);
  await writeFile(path.join(other, computeHash("external")), "external");
  await mkdir(path.join(cwd, ".regpick"));
  await symlink(other, path.join(cwd, BASE_DIRECTORY), "junction");
  expect((await cli("doctor", "--bases")).stdout).not.toContain("outside the current lockfile");
});
