// An isolated registry tests npm's *own* optional dependency resolution.
// Serve the actual reviewed tarballs, never inject a binary into a consumer.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { execa } from "execa";
import { filename, target } from "../native/distribution.mjs";
import { targets } from "../src/platform.ts";

export async function checked(file) {
  const bytes = await readFile(file);
  const digest = createHash("sha256").update(bytes).digest("hex");
  assert.equal((await readFile(file + ".sha256", "utf8")).trim(), digest + "  " + basename(file));
  return bytes;
}

async function unpack(file, name, version) {
  // GNU tar treats the drive letter of an absolute Windows path as
  // a remote host. Only pass a local basename on every platform.
  const { stdout } = await execa("tar", ["-xOzf", basename(file), "package/package.json"], {
    cwd: dirname(file),
  });
  const pkg = JSON.parse(stdout);
  assert.equal(pkg.name, name);
  if (version) assert.equal(pkg.version, version);
  return pkg;
}

// An install can succeed even when a missing platform makes the resulting
// lockfile unusable. Exercise both settings against the same nested install.
async function reinstall(cwd, env, pkg) {
  const lock = join(cwd, "package-lock.json");
  const original = await readFile(lock);
  const { packages } = JSON.parse(original);
  assert.equal(packages["node_modules/regpick"].version, pkg.version);
  for (const name of Object.keys(pkg.optionalDependencies)) {
    const platform = packages["node_modules/regpick/node_modules/" + name];
    assert.equal(platform?.version, pkg.version, name);
    assert.match(platform.integrity, /^sha512-/);
  }
  const ci = (flag) => execa("npm", ["ci", "--install-strategy=nested", flag], { cwd, env });
  await ci("--omit=optional");
  const bin = join(cwd, "node_modules/regpick/bin/regpick.js");
  const missing = await execa(process.execPath, [bin, "status", "--json"], {
    cwd,
    env,
    reject: false,
  });
  assert.equal(missing.exitCode, 1);
  assert.match(JSON.parse(missing.stdout).error.message, /optional dependencies/);
  await ci("--include=optional");
  assert.deepEqual(await readFile(lock), original);
  console.log("Verified npm ci without and with the native dependency using the same lock.");
}

export async function withRegistry(temp, archive, version, run) {
  const entries = new Map();
  const tarballs = new Map();
  async function add(name, file, shipped) {
    const bytes = shipped ? await checked(file) : await readFile(file);
    const pkg = await unpack(file, name, shipped ? version : undefined);
    const path = "/artifacts/" + basename(file);
    const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
    tarballs.set(path, bytes);
    entries.set("/" + name, { pkg, path, integrity });
    return pkg;
  }

  const pkg = await add("regpick", archive, true);
  const dir = dirname(archive);
  const files = new Set(await readdir(dir));
  // Individual platform jobs have only their own engine. After aggregation
  // serve the other reviewed tarballs too, so npm can lock every target.
  for (const { name } of targets) {
    const file = filename(name, version);
    if (name === target.name || (pkg.optionalDependencies?.[name] && files.has(file)))
      await add(name, join(dir, file), true);
  }
  const complete = Object.keys(pkg.optionalDependencies).every((name) => entries.has("/" + name));
  // Serve the real installed runtime dependencies without requiring a
  // public registry, a populated npm cache or install scripts.
  for (const name of ["jiti", "semver"]) {
    const { stdout } = await execa("npm", [
      "pack",
      "--ignore-scripts",
      "--json",
      "--pack-destination",
      temp,
      resolve("node_modules", name),
    ]);
    await add(name, join(temp, JSON.parse(stdout)[0].filename), false);
  }
  const server = createServer((req, res) => {
    const url = decodeURIComponent(new URL(req.url, registry).pathname);
    if (tarballs.has(url)) {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      return res.end(tarballs.get(url));
    }
    const entry = entries.get(url);
    res.setHeader("content-type", "application/json");
    if (!entry || req.method !== "GET") {
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "Not found" }));
    }
    const { pkg, path, integrity } = entry;
    const dist = { tarball: registry + path, integrity };
    res.end(
      JSON.stringify({
        name: pkg.name,
        "dist-tags": { latest: pkg.version },
        versions: { [pkg.version]: { ...pkg, dist } },
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const registry = "http://127.0.0.1:" + server.address().port;
  const env = {
    npm_config_registry: registry,
    npm_config_cache: join(temp, "install-cache"),
    npm_config_ignore_scripts: "true",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_fetch_retries: "0",
    npm_config_yes: "true",
  };
  try {
    await run(env);
    const cwd = join(temp, "standalone");
    const prefix = join(temp, "prefix");
    await mkdir(cwd);
    const options = { cwd, env };
    // A package can be linked, hoisted or nested. In particular the
    // platform package must not need a reverse dependency on regpick.
    const nested = join(temp, "nested");
    await mkdir(nested);
    await execa("npm", ["install", "--install-strategy=nested", "regpick"], { cwd: nested, env });
    if (complete) await reinstall(nested, env, pkg);
    await readFile(join(nested, "node_modules/regpick/node_modules", target.name, "package.json"));
    const smoke = await execa(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'import {openProject} from "regpick";console.log(JSON.stringify(await openProject().status()))',
      ],
      { cwd: nested, env },
    );
    assert.equal(JSON.parse(smoke.stdout).status, "ok");
    const npx = await execa("npx", ["regpick", "--version"], options);
    assert.equal(npx.stdout, version);
    await execa("npm", ["install", "--global", "--prefix", prefix, "regpick"], options);
    const global =
      process.platform === "win32" ? join(prefix, "regpick.cmd") : join(prefix, "bin/regpick");
    assert.equal((await execa(global, ["--version"], options)).stdout, version);
    console.log("Verified npx regpick and npm install -g regpick with scripts disabled.");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}
