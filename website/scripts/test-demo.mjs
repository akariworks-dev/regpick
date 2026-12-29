// Test the exact npm version documented by the site or a local candidate.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { testTrack } from "./test-track.mjs";

const exec = promisify(execFile);
const dist = fileURLToPath(new URL("../dist/", import.meta.url));

const { values, positionals } = parseArgs({
  options: { archive: { type: "string" } },
  allowPositionals: true,
});
const candidate = values.archive && resolve(values.archive);
const pin = await readFile(new URL("../src/data/release.ts", import.meta.url), "utf8");
const version = pin.match(/export const version = "(\d+\.\d+\.\d+)"/)?.[1];
assert.ok(version, "Expected an exact documented release version");

// Compare all project files, including the npm lockfile, manifest and hidden
// state. Installed dependencies live outside the reviewed application files.
async function projectFiles(cwd, dir = "") {
  const files = {};
  for (const entry of await readdir(join(cwd, dir), { withFileTypes: true })) {
    if (!dir && entry.name === "node_modules") continue;
    const name = join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(files, await projectFiles(cwd, name));
    else files[name] = await readFile(join(cwd, name));
  }
  return files;
}

async function testArchive(root) {
  const cwd = join(root, "consumer");
  await mkdir(cwd);
  await writeFile(
    join(cwd, "package.json"),
    JSON.stringify({
      name: "demo",
      private: true,
      dependencies: { react: "19.0.0" },
      devDependencies: { "@types/react": "19.0.0" },
    }),
  );
  const expected = candidate ? basename(candidate).slice("regpick-".length, -4) : version;
  let packages = ["regpick@" + version];
  if (candidate) {
    const { filename, target } = await import("../../native/distribution.mjs");
    const { checked } = await import("../../scripts/platform-registry.mjs");
    assert.equal(basename(candidate), filename("regpick", expected));
    packages = [candidate, join(dirname(candidate), filename(target.name, expected))];
    for (const archive of packages) await checked(archive);
  }
  await exec(
    process.execPath,
    [
      process.env.npm_execpath,
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      ...packages,
    ],
    { cwd, timeout: 120000 },
  );
  const cli = join(cwd, "node_modules/regpick/bin/regpick.js");
  const manifest = JSON.parse(
    await readFile(join(cwd, "node_modules/regpick/package.json"), "utf8"),
  );
  assert.equal(manifest.version, expected);
  const installed = (await exec(process.execPath, [cli, "--version"], { cwd })).stdout.trim();
  assert.equal(installed, expected);
  const run = async (...args) =>
    (
      await exec(
        process.execPath,
        [
          cli,
          ...args,
          ...(["remove", "registry", "config", "status", "demo"].includes(args[0])
            ? []
            : ["--offline"]),
        ],
        {
          cwd,
          timeout: 30000,
          env: { ...process.env, REGPICK_CACHE_DIR: join(root, "cache"), CI: "1", NO_COLOR: "1" },
        },
      )
    ).stdout;
  const download = (name) => copyFile(join(dist, name), join(cwd, "demo.json"));
  const button = join(cwd, "src/components/ui/button.tsx");
  const gettingStarted = new URL("../src/content/docs/getting-started.mdx", import.meta.url);
  const guide = (await readFile(gettingStarted, "utf8")).replaceAll("\r\n", "\n");
  assert.ok(guide.includes("npm install --save-dev --save-exact regpick@" + version + "\n"));
  function example(heading) {
    const section = guide.split("### " + heading + "\n")[1]?.split("\n##")[0];
    const snippet = section?.match(/```text\n([\s\S]*?)```/)?.[1];
    assert.ok(snippet?.includes("Compared with the verified original"), "Check " + heading);
    return snippet;
  }
  const initial = await projectFiles(cwd);
  const demo = await run("demo");
  assert.match(demo, /Local +changed line 4\n +Registry +changed line 6/);
  assert.match(demo, /Local +changed line 4\n +Registry +changed line 4/);
  assert.match(demo, /Overlap +local line 4 \| registry line 4\n +Also review +registry line 6/);
  assert.match(demo, /keep_modified[\s\S]+Demo cleaned up/);
  assert.deepEqual(await projectFiles(cwd), initial);
  console.log("Verified the offline demo and the unchanged project.");
  await download("demo.json");
  await run("registry", "add", "ui", "./demo.json", "--dry-run");
  assert.ok(!(await readdir(cwd)).includes("regpick.config.json"));
  await run("registry", "add", "ui", "./demo.json", "--yes");
  assert.match(await run("registry", "list"), /ui.*demo\.json/);
  assert.match(await run("list", "ui"), /button/);
  await run("config", "set", "install.overwritePolicy", "skip", "--yes");
  assert.match(await run("config", "get", "install.overwritePolicy"), /"skip"/);
  await run("config", "unset", "install.overwritePolicy", "--yes");
  await run("add", "ui", "button", "--save-base", "--yes");
  await run("registry", "remove", "ui", "--yes");
  console.log("Verified settings, alias preview, installation and alias removal.");
  const source = await readFile(button, "utf8");
  assert.match(source, /px-3 py-2/);
  assert.match(source, /minHeight: 40/);
  const removeAction = async () => {
    const plan = JSON.parse(await run("remove", "button", "--dry-run", "--json"));
    return plan.components[0].files[0].action;
  };
  assert.equal(await removeAction(), "delete");
  await rm(button);
  assert.equal(await removeAction(), "missing");
  const local = source.replace("px-3", "px-5");
  await writeFile(button, local);
  assert.equal(await removeAction(), "keep_modified");
  const check = () => run("update", "button", "--merge", "--check", "--json");
  assert.equal(JSON.parse(await check()).status, "up_to_date");
  const preview = async (archiveName, heading) => {
    await download(archiveName);
    const before = await projectFiles(cwd);
    const args = ["update", "button", "--merge", "--diff"];
    const text = await run(...args);
    const plan = JSON.parse(await run(...args, "--json"));
    assert.equal(plan.status, "updates_available");
    const file = plan.components[0].files.details[0];
    assert.ok(text.includes(example(heading)), "Update the documented output for " + archiveName);
    assert.ok(text.includes(file.diff), "The terminal and JSON must show the same patch");
    if (file.action === "conflict") assert.doesNotMatch(text, /Plan ID/);
    else assert.ok(text.includes("Plan ID " + plan.planId));
    await assert.rejects(check(), (error) => {
      assert.equal(error.code, 1);
      const pending = JSON.parse(error.stdout);
      assert.equal(pending.status, "updates_available");
      assert.equal(
        pending.components[0].files.details[0].action,
        plan.components[0].files.details[0].action,
      );
      return true;
    });
    assert.deepEqual(await projectFiles(cwd), before);
    assert.deepEqual(plan.packages, { dependencies: [], devDependencies: [] });
    assert.deepEqual(
      plan.components.map((c) => c.files.details.map((file) => file.path)),
      [["src/components/ui/button.tsx"]],
    );
    return { planId: plan.planId, ...file };
  };
  const heightPreview = () => preview("demo-height.json", "Keep your padding");
  const height = await heightPreview();
  assert.equal(height.action, "merge");
  assert.match(height.planId, /^[0-9a-f]{64}$/);
  assert.match(height.diff, /\+ +style=\{\{ minHeight: 44 \}\}/);
  const padding = await preview("demo-padding.json", "See a conflict");
  assert.equal(padding.action, "conflict");
  assert.equal(padding.mergeIssue, "overlap");
  assert.match(padding.diff, /- +className="px-5 py-2"/);
  assert.match(padding.diff, /\+ +className="px-4 py-2"/);
  const apply = (id) => run("update", "button", "--merge", "--expect-plan", id, "--yes");
  const blocked = await projectFiles(cwd);
  await assert.rejects(apply(height.planId), /no longer matches --expect-plan/);
  assert.deepEqual(await projectFiles(cwd), blocked);
  assert.match(padding.planId, /^[0-9a-f]{64}$/);
  await assert.rejects(apply(padding.planId), /overlapping edits/);
  assert.deepEqual(await projectFiles(cwd), blocked);
  const reviewed = await heightPreview();
  assert.deepEqual(reviewed, height);
  const before = await projectFiles(cwd);
  await apply(reviewed.planId);
  const lock = await readFile(join(cwd, "regpick.lock.json"));
  const upstream = source.replace("minHeight: 40", "minHeight: 44");
  assert.equal(
    JSON.parse(lock).components.button.files[0].hash,
    createHash("sha256").update(upstream).digest("hex"),
  );
  assert.deepEqual(await projectFiles(cwd), {
    ...before,
    "regpick.lock.json": lock,
    [join("src", "components", "ui", "button.tsx")]: Buffer.from(
      local.replace("minHeight: 40", "minHeight: 44"),
    ),
  });
  const status = JSON.parse(await run("status", "--json"));
  assert.equal(status.components[0].files[0].status, "modified");
  const report = await run("update", "button", "--check", "--json");
  const result = JSON.parse(report);
  assert.equal(result.status, "up_to_date");
  assert.equal(result.reason, "no_updates");
  console.log("Verified merge, conflict and repeat check with " + (candidate || version));
  await testCommandGuide(cli, cwd, report);
  await testManualResolution({ root, cwd, button, run, download, example });
  if (candidate || version !== "0.78.0") await testManager(join(cwd, "manager"));
  await testSharedToken(cli, join(cwd, "shared"));
  await testLocalMerge({ root, cli });
  await testOwnership({ root, cli });
  await testTrack({ cli, root, dist, version: installed, shadcn: positionals[0] });
}

// Exercise the choice behind "Keep local changes" through the installed
// Project API. The CI runner has no interactive terminal.
async function testManualResolution({ root, cwd, button, run, download, example }) {
  const registry = join(cwd, "demo.json");
  const catalog = JSON.parse(await readFile(registry, "utf8"));
  const file = catalog.items.find((item) => item.name === "button").files[0];
  file.content = file.content.replace("px-3", "px-4").replace("minHeight: 44", "minHeight: 48");
  await download("demo-both.json");
  assert.deepEqual(JSON.parse(await readFile(registry, "utf8")), catalog);
  const preview = async () => {
    const before = await projectFiles(cwd);
    const args = ["update", "button", "--merge", "--diff"];
    const text = await run(...args);
    const plan = JSON.parse(await run(...args, "--json"));
    const file = plan.components[0].files.details[0];
    assert.ok(text.includes(file.diff));
    if (file.action === "conflict") assert.doesNotMatch(text, /Plan ID/);
    else assert.ok(text.includes("Plan ID " + plan.planId));
    assert.deepEqual(await projectFiles(cwd), before);
    return { ...file, text };
  };
  const pending = await preview();
  assert.ok(pending.text.includes(example("Combine both versions by hand")));
  assert.equal(pending.mergeIssue, "overlap");
  assert.match(pending.diff, /\+ +style=\{\{ minHeight: 48 \}\}/);
  const edited = (await readFile(button, "utf8")).replace("minHeight: 44", "minHeight: 48");
  assert.match(edited, /px-5/);
  await writeFile(button, edited);
  const reviewed = await preview();
  assert.equal(reviewed.mergeIssue, "overlap");
  assert.match(reviewed.text, /Overlap +local line 6 \| registry line 6/);
  assert.doesNotMatch(reviewed.text, /Also review/);
  assert.match(reviewed.diff, /- +className="px-5 py-2"/);
  assert.match(reviewed.diff, /\+ +className="px-4 py-2"/);
  assert.doesNotMatch(reviewed.diff, /^[+-].*minHeight/m);
  const before = await projectFiles(cwd);
  const keepLocal = `
    import assert from "node:assert/strict";
    import { openProject } from "regpick";
    import { openWriter } from "regpick/write";
    const project = openProject({ offline: true });
    const request = { kind: "update", components: ["button"], merge: true };
    const draft = await project.plan(request, { diff: true });
    assert.equal(draft.status, "needs_decision");
    assert.equal(draft.questions.length, 1);
    const [question] = draft.questions;
    assert.equal(question.path, "src/components/ui/button.tsx");
    assert.equal(question.diff, JSON.parse(process.argv[1]));
    const plan = await project.resolve(draft, [{ id: question.id, choice: "local" }]);
    assert.equal(plan.status, "ready");
    assert.equal(plan.view.components[0].files.details[0].action, "preserve");
    const writer = openWriter({ offline: true });
    const receipt = await writer.apply(plan.ref, { project: true, packages: "deny" });
    assert.equal(receipt.status, "applied");
  `;
  await exec(
    process.execPath,
    ["--input-type=module", "--eval", keepLocal, JSON.stringify(reviewed.diff)],
    {
      cwd,
      env: { ...process.env, REGPICK_CACHE_DIR: join(root, "cache"), CI: "1" },
      timeout: 30000,
    },
  );
  const lock = await readFile(join(cwd, "regpick.lock.json"));
  assert.deepEqual(await projectFiles(cwd), { ...before, "regpick.lock.json": lock });
  assert.equal(
    JSON.parse(lock).components.button.files[0].hash,
    createHash("sha256").update(file.content).digest("hex"),
  );
  assert.equal(JSON.parse(await run("status", "--json")).components[0].files[0].status, "modified");
  assert.equal(JSON.parse(await run("update", "button", "--check", "--json")).status, "up_to_date");
  // A later merge needs the new registry original, distinct from the edited copy.
  file.content = file.content.replace("minHeight: 48", "minHeight: 52");
  await writeFile(registry, JSON.stringify(catalog));
  const next = await preview();
  assert.equal(next.action, "merge");
  assert.match(next.diff, /px-5 py-2/);
  assert.match(next.diff, /\+ +style=\{\{ minHeight: 52 \}\}/);
  console.log("Verified manual resolution, the saved original and a subsequent merge.");
}

async function testCommandGuide(cli, cwd, report) {
  const guide = await readFile(
    new URL("../src/content/docs/COMMANDS_STORIES.md", import.meta.url),
    "utf8",
  );
  const section = guide.split("## Command reference")[1].split("\n## ")[0];
  const names = [...section.matchAll(/^\| \[`([a-z]+)`\]/gm)].map((match) => match[1]);
  const { stdout } = await exec(process.execPath, [cli, "--help"], { cwd });
  // The start section uses full invocations, including the preview prefix.
  const commands = [...stdout.matchAll(/^  (?:regpick )?([a-z]+)\s+/gm)]
    .map((match) => match[1])
    .filter((name) => name !== "regpick");
  assert.ok(commands.includes("add") && commands.includes("preview"));
  assert.deepEqual(names.sort(), [...new Set(commands)].sort(), "Update the command reference");

  const reader = guide.split("## Read JSON in scripts")[1].split("\n## ")[0];
  const example = reader.match(/```js\r?\n([\s\S]*?)```/)?.[1];
  assert.ok(example?.includes("parseRegpickResult"), "Expected the result reader example");
  const parse = (input) => {
    const run = exec(process.execPath, ["--input-type=module", "--eval", example], { cwd });
    run.child.stdin.end(input);
    return run;
  };
  assert.equal((await parse(report)).stdout.trim(), "up_to_date 1");
  await assert.rejects(parse('{"schemaVersion":1,"schemaVersion":1}'), /invalid_json/);
  console.log("Verified the documented result reader on an update and duplicate JSON keys.");
}

async function testManager(cwd) {
  const guide = await readFile(
    new URL("../src/content/docs/CONFIGURATION_REFERENCE.md", import.meta.url),
    "utf8",
  );
  const section = guide.split("### Custom package managers")[1].split("\n### ")[0];
  const config = section.match(/```ts\r?\n([\s\S]*?)```/)?.[1];
  assert.ok(config, "Expected the custom manager example");
  await mkdir(cwd);
  await writeFile(join(cwd, "regpick.config.ts"), config);
  await writeFile(
    join(cwd, "registry.json"),
    JSON.stringify({
      items: [
        {
          name: "label",
          files: [{ path: "label.ts", content: "export const label = 1;" }],
          dependencies: ["clsx"],
          devDependencies: ["typescript"],
        },
      ],
    }),
  );
  // Load the installed API and plan both commands without installing anything.
  const { stdout } = await exec(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { openProject } from "regpick";
    const plan = await openProject({ cwd: process.cwd() }).plan({
      kind: "add", registry: "./registry.json", components: ["label"],
    });
    if (plan.status !== "ready") throw new Error(JSON.stringify(plan));
    console.log(JSON.stringify(plan.execution));
  `,
    ],
    { cwd },
  );
  assert.deepEqual(JSON.parse(stdout), {
    kind: "install",
    manager: "team-npm",
    commands: [
      { command: "npm", args: ["install", "--ignore-scripts", "clsx"] },
      { command: "npm", args: ["install", "--ignore-scripts", "-D", "typescript"] },
    ],
  });
  assert.deepEqual((await readdir(cwd)).sort(), ["registry.json", "regpick.config.ts"]);
  console.log("Verified the custom manager example without executing package commands.");
}

async function testSharedToken(cli, cwd) {
  const guide = await readFile(
    new URL("../src/content/docs/CONFIGURATION_REFERENCE.md", import.meta.url),
    "utf8",
  );
  const section = guide
    .split("### Resource definitions")[1]
    .split("### Plugin contract reference")[0];
  const config = section.match(/```ts\r?\n([\s\S]*?)```/)?.[1];
  const catalog = section.match(/```json\r?\n([\s\S]*?)```/)?.[1];
  assert.ok(config && catalog, "Expected the resource definition and shared token example");
  const write = (name, value) => writeFile(join(cwd, name), value);
  const read = (name) => readFile(join(cwd, name), "utf8");
  const run = (...args) =>
    exec(process.execPath, [cli, ...args], {
      cwd,
      timeout: 30000,
      env: { ...process.env, CI: "1", REGPICK_CACHE_DIR: join(cwd, "cache") },
    });
  const check = async (value) => {
    assert.equal(JSON.parse(await read("tokens.json")).theme.radius, value);
    const css = await read("theme.css");
    if (value === undefined) assert.doesNotMatch(css, /--radius/);
    else assert.match(css, new RegExp("--radius:\\s*" + value + "px"));
  };
  await mkdir(cwd);
  await write("regpick.config.mjs", config);
  await write("tokens.json", '{"theme": {}}');
  await write("theme.css", ":root {}");
  await write("registry.json", catalog);
  const selection = ["add", "./registry.json", "button", "card"];
  await run("validate", "./registry.json");
  await run("preview", ...selection, "--diff");
  await check(undefined);
  await run(...selection, "--yes");
  await check(8);
  const next = JSON.parse(catalog);
  for (const item of next.items) item.resources[0].value = 12;
  await write("registry.json", JSON.stringify(next));
  await assert.rejects(run("update", "button", "--diff"), /Conflicting/);
  await run("update", "button", "card", "--diff", "--explain");
  await check(8);
  await run("update", "button", "card", "--yes");
  await run("remove", "card", "--yes");
  await run("preview", "remove", "button");
  await check(12);
  await run("remove", "button", "--yes");
  await check(undefined);
  console.log("Verified the command index and shared CSS and JSON example.");
}

async function testOwnership({ root, cli }) {
  const guide = await readFile(
    new URL("../src/content/docs/production.md", import.meta.url),
    "utf8",
  );
  const section = guide.split("## Rehearse shared ownership")[1].split("\n## ")[0];
  const cwd = join(root, "migration");
  await mkdir(cwd);
  const read = (file) => readFile(join(cwd, file), "utf8");
  const docs = [...section.matchAll(/```json\r?\n([\s\S]*?)```/g)];
  const commands = [...section.matchAll(/^npx regpick (.+)$/gm)];
  assert.equal(docs.length, 2);
  assert.equal(commands.length, 5);
  await writeFile(join(cwd, "regpick.config.json"), docs[0][1]);
  await writeFile(join(cwd, "catalog.json"), docs[1][1]);
  const tokensPath = join(cwd, "tokens.json");
  const original = section.match(/containing `([^`]+)`/)[1];
  await writeFile(tokensPath, original);
  const state = () => Promise.all(["regpick.lock.json", "tokens.json", "src/label.ts"].map(read));
  const run = (args) =>
    exec(process.execPath, [cli, ...args.trim().split(/\s+/)], {
      cwd,
      timeout: 30000,
      env: { ...process.env, CI: "1", REGPICK_CACHE_DIR: join(root, "migration-cache") },
    });
  let saved;
  for (const [i, [, args]] of commands.entries()) {
    const before = i === 1 && (await state());
    await run(args);
    const after = await state();
    if (before) assert.deepEqual(after, before);
    const [lock, tokens, source] = after;
    if (i === 2) saved = tokens;
    const { lockfileVersion, components } = JSON.parse(lock);
    const owners = [[], [], ["button", "card"], ["card"], []][i];
    assert.equal(lockfileVersion, 5);
    assert.deepEqual(Object.keys(components).sort(), [...owners, "label"].sort());
    for (const name of owners)
      assert.equal(components[name].jsonProperties[0].pointer, "/theme/radius");
    assert.deepEqual(JSON.parse(tokens), {
      theme: { density: "compact", ...(owners.length && { radius: 8 }) },
    });
    assert.equal(source, "export const label = 'Item';\n");
  }
  // Repeat the guide's final three commands with the same value and
  // different ownership histories. Only the initial document changes.
  const [add, first, last] = commands.slice(-3).map(([, args]) => args);
  for (const managed of [true, false]) {
    await writeFile(tokensPath, managed ? original : saved);
    await run(add);
    assert.equal(await read("tokens.json"), saved);
    await writeFile(tokensPath, original);
    await run(first);
    const [remaining, edited] = await state();
    assert.equal(edited, original);
    const { components } = JSON.parse(remaining);
    assert.deepEqual(Object.keys(components).sort(), ["card", "label"]);
    assert.equal(components.card.jsonProperties[0].managed, managed);
    await writeFile(tokensPath, saved);
    await run(last);
    const [lock, tokens, source] = await state();
    assert.deepEqual(Object.keys(JSON.parse(lock).components), ["label"]);
    assert.equal(tokens, managed ? original : saved);
    assert.equal(source, "export const label = 'Item';\n");
  }
  console.log("Verified lockfile v5 and both histories of the restored JSON property.");
}

// Use the guide's own snippets so edits to the example are exercised too.
async function testLocalMerge({ root, cli }) {
  const guide = await readFile(new URL("../src/content/docs/HOW_TO.md", import.meta.url), "utf8");
  const section = guide.split("## Try a local update")[1].split("\n## ")[0];
  const manifest = section.match(/```json\r?\n([\s\S]*?)```/)?.[1];
  const source = section.match(/```ts\r?\n([\s\S]*?)```/)?.[1];
  assert.ok(manifest && source, "Expected the local registry and label example");
  const cwd = join(root, "local");
  const upstream = join(cwd, "catalog/label.ts");
  const target = join(cwd, "src/label.ts");
  const run = (...args) =>
    exec(process.execPath, [cli, ...args, "--offline"], {
      cwd,
      timeout: 30000,
      env: { ...process.env, CI: "1", REGPICK_CACHE_DIR: join(root, "local-cache") },
    });
  await mkdir(join(cwd, "catalog"), { recursive: true });
  await writeFile(join(cwd, "catalog/registry.json"), manifest);
  await writeFile(upstream, source);
  await run("validate", "./catalog");
  await run("add", "./catalog", "label", "--diff");
  assert.ok(!(await readdir(cwd)).includes("src"));
  await run("add", "./catalog", "label", "--save-base", "--yes");
  const local = source.replace('"Item"', '"Task"');
  const trim = (text) => text.replace("+ value;", "+ value.trim();");
  assert.notEqual(local, source);
  assert.notEqual(trim(source), source);
  await writeFile(target, local);
  await writeFile(upstream, trim(source));
  const update = ["update", "label", "--merge"];
  const { stdout } = await run(...update, "--diff", "--json");
  assert.equal(JSON.parse(stdout).components[0].files.details[0].action, "merge");
  assert.equal(await readFile(target, "utf8"), local);
  await run(...update, "--yes");
  assert.equal(await readFile(target, "utf8"), trim(local));
  await run("update", "label", "--check");
  console.log("Verified the local label merge from HOW_TO.md.");
}

const root = await mkdtemp(join(tmpdir(), "regpick-demo-"));
try {
  await testArchive(root);
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
