import { useProject } from "../helpers/project.js";
import { execa } from "execa";
import { once } from "node:events";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { beforeEach, expect, it } from "vitest";
import { readResult } from "../helpers/jsonResult.js";

const project = useProject();
const { read, write, command, cli: run } = project;
let cwd: string;
let url: string;
let policy: string;
let malformed: boolean;
let fileStatus: number;
let devDependencies: string[];
let fileBody: string | Buffer | undefined;
let version: number;
let requests: Array<{ url: string; headers: IncomingHttpHeaders }>;
const list = async () => readResult((await run("cache", "list", "--json")).stdout);
const cacheFolder = async () => {
  const parent = path.join(project.cache, "regpick");
  const [name] = await readdir(parent);
  return path.join(parent, name);
};
beforeEach(async () => {
  cwd = project.cwd;
  requests = [];
  version = 1;
  malformed = false;
  fileStatus = 200;
  devDependencies = [];
  fileBody = undefined;
  policy = "max-age=0";
  const server = createServer((request, response) => {
    requests.push({ url: request.url!, headers: request.headers });
    response.setHeader("cache-control", policy);
    response.setHeader("etag", `"v${version}"`);
    response.setHeader("last-modified", "Wed, 21 Oct 2015 07:28:00 GMT");
    if (request.headers["if-none-match"] === `"v${version}"`) {
      response.statusCode = 304;
      return response.end();
    }
    if (malformed) return response.end("<html>temporarily unavailable</html>");
    if (request.url === "/acme/registry.json")
      return response.end(
        JSON.stringify({ items: [{ name: "banner", type: "registry:component" }] }),
      );
    if (request.url === "/acme/banner.json")
      return response.end(
        JSON.stringify({
          name: "banner",
          type: "registry:component",
          registryDependencies: ["button"],
          files: [
            { path: "banner.tsx", content: 'import { Button } from "@/components/ui/button"' },
          ],
        }),
      );
    if (request.url === "/new-york-v4/button.json")
      return response.end(
        JSON.stringify({
          name: "button",
          type: "registry:ui",
          files: [{ path: "button.tsx", content: "export const Button = " + version }],
        }),
      );
    if (request.url?.startsWith("/registry.json"))
      return response.end(JSON.stringify([{ name: "card", href: "./items/card.json" }]));
    if (request.url === "/items/card.json")
      return response.end(
        JSON.stringify({
          name: "card",
          version: String(version),
          dependencies: ["demo-package@1"],
          devDependencies,
          files: [{ path: "card.ts", target: "card.ts" }],
        }),
      );
    if (request.url === "/items/card.ts") {
      response.statusCode = fileStatus;
      if (fileStatus === 206) {
        response.setHeader("content-range", "bytes 0-3/16");
        return response.end("priv");
      }
      return response.end(fileBody ?? "private source " + version);
    }
    response.statusCode = 404;
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing TCP address");
  url = `http://127.0.0.1:${address.port}/registry.json?secret=private`;
  return () => {
    server.close();
    server.closeAllConnections();
  };
});

it("counts overlapping GETs separately from later reads without logging targets", async () => {
  const preload = pathToFileURL(path.resolve("scripts/count-http.mjs")).href;
  const { stdout, stderr } = await execa(
    process.execPath,
    [
      "--import",
      preload,
      "--input-type=module",
      "-e",
      `const url = process.argv[1];
     const read = async (target) => (await fetch(target)).text();
     await Promise.all([read(url), read(url), read(url + "2")]);
     await read(url);`,
      url,
    ],
    { cwd },
  );
  expect(requests).toHaveLength(4);
  expect(stdout).toBe("");
  expect(JSON.parse(stderr)).toEqual({ requests: 4, unique: 2, overlapping: 1 });
});

it("caches a named registry separately from its index and cross-registry dependencies", async () => {
  const { origin } = new URL(url);
  await write("components.json", {
    style: "new-york",
    tailwind: { config: "" },
    aliases: { components: "~/blocks", utils: "~/cn", ui: "~/design" },
    registries: {
      "@acme": origin + "/acme/{name}.json",
      "@shadcn": origin + "/{style}/{name}.json",
    },
  });
  await write("tsconfig.json", {
    compilerOptions: { paths: { "~/*": ["./src/*"] } },
  });
  await command("list", "@acme", "--cache");
  expect(requests.map((r) => r.url)).toEqual(["/acme/registry.json"]);
  await expect(command("add", "@acme/banner", "--offline", "--yes")).rejects.toThrow(
    /offline copy/,
  );
  const online = readResult(
    (await run("add", "@acme/banner", "--cache", "--diff", "--json")).stdout,
  );
  expect(requests.map((r) => r.url)).toEqual([
    "/acme/registry.json",
    "/acme/banner.json",
    "/new-york-v4/button.json",
  ]);
  const offline = readResult(
    (await run("add", "@acme/banner", "--offline", "--diff", "--json")).stdout,
  );
  expect(offline).toEqual(online);
  await command("add", "@acme/banner", "--offline", "--yes");
  expect(await read("src/blocks/banner.tsx")).toContain("~/design/button");
  await run("update", "--offline", "--check");
  expect(requests).toHaveLength(3);
  version++;
  await command("update", "banner", "--cache", "--yes");
  expect(await read("src/design/button.tsx")).toBe("export const Button = 2");
  expect(requests.slice(3).map((r) => r.headers["if-none-match"])).toEqual(['"v1"', '"v1"']);
  expect((await list()).entries).toHaveLength(3);
}, 20000);

it("warms all referenced files, skips package commands offline and keeps output free of source code", async () => {
  await command("validate", url);
  expect((await list()).entries).toEqual([]);
  await expect(stat(project.cache)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(command("add", url, "card", "--offline", "--yes")).rejects.toThrow(/offline copy/);
  expect(requests).toHaveLength(3);
  await command("validate", url, "--cache");
  expect(requests).toHaveLength(6);
  const loaded = await list();
  expect(loaded).toMatchObject({
    command: "cache",
    operation: "list",
    status: "ok",
    schemaVersion: 1,
  });
  expect(loaded.entries).toHaveLength(3);
  expect(JSON.stringify(loaded)).not.toMatch(/secret|private/);
  await write("regpick.config.json", { install: { packageManager: "not-installed" } });
  const result = await run("add", url, "card", "--offline", "--yes");
  expect(result.stdout + result.stderr).toMatch(/Offline mode skipped package installation/);
  expect(await read("card.ts")).toBe("private source 1");
  expect(readResult((await run("update", "--offline", "--check", "--json")).stdout).status).toBe(
    "up_to_date",
  );
  expect(requests).toHaveLength(6);
  expect(await list()).toEqual(loaded);
}, 15000);

it("fetches and updates source with --no-install without resolving a package manager", async () => {
  await write("regpick.config.json", { install: { packageManager: "not-installed" } });
  const added = await run("add", url, "card", "--yes", "--no-install");
  expect(added.stdout + added.stderr).toMatch(/--no-install.*demo-package@1/);
  expect(await read("card.ts")).toBe("private source 1");
  expect((await project.lock()).components.card.dependencies).toEqual(["demo-package@1"]);
  version++;
  devDependencies = ["demo-types@2"];
  const preview = await run("preview", "update", "card", "--no-install", "--json");
  const plan = readResult(preview.stdout);
  expect(plan.packages.devDependencies).toEqual(["demo-types@2"]);
  await command("update", "card", "--no-install", "--expect-plan", plan.planId, "--yes");
  expect(await read("card.ts")).toBe("private source 2");
  expect(await project.files()).toEqual(["card.ts", "regpick.config.json", "regpick.lock.json"]);
}, 15000);

it("retries an invalid JSON manifest even when the response advertised a long lifetime", async () => {
  policy = "max-age=86400";
  malformed = true;
  await expect(command("list", url, "--cache")).rejects.toThrow(/JSON/);
  expect((await list()).entries).toEqual([]);
  await expect(command("list", url, "--offline")).rejects.toThrow(/offline copy/);
  expect(requests).toHaveLength(1);
  malformed = false;
  await command("list", url, "--cache");
  await command("list", url, "--offline");
  expect(requests).toHaveLength(3);
  expect(requests[1].headers["if-none-match"]).toBeUndefined();
}, 15000);

it.each([204, 206])(
  "refuses HTTP %i for files with and without a cache",
  async (status) => {
    fileStatus = status;
    for (const flags of [[], ["--cache"]])
      await expect(command("add", url, "card", "--yes", ...flags)).rejects.toThrow(
        "HTTP " + status,
      );
    expect((await list()).entries).toHaveLength(2);
    await expect(command("add", url, "card", "--yes", "--offline")).rejects.toThrow(/offline copy/);
    expect(await project.files()).toEqual([]);
    expect(requests).toHaveLength(6);
    fileStatus = 200;
    await command("validate", url, "--cache");
    expect((await list()).entries).toHaveLength(3);
  },
  15000,
);

it("keeps installed files and state intact on invalid UTF-8 or 204, and accepts an empty 200", async () => {
  await write("package.json", { dependencies: { "demo-package": "1" } });
  const installed = path.join(cwd, "card.ts");
  const lock = path.join(cwd, "regpick.lock.json");
  fileBody = "\uFEFFżółty\n";
  await command("add", url, "card", "--yes");
  const original = await readFile(lock, "utf8");
  version++;
  fileBody = Buffer.from([0xc3, 0x28]);
  for (const args of [[], ["--cache"]])
    await expect(command("update", "--yes", ...args)).rejects.toThrow(/UTF-8/);
  expect((await list()).entries).toHaveLength(2);
  fileStatus = 204;
  await expect(command("update", "--yes", "--cache")).rejects.toThrow(/HTTP 204/);
  expect(await readFile(installed, "utf8")).toBe("\uFEFFżółty\n");
  expect(await readFile(lock, "utf8")).toBe(original);
  fileStatus = 200;
  fileBody = "";
  await command("update", "--yes", "--cache");
  expect(await readFile(installed, "utf8")).toBe("");
  expect((await list()).entries).toHaveLength(3);
  await run("update", "--offline", "--check");
}, 20000);

it("conditionally revalidates stale copies, reuses fresh responses and replaces changed content", async () => {
  const fetchList = async () => readResult((await run("list", url, "--cache", "--json")).stdout);
  expect((await fetchList()).components[0].version).toBe("1");
  expect((await fetchList()).components[0].version).toBe("1");
  expect(requests).toHaveLength(4);
  for (const request of requests.slice(2)) {
    expect(request.headers["if-none-match"]).toBe('"v1"');
    expect(request.headers["if-modified-since"]).toBe("Wed, 21 Oct 2015 07:28:00 GMT");
  }
  version = 2;
  policy = "max-age=3600";
  expect((await fetchList()).components[0].version).toBe("2");
  expect((await fetchList()).components[0].version).toBe("2");
  expect(requests).toHaveLength(6);
  version = 3;
  expect(readResult((await run("list", url, "--json")).stdout).components[0].version).toBe("3");
  expect(requests).toHaveLength(8);
});

it.each(["no-store", "no-cache", "must-revalidate, max-age=0"])(
  "honors %s when offline",
  async (directive) => {
    await command("list", url, "--cache");
    policy = directive;
    await command("list", url, "--cache");
    const count = requests.length;
    await expect(command("list", url, "--offline")).rejects.toThrow(/offline copy/);
    expect(requests).toHaveLength(count);
    if (directive === "no-store") expect((await list()).entries).toEqual([]);
  },
);

it("rejects corruption offline and repairs it online without leaking a partial install", async () => {
  await command("validate", url, "--cache");
  const dir = await cacheFolder();
  const names = await readdir(dir);
  const paths = names.map((name) => path.join(dir, name));
  const contents = await Promise.all(paths.map((file) => readFile(file, "utf8")));
  const i = contents.findIndex((value) => value.includes("private source"));
  expect(i).toBeGreaterThanOrEqual(0);
  await writeFile(paths[i], contents[i].replace("private source", "broken source"));
  await expect(command("add", url, "card", "--offline", "--yes")).rejects.toThrow(/offline copy/);
  expect(await project.files()).toEqual([]);
  expect(requests).toHaveLength(3);
  await command("validate", url, "--cache");
  expect(requests[5].headers["if-none-match"]).toBeUndefined();
  await command("validate", url, "--offline");
  expect(requests).toHaveLength(6);
});

it("scopes reads and cleanup to the project and ignores unrelated files", async () => {
  await command("list", url, "--cache");
  const dir = await cacheFolder();
  await writeFile(path.join(dir, "unrelated"), "keep");
  const other = path.join(cwd, "other");
  await mkdir(other);
  await expect(run("list", url, "--offline", "--cwd", other)).rejects.toThrow(/offline copy/);
  await run("list", url, "--cache", "--cwd", other);
  await expect(command("cache", "clean")).rejects.toThrow(/--yes/);
  expect((await list()).entries).toHaveLength(2);
  await command("cache", "clean", "--yes");
  expect((await list()).entries).toHaveLength(0);
  expect(await readdir(dir)).toEqual(["unrelated"]);
  await run("list", url, "--offline", "--cwd", other);
  expect(requests).toHaveLength(4);
}, 15000);

it("reports cache sizes and clears HTTP entries without removing private originals", async () => {
  await command("list", url, "--cache");
  await write("local.json", {
    items: [{ name: "sample", files: [{ path: "file.ts", content: "hello" }] }],
  });
  await command("add", "local.json", "sample", "--save-base", "--yes");
  const { stdout } = await run("cache", "list");
  expect(stdout).toMatch(/Private originals: 1 \(70 bytes\)/);
  expect(stdout).toMatch(/HTTP responses: [1-9]/);
  await command("cache", "clean", "--http-only", "--yes");
  expect((await list()).entries).toEqual([
    expect.objectContaining({ name: expect.stringMatching(/^base-/) }),
  ]);
});
