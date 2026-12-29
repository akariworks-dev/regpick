import { openProject } from "@/config.js";
import { openWriter } from "@/write.js";
import { useProject } from "../helpers/project.js";
import { execa } from "execa";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { readResult } from "../helpers/jsonResult.js";

describe("package manager integration", () => {
  const cli = path.resolve("bin/regpick.js");
  const project = useProject("package manager");
  const { write, command: run } = project;
  let cwd: string;
  const install = () => project.cli("add", "registry.json", "button", "--yes");
  const registry = (dependencies: string[], devDependencies: string[] = []) =>
    project.manifest({
      name: "button",
      dependencies,
      devDependencies,
      files: [{ path: "button.ts", content: "generated" }],
    });

  beforeEach(async () => {
    cwd = project.cwd;
    await registry(["react"]);
  });

  it.each([
    [
      "non-boolean detection",
      'export default {plugins: [{type:"package-manager",apiVersion:1,version:"1",name:"bad",detect:()=>"yes",buildInstallCommands:()=>[]}]}',
      /Failed to detect package manager bad/,
    ],
    [
      "reserved manager name",
      'export default {plugins: [{type:"package-manager",apiVersion:1,version:"1",name:"npm",detect:()=>true,buildInstallCommands:()=>[]}]}',
      /custom package manager name/,
    ],
    [
      "duplicate extension across kinds",
      'export default {plugins: [{type:"package-manager",apiVersion:1,version:"1",name:"acme",detect:()=>true,buildInstallCommands:()=>[]},{type:"file-transform",apiVersion:1,version:"1",name:"acme",transform:()=>null}]}',
      /Duplicate extension: acme/,
    ],
    [
      "missing manager",
      'export default {install: {packageManager:"not-installed"}}',
      /plugin not found/,
    ],
    [
      "empty command list",
      `export default {plugins: [{
      type: "package-manager", apiVersion: 1, version: "1", name:"bad", detect: () => true,
      buildInstallCommands: () => [],
    }]}`,
      /Cannot prepare installation commands/,
    ],
    [
      "invalid commands",
      `export default {plugins: [{
      type: "package-manager", apiVersion: 1, version: "1", name:"bad", detect: () => true,
      buildInstallCommands: () => [{command: "node", args: "invalid"}],
    }]}`,
      /Cannot prepare installation commands/,
    ],
    [
      "failing plugin",
      `export default {plugins: [{
      type: "package-manager", apiVersion: 1, version: "1", name:"bad", detect: () => true,
      buildInstallCommands: () => { throw new Error("plan failed") },
    }]}`,
      /Cannot prepare installation commands/,
    ],
  ] as const)("rejects %s before touching component files or state", async (_, source, failure) => {
    await write("regpick.config.mjs", source);
    await expect(run("add", "registry.json", "button", "--yes")).rejects.toThrow(failure);
    expect(await project.files()).toEqual(["registry.json", "regpick.config.mjs"]);
  });

  it.each([
    [
      "invalid UTF-8",
      Buffer.concat([Buffer.from('{"name":"'), Buffer.from([0xff]), Buffer.from('"}')]),
      /Failed to read JSON/,
    ],
    [
      "a manifest edit without dependency changes",
      Buffer.from('{"scripts":{"prepare":"node -v"}}'),
      /inputs changed while planning/,
    ],
  ] as const)("rejects %s during package command preparation", async (_, bytes, failure) => {
    // A project plugin can change package.json after configuration and planning.
    await write(
      "regpick.config.mjs",
      `
      import { writeFileSync } from "node:fs";
      export default { plugins: [{
        type: "package-manager", apiVersion: 1, version: "1", name: "test",
        detect: () => true,
        buildInstallCommands() {
          writeFileSync("package.json", Buffer.from(${JSON.stringify([...bytes])}));
          return [{ command: process.execPath, args: ["-v"] }];
        }
      }] };
    `,
    );
    await expect(install()).rejects.toThrow(failure);
    expect(await readFile(project.file("package.json"))).toEqual(bytes);
    expect(await project.files()).toEqual(["package.json", "registry.json", "regpick.config.mjs"]);
  });

  it("stops between manager commands when a child displaces the writer lock", async () => {
    await write(
      "regpick.config.mjs",
      `
      export default { plugins: [{
        type: "package-manager", apiVersion: 1, version: "1", name: "test",
        detect: () => true,
        buildInstallCommands: () => ["displace", "unexpected"].map(step=>({
          command:process.execPath, args:["manager.cjs",step]
        })),
      }] };
    `,
    );
    await write(
      "manager.cjs",
      `
      const fs=require("node:fs");
      const step=process.argv[2];
      fs.appendFileSync("commands",step);
      if (step === "displace") fs.renameSync(".regpick-lock","displaced");
    `,
    );
    const result = await project.attempt("add", "registry.json", "button", "--yes");
    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.stderr).toMatch(/project lock/);
    expect(await project.read("commands")).toBe("displace");
    expect(await project.read("src/components/ui/button.ts")).toBe("generated");
    expect(JSON.parse(await project.read(".regpick-journal.json"))).toMatchObject({
      lastCompletedStep: "commit_lockfile",
      installDependencies: true,
    });
    const recovery = await project.cli("init", "--yes");
    expect(recovery.stdout).toContain("Dependency installation may be incomplete");
    expect(await project.read("commands")).toBe("displace");
    expect(await project.files()).not.toContain(".regpick-journal.json");
  });

  it("blocks registry writes to package files with --no-install before applying any source", async () => {
    for (const target of ["package.json", "app/yarn.lock", "node_modules/lib/index.js"]) {
      await project.manifest({
        name: "button",
        files: [
          { path: "button.ts", content: "generated" },
          { path: "extra", target, content: "{}" },
        ],
      });
      await expect(run("add", "registry.json", "button", "--yes", "--no-install")).rejects.toThrow(
        /Cannot write package files with --no-install/,
      );
    }
    expect(await project.files()).toEqual(["registry.json"]);
  });

  it("rejects command-line options in registry dependencies before writing", async () => {
    await registry(["react"], ["--help"]);
    for (const flags of [["--dry-run"], ["--offline"], []])
      await expect(
        execa(process.execPath, [cli, "add", "registry.json", "button", "--yes", ...flags], {
          cwd,
        }),
      ).rejects.toThrow(/Invalid dependency specification/);
    expect(await project.files()).toEqual(["registry.json"]);
  });

  it("reports all conflicting owners in preview and execution before touching the project", async () => {
    await write("package.json", { dependencies: { react: "^18.3.0" } });
    await project.manifest(
      {
        name: "button",
        dependencies: ["react@^18.0.0"],
        registryDependencies: ["dialog"],
        files: [{ path: "button.ts", content: "generated" }],
      },
      { name: "dialog", devDependencies: ["react@^19.0.0"], files: [] },
    );
    await write("regpick.config.mjs", 'export default {install:{packageManager:"not-installed"}}');
    const before = await project.files();
    for (const flag of ["--dry-run", "--overwrite", "--no-install"]) {
      const { exitCode, stderr } = await execa(
        "node",
        [cli, "add", "registry.json", "button", "--yes", flag],
        { cwd, reject: false },
      );
      expect(exitCode).toBe(1);
      expect(stderr).toContain("Dependency conflict detected");
      expect(stderr).toContain("No compatible version found for react");
      expect(stderr).toContain("Project: ^18.3.0");
      expect(stderr).toContain("button: ^18.0.0");
      expect(stderr).toContain("dialog: ^19.0.0");
      expect(await project.files()).toEqual(before);
    }
  });

  it("uses the same single intersected argument for preview and the package manager", async () => {
    await registry(["@org/ui@>=1 <4", "react@^18"], ["@org/ui@>=2 <5", "react"]);
    await write("package.json", { optionalDependencies: { react: "~18.3.0" } });
    await write(
      "regpick.config.mjs",
      `export default {plugins: [{
      type: "package-manager", apiVersion: 1, version: "1", name:"test", detect: () => true,
      buildInstallCommands:(deps,dev)=>[{command:process.execPath,args:["pm.cjs", ...deps, ...dev]}]
    }]}`,
    );
    await write(
      "pm.cjs",
      'require("node:fs").writeFileSync("calls", JSON.stringify(process.argv.slice(2)))',
    );
    const preview = await execa("node", [cli, "add", "registry.json", "button", "--dry-run"], {
      cwd,
    });
    expect(preview.stdout).toContain("dependency @org/ui@>=2.0.0 <4.0.0-0");
    expect(preview.stdout).not.toContain("dependency react");
    await install();
    expect(JSON.parse(await readFile(project.file("calls"), "utf8"))).toEqual([
      "@org/ui@>=2.0.0 <4.0.0-0",
    ]);
  });

  it("checks the optional override before writing any component files", async () => {
    await registry(["semver@^7"]);
    await write("package.json", {
      dependencies: { semver: "7.8.6" },
      optionalDependencies: { semver: "6.3.2" },
    });
    const before = await project.files();
    for (const flag of ["--dry-run", "--no-install"]) {
      await expect(run("add", "registry.json", "button", "--yes", flag)).rejects.toThrow(
        "Project: 6.3.2",
      );
      expect(await project.files()).toEqual(before);
    }
  });

  it("accepts a compatible optional override and rechecks it in doctor", async () => {
    await registry(["semver@^7"]);
    const manifest = (optional: string, regular: string) => ({
      optionalDependencies: { semver: optional },
      dependencies: { semver: regular },
    });
    await write("package.json", manifest("7.8.6", "6.3.2"));
    await run("add", "registry.json", "button", "--yes", "--no-install");
    const original = await project.read("regpick.lock.json");
    await project.cli("doctor");
    await write("package.json", manifest("6.3.2", "7.8.6"));
    const { exitCode, stdout, stderr } = await project.attempt("doctor");
    expect(exitCode).toBe(1);
    expect(stdout + stderr).toContain("No compatible version found for semver");
    expect(stdout + stderr).toContain("Project: 6.3.2");
    expect(await project.read("regpick.lock.json")).toBe(original);
  });

  it("distinguishes an undeclared package from an incompatible version in doctor", async () => {
    await registry(["@org/ui@^2", "react@18"]);
    await write("package.json", { dependencies: { "@org/ui": "2.1.0", react: "18.2.0" } });
    await install();
    const readLock = () => readFile(project.file("regpick.lock.json"), "utf8");
    const original = await readLock();
    await write("package.json", { devDependencies: { "@org/ui": "^1.0.0" } });
    const { exitCode, stdout, stderr } = await execa("node", [cli, "doctor"], {
      cwd,
      reject: false,
    });
    expect(exitCode).toBe(1);
    expect(stdout + stderr).toContain("Undeclared package in package.json: react@18");
    expect(stdout + stderr).toContain("No compatible version found for @org/ui");
    expect(stderr).toContain("2 project issue");
    expect(await readLock()).toBe(original);
  });

  it("checks a changed requirement against a retained component and replaces the old requirement", async () => {
    await write("package.json", { dependencies: { react: "18" } });
    const manifest = (version: string, label = "18") =>
      project.manifest(
        {
          name: "button",
          dependencies: ["react@" + version],
          files: [{ path: "button.ts", target: "button.ts", content: version }],
        },
        { name: "label", dependencies: ["react@" + label], files: [] },
      );
    await manifest("18");
    await run("add", "registry.json", "--all", "--yes");
    const read = (file: string) => readFile(project.file(file), "utf8");
    const lock = await read("regpick.lock.json");
    await write("package.json", { dependencies: { react: "19" } });
    await manifest("19");
    await expect(run("update", "--yes")).rejects.toThrow(/label: 18/);
    expect(await read("button.ts")).toBe("18");
    expect(await read("regpick.lock.json")).toBe(lock);
    expect(await project.files()).not.toContain(".regpick-journal.json");
    await manifest("19", "19");
    await run("update", "--yes");
    expect(await read("button.ts")).toBe("19");
  }, 15000);

  it("checks unchanged requirements during code updates, including retained transitive dependencies", async () => {
    const setReact = (react: string) => write("package.json", { dependencies: { react } });
    const manifest = (version: string) =>
      project.manifest(
        { name: "theme", devDependencies: ["react@18"], files: [] },
        { name: "label", registryDependencies: ["theme"], files: [] },
        ...["button", "dialog", "unrelated"].map((name) => ({
          name,
          dependencies: name === "dialog" ? ["react@18"] : [],
          registryDependencies: name === "button" ? ["label"] : [],
          files: [{ path: name + ".ts", target: name + ".ts", content: version }],
        })),
      );
    const read = (file: string) => readFile(project.file(file), "utf8");
    await setReact("18");
    await manifest("first");
    await run("add", "registry.json", "--all", "--yes");
    const lock = await read("regpick.lock.json");
    await setReact("19");
    await manifest("second");
    for (const selection of [["button"], ["button", "--exclude", "label"], ["dialog"]]) {
      const { stdout, exitCode } = await execa(
        process.execPath,
        [cli, "update", ...selection, "--check", "--json"],
        { cwd, reject: false },
      );
      expect(exitCode).toBe(1);
      expect(readResult(stdout)).toMatchObject({
        status: "error",
        error: {
          code: "ValidationError",
          details: {
            conflicts: [
              {
                package: "react",
                declared: "19",
                requirements: expect.arrayContaining([
                  expect.objectContaining({ component: "theme", version: "18" }),
                  expect.objectContaining({ component: "dialog", version: "18" }),
                ]),
              },
            ],
          },
        },
      });
    }
    await expect(run("update", "button", "--yes", "--overwrite")).rejects.toThrow(
      /No compatible version/,
    );
    expect(await read("button.ts")).toBe("first");
    expect(await read("regpick.lock.json")).toBe(lock);
    expect(await project.files()).not.toContain(".regpick-journal.json");
    await run("update", "unrelated", "--yes");
    expect(await read("unrelated.ts")).toBe("second");
    await setReact("18");
    await run("update", "button", "--yes");
    expect(await read("button.ts")).toBe("second");
  }, 20000);

  it("uses the reviewed root manifest for conflicts, preview and execution", async () => {
    const source = (version: string) =>
      project.manifest({
        name: "button",
        dependencies: ["shared@1"],
        files: [
          {
            path: "package.json",
            target: "package.json",
            content:
              "\uFEFF" +
              JSON.stringify({
                optionalDependencies: { shared: version },
                dependencies: { shared: "2" },
              }),
          },
        ],
      });
    const args = ["add", "registry.json", "button", "--offline", "--overwrite"];
    const request = {
      kind: "add",
      registry: "registry.json",
      components: ["button"],
      overwrite: true,
    } as const;
    const client = openProject({ cwd, offline: true });
    await write("package.json", { dependencies: { shared: "1" } });
    await source("2");
    expect(await client.reviewConflicts(request)).toMatchObject({
      counts: { package: 1 },
      conflicts: [{ kind: "package", name: "shared", reason: "incompatible" }],
    });
    const result = await project.attempt(...args, "--dry-run", "--json");
    expect(result.exitCode).toBe(1);
    expect(readResult(result.stdout)).toMatchObject({
      error: {
        details: { conflicts: [{ package: "shared", declared: "2", reason: "incompatible" }] },
      },
    });
    await expect(run(...args, "--yes")).rejects.toThrow(/No compatible version found for shared/);
    expect(await project.files()).toEqual(["package.json", "registry.json"]);
    expect(JSON.parse(await project.read("package.json")).dependencies.shared).toBe("1");
    await write("package.json", { dependencies: { shared: "2" } });
    await source("1");
    const plan = await client.plan(request);
    expect(plan).toMatchObject({
      status: "ready",
      execution: { kind: "none" },
      view: { packages: { dependencies: [] } },
    });
    await run(...args, "--yes");
    expect((await project.read("package.json")).startsWith("\uFEFF")).toBe(true);
    expect(readResult((await project.cli("doctor", "--json")).stdout)).toMatchObject({
      status: "ok",
    });
  });

  it.each(["{", '{"dependencies":{"shared":1}}'])(
    "rejects an invalid proposed root manifest %s before writing",
    async (content) => {
      await project.manifest({
        name: "button",
        files: [
          { path: "button.ts", target: "button.ts", content: "source" },
          { path: "package.json", target: "package.json", content },
        ],
      });
      await expect(run("add", "registry.json", "button", "--yes", "--offline")).rejects.toThrow(
        /planned package.json/,
      );
      expect(await project.files()).toEqual(["registry.json"]);
    },
  );

  it("protects the declaration of a retained owner until both components are removed", async () => {
    const setup = (dependencies: Record<string, string>) => ({
      name: "setup",
      files: [
        { path: "package.json", target: "package.json", content: JSON.stringify({ dependencies }) },
      ],
    });
    const card = {
      name: "card",
      dependencies: ["shared@1"],
      files: [{ path: "card.ts", target: "card.ts", content: "card" }],
    };
    await project.manifest(setup({ shared: "1" }), card);
    await run("add", "registry.json", "--all", "--offline", "--yes");
    const before = await project.read("regpick.lock.json");
    await project.manifest(setup({ shared: "2" }), card);
    await expect(run("update", "setup", "--offline", "--yes")).rejects.toThrow(
      /No compatible version found for shared/,
    );
    await project.manifest(setup({}), card);
    await expect(run("update", "setup", "--offline", "--yes")).rejects.toThrow(
      /package.json.*required.*shared/,
    );
    await expect(run("remove", "setup", "--yes")).rejects.toThrow(/package.json.*required.*shared/);
    expect(await project.read("regpick.lock.json")).toBe(before);
    expect(JSON.parse(await project.read("package.json")).dependencies.shared).toBe("1");
    await run("remove", "setup", "card", "--yes");
    expect((await project.lock()).components).toEqual({});
    expect(await project.files()).toEqual(["registry.json", "regpick.lock.json"]);
  });

  it("selects an incoming manager marker and runs only the approved missing package", async () => {
    const target = (path: string, content: string) => ({ path, target: path, content });
    await project.manifest({
      name: "button",
      dependencies: ["shared@1", "extra@2"],
      files: [
        target("package.json", '{"dependencies":{"shared":"1"}}'),
        target("team.lock", "lock"),
        target("demo/package.json", '{"dependencies":{"extra":"1"}}'),
      ],
    });
    await write(
      "regpick.config.mjs",
      `
      import path from "node:path";
      export default {plugins:[{
        type:"package-manager",apiVersion:1,version:"1",name:"team",
        detect:(cwd,fs)=>fs.existsSync(path.join(cwd,"team.lock")),
        buildInstallCommands:deps=>[{command:process.execPath,args:["fake.cjs",...deps]}]
      }]};
    `,
    );
    await write(
      "fake.cjs",
      `
      const fs=require("node:fs");
      if(!fs.existsSync("regpick.lock.json")||!fs.existsSync("team.lock"))process.exit(1);
      fs.writeFileSync("calls",JSON.stringify([require("./package.json").dependencies.shared,...process.argv.slice(2)]));
    `,
    );
    const args = { kind: "add", registry: "registry.json", components: ["button"] } as const;
    const client = openProject({ cwd });
    const plan = await client.plan(args);
    expect(plan).toMatchObject({
      status: "ready",
      execution: { manager: "team", commands: [{ args: ["fake.cjs", "extra@2"] }] },
    });
    if (plan.status !== "ready") throw new Error(JSON.stringify(plan));
    const writer = openWriter({ cwd });
    const consent = { project: true, packages: "allow" } as const;
    expect(await project.files()).not.toContain("team.lock");
    await write("package.json", "{}");
    expect(await writer.apply(plan.ref, consent)).toEqual({ status: "stale" });
    expect(await project.files()).not.toContain("calls");
    const approved = await client.plan({ ...args, overwrite: true });
    if (
      approved.status !== "ready" ||
      approved.execution.kind !== "install" ||
      approved.execution.manager !== "team"
    )
      throw new Error(JSON.stringify(approved));
    expect(await writer.apply(approved.ref, consent)).toMatchObject({
      status: "applied",
      packages: "installed",
    });
    expect(JSON.parse(await project.read("calls"))).toEqual(["1", "extra@2"]);
  });

  it("passes each dependency as one literal argument and runs the planned commands in order", async () => {
    const deps = ["@scope/name@^1.0", "local@file:./a folder", "react@>=18 <20"];
    const dev = ["@types/react"];
    await registry(deps, dev);
    await write(
      "installer script.cjs",
      `
      const fs = require("node:fs");
      if (!fs.existsSync("regpick.lock.json")) process.exit(1);
      const data = fs.existsSync("calls.json") ? JSON.parse(fs.readFileSync("calls.json", "utf8")) : [];
      data.push(process.argv.slice(2));
      fs.writeFileSync("calls.json", JSON.stringify(data));
    `,
    );
    await write(
      "regpick.config.mjs",
      `export default {
      plugins: [{
        type: "package-manager", apiVersion: 1, version: "1", name: "local",
        detect: async () => true,
        buildInstallCommands: (deps, dev) => [deps, dev].map(args => ({
          command: process.execPath, args: ["installer script.cjs", ...args],
        })),
      }],
    }`,
    );
    await install();
    expect(JSON.parse(await readFile(project.file("calls.json"), "utf8"))).toEqual([deps, dev]);
    expect(await project.files()).not.toContain(".regpick-journal.json");
  });
});
