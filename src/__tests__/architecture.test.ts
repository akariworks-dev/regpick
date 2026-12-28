import { expect, it } from "vitest";
import { sourceGraph } from "../../scripts/source-graph.mjs";

const { graph, external, production, sources, reachable, unreachable } = sourceGraph();
const modules = (match: RegExp) => production.filter((file) => match.test(file));

it("reaches every module from a runtime entry or schema generation without cycles or self-imports", () => {
  expect(unreachable).toEqual([]);
  for (const [file, names] of external)
    for (const name of names) expect(name, file).not.toMatch(/^regpick(?:\/|$)/);
});

it("keeps decisions independent of I/O, terminal code and persistence versions", () => {
  for (const file of reachable(modules(/^(?:domain|engine|review|core)\//))) {
    expect(file).toMatch(/^(?:domain|engine|review|core|sdk)\//);
    for (const name of external.get(file)!)
      expect(name, file).not.toMatch(
        /^(?:(?:node:)?(?:fs|child_process|https?|net|tls|worker_threads)|execa|nano-spawn|undici)(?:\/|$)/,
      );
  }
  for (const file of modules(/^(?:domain|engine|planning)\//))
    expect(sources.get(file), file).not.toMatch(/\blockfileVersion\b/);
  for (const file of modules(/^review\/(?!.*[Mm]arkdown)/))
    for (const target of graph.get(file)!)
      expect(target, file).not.toMatch(
        /^(?:domain\/models\/results|review\/(?:markdown|readinessMarkdown))\.ts$/,
      );
});

it("keeps the public types standalone and terminal dependencies out of shared operations", () => {
  for (const file of modules(/^sdk\//)) {
    expect(external.get(file)?.size, file).toBe(0);
    for (const target of graph.get(file)!) expect(target, file).toMatch(/^sdk\//);
  }
  for (const file of reachable(modules(/^(?:application|planning|transactions)\//)))
    expect(file).not.toMatch(/^interfaces\//);
  const shared = modules(/^(?!bootstrap\.ts|index\.ts|interfaces\/(?:cli|prompt|terminal))/);
  for (const file of reachable(shared))
    expect(file).not.toMatch(/^interfaces\/(?:cli|prompt|terminal)/);
  for (const file of modules(/^interfaces\/cli\/(?:parser|options|projectArgs|outcome)\.ts$/)) {
    for (const target of graph.get(file)!)
      expect(target, file).toMatch(
        /^(?:core\/|domain\/|interfaces\/cli\/(?:options|projectArgs)\.ts$)/,
      );
    for (const name of external.get(file)!) expect(name, file).toMatch(/^node:(?:path|util)$/);
  }
});

it("keeps parsing CLI output independent of project configuration, reporting and I/O", () => {
  for (const file of reachable(["result.ts"])) {
    expect(file).toMatch(/^(?:result\.ts$|domain\/|core\/|sdk\/)/);
    for (const specifier of external.get(file)!)
      expect(["effect", "jsonc-parser"], file).toContain(specifier);
  }
});

it("keeps project writers unreachable from readers, planning and the Rust CLI adapter", () => {
  for (const file of reachable(["config.ts", "nativeHost.ts", ...modules(/^planning\//)])) {
    expect(file).not.toMatch(
      /^(?:transactions\/|write\.ts|application\/(?:apply|command|configuration|pack|reviewed)\.|adapters\/(?:fs\/writer|lockfile\/service|fileWriter|projectLock|starter|exec\/|journal\/))/,
    );
    expect(sources.get(file), file).not.toMatch(/yield\*\s*ProjectWriter\b/);
  }
  for (const file of modules(/^planning\//))
    for (const target of graph.get(file)!)
      expect(target, file).not.toMatch(/^(?:application|interfaces)\//);
});

it("acquires mutation services in a locked session or an exclusively created starter", () => {
  for (const [file, imports] of graph) {
    for (const target of imports) {
      if (/^adapters\/(?:projectLock\.|exec\/|journal\/service\.)/.test(target))
        expect(file, target).toBe("transactions/session.ts");
      if (target === "adapters/fs/writer.ts")
        expect(["transactions/session.ts", "adapters/starter.ts"]).toContain(file);
      if (target === "adapters/lockfile/service.ts") expect(file).toMatch(/^transactions\//);
      if (target === "transactions/commit.ts") expect(file).toBe("application/apply.ts");
      if (target === "adapters/fileWriter.ts") expect(file).toBe("transactions/commit.ts");
      if (target === "engine/review.ts") expect(file).toMatch(/^(?:planning|application)\//);
      if (/^(?:interfaces\/|bootstrap\.|write\.)/.test(file))
        expect(target, file).not.toMatch(
          /^(?:transactions\/|adapters\/(?:journal\/|exec\/|fileWriter\.|projectLock\.))/,
        );
    }
  }
});

it("runs Effect only at CLI, SDK and plugin promise boundaries", () => {
  const boundaries = [
    "index.ts",
    "interfaces/project/runtime.ts",
    "pluginTests.ts",
    "registry/source.ts",
  ];
  for (const [file, source] of sources)
    if (!boundaries.includes(file))
      expect(source, file).not.toMatch(/\bEffect\.run(?:Promise|Sync|Fork|Callback)\w*\s*\(/);
});
