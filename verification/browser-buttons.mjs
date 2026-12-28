// Optional application test. See website/DEVELOPMENT.md for the isolated tools install.
// Only the two pinned source files per project are compiled. Never load project scripts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    fetch: { type: "boolean" },
    sources: { type: "string" },
    history: { type: "boolean" },
    output: { type: "string" },
  },
});
assert(
  positionals.length === 1 && Boolean(values.fetch) !== Boolean(values.sources),
  "Usage: node browser-buttons.mjs TOOLS (--fetch | --sources GIT_DIRECTORY) [--history] [--output FILE]",
);
const tools = resolve(positionals[0]);
const load = createRequire(join(tools, "package.json"));
const { build } = load("esbuild");
const { chromium } = load("playwright-core");
const { compile } = load("tailwindcss");
const version = load("regpick/package.json").version;

const fixtures = [
  {
    project: "satnaing/shadcn-admin",
    ref: "62734d4c33633f6a81a507d5f64ce6e704d61ef9",
    prefix: "src/",
    spacing: 4,
    height: 36,
    button: "97ed8ef5651a6e264ded042b024b5be39673ba2ff222017fbcf845cf3ed37226",
    utils: "cc244af40baa5fe88abff3f80b424a7aa654b3137a7db612a8fe94861b61e04e",
    previous: {
      ref: "284aad767baf71e32540c9eafa91ad127bdfb2f3",
      button: "997bb27fff0fedff37453b4fbbd938da27c2671f591b632a0cfe774bd15d96fc",
      site: "Overlap local line 23 | registry lines 24–27",
    },
  },
  {
    project: "Kiranism/next-shadcn-dashboard-starter",
    ref: "52ff8c144d8c169be7f9f1d242bd0caec0d05b2f",
    prefix: "src/",
    spacing: 2.5,
    height: 32,
    button: "879c9358423d24d2badb90c09e9ac33de72b785beaea1e2e6b1d768dc55b4369",
    utils: "df461508a4fdc22379f002ab33cc90b34d6ac0b1ddce6a723388b958b836dbc4",
    previous: {
      ref: "5fa205a0eaefce66d7b7a3c064e70ac11b1c97cd",
      button: "678afc76a862e9e9fa431e64cc0af2a3b2132520291a95c9990cd2c401663c0f",
      site: "Overlap local line 23 | registry lines 23–33",
    },
  },
  {
    project: "jnsahaj/tweakcn",
    ref: "a3b47b37cba97dd637de517aab52c45ec0f83456",
    prefix: "",
    spacing: 4,
    height: 36,
    button: "44db5ff107d5c0b08ab6889a0dbb1a58274951a34dfc020e1e0d43dd00026bd7",
    utils: "0639124ddf9d3026802fe13ae2861b02c4ea7b8bf26b628a46ef4e67f157d6ed",
    previous: {
      ref: "c797cc7bc4dd5ed7ff720f1307d0f816710c5b6f",
      button: "2b3783d80fa6fc016229ca1c911c842bed0e9ade2a51b43fa5993e1a565b5f1d",
      site: "Adjacent edits local line 24 | registry lines 26–27",
    },
  },
];
const hash = (data) => createHash("sha256").update(data).digest("hex");
const binary = join(tools, "node_modules/regpick/bin/regpick.js");
const tsc = join(tools, "node_modules/typescript/bin/tsc");
const target = "src/components/ui/button.tsx";
const read = (file) => readFileSync(file, "utf8");
const env = {
  ...process.env,
  NO_COLOR: "1",
  CI: "1",
  GIT_NO_LAZY_FETCH: "1",
  npm_config_offline: "true",
};
for (const key of Object.keys(env))
  if (
    (key.startsWith("GIT_") && key !== "GIT_NO_LAZY_FETCH") ||
    key.startsWith("REGPICK_") ||
    key === "FORCE_COLOR"
  )
    delete env[key];
const run = (cwd, cmd, args, expected = 0, extra = {}) => {
  const r = spawnSync(cmd, args, {
    cwd,
    env: { ...env, ...extra },
    encoding: "utf8",
    timeout: 60000,
  });
  if (r.error) throw r.error;
  assert.equal(r.status, expected, [args.join(" "), r.stderr, r.stdout].join("\n"));
  return r;
};
async function source(fixture, name, digest) {
  const path = fixture.prefix + name;
  let bytes;
  if (values.fetch) {
    const url =
      "https://raw.githubusercontent.com/" + fixture.project + "/" + fixture.ref + "/" + path;
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(30000) });
    assert(response.ok, url + " returned " + response.status);
    bytes = new Uint8Array(await response.arrayBuffer());
  } else {
    const cwd = resolve(values.sources, fixture.project.split("/")[1]);
    bytes = run(cwd, "git", ["cat-file", "blob", fixture.ref + ":" + path]).stdout;
  }
  assert.equal(
    hash(bytes),
    digest,
    "Unexpected source revision for " + fixture.project + " " + path,
  );
  return Buffer.from(bytes).toString("utf8");
}

// Use each project's own utilities with a minimal shared Tailwind spacing scale.
const css = (await compile("@theme { --spacing: 0.25rem; } @tailwind utilities;")).build([
  "inline-flex",
  "items-center",
  "justify-center",
  "h-8",
  "h-9",
  "px-2.5",
  "px-4",
  "px-5",
  "px-7",
  "py-2",
]);
const entry = `import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "./components/ui/button";

function Screen() {
  const [count, setCount] = useState(0);
  return (
    <main>
      <Button type="button" onClick={() => setCount(n=>n+1)}>Zapisz</Button>
      <Button type="button" disabled onClick={() => setCount(999)}>Zablokowany</Button>
      <output>{count}</output>
    </main>
  );
}
createRoot(document.getElementById("app")!).render(<Screen />);
`;

async function render(browser, cwd, stage, padding, height) {
  run(cwd, process.execPath, [tsc, "--noEmit", "--pretty", "false"]);
  const app = await build({
    absWorkingDir: cwd,
    entryPoints: ["src/screen.tsx"],
    bundle: true,
    format: "iife",
    write: false,
    jsx: "automatic",
    target: "es2022",
    platform: "browser",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const page = await browser.newPage({ offline: true, serviceWorkers: "block" });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  try {
    await page.setContent(
      '<!doctype html><html lang="pl"><head><meta charset="utf-8"><style>html{font-size:16px}*{box-sizing:border-box}' +
        css +
        '</style></head><body><div id="app"></div></body></html>',
    );
    await page.addScriptTag({ content: app.outputFiles[0].text });
    const save = page.getByRole("button", { name: "Zapisz", exact: true });
    const disabled = page.getByRole("button", { name: "Zablokowany", exact: true });
    await save.waitFor({ state: "visible" });
    assert.equal(await save.count(), 1);
    assert(await save.isEnabled());
    assert(await disabled.isDisabled());
    const layout = await save.evaluate((el) => [
      Number.parseFloat(getComputedStyle(el).paddingInlineStart),
      Number.parseFloat(getComputedStyle(el).paddingInlineEnd),
      el.getBoundingClientRect().height,
    ]);
    assert.deepEqual(layout, [padding, padding, height], stage);
    const ax = await page.context().newCDPSession(page);
    const tree = await ax.send("Accessibility.getFullAXTree");
    const names = tree.nodes
      .filter((n) => !n.ignored && n.role?.value === "button")
      .map((n) => n.name?.value);
    assert.deepEqual(names, ["Zapisz", "Zablokowany"]);
    const count = async (n) =>
      page.waitForFunction(
        (value) => document.querySelector("output")?.textContent === String(value),
        n,
      );
    await count(0);
    await page.keyboard.press("Tab");
    assert(await save.evaluate((el) => document.activeElement === el));
    await page.keyboard.press("Enter");
    await count(1);
    await page.keyboard.press("Space");
    await count(2);
    await save.click();
    await count(3);
    await disabled.evaluate((el) => el.click());
    assert.equal(await page.locator("output").textContent(), "3");
    assert.deepEqual(errors, []);
    console.log(
      "PASS",
      stage,
      "padding",
      padding,
      "height",
      height,
      "names, Tab, Enter, Space, click, disabled",
    );
    return { stage, padding, height, names, activations: 3, disabledActivations: 0 };
  } finally {
    await page.close();
  }
}
// Use the public API behind "Keep local changes". The decision concerns the
// entire file and must match the comparison after the manual edit.
async function keepReviewed(cwd, diff) {
  const { openProject } = load("regpick");
  const { openWriter } = load("regpick/write");
  const options = { cwd, offline: true };
  const project = openProject(options);
  const request = { kind: "update", components: ["button"], merge: true };
  const draft = await project.plan(request, { diff: true });
  assert.equal(draft.status, "needs_decision");
  assert.equal(draft.questions.length, 1);
  const [question] = draft.questions;
  assert.equal(question.path, target);
  assert.equal(question.diff, diff);
  const plan = await project.resolve(draft, [{ id: question.id, choice: "local" }]);
  assert.equal(plan.status, "ready");
  assert.equal(plan.view.components[0].files.details[0].action, "preserve");
  const receipt = await openWriter(options).apply(plan.ref, { project: true, packages: "deny" });
  assert.equal(receipt.status, "applied");
}

async function exercise(browser, fixture) {
  const original = await source(fixture, "components/ui/button.tsx", fixture.button);
  const utils = await source(fixture, "lib/utils.ts", fixture.utils);
  // The earlier revision is merge input only. It can import other files
  // which are outside the two pinned modules used by the browser host.
  const initial = values.history
    ? await source(
        { ...fixture, ref: fixture.previous.ref },
        "components/ui/button.tsx",
        fixture.previous.button,
      )
    : original;
  const sourcePadding = "px-" + fixture.spacing;
  const wider = (text, width) => text.replace(sourcePadding, "px-" + width);
  const taller = (text) => text.replace(/data-slot=(["'])button\1/, "$& style={{ minHeight: 44 }}");
  const local = wider(original, 5);
  const incoming = taller(original);
  const merged = taller(local);
  assert.notEqual(local, original);
  assert.notEqual(incoming, original);
  const line = (source, part) => source.split("\n").findIndex((t) => t.includes(part)) + 1;
  const localLine = line(original, sourcePadding),
    incomingLine = line(original, "data-slot=");
  const temp = mkdtempSync(join(tmpdir(), "regpick-browser-"));
  const cwd = join(temp, "app");
  const write = (file, value) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), typeof value === "string" ? value : JSON.stringify(value));
  };
  const snapshot = () =>
    Object.fromEntries(
      readdirSync(cwd, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => {
          const abs = join(entry.parentPath, entry.name);
          return [relative(cwd, abs).split(sep).join("/"), hash(readFileSync(abs))];
        }),
    );
  const cli = (args, code = 0) =>
    run(cwd, process.execPath, [binary, ...args], code, { REGPICK_CACHE_DIR: join(temp, "cache") });
  const report = (args, code = 0) => JSON.parse(cli([...args, "--json"], code).stdout);
  const publish = (content) =>
    write("r/button.json", {
      name: "button",
      type: "registry:ui",
      files: [{ path: "ui/button.tsx", type: "registry:ui", content }],
    });
  const update = ["update", "button", "--merge", "--offline"];
  const approved = (id) => [...update, "--expect-plan", id, "--yes"];
  const get = (path) => read(join(cwd, path));
  const check = (phase, padding, height) => render(browser, cwd, phase, padding, height);
  const stages = [];
  console.log("Testing", fixture.project, fixture.ref);
  try {
    symlinkSync(join(tools, "node_modules"), join(temp, "node_modules"), "junction");
    write("package.json", { name: "button-check", private: true, type: "module" });
    write("regpick.config.json", {});
    write("components.json", {
      rsc: true,
      tsx: true,
      aliases: { components: "@/components", ui: "@/components/ui", utils: "@/lib/utils" },
      registries: { "@pilot": "r/{name}.json" },
    });
    write("tsconfig.json", {
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        jsx: "react-jsx",
        strict: true,
        skipLibCheck: true,
        noEmit: true,
        types: ["react", "react-dom"],
        paths: { "@/*": ["./src/*"] },
      },
      include: ["src"],
    });
    write(target, initial);
    write("src/lib/utils.ts", utils);
    write("src/screen.tsx", entry);
    publish(initial);
    assert.equal(cli(["--version"]).stdout.trim(), version);
    cli(["track", "@pilot/button", "--portable", "--offline", "--yes"]);
    if (values.history) {
      const customized = initial.replace(" px-4 ", " px-5 ");
      assert.notEqual(customized, initial);
      write(target, customized);
      publish(original);
      const pending = snapshot();
      const plan = report([...update, "--diff"]);
      assert.match(plan.planId, /^[a-f0-9]{64}$/);
      assert.equal(plan.components.length, 1);
      assert.equal(plan.components[0].files.details.length, 1);
      const [file] = plan.components[0].files.details;
      assert.equal(file.path, target);
      assert.equal(file.action, "conflict");
      assert.equal(file.mergeIssue, "overlap");
      const comparison = cli([...update, "--diff"]).stdout;
      assert(file.diff && comparison.includes(file.diff));
      assert(comparison.replace(/ +/g, " ").includes(fixture.previous.site), comparison);
      assert.match(comparison, /Also review +registry/);
      assert.doesNotMatch(comparison, /Plan ID |Proposed merge/);
      assert.deepEqual(snapshot(), pending);
      const blocked = cli(approved(plan.planId), 1);
      assert.match(blocked.stdout + blocked.stderr, /overlapping edits/);
      assert.deepEqual(snapshot(), pending);

      // Take the new implementation, then restore only our default padding.
      write(target, local);
      const edited = snapshot();
      const reviewed = report([...update, "--diff"]).components[0].files.details[0];
      assert.equal(reviewed.action, "conflict");
      const changes = reviewed.diff
        .split("\n")
        .slice(3)
        .filter((line) => /^[+-]/.test(line));
      assert.equal(changes.length, 2);
      assert.equal(changes[0], "-" + local.split("\n")[localLine - 1]);
      assert.equal(changes[1], "+" + original.split("\n")[localLine - 1]);
      assert.deepEqual(snapshot(), edited);
      await keepReviewed(cwd, reviewed.diff);
      const lock = get("regpick.lock.json");
      assert.equal(Object.values(JSON.parse(lock).components)[0].files[0].hash, hash(original));
      assert.deepEqual(snapshot(), {
        ...edited,
        "regpick.lock.json": hash(lock),
        [".regpick/bases/" + hash(original)]: hash(original),
      });
      assert.equal(report([...update, "--check"]).status, "up_to_date");
      assert.equal(report(["status"]).components[0].files[0].status, "modified");
      console.log("PASS historical update", fixture.previous.site, "and whole-file decision");
      stages.push(await check("reviewed", 20, fixture.height));
    } else {
      stages.push(await check("original", fixture.spacing * 4, fixture.height));
      write(target, local);
      stages.push(await check("local", 20, fixture.height));
    }
    publish(incoming);
    const before = snapshot();
    const preview = report([...update, "--typecheck", "--diff"]);
    const files = preview.components.flatMap((component) => component.files.details);
    assert.deepEqual(
      files.map((f) => [f.path, f.action]),
      [[target, "merge"]],
    );
    assert.equal(preview.typecheck.status, "passed");
    assert.deepEqual(preview.packages, { dependencies: [], devDependencies: [] });
    assert.match(preview.planId, /^[a-f0-9]{64}$/);
    const text = cli([...update, "--diff"]).stdout;
    assert(files[0].diff && text.includes(files[0].diff));
    assert(text.includes("Proposed merge"));
    assert(text.includes("Local      changed line " + localLine));
    assert(text.includes("Registry   changed line " + incomingLine));
    assert(text.includes("Plan ID " + preview.planId));
    assert.deepEqual(snapshot(), before);
    write(target, local + "\n");
    const changed = snapshot();
    const stale = cli(approved(preview.planId), 1);
    assert.match(stale.stderr + stale.stdout, /no longer matches/);
    assert.deepEqual(snapshot(), changed);
    write(target, local);
    assert.deepEqual(snapshot(), before);
    cli(approved(preview.planId));
    const lock = JSON.parse(get("regpick.lock.json"));
    assert.equal(Object.values(lock.components)[0].files[0].hash, hash(incoming));
    assert.equal(get(target), merged);
    const done = snapshot();
    assert.deepEqual(done, {
      ...before,
      [target]: hash(merged),
      "regpick.lock.json": hash(get("regpick.lock.json")),
      [".regpick/bases/" + hash(incoming)]: hash(incoming),
    });
    assert.equal(report([...update, "--check"]).status, "up_to_date");
    assert.equal(report(["status"]).components[0].files[0].status, "modified");
    assert.deepEqual(snapshot(), done);
    stages.push(await check("merged", 20, 44));
    publish(wider(incoming, 7));
    const pending = snapshot();
    const conflict = report([...update, "--diff"]);
    const [blocked] = conflict.components[0].files.details;
    assert.equal(blocked.action, "conflict");
    assert.equal(blocked.mergeIssue, "overlap");
    assert.match(conflict.planId, /^[a-f0-9]{64}$/);
    const comparison = cli([...update, "--diff"]).stdout;
    assert(blocked.diff && comparison.includes(blocked.diff));
    assert(comparison.includes("Comparison only"));
    assert(comparison.includes("Local      changed line " + localLine));
    assert(comparison.includes("Registry   changed line " + localLine));
    assert(!comparison.includes("Plan ID "));
    const block = cli(approved(conflict.planId), 1);
    assert.match(block.stdout + block.stderr, /overlapping edits/);
    assert.deepEqual(snapshot(), pending);
    stages.push(await check("blocked", 20, 44));
    cli(["remove", "@pilot/button", "--yes"]);
    assert.equal(get(target), merged);
    assert.equal(get("src/lib/utils.ts"), utils);
    assert.equal(get("src/screen.tsx"), entry);
    console.log(
      "PASS stale approval, write scope, portable originals, repeat check, overlap and removal",
    );
    return {
      project: fixture.project,
      commit: fixture.ref,
      ...(values.history && { previous: fixture.previous, decision: "keep manually edited file" }),
      localLine,
      incomingLine,
      stages,
      changedFiles: Object.keys(done)
        .filter((file) => done[file] !== before[file])
        .sort(),
      staleRejected: true,
      conflictRejected: true,
      editedFilePreserved: true,
    };
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
console.log("Testing Regpick", version, "with Chromium", browser.version());
try {
  const results = [];
  for (const fixture of fixtures) results.push(await exercise(browser, fixture));
  const info = {
    node: process.version,
    platform: process.platform,
    regpick: version,
    chromium: browser.version(),
    typescript: load("typescript/package.json").version,
    react: load("react/package.json").version,
    tailwind: load("tailwindcss/package.json").version,
    results,
  };
  console.log("PASS", results.length, "isolated applications");
  if (values.output)
    writeFileSync(resolve(values.output), JSON.stringify(info, null, 2) + "\n", { flag: "wx" });
} finally {
  await browser.close();
}
