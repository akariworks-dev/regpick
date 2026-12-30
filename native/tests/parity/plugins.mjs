import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { readFileSync, readdirSync, existsSync } from "node:fs";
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

const sourcePlugin = (load) =>
  "({type:'source',name:'catalog',version:'1',scheme:'fixture',apiVersion:1,load:" + load + "})";
const resourcePlugin = (resolve) =>
  "({type:'resource',name:'team:theme',version:'2',apiVersion:2,resolve:" + resolve + "})";
test("custom sources and resources share document policy, preview evidence and candidate provenance", (t) => {
  const { write, cwd, run, compare } = project(t);
  const item = {
    name: "button",
    version: "1",
    files: [{ target: "button.ts", content: "export {};\n" }],
    resources: [{ kind: "team:theme", value: "red" }],
  };
  const configure = () =>
    write(
      "regpick.config.mjs",
      "export default {install:{jsonTargets:['app.json'],cssTargets:['theme.css']},plugins:[" +
        sourcePlugin(
          "async (url,ctx)=>{if(url!=='fixture://team')throw Error();return new TextEncoder().encode(JSON.stringify(" +
            JSON.stringify(item) +
            "))}",
        ) +
        "," +
        resourcePlugin(
          "({component,value})=>[{kind:'json-property',path:'app.json',pointer:'/'+component,value},{kind:'css-variable',path:'theme.css',selector:':root',name:'--primary',value}]",
        ) +
        "," +
        plugin("format", "()=>null") +
        "]};",
    );
  configure();
  write("app.json", {});
  write("theme.css", ":root {\n}\n");
  compare("list", "fixture://team");
  compare("add", "fixture://team", "--all", "--diff");
  const add = run(native, "add", "fixture://team", "--all", "--yes");
  assert.equal(add.status, 0, add.stderr);
  assert.equal(JSON.parse(readFileSync(join(cwd, "app.json"), "utf8")).button, "red");
  assert.match(readFileSync(join(cwd, "theme.css"), "utf8"), /--primary: red/);
  item.resources[0].value = "blue";
  item.version = "2";
  configure();
  compare("update", "--check", "--explain");
  const report = JSON.parse(run(native, "update", "--json", "--explain").stdout);
  assert.deepEqual(
    report.provenance[0].plugins.map((p) => p.name),
    ["catalog", "team:theme", "team:theme", "format"],
  );
  write("candidate.json", { items: [item] });
  compare(
    "update",
    "--check",
    "--explain",
    "--registry",
    "fixture://team",
    "--candidate",
    "candidate.json",
  );
  const update = run(native, "update", "--yes", "--expect-plan", report.planId);
  assert.equal(update.status, 0, update.stderr);
  assert.match(readFileSync(join(cwd, "theme.css"), "utf8"), /--primary: blue/);
});
test("source callbacks must return self-contained manifests and resource claims cannot escape allowlists", (t) => {
  const { write, run, compare } = project(t);
  const cases = [
    "()=>new Uint8Array([255])",
    "()=>'{PRIVATE'",
    "()=>({})",
    "()=>{throw Error('PRIVATE')}",
    "()=>JSON.stringify({name:'x',files:[{url:'file:///private',content:''}]})",
  ];
  for (const load of cases) {
    write("regpick.config.mjs", "export default {plugins:[" + sourcePlugin(load) + "]}");
    compare("list", "fixture://bad");
    const result = run(native, "list", "fixture://bad", "--json");
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout, /PRIVATE/);
  }
  write("items.json", {
    name: "x",
    files: [],
    resources: [{ kind: "team:theme", value: "token" }],
  });
  for (const resolve of [
    "()=>[]",
    "()=>{throw Error('PRIVATE')}",
    "()=>[{kind:'json-property',path:'package.json',pointer:'/exports',value:'x'}]",
    "()=>[{kind:'css-variable',path:'app.css',name:'--prop',selector:':root',value:'url(javascript:bad)'}]",
  ]) {
    write("regpick.config.mjs", "export default {plugins:[" + resourcePlugin(resolve) + "]}");
    compare("list", "items.json");
    const result = run(native, "list", "items.json", "--json");
    assert.equal(result.status, 1, result.stdout);
    assert.doesNotMatch(result.stdout, /PRIVATE/);
  }
});

test("getText replies match each request and use the cross-runtime HTTP cache, including offline", async (t) => {
  const { cwd, write, compare } = project(t);
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    res.setHeader("cache-control", "max-age=600");
    res.end(req.url.slice(1));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port;
  write(
    "regpick.config.mjs",
    "export default {plugins:[" +
      sourcePlugin(
        "async (_,ctx)=>{const names=await Promise.all(['one','two','three'].map(n=>ctx.getText('" +
          url +
          "/'+n)));return JSON.stringify(names.map(name=>({name,files:[]})))}",
      ) +
      "]};",
  );
  const { stdout } = await promisify(execFile)(
    native,
    ["list", "fixture://index", "--cache", "--json"],
    { cwd, env: { ...process.env, REGPICK_CACHE_DIR: join(cwd, "..", "cache") } },
  );
  assert.deepEqual(
    JSON.parse(stdout).components.map((e) => e.name),
    ["one", "two", "three"],
  );
  compare("list", "fixture://index", "--offline");
  assert.deepEqual(hits.sort(), ["/one", "/three", "/two"]);
});

const managerPlugin = (name, detect, commands) =>
  "({name:'" +
  name +
  "',version:'1',type:'package-manager',apiVersion:1,detect:" +
  detect +
  ",buildInstallCommands:" +
  commands +
  "})";
test("manager selection observes planned writes, binds probes and runs the same argv once without a shell", (t) => {
  const { write, cwd, run, compare } = project(t);
  const item = {
    name: "view",
    version: "1",
    files: [{ target: "view.ts", content: "export {};\n" }],
  };
  write("deps.json", item);
  const add = run(native, "add", "deps.json", "--all", "--yes");
  assert.equal(add.status, 0, add.stderr);
  item.version = "2";
  item.dependencies = ["pkg@^2"];
  item.devDependencies = ["other@3"];
  item.files.push({ target: "managed.txt", content: "marker" });
  write("deps.json", item);
  write("package.json", { name: "fixture" });
  const commands =
    "(deps,dev)=>[{command:process.execPath,args:['-e'," +
    JSON.stringify(
      "require('node:fs').appendFileSync('called.json',JSON.stringify(process.argv.slice(1)))",
    ) +
    ",...deps,...dev,'$HOME; spaces']}]";
  write(
    "regpick.config.mjs",
    "export default {plugins:[" +
      managerPlugin("fallback", "(_,fs)=>fs.existsSync('fallback.flag')", "()=>[]") +
      "," +
      managerPlugin("fixture", "(cwd,fs)=>fs.existsSync(cwd+'/managed.txt')", commands) +
      "," +
      managerPlugin("trap", "()=>{throw Error()}", "()=>[]") +
      "]};",
  );
  compare("update", "--check");
  const approved = JSON.parse(run(process.execPath, bin, "update", "--dry-run", "--json").stdout);
  assert.ok(approved.planId, JSON.stringify(approved));
  assert.equal(existsSync(join(cwd, "called.json")), false);
  const applied = run(native, "update", "--yes", "--expect-plan", approved.planId);
  assert.equal(applied.status, 0, applied.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, "called.json"), "utf8")), [
    "pkg@^2",
    "other@3",
    "$HOME; spaces",
  ]);
});
test("invalid package managers fail before writes, explicit managers bypass detection and offline skips commands", (t) => {
  const { write, cwd, run, compare } = project(t);
  const item = { name: "view", files: [{ target: "view.ts", content: "export {};\n" }] };
  write("deps.json", item);
  assert.equal(run(native, "add", "deps.json", "--all", "--yes").status, 0);
  item.dependencies = ["pkg"];
  item.files[0].content = "export const x = 1;\n";
  write("deps.json", item);
  const set = (name, detect, commands) =>
    write(
      "regpick.config.mjs",
      "export default {install:{packageManager:'" +
        name +
        "'},plugins:[" +
        managerPlugin("bad", detect, commands) +
        "]};",
    );
  set("auto", "()=>null", "()=>[]");
  compare("update", "--check");
  for (const commands of [
    "()=>[]",
    "()=>[{command:'  x',args:[]}]",
    "()=>[{command:'x',args:[null]}]",
    "()=>[{command:'x',args:['\\0']}]",
    "()=>{throw Error('PRIVATE')}",
  ]) {
    set("bad", "()=>{throw Error()}", commands);
    compare("update", "--check");
    const result = run(native, "update", "--yes");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Cannot prepare installation commands for bad/);
    assert.equal(readFileSync(join(cwd, "view.ts"), "utf8"), "export {};\n");
  }
  compare("update", "--offline", "--check");
  compare("update", "--no-install", "--check");
});

test("recheck the manifest after project code without installing or writing files", (t) => {
  const { write, cwd, run } = project(t);
  write("lib.json", {
    name: "x",
    files: [{ target: "x.ts", content: "export {}" }],
    dependencies: ["pkg"],
  });
  for (const [newValue, expected] of [
    [Buffer.from([0xff]), /Failed to read JSON/],
    [Buffer.from('{"name":"new"}'), /inputs changed while planning/],
    [Buffer.from('{"dependencies":{"pkg":"3"}}'), /package declarations changed while planning/],
  ]) {
    write("package.json", { name: "before" });
    const command =
      "()=>{writeFileSync('package.json',Buffer.from(" +
      JSON.stringify([...newValue]) +
      "));return [{command:process.execPath,args:['-v']}]}";
    write(
      "regpick.config.mjs",
      "import {writeFileSync} from 'node:fs';export default {plugins:[" +
        managerPlugin("custom", "()=>true", command) +
        "]}",
    );
    const result = run(native, "add", "lib.json", "x", "--yes");
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
    assert.deepEqual(readFileSync(join(cwd, "package.json")), newValue);
    for (const f of ["x.ts", "regpick.lock.json", ".regpick-lock", ".regpick-journal.json"])
      assert.equal(existsSync(join(cwd, f)), false);
  }
});

test("abrupt plugin exits are contained and release the project lock without publishing files", (t) => {
  const { cwd, write, run } = project(t);
  write("catalog.json", { name: "demo", files: [{ target: "demo.ts", content: "export {}" }] });
  write(
    "regpick.config.mjs",
    "export default {plugins:[" + plugin("stop", "()=>{process.exit(9)}") + "]}",
  );
  const failed = run(native, "add", "catalog.json", "--all", "--yes");
  assert.equal(failed.status, 9);
  assert.match(failed.stderr, /Cannot run the JavaScript adapter/);
  write(
    "regpick.config.mjs",
    "export default {plugins:[" + plugin("stop", "()=>{process.exit(0)}") + "]}",
  );
  const noReply = run(native, "add", "catalog.json", "--all", "--yes");
  assert.equal(noReply.status, 1);
  assert.match(noReply.stderr, /Cannot run the JavaScript adapter/);
  for (const path of ["demo.ts", "regpick.lock.json", ".regpick-lock", ".regpick-journal.json"]) {
    assert.equal(existsSync(join(cwd, path)), false, path);
  }
  write("regpick.config.mjs", "export default {}");
  const retry = run(native, "add", "catalog.json", "--all", "--yes");
  assert.equal(retry.status, 0, retry.stderr);
});

test(
  "SIGTERM drains or terminates the manager under the project lock and recovery never reinstalls",
  { skip: process.platform === "win32" },
  async (t) => {
    for (const cooperative of [true, false]) {
      const { cwd, write, run } = project(t);
      write("deps.json", {
        name: "demo",
        files: [{ target: "demo.ts", content: "export {}" }],
        dependencies: ["example@1"],
      });
      write("package.json", { name: "fixture" });
      const program = [
        "const fs=require('node:fs')",
        "fs.appendFileSync('starts.txt','start')",
        "const held=()=>fs.existsSync('.regpick-lock')?'locked':'unlocked'",
        "process.on('SIGTERM',()=>{fs.writeFileSync('signalled.txt',held());" +
          (cooperative
            ? "setTimeout(()=>{fs.writeFileSync('exit.txt',held());process.exit(0)},100)"
            : "") +
          "})",
        "setTimeout(()=>process.exit(99),15000)",
        "console.log('MANAGER_READY')",
      ].join(";\n");
      const install =
        "()=>[{command:process.execPath,args:['-e'," + JSON.stringify(program) + "]}]";
      write(
        "regpick.config.mjs",
        "export default {plugins:[" + managerPlugin("fixture", "()=>true", install) + "]}",
      );
      const child = promisify(execFile)(native, ["add", "deps.json", "--all", "--yes"], {
        cwd,
        timeout: 12000,
        killSignal: "SIGKILL",
      });
      let output = "";
      let cancelled = false;
      child.child.stdout.on("data", (chunk) => {
        output += chunk;
        if (!cancelled && output.includes("MANAGER_READY")) {
          cancelled = child.child.kill("SIGTERM");
        }
      });
      const failed = await child.catch((e) => e);
      assert.equal(cancelled, true, failed.stderr);
      assert.equal(failed.code, 1, failed.stderr);
      assert.match(failed.stderr, /Operation cancelled/);
      assert.equal(readFileSync(join(cwd, "signalled.txt"), "utf8"), "locked");
      if (cooperative) assert.equal(readFileSync(join(cwd, "exit.txt"), "utf8"), "locked");
      assert.equal(existsSync(join(cwd, ".regpick-lock")), false);
      const journal = join(cwd, ".regpick-journal.json");
      assert.equal(JSON.parse(readFileSync(journal, "utf8")).lastCompletedStep, "commit_lockfile");
      const recovered = run(native, "init", "--yes");
      assert.equal(recovered.status, 0, recovered.stderr);
      assert.match(recovered.stdout, /Dependency installation may be incomplete/);
      assert.equal(existsSync(journal), false);
      assert.equal(readFileSync(join(cwd, "starts.txt"), "utf8"), "start");
      assert.equal(readFileSync(join(cwd, "demo.ts"), "utf8"), "export {}");
    }
  },
);

test("reap the project plugin process before running a planned package command", (t) => {
  const { write, cwd, run } = project(t);
  write("package.json", { name: "fixture" });
  write("deps.json", {
    name: "view",
    dependencies: ["pkg"],
    files: [{ target: "view.ts", content: "export {};\n" }],
  });
  const check = [
    "try { process.kill(Number(process.argv[1]), 0); }",
    "catch (e) { if (e.code !== 'ESRCH') throw e;",
    "require('node:fs').writeFileSync('observed.txt','stopped'); }",
  ].join("\n");
  const commands =
    "()=>[{command:process.execPath,args:['-e'," +
    JSON.stringify(check) +
    ",String(process.pid)]}]";
  write(
    "regpick.config.mjs",
    "export default {plugins:[" + managerPlugin("fixture", "()=>true", commands) + "]};",
  );
  const added = run(native, "add", "deps.json", "--all", "--yes");
  assert.equal(added.status, 0, added.stderr);
  assert.ok(existsSync(join(cwd, "observed.txt")), "plugin host still alive at install");
});

test("an unlock failure preserves the command error and never removes a replaced marker", (t) => {
  for (const [command, ...prefix] of [[process.execPath, bin], [native]]) {
    const { cwd, write, run } = project(t);
    write("catalog.json", { name: "demo", files: [{ target: "demo.ts", content: "x" }] });
    write(
      "regpick.config.mjs",
      [
        "import fs from 'node:fs';",
        "const dir = '.regpick-lock/';",
        "const marker = dir + fs.readdirSync(dir)[0];",
        "fs.unlinkSync(marker); fs.mkdirSync(marker);",
        "fs.writeFileSync(marker + '/owner', 'other');",
        "export default {};",
      ].join("\n"),
    );
    const failed = run(command, ...prefix, "add", "catalog.json", "unknown", "--yes");
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stderr, /Unknown components: unknown/);
    assert.match(failed.stderr, /Cannot unlock project/);
    assert.doesNotMatch(failed.stderr, /Is a directory|EISDIR|EPERM/);
    const dir = join(cwd, ".regpick-lock");
    const [marker] = readdirSync(dir);
    assert.equal(readFileSync(join(dir, marker, "owner"), "utf8"), "other");
    assert.ok(!existsSync(join(cwd, "demo.ts")));
  }
});

test("abrupt manager death after the first command preserves partial installs across runtimes", (t) => {
  for (const [install, recover] of [
    [[native], [native]],
    [[native], [process.execPath, bin]],
    [[process.execPath, bin], [native]],
  ]) {
    const { cwd, write, run, compare } = project(t);
    const read = (file) => readFileSync(join(cwd, file), "utf8");
    const journal = ".regpick-journal.json";
    const lock = "regpick.lock.json";
    const args = ["add", "deps.json", "--all", "--portable"];
    write("deps.json", {
      name: "demo",
      files: [{ target: "demo.ts", content: "export const a=1;\n" }],
      dependencies: ["one@1"],
      devDependencies: ["two@2"],
    });
    write("package.json", { name: "fixture", private: true });
    const program = [
      "const fs=require('node:fs');",
      "const stage=process.argv[1];",
      "if (!fs.existsSync('.regpick-lock')) process.exit(14);",
      "fs.appendFileSync('steps.log',stage+' ');",
      "if (stage==='runtime') {",
      "const pkg=JSON.parse(fs.readFileSync('package.json'));",
      "pkg.dependencies={one:'1.0.0'};",
      "fs.writeFileSync('package.json',JSON.stringify(pkg));",
      "} else if (stage==='dev') process.kill(process.pid,'SIGKILL');",
    ].join("\n");
    const commands =
      "()=>['runtime','dev','post'].map(stage=>({command:process.execPath,args:['-e'," +
      JSON.stringify(program) +
      ",stage]}))";
    write(
      "regpick.config.mjs",
      "export default {plugins:[" + managerPlugin("fixture", "()=>true", commands) + "]};",
    );
    const result = run(...install, ...args, "--yes");
    assert.equal(result.status, 1, result.stderr);
    assert.equal(read("steps.log"), "runtime dev ");
    assert.equal(existsSync(join(cwd, ".regpick-lock")), false);
    assert.equal(JSON.parse(read(journal)).lastCompletedStep, "commit_lockfile");
    assert.equal(read("demo.ts"), "export const a=1;\n");
    write("demo.ts", "// local edit\n");
    const snapshot = () => [lock, "demo.ts", "package.json", "steps.log"].map(read);
    const saved = snapshot();
    const recovered = run(...recover, "init", "--yes");
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.match(recovered.stdout, /Dependency installation may be incomplete/);
    assert.equal(existsSync(join(cwd, journal)), false);
    assert.deepEqual(snapshot(), saved);
    compare(...args, "--dry-run");
    const retry = JSON.parse(run(native, ...args, "--dry-run", "--json").stdout);
    assert.deepEqual(retry.packages, { dependencies: [], devDependencies: ["two@2"] });
    assert.deepEqual(retry.components[0].files.details, [{ action: "preserve", path: "demo.ts" }]);
    assert.deepEqual(snapshot(), saved);
  }
});

test("package diagnostics distinguish failed planning from a failed command after publication", (t) => {
  for (const [command, reason] of [
    ["node", /exit code 17/],
    ["regpick-fixture-missing", /ENOENT/],
  ]) {
    const attempts = [];
    for (const prefix of [[process.execPath, bin], [native]]) {
      const { write, cwd, run } = project(t);
      write("manager.cjs", "console.error('manager diagnostic');process.exit(17)");
      write("package.json", { name: "fixture" });
      write("deps.json", {
        name: "demo",
        files: [{ target: "demo.ts", content: "export {}" }],
        dependencies: ["example@1"],
      });
      const configure = (builder) =>
        write(
          "regpick.config.mjs",
          "export default {plugins:[" + managerPlugin("fixture", "()=>true", builder) + "]};",
        );
      configure("()=>{throw Error('private planning notes')}");
      const args = ["add", "deps.json", "--all", "--yes"];
      const preflight = run(...prefix, ...args);
      assert.equal(preflight.status, 1, preflight.stderr);
      assert.doesNotMatch(preflight.stderr, /Regpick saved|may be incomplete|regpick doctor/);
      assert.equal(existsSync(join(cwd, ".regpick-journal.json")), false);
      configure(
        "()=>[" + JSON.stringify({ command, args: ["manager.cjs", "private-argument"] }) + "]",
      );
      const failed = run(...prefix, ...args);
      assert.equal(failed.status, 1, failed.stderr);
      const message = failed.stderr;
      if (command === "node") assert.match(message, /manager diagnostic/);
      assert.match(message, reason);
      assert.match(message, /Regpick saved the component files and regpick.lock.json/);
      assert.match(message, /Keep .regpick-journal.json and any backups/);
      assert.match(message, /regpick doctor/);
      assert.doesNotMatch(message, /manager\.cjs|private-argument|SubprocessError|Cause:/);
      const pending = readFileSync(join(cwd, ".regpick-journal.json"));
      const doctor = run(...prefix, "doctor");
      assert.equal(doctor.status, 1, doctor.stderr);
      assert.match(doctor.stdout + doctor.stderr, /active write.*backups/);
      assert.deepEqual(readFileSync(join(cwd, ".regpick-journal.json")), pending);
      attempts.push(message);
    }
    assert.equal(attempts[1], attempts[0]);
  }
});
