import { useProject } from "../helpers/project.js";
import { execa } from "execa";
import { once } from "node:events";
import { mkdir, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { beforeEach, expect, it } from "vitest";
import { createRegpick, type RegpickClient } from "@/config.js";
import { JOURNAL_NAME, LOCKFILE_NAME } from "@/__tests__/helpers/state.js";

const bin = path.resolve("bin/regpick.js");
const workspace = useProject("sdk project");
const { read, write } = workspace;
let cwd: string;
let client: RegpickClient;
const manifest = (content = "start\nbody\nend\n", dependencies: string[] = []) =>
  workspace.manifest(
    {
      name: "button",
      dependencies,
      files: [{ path: "button.ts", target: "button.ts", content }],
    },
    {
      name: "toolbar",
      registryDependencies: ["button"],
      files: [{ path: "bar.ts", target: "bar.ts", content: "bar" }],
    },
  );

beforeEach(async () => {
  cwd = workspace.cwd;
  client = createRegpick({ cwd });
  await write("regpick.config.json", {
    registry: { sources: { ui: "registry.json" } },
    install: { packageManager: "unavailable" },
  });
  await manifest();
});

it("validates shadcn items in the SDK without resolving project aliases", async () => {
  await write("card.json", { name: "card", type: "registry:ui", registryDependencies: ["button"] });
  const checked = await client.validate("card.json", { format: "shadcn" });
  expect(checked).toMatchObject({ command: "validate", status: "ok", schema: "registry-item" });
  expect(await client.validate("card.json", { format: "custom" } as never)).toMatchObject({
    status: "error",
    error: { code: "ValidationError" },
  });
});

it("shares skip and explicit overwrite policy without preparing add commands", async () => {
  await manifest("incoming", ["react@18"]);
  await write("button.ts", "local");
  await write("regpick.config.json", {
    install: { overwritePolicy: "skip", packageManager: "unavailable" },
  });
  const input = { registry: "registry.json", components: ["button"] };
  const skipped = await client.plan(input);
  expect(skipped).toMatchObject({
    components: [],
    skipped: ["button.ts"],
    reason: "no_selection",
    packages: { dependencies: [] },
  });
  const replacement = await client.plan({ ...input, overwrite: true });
  expect(replacement).toMatchObject({
    components: [{ files: { details: [{ action: "replace" }] } }],
    packages: { dependencies: ["react@18"] },
    skipped: [],
  });
  expect(replacement).not.toHaveProperty("planId");
  expect(await read("button.ts")).toBe("local");
  expect(await workspace.files()).not.toContain(LOCKFILE_NAME);
});

it("matches registry and add previews without recovery, installation or state changes", async () => {
  await manifest("private code", ["react@18"]);
  await write(JOURNAL_NAME, "pending");
  const original = await workspace.files();
  const input = { registry: "ui", components: ["toolbar"] } as const;
  const [list, validation, plan, diff] = await Promise.all([
    client.list(),
    client.validate("ui"),
    client.plan(input),
    client.plan({ ...input, diff: true }),
  ]);
  expect(list).toMatchObject({
    command: "list",
    components: [{ name: "button" }, { name: "toolbar" }],
  });
  expect(validation).toMatchObject({ status: "ok", componentCount: 2, fileCount: 2 });
  expect(plan).toMatchObject({ status: "preview", packages: { dependencies: ["react@18"] } });
  expect(JSON.stringify(plan)).not.toContain("private code");
  expect(JSON.stringify(diff)).toContain("+private code");
  expect(await workspace.files()).toEqual(original);
  expect(await read(JOURNAL_NAME)).toBe("pending");
}, 15000);

it("shares merge bases and absolute registry selection across project aliases", async () => {
  const alias = path.join(path.dirname(cwd), "alias");
  await symlink(cwd, alias, "junction");
  await execa(
    process.execPath,
    [bin, "add", "ui", "button", "--yes", "--save-base", "--cwd", alias],
    { cwd },
  );
  await write("button.ts", "custom\nbody\nend\n");
  await manifest("start\nbody\nnew\n");
  const registry = path.join(alias, "registry.json");
  const aliased = createRegpick({ cwd: alias });
  const result = await aliased.planUpdate({ registry, merge: true });
  expect(result).toMatchObject({ components: [{ files: { conflicts: 0, modified: 1 } }] });
  expect(await aliased.planRemoval({ registry, components: ["button"] })).toEqual(
    await client.planRemoval({ registry: "ui", components: ["button"] }),
  );
});

it.skipIf(process.platform === "win32")(
  "resolves parent steps after symlinks and preserves failed directory lookups",
  async () => {
    const alias = path.join(workspace.root, "alias");
    const nested = workspace.file("nested");
    await mkdir(nested);
    await symlink(nested, alias);
    const relative = path.relative(process.cwd(), alias);
    const physical = createRegpick({ cwd: `${relative}/..` });
    expect(await physical.validate("registry.json")).toEqual(
      await client.validate("registry.json"),
    );
    for (const root of [relative, alias]) {
      const missing = createRegpick({ cwd: `${root}/missing/..` });
      expect(await missing.status()).toMatchObject({
        status: "error",
        error: { code: "FileSystemError" },
      });
    }
  },
);

it("uses the CLI's snapshots, filters, saved bases and removal safeguards", async () => {
  await workspace.command("add", "ui", "toolbar", "--yes", "--save-base");
  const clean = await client.planUpdate();
  expect(clean.status).toBe("up_to_date");
  expect(clean).not.toHaveProperty("provenance");
  expect(await client.planUpdate({ explain: true })).toMatchObject({
    provenance: expect.any(Array),
  });
  const lock = await read(LOCKFILE_NAME);
  const customized = "custom\nbody\nend\n";
  await write("button.ts", customized);
  await manifest("start\nbody\nnew\n");
  await write(JOURNAL_NAME, "pending");
  const [status, doctor, update, removal, blocked] = await Promise.all([
    client.status(),
    client.doctor(),
    client.planUpdate({
      registry: "ui",
      components: ["button"],
      exclude: ["toolbar"],
      merge: true,
      diff: true,
    }),
    client.planRemoval({ registry: "ui", components: ["toolbar", "button"] }),
    client.planRemoval({ components: ["button"] }),
  ]);
  expect(status).toMatchObject({ command: "status", status: "issues_found" });
  expect(doctor).toMatchObject({ command: "doctor", issues: [{ code: "pending_operation" }] });
  expect(update).toMatchObject({
    status: "updates_available",
    components: [
      {
        name: "button",
        files: { details: [{ action: "merge", diff: expect.stringContaining("+new") }] },
      },
    ],
  });
  expect(removal).toMatchObject({
    status: "preview",
    components: expect.arrayContaining([
      expect.objectContaining({
        name: "button",
        files: [{ action: "keep_modified", path: "button.ts" }],
      }),
    ]),
  });
  expect(blocked).toMatchObject({
    status: "error",
    error: { details: { dependents: [{ name: "toolbar", dependency: "button" }] } },
  });
  expect(await read("button.ts")).toBe(customized);
  expect(await read("bar.ts")).toBe("bar");
  expect(await read(LOCKFILE_NAME)).toBe(lock);
  expect(await read(JOURNAL_NAME)).toBe("pending");
}, 20000);

it("returns public errors, including the package requirements that caused the conflict", async () => {
  await manifest("example", ["react@18"]);
  await write("package.json", { dependencies: { react: "19" } });
  const result = await client.plan({ registry: "ui", components: ["button"] });
  expect(result).toMatchObject({
    status: "error",
    error: {
      code: "ValidationError",
      details: { conflicts: [{ package: "react", declared: "19" }] },
    },
  });
  const unknown = await client.list("missing.json");
  expect(unknown).toMatchObject({ status: "error", error: { code: "RegistryError" } });
  expect(JSON.stringify(unknown)).not.toMatch(/stack|cause|node_modules/);
});

it("rejects malformed or mutating options from untyped callers", async () => {
  expect(() => createRegpick({ cwd: " " })).toThrow(TypeError);
  // @ts-expect-error Fail closed on a misspelled network policy.
  expect(() => createRegpick({ offine: true })).toThrow(TypeError);
  // @ts-expect-error Booleans must not be coerced.
  expect(() => createRegpick({ offline: "false" })).toThrow(TypeError);
  // @ts-expect-error Only accept real signals.
  expect(() => createRegpick({ signal: {} })).toThrow(TypeError);
  const before = await workspace.files();
  const errors = await Promise.all([
    client.plan({ registry: "ui", components: [] }),
    client.planUpdate({ components: [] }),
    client.planRemoval({ components: [""] }),
    client.validate(" "),
    client.planUpdate({ components: ["button"], exclude: ["button"] }),
    client.planUpdate({ merge: true, overwrite: true }),
    // @ts-expect-error JavaScript callers cannot opt into writes.
    client.plan({ registry: "ui", components: ["button"], dryRun: false }),
    // @ts-expect-error A query cannot override the project.
    client.planUpdate({ cwd: "." }),
    // @ts-expect-error Removing a component is only possible with the CLI.
    client.planRemoval({ components: ["button"], yes: true }),
  ]);
  for (const result of errors)
    expect(result).toMatchObject({
      schemaVersion: 1,
      status: "error",
      error: { code: "ValidationError" },
    });
  expect(await workspace.files()).toEqual(before);
});

it("keeps projects independent when requests overlap", async () => {
  const other = path.join(path.dirname(cwd), "other");
  await mkdir(other);
  const options = { cwd: other };
  const empty = createRegpick(options);
  options.cwd = cwd;
  const [found, missing] = await Promise.all([client.list(), empty.list()]);
  expect(found).toMatchObject({ command: "list", status: "ok" });
  expect(missing).toMatchObject({ status: "error", error: { code: "ValidationError" } });
});

it("captures the selection, flags and exclusions before the first await", async () => {
  const request = { registry: "ui", components: ["button"], diff: false };
  const first = client.plan(request);
  request.components[0] = "toolbar";
  request.diff = true;
  const second = client.plan(request);
  request.registry = "unknown";
  const [button, toolbar] = await Promise.all([first, second]);
  expect(button).toMatchObject({ command: "add", components: [{ name: "button" }] });
  expect(JSON.stringify(button)).not.toContain("diff");
  expect(toolbar).toMatchObject({
    command: "add",
    components: [{ name: "button" }, { name: "toolbar" }],
  });
  expect(JSON.stringify(toolbar)).toContain("+bar");

  await workspace.command("add", "ui", "toolbar", "--yes");
  await manifest("changed upstream");
  const components = ["toolbar"];
  const exclude = ["button"];
  const update = client.planUpdate({ components, exclude });
  const removal = client.planRemoval({ components });
  components[0] = "button";
  exclude.length = 0;
  expect(await update).toMatchObject({ status: "up_to_date" });
  expect(await removal).toMatchObject({ command: "remove", components: [{ name: "toolbar" }] });
});

it("keeps invalid options invalid if they are deleted immediately after a call", async () => {
  const input = { registry: "ui", components: ["button"], dryRun: false };
  const pending = client.plan(input);
  Reflect.deleteProperty(input, "dryRun");
  expect(await pending).toMatchObject({ status: "error", error: { code: "ValidationError" } });
});

it("cancels a pending registry read without affecting other clients or falling back to HTTP offline", async () => {
  const controller = new AbortController();
  const active = createRegpick({ cwd, signal: controller.signal });
  const offline = createRegpick({ cwd, offline: true });
  let calls = 0;
  const server = createServer((request, response) => {
    calls++;
    if (request.url === "/pending.json") return controller.abort();
    response.setHeader("cache-control", "max-age=300");
    response.end(JSON.stringify({ items: [{ name: "icon", files: [] }] }));
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing TCP address");
    const origin = "http://127.0.0.1:" + address.port;
    const url = origin + "/registry.json";
    const [aborted, live] = await Promise.all([
      active.list(origin + "/pending.json"),
      client.list(url),
    ]);
    const cancelled = { status: "error", error: { code: "UserCancelled" } };
    expect(aborted).toMatchObject(cancelled);
    expect(await active.status()).toMatchObject(cancelled);
    expect(live).toMatchObject({ status: "ok", components: [{ name: "icon" }] });
    expect(await offline.list(url)).toMatchObject({
      status: "error",
      error: { message: expect.stringContaining("offline copy") },
    });
    expect(calls).toBe(2);
    await execa(process.execPath, [bin, "list", url, "--cache"], { cwd });
    expect(await offline.list(url)).toEqual(live);
    expect(calls).toBe(3);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}, 15000);
