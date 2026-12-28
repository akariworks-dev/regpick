import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import standalone from "ajv/dist/standalone/index.js";
import { defineConfig } from "tsdown";
import { ajv } from "./src/integrations/shadcn/validators.ts";

const validators = resolve("src/integrations/shadcn/validators.ts");

// Keep the allowlist and the shipped notices together. tsdown rejects any
// additional bundled dependency (including transitive ones) until reviewed.
const bundled = [
  "@babel/parser",
  "@clack/core",
  "@clack/prompts",
  "ansi-regex",
  "defu",
  "diff",
  "effect",
  "fast-string-truncated-width",
  "fast-string-width",
  "fast-wrap-ansi",
  "jsonc-parser",
  "nano-spawn",
  "nanoid",
  "picocolors",
  "postcss",
  "sisteransi",
  "source-map-js",
];

function notices(name: string) {
  const dir = "node_modules/" + name;
  const files = readdirSync(dir).filter((file) =>
    /^(license|third_party_notices|notice)(\.|$)/i.test(file),
  );
  if (!files.length) throw new Error("Missing license for " + name);
  return {
    from: files.map((file) => dir + "/" + file),
    to: "dist/licenses/" + name.replace(/^@/, "").replace("/", "-"),
  };
}

export default defineConfig({
  entry: [
    "./src/index.ts",
    "./src/config.ts",
    "./src/review.ts",
    "./src/result.ts",
    "./src/typecheck7.ts",
    "./src/nativeHost.ts",
    "./src/write.ts",
    "./src/plugin.ts",
  ],
  format: ["esm"],
  target: "node24",
  // The default UMD entry does not expose named exports when bundled.
  alias: { "jsonc-parser": resolve("node_modules/jsonc-parser/lib/esm/main.js") },
  deps: { onlyBundle: bundled },
  plugins: [
    {
      name: "shadcn-validators",
      load(id) {
        if (resolve(id) === validators) return standalone.default(ajv);
      },
    },
  ],
  copy: [
    ...bundled.map(notices),
    notices("ajv"),
    { from: "src/integrations/shadcn/schema/LICENSE.md", to: "dist/licenses/shadcn" },
  ],
  clean: true,
  minify: true,
});
