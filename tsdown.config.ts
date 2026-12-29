import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "tsdown";
// Keep the allowlist and the shipped notices together. tsdown rejects any
// additional bundled dependency (including transitive ones) until reviewed.
const bundled = ["effect", "jsonc-parser"];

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
  copy: [
    ...bundled.map(notices),
    { from: "native/assets/shadcn/LICENSE.md", to: "dist/licenses/shadcn" },
  ],
  clean: true,
  minify: true,
});
