// Source inventory for architecture reviews. Includes type-only and literal dynamic imports.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

export function sourceGraph() {
  const files = readdirSync("src", { recursive: true, encoding: "utf8" })
    .map((file) => file.split(path.sep).join("/"))
    .filter((file) => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file))
    .sort();
  const production = files.filter((file) => !file.includes("__tests__/"));
  const graph = new Map(production.map((file) => [file, new Set()]));
  const external = new Map();
  const sources = new Map();
  for (const [file, imports] of graph) {
    const source = readFileSync("src/" + file, "utf8");
    sources.set(file, source);
    const packages = new Set();
    external.set(file, packages);
    for (const { fileName: spec } of ts.preProcessFile(source, true, true).importedFiles) {
      if (!(spec.startsWith("@/") || spec.startsWith("."))) {
        packages.add(spec);
        continue;
      }
      const local = spec.startsWith("@/")
        ? spec.slice(2)
        : path.posix.join(path.posix.dirname(file), spec);
      const target = graph.has(local) ? local : local.replace(/\.([cm]?)js$/, ".$1ts");
      if (graph.has(target)) imports.add(target);
      else if (!target.endsWith(".json")) throw Error(file + " unresolved import " + spec);
    }
  }

  function reachable(roots) {
    const seen = new Set();
    const stack = new Set();
    function visit(file) {
      if (stack.has(file)) throw Error([...stack, file].join(" -> "));
      if (seen.has(file)) return;
      seen.add(file);
      stack.add(file);
      for (const target of graph.get(file)) visit(target);
      stack.delete(file);
    }
    for (const file of roots) visit(file);
    return seen;
  }
  const entryPoints = ["index.ts", "config.ts", "plugin.ts", "write.ts", "review.ts", "result.ts"];
  // The compiler helper and Rust CLI adapter are standalone processes
  // launched by path. Neither exposes a public SDK entry.
  const runtime = reachable([...entryPoints, "typecheck7.ts", "nativeHost.ts"]);
  const outsideEntries = production.filter((file) => !runtime.has(file));
  // The generator is a separate build-time consumer of source files.
  const generator = "scripts/generate-schemas.ts";
  const imports = ts.preProcessFile(readFileSync(generator, "utf8"), true, true).importedFiles;
  const generated = imports
    .map(({ fileName }) => fileName)
    .filter((name) => name.startsWith("../src/"))
    .map((name) => name.slice(7).replace(/\.js$/, ".ts"));
  const used = reachable([...runtime, ...generated]);
  const unreachable = production.filter((file) => !used.has(file));
  reachable(unreachable);
  return {
    files,
    production,
    graph,
    external,
    sources,
    reachable,
    entryPoints,
    outsideEntries,
    unreachable,
  };
}
