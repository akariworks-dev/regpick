import { useProject } from "../helpers/project.js";
import { execa } from "execa";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, expect, it } from "vitest";
import { readResult } from "../helpers/jsonResult.js";
import { computeHash } from "@/core/hash.js";
import { JOURNAL_NAME, LOCKFILE_NAME } from "@/domain/models/state.js";

const bin = path.resolve("bin/regpick.js");
const base = "start\nunchanged\nend\n";
const local = "my edit\nunchanged\nend\n";
const incoming = "start\nunchanged\nupdated\n";
const merged = "my edit\nunchanged\nupdated\n";
const workspace = useProject();
const { read, write, cli: run, command } = workspace;
let cwd: string;
const json = async (...args: string[]) => readResult((await run(...args, "--json")).stdout);
const preview = async (...args: string[]) => {
  const result = await command("update", "card", "--merge", "--dry-run", ...args);
  if (result?.command !== "update") throw new Error("Missing update preview.");
  return result.components[0].files;
};
const add = (...args: string[]) => command("add", "registry.json", "card", "--yes", ...args);
const registry = (content: string, others: Record<string, string> = {}) => {
  const files = Object.entries({ "card.ts": content, ...others }).map(([target, content]) => ({
    path: target,
    target,
    content,
  }));
  return workspace.manifest({ name: "card", files });
};
const snapshots = async () => {
  const folder = path.join(workspace.cache, "regpick");
  const [project] = await readdir(folder);
  return Promise.all(
    (await readdir(path.join(folder, project))).map(async (name) => {
      const file = path.join(folder, project, name);
      return { name, file, content: (await readFile(file, "utf8")).slice(65) };
    }),
  );
};

beforeEach(async () => {
  cwd = workspace.cwd;
  await registry(base);
});

it("explains the verified edits separately from the proposed patch without changing JSON or approval", async () => {
  const original = "a\nb\nc\nd\n";
  const edited = "prefix\na\nb\nc\nd\n";
  await registry(original);
  await add("--portable");
  await write("card.ts", edited);
  await registry("a\nb\n");
  const before = await read(LOCKFILE_NAME);
  const args = ["update", "card", "--merge", "--diff"];
  const { stdout } = await run(...args);
  expect(stdout).toContain("Compared with the verified original");
  expect(stdout).toMatch(/Local +inserted 1 line at start/);
  expect(stdout).toMatch(/Registry +deleted lines 3–4/);
  expect(stdout).toContain("Proposed merge (local → merged)");
  const report = await json(...args);
  const [detail] = report.components[0].files.details;
  expect(detail).toEqual({ path: "card.ts", action: "merge", diff: expect.any(String) });
  expect(detail.diff).not.toContain("Compared with");
  expect(stdout).toContain(detail.diff);
  expect(stdout).toContain("Plan ID " + report.planId);
  expect(await read("card.ts")).toBe(edited);
  expect(await read(LOCKFILE_NAME)).toBe(before);
  await command("update", "card", "--merge", "--expect-plan", report.planId, "--yes");
  expect(await read("card.ts")).toBe("prefix\na\nb\n");
  const current = await run("update", "card", "--typecheck");
  expect(current.stdout).toContain("TypeScript check skipped.");
  expect(current.stdout).toContain("Run your project's type check for local edits.");
}, 15000);

it("does not print an old original or invent a position for an ambiguous edit", async () => {
  await registry("a\na\na\nb\nold private value\n");
  await add("--save-base");
  await write("card.ts", "a\na\nb\nlocal\n");
  await registry("a\na\na\nb\nregistry\n");
  const args = ["update", "card", "--merge"];
  const before = await read(LOCKFILE_NAME);
  const { stdout } = await run(...args, "--diff", "--explain");
  expect(stdout).toMatch(/Local +ambiguous line positions/);
  expect(stdout).toMatch(/Registry +changed line 5/);
  expect(stdout).toContain("Comparison only");
  expect(stdout).toMatch(/Overlap +local line 4 \| registry line 5/);
  expect(stdout).toMatch(/Also review +local position unclear/);
  expect(stdout).not.toMatch(/Plan ID|old private value/);
  const quiet = await run(...args, "--dry-run");
  expect(quiet.stdout).not.toMatch(/verified original|changed line|old private value/);
  const report = await json(...args, "--diff", "--explain");
  expect(report.planId).toMatch(/^[a-f0-9]{64}$/);
  expect(report.components[0].files.details[0]).toEqual({
    path: "card.ts",
    action: "conflict",
    mergeIssue: "overlap",
    diff: expect.any(String),
  });
  await expect(command(...args, "--expect-plan", report.planId, "--yes")).rejects.toThrow(
    /overlapping edits/,
  );
  expect(await read("card.ts")).toBe("a\na\nb\nlocal\n");
  expect(await read(LOCKFILE_NAME)).toBe(before);
}, 15000);

it("locates a conflict beyond four registry edits in the actual files and keeps the full comparison", async () => {
  const rows = Array.from({ length: 14 }, (_, i) => "old " + (i + 1) + "\n");
  await registry(rows.join(""));
  await add("--portable");
  const ours = "prefix\n" + rows.with(3, "custom style\n").with(12, "our padding\n").join("");
  const theirs = rows.map((row, i) => (i % 2 ? row : "new " + (i + 1) + "\n")).join("");
  await write("card.ts", ours);
  await registry(theirs);
  const before = await read(LOCKFILE_NAME);
  const args = ["update", "card", "--merge", "--diff"];
  const { stdout } = await run(...args);
  expect(stdout).toContain("card.ts (multiple conflicts)");
  expect(stdout).toMatch(
    /Registry +changed line 1, changed line 3, changed line 5, changed line 7, \+3 more/,
  );
  expect(stdout).toMatch(/Adjacent edits +local line 1 \| registry line 1/);
  expect(stdout).toMatch(/Overlap +local line 14 \| registry line 13/);
  expect(stdout).toMatch(/Also review +local line 5/);
  expect(stdout).toMatch(/Also review +registry line 3, line 5, line 7, line 9, \+1 more/);
  expect(stdout).toContain("Review the whole file");
  const report = await json(...args);
  const file = report.components[0].files.details[0];
  expect(file).toEqual({
    path: "card.ts",
    action: "conflict",
    mergeIssue: "overlap",
    diff: expect.any(String),
  });
  expect(stdout).toContain(file.diff);
  expect(file.diff).toContain("-our padding\n+new 13");
  expect(await read("card.ts")).toBe(ours);
  expect(await read(LOCKFILE_NAME)).toBe(before);
}, 15000);

it("distinguishes an adjacent insertion from an edit to the same line", async () => {
  await add("--portable");
  await write("card.ts", local);
  await registry("start\nnew size\nunchanged\nend\n");
  const { stdout } = await run("update", "card", "--merge", "--diff");
  expect(stdout).toContain("card.ts (adjacent edits)");
  expect(stdout).toMatch(/Adjacent edits +local line 1 \| registry line 2/);
  expect(stdout).toContain("need an unchanged line between them");
  expect(stdout).not.toMatch(/Plan ID|overlapping edits|Proposed merge/);
  const file = (await preview()).details[0];
  expect(file).toEqual({ path: "card.ts", action: "conflict", mergeIssue: "overlap" });
  expect(await read("card.ts")).toBe(local);
}, 15000);

it("drops a shared edit from the review after a manual repair, keeping the conflict pending", async () => {
  await registry("px-3\nbutton\nheight 44\n");
  await add("--portable");
  const before = await read(LOCKFILE_NAME);
  await write("card.ts", "px-5\nbutton\nheight 44\n");
  await registry("px-4\nbutton\nheight 48\n");
  const args = ["update", "card", "--merge", "--diff"];
  const pending = (await run(...args)).stdout;
  expect(pending).toMatch(/Overlap +local line 1 \| registry line 1/);
  expect(pending).toMatch(/Also review +registry line 3/);
  expect(pending).toContain("+height 48");
  const edited = "px-5\nbutton\nheight 48\n";
  await write("card.ts", edited);
  const reviewed = (await run(...args)).stdout;
  expect(reviewed).toMatch(/Overlap +local line 1 \| registry line 1/);
  expect(reviewed).toContain("-px-5\n+px-4");
  expect(reviewed).not.toMatch(/Also review|Plan ID|Proposed merge|[+-]height/);
  expect(await read("card.ts")).toBe(edited);
  expect(await read(LOCKFILE_NAME)).toBe(before);
}, 15000);

it("previews the actual merge, keeps local edits across releases and advances only the upstream hash", async () => {
  await add("--save-base");
  await write("card.ts", local);
  await registry(incoming);
  const old = await read(LOCKFILE_NAME);
  const files = await preview();
  expect(files).toEqual({
    created: 0,
    modified: 1,
    conflicts: 0,
    details: [{ path: "card.ts", action: "merge" }],
  });
  const patch = (await preview("--diff")).details[0].diff;
  expect(patch).toContain("-end\n+updated");
  expect(patch).not.toContain("-my edit");
  expect(await read("card.ts")).toBe(local);
  expect(await read(LOCKFILE_NAME)).toBe(old);
  expect((await snapshots()).map((f) => f.content)).toEqual([base]);
  await expect(command("update", "card", "--yes")).rejects.toThrow(/conflict/);
  expect((await run("update", "card", "--yes", "--merge")).stdout).toContain("Merged card.ts");
  expect(await read("card.ts")).toBe(merged);
  expect((await workspace.lock()).components.card.files[0].hash).toBe(computeHash(incoming));
  expect(await command("status")).toMatchObject({
    components: [{ files: [{ status: "modified" }] }],
  });
  expect(await command("update", "--check", "--merge")).toMatchObject({ status: "up_to_date" });
  await registry(incoming + "more\n");
  await command("update", "--merge", "--all");
  expect(await read("card.ts")).toBe(merged + "more\n");
  const bases = await snapshots();
  expect(bases.every(({ name }) => name.startsWith("base-"))).toBe(true);
  expect(bases.map((f) => f.content).sort()).toEqual([base, incoming, incoming + "more\n"].sort());
}, 20000);

it("merges replacements inside a run of empty lines without inserting a spare line", async () => {
  await registry("start\n\n\n\nend\n");
  await add("--save-base");
  const custom = "start\nlocal\n\n\nend\n";
  await write("card.ts", custom);
  await registry("start\n\nregistry\n\nend\n");
  expect((await preview()).details).toEqual([{ path: "card.ts", action: "merge" }]);
  expect(await read("card.ts")).toBe(custom);
  await command("update", "card", "--merge", "--yes");
  expect(await read("card.ts")).toBe("start\nlocal\nregistry\n\nend\n");
}, 15000);

it("explains an upstream edit already present alongside a local change", async () => {
  await add("--save-base");
  await write("card.ts", merged);
  await registry(incoming);
  const { stdout } = await run("update", "card", "--merge", "--diff");
  expect(stdout).toMatch(/sync +card.ts/);
  expect(stdout).toMatch(/Local +changed line 1, changed line 3/);
  expect(stdout).toMatch(/Registry +changed line 3/);
  expect(stdout).toContain("No source write needed.");
  expect(stdout).not.toContain("Proposed merge");
  expect((await preview("--diff")).details).toEqual([{ action: "sync", path: "card.ts" }]);
  expect(await read("card.ts")).toBe(merged);
  await write("card.ts", incoming);
  const identical = await run("update", "card", "--merge", "--diff");
  expect(identical.stdout).toContain("No source write needed.");
  expect(identical.stdout).not.toContain("Compared with the verified original");
}, 15000);

it("limits the summary per side without shortening the patch", async () => {
  const original = "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n";
  await registry(original);
  await add("--save-base");
  await write("card.ts", "A\nb\nC\nd\nE\nf\nG\nh\nI\nj\n");
  await registry(original + "footer\n");
  const { stdout } = await run("update", "card", "--merge", "--diff");
  expect(stdout).toMatch(
    /Local +changed line 1, changed line 3, changed line 5, changed line 7, \+1 more/,
  );
  expect(stdout).toMatch(/Registry +inserted 1 line after line 10/);
  expect(stdout).toContain("+footer");
});

it("can prepare existing installs using verified, transformed registry content without project writes", async () => {
  await write(
    "regpick.config.mjs",
    'export default {plugins: [{type: "file-transform", apiVersion: 1, version: "1", name:"capitalize", transform: ({content: s}) => s.replace("start","START")}]}',
  );
  await add("--save-base", "--dry-run");
  await add();
  const old = await read(LOCKFILE_NAME);
  expect(await read("card.ts")).toBe(base.replace("start", "START"));
  await write("card.ts", local);
  expect(await command("update", "card", "--merge", "--check")).toMatchObject({
    status: "up_to_date",
  });
  expect(await command("cache", "list")).toMatchObject({ entries: [] });
  expect((await run("update", "card", "--save-base")).stdout).toContain("Saved merge bases: 1");
  expect(await read(LOCKFILE_NAME)).toBe(old);
  expect((await snapshots()).map((f) => f.content)).toEqual([base.replace("start", "START")]);
  await registry(incoming);
  await command("update", "card", "--merge");
  expect(await read("card.ts")).toBe(merged);
}, 15000);

it.each(["--save-base", "--merge"])(
  "warms unchanged selections and required dependencies during a mixed %s update",
  async (flag) => {
    const publish = (card: string, button: string) =>
      write("registry.json", {
        items: Object.entries({ card, button, theme: "theme", extra: "excluded" }).map(
          ([name, content]) => ({
            name,
            registryDependencies: name === "card" ? ["theme"] : [],
            files: [{ path: name + ".ts", target: name + ".ts", content }],
          }),
        ),
      });
    await publish("old", base);
    await command("add", "registry.json", "--all", "--yes");
    const old = (await workspace.lock()).components;
    await publish("new", base);
    await write("button.ts", local);
    const args = ["update", "card", "button", "--exclude", "extra", flag];
    expect(await command(...args, "--dry-run")).toMatchObject({ components: [{ name: "card" }] });
    expect(await command("cache", "list")).toMatchObject({ entries: [] });
    await command(...args, "--yes");
    expect((await snapshots()).map((f) => f.content).sort()).toEqual([base, "theme", "new"].sort());
    const after = (await workspace.lock()).components;
    for (const name of ["theme", "button", "extra"]) expect(after[name]).toEqual(old[name]);
    expect(await read("button.ts")).toBe(local);
    await publish("new", incoming);
    await command("update", "button", "--merge", "--yes");
    expect(await read("button.ts")).toBe(merged);
  },
  15000,
);

it("stops the batch if any merge is ambiguous, including unattended updates", async () => {
  await registry(base, { "title.ts": base });
  await add("--save-base");
  await write("card.ts", local);
  await write("title.ts", local);
  const old = await read(LOCKFILE_NAME);
  await registry(incoming, { "title.ts": "overlap\nunchanged\nend\n" });
  expect((await preview()).details).toEqual([
    { path: "card.ts", action: "merge" },
    { path: "title.ts", action: "conflict", mergeIssue: "overlap" },
  ]);
  await expect(command("update", "--yes", "--merge")).rejects.toThrow(
    /title.ts \(overlapping edits\)/,
  );
  expect(await read("card.ts")).toBe(local);
  expect(await read("title.ts")).toBe(local);
  expect(await read(LOCKFILE_NAME)).toBe(old);
  await expect(read(JOURNAL_NAME)).rejects.toMatchObject({ code: "ENOENT" });
  expect((await snapshots()).map((f) => f.content)).toEqual([base]);
}, 15000);

it("keeps the working file and original when a repeated call has multiple possible positions", async () => {
  const block = (lines: string) => [...lines].map((line) => line + "();\n").join("");
  const original = block("BABAA");
  const customized = block("BXBAA");
  await registry(original);
  await add("--save-base");
  await write("card.ts", customized);
  const old = await read(LOCKFILE_NAME);
  await registry(block("AABABA"));
  expect((await preview()).details).toEqual([
    { path: "card.ts", action: "conflict", mergeIssue: "overlap" },
  ]);
  await expect(command("update", "--yes", "--merge")).rejects.toThrow(
    /card.ts \(overlapping edits\)/,
  );
  expect(await read("card.ts")).toBe(customized);
  expect(await read(LOCKFILE_NAME)).toBe(old);
  expect((await snapshots()).map((f) => f.content)).toEqual([original]);
  await expect(read(JOURNAL_NAME)).rejects.toMatchObject({ code: "ENOENT" });
}, 15000);

it("requires a valid base matching both the cache checksum and the lockfile", async () => {
  await add("--save-base");
  await write("card.ts", local);
  await registry(incoming);
  const [{ file, name }] = await snapshots();
  const wrong = "other\nunchanged\nend\n";
  await writeFile(file, computeHash(name + "\n" + wrong) + "\n" + wrong);
  expect((await preview()).details[0].mergeIssue).toBe("missing_base");
  await writeFile(file, "corrupt");
  await expect(command("update", "--merge", "--all")).rejects.toThrow(/no verified merge base/);
  await command("cache", "clean", "--yes");
  expect((await preview()).details[0].mergeIssue).toBe("missing_base");
  expect(await command("cache", "list")).toMatchObject({ entries: [] });
  expect(await read("card.ts")).toBe(local);
}, 15000);

it("never guesses how to merge untracked, deleted or binary files", async () => {
  await registry(base, { "deleted.ts": base });
  await add("--save-base");
  await write("card.ts", Buffer.from([0xff, 0x41]));
  await rm(workspace.file("deleted.ts"));
  await write("new.ts", local);
  await registry(incoming, { "deleted.ts": incoming, "new.ts": incoming });
  expect((await preview()).details).toEqual([
    { path: "card.ts", action: "conflict", mergeIssue: "unsupported" },
    { path: "deleted.ts", action: "conflict", mergeIssue: "deleted" },
    { path: "new.ts", action: "conflict", mergeIssue: "untracked" },
  ]);
  await expect(command("update", "--merge", "--all")).rejects.toThrow(/conflict/);
  expect(await readFile(workspace.file("card.ts"))).toEqual(Buffer.from([0xff, 0x41]));
  await expect(read("deleted.ts")).rejects.toMatchObject({ code: "ENOENT" });
  expect(await read("new.ts")).toBe(local);
}, 15000);

it("recovers the customized file when a process exits between merge and lockfile commit", async () => {
  await add("--save-base");
  await write("card.ts", local);
  await registry(incoming);
  const old = await read(LOCKFILE_NAME);
  await write(
    "stop.mjs",
    [
      'import fs from "node:fs/promises";',
      'import {syncBuiltinESMExports} from "node:module";',
      "const rename = fs.rename;",
      'fs.rename = async (from,to) => { await rename(from,to); if (to.endsWith("card.ts")) process.exit(83) };',
      "syncBuiltinESMExports();",
    ].join("\n"),
  );
  const stopped = await execa(
    process.execPath,
    ["--import", "./stop.mjs", bin, "update", "--merge", "--yes"],
    {
      cwd,

      reject: false,
    },
  );
  expect(stopped.exitCode, stopped.stderr).toBe(83);
  expect(await read("card.ts")).toBe(merged);
  expect(JSON.parse(await read(JOURNAL_NAME)).backups[0].after).toBe(computeHash(merged));
  await command("init", "--yes");
  expect(await read("card.ts")).toBe(local);
  expect(await workspace.lock()).toEqual(JSON.parse(old));
  await command("update", "--merge", "--yes");
  expect(await read("card.ts")).toBe(merged);
}, 15000);

it("explains the scope of a clean check and separates pending changes from blocked updates", async () => {
  await add();
  const check = () => run("update", "--check");
  const clean = (await check()).stdout;
  expect(clean).toContain("Checked 1 component across 1 registry");
  expect(clean).toContain("regpick doctor");
  await registry(incoming);
  await expect(check()).rejects.toThrow(/Updates available/);
  await write("card.ts", local);
  await expect(check()).rejects.toThrow(/Update blocked by 1 file conflict/);
  await expect(run("update", "--merge", "--check")).rejects.toThrow(/Missing verified merge bases/);
  expect(await read("card.ts")).toBe(local);
}, 15000);

it("groups conflict remedies once in text previews without changing JSON or check exit codes", async () => {
  await registry(base, { "other.ts": base, "deleted.ts": base });
  await add();
  await registry(incoming, { "other.ts": incoming, "deleted.ts": incoming });
  await write("card.ts", local);
  await write("other.ts", local);
  await rm(workspace.file("deleted.ts"));
  const lock = await read(LOCKFILE_NAME);
  const { stdout, stderr } = await run("update", "--merge", "--diff");
  const text = stdout + stderr;
  expect(text).toContain("Update blocked by 3 file conflicts.");
  expect(text).toContain("Preview complete. No changes applied.");
  expect(text).toContain("Missing verified merge bases for 2 files.");
  expect(text).not.toContain("Compared with the verified original");
  expect(text.match(/regpick doctor --bases/g)).toHaveLength(1);
  expect(text).toContain("local deletion was intentional");
  const check = await execa(process.execPath, [bin, "update", "--merge", "--check"], {
    cwd,

    reject: false,
  });
  expect(check.exitCode).toBe(1);
  expect((check.stdout + check.stderr).match(/regpick doctor --bases/g)).toHaveLength(1);
  const data = await json("update", "--merge", "--diff");
  expect(data.components[0].files.conflicts).toBe(3);
  expect(JSON.stringify(data)).not.toContain("regpick doctor --bases");
  expect(await read(LOCKFILE_NAME)).toBe(lock);
  expect(await read("card.ts")).toBe(local);
  expect(await workspace.files()).not.toContain("deleted.ts");
}, 15000);
