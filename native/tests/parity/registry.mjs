import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { bin, native, project, fixtureServer } from "./project.mjs";

test("list resolves registry aliases, inline metadata and nested references", (t) => {
  const { cwd, write, compare, run } = project(t);
  mkdirSync(join(cwd, "lib"));
  write("regpick.config.json", { registry: { sources: { lib: "./lib" } } });
  write("lib/row.json", {
    name: "table-row",
    version: "0.2.0",
    type: "registry:component",
    files: [],
  });
  write(
    "lib/registry.json",
    "\ufeff" +
      JSON.stringify({
        items: [{ name: "row", href: "row.json" }, { title: "title", files: [] }, { files: [] }],
      }),
  );
  compare("list");
  compare("list", "lib");
  compare("list", "./lib/registry.json");
  assert.equal(run(native, "list", "lib").status, 0);
  write("lib/registry.json", [{ name: "row" }, { name: "row" }]);
  compare("list", "lib");
  compare("list", "nonexistent");
  compare("list", "a", "b");
  write("lib/registry.json", [{ name: "row", href: "registry.json" }]);
  compare("list", "lib");
});

test("HTTP validators, offline cache and clean work across runtimes", async (t) => {
  const { cwd, compare, run } = project(t);
  const hits = [];
  const server = createServer((req, res) => {
    hits.push([req.url, req.headers["if-none-match"]]);
    res.setHeader("cache-control", req.url === "/private" ? "no-store" : "max-age=0");
    res.setHeader("etag", '"v1"');
    if (req.headers["if-none-match"] === '"v1"') {
      res.writeHead(304).end();
      return;
    }
    res.end(JSON.stringify([{ name: "network", type: "registry:file", files: [] }]));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port;
  const fetch = async (program, path) => {
    const { stdout } = await promisify(execFile)(
      program,
      [...(program === native ? [] : [bin]), "list", url + path, "--cache", "--json"],
      { cwd, env: { ...process.env, REGPICK_CACHE_DIR: join(cwd, "..", "cache") } },
    );
    assert.equal(JSON.parse(stdout).components[0].name, "network");
  };
  await fetch(native, "/rust");
  compare("list", url + "/rust", "--offline");
  await fetch(process.execPath, "/node");
  compare("list", url + "/node", "--offline");
  await fetch(native, "/node");
  await fetch(process.execPath, "/rust");
  assert.deepEqual(hits, [
    ["/rust", undefined],
    ["/node", undefined],
    ["/node", '"v1"'],
    ["/rust", '"v1"'],
  ]);
  compare("cache", "list");
  await fetch(native, "/private");
  compare("list", url + "/private", "--offline");
  assert.equal(run(native, "cache", "clean", "--yes", "--http-only").status, 0);
  compare("cache", "list");
  compare("list", url + "/rust", "--offline");
  assert.equal(hits.length, 5);
});

test("HTTP bodies and concurrent plugin callbacks share an eight-request bound and preserve order", async (t) => {
  const { write, cwd } = project(t);
  const names = Array.from({ length: 19 }, (_, i) => "entry" + i);
  const items = names.map((name) => ({
    name,
    files: [{ path: name + ".ts", target: name + ".ts" }],
  }));
  const pending = [];
  let peak = 0;
  let started = 0;
  const flush = () => {
    while (pending.length) pending.pop()();
  };
  const url = await fixtureServer(t, (req, res) => {
    if (req.url === "/registry.json") return res.end(JSON.stringify({ items }));
    started++;
    pending.push(() => res.end(req.url.slice(1).replace(/\.ts$/, "")));
    peak = Math.max(peak, pending.length);
    if (pending.length >= 8 || started === items.length) setImmediate(flush);
  });
  const nativeReport = async (...args) => {
    peak = started = 0;
    const { stdout } = await promisify(execFile)(native, [...args, "--json"], {
      cwd,
      timeout: 12000,
    });
    assert.equal(peak, 8);
    assert.equal(started, items.length);
    return JSON.parse(stdout);
  };
  const checked = await nativeReport("validate", url + "/registry.json");
  assert.deepEqual(checked.issues, []);
  const add = await nativeReport("add", url + "/registry.json", "--all", "--diff");
  assert.deepEqual(
    add.components.map((c) => c.name),
    names,
  );
  for (const c of add.components) assert.ok(c.files.details[0].diff.includes("+" + c.name + "\n"));
  write(
    "regpick.config.mjs",
    "export default {plugins:[{type:'source',name:'net',version:'1',scheme:'fixture',apiVersion:1,async load(_,ctx){const names=await Promise.all(" +
      JSON.stringify(names) +
      ".map(n=>ctx.getText('" +
      url +
      "/'+n)));return JSON.stringify(names.map(name=>({name,files:[]})))}}]}",
  );
  const list = await nativeReport("list", "fixture://catalog");
  assert.deepEqual(
    list.components.map((c) => c.name),
    names,
  );
});

test(
  "SIGTERM interrupts a pending HTTP read, yields one JSON cancellation and releases the writer",
  { skip: process.platform === "win32" },
  async (t) => {
    const { cwd, write } = project(t);
    let proc;
    const url = await fixtureServer(t, () => proc.kill("SIGTERM"));
    const child = await new Promise((resolve) => {
      proc = execFile(
        native,
        ["add", url + "/registry.json", "--all", "--yes"],
        { cwd, timeout: 5000, killSignal: "SIGKILL" },
        (error, stdout, stderr) => resolve({ error, stdout, stderr }),
      );
    });
    assert.equal(child.error?.code, 1, child.stderr);
    assert.match(child.stderr, /Operation cancelled/);
    assert.deepEqual(readdirSync(cwd), []);
    const config =
      "export default {plugins:[{type:'source',name:'pause',version:'1',scheme:'fixture',apiVersion:1,load:(_,ctx)=>new Promise((_,reject)=>{ctx.signal.addEventListener('abort',()=>reject(ctx.signal.reason),{once:true});process.kill(process.pid,'SIGTERM')})}]}";
    write("regpick.config.mjs", config);
    const result = await promisify(execFile)(native, ["list", "fixture://foo", "--json"], {
      cwd,
      timeout: 5000,
    }).catch((e) => e);
    assert.equal(result.code, 1);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), {
      schemaVersion: 1,
      status: "error",
      error: { code: "UserCancelled", message: "Operation cancelled." },
    });
  },
);

function remoteScope(write, url) {
  write("components.json", {
    tsx: true,
    aliases: { components: "~/blocks", utils: "~/cn" },
    registries: { "@team": url + "/{name}.json" },
  });
  write("tsconfig.json", { compilerOptions: { paths: { "~/*": ["./src/*"] } } });
}

test("parallel references preserve aliases and discovery order across complete and partial batches", async (t) => {
  const { cwd, write } = project(t);
  const names = Array.from({ length: 13 }, (_, i) => "entry" + i);
  const waiting = [];
  const batches = [];
  let calls = 0;
  const url = await fixtureServer(t, (req, res) => {
    if (req.url === "/registry.json")
      return res.end(
        JSON.stringify(names.map((name) => ({ name: "alias-" + name, href: name + ".json" }))),
      );
    calls++;
    const name = req.url.slice(1, -5);
    waiting.push(() =>
      res.end(
        JSON.stringify({
          name,
          type: "registry:ui",
          files: [
            { path: "ui/" + name + ".tsx", type: "registry:ui", content: "export default null\n" },
          ],
        }),
      ),
    );
    if (waiting.length === 8 || calls === names.length) {
      batches.push(waiting.length);
      while (waiting.length) waiting.pop()();
    }
  });
  remoteScope(write, url);
  const read = async (...args) => {
    calls = 0;
    batches.length = 0;
    const { stdout } = await promisify(execFile)(native, [...args, "--json"], {
      cwd,
      timeout: 10000,
      killSignal: "SIGKILL",
    });
    assert.deepEqual(batches, [8, 5]);
    return JSON.parse(stdout).components.map((c) => c.name);
  };
  assert.deepEqual(
    await read("list", url + "/registry.json"),
    names.map((n) => "alias-" + n),
  );
  assert.deepEqual(
    await read("add", "@team", ...names, "--diff"),
    names.map((n) => "@team/" + n),
  );
});

test("a failing sibling cancels stalled references for both registry formats", async (t) => {
  const { cwd, write } = project(t);
  let count = 0;
  let failed;
  const url = await fixtureServer(t, (req, res) => {
    if (req.url === "/registry.json") return res.end('[{"href":"slow.json"},{"href":"fail.json"}]');
    if (req.url === "/fail.json") failed = res;
    if (++count === 2) failed.writeHead(503).end();
  });
  remoteScope(write, url);
  for (const args of [
    ["list", url + "/registry.json"],
    ["add", "@team", "slow", "fail", "--diff"],
  ]) {
    count = 0;
    failed = undefined;
    const child = await promisify(execFile)(native, [...args, "--json"], {
      cwd,
      timeout: 6000,
      killSignal: "SIGKILL",
    }).catch((e) => e);
    assert.equal(child.code, 1, child.stderr);
    const { error } = JSON.parse(child.stdout);
    assert.match(error.message, /HTTP 503/);
    assert.equal(count, 2);
  }
});

test("required file reads stop on a later failure while validation reports every failure in order", async (t) => {
  const { cwd } = project(t);
  const items = ["first", "second"].map((name) => ({
    name,
    files: [{ path: name + ".ts", target: name + ".ts" }],
  }));
  let first;
  let second;
  let validate = false;
  const url = await fixtureServer(t, (req, res) => {
    if (req.url === "/registry.json") return res.end(JSON.stringify({ items }));
    if (req.url === "/first.ts") first = res;
    if (req.url === "/second.ts") second = res;
    if (!first || !second) return;
    second.writeHead(503).end();
    if (validate) setTimeout(() => first.writeHead(404).end(), 40);
  });
  const read = async (...args) => {
    first = second = undefined;
    return promisify(execFile)(native, args, {
      cwd,
      timeout: 6000,
      killSignal: "SIGKILL",
    }).catch((e) => e);
  };
  const failed = await read("add", url + "/registry.json", "--all", "--yes");
  assert.equal(failed.code, 1, failed.stderr);
  assert.match(failed.stderr, /HTTP 503/);
  assert.deepEqual(readdirSync(cwd), []);
  validate = true;
  const checked = await read("validate", url + "/registry.json", "--json");
  const { issues, fileCount } = JSON.parse(checked.stdout);
  assert.equal(fileCount, 2);
  assert.deepEqual(
    issues.map((issue) => issue.component),
    ["first", "second"],
  );
  assert.match(issues[0].message, /HTTP 404/);
  assert.match(issues[1].message, /HTTP 503/);
});
test("registry setup errors include actionable advice only on the terminal", (t) => {
  const { write, compare, run } = project(t);
  write("registry.json", { items: [{ name: "button", files: [] }] });
  for (const [args, advice] of [
    [["list"], "Try regpick list"],
    [["add", "@team/button", "--dry-run"], "Set up shadcn first"],
    [["add", "registry.json", "missing", "--dry-run"], "Run regpick list"],
  ]) {
    const expected = run(process.execPath, bin, ...args);
    assert.equal(expected.status, 1);
    assert.ok(expected.stderr.includes(advice), expected.stderr);
    assert.deepEqual(run(native, ...args), expected);
    compare(...args);
  }
});

test("conditional GET never revives unvalidated data or retains redirected responses", async (t) => {
  const { cwd, run } = project(t);
  const hits = new Map();
  const url = await fixtureServer(t, (req, res) => {
    const n = (hits.get(req.url) ?? 0) + 1;
    hits.set(req.url, n);
    res.setHeader("cache-control", "max-age=0");
    const body = JSON.stringify([{ name: "v" + n, type: "registry:file", files: [] }]);
    switch (req.url.split("/").pop()) {
      case "empty":
        if (n === 1) res.setHeader("etag", "");
        else if (req.headers["if-none-match"] !== undefined) return res.writeHead(304).end();
        break;
      case "weak":
        if (n === 1) res.setHeader("etag", '"version"');
        else if (req.headers["if-none-match"] === '"version"')
          return res.writeHead(304, { etag: 'W/"version"', "cache-control": 'max-age="90"' }).end();
        break;
      case "changed":
        if (n === 1) res.setHeader("etag", '"version"');
        else return res.writeHead(304, { etag: '"different"' }).end();
        break;
      case "recheck":
        if (n === 1) res.setHeader("etag", '"version"');
        else if (n === 2) return res.writeHead(302, { location: "./return" }).end();
        else return res.writeHead(304, { etag: '"version"' }).end();
        break;
      case "return":
        return res.writeHead(302, { location: "./recheck" }).end();
      case "redirect":
        if (n === 1) return res.writeHead(302, { location: "./back" }).end();
        break;
      case "back":
        return res.writeHead(302, { location: "./redirect" }).end();
      case "variants":
        res.setHeader("vary", ["Accept-Encoding", "Accept-Encoding"]);
        break;
      case "age":
        res.setHeader("age", ["0", "1800"]);
        res.setHeader("cache-control", "max-age=1200, must-revalidate");
        break;
    }
    res.end(body);
  });
  const sequence = async (label, cmd, ...prefix) => {
    const read = async (path) => {
      const flags = ["list", url + "/" + label + "/" + path, "--json"];
      const online = () =>
        promisify(execFile)(cmd, [...prefix, ...flags, "--cache"], {
          cwd,
          timeout: 8000,
          env: { ...process.env, REGPICK_CACHE_DIR: join(cwd, "..", "cache") },
        }).then(
          ({ stdout }) => JSON.parse(stdout).components[0].name,
          (error) => {
            assert.match(error.stdout, /HTTP 304 does not match/);
            return "mismatch";
          },
        );
      const first = await online();
      const second = ["empty", "weak", "changed", "recheck"].includes(path) ? await online() : null;
      const offline = run(cmd, ...prefix, ...flags, "--offline");
      return [
        path,
        [
          first,
          second,
          offline.status === 0 ? JSON.parse(offline.stdout).components[0].name : "evicted",
        ],
      ];
    };
    return Object.fromEntries(
      await Promise.all(
        ["empty", "weak", "changed", "recheck", "redirect", "variants", "age"].map(read),
      ),
    );
  };
  const expected = await sequence("npm", process.execPath, bin);
  const actual = await sequence("rust", native);
  assert.deepEqual(actual, expected);
  assert.deepEqual(expected, {
    empty: ["v1", "v2", "v2"],
    weak: ["v1", "v1", "v1"],
    changed: ["v1", "mismatch", "evicted"],
    recheck: ["v1", "mismatch", "evicted"],
    redirect: ["v2", null, "evicted"],
    variants: ["v1", null, "evicted"],
    age: ["v1", null, "evicted"],
  });
});

test("concurrent registry references keep independent redirect and cache decisions", async (t) => {
  const { cwd, run } = project(t);
  let direct, destination;
  const content = (name) => JSON.stringify({ name, type: "registry:file", files: [] });
  const url = await fixtureServer(t, (req, res) => {
    res.setHeader("cache-control", "max-age=300");
    if (req.url === "/registry.json")
      return res.end(
        JSON.stringify([
          { name: "direct", href: "direct.json" },
          { name: "hop", href: "hop.json" },
        ]),
      );
    if (req.url === "/hop.json") return res.writeHead(302, { location: "./target.json" }).end();
    if (req.url === "/direct.json") direct = res;
    if (req.url === "/target.json") destination = res;
    if (direct && destination) {
      // The direct request finishes after its sibling has followed a hop.
      direct.end(content("direct"));
      destination.end(content("hop"));
    }
  });
  const result = await promisify(execFile)(
    native,
    ["list", url + "/registry.json", "--cache", "--json"],
    {
      cwd,
      timeout: 8000,
      env: { ...process.env, REGPICK_CACHE_DIR: join(cwd, "..", "cache") },
    },
  );
  assert.deepEqual(
    JSON.parse(result.stdout).components.map((c) => c.name),
    ["direct", "hop"],
  );
  for (const [file, status] of [
    ["direct", 0],
    ["hop", 1],
    ["target", 1],
  ]) {
    const offline = run(native, "list", url + "/" + file + ".json", "--offline", "--json");
    assert.equal(offline.status, status, offline.stdout);
    if (status) assert.match(offline.stdout, /No usable offline copy/);
  }
});
