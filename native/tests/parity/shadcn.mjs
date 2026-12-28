import assert from "node:assert/strict";
import { readFileSync, existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { bin, native, project, hash } from "./project.mjs";

function shadcn(t) {
  const projectTools = project(t);
  const { cwd, write } = projectTools;
  mkdirSync(join(cwd, "r"));
  mkdirSync(join(cwd, "new-york-v4"));
  const config = {
    rsc: false,
    tsx: true,
    tailwind: { config: "", css: "./ui.css", cssVariables: true },
    aliases: { components: "~/blocks", utils: "~/shared/cn", lib: "~/lib", hooks: "~/hooks" },
    registries: { "@team": { url: "./r/{name}.json" }, "@shadcn": "{style}/{name}.json" },
  };
  write("components.json", config);
  write("tsconfig.json", '// comments\n{"compilerOptions":{"paths":{"~/*":["./src/*"],},},}');
  const sheet =
    "\ufeff@layer base {\r\n  :root {\r\n    /* private */\r\n    --other: 2rem\r\n  }\r\n  .dark {}\r\n}\r\n@theme static inline { @keyframes k { from { --b: red; } } }\r\n";
  write("ui.css", sheet);
  const ui = (name, content) => ({
    name,
    type: "registry:ui",
    files: [{ type: "registry:ui", path: "ui/" + name + ".tsx", content }],
  });
  const button = ui("button", 'import { cn } from "cn"\nexport const Button=cn("b")\n');
  write("new-york-v4/button.json", button);
  const card = (size) => ({
    ...ui(
      "card",
      '"use client";\n\nimport {Button} from "@/registry/new-york/button"\nimport {cn} from "@/lib/utils"\nexport const card=cn("card")\n',
    ),
    registryDependencies: ["button"],
    cssVars: { dark: { fg: "#fff" }, theme: { b: "blue" }, light: { radius: size } },
  });
  write("r/card.json", card("8px"));
  write("r/registry.json", {
    items: [
      { name: "card", type: "registry:ui", files: [{ path: "missing.tsx", type: "registry:ui" }] },
    ],
  });
  return { ...projectTools, ui, config, sheet, card, button };
}

test("shadcn namespaces, compiler paths, candidate edges, RSC and CSS preserve ownership", (t) => {
  const { write, cwd, run, compare, card, sheet } = shadcn(t);
  const apply = (...args) => {
    const cmd = run(native, ...args, "--yes", ...(args[0] === "remove" ? [] : ["--offline"]));
    assert.equal(cmd.status, 0, cmd.stderr);
  };
  compare("list", "@team");
  compare("list", "@team/card");
  compare("validate", "@team", "--offline");
  compare("add", "@team", "--all", "--diff", "--offline");
  compare("add", "@team", "card", "--diff");
  compare("add", "@team/card", "--diff");
  apply("add", "@team/card", "--save-base");
  const content = readFileSync(join(cwd, "src/blocks/ui/card.tsx"), "utf8");
  assert.match(content, /~\/blocks\/ui\/button/);
  assert.doesNotMatch(content, /use client/);
  assert.match(readFileSync(join(cwd, "src/blocks/ui/button.tsx"), "utf8"), /~\/shared\/cn/);
  compare("status");
  compare("doctor", "--bases");
  compare("update", "--diff");
  write("r/card.json", card("12px"));
  compare("update", "--registry", "@team", "--explain", "--diff");
  compare("update", "--registry", "@team", "--exclude", "@shadcn/button", "--diff");
  write("candidate.json", { items: [card("14px")], regpickRegistry: "@team" });
  compare("update", "--registry", "@team", "--candidate", "candidate.json", "--check", "--diff");
  compare(
    "update",
    "--registry",
    "@team",
    "--candidate",
    "candidate.json",
    "--exclude",
    "@shadcn/button",
    "--diff",
  );
  const candidate = JSON.parse(
    run(
      native,
      "update",
      "--registry",
      "@team",
      "--candidate",
      "candidate.json",
      "--json",
      "--diff",
    ).stdout,
  );
  assert.equal(candidate.externalDependencies[0].status, "resolved");
  rmSync(join(cwd, "new-york-v4/button.json"));
  const retained = JSON.parse(
    run(
      native,
      "update",
      "--registry",
      "@team",
      "--candidate",
      "candidate.json",
      "--exclude",
      "@shadcn/button",
      "--json",
      "--diff",
    ).stdout,
  );
  assert.equal(retained.externalDependencies[0].status, "retained");
  apply("update", "--registry", "@team", "--exclude", "@shadcn/button");
  assert.match(readFileSync(join(cwd, "ui.css"), "utf8"), /--radius: 12px;/);
  compare("remove", "card", "--registry", "@team", "--dry-run");
  apply("remove", "card", "--registry", "@team");
  assert.equal(readFileSync(join(cwd, "ui.css"), "utf8"), sheet);
});

test("shadcn fails closed on unsafe endpoints, imports, declarations and inheritance", (t) => {
  const { write, cwd, run, compare, config, card, ui } = shadcn(t);
  for (const template of [
    "../r/{name}.json",
    "https://user:pw@example.invalid/{name}.json",
    "https://{name}.example.invalid/a.json",
    { url: "r/{name}.json", headers: {} },
  ]) {
    write("components.json", { ...config, registries: { "@team": template } });
    compare("add", "@team/card", "--diff", "--offline");
    assert.notEqual(run(native, "add", "@team/card", "--offline", "--yes").status, 0);
  }
  write("components.json", config);
  for (const raw of [
    card("url(x)"),
    ui("bad", ""),
    { ...card("8px"), registryDependencies: ["https://example.invalid/x"] },
    ui("card", 'import "@/components/ui/missing"'),
  ]) {
    write("r/card.json", raw);
    compare("add", "@team/card", "--diff", "--offline");
    assert.notEqual(run(native, "add", "@team/card", "--offline", "--yes").status, 0);
  }
  write("r/card.json", card("8px"));
  for (const cfg of [
    { extends: "./tsconfig" },
    { extends: "../tsconfig" },
    { compilerOptions: { paths: { "~/*": ["../shared/*"] } } },
  ]) {
    write("tsconfig.json", cfg);
    compare("add", "@team/card", "--diff", "--offline");
  }
  assert.equal(existsSync(join(cwd, "regpick.lock.json")), false);
});

test("shadcn tracks a kept client directive only with Git evidence", (t) => {
  const { write, cwd, run, compare, ui } = shadcn(t);
  const original = '"use client";\n\nexport const item = 1;\n';
  const file = "src/blocks/ui/row.tsx";
  write("r/row.json", ui("row", original));
  mkdirSync(join(cwd, "src/blocks/ui"), { recursive: true });
  write(file, original);
  compare("track", "@team/row", "--diff", "--offline");
  let report = JSON.parse(run(native, "track", "@team/row", "--diff", "--json").stdout);
  assert.equal(report.components[0].files[0].needsInstallationCommit, true);
  const git = (...args) => {
    const cmd = run(
      "git",
      "-c",
      "user.name=parity",
      "-c",
      "user.email=parity@example.test",
      ...args,
    );
    assert.equal(cmd.status, 0, cmd.stderr);
  };
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "installation");
  write(file, original + "// local\n");
  compare("track", "@team/row", "--from", "HEAD", "--diff", "--offline");
  const result = run(native, "track", "@team/row", "--from", "HEAD", "--yes", "--offline");
  assert.equal(result.status, 0, result.stderr);
  compare("status");
  compare("track", "@team/row", "--diff");
  write("r/row.json", ui("row", original.replace("1", "2")));
  compare("update", "--merge", "--diff");
  const state = JSON.parse(readFileSync(join(cwd, "regpick.lock.json"), "utf8"));
  assert.deepEqual(state.components["@team/row"].files[0].shadcnTransform, { useClient: "keep" });
});

test("shadcn schema validation is offline, data-only and redacts private keys", (t) => {
  const { compare, write, run } = project(t);
  write("regpick.config.mjs", "throw new Error('schema validation must not load this')");
  const item = {
    name: "button",
    type: "registry:ui",
    files: [{ type: "registry:ui", path: "ui/button.tsx" }],
  };
  const check = (...args) => compare("validate", "build.json", "--format", "shadcn", ...args);
  check();
  for (const document of [
    item,
    { name: "acme", items: [item] },
    { ...item, type: "registry:none" },
    { ...item, files: [{ type: "registry:page", path: "x.ts" }] },
    { items: [{ ...item, type: "registry:font" }] },
    { ...item, envVars: { SECRET_KEY: 5 }, css: { "#private": { key: [] } } },
    { items: [{ ...item, cssVars: { light: { private: 25 } } }] },
    { ...item, style: "default", font: {} },
    { items: [{}] },
    7,
    {},
    '{"name":"a","name":"b"}',
    Buffer.from([255]),
    { items: [], include: ["url"] },
  ]) {
    write("build.json", document);
    check();
  }
  check("--registry", "@scope");
  compare("validate", "https://example.invalid/build.json", "--format", "shadcn");
  write("build.json", { ...item, envVars: { SECRET_KEY: 2 } });
  const result = run(native, "validate", "build.json", "--format", "shadcn", "--json");
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout, /SECRET_KEY/);
});

function publication(t) {
  const p = project(t);
  mkdirSync(join(p.cwd, "r"));
  p.write(
    "regpick.config.mjs",
    "throw new Error('must not evaluate project code when authoring shadcn builds')",
  );
  const item = (name, content = "export const size=12\n", registryDependencies = []) => ({
    name,
    type: "registry:ui",
    registryDependencies,
    files: [{ type: "registry:ui", path: "ui/" + name + ".tsx", content }],
  });
  const build = (items, name = "acme", extra = {}) => {
    const index = items.map(({ files, ...fields }) => ({
      ...fields,
      ...(files && { files: files.map(({ content: _content, ...f }) => f) }),
    }));
    p.write("r/registry.json", { name, homepage: "https://example.org", items: index, ...extra });
    for (const entry of items) p.write("r/" + entry.name + ".json", entry);
  };
  const check = (...args) => {
    p.compare("validate", "r", "--format", "shadcn", ...args);
    return JSON.parse(
      p.run(native, "validate", "r", "--format", "shadcn", "--json", ...args).stdout,
    );
  };
  const pack = (...args) => {
    const call = (cmd, dest) =>
      p.run(...cmd, "pack", "r", dest, "--force", "--format", "shadcn", ...args);
    const js = call([process.execPath, bin], "js.json");
    const rs = call([native], "rs.json");
    assert.equal(js.status, 0, js.stderr + js.stdout);
    assert.equal(rs.status, 0, rs.stderr + rs.stdout);
    assert.deepEqual(readFileSync(join(p.cwd, "rs.json")), readFileSync(join(p.cwd, "js.json")));
    return rs;
  };
  return { ...p, item, build, check, pack };
}

test("shadcn builds validate standalone roots and publish byte-identical selected candidates", (t) => {
  const { write, cwd, run, item, build, check, pack } = publication(t);
  const base = item("button"),
    dialog = item("dialog", 'import "@/registry/style/ui/button"');
  build([dialog, base, item("command", 'export * from "./dialog"', ["dialog"])], "shadcn/ui");
  write("release.json", "previous");
  const blocked = check();
  assert.equal(blocked.status, "issues_found");
  assert.deepEqual(blocked.build.blocked, ["@shadcn/command", "@shadcn/dialog"]);
  assert.equal(run(native, "pack", "r", "--force", "--format", "shadcn").status, 1);
  assert.equal(readFileSync(join(cwd, "release.json"), "utf8"), "previous");
  dialog.registryDependencies = ["@acme/button", "@icons/star"];
  dialog.version = "1.0.0";
  dialog.cssVars = { dark: { z: "black", a: "white" }, light: { fg: "oklch(0.7 0.1 80)" } };
  build([dialog, base, item("invalid", "const a =")]);
  check();
  const selection = ["--select", "@acme/dialog,button"];
  const result = check(...selection);
  assert.equal(result.status, "ok");
  assert.equal(result.componentCount, 2);
  pack(...selection);
  assert.equal(hash(readFileSync(join(cwd, "rs.json"))), result.build.candidateId);
  const old = readFileSync(join(cwd, "r/button.json"));
  assert.equal(
    run(native, "pack", "r", "r/button.json", "--force", "--format", "shadcn", ...selection).status,
    1,
  );
  assert.deepEqual(readFileSync(join(cwd, "r/button.json")), old);
  check("--registry", "@scope", "--select", "@acme/dialog");
  build([item("a", 'import "@/components/ui/button"', ["button", "@icons/star"])]);
  assert.equal(check("--offline").build.externalImports.length, 1);
  pack();
});

test("shadcn builds group cycles, conflicts, missing providers and stale inline artifacts", (t) => {
  const { item, build, write, check, pack, cwd } = publication(t);
  build([
    item("a", "", ["@acme/b"]),
    item("b", "", ["@acme/a"]),
    item("c", "", ["@acme/b"]),
    item("d", "", ["@acme/missing"]),
    item("e", 'import "@/registry/wrong/bad/path"'),
    item("f", "", ["https://example.invalid/PRIVATE"]),
    { ...item("g"), envVars: { PRIVATE: "SECRET" } },
  ]);
  const issues = check();
  assert.doesNotMatch(JSON.stringify(issues), /PRIVATE|SECRET/);
  const provider = { ...item("aaa"), dependencies: ["a@^1"], cssVars: { light: { bg: "black" } } };
  const duplicate = {
    ...item("bbb"),
    dependencies: ["a@^2"],
    cssVars: { light: { bg: "red" } },
    files: provider.files,
  };
  build([
    provider,
    duplicate,
    item("c", "", ["@acme/aaa", "@acme/bbb"]),
    item("d", 'import "./aaa"'),
  ]);
  check();
  const pkg = { name: "pkg", type: "registry:item", dependencies: ["react@19"] };
  build([pkg, { name: "collection", type: "registry:item", registryDependencies: ["@acme/pkg"] }]);
  check();
  pack();
  build(
    ["absent", "bad", "different", "file", "graph", "inline", "props", "url", "valid"].map((n) =>
      item(n),
    ),
  );
  rmSync(join(cwd, "r/absent.json"));
  write("r/bad.json", '{"broken":"PRIVATE');
  write("r/different.json", item("another"));
  write("r/file.json", {
    ...item("file"),
    files: [{ path: "stale.tsx", type: "registry:ui", content: "PRIVATE" }],
  });
  write("r/graph.json", item("graph", "", ["@acme/valid"]));
  write("r/inline.json", {
    ...item("inline"),
    files: [{ path: "ui/inline.tsx", type: "registry:ui" }],
  });
  write("r/props.json", { ...item("props"), envVars: { PRIVATE: { value: "PRIVATE" } } });
  write("r/url.json", {
    ...item("url"),
    files: [{ ...item("url").files[0], url: "https://example.org/PRIVATE" }],
  });
  const report = check();
  assert.equal(report.issues.length, 8);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE/);
  build([item("normal")]);
  symlinkSync("normal.json", join(cwd, "r/link.json"));
  write("r/registry.json", { name: "acme", items: [item("link")] });
  check();
  for (const props of [
    { items: [] },
    { items: [item("../path")] },
    { items: [item("card"), item("CARD")] },
    { items: [item("registry")] },
    { include: ["other.json"] },
    { pagination: { offset: 0, total: 2, hasMore: true } },
    { name: "Bad Namespace" },
  ]) {
    build([item("ok")], "acme", props);
    assert.equal(check().status, "error");
  }
});

test("validate checks CSS member claims across the entire shadcn registry", (t) => {
  const { write, card, ui, compare, run } = shadcn(t);
  const first = card("1rem"),
    second = { ...ui("side", "export const x = true"), cssVars: { light: { radius: "2rem" } } };
  write("r/side.json", second);
  write("r/registry.json", { items: [first, second] });
  compare("validate", "@team", "--offline");
  const report = JSON.parse(run(native, "validate", "@team", "--offline", "--json").stdout);
  assert.equal(report.status, "issues_found");
  assert.match(report.issues[0].message, /Conflicting cssVars requirements/);
});

test("inherited JSONC locations bind Rust and npm approvals in both directions", (t) => {
  const { write, cwd, run, compare, ui } = shadcn(t);
  mkdirSync(join(cwd, "config"));
  write("tsconfig.json", { extends: "./config/app" });
  write("config/app.json", { extends: "./base.json" });
  const base = '// shared aliases\n{"compilerOptions":{"paths":{"~/*":["../src/*"],},},}';
  write("config/base.json", base);
  const icon = (n) => write("r/icon.json", ui("icon", "export const Icon = " + n));
  icon(1);
  const result = run(native, "add", "@team/icon", "--yes");
  assert.equal(result.status, 0, result.stderr);
  const file = join(cwd, "src/blocks/ui/icon.tsx");
  const args = ["update", "@team/icon"];
  for (const [i, preview, apply] of [
    [2, [native], [process.execPath, bin]],
    [3, [process.execPath, bin], [native]],
  ]) {
    icon(i);
    compare(...args, "--diff");
    const { planId } = JSON.parse(run(...preview, ...args, "--diff", "--json").stdout);
    assert.match(planId, /^[0-9a-f]{64}$/);
    write("config/base.json", base + "\n");
    const stale = run(...apply, ...args, "--expect-plan", planId, "--yes");
    assert.notEqual(stale.status, 0);
    assert.match(stale.stderr + stale.stdout, /no longer matches/);
    assert.equal(readFileSync(file, "utf8"), "export const Icon = " + (i - 1));
    write("config/base.json", base);
    const updated = run(...apply, ...args, "--expect-plan", planId, "--yes");
    assert.equal(updated.status, 0, updated.stderr);
    assert.equal(readFileSync(file, "utf8"), "export const Icon = " + i);
  }
});
