import { useProject } from "../helpers/project.js";
import { execa } from "execa";
import { once } from "node:events";
import { createServer } from "node:http";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, it, expect } from "vitest";
import { externalId } from "@/__tests__/helpers/state.js";
import { reviewTable, summarizeCandidate, summarizeProject } from "@/review.js";
import { computeHash } from "@/__tests__/helpers/state.js";
import { createRegpick } from "@/config.js";
import { readResult } from "../helpers/jsonResult.js";
import { LOCKFILE_NAME } from "@/__tests__/helpers/state.js";

const bin = path.resolve("bin/regpick.js");
const workspace = useProject();
const { read, json: write } = workspace;
let cwd: string;
const cli = (...args: string[]) => workspace.cli(...args, "--offline");
const command = (...args: string[]) => workspace.command(...args, "--offline");
const item = (name: string, size: number) => ({
  name,
  type: "registry:ui",
  files: [
    { path: name + ".tsx", type: "registry:ui", content: "export const size = " + size + "\n" },
  ],
});
const release = (size: number) => ({
  items: [{ ...item("card", size), registryDependencies: ["icon"] }, item("icon", size)],
});
const args = [
  "update",
  "card",
  "--registry",
  "catalog.json",
  "--candidate",
  "next.json",
  "--merge",
];
beforeEach(async () => {
  cwd = workspace.cwd;
  await write("catalog.json", release(14));
  await write("next.json", release(16));
});

it("keeps candidate conflict guidance separate from live update approvals", async () => {
  await command("add", "catalog.json", "card", "--portable", "--yes");
  const file = "src/card.tsx";
  const local = "export const size = 20\n";
  await workspace.write(file, local);
  const lock = await read(LOCKFILE_NAME);
  const { stdout } = await cli(...args, "--diff");
  expect(stdout).toMatch(/Local +changed line 1\n +Registry +changed line 1/);
  expect(stdout).toMatch(/Overlap +local line 1 \| registry line 1/);
  expect(stdout).toContain("This candidate is read-only.");
  expect(stdout).not.toMatch(/Plan ID|Run regpick update in a terminal|Keep local changes/);
  expect(await read(file)).toBe(local);
  expect(await read(LOCKFILE_NAME)).toBe(lock);
});

it("checks an unpublished artifact including dependencies without loading or replacing the installed source", async () => {
  await command("add", "catalog.json", "card", "--yes");
  await rm(workspace.file("catalog.json"));
  const lock = await read(LOCKFILE_NAME);
  const files = await workspace.files();
  const response = await execa(process.execPath, [bin, ...args, "--check", "--json", "--offline"], {
    cwd,
    reject: false,
  });
  expect(response.exitCode).toBe(1);
  const output = readResult(response.stdout);
  expect(output).toMatchObject({
    status: "updates_available",
    candidateId: computeHash(await read("next.json")),
    externalDependencies: [],
    components: [
      { name: "icon", source: "catalog.json" },
      { name: "card", source: "catalog.json" },
    ],
  });
  expect(output).not.toHaveProperty("planId");
  expect(
    await createRegpick({ cwd, offline: true }).planUpdate({
      components: ["card"],
      registry: "catalog.json",
      candidate: "next.json",
      merge: true,
    }),
  ).toEqual(output);
  expect(await workspace.files()).toEqual(files);
  expect(await read(LOCKFILE_NAME)).toBe(lock);
  expect(await read("src/card.tsx")).toContain("14");
  await write("next.json", release(14));
  expect(readResult((await cli(...args, "--json", "--check")).stdout)).toMatchObject({
    status: "up_to_date",
    candidateId: computeHash(await read("next.json")),
  });
});

it("scopes candidate shadcn items to the selected namespace and keeps built-in dependencies separate", async () => {
  await write("components.json", {
    aliases: { components: "@/components", utils: "@/lib/utils" },
    registries: { "@team": "team-{name}.json", "@shadcn": "ui-{name}.json" },
  });
  await write("tsconfig.json", { compilerOptions: { paths: { "@/*": ["src/*"] } } });
  await write("team-card.json", release(14).items[0]);
  await write("ui-icon.json", item("icon", 14));
  await command("add", "@team/card", "--yes");
  const check = () =>
    cli("update", "card", "--registry", "@team", "--candidate", "next.json", "--diff", "--json");
  const preview = readResult((await check()).stdout);
  expect(preview.externalDependencies).toEqual([
    {
      status: "resolved",
      name: "@shadcn/icon",
      version: null,
      id: externalId(preview.candidateId, "@shadcn/icon"),
      revision: expect.stringMatching(/^[a-f0-9]{64}$/),
    },
  ]);
  expect(preview.components).toHaveLength(1);
  expect(preview.components[0]).toMatchObject({
    name: "@team/card",
    files: { details: [{ path: "src/components/ui/card.tsx", action: "replace" }] },
  });
  await write("next.json", item("icon", 16));
  await expect(check()).rejects.toThrow(/Missing @team\/card/);
  expect(await read("src/components/ui/card.tsx")).toContain("14");
});

it("rejects candidate writes, remote files, ambiguous scopes and incomplete catalogs", async () => {
  await command("add", "catalog.json", "card", "--yes");
  await expect(cli(...args, "--yes")).rejects.toThrow(/read-only/);
  await expect(cli("update", "card", "--candidate", "next.json", "--check")).rejects.toThrow(
    /--registry/,
  );
  await expect(
    cli(
      "update",
      "--registry",
      "catalog.json",
      "--candidate",
      "https://example.com/candidate.json",
      "--dry-run",
    ),
  ).rejects.toThrow(/local JSON/);
  await write("next.json", { items: [{ name: "card", url: "https://example.com/card.json" }] });
  await expect(command(...args, "--check")).rejects.toThrow(/inline file content/);
  await write("next.json", release(16).items[0]);
  await expect(command(...args, "--check")).rejects.toThrow(/Missing registry dependencies/);
  await write("next.json", { items: [item("card", 16), item("card", 18)] });
  await expect(command(...args, "--check")).rejects.toThrow(/Duplicate/);
  expect(await read("src/card.tsx")).toContain("14");
}, 12000);

const original = { ...item("panel", 10), registryDependencies: ["@team/base", "@shared/icon"] };
const base = { ...item("base", 10), registryDependencies: ["@shared/icon"] };
const nested = { ...item("icon", 16), version: "1.2.0", registryDependencies: ["paint"] };
const paint = {
  ...item("paint", 1),
  files: [
    {
      path: "paint.ts",
      type: "registry:lib",
      content: '"use client";\nimport {cn} from "@/lib/utils";\nexport const opacity = 1;\n',
    },
  ],
};
const scope = [
  "update",
  "@team/panel",
  "--registry",
  "@team",
  "--candidate",
  "next.json",
  "--merge",
];
const settings = (alias: string) => ({
  aliases: { components: alias + "/components", utils: alias + "/lib/utils" },
  registries: {
    "@team": "team-{name}.json",
    "@shared": "shared-{name}.json",
    "@shadcn": "ui-{name}.json",
  },
});
const project = async () => {
  await write("components.json", settings("@"));
  await write("tsconfig.json", {
    compilerOptions: { paths: { "@/*": ["src/*"], "~/*": ["src/*"] } },
  });
  await write("team-panel.json", original);
  await write("team-base.json", base);
  await write("shared-icon.json", nested);
  await write("ui-paint.json", paint);
  await write("next.json", {
    regpickRegistry: "@team",
    items: [
      base,
      original,
      { ...item("unselected", 11), registryDependencies: ["@missing/other"] },
    ],
  });
  await command("add", "@team/panel", "--yes", "--portable");
};
it("reports each reached external revision on an unchanged, read-only candidate including transitive dependencies", async () => {
  await project();
  const client = createRegpick({ cwd, offline: true });
  const lock = await read(LOCKFILE_NAME);
  const initial = readResult((await cli(...scope, "--check", "--json")).stdout);
  expect(initial).toMatchObject({
    components: [],
    status: "up_to_date",
    reason: "no_updates",
    scope: { components: 4, registries: 3 },
    candidateId: computeHash(await read("next.json")),
    externalDependencies: [
      { name: "@shadcn/paint", status: "resolved", version: null },
      { name: "@shared/icon", status: "resolved", version: "1.2.0" },
    ],
  });
  const result = await client.planUpdate({
    registry: "@team",
    candidate: "next.json",
    components: ["@team/panel"],
    merge: true,
  });
  expect(result).toEqual(initial);
  const text = (await cli(...scope, "--check")).stdout;
  for (const entry of initial.externalDependencies) {
    expect(text).toContain(entry.name);
    expect(text).toContain(entry.id.slice(0, 12));
    expect(text).toContain(entry.revision.slice(0, 12));
  }
  expect(text).toContain("1.2.0");
  const live = readResult((await cli("update", "--registry", "@team", "--check", "--json")).stdout);
  expect(live).not.toHaveProperty("externalDependencies");
  expect(live).not.toHaveProperty("candidateId");
  await write("components.json", { ...settings("~"), rsc: false });
  await write("shared-icon.json", {
    ...nested,
    description: "another label",
    meta: { private: "private" },
  });
  const changedLayout = readResult((await cli(...scope, "--diff", "--json")).stdout);
  expect(changedLayout.externalDependencies).toEqual(initial.externalDependencies);
  expect(changedLayout.components.map((c: { name: string }) => c.name)).toContain("@shadcn/paint");
  expect(await read(LOCKFILE_NAME)).toBe(lock);
}, 15000);

it("distinguishes upstream file changes under an identical version, preserving candidate bytes, scope and local edits", async () => {
  await project();
  const file = "src/components/ui/icon.tsx";
  const local = (await read(file)).replace("16", "18");
  await writeFile(workspace.file(file), local);
  const doctor = await createRegpick({ cwd, offline: true }).doctor();
  const before = readResult((await cli(...scope, "--check", "--json")).stdout);
  const lock = await read(LOCKFILE_NAME);
  await write("shared-icon.json", { ...nested, files: item("icon", 24).files });
  const after = readResult((await cli(...scope, "--diff", "--json")).stdout);
  expect(before.reason).toBe("no_updates");
  expect(after.status).toBe("updates_available");
  expect(after.scope).toEqual(before.scope);
  expect(after.candidateId).toBe(before.candidateId);
  expect(after).not.toHaveProperty("planId");
  expect(after.externalDependencies[0]).toEqual(before.externalDependencies[0]);
  const next = after.externalDependencies[1];
  expect(next.id).toBe(before.externalDependencies[1].id);
  expect(next.revision).not.toBe(before.externalDependencies[1].revision);
  expect(next.version).toBe(before.externalDependencies[1].version);
  const summaries = [before, after].map((preview, i) => ({
    project: "app-" + i,
    owner: "UI",
    summary: summarizeCandidate(preview, doctor),
  }));
  expect(summaries.map((row) => row.summary.outcome)).toEqual(["current", "conflict"]);
  const report = reviewTable(summaries, { candidate: before.candidateId });
  expect(report).toMatchObject({ ok: false, external: { shared: 2, different: 1, retained: 0 } });
  expect(report.markdown).toContain(next.id.slice(0, 12));
  expect(JSON.stringify([summaries, report])).not.toMatch(
    /@team|@shared|1\.2\.0|paint|icon|export const/,
  );
  expect(await read(LOCKFILE_NAME)).toBe(lock);
  expect(await read(file)).toEqual(local);
}, 12000);

it("marks excluded dependency boundaries without opening them or inventing a revision from installed files", async () => {
  await project();
  const lock = await read(LOCKFILE_NAME);
  await rm(workspace.file("shared-icon.json"));
  await rm(workspace.file("ui-paint.json"));
  const retained = readResult(
    (await cli(...scope, "--check", "--exclude", "@shared/icon", "--json")).stdout,
  );
  expect(retained.reason).toBe("no_updates");
  expect(retained.scope).toEqual({ components: 2, registries: 1 });
  expect(retained.externalDependencies).toEqual([
    {
      id: externalId(retained.candidateId, "@shared/icon"),
      name: "@shared/icon",
      status: "retained",
    },
  ]);
  const rendered = await cli(...scope, "--check", "--exclude", "@shared/icon");
  expect(rendered.stdout + rendered.stderr).toMatch(/revision not checked/);
  const missing = await createRegpick({ cwd, offline: true }).planUpdate({
    registry: "@team",
    candidate: "next.json",
    components: ["@team/panel"],
  });
  expect(missing).toMatchObject({
    status: "error",
    error: { message: expect.stringContaining("@shared/icon") },
  });
  expect(missing).not.toHaveProperty("externalDependencies");
  expect(await read(LOCKFILE_NAME)).toBe(lock);
}, 12000);

it("uses the same revisions across mirrors, a warmed cache and HTTP without extra requests", async () => {
  await project();
  const local = readResult((await cli(...scope, "--check", "--json")).stdout);
  const hits: string[] = [];
  let size = 16;
  const server = createServer((req, res) => {
    hits.push(req.url!);
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "max-age=0");
    if (req.url === "/private/icon.json") {
      return res.end(JSON.stringify({ ...nested, files: item("icon", size).files }, null, 2));
    }
    if (req.url === "/private/paint.json") return res.end(JSON.stringify(paint));
    res.statusCode = 404;
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test HTTP port");
    const endpoint = "http://127.0.0.1:" + address.port + "/private/{name}.json";
    await write("components.json", {
      ...settings("@"),
      registries: { "@team": endpoint, "@shared": endpoint, "@shadcn": endpoint },
    });
    const run = async (mode: string, ...extra: string[]) =>
      readResult(
        (
          await execa(process.execPath, [bin, ...scope, mode, "--diff", "--json", ...extra], {
            cwd,
            env: { REGPICK_CACHE_DIR: workspace.file(".test-cache") },
          })
        ).stdout,
      );
    const online = await run("--cache");
    const requests = ["/private/icon.json", "/private/paint.json"];
    expect(hits).toEqual(requests);
    expect(online).toEqual(local);
    expect(JSON.stringify(online)).not.toContain("private");
    size = 24;
    expect(await run("--offline")).toEqual(local);
    const excluded = await run("--cache", "--exclude", "@shared/icon");
    expect(excluded.externalDependencies).toMatchObject([{ status: "retained" }]);
    expect(hits).toEqual(requests);
    const changed = await run("--cache");
    expect(changed.candidateId).toBe(local.candidateId);
    expect(changed.externalDependencies[1].revision).not.toBe(
      local.externalDependencies[1].revision,
    );
    expect(changed.externalDependencies[0]).toEqual(local.externalDependencies[0]);
    expect(await run("--offline")).toEqual(changed);
    expect(hits).toEqual([...requests, ...requests]);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}, 16000);

it("carries a candidate through the CI exporter and collector and rejects stale summaries", async () => {
  await project();
  const script = path.resolve("examples/ci/review.mjs");
  const doctor = await createRegpick({ cwd }).doctor();
  await write("doctor.json", doctor);
  const roster = [
    { project: "A", owner: "UI", artifact: "first.json" },
    { project: "B", owner: "Design", artifact: "second.json" },
  ];
  await write("roster.json", roster);
  const preview = readResult((await cli(...scope, "--check", "--json")).stdout);
  const exportSummary = async (input: unknown) => {
    const report = await execa(process.execPath, [script, "--doctor", "doctor.json", "--export"], {
      cwd,
      input: JSON.stringify(input),
      reject: false,
    });
    expect(report.stderr).toBe("");
    expect(report.stdout).not.toMatch(/@team|@shared|paint|icon|1\.2\.0|project-private/);
    return { code: report.exitCode, summary: JSON.parse(report.stdout) };
  };
  const collect = () =>
    execa(
      process.execPath,
      [script, "--collect", "roster.json", "--candidate-id", preview.candidateId],
      { cwd, reject: false },
    );
  const first = await exportSummary(preview);
  expect(first).toMatchObject({ code: 0, summary: { version: 3, outcome: "current" } });
  await write("first.json", first.summary);
  await write("second.json", first.summary);
  expect((await collect()).exitCode).toBe(0);
  // Reinstall the same candidate from a mirror with a different version of
  // a transitive dependency. Both consumers can still be locally current.
  await write("ui-paint.json", { ...paint, version: "project-private" });
  await command("update", "@shadcn/paint", "--yes");
  await write("doctor.json", await createRegpick({ cwd }).doctor());
  const other = readResult((await cli(...scope, "--check", "--json")).stdout);
  const second = await exportSummary(other);
  expect(second.code).toBe(0);
  await write("second.json", second.summary);
  const different = await collect();
  expect(different.exitCode).toBe(1);
  expect(different.stdout).toContain("2 current upstream");
  expect(different.stdout).toContain("2 shared · 1 with different revisions");
  expect(different.stdout).not.toMatch(/@team|@shared|paint|icon|1\.2\.0|project-private/);
  const old = summarizeProject(preview, doctor);
  await write("first.json", old);
  await write("second.json", old);
  const mixed = await collect();
  expect(mixed.exitCode).toBe(1);
  expect(mixed.stdout).toContain("Export a v3 candidate summary");
  expect(mixed.stdout).toContain("0 of 2 assessed");
}, 20000);
