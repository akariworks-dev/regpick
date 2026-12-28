import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { bin, native, project, fixtureServer } from "./project.mjs";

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

test("partial responses never supply source files and only definitive failures evict a valid copy", async (t) => {
  const { cwd, run, compare } = project(t);
  const hits = [];
  const modified = "Sun, 06 Nov 1994 08:49:37 GMT";
  const url = await fixtureServer(t, (req, res) => {
    hits.push([req.url, req.headers["if-modified-since"]]);
    res.setHeader("cache-control", "max-age=0");
    if (req.url === "/registry.json")
      return res.end(JSON.stringify([{ name: "a", files: [{ path: "a.ts", target: "a.ts" }] }]));
    if (req.url === "/a.ts") return res.writeHead(206).end("partial");
    if (req.headers["if-modified-since"] === modified)
      return res.writeHead(Number(req.url.slice(1))).end("[]");
    res.setHeader("last-modified", modified);
    res.end(JSON.stringify([{ name: "old", files: [] }]));
  });
  const invoke = (...args) =>
    promisify(execFile)(native, [...args, "--cache"], {
      cwd,
      timeout: 8000,
      env: { ...process.env, REGPICK_CACHE_DIR: join(cwd, "..", "cache") },
    });
  for (const [status, kept] of [
    [204, true],
    [206, true],
    [401, false],
    [403, false],
    [404, false],
    [410, false],
    [500, true],
  ]) {
    const source = url + "/" + status;
    const result = await invoke("list", source, "--json");
    assert.equal(JSON.parse(result.stdout).components[0].name, "old");
    await assert.rejects(invoke("list", source, "--json"), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stdout, new RegExp("HTTP " + status));
      return true;
    });
    assert.deepEqual(hits.at(-1), ["/" + status, modified]);
    compare("list", source, "--offline");
    const offline = run(native, "list", source, "--offline", "--json");
    assert.equal(offline.status, kept ? 0 : 1, offline.stdout);
    if (kept) assert.equal(JSON.parse(offline.stdout).components[0].name, "old");
  }
  assert.equal(hits.length, 14);
  await assert.rejects(invoke("add", url + "/registry.json", "a", "--yes"), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /HTTP 206/);
    return true;
  });
  assert.deepEqual(readdirSync(cwd), []);
});

test("registry URLs cannot opt into implicit HTTP authentication", async (t) => {
  const { cwd, write } = project(t);
  const hits = [];
  const base = await fixtureServer(t, (req, res) => {
    hits.push(req.url);
    if (req.url === "/redirect.json")
      return res.writeHead(302, { location: address + "/private.json" }).end();
    res.end("[]");
  });
  const address = base.replace("://", "://fixture:sample-value@");
  write("links.json", [{ name: "a", href: address + "/component.json" }]);
  const options = {
    cwd,
    timeout: 6000,
    env: { ...process.env, REGPICK_CACHE_DIR: join(cwd, "..", "cache") },
  };
  for (const registry of [address + "/private.json", "links.json", base + "/redirect.json"]) {
    await assert.rejects(
      promisify(execFile)(native, ["list", registry, "--cache", "--json"], options),
      (error) => {
        assert.equal(error.code, 1);
        assert.doesNotMatch(error.stdout + error.stderr, /sample-value/);
        assert.equal(JSON.parse(error.stdout).status, "error");
        return true;
      },
    );
  }
  assert.deepEqual(hits, ["/redirect.json"]);
});
