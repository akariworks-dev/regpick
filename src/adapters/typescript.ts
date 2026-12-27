import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { TypecheckResult } from "@/domain/models/preview.js";
import { isGitMetadata, isProjectFile } from "@/domain/pathPolicy.js";
import { compilerText, proposedFiles, type ProposedSource as Source } from "./typescriptFiles.js";
import { checkNativeTypes } from "./typescriptNative.js";

type Compiler = typeof import("typescript");
const incomplete = (reason: string) => ({ status: "incomplete", reason }) as const;

// Only the trusted project's installed compiler. Never download a compiler,
// invoke the tsc CLI or select an executable from a registry item.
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
  const load = createRequire(path.join(cwd, "package.json"));
  let ts: Compiler;
  try {
    ts = load("typescript");
  } catch {
    return incomplete("Install TypeScript in the trusted project before checking types.");
  }
  try {
    if (typeof ts?.createProgram !== "function") {
      if (typeof ts?.version === "string" && /^7\.0\.\d+$/.test(ts.version)) {
        const checked = checkNativeTypes(load, cwd, config, sources);
        if (checked) return checked;
      }
      return incomplete(
        "The installed TypeScript module lacks createProgram. Run tsc --noEmit on the reviewed changes in a separate copy.",
      );
    }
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
  for (const { id, before, content } of sources) {
    const name = key(id);
    if (name !== host.getCanonicalFileName(before.resolved) || overlay.has(name))
      return incomplete("Expected unique TypeScript files inside the project.");
    overlay.set(name, compilerText(content));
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
  // Only the tsconfig chooses roots. Forcing an excluded declaration into
  // this list can make a missing global type look available to every caller.
  // Check membership after imports and references have been resolved, using
  // the compiler's spelling even for a file reached through a directory link.
  const program = ts.createProgram(project.fileNames, project.options, host);
  const seen = new Set<string>();
  for (const file of program.getSourceFiles()) {
    const name = key(file.fileName);
    const content = overlay.get(name);
    if (content === undefined) continue;
    if (file.text !== content)
      return incomplete("The compiler could not read every proposed TypeScript file.");
    seen.add(name);
  }
  if (seen.size !== overlay.size)
    return incomplete("Choose a tsconfig that covers every proposed TypeScript file.");
  // Match tsc --noEmit. getPreEmitDiagnostics also reports downstream
  // semantic errors when syntax or compiler options already block checking.
  let found: readonly import("typescript").Diagnostic[] = program.getSyntacticDiagnostics();
  if (!found.length)
    found = [...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics()];
  if (!found.length) found = program.getSemanticDiagnostics();
  if (!found.length && (project.options.declaration ?? project.options.composite))
    found = program.getDeclarationDiagnostics();
  const diagnostics = ts.sortAndDeduplicateDiagnostics(found);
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
