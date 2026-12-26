import { Effect } from "effect";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { computeHash } from "@/core/hash.js";
import { JOURNAL_NAME, LOCKFILE_NAME } from "@/domain/models/state.js";
import type { NewTransaction } from "../journal/port.js";
import { JournalService } from "../journal/service.js";
import { LockfileReader, LockfileReaderLive } from "../lockfile/reader.js";
import { LockfileWriterService } from "../lockfile/service.js";

const reader = Effect.runSync(
  Effect.service(LockfileReader).pipe(Effect.provide(LockfileReaderLive)),
);

describe("installation state files", () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(path.join(tmpdir(), "regpick-state-"));
    return () => rm(cwd, { force: true, recursive: true });
  });

  it.each([
    '{"lockfileVersion":5,"components":{},"components":{}}',
    String.raw`{"lockfileVersion":5,"components":{"card":{},"c\u0061rd":{}}}`,
    '{"lockfileVersion":5,"components":{},"extra":[{"hash":"one","hash":"two"}]}',
  ])("rejects repeated properties before schema decoding in %s", async (raw) => {
    for (const name of [LOCKFILE_NAME, JOURNAL_NAME]) {
      const file = path.join(cwd, name);
      await writeFile(file, raw);
      const result =
        name === LOCKFILE_NAME
          ? Effect.runPromise(reader.read(cwd))
          : Effect.runPromise(JournalService.read(cwd));
      await expect(result).rejects.toThrow(/Duplicate JSON property/);
      expect(await readFile(file, "utf8")).toBe(raw);
    }
  });

  it("rejects invalid UTF-8 even in optional metadata", async () => {
    const file = path.join(cwd, LOCKFILE_NAME);
    const bytes = Buffer.concat([
      Buffer.from('{"lockfileVersion":5,"components":{},"note":"'),
      Buffer.from([255]),
      Buffer.from('"}'),
    ]);
    await writeFile(file, bytes);
    await expect(Effect.runPromise(reader.read(cwd))).rejects.toThrow(/Cannot read/);
    expect(await readFile(file)).toEqual(bytes);
  });

  it("rejects malformed state before publishing any lockfile", async () => {
    const invalid = {
      components: { broken: { name: "broken", installedAt: "now", files: [{ path: "" }] } },
    };
    await expect(
      Effect.runPromise(LockfileWriterService.write(cwd, invalid, null)),
    ).rejects.toThrow(/Invalid proposed lockfile/);
    expect(await readdir(cwd)).toEqual([]);
  });

  it.each([
    { name: "   " },
    { source: "" },
    { source: "  " },
    { registryDependencies: ["card", ""] },
    { registryDependencies: ["  "] },
    ...["", "a".repeat(63), "A".repeat(64), "z".repeat(64), "b".repeat(65)].map((hash) => ({
      files: [{ path: "card.ts", hash }],
    })),
  ])("rejects malformed v5 evidence without changing state: %j", async (invalid) => {
    const file = path.join(cwd, LOCKFILE_NAME);
    const components = { card: { name: "card", installedAt: "now", files: [], ...invalid } };
    const raw = JSON.stringify({ lockfileVersion: 5, components });
    await expect(
      Effect.runPromise(LockfileWriterService.write(cwd, { components }, null)),
    ).rejects.toThrow(/Invalid proposed lockfile/);
    expect(await readdir(cwd)).toEqual([]);
    await writeFile(file, raw);
    await expect(Effect.runPromise(reader.read(cwd))).rejects.toThrow(/Cannot read/);
    expect(await readFile(file, "utf8")).toBe(raw);
    const journal = JSON.stringify({
      id: "interrupted",
      command: "update",
      status: "pending",
      currentStep: "transaction",
      lastCompletedStep: "commit_files",
      backups: [],
      plannedFiles: [],
      plannedHashes: {},
      lockfileBackup: JSON.parse(raw),
      lockfileWasAbsent: false,
      lockfileBeforeHash: computeHash(raw),
      lockfileAfterHash: computeHash("after"),
      lockfilePath: file,
      hasExternalFiles: false,
      installDependencies: false,
    });
    const marker = path.join(cwd, JOURNAL_NAME);
    await writeFile(marker, journal);
    await expect(Effect.runPromise(JournalService.read(cwd))).rejects.toThrow(/Cannot read/);
    expect(await readFile(marker, "utf8")).toBe(journal);
  });

  it("only starts empty when no state exists", async () => {
    expect(await Effect.runPromise(JournalService.read(cwd))).toBeNull();
    expect(await Effect.runPromise(reader.read(cwd))).toEqual({
      value: null,
      hash: null,
    });
    await expect(
      Effect.runPromise(JournalService.clear(cwd, { id: "unused", hash: "missing" })),
    ).rejects.toThrow(/Failed to clear/);
    expect(await readdir(cwd)).toEqual([]);
  });

  it("round-trips v5 files without dropping custom component metadata", async () => {
    const file = path.join(cwd, LOCKFILE_NAME);
    const components = {
      button: {
        name: "button",
        installedAt: "2025-01-02",
        files: [{ path: "button.ts" }],
        custom: "retained",
      },
    };
    const raw = JSON.stringify({ lockfileVersion: 5, components });
    await writeFile(file, raw);
    const { value: current, hash } = await Effect.runPromise(reader.read(cwd));
    expect(hash).toEqual(computeHash(raw));
    if (!current) throw new Error("Missing state");
    expect(current).toEqual({ lockfileVersion: 5, components });
    await Effect.runPromise(LockfileWriterService.write(cwd, current, hash));
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ ...current, lockfileVersion: 5 });
    expect(await readdir(cwd)).toEqual([LOCKFILE_NAME]);
  });

  it("updates a project reached via a directory link without following a state file link", async () => {
    const root = path.join(cwd, "project");
    const alias = path.join(cwd, "link");
    await mkdir(root);
    await symlink(root, alias, "junction");
    const state = { lockfileVersion: 5, components: {} } as const;
    await Effect.runPromise(LockfileWriterService.write(alias, state, null));
    const { hash } = await Effect.runPromise(reader.read(alias));
    await Effect.runPromise(LockfileWriterService.write(alias, { ...state, edit: "saved" }, hash));
    const file = path.join(root, LOCKFILE_NAME);
    const saved = await readFile(file, "utf8");
    expect(JSON.parse(saved).edit).toBe("saved");
    await symlink(file, path.join(cwd, LOCKFILE_NAME));
    await expect(
      Effect.runPromise(LockfileWriterService.write(cwd, state, computeHash(saved))),
    ).rejects.toThrow(/Failed to write/);
    expect(await readFile(file, "utf8")).toBe(saved);
  });

  it("checks known fields even when a lockfile has extensions", async () => {
    const file = path.join(cwd, LOCKFILE_NAME);
    const invalid = JSON.stringify({
      lockfileVersion: 5,
      custom: "retained",
      components: {
        button: {
          name: "button",
          installedAt: "2025-01-02",
          files: [{ path: "button.ts", hash: 123, extension: true }],
        },
      },
    });
    await writeFile(file, invalid);
    await expect(Effect.runPromise(reader.read(cwd))).rejects.toThrow(/Cannot read/);
    expect(await readFile(file, "utf8")).toBe(invalid);
  });

  it("only removes a first lockfile if its bytes still match after restoring the project files", async () => {
    const file = path.join(cwd, LOCKFILE_NAME);
    const planned = JSON.stringify({ lockfileVersion: 5, components: {} });
    const checksum = computeHash(planned);
    const rollback = LockfileWriterService.removeCreated(cwd, checksum, "installation");
    const editorSave = planned + "\n";
    await writeFile(file, editorSave);
    await expect(Effect.runPromise(rollback)).rejects.toThrow(/lockfile changed/);
    expect(await readFile(file, "utf8")).toBe(editorSave);
    await writeFile(file, planned);
    await Effect.runPromise(rollback);
    await Effect.runPromise(rollback);
    expect(await readdir(cwd)).toEqual([]);
  });

  it("rejects a first-install rollback marker on an existing installation", async () => {
    const file = path.join(cwd, JOURNAL_NAME);
    const base = {
      id: "interrupted",
      command: "add",
      status: "pending",
      currentStep: "transaction",
      backups: [],
      plannedHashes: {},
      hasExternalFiles: false,
      installDependencies: false,
      lastCompletedStep: "commit_files",
      plannedFiles: [],
      lockfilePath: path.join(cwd, LOCKFILE_NAME),
      lockfileWasAbsent: true,
      lockfileAfterHash: computeHash("planned"),
    };
    await writeFile(file, JSON.stringify(base));
    expect((await Effect.runPromise(JournalService.read(cwd)))?.entry).toEqual(base);
    for (const change of [
      { command: "update" },
      { lockfileBeforeHash: computeHash("unexpected") },
      { plannedHashes: { "extra.ts": computeHash("extra") } },
      {
        plannedFiles: ["a.ts", "a.ts"],
        plannedHashes: { "a.ts": computeHash("a"), "b.ts": computeHash("b") },
      },
      { lastCompletedStep: "reconcile_deps" },
      { installDependencies: undefined },
      { backups: undefined },
      { hasExternalFiles: undefined },
      { lockfileWasAbsent: false },
      { lockfileWasAbsent: undefined },
      { lockfileAfterHash: undefined },
      {
        lockfileBackup: {
          lockfileVersion: 5,
          components: { old: { name: "old", installedAt: "before", files: [] } },
        },
      },
    ]) {
      await writeFile(file, JSON.stringify({ ...base, ...change }));
      await expect(Effect.runPromise(JournalService.read(cwd))).rejects.toThrow(/Cannot read/);
    }
  });

  it("checks deletion evidence against the original component before recovery", async () => {
    const file = path.join(cwd, JOURNAL_NAME);
    const before = computeHash("original");
    const backup = { path: "a.ts", before, after: null, mode: 0o644 };
    const component = { name: "a", installedAt: "then", files: [{ path: "./a.ts", hash: before }] };
    const lockfileBackup = { lockfileVersion: 5, components: { a: component } };
    const entry = {
      id: "interrupted",
      command: "remove",
      status: "pending",
      currentStep: "transaction",
      lastCompletedStep: "commit_files",
      backups: [backup],
      plannedHashes: {},
      plannedFiles: [],
      hasExternalFiles: false,
      installDependencies: false,
      lockfileWasAbsent: false,
      lockfileBackup,
      lockfileBeforeHash: computeHash(JSON.stringify(lockfileBackup)),
      lockfileAfterHash: computeHash("next"),
      lockfilePath: path.join(cwd, LOCKFILE_NAME),
      extension: { retained: true },
    };
    await writeFile(file, JSON.stringify(entry));
    expect((await Effect.runPromise(JournalService.read(cwd)))?.entry).toEqual(entry);
    for (const change of [
      { backups: [{ ...backup, path: "unknown.ts" }] },
      { backups: [{ ...backup, before: computeHash("modified") }] },
      { backups: [backup, { ...backup, path: "./a.ts" }] },
      {
        lockfileBackup: {
          ...lockfileBackup,
          components: { a: { ...component, skippedPaths: ["a.ts"] } },
        },
      },
      {
        lockfileBackup: {
          ...lockfileBackup,
          components: { a: component, b: { ...component, name: "b" } },
        },
      },
      {
        lockfileBackup: {
          ...lockfileBackup,
          components: { a: { ...component, files: [{ path: "a.ts" }] } },
        },
      },
      { hasExternalFiles: true },
      { lockfileBackup: undefined },
      { lockfileBeforeHash: undefined },
    ]) {
      const bytes = JSON.stringify({ ...entry, ...change });
      await writeFile(file, bytes);
      await expect(Effect.runPromise(JournalService.read(cwd))).rejects.toThrow(/Cannot read/);
      expect(await readFile(file, "utf8")).toBe(bytes);
    }
  });

  it("refuses to publish a target as both new and backed up", async () => {
    const after = computeHash("new");
    const target = path.join(cwd, "a.ts");
    const write = JournalService.write(
      {
        id: "overlap",
        command: "add",
        status: "pending",
        currentStep: "transaction",
        lastCompletedStep: "write_journal",
        plannedFiles: [target],
        plannedHashes: { [target]: after },
        backups: [{ path: "./a.ts", before: computeHash("old"), after }],
        hasExternalFiles: false,
        installDependencies: false,
        lockfileWasAbsent: true,
        lockfileAfterHash: computeHash("after"),
        lockfilePath: path.join(cwd, LOCKFILE_NAME),
      },
      cwd,
    );
    await expect(Effect.runPromise(write)).rejects.toThrow(/Invalid recovery journal/);
    expect(await readdir(cwd)).toEqual([]);
  });

  it("keeps the existing journal if updating a different operation", async () => {
    const entry: NewTransaction = {
      id: "original",
      command: "add",
      status: "pending",
      currentStep: "transaction",
      lastCompletedStep: "write_journal",
      plannedHashes: {},
      backups: [],
      hasExternalFiles: false,
      installDependencies: false,
      lockfileWasAbsent: true,
      lockfileAfterHash: computeHash("after"),
      plannedFiles: [],
      lockfilePath: path.join(cwd, LOCKFILE_NAME),
    };
    await expect(
      Effect.runPromise(JournalService.write({ ...entry, plannedFiles: ["unhashed"] }, cwd)),
    ).rejects.toThrow(/Invalid recovery journal/);
    expect(await readdir(cwd)).toEqual([]);
    for (const lockfilePath of [
      path.join(cwd, "other.json"),
      path.join(path.dirname(cwd), LOCKFILE_NAME),
    ]) {
      await expect(
        Effect.runPromise(JournalService.write({ ...entry, lockfilePath }, cwd)),
      ).rejects.toThrow(/different project/);
      expect(await readdir(cwd)).toEqual([]);
    }
    const revision = await Effect.runPromise(JournalService.write(entry, cwd));
    await expect(
      Effect.runPromise(JournalService.updateStep(revision, "commit_lockfile", cwd)),
    ).rejects.toThrow(/Invalid journal transition/);
    await expect(
      Effect.runPromise(JournalService.write({ ...entry, id: "other" }, cwd)),
    ).rejects.toThrow(/Failed to write/);
    await expect(
      Effect.runPromise(JournalService.clear(cwd, { ...revision, id: "other" })),
    ).rejects.toThrow(/Failed to clear/);
    await expect(
      Effect.runPromise(
        JournalService.updateStep({ ...revision, id: "other" }, "commit_files", cwd),
      ),
    ).rejects.toThrow(/Journal ID mismatch/);
    expect(await Effect.runPromise(JournalService.read(cwd))).toEqual({ entry, revision });
    const bytes = await readFile(path.join(cwd, JOURNAL_NAME), "utf8");
    await Effect.runPromise(JournalService.verify(revision, cwd));
    await writeFile(path.join(cwd, JOURNAL_NAME), bytes + "\n");
    await expect(Effect.runPromise(JournalService.verify(revision, cwd))).rejects.toThrow(
      /Journal changed/,
    );
    await expect(
      Effect.runPromise(JournalService.updateStep(revision, "commit_files", cwd)),
    ).rejects.toThrow(/Journal changed/);
    await expect(Effect.runPromise(JournalService.clear(cwd, revision))).rejects.toThrow(
      /Failed to clear/,
    );
    expect(await readFile(path.join(cwd, JOURNAL_NAME), "utf8")).toBe(bytes + "\n");
  });

  it.each(["commit", "rollback"] as const)(
    "checks %s revisions for same-size edits, missing state and links",
    async (phase) => {
      const journal = path.join(cwd, JOURNAL_NAME);
      const lock = path.join(cwd, LOCKFILE_NAME);
      const bytes = '{"id":"one"}';
      const expected = computeHash(bytes);
      const absent = JournalService.verifyFileRevision(expected, null, cwd, phase);
      const present = JournalService.verifyFileRevision(expected, expected, cwd, phase);
      await writeFile(journal, bytes);
      await Effect.runPromise(absent);
      await expect(Effect.runPromise(present)).rejects.toThrow(/lockfile changed/);
      await writeFile(lock, bytes);
      await Effect.runPromise(present);
      await expect(Effect.runPromise(absent)).rejects.toThrow(/lockfile changed/);
      await writeFile(lock, '{"id":"two"}');
      await expect(Effect.runPromise(present)).rejects.toThrow(/lockfile changed/);
      await writeFile(lock, bytes);
      await writeFile(journal, '{"id":"two"}');
      await expect(Effect.runPromise(present)).rejects.toThrow(/Journal changed/);
      await rm(journal);
      await expect(Effect.runPromise(present)).rejects.toThrow(/Journal changed/);
      await symlink(lock, journal);
      await expect(Effect.runPromise(present)).rejects.toThrow(/regular file/);
    },
  );

  it("rechecks a replaced file with the same size and modification time during a commit", async () => {
    const journal = path.join(cwd, JOURNAL_NAME);
    const other = path.join(cwd, "replacement");
    const bytes = '{"id":"one"}';
    await writeFile(journal, bytes);
    await writeFile(other, '{"id":"two"}');
    for (const file of [journal, other]) await utimes(file, 100, 100);
    const verify = JournalService.verifyFileRevision(computeHash(bytes), null, cwd, "commit");
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2000);
    try {
      await Effect.runPromise(verify);
      await Effect.runPromise(verify);
      await rename(other, journal);
      await expect(Effect.runPromise(verify)).rejects.toThrow(/Journal changed/);
    } finally {
      clock.mockRestore();
    }
  });

  it("cleans up failed replacements and reports failed journal removal", async () => {
    await mkdir(path.join(cwd, LOCKFILE_NAME));
    await expect(
      Effect.runPromise(
        LockfileWriterService.write(cwd, { lockfileVersion: 5, components: {} }, null),
      ),
    ).rejects.toThrow(/Failed to write/);
    expect(await readdir(cwd)).toEqual([LOCKFILE_NAME]);
    await mkdir(path.join(cwd, JOURNAL_NAME));
    await expect(
      Effect.runPromise(JournalService.clear(cwd, { id: "unused", hash: "missing" })),
    ).rejects.toThrow(/Failed to clear/);
    await expect(Effect.runPromise(JournalService.read(cwd))).rejects.toThrow(/Cannot read/);
  });
});
