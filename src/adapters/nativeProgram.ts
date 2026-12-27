import { createRequire } from "node:module";
import path from "node:path";
import type { TypecheckResult } from "@/domain/models/preview.js";
import { isProjectFile } from "@/domain/pathPolicy.js";
import { locationAt, nativeFiles, nativeText, previewConfig } from "./nativeFiles.js";
import type { ProposedSource } from "./typescriptFiles.js";

// Only this subset of typescript/unstable/async is needed. The compiler stays
// a dependency of the consuming project, never a dependency of Regpick.
type Diagnostic = { fileName?: string; pos: number; end: number; code: number; text: string };
type Program = {
  getSourceFileNames(): Promise<readonly string[]>;
  getSourceFile(name: string): Promise<{ text: string; end: number } | undefined>;
  getConfigFileParsingDiagnostics(): Promise<readonly Diagnostic[]>;
  getProgramDiagnostics(): Promise<readonly Diagnostic[]>;
  getSyntacticDiagnostics(): Promise<readonly Diagnostic[]>;
  getGlobalDiagnostics(): Promise<readonly Diagnostic[]>;
  getSemanticDiagnostics(): Promise<readonly Diagnostic[]>;
  getDeclarationDiagnostics(): Promise<readonly Diagnostic[]>;
};
type Project = { compilerOptions: Record<string, unknown>; program: Program };
type NativeAPI = new (options: { cwd: string; fs: ReturnType<typeof nativeFiles>["fs"] }) => {
  updateSnapshot(options: { openProjects: string[] }): Promise<{
    getProject(file: string): Project | undefined;
    getProjects(): readonly Project[];
  }>;
  close(): Promise<void>;
};
type Request = { compiler: string; cwd: string; config: string; sources: ProposedSource[] };

async function report(
  cwd: string,
  project: Project,
  checkedFiles: number,
  config: string,
  configLocation: (pos: number) => { line: number; column: number } | undefined,
): Promise<TypecheckResult> {
  const { program, compilerOptions } = project;
  // Match tsc's diagnostic stages. Program and global diagnostics can both
  // include the same option error, so deduplicate before applying the cap.
  let all = await program.getSyntacticDiagnostics();
  if (!all.length)
    all = [...(await program.getProgramDiagnostics()), ...(await program.getGlobalDiagnostics())];
  if (!all.length) all = await program.getSemanticDiagnostics();
  if (!all.length && (compilerOptions.declaration ?? compilerOptions.composite))
    all = await program.getDeclarationDiagnostics();
  const unique = new Map<string, Diagnostic>();
  for (const d of all) unique.set(JSON.stringify([d.fileName, d.pos, d.end, d.code, d.text]), d);
  const diagnostics = [...unique.values()].sort((a, b) => {
    const left = a.fileName ?? "";
    const right = b.fileName ?? "";
    return left < right ? -1 : left > right ? 1 : a.pos - b.pos || a.end - b.end || a.code - b.code;
  });
  return {
    status: diagnostics.length ? "failed" : "passed",
    checkedFiles,
    diagnosticCount: diagnostics.length,
    diagnostics: await Promise.all(
      diagnostics.slice(0, 20).map(async ({ fileName, pos, code }) => {
        if (!fileName || pos < 0 || !isProjectFile(cwd, fileName)) return { code };
        const file = path.relative(cwd, fileName).split(path.sep).join("/");
        if (path.relative(config, fileName) === "") {
          const at = configLocation(pos);
          return at ? { code, file, ...at } : { code };
        }
        const source = await program.getSourceFile(fileName);
        if (!source) return { code };
        const at = locationAt(nativeText(source), pos);
        return at ? { code, file, ...at } : { code };
      }),
    ),
  };
}

export async function inspectNativeTypes({
  compiler,
  cwd,
  config,
  sources,
}: Request): Promise<TypecheckResult> {
  const settings = previewConfig(config, cwd);
  if (settings.text === undefined) return { status: "incomplete", reason: settings.reason };
  const host = nativeFiles(cwd, config, settings.text, sources);
  const { API }: { API: NativeAPI } = createRequire(import.meta.url)(compiler);
  const api = new API({ cwd, fs: host.fs });
  try {
    const snapshot = await api.updateSnapshot({ openProjects: [config] });
    const project = snapshot.getProject(config);
    if (!project || snapshot.getProjects().length !== 1)
      return { status: "incomplete", reason: "Choose a single TypeScript configuration." };
    const { program, compilerOptions } = project;
    if (
      !host.served.has(settings.file) ||
      compilerOptions.noEmit !== true ||
      compilerOptions.noCheck !== false ||
      compilerOptions.traceResolution !== false ||
      (await program.getConfigFileParsingDiagnostics()).length
    )
      return {
        status: "incomplete",
        reason: "Invalid TypeScript configuration. Check it with tsc --noEmit.",
      };

    // The tsconfig can discover a new file under a different directory link.
    // Verify every spelling the compiler actually used, including imports.
    const seen = new Set<string>();
    for (const name of await program.getSourceFileNames()) {
      if (!path.isAbsolute(name)) continue;
      const key = host.physical(name);
      const content = host.overlay.get(key);
      if (content === undefined) continue;
      const source = await program.getSourceFile(name);
      if (!host.served.has(key) || !source || nativeText(source) !== content)
        return {
          status: "incomplete",
          reason: "The compiler could not read the proposed TypeScript content.",
        };
      seen.add(key);
    }
    if (seen.size !== sources.length)
      return {
        status: "incomplete",
        reason: "Choose a tsconfig that covers every proposed TypeScript file.",
      };
    const result = await report(cwd, project, sources.length, config, settings.location);
    if (host.failed())
      return { status: "incomplete", reason: "Could not read the complete TypeScript project." };
    return result;
  } finally {
    await api.close();
  }
}
