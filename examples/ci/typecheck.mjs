// Pipe a fresh Regpick --diff --json result to this script in the same project.
// TypeScript sees the proposed TS files in memory. Never emit or execute them.
import { readFileSync, lstatSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Ajv from "ajv/dist/2020.js";
import { applyPatch, createTwoFilesPatch } from "diff";
import ts from "typescript";

const schema = createRequire(import.meta.url)("regpick/regpick.result.schema.json");
const valid = new Ajv().compile(schema);

function requireCheck(ok, message) {
  if (!ok) throw new Error(message);
}

function localTarget(file) {
  const segments = file.split("/");
  let target = process.cwd();
  for (const segment of segments) {
    requireCheck(
      segment &&
        !/^(?:\.{1,2}|\.git|\.regpick|node_modules)$/i.test(segment) &&
        !/[\\:]/.test(segment) &&
        ![...segment].some((char) => char.charCodeAt(0) < 32),
      "Expected a project-relative preview path.",
    );
    target = path.join(target, segment);
    const stat = lstatSync(target, { throwIfNoEntry: false });
    requireCheck(!stat?.isSymbolicLink(), "Cannot check a symlinked target.");
  }
  return target;
}

// Recreate the diff to reject accidental patch relocation and mismatched paths.
// This cannot see edits outside a hunk. The CLI's --expect-plan still guards writes.
function proposedFile(file, target) {
  const create = file.action === "create";
  const stat = lstatSync(target, { throwIfNoEntry: false });
  requireCheck(create ? !stat : stat?.isFile(), "The target changed. Generate a fresh preview.");
  requireCheck(typeof file.diff === "string", "A patch is unavailable. Use --diff --json.");
  const old = create ? "" : readFileSync(target, "utf8");
  const next = applyPatch(old, file.diff, { autoConvertLineEndings: false });
  requireCheck(
    typeof next === "string" &&
      createTwoFilesPatch(
        create ? "/dev/null" : "a/" + file.path,
        "b/" + file.path,
        old,
        next,
        undefined,
        undefined,
        { context: 3, timeout: 1000 },
      ) === file.diff,
    "The patch did not match. Generate a fresh preview.",
  );
  return next;
}

// Keep this example copyable to projects on older releases. A consumer can
// read through a link even when the proposed target itself has no links.
function compilerPaths(files) {
  const cache = new Map();
  function physical(name) {
    const file = path.resolve(name);
    if (cache.has(file)) return cache.get(file);
    const parent = path.dirname(file);
    const resolved =
      parent === file || lstatSync(file, { throwIfNoEntry: false })
        ? realpathSync.native(file)
        : path.join(physical(parent), path.basename(file));
    cache.set(file, resolved);
    return resolved;
  }
  // Let TypeScript discover new roots through the configured include globs.
  const tree = new Map();
  const project = physical(process.cwd());
  function directory(dir) {
    if (!tree.has(dir)) {
      tree.set(dir, { files: [], directories: [] });
      const parent = path.dirname(dir);
      if (dir !== project && dir !== parent) directory(parent).directories.push(path.basename(dir));
    }
    return tree.get(dir);
  }
  for (const file of files) {
    if (file.action !== "create" || !/\.(?:[cm]?ts|tsx)$/i.test(file.path)) continue;
    const target = physical(localTarget(file.path));
    directory(path.dirname(target)).files.push(path.basename(target));
  }
  function entries(dir) {
    const extra = tree.get(physical(dir));
    const names = ts.sys.readDirectory(dir, undefined, undefined, undefined, 1);
    return {
      files: [...names.map((f) => path.basename(f)), ...(extra?.files ?? [])],
      directories: [...new Set([...ts.sys.getDirectories(dir), ...(extra?.directories ?? [])])],
    };
  }
  function readDirectory(root, extensions, excludes, includes, depth) {
    requireCheck(typeof ts.matchFiles === "function", "Cannot match proposed TypeScript roots.");
    return ts.matchFiles(
      root,
      extensions,
      excludes,
      includes,
      ts.sys.useCaseSensitiveFileNames,
      process.cwd(),
      depth,
      entries,
      physical,
    );
  }
  return { physical, readDirectory: tree.size ? readDirectory : ts.sys.readDirectory };
}

export function previewTypes(plan, config = "tsconfig.json") {
  requireCheck(
    valid(plan) &&
      (plan.command === "add" || plan.command === "update") &&
      (plan.status === "preview" || plan.status === "updates_available") &&
      !plan.reason,
    "Expected an add or update preview with proposed writes.",
  );
  requireCheck(!plan.skipped.length, "Review skipped files first.");
  requireCheck(
    !plan.packages.dependencies.length && !plan.packages.devDependencies.length,
    "The plan requires package changes. Review and prepare dependencies first.",
  );
  const files = plan.components.flatMap((component) => component.files.details);
  requireCheck(!files.some((file) => file.action === "conflict"), "Resolve file conflicts first.");
  requireCheck(
    !plan.jsonProperties?.some(({ action }) => ["create", "replace", "delete"].includes(action)),
    "A JSON document would change. Check this plan in a separate project.",
  );
  const { physical, readDirectory } = compilerPaths(files);
  const project = ts.getParsedCommandLineOfConfigFile(
    path.resolve(config),
    { noEmit: true, noCheck: false, traceResolution: false },
    {
      ...ts.sys,
      readDirectory,
      onUnRecoverableConfigFileDiagnostic: () => {
        throw new Error("Cannot read the TypeScript configuration.");
      },
    },
  );
  requireCheck(
    project && !project.projectReferences?.length,
    "Choose one TypeScript project without references.",
  );
  // A new component can be the first file under an include glob (TS18003).
  const configErrors = project.errors.filter((error) => error.code !== 18003);
  requireCheck(!configErrors.length, "Check the TypeScript configuration with tsc --noEmit.");
  const host = ts.createCompilerHost(project.options);
  const key = (name) => host.getCanonicalFileName(physical(name));
  const sources = new Map(),
    directories = new Set();
  let styles = 0;
  for (const file of files) {
    if (!["create", "merge", "replace"].includes(file.action)) continue;
    const target = localTarget(file.path);
    if (/\.css$/i.test(target)) {
      styles++;
      continue;
    }
    requireCheck(
      /\.(?:[cm]?ts|tsx)$/i.test(target),
      "Only TypeScript plans with optional CSS files are supported.",
    );
    requireCheck(!sources.has(key(target)), "Duplicate preview target.");
    sources.set(key(target), proposedFile(file, target).replace(/^\uFEFF/, ""));
    for (let dir = path.dirname(target); dir !== path.dirname(dir); dir = path.dirname(dir))
      directories.add(key(dir));
  }
  requireCheck(sources.size, "No TypeScript writes to check.");
  const { readFile, fileExists, directoryExists } = host;
  host.readFile = (name) => sources.get(key(name)) ?? readFile(name);
  host.fileExists = (name) => sources.has(key(name)) || fileExists(name);
  host.directoryExists = (name) => directories.has(key(name)) || directoryExists(name);
  host.writeFile = host.createDirectory = () => {
    throw new Error("Unexpected TypeScript write.");
  };
  // Adding a root here could make an excluded global declaration mask a
  // missing type in the real project. Count imports and references as well.
  const program = ts.createProgram(project.fileNames, project.options, host);
  const seen = new Set();
  for (const file of program.getSourceFiles()) {
    const name = key(file.fileName);
    if (!sources.has(name)) continue;
    requireCheck(file.text === sources.get(name), "TypeScript did not read a proposed file.");
    seen.add(name);
  }
  requireCheck(
    seen.size === sources.size,
    "Choose a tsconfig that covers every proposed TypeScript file.",
  );
  const diagnostics = ts.getPreEmitDiagnostics(program);
  return { checked: sources.size, styles, diagnostics };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    let json = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) json += chunk;
    const { checked, styles, diagnostics } = previewTypes(JSON.parse(json), process.argv[2]);
    console.log(
      "Proposed TypeScript files checked in memory: " +
        checked +
        ". CSS files outside this check: " +
        styles +
        ".",
    );
    if (diagnostics.length) {
      // Keep local paths and diagnostics out of the cross-project summary.
      console.error(ts.formatDiagnostics(diagnostics, ts.createCompilerHost({})));
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(
      "TypeScript check incomplete. " +
        (error instanceof SyntaxError ? "Expected a JSON preview." : error.message),
    );
    process.exitCode = 2;
  }
}
