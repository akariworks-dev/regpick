import { expect, it } from "vitest";
import { sourceGraph } from "../../scripts/source-graph.mjs";

const { graph, external, production, sources, reachable, unreachable } = sourceGraph();
const modules = (match: RegExp) => production.filter((file) => match.test(file));

it("reaches every module without cycles, self-imports or a second engine", () => {
  expect(unreachable).toEqual([]);
  for (const [file, names] of external) {
    expect(file).not.toMatch(/^(?:application|domain|engine|interfaces|planning|transactions)\//);
    for (const name of names) {
      expect(name, file).not.toMatch(/^regpick(?:\/|$)/);
      expect(name, file).not.toMatch(/^node:(?:http|https|net|tls|worker_threads)$/);
    }
    expect(sources.get(file), file).not.toMatch(
      /\b(?:fetch|writeFileSync|writeFile|renameSync|unlinkSync|mkdirSync)\s*\(/,
    );
  }
});

it("keeps the public types standalone and parses results without a binary or project I/O", () => {
  for (const file of modules(/^sdk\//)) {
    expect(external.get(file)?.size, file).toBe(0);
    for (const target of graph.get(file)!) expect(target, file).toMatch(/^sdk\//);
  }
  for (const file of reachable(["result.ts"])) {
    expect(file).toMatch(/^(?:result\.ts$|contract\/|core\/|sdk\/)/);
    for (const specifier of external.get(file)!)
      expect(["effect", "jsonc-parser"], file).toContain(specifier);
  }
});

it("only starts processes at the native boundaries and in the project compiler adapter", () => {
  const processes = production.filter((file) => external.get(file)?.has("node:child_process"));
  expect(processes).toEqual([
    "adapters/typescriptNative.ts",
    "bridge/sync.ts",
    "bridge/transport.ts",
    "index.ts",
  ]);
  for (const file of processes.filter((f) => !f.startsWith("adapters/"))) {
    expect(graph.get(file), file).toContain("platform.ts");
  }
  expect([...reachable(["index.ts"])]).toEqual(["index.ts", "platform.ts"]);
});

it("keeps config, review and the extension host independent of the project writer", () => {
  const readers = reachable(["config.ts", "nativeHost.ts", "review.ts", "plugin.ts"]);
  expect(readers).not.toContain("write.ts");
  for (const file of readers) {
    if (file !== "bridge/transport.ts")
      expect(sources.get(file), file).not.toMatch(/["']write["']/);
  }
  for (const entry of ["review.ts", "plugin.ts", "nativeHost.ts"]) {
    expect(reachable([entry]), entry).not.toContain("bridge/transport.ts");
  }
  expect(reachable(["nativeHost.ts"])).not.toContain("platform.ts");
});
