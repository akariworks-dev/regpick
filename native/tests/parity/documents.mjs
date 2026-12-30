import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { bin, native, project } from "./project.mjs";

test("JSON members are managed once per document, across owners and npm approval IDs", (t) => {
  const { write, cwd, run, compare } = project(t);
  const original =
    '\ufeff{\r\n  "secret": "unrelated secret",\r\n  "theme": {\r\n    "local": 1.00\r\n  }\r\n}\r\n';
  const file = join(cwd, "theme.json");
  const registry = (value) => ({
    items: ["card", "button"].map((name) => ({
      name,
      files: [{ target: name + ".ts", content: "export const id=1;" }],
      jsonProperties: [
        { path: "theme.json", pointer: "/theme/radius", value },
        { path: "theme.json", pointer: "/theme/active", value: true },
        { path: "theme.json", pointer: "/fallback", value: null },
        { path: "theme.json", pointer: "/theme/accent", value: "blue" },
      ],
    })),
  });
  const apply = (...args) => {
    const cmd = run(native, ...args, "--yes");
    assert.equal(cmd.status, 0, cmd.stderr);
  };
  write("theme.json", original);
  write("lib.json", registry(8));
  compare("add", "lib.json", "card", "--diff");
  write("regpick.config.json", { install: { jsonTargets: ["theme.json"] } });
  compare("add", "lib.json", "card", "--diff");
  const preview = run(native, "add", "lib.json", "card", "--diff", "--json");
  assert.doesNotMatch(preview.stdout, /unrelated secret/);
  assert.equal(JSON.parse(preview.stdout).jsonProperties.length, 4);
  apply("add", "lib.json", "card");
  assert.match(readFileSync(file, "utf8"), /"local": 1.00,\r\n    "radius": 8/);
  compare("add", "lib.json", "button", "--diff");
  apply("add", "lib.json", "button");
  compare("status");
  compare("doctor");
  write("lib.json", registry(12));
  compare("conflicts", "update", "button", "--check");
  compare("update", "card", "--diff");
  compare("update", "--diff");
  const reviewed = JSON.parse(run(process.execPath, bin, "update", "--diff", "--json").stdout);
  assert.equal(reviewed.jsonProperties.length, 4);
  assert.equal(reviewed.jsonProperties[0].action, "replace");
  const previous = readFileSync(file, "utf8");
  write("theme.json", previous + " ");
  assert.notEqual(run(native, "update", "--yes", "--expect-plan", reviewed.planId).status, 0);
  assert.equal(readFileSync(file, "utf8"), previous + " ");
  write("theme.json", previous);
  apply("update", "--expect-plan", reviewed.planId);
  compare("remove", "card", "--dry-run");
  apply("remove", "card");
  compare("remove", "button", "--dry-run");
  apply("remove", "button");
  assert.equal(readFileSync(file, "utf8"), original);
});

test("JSON members protect local edits, objects, duplicate keys and missing parents", (t) => {
  const { write, cwd, run, compare } = project(t);
  const item = (value) => [
    {
      name: "item",
      files: [{ target: "id.txt", content: "local" }],
      jsonProperties: [{ path: "app.json", pointer: "/settings/count", value }],
    },
  ];
  write("lib.json", item(1));
  write("regpick.config.json", { install: { jsonTargets: ["app.json"] } });
  for (const text of [
    "{}",
    '{"settings":{"count":{}}}',
    '{"settings":{"count":2}}',
    '{"settings":{},"\\u0073ettings":{}}',
    "[]",
  ]) {
    write("app.json", text);
    compare("add", "lib.json", "item", "--diff", "--overwrite");
    compare("conflicts", "add", "lib.json", "item");
    const cmd = run(native, "add", "lib.json", "item", "--yes", "--overwrite");
    assert.notEqual(cmd.status, 0);
    assert.equal(readFileSync(join(cwd, "app.json"), "utf8"), text);
    assert.equal(existsSync(join(cwd, "id.txt")), false);
  }
  write("app.json", '{"settings":{}}');
  assert.equal(run(native, "add", "lib.json", "item", "--yes").status, 0);
  write("app.json", '{"settings":{"count":1.0}}');
  compare("status");
  compare("doctor");
  write("lib.json", item(2));
  compare("conflicts", "update");
  compare("update", "--diff", "--overwrite");
  compare("remove", "item", "--dry-run");
  assert.equal(run(native, "remove", "item", "--yes").status, 0);
  assert.equal(readFileSync(join(cwd, "app.json"), "utf8"), '{"settings":{"count":1.0}}');
});

test("CSS members isolate direct declarations, unmanaged edits and local keyframes", (t) => {
  const { write, cwd, run, compare } = project(t);
  const style =
    "\ufeff@layer base {\r\n  :root {\r\n    --token: 1px;\r\n    /* own */\r\n    --other: 2rem;\r\n  }\r\n}\r\n@theme static inline { --b: blue; @keyframes k { from { --b: red; } } }\r\n";
  const record = {
    name: "a",
    source: "./lib",
    installedAt: "today",
    files: [],
    registryDependencies: [],
    cssVariables: [
      { path: "ui.css", selector: ":root", name: "--token", value: "1px", managed: true },
      { path: "ui.css", selector: "@theme", name: "--b", value: "blue", managed: true },
    ],
  };
  write("regpick.lock.json", { lockfileVersion: 5, components: { a: record } });
  for (const text of [
    style,
    style.replace("1px", "2rem !important"),
    style.replace("--token:", "--token :"),
    style + ":root{}",
    style.replace(":root", ":root, .item"),
    style.replace(":root", "x"),
    style.replace("--other", "--token"),
  ]) {
    write("ui.css", text);
    compare("status");
    compare("remove", "a", "--dry-run");
  }
  write("ui.css", style);
  const cmd = run(native, "remove", "a", "--yes");
  assert.equal(cmd.status, 0, cmd.stderr);
  assert.equal(
    readFileSync(join(cwd, "ui.css"), "utf8"),
    style.replace("\r\n    --token: 1px;", "").replace(" --b: blue;", ""),
  );
});

test("member agreement handles JS numeric spellings and preserves owner notes after reordering", (t) => {
  const { write, cwd, run, compare } = project(t);
  const cfg = { install: { jsonTargets: ["numbers.json"] } };
  write("regpick.config.json", cfg);
  write("numbers.json", "{}");
  const registry = (values) => [
    {
      name: "numbers",
      files: [],
      jsonProperties: Object.entries(values).map(([name, value]) => ({
        path: "numbers.json",
        pointer: "/" + name,
        value,
      })),
    },
  ];
  write("lib.json", registry({ a: 1e-6, b: 1e-7, c: 1e20, d: 1e21 }));
  compare("add", "lib.json", "numbers", "--diff");
  const result = run(native, "add", "lib.json", "numbers", "--yes");
  assert.equal(result.status, 0, result.stderr);
  const file = join(cwd, "regpick.lock.json");
  const state = JSON.parse(readFileSync(file, "utf8"));
  state.components.numbers.jsonProperties[0].annotation = "preserve";
  write("regpick.lock.json", state);
  write("lib.json", registry({ d: 1e21, c: 1e20, b: 1e-7, a: 0.000002 }));
  compare("update", "--diff");
  assert.equal(run(native, "update", "--yes").status, 0);
  const snapshot = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(snapshot.components.numbers.jsonProperties[3].annotation, "preserve");
  compare("status");
  for (const paths of [["package.json"], ["../file.json"], ["file.css"], null]) {
    write("regpick.config.json", { install: { jsonTargets: paths } });
    const error = run(native, "list", "lib.json", "--json");
    assert.equal(error.status, 1);
    assert.equal(JSON.parse(error.stdout).error.code, "ConfigError");
  }
});
