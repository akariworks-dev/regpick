import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { readFileSync, existsSync } from "node:fs";
import { project, native, bin } from "./project.mjs";
const plugin = (name, body, version = "1") =>
  "({name:" +
  JSON.stringify(name) +
  ",version:" +
  JSON.stringify(version) +
  ",type:'file-transform',apiVersion:1,transform:" +
  body +
  "})";

test("inline transforms run in file order after aliases, preserve provenance and share plan IDs", (t) => {
  const { write, cwd, run, compare } = project(t);
  const item = {
    name: "counter",
    version: "1",
    files: Array.from({ length: 132 }, (_, i) => ({
      target: "src/" + i + ".ts",
      content: 'import "app/x"; export const a=0;\n',
    })),
  };
  write("catalog.json", item);
  const config = (version) =>
    "let n=0;console.log('PRIVATE');export default {resolve:{aliases:{'app/':'@/'}},plugins:[" +
    plugin("a", "async ({path,content})=>content.replace('0;',++n+';')", version) +
    "," +
    plugin("b", "()=>null") +
    "]};";
  write("regpick.config.mjs", config("1"));
  compare("add", "catalog.json", "--all", "--diff");
  const add = run(native, "add", "catalog.json", "--all", "--yes");
  assert.equal(add.status, 0, add.stderr);
  assert.match(readFileSync(join(cwd, "src/131.ts"), "utf8"), /a=132/);
  item.version = "2";
  write("catalog.json", item);
  compare("update", "--check", "--explain");
  const preview = run(native, "update", "--explain", "--json");
  assert.doesNotMatch(preview.stdout, /PRIVATE/);
  const report = JSON.parse(preview.stdout);
  assert.equal(report.provenance[0].plugins.length, 264);
  assert.equal(report.provenance[0].plugins[0].changed, true);
  assert.equal(report.provenance[0].plugins[1].changed, false);
  write("regpick.config.mjs", config("2"));
  const stale = run(native, "update", "--yes", "--expect-plan", report.planId);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /no longer matches/);
});

test("JS and TS transform modules bind their path and content to approved updates", (t) => {
  const { write, cwd, run, compare } = project(t);
  const item = { name: "card", files: [{ target: "card.ts", content: "export const a=1;" }] };
  write("catalog.json", item);
  write("regpick.config.json", { plugins: ["./transform.ts"] });
  const transform = (n) =>
    'import { defineTransform } from "regpick/plugin";export default defineTransform({name:"add",version:"1",transform({content}) {return content+"//' +
    n +
    '";}});';
  write("transform.ts", transform(1));
  compare("add", "catalog.json", "card", "--diff");
  const add = run(native, "add", "catalog.json", "card", "--yes");
  assert.equal(add.status, 0, add.stderr);
  assert.match(readFileSync(join(cwd, "card.ts"), "utf8"), /\/\/1/);
  write("transform.ts", transform(2));
  compare("update", "--diff", "--explain");
  const preview = JSON.parse(run(process.execPath, bin, "update", "--explain", "--json").stdout);
  const applied = run(native, "update", "--yes", "--expect-plan", preview.planId);
  assert.equal(applied.status, 0, applied.stderr);
  assert.match(readFileSync(join(cwd, "card.ts"), "utf8"), /\/\/2/);
});

test("plugins reject malformed configuration and failed transforms without writing or exposing exceptions", (t) => {
  const { write, cwd, run, compare } = project(t);
  write("catalog.json", {
    name: "card",
    files: [{ target: "card.ts", content: "export const a=1;" }],
  });
  const a = plugin("transform", "()=>null");
  for (const body of [
    a + "," + a,
    plugin("bad", "()=>32"),
    plugin("bad", "()=>{throw new Error('SECRET');}"),
    "'./absent.cjs'",
  ]) {
    write("regpick.config.mjs", "export default {plugins:[" + body + "]};");
    compare("add", "catalog.json", "card", "--dry-run");
    const result = run(native, "add", "catalog.json", "card", "--yes");
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stderr, /SECRET/);
    assert.equal(existsSync(join(cwd, "card.ts")), false);
  }
});
