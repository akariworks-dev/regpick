import { useProject } from "../helpers/project.js";
import { interruptAfter } from "../helpers/interrupt.js";
import { saveBackups } from "@/adapters/journal/backups.js";
import { execa } from "execa";
import {
  link,
  mkdir,
  readdir,
  realpath,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { computeHash } from "@/core/hash.js";
import { JOURNAL_NAME, LOCKFILE_NAME, PROJECT_LOCK } from "@/domain/models/state.js";
import { type JournalEntry } from "@/adapters/journal/schema.js";

describe("CLI recovery", () => {
  const cli = path.resolve("dist/index.mjs");
  const registry = path.resolve("examples/simple-utils-registry/registry.json");
  const project = useProject();
  let cwd: string, root: string;
  const { read, write, command, cli: run } = project;
  const missing = (file: string) => expect(read(file)).rejects.toMatchObject({ code: "ENOENT" });
  const temps = async () =>
    (await readdir(cwd, { recursive: true })).filter((name) => name.endsWith(".tmp"));
  const journal = (changes: Partial<JournalEntry> = {}) =>
    write(JOURNAL_NAME, {
      ...({
        id: "interrupted",
        command: "add",
        status: "pending",
        currentStep: "transaction",
        lastCompletedStep: "write_journal",
        lockfilePath: project.file(LOCKFILE_NAME),
        plannedFiles: [],
        plannedHashes: {},
        backups: [],
        installDependencies: false,
        hasExternalFiles: false,
        lockfileAfterHash: computeHash("planned"),
        ...(changes.lastCompletedStep === "commit_files" || changes.lockfileWasAbsent === false
          ? {
              lockfileBeforeHash: computeHash(
                JSON.stringify({ lockfileVersion: 5, components: {} }),
              ),
              lockfileWasAbsent: false,
              lockfileBackup: { lockfileVersion: 5 as const, components: {} },
            }
          : { lockfileWasAbsent: true }),
      } satisfies JournalEntry),
      ...changes,
    });

  beforeEach(() => {
    ({ root, cwd } = project);
  });
  const invoke = (...args: string[]) =>
    execa(process.execPath, args, {
      cwd,
      reject: false,
      env: { TMPDIR: root, TMP: root, TEMP: root },
    });

  it.each([
    ["write_journal", false],
    ["button.ts", false],
    ["new.ts", false],
    ["commit_files", false],
    [LOCKFILE_NAME, false],
    ["commit_lockfile", true],
    ["reconcile_deps", true],
  ] as const)(
    "recovers after the process exits immediately after writing %s",
    async (stopAfter, committed) => {
      const linked = stopAfter === "new.ts" || stopAfter === "write_journal";
      await write("interrupt.mjs", interruptAfter(stopAfter, linked ? "exitAfterLink" : "exit"));
      await write(
        "regpick.config.mjs",
        `export default {plugins: [{
      type: "package-manager", apiVersion: 1, version: "1", name:"test", detect:()=>true,
      buildInstallCommands:()=>[{command:process.execPath, args:["-e","process.exit(0)"]}]
    }]}`,
      );
      await write("button.ts", "original");
      const previous = {
        lockfileVersion: 5,
        components: { existing: { name: "existing", installedAt: "before", files: [] } },
      };
      const original =
        JSON.stringify(
          { components: previous.components, lockfileVersion: previous.lockfileVersion },
          null,
          "\t",
        ).replaceAll("\n", "\r\n") + "\r\n";
      await write(LOCKFILE_NAME, original);
      await project.manifest({
        name: "button",
        dependencies: ["test-package"],
        files: ["button.ts", "new.ts"].map((target) => ({
          path: target,
          target,
          content: "generated",
        })),
      });
      const alias = path.join(root, "alias");
      await symlink(cwd, alias, "junction");
      const interrupted = await execa(
        process.execPath,
        [
          "--import",
          "./interrupt.mjs",
          cli,
          "add",
          "registry.json",
          "button",
          "--yes",
          "--overwrite",
          "--cwd",
          alias,
        ],
        { cwd, reject: false },
      );
      expect(interrupted.exitCode, interrupted.stderr).toBe(86);
      if (linked) expect(await temps()).toHaveLength(1);
      const pending = await read(JOURNAL_NAME);
      await command("status");
      expect(await read(JOURNAL_NAME)).toBe(pending);
      const recovered = await run("init", "--yes");
      expect(recovered.stdout).toContain("Recovery completed.");
      expect(recovered.stdout.includes("Dependency installation may be incomplete")).toBe(
        stopAfter === "commit_lockfile",
      );
      await missing(JOURNAL_NAME);
      expect(await temps()).toEqual([]);
      await expect(readFile(project.file(PROJECT_LOCK))).rejects.toMatchObject({
        code: "ENOENT",
      });
      const state = await project.lock();
      if (committed) {
        expect(state.components.button.files).toHaveLength(2);
        expect(await read("button.ts")).toBe("generated");
        expect(await read("new.ts")).toBe("generated");
      } else {
        expect(await read(LOCKFILE_NAME)).toBe(original);
        expect(await read("button.ts")).toBe("original");
        await missing("new.ts");
      }
    },
    15000,
  );

  it("keeps a different hard link at a temporary path and ignores unrelated names", async () => {
    await write("interrupt.mjs", interruptAfter("button.ts", "exitAfterLink"));
    await write("registry.json", [
      { name: "button", files: [{ target: "button.ts", content: "generated" }] },
    ]);
    const child = await execa(
      process.execPath,
      ["--import", "./interrupt.mjs", cli, "add", "registry.json", "--all", "--yes"],
      { cwd, reject: false },
    );
    expect(child.exitCode, child.stderr).toBe(86);
    const [alias] = await temps();
    const original = project.file("saved.tmp");
    const candidate = project.file(alias);
    await rename(candidate, original);
    // Both files now have two names. Only their inode numbers distinguish
    // the replacement from Regpick's temporary link, even with equal bytes.
    await write("mine.ts", "generated");
    await link(project.file("mine.ts"), candidate);
    await command("init", "--yes");
    await missing("button.ts");
    await missing(JOURNAL_NAME);
    expect(await read("saved.tmp")).toBe("generated");
    expect(await read(alias)).toBe("generated");
    expect(await read("mine.ts")).toBe("generated");
  });

  it("restores overwritten bytes after a partial commit and protects newer local edits", async () => {
    const original = Buffer.from([0xff, 0, 0x41]);
    await writeFile(project.file("button.ts"), original);
    await write("untouched.ts", "already original");
    await write(LOCKFILE_NAME, { lockfileVersion: 5, components: {} });
    const entry: JournalEntry = {
      id: "partial",
      command: "update",
      status: "pending",
      currentStep: "transaction",
      lastCompletedStep: "write_journal",
      hasExternalFiles: false,
      installDependencies: false,
      lockfileWasAbsent: false,
      lockfileBeforeHash: computeHash(await read(LOCKFILE_NAME)),
      lockfileAfterHash: computeHash("after"),
      lockfileBackup: await project.lock(),
      plannedFiles: ["new.ts"],
      plannedHashes: { "new.ts": computeHash("new") },
      lockfilePath: project.file(LOCKFILE_NAME),
      backups: [
        { path: "button.ts", before: computeHash(original), after: computeHash("incoming") },
        {
          path: "untouched.ts",
          before: computeHash("already original"),
          after: computeHash("incoming"),
        },
      ],
    };
    await write(JOURNAL_NAME, JSON.stringify(entry));
    await saveBackups(cwd, entry);
    await write("new.ts", "new");
    await write("button.ts", "edits after interruption");
    await expect(command("update")).rejects.toThrow(/File has changed/);
    expect(await read("button.ts")).toBe("edits after interruption");
    expect(await read(JOURNAL_NAME)).toContain("partial");
    await write("button.ts", "incoming");
    await command("update");
    expect(await readFile(project.file("button.ts"))).toEqual(original);
    expect(await read("untouched.ts")).toBe("already original");
    await missing("new.ts");
    await missing(JOURNAL_NAME);
  }, 15000);

  it.each(["edited file", "damaged backup", "changed lockfile", "overlapping targets"] as const)(
    "checks every rollback target before the first change with %s",
    async (problem) => {
      await write(
        "interrupt.mjs",
        interruptAfter(problem === "changed lockfile" ? "d.ts" : "commit_files"),
      );
      const files = ["a.ts", "b.ts", "c.ts", "d.ts"];
      await write("registry.json", [
        {
          name: "demo",
          files: files.map((target) => ({ path: target, target, content: "installed" })),
        },
      ]);
      await write("a.ts", "original a");
      await write("b.ts", "original b");
      const child = await invoke(
        "--import",
        "./interrupt.mjs",
        cli,
        "add",
        "registry.json",
        "--all",
        "--yes",
        "--overwrite",
      );
      expect(child.exitCode, child.stderr).toBe(86);
      const original = await read(JOURNAL_NAME);
      const entry: JournalEntry = JSON.parse(original);
      expect(entry.backups.map((file) => file.path)).toEqual(["a.ts", "b.ts"]);
      const copies = (await readdir(root)).filter((name) => name.endsWith(".bak"));
      expect(copies).toHaveLength(2);
      const second =
        (await readFile(path.join(root, copies[0]), "utf8")) === "original b"
          ? copies[0]
          : copies[1];
      const backup = path.join(root, second);
      if (problem === "edited file") await write("d.ts", "local");
      if (problem === "damaged backup") await writeFile(backup, "damaged");
      if (problem === "changed lockfile") {
        expect(entry.lastCompletedStep).toBe("write_journal");
        await write(LOCKFILE_NAME, '{"lockfileVersion":5,"components":{}}');
      }
      if (problem === "overlapping targets") {
        await write(JOURNAL_NAME, {
          ...entry,
          plannedFiles: [...entry.plannedFiles, "./a.ts"],
          plannedHashes: { ...entry.plannedHashes, "./a.ts": computeHash("original a") },
        });
      }
      const pending = await read(JOURNAL_NAME);
      const failed = await invoke(cli, "init", "--yes");
      expect(failed.exitCode, failed.stderr).toBe(1);
      expect(failed.stderr).toContain(
        {
          "changed lockfile": "lockfile changed",
          "overlapping targets": `${JOURNAL_NAME}. Preserve the journal and backups`,
          "edited file": "File has changed",
          "damaged backup": "Backup checksum mismatch",
        }[problem],
      );
      expect(await Promise.all(files.map(read))).toEqual([
        "installed",
        "installed",
        "installed",
        problem === "edited file" ? "local" : "installed",
      ]);
      expect(await read(JOURNAL_NAME)).toBe(pending);
      expect((await readdir(root)).filter((name) => name.endsWith(".bak")).sort()).toEqual(
        copies.sort(),
      );
      await missing("regpick.config.mjs");
      if (problem === "changed lockfile") await rm(project.file(LOCKFILE_NAME));
      if (problem === "edited file") await write("d.ts", "installed");
      if (problem === "damaged backup") await writeFile(backup, "original b");
      if (problem === "overlapping targets") await write(JOURNAL_NAME, original);
      const retried = await invoke(cli, "init", "--yes");
      expect(retried.exitCode, retried.stderr).toBe(0);
      expect(await read("a.ts")).toBe("original a");
      expect(await read("b.ts")).toBe("original b");
      await missing("c.ts");
      await missing("d.ts");
      await missing(JOURNAL_NAME);
      await missing(LOCKFILE_NAME);
      expect((await readdir(root)).filter((name) => name.endsWith(".bak"))).toEqual([]);
    },
    15000,
  );

  it.each(["editJournal", "editLockfile"] as const)(
    "stops before deleting another file during remove after %s",
    async (edit) => {
      await project.manifest({
        name: "button",
        files: ["a.ts", "b.ts"].map((target) => ({ path: target, target, content: "installed" })),
      });
      await command("add", "registry.json", "button", "--yes", "--offline");
      const original = await read(LOCKFILE_NAME);
      await write("interrupt.mjs", interruptAfter("a.ts", edit));
      const failed = await invoke("--import", "./interrupt.mjs", cli, "remove", "button", "--yes");
      expect(failed.exitCode).toBe(1);
      expect(failed.stderr).toContain(
        edit === "editJournal" ? "Journal changed" : "lockfile changed",
      );
      await missing("a.ts");
      expect(await read("b.ts")).toBe("installed");
      const edited = edit === "editJournal" ? JOURNAL_NAME : LOCKFILE_NAME;
      const bytes = await read(edited);
      expect(bytes.endsWith("\n")).toBe(true);
      expect(JSON.parse(await read(JOURNAL_NAME)).lastCompletedStep).toBe("write_journal");
      await write(edited, bytes.slice(0, -1));
      const retry = await invoke(cli, "init", "--yes");
      expect(retry.exitCode, retry.stderr).toBe(0);
      expect(retry.stdout).toContain("Recovery completed.");
      expect(await read("a.ts")).toBe("installed");
      expect(await read("b.ts")).toBe("installed");
      expect(await read(LOCKFILE_NAME)).toBe(original);
      await missing(JOURNAL_NAME);
    },
  );

  it.each([
    ["overwrite", "replaceLock"],
    ["remove", "replaceLock"],
    ["overwrite", "editJournal"],
    ["remove", "editLockfile"],
    ["overwrite", "SIGINT"],
    ["remove", "SIGTERM"],
  ] as const)(
    "stops between backup restores during %s recovery after %s",
    async (operation, interruption) => {
      const files = ["a.ts", "b.ts"];
      await project.manifest({
        name: "button",
        files: files.map((target) => ({ path: target, target, content: "installed" })),
      });
      const add = ["add", "registry.json", "button", "--yes", "--overwrite", "--offline"];
      const removing = operation === "remove";
      if (removing) await run(...add);
      else for (const file of files) await write(file, "original");
      const lockfile = removing ? await read(LOCKFILE_NAME) : null;
      const checkLockfile = async () => {
        if (lockfile === null) await missing(LOCKFILE_NAME);
        else expect(await read(LOCKFILE_NAME)).toBe(lockfile);
      };
      await write("interrupt.mjs", interruptAfter("commit_files"));
      const interrupted = await invoke(
        "--import",
        "./interrupt.mjs",
        cli,
        ...(removing ? ["remove", "button", "--yes"] : add),
      );
      expect(interrupted.exitCode, interrupted.stderr).toBe(86);
      const pending = await read(JOURNAL_NAME);
      await write("stop-restore.mjs", interruptAfter("a.ts", interruption));
      const failed = await invoke("--import", "./stop-restore.mjs", cli, "init", "--yes");
      expect(failed.exitCode, failed.stderr).toBe(1);
      if (interruption === "replaceLock") {
        expect(failed.stderr).toContain("Cannot verify the project lock");
        const [marker] = await readdir(project.file("old-lock"));
        expect(await read(path.join(PROJECT_LOCK, marker))).toBe("replacement");
        await rename(project.file(PROJECT_LOCK), project.file("replacement-lock"));
      } else if (interruption === "editJournal" || interruption === "editLockfile") {
        const editingJournal = interruption === "editJournal";
        const file = editingJournal ? JOURNAL_NAME : LOCKFILE_NAME;
        const before = editingJournal ? pending : lockfile;
        expect(before).not.toBeNull();
        expect(failed.stderr).toContain(editingJournal ? "Journal changed" : "lockfile changed");
        expect(await read(file)).toBe(before + "\n");
        await write(file, before);
      } else {
        expect(failed.stderr).toContain("Operation cancelled.");
        expect(await readdir(cwd)).not.toContain(PROJECT_LOCK);
      }
      const original = removing ? "installed" : "original";
      expect(await read("a.ts")).toBe(original);
      if (removing) await missing("b.ts");
      else expect(await read("b.ts")).toBe("installed");
      expect(await read(JOURNAL_NAME)).toBe(pending);
      await checkLockfile();
      await missing("regpick.config.mjs");

      const retried = await invoke(cli, "init", "--yes");
      expect(retried.exitCode, retried.stderr).toBe(0);
      expect(await Promise.all(files.map(read))).toEqual([original, original]);
      await checkLockfile();
      await missing(JOURNAL_NAME);
      expect(await temps()).toEqual([]);
      expect((await readdir(root)).filter((name) => name.endsWith(".bak"))).toEqual([]);
    },
    15000,
  );

  it("refuses a backup record outside the project", async () => {
    await writeFile(path.join(root, "other.ts"), "local");
    await journal({
      plannedFiles: [],
      backups: [{ path: "../other.ts", before: computeHash("old"), after: computeHash("local") }],
    });
    await expect(command("update")).rejects.toThrow(/Invalid recovery target/);
    expect(await readFile(path.join(root, "other.ts"), "utf8")).toBe("local");
  });

  it("recovers a physical journal path through a project alias and protects later edits", async () => {
    const alias = path.join(root, "alias");
    await symlink(cwd, alias, "junction");
    const file = path.join(await realpath(cwd), "button.ts");
    await journal({ plannedFiles: [file], plannedHashes: { [file]: computeHash("generated") } });
    const retry = () => execa(process.execPath, [cli, "update", "--cwd", alias], { cwd: root });
    await write("button.ts", "edited");
    await expect(retry()).rejects.toThrow(/File has changed/);
    expect(await read("button.ts")).toBe("edited");
    await write("button.ts", "generated");
    await retry();
    await missing("button.ts");
    await missing(JOURNAL_NAME);
  });

  it("removes unfinished files on startup and tolerates missing ones", async () => {
    await write("button.ts", "generated");
    const file = project.file("button.ts");
    await journal({
      plannedFiles: [file, "missing.ts"],
      plannedHashes: { [file]: computeHash("generated"), "missing.ts": computeHash("missing") },
    });
    const result = await run("update");
    expect(result.stdout).toContain("Previous incomplete operation detected. Recovering");
    await missing("button.ts");
    await missing(JOURNAL_NAME);
  });

  it.each(["resolve_conflicts", "unknown"])(
    "preserves the journal and project for unsupported step %s",
    async (step) => {
      await write("button.ts", "local edit");
      await journal();
      const pending = JSON.stringify({
        ...JSON.parse(await read(JOURNAL_NAME)),
        lastCompletedStep: step,
      });
      await write(JOURNAL_NAME, pending);
      await expect(command("init", "--yes")).rejects.toThrow(/recover with the Regpick version/);
      expect(await read("button.ts")).toBe("local edit");
      expect(await read(JOURNAL_NAME)).toBe(pending);
      await missing("regpick.config.mjs");
    },
  );

  it("rejects incomplete checksums before removing any file", async () => {
    await write("button.ts", "generated");
    await write("saved.ts", "local edit");
    await journal({
      plannedFiles: ["button.ts", "saved.ts"],
      plannedHashes: { "button.ts": computeHash("generated") },
    });
    const pending = await read(JOURNAL_NAME);
    await expect(command("init", "--yes")).rejects.toThrow(/Cannot read/);
    expect(await read("button.ts")).toBe("generated");
    expect(await read("saved.ts")).toBe("local edit");
    expect(await read(JOURNAL_NAME)).toBe(pending);
  });

  it("requires the exact original bytes before skipping a lockfile restore", async () => {
    const manual = JSON.stringify({ lockfileVersion: 5, components: {} }, null, 2);
    await write(LOCKFILE_NAME, manual);
    await journal({ lastCompletedStep: "commit_files", plannedFiles: [] });
    const pending = await read(JOURNAL_NAME);
    await expect(command("init", "--yes")).rejects.toThrow(/lockfile changed/);
    expect(await read(LOCKFILE_NAME)).toBe(manual);
    expect(await read(JOURNAL_NAME)).toBe(pending);
    const original = JSON.stringify({ lockfileVersion: 5, components: {} });
    await write(LOCKFILE_NAME, original);
    await command("init", "--yes");
    expect(await read(LOCKFILE_NAME)).toBe(original);
    await missing(JOURNAL_NAME);
  });

  it.each([3, 4])("rejects a v%i backup even with an intact v5 lockfile", async (version) => {
    const installed = JSON.stringify({ lockfileVersion: 5, components: {} });
    await write(LOCKFILE_NAME, installed);
    await write("button.ts", "installed");
    await journal({
      lockfileWasAbsent: false,
      plannedFiles: ["button.ts"],
      plannedHashes: { "button.ts": computeHash("installed") },
      lastCompletedStep: "commit_lockfile",
      lockfileAfterHash: computeHash(installed),
    });
    const entry = JSON.parse(await read(JOURNAL_NAME));
    entry.lockfileBackup.lockfileVersion = version;
    entry.lockfileBeforeHash = computeHash(JSON.stringify(entry.lockfileBackup));
    const pending = JSON.stringify(entry);
    await write(JOURNAL_NAME, pending);
    await expect(command("init", "--yes")).rejects.toThrow(/recover with the Regpick version/);
    expect(await read(JOURNAL_NAME)).toBe(pending);
    expect(await read(LOCKFILE_NAME)).toBe(installed);
    expect(await read("button.ts")).toBe("installed");
    await missing("regpick.config.mjs");
  });

  it("preserves the whole interrupted installation when a journal contains the retired v2 marker", async () => {
    const planned = JSON.stringify({ lockfileVersion: 5, components: {} });
    await write(LOCKFILE_NAME, planned);
    await write("button.ts", "installed");
    await journal({
      lastCompletedStep: "commit_files",
      lockfileWasAbsent: true,
      plannedFiles: [project.file("button.ts")],
      lockfileAfterHash: computeHash(planned),
      plannedHashes: { [project.file("button.ts")]: computeHash("installed") },
    });
    const legacy = JSON.parse(await read(JOURNAL_NAME));
    legacy.currentStep = "write_journal";
    legacy.lockfileBackup.lockfileVersion = 2;
    await write(JOURNAL_NAME, JSON.stringify(legacy));
    const pending = await read(JOURNAL_NAME);
    await expect(command("init", "--yes")).rejects.toThrow(/recover with the Regpick version/);
    expect(await read("button.ts")).toBe("installed");
    expect(await read(LOCKFILE_NAME)).toBe(planned);
    expect(await read(JOURNAL_NAME)).toBe(pending);
  });

  it.each([true, false])(
    "restores initial lockfile absence (%s) after a first add crashes",
    async (absent) => {
      if (!absent) await write(LOCKFILE_NAME, { lockfileVersion: 5, components: {} });
      await write(
        "interrupt.mjs",
        interruptAfter(LOCKFILE_NAME, absent ? "exitAfterLink" : "exit"),
      );
      const install = await execa(
        process.execPath,
        ["--import", "./interrupt.mjs", cli, "add", registry, "format-date", "--yes"],
        { cwd, reject: false },
      );
      expect(install.exitCode, install.stderr).toBe(86);
      expect(JSON.parse(await read(JOURNAL_NAME))).toMatchObject({
        lastCompletedStep: "commit_files",
        lockfileWasAbsent: absent,
      });
      if (absent) expect(JSON.parse(await read(JOURNAL_NAME))).not.toHaveProperty("lockfileBackup");
      expect(await read(LOCKFILE_NAME)).toContain("format-date");
      expect(await temps()).toHaveLength(absent ? 1 : 0);
      await command("init", "--yes");
      expect(await temps()).toEqual([]);
      if (absent) await missing(LOCKFILE_NAME);
      else
        expect(await project.lock()).toEqual({
          lockfileVersion: 5,
          components: {},
        });
      await missing("src/formatDate.ts");
      await missing(JOURNAL_NAME);
    },
  );

  it.each([
    "retired marker",
    "interrupted rollback",
    "corrupt backup",
    "missing backup",
    "late edit",
    "write denied",
  ])(
    "can safely retry lockfile recovery after %s",
    async (failure) => {
      const original = '{"components":{}, "lockfileVersion":5}\r\n';
      await write(LOCKFILE_NAME, original);
      await write("interrupt.mjs", interruptAfter(LOCKFILE_NAME));
      const install = await invoke(
        "--import",
        "./interrupt.mjs",
        cli,
        "add",
        registry,
        "format-date",
        "--yes",
      );
      expect(install.exitCode, install.stderr).toBe(86);
      const pending = await read(JOURNAL_NAME);
      const planned = await read(LOCKFILE_NAME);
      const generated = await read("src/formatDate.ts");
      const backups = async () => (await readdir(root)).filter((name) => name.endsWith(".bak"));
      const names = await backups();
      expect(names).toHaveLength(1);
      const backup = path.join(root, names[0]);
      expect(await readFile(backup, "utf8")).toBe(original);
      const retry = [cli, "init", "--yes"];
      if (failure === "retired marker") {
        const old = JSON.stringify({ ...JSON.parse(pending), currentStep: "write_journal" });
        await write(JOURNAL_NAME, old);
        const failed = await invoke(...retry);
        expect(failed.exitCode).toBe(1);
        expect(failed.stderr).toContain("Unsupported recovery journal");
        expect(await read(JOURNAL_NAME)).toBe(old);
        expect(await read(LOCKFILE_NAME)).toBe(planned);
        expect(await read("src/formatDate.ts")).toBe(generated);
        expect(await readFile(backup, "utf8")).toBe(original);
        await write(JOURNAL_NAME, pending);
      } else if (failure === "interrupted rollback") {
        const second = await invoke("--import", "./interrupt.mjs", ...retry);
        expect(second.exitCode, second.stderr).toBe(86);
        expect(await read(LOCKFILE_NAME)).toBe(original);
        // Cleanup may also have removed the backup before the journal.
        await rm(backup);
      } else if (failure === "write denied") {
        await write(
          "deny.mjs",
          `
          import fs from "node:fs/promises";
          import path from "node:path";
          import { syncBuiltinESMExports } from "node:module";
          const rename = fs.rename;
          fs.rename = async (from, to) => {
            if (path.basename(to) === "${LOCKFILE_NAME}")
              throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
            return rename(from, to);
          };
          syncBuiltinESMExports();
        `,
        );
        const denied = await invoke("--import", "./deny.mjs", ...retry);
        expect(denied.exitCode).toBe(1);
        expect(denied.stderr).toContain("Recovery failed");
        expect(await read(LOCKFILE_NAME)).toBe(planned);
        expect(await temps()).toEqual([]);
      } else {
        const edited = original.trim();
        if (failure === "late edit") await write(LOCKFILE_NAME, edited);
        if (failure === "corrupt backup") await writeFile(backup, edited);
        if (failure === "missing backup") await rm(backup);
        const failed = await invoke(...retry);
        expect(failed.exitCode).toBe(1);
        expect(failed.stderr).toContain(
          failure === "late edit" ? "lockfile changed" : "Cannot verify lockfile backup",
        );
        expect(await read("src/formatDate.ts")).toBe(generated);
        expect(await read(LOCKFILE_NAME)).toBe(failure === "late edit" ? edited : planned);
        if (failure === "late edit") await write(LOCKFILE_NAME, planned);
        else await writeFile(backup, original);
      }
      expect(await read(JOURNAL_NAME)).toBe(pending);
      const recovered = await invoke(...retry);
      expect(recovered.exitCode, recovered.stderr).toBe(0);
      expect(await read(LOCKFILE_NAME)).toBe(original);
      await missing("src/formatDate.ts");
      await missing(JOURNAL_NAME);
      await missing(PROJECT_LOCK);
      expect(await temps()).toEqual([]);
      expect(await backups()).toEqual([]);
    },
    15000,
  );

  it("leaves files alone when the recovery path points at Git or a redirected directory", async () => {
    await mkdir(project.file(".git"));
    await write(".git/keep", "mine");
    await mkdir(project.file("local"));
    await write("local/keep", "mine");
    await symlink(project.file("local"), project.file("redirected"), "junction");
    for (const file of [".git/keep", "redirected/keep"]) {
      await journal({ plannedFiles: [file], plannedHashes: { [file]: computeHash("mine") } });
      await expect(command("init", "--yes")).rejects.toThrow(/Recovery failed/);
      expect(await read(file)).toBe("mine");
      expect(await read(JOURNAL_NAME)).toContain("interrupted");
    }
  });

  it("stops before rolling back files when the lockfile was edited after interruption", async () => {
    const planned = JSON.stringify({ lockfileVersion: 5, components: {}, extension: "planned" });
    const edited = JSON.stringify({ lockfileVersion: 5, components: {}, extension: "manual" });
    await write("button.ts", "generated");
    await write(LOCKFILE_NAME, edited);
    await journal({
      lastCompletedStep: "commit_files",
      plannedFiles: [project.file("button.ts")],
      lockfileAfterHash: computeHash(planned),
      plannedHashes: { [project.file("button.ts")]: computeHash("generated") },
    });
    const pending = await read(JOURNAL_NAME);
    await expect(command("init", "--yes")).rejects.toThrow(/lockfile changed/);
    expect(await read("button.ts")).toBe("generated");
    expect(await read(LOCKFILE_NAME)).toBe(edited);
    expect(await read(JOURNAL_NAME)).toBe(pending);
    await write(LOCKFILE_NAME, planned);
    await expect(command("init", "--yes")).rejects.toThrow(/Cannot verify lockfile backup/);
    expect(await read("button.ts")).toBe("generated");
    expect(await read(JOURNAL_NAME)).toBe(pending);
    expect(await read(LOCKFILE_NAME)).toBe(planned);
  });

  it("rejects a journal from another project even when rollback targets match", async () => {
    const other = path.join(root, "other");
    await mkdir(other);
    await write("button.ts", "generated");
    await writeFile(path.join(other, "button.ts"), "generated");
    await journal({
      lockfilePath: path.join(other, LOCKFILE_NAME),
      plannedFiles: ["button.ts"],
      plannedHashes: { "button.ts": computeHash("generated") },
    });
    const pending = await read(JOURNAL_NAME);
    await expect(command("init", "--yes")).rejects.toThrow(/different project/);
    expect(await read("button.ts")).toBe("generated");
    expect(await readFile(path.join(other, "button.ts"), "utf8")).toBe("generated");
    expect(await read(JOURNAL_NAME)).toBe(pending);
  });

  it.each(["commit_files", "commit_lockfile"])(
    "stops before the next mutation when the journal changes after %s",
    async (step) => {
      await write(
        "edit.mjs",
        String.raw`
        import fs from "node:fs/promises";
        import path from "node:path";
        import { syncBuiltinESMExports } from "node:module";
        const rename = fs.rename;
        fs.rename = async (from, to) => {
          await rename(from, to);
          if (path.basename(to) === "${JOURNAL_NAME}" &&
              JSON.parse(await fs.readFile(to, "utf8")).lastCompletedStep === "${step}")
            await fs.appendFile(to, "\n");
        };
        syncBuiltinESMExports();
      `,
      );
      await write(
        "regpick.config.mjs",
        `export default {plugins: [{
        type: "package-manager", apiVersion: 1, version: "1", name: "test", detect: () => true,
        buildInstallCommands: () => [{ command: process.execPath, args: ["manager.cjs"] }]
      }]}`,
      );
      await write("manager.cjs", 'require("node:fs").writeFileSync("ran", "yes")');
      await project.manifest({
        name: "button",
        dependencies: ["react"],
        files: [{ path: "button.ts", target: "button.ts", content: "generated" }],
      });
      await expect(
        execa(
          process.execPath,
          ["--import", "./edit.mjs", cli, "add", "registry.json", "button", "--yes"],
          { cwd },
        ),
      ).rejects.toThrow(/Journal changed/);
      expect(JSON.parse(await read(JOURNAL_NAME)).lastCompletedStep).toBe(step);
      if (step === "commit_files") await missing(LOCKFILE_NAME);
      else expect((await project.lock()).lockfileVersion).toBe(5);
      await missing("ran");
    },
  );

  it("leaves an interrupted transaction and unrelated lockfile untouched", async () => {
    const other = path.join(root, LOCKFILE_NAME);
    await writeFile(other, "unrelated");
    await write("button.ts", "generated");
    await journal({
      lastCompletedStep: "commit_files",
      lockfilePath: other,
      plannedFiles: [project.file("button.ts")],
      plannedHashes: { [project.file("button.ts")]: computeHash("generated") },
    });
    const pending = await read(JOURNAL_NAME);
    await expect(command("update")).rejects.toThrow(/different project/);
    await missing(LOCKFILE_NAME);
    expect(await readFile(other, "utf8")).toBe("unrelated");
    expect(await read("button.ts")).toBe("generated");
    expect(await read(JOURNAL_NAME)).toBe(pending);
  });

  it.each([
    [LOCKFILE_NAME, ""],
    [LOCKFILE_NAME, "invalid lockfile"],
    [LOCKFILE_NAME, '{"lockfileVersion":99,"components":{}}'],
    [LOCKFILE_NAME, '{"lockfileVersion":5,"components":{"button":{"files":[]}}}'],
    [JOURNAL_NAME, "invalid journal"],
    [JOURNAL_NAME, '{"id":"incomplete","status":"pending"}'],
  ])("stops add and preserves unreadable %s (%s)", async (file, content) => {
    await write(file, content);
    await expect(command("add", registry, "format-date", "--yes")).rejects.toThrow(/Cannot read/);
    expect(await read(file)).toBe(content);
    await missing("src/formatDate.ts");
  });

  it("keeps local edits and the journal when rollback fails, then retries safely", async () => {
    await write("button.ts", "my edits");
    await journal({
      plannedFiles: ["button.ts"],
      plannedHashes: { "button.ts": computeHash("generated") },
    });
    const before = await read(JOURNAL_NAME);
    await expect(command("init", "--yes")).rejects.toThrow(/Recovery failed/);
    expect(await read("button.ts")).toBe("my edits");
    expect(await read(JOURNAL_NAME)).toBe(before);
    await missing("regpick.config.mjs");
    await write("button.ts", "generated");
    await command("update");
    await missing(JOURNAL_NAME);
    await missing("button.ts");
  });

  it.each(["directory", "outside", "symlink", "state"])(
    "refuses to delete a %s target",
    async (scenario) => {
      await write("keep.ts", "local");
      await writeFile(path.join(root, "keep.ts"), "outside");
      await write(LOCKFILE_NAME, '{"lockfileVersion":5,"components":{}}');
      let target: string;
      if (scenario === "symlink") {
        await symlink(root, project.file("linked"), "junction");
        target = "linked/keep.ts";
      } else if (scenario === "directory") {
        await mkdir(project.file("ui"));
        await write("ui/keep.ts", "local");
        target = "ui";
      } else {
        target = scenario === "outside" ? "../keep.ts" : LOCKFILE_NAME;
      }
      await journal({
        lockfileWasAbsent: false,
        plannedFiles: [target],
        plannedHashes: { [target]: computeHash("local") },
      });
      await expect(command("add", registry, "format-date", "--yes")).rejects.toThrow(
        /Recovery failed/,
      );
      expect(await read("keep.ts")).toBe("local");
      expect(await readFile(path.join(root, "keep.ts"), "utf8")).toBe("outside");
      if (scenario === "directory") expect(await read("ui/keep.ts")).toBe("local");
      expect(await read(LOCKFILE_NAME)).toContain("lockfileVersion");
      expect(await read(JOURNAL_NAME)).toContain("interrupted");
      await missing("src/formatDate.ts");
    },
  );

  it("keeps committed files and their lock records after a package manager failure", async () => {
    await write(
      "regpick.config.mjs",
      `export default {
      install: { packageManager: "local-test" },
      plugins: [{
        name: "local-test", type: "package-manager", apiVersion: 1, version: "1",
        detect: () => true,
        buildInstallCommands: () => [{ command: "node", args: ["failure.cjs", "private-argument"] }],
      }],
    }`,
    );
    await write("failure.cjs", "console.error('manager diagnostic'); process.exit(2)");
    await project.manifest({
      name: "button",
      dependencies: ["test-dependency"],
      files: [{ path: "button.ts", target: "button.ts", content: "generated" }],
    });
    const failed = await project.attempt("add", "registry.json", "button", "--yes");
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr).toContain("manager diagnostic");
    expect(failed.stderr).toContain("[InstallError] Failed to execute node (exit code 2)");
    expect(failed.stderr).toContain("Regpick saved the component files and regpick.lock.json");
    expect(failed.stderr).toContain(JOURNAL_NAME);
    expect(failed.stderr).toContain("regpick doctor");
    expect(failed.stderr).not.toMatch(/private-argument|failure\.cjs|SubprocessError|Cause:/);
    const committed = await read(LOCKFILE_NAME);
    expect(committed).toContain("button.ts");
    expect(JSON.parse(await read(JOURNAL_NAME))).toMatchObject({
      lastCompletedStep: "commit_lockfile",
      installDependencies: true,
    });
    const pending = await read(JOURNAL_NAME);
    await run("list", "registry.json");
    expect(await read(JOURNAL_NAME)).toBe(pending);
    const check = await project.attempt("doctor");
    expect(check.exitCode).toBe(1);
    expect(check.stdout + check.stderr).toContain("active write");
    expect(check.stdout + check.stderr).toContain("backups");
    expect(await read(JOURNAL_NAME)).toBe(pending);
    const result = await run("update", "--yes");
    expect(result.stdout + result.stderr).toMatch(/Dependency installation may be incomplete/);
    expect(await read("button.ts")).toBe("generated");
    expect(await read(LOCKFILE_NAME)).toBe(committed);
    await missing(JOURNAL_NAME);
  });
});
