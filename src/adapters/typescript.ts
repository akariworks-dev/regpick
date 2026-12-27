import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { TypecheckResult } from "@/domain/models/preview.js";
import { isGitMetadata, isProjectFile } from "@/domain/pathPolicy.js";
import { proposedFiles } from "./typescriptFiles.js";

type Compiler = typeof import("typescript");
type Source = { id: string; before: { resolved: string; hash: string | null }; content: string };
const incomplete = (reason: string) => ({ status: "incomplete", reason }) as const;

// TypeScript is an explicit, trusted project dependency. Never download a
// compiler, run tsc, or load a compiler selected by a registry item.
export function checkProjectTypes(
  cwd: string,
  name: string,
  sources: readonly Source[],
): TypecheckResult {
  const config = path.resolve(cwd, name);
  if (
    path.isAbsolute(name) ||
    !isProjectFile(cwd, config) ||
    isGitMetadata(name) ||
    !/\.json$/i.test(config)
  )
    return incomplete("Choose a project-relative tsconfig JSON file.");
  try {
    // The target snapshots use native realpaths. Keep both sides of each
    // comparison in the same namespace, including Windows short names.
    const root = realpathSync.native(cwd);
    const resolved = realpathSync.native(config);
    if (!isProjectFile(root, resolved) || isGitMetadata(path.relative(root, resolved)))
      return incomplete("Choose a TypeScript configuration inside the project.");
    if (
      sources.some(
        ({ id, before }) => !isProjectFile(cwd, id) || !isProjectFile(root, before.resolved),
      )
    )
      return incomplete("Expected TypeScript files inside the project.");
  } catch {
    return incomplete("Cannot read the TypeScript configuration. Check the tsconfig path.");
  }
  let ts: Compiler;
  try {
    const load = createRequire(path.join(cwd, "package.json"));
    ts = load("typescript");
  } catch {
    return incomplete("Install TypeScript in the trusted project before checking types.");
  }
  try {
    // TypeScript 7 can resolve successfully while exposing only the version.
    // Preserve the read-only preview contract even when a native tsc exists.
    if (typeof ts?.createProgram !== "function")
      return incomplete(
        "The installed TypeScript module lacks createProgram. Run tsc --noEmit on the reviewed changes in a separate copy.",
      );
    return inspect(ts, cwd, config, sources);
  } catch {
    // Compiler exceptions may contain absolute paths, source text or secrets.
    return incomplete(
      "Could not check the proposed files. Check the project's TypeScript version and configuration.",
    );
  }
}

function inspect(
  ts: Compiler,
  cwd: string,
  config: string,
  sources: readonly Source[],
): TypecheckResult {
  const options = { noEmit: true, noCheck: false, traceResolution: false };
  const created = sources.flatMap(({ before }) => (before.hash === null ? [before.resolved] : []));
  const { physical, readDirectory } = proposedFiles(ts, cwd, created);
  const project = ts.getParsedCommandLineOfConfigFile(config, options, {
    ...ts.sys,
    readDirectory,
    getCurrentDirectory: () => cwd,
    onUnRecoverableConfigFileDiagnostic: () => {},
  });
  if (!project || ts.getConfigFileParsingDiagnostics(project).some((d) => d.code !== 18003))
    return incomplete("Invalid TypeScript configuration. Check it with tsc --noEmit.");
  if (project.projectReferences?.length)
    return incomplete("Choose a single TypeScript configuration without project references.");

  // A new component can create the first file under an include glob. Overlay
  // directories as well as file lookups so existing consumers see new imports.
  const host = ts.createCompilerHost(project.options);
  const key = (file: string) => host.getCanonicalFileName(physical(file));
  const overlay = new Map<string, string>();
  const directories = new Set<string>();
  const roots = new Set(project.fileNames);
  // Keep the spelling chosen by the tsconfig. Adding a second root for
  // the same global script could introduce duplicate declarations.
  const rootNames = new Map(project.fileNames.map((file) => [key(file), file]));
  for (const { id, before, content } of sources) {
    const name = key(id);
    if (name !== host.getCanonicalFileName(before.resolved) || overlay.has(name))
      return incomplete("Expected unique TypeScript files inside the project.");
    overlay.set(name, content);
    if (!rootNames.has(name)) {
      roots.add(id);
      rootNames.set(name, id);
    }
    for (let dir = path.dirname(name); dir !== path.dirname(dir); dir = path.dirname(dir))
      directories.add(dir);
  }
  const { readFile, fileExists, directoryExists } = host;
  host.getCurrentDirectory = () => cwd;
  host.readFile = (file) => overlay.get(key(file)) ?? readFile(file);
  host.fileExists = (file) => overlay.has(key(file)) || fileExists(file);
  host.directoryExists = (dir) => directories.has(key(dir)) || !!directoryExists?.(dir);
  host.trace = () => {};
  host.writeFile = () => {
    throw new Error("Unexpected TypeScript write.");
  };
  const program = ts.createProgram([...roots], project.options, host);
  for (const [name, content] of overlay) {
    const text = program.getSourceFile(rootNames.get(name)!)?.text;
    if (text !== content && text !== content.replace(/^\uFEFF/, ""))
      return incomplete("The compiler could not read every proposed TypeScript file.");
  }
  const diagnostics = ts.getPreEmitDiagnostics(program);
  return {
    status: diagnostics.length ? "failed" : "passed",
    checkedFiles: sources.length,
    diagnosticCount: diagnostics.length,
    // Preserve actionable locations without copying source literals into JSON.
    diagnostics: diagnostics.slice(0, 20).map(({ file, code, start }) => {
      if (!file || start === undefined || !isProjectFile(cwd, file.fileName)) return { code };
      const { line, character } = file.getLineAndCharacterOfPosition(start);
      return {
        code,
        file: path.relative(cwd, file.fileName).split(path.sep).join("/"),
        line: line + 1,
        column: character + 1,
      };
    }),
  };
}
