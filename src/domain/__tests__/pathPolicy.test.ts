import path from "node:path";
import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../configModel.js";
import type { RegistryFile } from "../models/index.js";
import { resolveOutputPathFromPolicy } from "../pathPolicy.js";

const item = { name: "check", type: "registry:icon", files: [], sourceMeta: {} };
const config = { ...DEFAULT_CONFIG, plugins: [] };
const resolve = (file: RegistryFile, options = config) =>
  resolveOutputPathFromPolicy(item, file, "/tmp/project", options);

it("uses the manifest or file type according to policy and normalizes both paths", () => {
  const file = { type: "registry:file", path: "check.ts", target: "src\\ui\\check.ts" };
  expect(resolve(file)).toEqual({
    absoluteTarget: path.resolve("/tmp/project", "src", "ui", "check.ts"),
    relativeTarget: "src/ui/check.ts",
  });
  expect(
    resolve(file, {
      ...config,
      registry: { ...config.registry, preferManifestTarget: false },
    }),
  ).toMatchObject({ relativeTarget: "src/components/ui/check.ts" });
  expect(resolve({ ...file, type: "toString", target: undefined })).toMatchObject({
    relativeTarget: "src/check.ts",
  });
});

it.each(["..\\..\\..\\check.tsx", "icons/nested\\check.tsx"])(
  "maps only the basename of %s under the item type",
  (path) =>
    expect(resolve({ path })).toMatchObject({
      relativeTarget: "src/components/ui/icons/check.tsx",
    }),
);

it.each([".", "..", "icons/..", "icons\\."])("refuses a directory as a filename: %s", (path) => {
  expect(resolve({ path })).toMatchObject({
    message: expect.stringContaining("Missing output filename"),
  });
});

it("checks containment for both explicit targets and mapped directories", () => {
  const outside = { message: expect.stringMatching(/outside project/) };
  expect(resolve({ path: "x", target: "../outside/x" })).toMatchObject(outside);
  expect(
    resolve(
      { type: "style", path: "x" },
      {
        ...config,
        resolve: { ...config.resolve, targets: { style: "../outside" } },
      },
    ),
  ).toMatchObject(outside);
});
