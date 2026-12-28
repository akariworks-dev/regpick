import { openProject } from "@/config.js";
import * as application from "@/application/apply.js";
import { ready } from "./helpers/sdk.js";
import { UserCancelled } from "@/core/errors.js";
import { useProject } from "./helpers/project.js";
import * as executor from "@/adapters/exec/service.js";
import { Cause, Effect, Exit } from "effect";
import { symlink, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commandProgram } from "@/bootstrap.js";
import { computeHash } from "@/core/hash.js";
import { JOURNAL_NAME, LOCKFILE_NAME, PROJECT_LOCK } from "@/domain/models/state.js";
import * as cacheStore from "@/adapters/cache.js";
import { makeBaseReader } from "@/planning/bases.js";
import * as writer from "@/adapters/fileWriter.js";
import { LockfileReader } from "@/adapters/lockfile/reader.js";
import { mutations } from "@/adapters/fs/writer.js";
import { NodeFileSystemLive } from "@/adapters/fs/node.js";
import { ProjectLive } from "@/adapters/projectLayer.js";
import * as http from "@/adapters/http/fetch.js";
import { JournalService } from "@/adapters/journal/service.js";
import { parseCliArgs } from "@/interfaces/cli/parser.js";
import { PromptPort } from "@/interfaces/prompt/port.js";
import { createMockPrompt } from "./helpers/integration.js";

const workspace = useProject();
const { read: readText, write, manifest, file } = workspace;
let cwd: string;
beforeEach(async () => {
  cwd = workspace.cwd;
  await write("demo.ts", "export const demo = 1;");
  await manifest({ name: "demo", files: [{ path: "demo.ts", content: "demo" }] });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const runCommand = (prompt: ReturnType<typeof createMockPrompt>, ...args: string[]) =>
  Effect.runPromise(
    commandProgram(parseCliArgs([...args, "--cwd", cwd], true, "false")!).pipe(
      Effect.provideService(PromptPort, prompt),
      Effect.provide(ProjectLive),
    ),
  );

const install = (prompt: ReturnType<typeof createMockPrompt>, ...args: string[]) =>
  runCommand(prompt, "add", "registry.json", "demo", ...args);

it("saves an interactive installation's verified original without opting into HTTP caching", async () => {
  const prompt = createMockPrompt();
  await install(prompt);
  const cache = cacheStore.createProjectCache(cwd);
  expect(await cache.read("base", computeHash("demo"))).toBe("demo");
  expect(await cache.list()).toHaveLength(1);
  expect(prompt.info).toHaveBeenCalledWith(expect.stringContaining("Saved 1 private original"));
});

it.each(["--no-save-base", "--yes", "--diff", "--portable"])(
  "does not automatically retain private code for %s",
  async (flag) => {
    await install(createMockPrompt(), flag);
    expect(await cacheStore.createProjectCache(cwd).list()).toEqual([]);
  },
);

it("warns after an optional cache failure, while --save-base fails before writing", async () => {
  vi.stubEnv("REGPICK_CACHE_DIR", file("demo.ts"));
  const prompt = createMockPrompt();
  await expect(install(prompt, "--save-base")).rejects.toThrow(/cache/);
  expect(await workspace.files()).not.toContain(LOCKFILE_NAME);
  await install(prompt);
  expect(await workspace.files()).toContain(LOCKFILE_NAME);
  expect(prompt.warn).toHaveBeenCalledWith(expect.stringContaining("could not be saved"));
});

it.each(["decline", "edit", "change lockfile"])(
  "guards the removal confirmation on %s",
  async (scenario) => {
    const prompt = createMockPrompt();
    const target = file("demo.ts");
    const initial = await readFile(target, "utf8");
    const lock = file(LOCKFILE_NAME);
    const state = JSON.stringify({
      lockfileVersion: 5,
      components: {
        demo: {
          name: "demo",
          installedAt: "before",
          source: "registry.json",
          files: [{ path: "demo.ts", hash: computeHash(initial) }],
        },
      },
    });
    const other = JSON.stringify({ lockfileVersion: 5, components: {} });
    await writeFile(lock, state);
    prompt.confirm.mockReturnValueOnce(
      Effect.promise(async () => {
        if (scenario === "edit") await writeFile(target, "mine");
        if (scenario === "change lockfile") await writeFile(lock, other);
        return scenario !== "decline";
      }),
    );
    const run = runCommand(prompt, "remove", "demo");
    await expect(run).rejects.toThrow(
      scenario === "decline" ? /Removal cancelled/ : /changed while planning/,
    );
    expect(prompt.confirm).toHaveBeenCalledWith(expect.objectContaining({ initialValue: false }));
    expect(await readFile(target, "utf8")).toBe(scenario === "edit" ? "mine" : initial);
    expect(await readFile(lock, "utf8")).toBe(scenario === "change lockfile" ? other : state);
    expect((await workspace.files()).filter((name) => name.startsWith(".regpick-"))).toEqual([]);
  },
);

it("picks from the shadcn index before fetching built files and dependencies", async () => {
  await write("components.json", {
    aliases: { components: "@/components", utils: "@/lib/utils" },
    registries: { "@acme": "./{name}.json" },
  });
  await write("tsconfig.json", { compilerOptions: { paths: { "@/*": ["./src/*"] } } });
  await write("registry.json", {
    items: [
      { name: "unavailable", type: "registry:style", css: { body: { color: "red" } } },
      { name: "card", type: "registry:ui" },
    ],
  });
  await write("card.json", {
    name: "card",
    type: "registry:ui",
    files: [{ path: "card.tsx", content: "export const card=true" }],
    registryDependencies: ["@acme/icon"],
  });
  await write("icon.json", {
    name: "icon",
    type: "registry:ui",
    files: [{ path: "icon.tsx", content: "export const icon=true" }],
  });
  const prompt = createMockPrompt();
  prompt.selectItems.mockImplementationOnce((items) => {
    expect(items.map((item) => item.name)).toEqual(["@acme/unavailable", "@acme/card"]);
    return Effect.succeed([items[1]]);
  });
  const result = await runCommand(prompt, "add", "@acme", "--offline", "--dry-run");
  expect(prompt.selectItems).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({
    status: "preview",
    components: [{ name: "@acme/icon" }, { name: "@acme/card" }],
  });
  expect(await workspace.files()).not.toContain("src");
});

const confirmations = [
  ["add", "registry.json", "demo", "--portable"],
  ["registry", "add", "team", "./registry.json"],
  ["init"],
];
it.each(confirmations)(
  "stops %s when another writer takes the lock during confirmation",
  async (...args) => {
    const prompt = createMockPrompt();
    const lock = file(PROJECT_LOCK);
    const replace = Effect.promise(async () => {
      await rename(lock, file("displaced"));
      await mkdir(lock);
      await writeFile(path.join(lock, "other"), "active");
      return true;
    });
    prompt.confirmInstall.mockReturnValueOnce(Effect.asVoid(replace));
    prompt.confirm.mockReturnValueOnce(replace);
    const config = file("regpick.config.json");
    await writeFile(config, "{}");
    await expect(runCommand(prompt, ...args)).rejects.toThrow(/project lock/i);
    expect(await readFile(path.join(lock, "other"), "utf8")).toBe("active");
    expect(await readFile(config, "utf8")).toBe("{}");
    expect(await workspace.files()).toEqual([
      PROJECT_LOCK,
      "demo.ts",
      "displaced",
      "registry.json",
      "regpick.config.json",
    ]);
  },
);

it.each([
  ["add", "tsconfig.json"],
  ["update", "tsconfig.json"],
  ["update", "base.json"],
])("binds %s to the alias mapping originally read from %s", async (command, config) => {
  const aliases = (dir: string) =>
    write(config, { compilerOptions: { paths: { "@/*": [dir + "/*"] } } });
  await write("components.json", {
    aliases: { components: "@/components", utils: "@/lib/utils" },
    registries: { "@acme": "./{name}.json" },
  });
  if (config === "base.json") await write("tsconfig.json", { extends: "./base.json" });
  await aliases("src");
  const publish = (content: string) =>
    write("card.json", {
      name: "card",
      type: "registry:ui",
      files: [{ path: "card.tsx", content }],
    });
  await publish("old");
  const prompt = createMockPrompt();
  const run = (...args: string[]) => runCommand(prompt, ...args, "--offline");
  const edit = Effect.promise(async () => {
    await aliases("other");
    return true;
  });
  const lock = file(LOCKFILE_NAME);
  if (command === "add") {
    prompt.confirmInstall.mockReturnValueOnce(Effect.asVoid(edit));
    await expect(run("add", "@acme/card", "--portable")).rejects.toThrow(/inputs changed/);
    expect(await workspace.files()).not.toContain("src");
    expect(await workspace.files()).not.toContain(LOCKFILE_NAME);
    expect(await workspace.files()).not.toContain(".regpick");
  } else {
    await run("add", "@acme/card", "--yes");
    const before = await readFile(lock);
    await publish("updated");
    const preview = await run("update", "@acme/card", "--diff");
    if (preview?.command !== "update" || !preview.planId) throw new Error("Missing plan");
    prompt.confirm.mockReturnValueOnce(edit);
    await expect(run("update", "@acme/card", "--expect-plan", preview.planId)).rejects.toThrow(
      /inputs changed/,
    );
    expect(await readText("src/components/ui/card.tsx")).toBe("old");
    expect(await readFile(lock)).toEqual(before);
  }
  expect(await workspace.files()).not.toContain(JOURNAL_NAME);
  expect(await workspace.files()).not.toContain("other");
});

it.each(confirmations)("refuses a journal created during confirmation of %s", async (...args) => {
  const prompt = createMockPrompt();
  const config = "regpick.config.json";
  await write(config, "{}");
  const pending = Effect.promise(() => write(JOURNAL_NAME, "other transaction"));
  prompt.confirmInstall.mockReturnValueOnce(pending);
  prompt.confirm.mockReturnValueOnce(Effect.as(pending, true));
  await expect(runCommand(prompt, ...args)).rejects.toThrow(/pending operation/);
  expect(await readText(JOURNAL_NAME)).toBe("other transaction");
  expect(await readText(config)).toBe("{}");
  expect(await workspace.files()).toEqual([JOURNAL_NAME, "demo.ts", "registry.json", config]);
});

it("rechecks the file that triggered a configured skip before writing the rest", async () => {
  await write("regpick.config.json", { install: { overwritePolicy: "skip" } });
  await manifest({
    name: "demo",
    files: [
      { path: "demo.ts", target: "demo.ts", content: "upstream" },
      { path: "other.ts", target: "other.ts", content: "new" },
    ],
  });
  const prompt = createMockPrompt();
  prompt.confirmInstall.mockReturnValueOnce(
    Effect.promise(() => rename(file("demo.ts"), file("mine.ts"))),
  );
  await expect(install(prompt, "--portable")).rejects.toThrow(/inputs changed/);
  expect(await workspace.files()).toEqual(["mine.ts", "registry.json", "regpick.config.json"]);
});

it("rechecks a plugin link without evaluating its replacement", async () => {
  await write("regpick.config.json", { plugins: ["./plugin.mjs"] });
  await write(
    "current.mjs",
    'export default {type:"file-transform",apiVersion:1,name:"banner",version:"1",transform:()=>null}',
  );
  await write(
    "next.mjs",
    `import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(file("ran"))}, "executed")`,
  );
  await symlink("current.mjs", file("plugin.mjs"));
  const before = await workspace.files();
  const prompt = createMockPrompt();
  prompt.confirmInstall.mockReturnValueOnce(
    Effect.promise(async () => {
      await symlink("next.mjs", file("replacement"));
      await rename(file("replacement"), file("plugin.mjs"));
    }),
  );
  await expect(install(prompt, "--portable")).rejects.toThrow(/inputs changed/);
  expect(await workspace.files()).toEqual(before);
});

it("rechecks package declarations changed during the install prompt before writing", async () => {
  const prompt = createMockPrompt();
  await writeFile(
    file("registry.json"),
    JSON.stringify([
      { name: "demo", dependencies: ["react@18"], files: [{ path: "a.ts", content: "new" }] },
    ]),
  );
  prompt.confirmDependencyInstall.mockReturnValueOnce(
    Effect.promise(async () => {
      await writeFile(file("package.json"), JSON.stringify({ dependencies: { react: "19" } }));
      return false;
    }),
  );
  await expect(install(prompt)).rejects.toThrow(/package declarations changed/);
  expect(await workspace.files()).toEqual(["demo.ts", "package.json", "registry.json"]);
});

it("keeps registry access and recovery out of local inspection and preview writes out of add", async () => {
  const request = vi.spyOn(http, "createFetchHttp");
  const journal = vi.spyOn(JournalService, "read");
  const fileWriter = vi.spyOn(writer, "writeCheckedFiles");
  const prompt = createMockPrompt();
  await runCommand(prompt, "status");
  await runCommand(prompt, "doctor");
  expect(request).not.toHaveBeenCalled();
  await install(prompt, "--dry-run");
  expect(journal).not.toHaveBeenCalled();
  expect(fileWriter).not.toHaveBeenCalled();
});

it("interrupts a local roster preview before starting the doctor or another checkout", async () => {
  const controller = new AbortController();
  const projects = ["shop", "docs"].map((project) => ({
    project,
    owner: "team",
    cwd: project,
    registry: "registry.json",
  }));
  for (const project of projects) await mkdir(file(project.cwd));
  await writeFile(file("projects.json"), JSON.stringify(projects));
  const read = vi.fn(() =>
    Effect.sync(() => controller.abort()).pipe(Effect.andThen(Effect.never)),
  );
  const result = await Effect.runPromiseExit(
    commandProgram({
      command: "review",
      roster: "projects.json",
      flags: { cwd, candidate: "registry.json", format: "json", offline: true },
    }).pipe(
      Effect.provideService(PromptPort, createMockPrompt()),
      Effect.provideService(LockfileReader, { read }),
      Effect.provide(NodeFileSystemLive),
    ),
    { signal: controller.signal },
  );
  expect(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)).toBe(true);
  expect(read).toHaveBeenCalledOnce();
});

it("uses the supplied lockfile reader for status without a write session", async () => {
  await writeFile(file(LOCKFILE_NAME), "invalid");
  const read = vi.fn(() => Effect.succeed({ value: null, hash: null }));
  const intent = parseCliArgs(["status", "--cwd", cwd])!;
  const result = await Effect.runPromise(
    commandProgram(intent).pipe(
      Effect.provideService(PromptPort, createMockPrompt()),
      Effect.provideService(LockfileReader, { read }),
      Effect.provide(NodeFileSystemLive),
    ),
  );
  expect(result).toMatchObject({ command: "status", components: [] });
  expect(read).toHaveBeenCalledExactlyOnceWith(intent.flags.cwd);
});

it.each([
  "decline",
  "approve",
  "optional",
  "package.json",
  "pnpm-lock.yaml",
  "custom.lock",
  "regpick.config.json",
  "regpick.config.mjs",
] as const)("handles %s package consent on an update", async (mode) => {
  const prompt = createMockPrompt();
  const run = (...args: string[]) => runCommand(prompt, ...args);
  const publish = (content: string, dependencies: string[]) =>
    manifest({
      name: "demo",
      dependencies,
      files: [{ path: "card.ts", target: "card.ts", content }],
    });
  await publish("old", []);
  await install(prompt, "--yes");
  const lock = file(LOCKFILE_NAME);
  const before = await readFile(lock, "utf8");
  if (mode === "regpick.config.mjs") await write(mode, "export default {}");
  if (mode === "custom.lock")
    await write(
      "regpick.config.mjs",
      `
        import path from "node:path";
        export default { plugins: [{
          type: "package-manager", name: "custom", apiVersion: 1, version: "1",
          detect: (cwd, fs) => fs.existsSync(path.join(cwd, "custom.lock")),
          buildInstallCommands: () => [{ command: "custom", args: [] }],
        }] };
      `,
    );
  await publish("new", ["react@18"]);
  const preview = await run("update", "demo", "--diff");
  if (!preview || preview.command !== "update" || !preview.planId) throw new Error("Missing plan");
  const executed = vi.fn();
  const execute = vi.spyOn(executor, "runPackageCommand").mockReturnValue(Effect.sync(executed));
  const journal = vi.spyOn(JournalService, "write");
  const edit = mode !== "approve" && mode !== "decline" && mode !== "optional";
  prompt.confirmDependencyInstall.mockReturnValueOnce(
    Effect.promise(async () => {
      if (edit) await writeFile(file(mode), '{"name":"changed"}');
      return edit || mode === "approve";
    }),
  );
  const apply =
    mode === "optional"
      ? run("update", "--all")
      : run("update", "demo", "--expect-plan", preview.planId);
  if (edit || mode === "decline") {
    await expect(apply).rejects.toThrow(
      edit ? /inputs changed while planning/ : /Package installation was not approved/,
    );
    if (edit) expect(await readText(mode)).toBe('{"name":"changed"}');
    expect(journal).not.toHaveBeenCalled();
    expect(await readFile(lock, "utf8")).toBe(before);
    expect(prompt.warn).not.toHaveBeenCalledWith(expect.stringContaining("installation skipped"));
  } else {
    await apply;
    expect(journal.mock.calls[0][0].installDependencies).toBe(mode === "approve");
    if (mode === "optional")
      expect(prompt.warn).toHaveBeenCalledWith(expect.stringContaining("installation skipped"));
  }
  expect(prompt.confirmDependencyInstall).toHaveBeenCalledOnce();
  expect(executed).toHaveBeenCalledTimes(mode === "approve" ? 1 : 0);
  if (mode === "approve")
    expect(execute).toHaveBeenCalledWith(cwd, { command: "npm", args: ["install", "react@18"] });
  expect(await readText("card.ts")).toBe(edit || mode === "decline" ? "old" : "new");
  expect(await workspace.files()).not.toContain(JOURNAL_NAME);
});

it("stops between package commands when project code displaces the writer's lock", async () => {
  await writeFile(
    file("registry.json"),
    JSON.stringify([
      {
        name: "demo",
        dependencies: ["react"],
        devDependencies: ["typescript"],
        files: [{ path: "card.ts", target: "card.ts", content: "ready" }],
      },
    ]),
  );
  const run = vi
    .spyOn(executor, "runPackageCommand")
    .mockImplementation(() => Effect.promise(() => rename(file(PROJECT_LOCK), file("displaced"))));
  await expect(install(createMockPrompt(), "--yes")).rejects.toThrow(/verify the project lock/);
  expect(run).toHaveBeenCalledOnce();
  expect(await readText("card.ts")).toBe("ready");
  expect(JSON.parse(await readText(JOURNAL_NAME))).toMatchObject({
    lastCompletedStep: "commit_lockfile",
    installDependencies: true,
  });
});

it.skipIf(process.platform === "win32")(
  "rechecks a retained component's destination when another is added",
  async () => {
    const prompt = createMockPrompt();
    await manifest({ name: "old", files: [{ path: "a.ts", target: "old/a.ts", content: "old" }] });
    await runCommand(prompt, "add", "registry.json", "old", "--yes");
    const lock = await readText(LOCKFILE_NAME);
    await manifest({
      name: "demo",
      dependencies: ["react"],
      files: [{ path: "a.ts", target: "new/a.ts", content: "new" }],
    });
    await mkdir(file("new"));
    prompt.confirmDependencyInstall.mockReturnValueOnce(
      Effect.promise(async () => {
        await rename(file("old"), file("backup"));
        await symlink("new", file("old"));
        return false;
      }),
    );
    await expect(install(prompt)).rejects.toThrow(/inputs changed/);
    expect(await readText(LOCKFILE_NAME)).toBe(lock);
    expect(await readText("backup/a.ts")).toBe("old");
    expect(await readdir(file("new"))).toEqual([]);
  },
);

it("asks about conflicting files and JSON before confirming only the surviving add writes", async () => {
  await write("regpick.config.json", { install: { jsonTargets: ["tokens.json"] } });
  await write("tokens.json", { radius: 8 });
  await manifest({
    name: "demo",
    files: [
      { path: "demo.ts", target: "demo.ts", content: "theirs" },
      { path: "added.ts", target: "added.ts", content: "added" },
    ],
    jsonProperties: [{ path: "tokens.json", pointer: "/radius", value: 12 }],
  });
  const prompt = createMockPrompt();
  prompt.confirmInstall.mockReturnValueOnce(
    Effect.fail(new UserCancelled({ message: "Installation cancelled" })),
  );
  prompt.select
    .mockReturnValueOnce(Effect.succeed("local"))
    .mockReturnValueOnce(Effect.succeed("registry"));
  await expect(install(prompt)).rejects.toThrow(/cancelled/);
  expect(await workspace.files()).not.toContain("added.ts");
  expect(JSON.parse(await readText("tokens.json"))).toEqual({ radius: 8 });
  prompt.select
    .mockReturnValueOnce(Effect.succeed("local"))
    .mockReturnValueOnce(Effect.succeed("registry"))
    .mockReturnValue(Effect.succeed("abort"));
  const project = openProject({ cwd });
  const files = await project.plan({
    kind: "add",
    registry: "registry.json",
    components: ["demo"],
    reviewDocuments: true,
  });
  if (files.status !== "needs_decision") throw new Error(JSON.stringify(files));
  const members = await project.resolve(files, [{ id: files.questions[0].id, choice: "local" }]);
  if (members.status !== "needs_decision" || !members.documents)
    throw new Error(JSON.stringify(members));
  const { ref } = ready(
    await project.resolve(members, [{ id: members.documents[0].id, choice: "registry" }]),
  );
  const apply = vi.spyOn(application, "applyCommandInstallation");
  await install(prompt);
  expect(apply.mock.calls[0][0].pending.planId).toBe(ref.planId);
  expect(prompt.confirmInstall).toHaveBeenCalledWith(["added.ts"]);
  expect(await readText("demo.ts")).toBe("export const demo = 1;");
  expect(await readText("added.ts")).toBe("added");
  expect(JSON.parse(await readText("tokens.json"))).toEqual({ radius: 12 });
  expect((await workspace.lock()).components.demo.skippedPaths).toEqual(["demo.ts"]);
});

it.each(["write_journal", "ensureDir", "commit_files", "commit_lockfile"] as const)(
  "keeps the journal and stops the next write if the project lock is lost after %s",
  async (step) => {
    await manifest({
      name: "demo",
      dependencies: ["react"],
      files: [{ path: "a.ts", target: "a.ts", content: "new" }],
    });
    const displace = Effect.promise(() => rename(file(PROJECT_LOCK), file("displaced")));
    const run = vi.spyOn(executor, "runPackageCommand").mockReturnValue(Effect.void);
    const { write, verify } = JournalService;
    if (step === "ensureDir") {
      const { ensureDir } = mutations;
      vi.spyOn(mutations, "ensureDir").mockImplementation((dir) =>
        ensureDir(dir).pipe(Effect.tap(displace)),
      );
    } else if (step === "write_journal") {
      vi.spyOn(JournalService, "write").mockImplementation((...args) =>
        write(...args).pipe(Effect.tap(displace)),
      );
    } else {
      vi.spyOn(JournalService, "verify").mockImplementation((...args) =>
        verify(...args).pipe(
          Effect.tap(() =>
            Effect.promise(async () => {
              if (JSON.parse(await readText(JOURNAL_NAME)).lastCompletedStep === step)
                await rename(file(PROJECT_LOCK), file("displaced"));
            }),
          ),
        ),
      );
    }
    await expect(install(createMockPrompt(), "--yes")).rejects.toThrow(/verify the project lock/);
    expect(run).not.toHaveBeenCalled();
    const files = await workspace.files();
    const marker = step === "ensureDir" ? "write_journal" : step;
    expect(files.includes("a.ts")).toBe(marker !== "write_journal");
    expect(files.includes(LOCKFILE_NAME)).toBe(step === "commit_lockfile");
    const journal = JSON.parse(await readText(JOURNAL_NAME));
    expect(journal.lastCompletedStep).toBe(marker);
    expect(Object.values(journal.plannedHashes)).toEqual([computeHash("new")]);
  },
);

it.each([
  { args: ["cache", "list"] },
  { args: ["list", "registry.json", "--offline"] },
  { args: ["add", "registry.json", "demo", "--yes", "--save-base"] },
])("reports invalid cache configuration as a typed failure for $args", async ({ args }) => {
  vi.stubEnv("REGPICK_CACHE_DIR", "relative");
  const intent = parseCliArgs([...args, "--cwd", cwd])!;
  const result = await Effect.runPromise(
    Effect.result(
      commandProgram(intent).pipe(
        Effect.provideService(PromptPort, createMockPrompt()),
        Effect.provide(ProjectLive),
      ),
    ),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ConfigError", message: expect.stringContaining("absolute path") },
  });
  expect(await workspace.files()).not.toContain(LOCKFILE_NAME);
  expect(await readText("demo.ts")).toBe("export const demo = 1;");
});

it("rechecks private base bytes and never falls back to them for a portable read", async () => {
  const hash = computeHash("original");
  const store = cacheStore.createProjectCache(cwd);
  await store.write("base", hash, "original");
  const read = await Effect.runPromise(makeBaseReader(cwd));
  const open = vi.spyOn(cacheStore, "createProjectCache");
  expect(await Effect.runPromise(read(hash, true))).toBeUndefined();
  expect(open).not.toHaveBeenCalled();
  expect(await Effect.runPromise(read(hash))).toBe("original");
  await store.write("base", hash, "other");
  expect(await Effect.runPromise(read(hash))).toBeUndefined();
  expect(open).toHaveBeenCalledTimes(1);
});

it("opens the private cache once per inspection across files and components", async () => {
  const items = ["alpha", "beta"].map((name) => ({
    name,
    files: Array.from({ length: 8 }, (_, i) => ({ path: name + i + ".ts", content: name + i })),
  }));
  await manifest(...items);
  // This spy observes calls inside the Node adapter, in this process.
  const run = (...args: string[]) => runCommand(createMockPrompt(), ...args);
  await run("add", "registry.json", "--all", "--yes", "--save-base");
  const open = vi.spyOn(cacheStore, "createProjectCache");
  await run("status");
  expect(open).not.toHaveBeenCalled();
  const report = await run("doctor", "--bases");
  expect(report).toMatchObject({
    components: [{ mergeBases: { verified: 8 } }, { mergeBases: { verified: 8 } }],
  });
  expect(open).toHaveBeenCalledTimes(1);
  vi.stubEnv("REGPICK_CACHE_DIR", path.join(cwd, "empty"));
  expect(await run("doctor", "--bases")).toMatchObject({
    components: [{ mergeBases: { verified: 0 } }, { mergeBases: { verified: 0 } }],
  });
  expect(open).toHaveBeenCalledTimes(2);
});
