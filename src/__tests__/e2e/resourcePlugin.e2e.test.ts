import { openWriter } from "@/write.js";
import { useProject } from "../helpers/project.js";
import { offlineProject, ready } from "../helpers/sdk.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { cp, mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { beforeEach, expect, it } from "vitest";
import { createRegpick, openProject } from "@/config.js";
import { JOURNAL_NAME, LOCKFILE_NAME } from "@/__tests__/helpers/state.js";
import registrySchema from "../../../regpick.registry.schema.json" with { type: "json" };
import { readResult } from "../helpers/jsonResult.js";
import { interruptAfter, runInterrupted } from "../helpers/interrupt.js";

const example = path.resolve("examples/resource-plugin");
const registry = "./registry.json";
const config = "regpick.config.json";
const plugin = "radius.mjs";
const json = "tokens.json";
const css = "theme.css";
const schema = new Ajv2020({ strict: true }).compile(registrySchema);
const workspace = useProject();
const { read, write, attempt: cli } = workspace;
let cwd: string;
const { plan, apply, commit } = offlineProject(workspace, registry);
const original = async () => {
  for (const file of [css, json])
    expect(await read(file)).toEqual(await readFile(path.join(example, file), "utf8"));
};
const changeRadius = async (value: number) =>
  write(registry, (await read(registry)).replaceAll('"value": 8', '"value": ' + value));

beforeEach(async () => {
  cwd = workspace.cwd;
  await cp(example, cwd, { recursive: true });
});

it("resolves one declaration to two shared members and releases them without the plugin", async () => {
  const add = ready(await plan("add", "button", "card"));
  expect(add.view).toMatchObject({
    cssVariables: [
      { action: "create", name: "--radius", diff: "+ --radius: 8px;", owners: ["button", "card"] },
    ],
    jsonProperties: [
      { action: "create", pointer: "/theme/radius", diff: "+ 8", owners: ["button", "card"] },
    ],
  });
  await original();
  expect(await apply(add.ref)).toMatchObject({ status: "applied" });
  const lock = await read(LOCKFILE_NAME);
  expect(lock).not.toContain("acme:radius");
  expect(JSON.parse(lock)).toMatchObject({
    lockfileVersion: 5,
    components: {
      button: {
        jsonProperties: [{ managed: true, value: 8 }],
        cssVariables: [{ managed: true, value: "8px" }],
      },
    },
  });
  expect(await plan("update", "button", "card")).toMatchObject({ status: "unchanged" });
  await changeRadius(12);
  expect(await plan("update", "button")).toMatchObject({
    status: "error",
    error: { message: expect.stringContaining("Conflicting") },
  });
  const update = ready(await plan("update", "button", "card"));
  expect(await apply(update.ref)).toMatchObject({ status: "applied" });
  expect(await read(css)).toContain("--radius: 12px;");
  expect(JSON.parse(await read(json)).theme.radius).toBe(12);
  await rm(workspace.file(plugin));
  expect((await cli("doctor", "--json")).exitCode).toBe(0);
  expect(await apply(ready(await plan("remove", "card")).ref)).toMatchObject({ status: "applied" });
  expect(await read(css)).toContain("--radius: 12px;");
  expect(await apply(ready(await plan("remove", "button")).ref)).toMatchObject({
    status: "applied",
  });
  await original();
}, 15000);

it("binds both the plugin version and the resolved values to a reviewed plan", async () => {
  const { ref } = ready(await plan("add", "button"));
  const source = await read(plugin);
  await write(plugin, source.replace('version: "1"', 'version: "2"'));
  expect(await apply(ref)).toEqual({ status: "stale" });
  await write(plugin, source.replace('value + "px"', 'value + "em"'));
  expect(await apply(ref)).toEqual({ status: "stale" });
  await original();
  expect(await workspace.files()).not.toContain(LOCKFILE_NAME);
});

it("uses the reference alias, accepts async definitions and retains native declarations", async () => {
  await write(registry, { items: [{ name: "button", path: "other.json" }] });
  await write("other.json", {
    name: "base",
    files: [],
    resources: [{ kind: "acme:radius", value: null }],
    jsonProperties: [{ path: json, pointer: "/active", value: true }],
  });
  await write(
    plugin,
    `import { defineResource } from "regpick/plugin";
    export default defineResource({name:"acme:radius",version:"1",async resolve({component,value}){
      return [{kind:"json-property",path:"tokens.json",pointer:"/"+component,value}];
    }});`,
  );
  const result = ready(await plan("add", "button"));
  expect(result.view).toMatchObject({
    jsonProperties: [
      { pointer: "/active", diff: "+ true" },
      { pointer: "/button", diff: "+ null" },
    ],
  });
});

it("checks each project permission on add and release, independently of author validation", async () => {
  const settings = JSON.parse(await read(config));
  for (const key of ["cssTargets", "jsonTargets"]) {
    await write(config, { ...settings, install: { ...settings.install, [key]: [] } });
    expect(await plan("add", "button")).toMatchObject({
      status: "error",
      error: { message: expect.stringContaining("install." + key) },
    });
    await original();
  }
  expect((await cli("validate", registry, "--json")).exitCode).toBe(0);
  await write(config, settings);
  expect(await apply(ready(await plan("add", "button")).ref)).toMatchObject({ status: "applied" });
  await write(registry, { items: [{ name: "button", files: [] }] });
  await write(config, { install: { jsonTargets: [json] } });
  expect(await plan("update", "button")).toMatchObject({
    status: "error",
    error: { message: expect.stringContaining("install.cssTargets") },
  });
  expect(await read(css)).toContain("--radius: 8px;");
});

it("rejects unknown kinds and duplicate registrations before planning", async () => {
  await write(config, { plugins: [] });
  expect(await plan("add", "button")).toMatchObject({
    status: "error",
    error: { message: expect.stringContaining("Missing resource definition") },
  });
  await write(config, { plugins: ["./radius.mjs", "./radius.mjs"] });
  expect(await plan("add", "button")).toMatchObject({
    status: "error",
    error: { message: expect.stringContaining("Duplicate extension") },
  });
  await original();
});

it.each([
  { kind: "acme:radius", value: 8, managed: true },
  { kind: "acme:radius", value: {} },
  { kind: "regpick:radius", value: 8 },
  { kind: "shadcn:radius", value: 8 },
  { kind: "./radius.mjs", value: 8 },
  { kind: "acme:radius" },
])(
  "rejects malformed or reserved manifest declarations in the schema and runtime %j",
  async (declaration) => {
    const data = { name: "button", files: [], resources: [declaration] };
    expect(schema(data)).toBe(false);
    await write(registry, data);
    expect(await plan("add", "button")).toMatchObject({
      status: "error",
      error: { message: expect.stringContaining("Manifest validation failed") },
    });
  },
);

it.each([
  "[]",
  '[{kind:"file",path:"a.js",content:"x"}]',
  '[{kind:"package",name:"pkg"}]',
  '[{kind:"json-property",path:"tokens.json",pointer:"/ok",value:8,managed:true}]',
  '[{kind:"json-property",path:"package.json",pointer:"/ok",value:8}]',
  '[{kind:"json-property",path:"tokens.json",pointer:"/__proto__",value:8}]',
  '[{kind:"css-variable",path:"../theme.css",selector:":root",name:"--a",value:"1"}]',
  '[{kind:"css-variable",path:"theme.css",selector:"body",name:"--a",value:"1"}]',
  '[{kind:"css-variable",path:"theme.css",selector:":root",name:"--a",value:"url(x)"}]',
  'Promise.reject(new Error("plugin private details"))',
])("rejects unsafe output without leaking plugin errors %s", async (output) => {
  await write(
    plugin,
    `export default {type:"resource",apiVersion:2,name:"acme:radius",version:"1",resolve:()=>${output}}`,
  );
  const result = await plan("add", "button");
  expect(result).toMatchObject({
    status: "error",
    error: { message: expect.stringContaining("acme:radius") },
  });
  expect(JSON.stringify(result)).not.toContain("plugin private details");
  await original();
  expect(await workspace.files()).not.toContain(LOCKFILE_NAME);
});

it("checks duplicate CSS claims during both validation and planning", async () => {
  const claim = {
    kind: "css-variable",
    path: css,
    selector: ":root",
    name: "--radius",
    value: "8px",
  };
  await write(
    plugin,
    `export default {type:"resource",apiVersion:2,name:"acme:radius",version:"1",resolve:()=>${JSON.stringify([claim, claim])}}`,
  );
  expect((await cli("validate", registry, "--json")).stdout).toContain("Duplicate cssVars");
  expect(await plan("add", "button")).toMatchObject({
    status: "error",
    error: { message: expect.stringContaining("Duplicate cssVars") },
  });
});

it("recovers both documents without executing a missing resource module", async () => {
  const stopAt = interruptAfter(json);
  const result = await runInterrupted(stopAt, ["add", registry, "button", "--offline", "--yes"], {
    cwd,
    reject: false,
  });
  expect(result.exitCode, result.stderr).toBe(86);
  expect(await read(css)).toContain("--radius: 8px;");
  expect(await read(json)).toContain('"radius": 8');
  expect(await read(JOURNAL_NAME)).not.toContain("acme:radius");
  await rm(workspace.file(plugin));
  const recovered = await cli("init", "--yes");
  expect(recovered.exitCode, recovered.stderr).toBe(0);
  await original();
  expect(await workspace.files()).not.toContain(JOURNAL_NAME);
  expect(await workspace.files()).not.toContain(LOCKFILE_NAME);
});

it("retries a mixed removal after interrupted restores without losing the reviewed project", async () => {
  const file = "button.ts";
  const catalog = JSON.parse(await read(registry));
  catalog.items[0].files = [{ path: file, target: file, content: "export const id = 1;" }];
  await write(registry, catalog);
  await commit("add", "button", "card");
  await commit("remove", "card");
  const { ref } = ready(await plan("remove", "button"));
  const snapshot = async () => {
    const files = [file, css, json, LOCKFILE_NAME];
    return Object.fromEntries(
      await Promise.all(files.map(async (name) => [name, await read(name)] as const)),
    );
  };
  const before = await snapshot();
  async function interrupt(stop: string, ...args: string[]) {
    const stopAt = interruptAfter(stop);
    const result = await runInterrupted(stopAt, [...args, "--yes"], {
      cwd,
      reject: false,
    });
    expect(result.exitCode, result.stderr).toBe(86);
  }

  // The new lockfile is visible, but its commit marker is not durable yet.
  await interrupt(LOCKFILE_NAME, "remove", "button");
  const pending = await read(JOURNAL_NAME);
  const { backups, lastCompletedStep } = JSON.parse(pending);
  expect(lastCompletedStep).toBe("commit_files");
  const targets: string[] = backups.map((b: { path: string }) => b.path);
  expect([...targets].sort()).toEqual([file, css, json].sort());
  expect(await apply(ref)).toEqual({ status: "recovery_required" });
  expect(await workspace.files()).not.toContain(file);
  expect((await workspace.lock()).components).toEqual({});
  await original();

  // A local edit must stop the entire rollback before restoring even one backup.
  const removed = await read(json);
  await write(json, removed + " ");
  const blocked = await cli("init", "--yes");
  expect(blocked.exitCode).toBe(1);
  expect(blocked.stderr + blocked.stdout).toMatch(/file has changed since installation/i);
  expect(await read(json)).toBe(removed + " ");
  expect(await read(css)).toBe(await readFile(path.join(example, css), "utf8"));
  expect(await workspace.files()).not.toContain(file);
  expect((await workspace.lock()).components).toEqual({});
  expect(await read(JOURNAL_NAME)).toBe(pending);
  await write(json, removed);

  for (const target of [...targets, LOCKFILE_NAME]) {
    await interrupt(target, "init");
    expect(await read(target)).toBe(before[target]);
    expect(await read(JOURNAL_NAME)).toBe(pending);
  }
  const recovered = await cli("init", "--yes");
  expect(recovered.exitCode, recovered.stderr).toBe(0);
  expect(await snapshot()).toEqual(before);
  const restored = await workspace.files();
  expect(restored).not.toContain(JOURNAL_NAME);
  expect(restored.filter((name) => name.endsWith(".tmp"))).toEqual([]);
  expect(await apply(ref)).toMatchObject({ status: "applied" });
  expect(await workspace.files()).not.toContain(file);
  expect((await workspace.lock()).components).toEqual({});
  await original();
}, 20000);

it("tracks existing members alongside a verified source file without taking ownership", async () => {
  const component = JSON.parse(await read(registry)).items[0];
  const file = { path: "button.ts", target: "button.ts", content: "export const id = 1;" };
  await write(file.target, file.content);
  await write(registry, { items: [{ ...component, files: [file] }] });
  expect(await plan("track", "button")).toMatchObject({
    status: "error",
    error: { message: expect.stringContaining("Tracking requires matching") },
  });
  const style = ":root { --radius: 8px; }\n";
  const data = '{"theme":{"radius":8}}';
  await write(css, style);
  await write(json, data);
  const track = ready(await plan("track", "button"));
  expect(track.view).toMatchObject({
    cssVariables: [{ action: "keep_existing" }],
    jsonProperties: [{ action: "keep_existing" }],
  });
  expect(await apply(track.ref)).toMatchObject({ status: "applied" });
  expect(await apply(ready(await plan("remove", "button")).ref)).toMatchObject({
    status: "applied",
  });
  expect(await read(css)).toBe(style);
  expect(await read(json)).toBe(data);
});

it("keeps local edits and blocks the complete update even with overwrite", async () => {
  expect(await apply(ready(await plan("add", "button")).ref)).toMatchObject({ status: "applied" });
  await changeRadius(12);
  const edited = (await read(css)).replace("8px", "10px");
  const before = await read(json);
  await write(css, edited);
  const update = await cli("update", "--overwrite", "--yes", "--offline");
  expect(update.exitCode).not.toBe(0);
  expect(update.stdout + update.stderr).toContain("Local CSS");
  expect(await read(json)).toBe(before);
  expect(await read(css)).toBe(edited);
  const removal = ready(await plan("remove", "button"));
  expect(removal.view).toMatchObject({
    cssVariables: [{ action: "keep_modified" }],
    jsonProperties: [{ action: "delete" }],
  });
  expect(await apply(removal.ref)).toMatchObject({ status: "applied" });
  expect(await read(css)).toBe(edited);
});

it("combines an inline v2 definition and a v1 source in a trusted project config", async () => {
  await rm(workspace.file(config));
  await write(
    "regpick.config.mjs",
    `
    import { defineConfig } from "regpick";
    import { defineResource,defineSource } from "regpick/plugin";
    export default defineConfig({install:{jsonTargets:["tokens.json"]},plugins:[
      defineSource({name:"catalog",scheme:"acme",version:"1",load:async()=>JSON.stringify({
        items:[{name:"button",files:[],resources:[{kind:"acme:radius",value:6}]}]
      })}),
      defineResource({name:"acme:radius",version:"1",resolve:({value})=>[
        {kind:"json-property",path:"tokens.json",pointer:"/theme/radius",value}
      ]})
    ]});`,
  );
  const result = await cli("add", "acme://catalog", "button", "--offline", "--yes");
  expect(result.exitCode, result.stderr).toBe(0);
  expect(JSON.parse(await read(json)).theme.radius).toBe(6);
  const preview = JSON.parse(
    (await cli("update", "--offline", "--diff", "--explain", "--json")).stdout,
  );
  expect(preview.provenance[0].plugins).toMatchObject([
    { type: "source", name: "catalog", version: "1", apiVersion: 1 },
    { type: "resource", name: "acme:radius" },
  ]);
});

it("does not interpret native resource definitions in a shadcn namespace", async () => {
  await write("components.json", {
    tailwind: { css: "./theme.css", cssVariables: true },
    aliases: { components: "@/components", utils: "@/lib/utils" },
    registries: { "@acme": "r/{name}.json" },
  });
  await write("tsconfig.json", { compilerOptions: { paths: { "@/*": ["src/*"] } } });
  await mkdir(workspace.file("r"));
  await write("r/button.json", {
    name: "button",
    type: "registry:ui",
    files: [],
    resources: [{ kind: "acme:radius", value: 8 }],
  });
  const result = await cli("add", "@acme/button", "--offline", "--yes");
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout + result.stderr).toContain("Invalid shadcn item @acme/button");
  await original();
});

it("reports resource origins for current and changed components without exporting local details", async () => {
  const { reviewProvenance, summarizeProvenance, comparePluginVersions } =
    await import("@/review.js");
  await apply(ready(await plan("add", "button", "card")).ref);
  const preview = async () =>
    JSON.parse((await cli("update", "--offline", "--diff", "--explain", "--json")).stdout);
  const current = await preview();
  const local = reviewProvenance(current);
  expect(local).toHaveLength(2);
  expect(local?.[0]).toMatchObject({
    changed: false,
    plugins: [
      {
        name: "acme:radius",
        type: "resource",
        apiVersion: 2,
        version: "1",
        target: { kind: "json-property", path: json, pointer: "/theme/radius" },
      },
      { target: { kind: "css-variable", path: css, selector: ":root", name: "--radius" } },
    ],
  });
  const a = summarizeProvenance(current);
  expect(a?.plugins).toHaveLength(1);
  expect(JSON.stringify(a)).not.toMatch(/acme|radius|button|card|\.json|\.css/);
  expect(JSON.stringify(local)).not.toContain('"value"');
  expect(comparePluginVersions([a, a]).ok).toBe(true);
  await changeRadius(12);
  await write(plugin, (await read(plugin)).replace('version: "1"', 'version: "2"'));
  const next = await preview();
  expect(reviewProvenance(next)?.map((o) => o.changed)).toEqual([true, true]);
  const b = summarizeProvenance(next);
  expect(comparePluginVersions([a, b])).toEqual({
    ok: false,
    incomplete: [],
    differentPluginIds: [a?.plugins[0].id],
  });
  expect(summarizeProvenance({ ...next, provenance: undefined })).toBeUndefined();
  expect(
    summarizeProvenance({ ...next, provenance: [next.provenance[0], next.provenance[0]] }),
  ).toBeUndefined();
  expect(
    comparePluginVersions([a, undefined, { version: 1, plugins: [...a!.plugins, ...a!.plugins] }]),
  ).toMatchObject({ ok: false, incomplete: [1, 2] });
  expect(comparePluginVersions([]).ok).toBe(false);
}, 15000);

it("explains current and pending updates without applying or changing the JSON plan", async () => {
  await apply(ready(await plan("add", "button", "card")).ref);
  const snapshot = () => Promise.all([css, json, LOCKFILE_NAME].map(read));
  const before = await snapshot();
  const current = await cli("update", "--explain", "--offline");
  expect(current.exitCode, current.stderr).toBe(0);
  expect(current.stdout).toContain("2 components · 0 pending · 1 plugin");
  expect(current.stdout).toMatch(/current +button/);
  await changeRadius(12);
  const pending = await cli("update", "--explain", "--yes", "--offline");
  expect(pending.exitCode, pending.stderr).toBe(0);
  expect(pending.stdout).toContain("2 components · 2 pending · 1 plugin");
  expect(pending.stdout).toMatch(/pending +card/);
  expect(pending.stdout).toContain("resource acme:radius@1 (API v2)");
  expect(pending.stdout).toContain("theme.css :root --radius");
  expect(pending.stdout).toContain("tokens.json /theme/radius");
  expect(pending.stdout).not.toMatch(/registry\.json|12px/);
  const plain = await createRegpick({ cwd, offline: true }).planUpdate();
  const explained = await cli("update", "--explain", "--offline", "--json");
  expect(explained.exitCode).toBe(0);
  const { provenance, ...view } = JSON.parse(explained.stdout);
  expect(provenance).toHaveLength(2);
  expect(view).toEqual(plain);
  expect(pending.stdout).toContain(view.planId);
  const check = await cli("update", "--explain", "--check", "--diff", "--offline");
  expect(check.exitCode).toBe(1);
  expect(check.stdout).toContain("12px");
  expect(await snapshot()).toEqual(before);
}, 15000);

it("reviews a mixed selection before any answers without leaking values or authorizing writes", async () => {
  const project = openProject({ cwd, offline: true });
  const request = { kind: "add", registry, components: ["button", "card"] } as const;
  const items = JSON.parse(await read(registry)).items;
  for (const item of items) {
    const path = item.name + ".ts";
    item.files = [{ path, target: path, content: "private-registry" }];
    item.dependencies = ["react@^18.0.0"];
    await write(path, "private-local");
  }
  await write(registry, { items });
  await write("package.json", { dependencies: { react: "17.0.2" } });
  await write(css, ":root { --radius: 12345px !important; }");
  await write(json, { theme: { radius: 12345 } });
  const report = await project.reviewConflicts(request);
  if (report.status !== "reviewed" || !report.draft) throw new Error(JSON.stringify(report));
  expect(report).toMatchObject({
    version: 1,
    total: 5,
    counts: { file: 2, "css-variable": 1, "json-property": 1, package: 1 },
    unverifiedPackages: [],
  });
  const owners = ["button", "card"];
  expect(report.conflicts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "css-variable",
        path: css,
        selector: ":root",
        name: "--radius",
        reason: "important",
        owners,
        position: { line: 1, column: 9 },
      }),
      {
        kind: "json-property",
        path: json,
        pointer: "/theme/radius",
        reason: "local_value",
        owners,
      },
      { kind: "package", name: "react", reason: "incompatible", owners },
    ]),
  );
  expect(report).not.toHaveProperty("ref");
  expect(JSON.stringify(report)).not.toMatch(/12345px|"radius":12345|private-|17\.0\.2/);
  const args = ["conflicts", "add", registry, "button", "card", "--offline"];
  const ci = await cli(...args, "--json", "--check");
  expect(ci.exitCode).toBe(2);
  expect(readResult(ci.stdout)).toEqual({
    schemaVersion: 1,
    command: "conflicts",
    operation: "add",
    status: "reviewed",
    total: report.total,
    counts: report.counts,
    conflicts: report.conflicts,
    unverifiedPackages: [],
  });
  const human = await cli(...args);
  expect(human.exitCode).toBe(0);
  expect(human.stdout).toContain("5 conflicts");
  expect(human.stdout).toContain(css + ":1:9");
  expect(human.stdout).toContain("/theme/radius");
  expect(human.stdout).toContain("react");
  expect(human.stdout).not.toMatch(/12345|private-|17\.0\.2/);
  const ids = report.draft.questions.map((q) => q.id);
  const answers = [{ ids, choice: "registry" }] as const;
  expect(await project.resolve(report.draft, answers)).toMatchObject({ status: "error" });
  expect(await read("button.ts")).toBe("private-local");
  expect(await read(json)).toContain("12345");
  expect(await read(css)).toContain("12345px");
  expect(await workspace.files()).not.toContain(LOCKFILE_NAME);
  await write(css, ":root {}");
  await write(json, { theme: {} });
  expect(await project.resolve(report.draft, answers)).toMatchObject({
    status: "error",
    error: { message: expect.stringContaining("Dependency conflict") },
  });
  await write("package.json", { dependencies: { react: "18.0.0" } });
  const plan = ready(await project.resolve(report.draft, answers));
  expect(await apply(plan.ref)).toMatchObject({ status: "applied" });
  expect(await read("button.ts")).toBe("private-registry");
  expect(await project.reviewConflicts({ kind: "update" })).toMatchObject({
    total: 0,
    conflicts: [],
  });
}, 15000);

it("reports each disputed shared requirement once and keeps planning strict", async () => {
  await apply(ready(await plan("add", "button", "card")).ref);
  await changeRadius(12);
  const project = openProject({ cwd, offline: true });
  const request = { kind: "update", components: ["button"] } as const;
  const report = await project.reviewConflicts(request);
  if (report.status !== "reviewed") throw new Error(JSON.stringify(report));
  expect(report.total).toBe(2);
  expect(report.draft).toBeUndefined();
  for (const row of report.conflicts)
    expect(row).toMatchObject({ owners: ["button", "card"], reason: "differing_requirements" });
  expect(await project.plan(request)).toMatchObject({ status: "error" });
  await write(css, ":root { --radius: 13px; }");
  await write(json, { theme: {} });
  expect(await project.reviewConflicts({ kind: "update" })).toMatchObject({
    conflicts: expect.arrayContaining([
      expect.objectContaining({ kind: "css-variable", reason: "modified" }),
      expect.objectContaining({ kind: "json-property", reason: "missing" }),
    ]),
  });
  await write(json, "{");
  expect(await project.reviewConflicts({ kind: "update" })).toMatchObject({ status: "error" });
});

it("keeps target consent and input validation in read-only conflict reviews", async () => {
  const project = openProject({ cwd, offline: true });
  const request = { kind: "add", registry, components: ["button"] } as const;
  const invalid = { ...request, candidate: "local.json" };
  expect(await project.reviewConflicts(invalid)).toMatchObject({ status: "error" });
  await write(config, { plugins: ["./radius.mjs"] });
  expect(await project.reviewConflicts(request)).toMatchObject({
    status: "error",
    error: { message: expect.stringContaining("Targets") },
  });
  await original();
});

it("checks only selected update conflicts and leaves a clean pending update at exit zero", async () => {
  await apply(ready(await plan("add", "button", "card")).ref);
  await changeRadius(12);
  const snapshot = () => Promise.all([css, json, LOCKFILE_NAME, registry].map(read));
  const before = await snapshot();
  const args = [
    "conflicts",
    "update",
    "--offline",
    "--json",
    "--check",
    "--merge",
    "--registry",
    registry,
  ];
  const clean = await cli(...args);
  expect(clean.exitCode).toBe(0);
  expect(readResult(clean.stdout)).toMatchObject({ operation: "update", total: 0 });
  for (const selection of [["button"], ["--exclude", "card"]]) {
    const selected = await cli(...args, ...selection);
    expect(selected.exitCode).toBe(2);
    expect(readResult(selected.stdout)).toMatchObject({
      total: 2,
      counts: { "css-variable": 1, "json-property": 1 },
    });
  }
  expect(await snapshot()).toEqual(before);
  await write(json, "{");
  const invalid = await cli(...args);
  expect(invalid.exitCode).toBe(1);
  expect(readResult(invalid.stdout)).toMatchObject({ status: "error" });
});

it("rejects ambiguous selections and write flags before reviewing conflicts", async () => {
  for (const args of [
    ["add", registry],
    ["update", "button", "--exclude", "button"],
    ["update", "--overwrite"],
    ["add", registry, "button", "--yes"],
  ]) {
    const result = await cli("conflicts", ...args, "--json");
    expect(result.exitCode).toBe(1);
    expect(readResult(result.stdout)).toMatchObject({
      status: "error",
      error: { code: "ValidationError" },
    });
  }
  expect(await workspace.files()).not.toContain(LOCKFILE_NAME);
});

it("locates a missing resolver by declaration index", async () => {
  const data = JSON.parse(await read(registry));
  data.items[0].resources.push({ kind: "acme:unknown", value: 1 });
  await write(registry, data);
  expect((await cli("validate", registry, "--json")).stdout).toContain("button resources[1]");
  await original();
});

it.each([
  ["throw new Error('private-detail')", "failed for button resources[0]"],
  ["return []", "must resolve to valid JSON properties or CSS variables"],
])("stops a failed resolver before writing (%s)", async (body, diagnostic) => {
  await write(
    plugin,
    `export default {type:"resource",apiVersion:2,name:"acme:radius",version:"1",async resolve(){${body}}}`,
  );
  const result = await plan("add", "button");
  expect(result).toMatchObject({
    status: "error",
    error: { code: "RegistryError", message: expect.stringContaining(diagnostic) },
  });
  expect(JSON.stringify(result)).not.toContain("private-detail");
  await original();
  expect(await workspace.files()).not.toContain(LOCKFILE_NAME);
});

async function documentFixture() {
  await workspace.command("add", "registry.json", "--all", "--yes");
  await write(
    "registry.json",
    (await read("registry.json")).replaceAll('"value": 8', '"value": 12'),
  );
  await write("theme.css", ":root { --radius: 9px !important; --other: 1px; }");
  await write("tokens.json", '{"theme":{"radius":9,"spacing":4.00},"private":"hidden"}');
}

// Eight sequential calls start isolated Rust and Node processes before teardown.
it("replays CSS and JSON answers and refuses both drafts and approvals after an edit", async () => {
  await documentFixture();
  const project = openProject({ cwd });
  const request = { kind: "update", reviewDocuments: true } as const;
  const draft = await project.plan(request);
  if (draft.status !== "needs_decision" || !draft.documents) throw new Error(JSON.stringify(draft));
  expect(draft.questions).toEqual([]);
  expect(await project.reviewConflicts(request)).toMatchObject({ draft });
  expect(JSON.stringify(draft)).not.toContain("hidden");
  const [css, json] = draft.documents;
  const first = await project.resolve(draft, [{ id: css.id, choice: "local" }]);
  if (first.status !== "needs_decision") throw new Error(JSON.stringify(first));
  expect(first.documents).toEqual([json]);
  const answer = { id: json.id, choice: "registry" } as const;
  const ready = await project.resolve(first, [answer]);
  if (ready.status !== "ready") throw new Error(JSON.stringify(ready));
  const original = await read("tokens.json");
  await write("tokens.json", original + "\n");
  expect(await project.resolve(first, [answer])).toEqual({ status: "stale" });
  const apply = () => openWriter({ cwd }).apply(ready.ref, { project: true, packages: "deny" });
  expect(await apply()).toEqual({ status: "stale" });
  await write("tokens.json", original);
  expect(await apply()).toMatchObject({ status: "applied" });
  expect(await read("theme.css")).toContain("9px !important");
  expect(await read("tokens.json")).toBe(original.replace("9", "12"));
}, 15000);

it("rechecks the active document owners after a skip and rejects forged choices", async () => {
  await documentFixture();
  const project = openProject({ cwd });
  const draft = await project.plan({ kind: "update", reviewDocuments: true });
  if (draft.status !== "needs_decision" || !draft.documents) throw new Error(JSON.stringify(draft));
  const [css, json] = draft.documents;
  const skipped = await project.resolve(draft, [
    { id: css.id, choice: "registry" },
    { id: json.owners[0].id, choice: "skip-component" },
  ]);
  if (skipped.status !== "needs_decision" || !skipped.documents)
    throw new Error(JSON.stringify(skipped));
  expect(skipped.documents[0].allowRegistry).toBe(false);
  const old = skipped.documents[0];
  const forged = { ...skipped, documents: [{ ...old, allowRegistry: true }] } as const;
  expect(await project.resolve(forged, [{ id: old.id, choice: "registry" }])).toMatchObject({
    status: "error",
  });
  expect(
    await project.resolve(skipped, [{ id: old.owners[0].id, choice: "skip-component" }]),
  ).toMatchObject({ status: "unchanged" });
  expect(await read("theme.css")).toContain("9px !important");
});
