// An experiment on a fixed fixture only. Never open a user's checkout or
// turn a successful text merge into permission to edit an application.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const bin = process.argv[2]
  ? resolve(process.argv[2])
  : fileURLToPath(new URL("../../bin/regpick.js", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "regpick undo "));
const env = { ...process.env, CI: "1", REGPICK_CACHE_DIR: join(root, "cache") };
// A Git hook can supply the caller's work tree, index and object database.
for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
env.GIT_CONFIG_NOSYSTEM = "1";
env.GIT_CONFIG_GLOBAL = join(root, "empty.gitconfig");
const options = (cwd) => ({ cwd, env, encoding: "utf8", timeout: 30000 });
const git = (cwd, ...args) => execFileSync("git", args, options(cwd));
function init(cwd) {
  mkdirSync(cwd);
  git(cwd, "init", "-q");
  git(cwd, "config", "core.autocrlf", "false");
  git(cwd, "config", "user.name", "Regpick pilot");
  git(cwd, "config", "user.email", "pilot@example.invalid");
}
function commit(cwd, message) {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", message);
  return git(cwd, "rev-parse", "HEAD").trim();
}

const file = "button.tsx";
const original = `export function Button() {
  return (
    <button
      data-slot="button"
      className="px-3 py-2"
      type="button"
      data-tone="primary"
      style={{ minHeight: 40 }}
    >
      Save
    </button>
  );
}
`;
const taller = (source) => source.replace("minHeight: 40", "minHeight: 44");
const hash = (source) => createHash("sha256").update(source).digest("hex");

// Ordinary revert needs an isolated agent commit. Use a second repository
// so even Git's conflict markers cannot touch the working project.
function compareRevert(cwd, before, after, current, expected) {
  init(cwd);
  const target = join(cwd, file);
  writeFileSync(target, before);
  commit(cwd, "Before the agent edit");
  writeFileSync(target, after);
  const agent = commit(cwd, "Only the agent edit");
  writeFileSync(target, current);
  commit(cwd, "Human edit and registry update");
  const result = spawnSync("git", ["revert", "--no-commit", agent], options(cwd));
  assert.ifError(result.error);
  assert.equal(result.status, expected === null ? 1 : 0, result.stderr);
  if (expected === null)
    assert.equal(git(cwd, "diff", "--name-only", "--diff-filter=U").trim(), file);
  else assert.equal(readFileSync(target, "utf8"), expected);
}

function exercise(name) {
  const overlap = name === "overlap";
  const blocked = name !== "independent";
  // Keep the registry height and the agent's tone adjacent in one case.
  const base =
    name === "adjacent"
      ? original
      : original.replace(
          '      type="button"\n      data-tone="primary"',
          '      data-tone="primary"\n      type="button"',
        );
  const cwd = join(root, name);
  init(cwd);
  const write = (name, value) => writeFileSync(join(cwd, name), value);
  const read = (name) => readFileSync(join(cwd, name), "utf8");
  const cli = (...args) => execFileSync(process.execPath, [bin, ...args], options(cwd));
  const publish = (content) =>
    write(
      "registry.json",
      JSON.stringify({
        items: [{ name: "button", files: [{ path: file, target: file, content }] }],
      }),
    );
  const snapshot = () =>
    Object.fromEntries(
      readdirSync(cwd, { recursive: true, withFileTypes: true })
        .filter(
          (entry) => entry.isFile() && relative(cwd, entry.parentPath).split(sep)[0] !== ".git",
        )
        .map((entry) => {
          const path = join(entry.parentPath, entry.name);
          return [relative(cwd, path), readFileSync(path)];
        }),
    );
  write("regpick.config.json", "{}");
  write(file, base);
  publish(base);
  cli("track", "registry.json", "button", "--portable", "--offline", "--yes");
  assert.equal(read(join(".regpick", "bases", hash(base))), base);
  commit(cwd, "Track the verified button");

  // Both staged and unstaged edits predate the agent. Neither is in HEAD.
  write(file, base.replace('data-slot="button"', 'data-slot="save"'));
  git(cwd, "add", "--", file);
  const index = git(cwd, "ls-files", "--stage", "-z");
  write(file, read(file).replace("px-3", "px-5"));
  write("notes.txt", "Untracked work\n");
  const beforePath = join(root, name + ".before");
  const afterPath = join(root, name + ".after");
  const before = read(file);
  writeFileSync(beforePath, before);
  write(file, before.replace("primary", "accent"));
  const after = read(file);
  writeFileSync(afterPath, after);

  const human = overlap ? after.replace("accent", "danger") : after.replace("Save", "Save draft");
  write(file, human);
  publish(taller(base));
  const update = ["update", "button", "--merge", "--offline"];
  const unapproved = snapshot();
  const plan = JSON.parse(cli(...update, "--diff", "--json"));
  assert.deepEqual(snapshot(), unapproved);
  assert.deepEqual(
    plan.components.map((c) => c.files.details.map((d) => [d.path, d.action])),
    [[[file, "merge"]]],
  );
  assert.match(plan.planId, /^[0-9a-f]{64}$/);
  assert.deepEqual(plan.packages, { dependencies: [], devDependencies: [] });
  cli(...update, "--expect-plan", plan.planId, "--yes");
  const current = read(file);
  assert.equal(current, taller(human));
  const lock = read("regpick.lock.json");
  const revision = hash(taller(base));
  assert.equal(JSON.parse(lock).components.button.files[0].hash, revision);
  assert.deepEqual(snapshot(), {
    ...unapproved,
    [file]: Buffer.from(current),
    "regpick.lock.json": Buffer.from(lock),
    [join(".regpick", "bases", revision)]: Buffer.from(taller(base)),
  });
  assert.equal(git(cwd, "ls-files", "--stage", "-z"), index);

  // The agent's AFTER image is the common ancestor for the inverse.
  // -p keeps both a clean proposal and conflict markers off disk.
  const protectedFiles = snapshot();
  const inverse = spawnSync(
    "git",
    [
      "merge-file",
      "-p",
      "--diff3",
      "-L",
      "current",
      "-L",
      "after",
      "-L",
      "before",
      file,
      afterPath,
      beforePath,
    ],
    options(cwd),
  );
  assert.ifError(inverse.error);
  assert.equal(inverse.status, blocked ? 1 : 0, inverse.stderr + inverse.stdout);
  assert.deepEqual(snapshot(), protectedFiles);
  const expected = blocked ? null : taller(before.replace("Save", "Save draft"));
  compareRevert(join(root, name + "-revert"), before, after, current, expected);
  // A whole-file restore of the old checkpoint would lose later work.
  assert.doesNotMatch(before, /minHeight: 44|Save draft|danger/);
  if (blocked) {
    assert.match(inverse.stdout, /<<<<<<< current[\s\S]*>>>>>>> before/);
    assert.match(inverse.stdout, overlap ? /danger/ : /minHeight: 44/);
    assert.deepEqual(snapshot(), protectedFiles);
    const edits = overlap ? "Overlapping" : "Adjacent";
    console.log(
      `PASS ${edits} edits need a decision. Revert conflicts too. No working files changed.`,
    );
  } else {
    assert.equal(inverse.stdout, expected);
    // Explicit acceptance of the known fixture result, only in this throwaway copy.
    write(file, inverse.stdout);
    assert.deepEqual(snapshot(), { ...protectedFiles, [file]: Buffer.from(expected) });
    console.log(
      "PASS Inverse matches revert and keeps staged work, padding, human label and height.",
    );
  }
  assert.equal(git(cwd, "ls-files", "--stage", "-z"), index);
  assert.equal(read("notes.txt"), "Untracked work\n");
  assert.equal(JSON.parse(cli(...update, "--check", "--json")).status, "up_to_date");
  assert.equal(JSON.parse(cli("status", "--json")).components[0].files[0].status, "modified");
}

try {
  writeFileSync(env.GIT_CONFIG_GLOBAL, "");
  for (const name of ["independent", "overlap", "adjacent"]) exercise(name);
} finally {
  rmSync(root, { force: true, recursive: true, maxRetries: 3 });
}
