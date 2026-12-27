import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readdir, readFile, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import ts from "typescript";
import { createRegpick } from "../../src/config.js";
import { withProject } from "./project.js";

const paths = ["real", "linked", "other"] as const;
const changes = ["break", "repair", "create", "root"] as const;
type Change = (typeof changes)[number];
const registry = "registry.json";
// Test-only opt-in. Reuse the same model, witnesses and negative controls
// against the native compiler, outside the TypeScript 6 development tree.
const native = process.env.REGPICK_TEST_TYPESCRIPT_7;
const compiler = resolve(native || "node_modules/typescript");
if (native) {
  const pkg = JSON.parse(await readFile(join(compiler, "package.json"), "utf8"));
  assert.equal(pkg.name, "typescript");
  assert.equal(pkg.version, "7.0.2");
  console.log("Checking the overlay with TypeScript " + pkg.version);
}

// Compile from the actual tsconfig after applying. Do not reuse the preview's
// compiler host, proposed roots or directory listing.
function compile(cwd: string) {
  if (native) {
    const result = spawnSync(
      process.execPath,
      [join(compiler, "bin/tsc"), "--noEmit", "--noCheck", "false", "--pretty", "false"],
      { cwd, encoding: "utf8", timeout: 30000 },
    );
    assert.ifError(result.error);
    const codes = [...result.stdout.matchAll(/error TS(\d+):/g)].map((m) => Number(m[1]));
    assert.equal(result.status, codes.length ? 1 : 0, result.stderr || result.stdout);
    return codes;
  }
  const config = ts.getParsedCommandLineOfConfigFile(
    join(cwd, "tsconfig.json"),
    { noEmit: true },
    {
      ...ts.sys,
      getCurrentDirectory: () => cwd,
      onUnRecoverableConfigFileDiagnostic: (d) => assert.fail(String(d.code)),
    },
  );
  assert(config && !config.errors.length);
  const host = ts.createCompilerHost(config.options);
  host.getCurrentDirectory = () => cwd;
  const program = ts.createProgram(config.fileNames, config.options, host);
  return ts.getPreEmitDiagnostics(program).map((d) => d.code);
}

async function observe(destination: string, consumer: string, change: Change) {
  const label = [destination, consumer, change].join(" ");
  return withProject(label, async ({ cwd, project, commit, write, read }) => {
    await mkdir(join(cwd, "node_modules"));
    await symlink(compiler, join(cwd, "node_modules/typescript"), "junction");
    const location = (name: string) => (name === "real" ? "src/real" : name);
    await mkdir(join(cwd, "src/real"), { recursive: true });
    for (const dir of paths.slice(1))
      await symlink(join(cwd, "src/real"), join(cwd, dir), "junction");
    await write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          module: "esnext",
          moduleResolution: "bundler",
          target: "es2022",
          types: [],
          lib: ["es5"],
          strict: true,
          skipLibCheck: true,
          ...(native && { noCheck: true }),
        },
        include: ["main.ts", location(change === "root" ? consumer : "real") + "/**/*.ts"],
      }),
    );

    const good = "export const count = 3;\n";
    const bad = "export const count = 'incorrect';\n";
    const before = change === "repair" ? bad : good;
    const creating = change === "create" || change === "root";
    if (!creating) await write("src/real/counter.ts", before);
    const stem = change === "create" ? "/deep/counter" : "/counter";
    // The tsconfig spelling of a new root determines what ../base means.
    // Leave it unimported so only glob discovery can pick the right path.
    const root = change === "root";
    if (root) {
      await write("src/base.ts", bad);
      await write("base.ts", good);
    }
    const main = root
      ? "export {};\n"
      : "import { count } from './" +
        location(consumer) +
        stem +
        "';\nexport const total: number = count;\n";
    await write("main.ts", main);
    const target = location(destination) + stem + ".ts";
    const content = root
      ? "import { count } from '../base';\nexport const total: number = count;\n"
      : change === "break"
        ? bad
        : good;
    await write(
      registry,
      JSON.stringify({
        items: [
          { name: "counter", files: [{ path: target, target, content }] },
          { name: "app", files: [{ path: "main.ts", target: "main.ts", content: main + "\n" }] },
        ],
      }),
    );

    // Exercise both an existing importer and one in the same proposed batch.
    const request = { registry, components: ["counter"], overwrite: true };
    const plan = await createRegpick({ cwd, offline: true }).plan({ ...request, typecheck: true });
    assert(plan.status === "preview" && plan.typecheck, JSON.stringify(plan));
    const { typecheck } = plan;
    assert(
      typecheck.status === "passed" || typecheck.status === "failed",
      JSON.stringify(typecheck),
    );
    assert.equal(typecheck.checkedFiles, 1);
    const joint = await project.plan({ ...request, kind: "add", components: ["counter", "app"] });
    if (joint.status === "error") assert.match(joint.error.message, /Missing local import/);
    else assert.equal(joint.status, "ready");

    assert.equal(await read("main.ts"), main);
    if (creating) assert.deepEqual(await readdir(join(cwd, "src/real")), []);
    else assert.equal(await read("src/real/counter.ts"), before);
    const add = await project.plan({ ...request, kind: "add" });
    assert(add.status === "ready", JSON.stringify(add));
    await commit(add.ref);
    assert.equal(await read(location(consumer) + stem + ".ts"), content);
    const diagnostics = compile(cwd);
    assert.deepEqual(
      diagnostics,
      change === "break" || (root && consumer === "real") ? [2322] : [],
    );
    return {
      joint: joint.status,
      preview: typecheck.status,
      codes: typecheck.diagnostics.map((d) => d.code).join(","),
      actual: diagnostics.length ? "failed" : "passed",
      expected: diagnostics.join(","),
    };
  });
}
type Outcome = Awaited<ReturnType<typeof observe>>;
export const overlay: Record<string, Record<string, Record<string, Outcome>>> = {};
for (const destination of paths) {
  overlay[destination] = {};
  for (const consumer of paths) {
    const cases: Record<string, Outcome> = {};
    for (const change of changes) cases[change] = await observe(destination, consumer, change);
    overlay[destination][consumer] = cases;
  }
}
