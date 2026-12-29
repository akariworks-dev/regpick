// Source inventory for architecture reviews. Includes type-only and literal dynamic imports.
import { readFileSync } from "node:fs";

import ts from "typescript";
import { sourceGraph } from "./source-graph.mjs";
const {
  files,
  production,
  graph,
  external: packages,
  sources,
  entryPoints,
  outsideEntries,
  unreachable,
} = sourceGraph();
const modules = Object.create(null);
const dependencies = new Map();
const inventory = [];
const markers = { lockfileVersion: [], legacy: [], apiVersion: [] };
const testVersionSites = [];
let testLines = 0;
const group = (file) => (file.includes("/") ? file.split("/")[0] : "(root)");
function recordImports(file, specifiers) {
  const external = new Set();
  for (const spec of specifiers) {
    if (!spec.startsWith("node:") && !spec.startsWith(".")) {
      external.add(
        spec
          .split("/")
          .slice(0, spec.startsWith("@") ? 2 : 1)
          .join("/"),
      );
    }
  }
  for (const name of external) {
    if (!dependencies.has(name)) dependencies.set(name, []);
    dependencies.get(name).push(file);
  }
  return external;
}

for (const file of files) {
  const text = sources.get(file) ?? readFileSync("src/" + file, "utf8");
  const sourceLines = text.trimEnd().split(/\r?\n/);
  const lines = sourceLines.length;
  if (!graph.has(file)) {
    testLines += lines;
    sourceLines.forEach((line, i) => {
      if (line.includes("lockfileVersion")) testVersionSites.push(file + ":" + (i + 1));
    });
    continue;
  }
  const bucket = (modules[group(file)] ??= { files: 0, lines: 0, effect: 0 });
  bucket.files++;
  bucket.lines += lines;
  const external = recordImports(file, packages.get(file));
  if (external.has("effect")) bucket.effect++;
  for (const [name, hits] of Object.entries(markers)) {
    sourceLines.forEach((line, i) => {
      if (line.toLowerCase().includes(name.toLowerCase())) hits.push(file + ":" + (i + 1));
    });
  }
  inventory.push({ file, lines, imports: graph.get(file).size });
}
const incoming = new Map(production.map((file) => [file, 0]));
for (const targets of graph.values())
  for (const file of targets) incoming.set(file, incoming.get(file) + 1);
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
// The Node bootstrap runs before the compiled entry point. Its version
// check is the only production consumer of semver after the Rust cutover.
for (const file of new Set(Object.values(pkg.bin))) {
  const { importedFiles } = ts.preProcessFile(readFileSync(file, "utf8"), true, true);
  recordImports(
    file,
    importedFiles.map(({ fileName }) => fileName),
  );
}
const unusedCandidates = Object.keys(pkg.dependencies).filter((name) => !dependencies.has(name));
const totals = {
  files: production.length,
  lines: inventory.reduce((n, item) => n + item.lines, 0),
  edges: inventory.reduce((n, item) => n + item.imports, 0),
  testAndHelperFiles: files.length - production.length,
  testLines,
};
const ranked = inventory.map((item) => ({ ...item, importers: incoming.get(item.file) }));
const top = (key) => ranked.toSorted((a, b) => b[key] - a[key]).slice(0, 10);
console.log(
  JSON.stringify(
    {
      totals,
      modules,
      entryPoints,
      outsideEntries,
      unreachable,
      unusedCandidates,
      testVersionSites,
      largest: top("lines"),
      mostImported: top("importers"),
      mostImports: top("imports"),
      dependencies: Object.fromEntries(dependencies),
      markers,
    },
    null,
    2,
  ),
);
