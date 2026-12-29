// Build only the private package's adapters. Keep their imports and
// native executable path out of the regular npm release.
import { build } from "tsdown";
import { join, resolve } from "node:path";

export async function buildSdk(root) {
  await build({
    config: false,
    entry: {
      pluginTests: resolve("native/sdk/pluginTests.ts"),
      review: resolve("native/sdk/review.ts"),
      config: resolve("native/sdk/config.ts"),
      write: resolve("native/sdk/write.ts"),
    },
    outDir: join(root, "dist/sdk"),
    clean: true,
    format: ["esm"],
    target: "node24",
    platform: "node",
    minify: true,
    dts: false,
    deps: { onlyBundle: ["effect"] },
    logLevel: "warn",
  });
}
