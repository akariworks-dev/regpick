import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { execa } from "execa";
import { withProject } from "./project.js";

const references = {
  current: ["src/card.cjs", ".", "src/index.js", "src.js"],
  short: ["src/card.cjs", "./", "src/index.js", "src.js"],
  parent: ["src/ui/card.cjs", "..", "src/index.js", "src.js"],
  root: ["src/card.cjs", "../", "index.js", "index/index.js"],
  nested: ["src/card.cjs", "./kit/", "src/kit/index.js", "src/kit.js"],
  trailing: ["src/card.cjs", "./kit/.", "src/kit/index.js", "src/kit.js"],
  dotted: ["src/card.cjs", "./kit.v2/", "src/kit.v2/index.js", "src/kit.v2.js"],
  repeated: ["src/card.cjs", "./kit//", "src/kit/index.js", "src/kit/index/index.js"],
} as const;
const providers = ["missing", "project", "catalog", "declared", "neighbor"] as const;
type Provider = (typeof providers)[number];
type Reference = keyof typeof references;
const registry = "registry.json";

// Use plain Node. The verification runner's TS loader can resolve an
// additional index/index.js that the application's require would miss.
const resolveModule = `
  const load = require("node:module").createRequire(process.argv[1]);
  try { console.log(load.resolve(process.argv[2])); }
  catch (error) { if (error.code !== "MODULE_NOT_FOUND") throw error; }
`;

async function observe(reference: Reference, provider: Provider) {
  return withProject(reference + " " + provider, async ({ project, write, read, cwd, commit }) => {
    const [file, specifier, index, neighbor] = references[reference];
    const target = provider === "neighbor" ? neighbor : index;
    const supplied = provider === "declared" || provider === "neighbor";
    const content = "module.exports = 1;\n";
    const card = {
      name: "card",
      files: [
        {
          path: file,
          target: file,
          content: "module.exports = require(" + JSON.stringify(specifier) + ");\n",
        },
      ],
      registryDependencies: supplied ? ["kit"] : [],
    };
    const kit = { name: "kit", files: [{ path: target, target, content }] };
    await write(
      registry,
      JSON.stringify({ items: supplied || provider === "catalog" ? [card, kit] : [card] }),
    );
    async function provide() {
      await mkdir(dirname(join(cwd, target)), { recursive: true });
      await write(target, content);
    }
    if (provider === "project") await provide();
    const validation = await project.validate(registry);
    assert(validation.status !== "error", JSON.stringify(validation));
    const [issue] = validation.issues;
    if (issue) {
      assert.equal(validation.issues.length, 1);
      assert.equal(issue.code, "missing_import");
      if ("dependency" in issue && issue.dependency) assert.equal(issue.dependency, "kit");
    }
    const plan = await project.plan({ kind: "add", registry, components: ["card"] });
    if (plan.status === "error") {
      assert.equal(plan.error.code, "ValidationError");
      assert.match(plan.error.message, /Missing local import/);
    } else assert(plan.status === "ready", JSON.stringify(plan));

    // Compare the selected layout to Node's resolver. Use generated fixtures
    // only, without executing any of the modules. A declined plan can still
    // be checked by materializing the proposed provider in the test directory.
    if (plan.status === "ready" && (provider === "project" || provider === "declared")) {
      await commit(plan.ref);
      assert.equal(await read(index), content);
    } else if (supplied) await provide();
    const { stdout } = await execa(process.execPath, [
      "--input-type=commonjs",
      "-e",
      resolveModule,
      join(cwd, file),
      specifier,
    ]);
    assert.equal(stdout, provider === "declared" || provider === "project" ? join(cwd, index) : "");
    return {
      catalog: !issue ? "ok" : "dependency" in issue && issue.dependency ? "hint" : "missing",
      plan: plan.status,
    };
  });
}
type Outcome = Awaited<ReturnType<typeof observe>>;
export const imports: Record<string, Record<string, Outcome>> = {};
for (const name of Object.keys(references) as Reference[]) {
  const cases: Record<string, Outcome> = {};
  for (const provider of providers) cases[provider] = await observe(name, provider);
  imports[name] = cases;
}
