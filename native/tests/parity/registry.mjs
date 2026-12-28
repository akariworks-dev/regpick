import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { bin, native, project } from "./project.mjs";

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
