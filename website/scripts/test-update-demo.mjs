// Optional browser check. Use the same isolated install as the React button test.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { worker: { type: "boolean" } },
});
assert.equal(positionals.length, 1, "Usage: node scripts/test-update-demo.mjs TOOLS [--worker]");
const tools = resolve(positionals[0]);
const load = createRequire(join(tools, "package.json"));
const { chromium } = load("playwright-core");
const version = load("regpick/package.json").version;
const pin = readFileSync(new URL("../src/data/release.ts", import.meta.url), "utf8");
assert.equal(version, pin.match(/export const version = "(\d+\.\d+\.\d+)"/)?.[1]);
const dist = fileURLToPath(
  new URL(values.worker ? "../worker-dist/" : "../dist/", import.meta.url),
);
const base = values.worker ? "/regpick/" : "/";
const origin = "https://regpick.test";
const demo = join(dist, base);

// The three variants share one installation and the same verified original.
// A manual edit accepts the incoming height while leaving the padding conflict.
function previews() {
  const temp = mkdtempSync(join(tmpdir(), "regpick-web-"));
  const button = join(temp, "src/components/ui/button.tsx");
  const bin = join(tools, "node_modules/regpick/bin/regpick.js");
  const env = {
    ...process.env,
    CI: "1",
    REGPICK_CACHE_DIR: join(temp, "cache"),
    npm_config_offline: "true",
  };
  const cli = (...args) =>
    execFileSync(process.execPath, [bin, ...args, "--offline"], {
      cwd: temp,
      env,
      timeout: 30000,
      encoding: "utf8",
    });
  const catalog = (name) => copyFileSync(join(demo, name), join(temp, "demo.json"));
  const cases = [];
  try {
    writeFileSync(
      join(temp, "package.json"),
      JSON.stringify({
        private: true,
        dependencies: { react: "19.0.0" },
        devDependencies: { "@types/react": "19.0.0" },
      }),
    );
    catalog("demo.json");
    cli("add", "./demo.json", "button", "--save-base", "--yes");
    const baseline = readFileSync(button, "utf8");
    const lock = join(temp, "regpick.lock.json");
    const before = readFileSync(lock);
    for (const size of [2, 8, 5]) {
      for (const [mode, edited] of [
        ["height", false],
        ["padding", false],
        ["both", false],
        ["both", true],
      ]) {
        const local = baseline
          .replace("px-3", "px-" + size)
          .replace("minHeight: 40", "minHeight: " + (edited ? 48 : 40));
        writeFileSync(button, local);
        catalog("demo-" + mode + ".json");
        const report = JSON.parse(cli("update", "button", "--merge", "--diff", "--json"));
        const files = report.components.flatMap((component) => component.files.details);
        assert.deepEqual(
          files.map((file) => file.path),
          ["src/components/ui/button.tsx"],
        );
        const [file] = files;
        assert.equal(file.action, mode === "height" ? "merge" : "conflict");
        assert.equal(readFileSync(button, "utf8"), local);
        assert.deepEqual(readFileSync(lock), before);
        const patch = file.diff.split("\n");
        const start = patch.findIndex((row) => row.startsWith("@@ "));
        assert(start >= 0);
        const delta = patch
          .slice(start + 1)
          .filter((row) => /^[+-]/.test(row))
          .map((row) => row[0] + row.slice(1).trim());
        cases.push({ size, mode, edited, delta, conflict: file.action === "conflict" });
      }
    }
    return cases;
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function decisions(page, size, edited) {
  const panel = page.locator("#panel-resolve");
  const follow = async (link, id) => {
    await link.press("Enter");
    await page.locator("#panel-" + id).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement.id), "title-" + id);
  };
  await follow(page.locator("regpick-update .resolve-link"), "resolve");
  for (const i of [0, 1, 2, 0]) {
    await panel.locator('input[value="' + i + '"]').check();
    const active = panel.locator(".outcome:visible");
    const padding = i === 1 ? 4 : size;
    const height = i === 1 || edited ? 48 : 40;
    assert.equal(await active.locator(".padding").textContent(), String(padding));
    assert.equal(await active.locator(".height").textContent(), String(height));
    const dimensions = await active
      .locator(".sample")
      .evaluate((el) => [
        getComputedStyle(el).paddingInlineStart,
        el.getBoundingClientRect().height,
      ]);
    assert.deepEqual(dimensions, [padding * 4 + "px", height]);
    assert.equal(await panel.locator(".skipped-height").isVisible(), i === 0 && !edited);
  }
  if (edited) {
    await page.locator('nav a[aria-controls="panel-update-demo"]').click();
    await page.locator("#panel-update-demo").waitFor();
  } else await follow(panel.locator(".skipped-height a"), "update-demo");
}

async function compare(browser, cases, width) {
  const page = await browser.newPage({
    viewport: { width, height: 900 },
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  try {
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (
        url.origin !== origin ||
        !url.pathname.startsWith(base) ||
        url.pathname.startsWith("/_vercel/")
      )
        return route.abort();
      const path = resolve(
        dist,
        "." + decodeURIComponent(url.pathname) + (url.pathname.endsWith("/") ? "index.html" : ""),
      );
      assert(path.startsWith(resolve(demo) + sep));
      return route.fulfill({ path });
    });
    page.setDefaultTimeout(10000);
    await page.goto(origin + base + "#update-demo");
    await page.waitForFunction(() => Boolean(customElements.get("regpick-update")));
    await page.evaluate(() => document.fonts.ready);
    const update = page.locator("regpick-update");
    const manual = update.locator('input[name="local-height"]');
    for (const { size, mode, edited, delta, conflict } of cases) {
      await update.locator('input[name="local-padding"][value="' + size + '"]').check();
      await update.locator('input[name="upstream"][value="' + mode + '"]').check();
      assert.equal(await manual.isVisible(), mode === "both");
      if (edited) await manual.press("Space");
      assert.equal(await manual.isChecked(), edited);
      const sample = await update
        .locator(".sample")
        .evaluate((el) => [
          getComputedStyle(el).paddingInlineStart,
          el.getBoundingClientRect().height,
        ]);
      assert.deepEqual(sample, [size * 4 + "px", edited ? 48 : conflict ? 40 : 44]);
      assert.equal(
        await update.locator(".badge").innerText(),
        conflict ? "Conflict" : "Merge available",
      );
      const lines = await update
        .locator(".line.add, .line.drop")
        .evaluateAll((rows) => rows.map((row) => row.textContent.replace("−", "-")));
      assert.deepEqual(lines, delta);
      const numbers = await update
        .locator(".line:visible")
        .evaluateAll((rows) => rows.map((row) => Number(row.dataset.line)));
      const extra = mode === "both" && !edited;
      assert.deepEqual(numbers, conflict ? [6, 6, 7, 8, ...(extra ? [8] : [])] : [6, 7, 8, 8]);
      assert.equal(
        (await update.locator(".decision").innerText()).includes("Also review line 8"),
        extra,
      );
      assert.equal(await update.locator(".resolve-link").isVisible(), conflict);
      const section = mode === "both" ? "combine-both-versions-by-hand" : "review-updates";
      assert.equal(
        await update.locator(".guide").getAttribute("href"),
        base + "getting-started/#" + section,
      );
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      if (mode === "both") await decisions(page, size, edited);
    }
    assert.deepEqual(errors, []);
    console.log(
      "Verified",
      cases.length,
      "CLI comparisons and keyboard decisions at",
      width,
      "px.",
    );
  } finally {
    await page.close();
  }
}

const cases = previews();
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  for (const width of [1366, 390, 320]) await compare(browser, cases, width);
} finally {
  await browser.close();
}
