// A clean text merge and a successful compiler check can still break an app.
// All source is fixed here. Never load a component from the caller's project.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

assert(process.argv[2], "Pass the test dependency directory. See examples/pilot/README.md.");
const support = resolve(process.argv[2]);
const load = createRequire(join(support, "package.json"));
const { chromium } = load("playwright-core");
const { createElement } = load("react");
const { renderToStaticMarkup } = load("react-dom/server");
const bin = process.argv[3]
  ? resolve(process.argv[3])
  : fileURLToPath(new URL("../../bin/regpick.js", import.meta.url));

const original = `export function Button() {
  return (
    <button
      aria-label="Zapisz"
      type="button"
      style={{ minHeight: 40 }}
    >
      Zapisz
    </button>
  );
}
`;
const local = original.replace(
  "      Zapisz",
  '      <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16"><path d="M1 1h11l3 3v11H1zM4 2v4h6V2zM4 9v5h8V9z" fillRule="evenodd" /></svg>',
);
const withoutLabel = (source) => source.replace('      aria-label="Zapisz"\n', "");
const registry = withoutLabel(original);
const file = "src/button.tsx";
const root = mkdtempSync(join(tmpdir(), "regpick button "));
const cwd = join(root, "app");
const options = {
  cwd,
  encoding: "utf8",
  timeout: 30000,
  env: { ...process.env, CI: "1", REGPICK_CACHE_DIR: join(root, "cache") },
};
const cli = (...args) => execFileSync(process.execPath, [bin, ...args], options);
const tsc = [
  join(support, "node_modules/typescript/bin/tsc"),
  "--pretty",
  "false",
  "--locale",
  "en",
];
const write = (name, value) => writeFileSync(join(cwd, name), value);
const read = (name) => readFileSync(join(cwd, name), "utf8");
const publish = (content) =>
  write(
    "registry.json",
    JSON.stringify({
      items: [{ name: "button", files: [{ path: file, target: file, content }] }],
    }),
  );

async function exercise(browser) {
  const page = await browser.newPage({ offline: true });
  const session = await page.context().newCDPSession(page);
  const compiled = pathToFileURL(join(cwd, "dist/button.js"));
  async function check(stage, name) {
    execFileSync(process.execPath, tsc, options);
    // Load the newly compiled file even after a previous version was imported.
    const { Button } = await import(compiled.href + "?" + stage);
    await page.setContent(renderToStaticMarkup(createElement(Button)));
    assert.equal(await page.getByRole("button").count(), 1);
    const save = page.getByRole("button", { name: "Zapisz", exact: true });
    assert.equal(await save.count(), name ? 1 : 0, stage);
    const { nodes } = await session.send("Accessibility.getFullAXTree");
    const buttons = nodes.filter((node) => !node.ignored && node.role?.value === "button");
    assert.deepEqual(
      buttons.map((node) => node.name?.value),
      [name],
      stage,
    );
    console.log(`PASS ${stage} compiles. Chromium button name = ${JSON.stringify(name)}.`);
  }

  write(file, original);
  publish(original);
  cli("track", "registry.json", "button", "--portable", "--offline", "--yes");
  await check("original", "Zapisz");
  write(file, registry);
  await check("registry", "Zapisz");
  write(file, local);
  await check("local", "Zapisz");

  publish(registry);
  const update = ["update", "button", "--merge", "--offline"];
  const lock = read("regpick.lock.json");
  const preview = JSON.parse(cli(...update, "--typecheck", "--diff", "--json"));
  assert.equal(preview.components[0].files.details[0].action, "merge");
  assert.equal(preview.typecheck.status, "passed");
  assert.match(preview.planId, /^[0-9a-f]{64}$/);
  assert.equal(read(file), local);
  assert.equal(read("regpick.lock.json"), lock);
  cli(...update, "--expect-plan", preview.planId, "--yes");
  assert.equal(read(file), withoutLabel(local));
  await check("merged", "");

  // Restore an accessible name, keeping the application's icon.
  write(file, local);
  await check("repaired", "Zapisz");
  const broken = local.replace("minHeight: 40", "minHeight: false");
  write(file, broken);
  const updated = read("regpick.lock.json");
  const current = JSON.parse(cli(...update, "--typecheck", "--json"));
  assert.equal(current.status, "up_to_date");
  assert.deepEqual(current.typecheck, { status: "no_changes" });
  assert.equal(current.planId, undefined);
  assert.equal(read("regpick.lock.json"), updated);
  assert.equal(read(file), broken);
  const result = spawnSync(process.execPath, [...tsc, "--noEmit"], options);
  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stderr + result.stdout);
  assert.match(result.stdout, /button\.tsx\(\d+,\d+\): error TS2322:.*false/);
  console.log("PASS no_changes skipped compilation. The project's tsc caught minHeight: false.");
}

try {
  symlinkSync(join(support, "node_modules"), join(root, "node_modules"), "junction");
  mkdirSync(join(cwd, "src"), { recursive: true });
  write("package.json", JSON.stringify({ private: true, type: "module" }));
  write("regpick.config.json", "{}");
  write(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        target: "es2022",
        module: "nodenext",
        jsx: "react-jsx",
        strict: true,
        skipLibCheck: true,
        rootDir: "src",
        outDir: "dist",
      },
      include: ["src"],
    }),
  );
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    console.log("Chromium " + browser.version() + ", TypeScript " + load("typescript").version);
    await exercise(browser);
  } finally {
    await browser.close();
  }
} finally {
  rmSync(root, { force: true, recursive: true, maxRetries: 3 });
}
