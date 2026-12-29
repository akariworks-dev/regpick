import { expect, expectTypeOf, it } from "vitest";
import {
  defineConfig,
  type ConflictReport,
  type Project,
  type RegpickClient,
  type DoctorOptions,
  type ValidationOptions,
  type ProjectDisplayOptions,
  type ResourceKind,
  type PackageExecution,
  type PluginConfig,
  type RegpickPlugin,
  type RegpickConfig,
  type RegpickConfigInput,
} from "@/config.js";
import type { ResourceTestCase, testResources } from "@/plugin.js";

it("keeps all engine kinds represented in the shared conflict report", () => {
  expectTypeOf<ResourceKind>().toEqualTypeOf<
    "file" | "css-variable" | "json-property" | "package"
  >();
  expectTypeOf<ConflictReport["counts"]>().toEqualTypeOf<Readonly<Record<ResourceKind, number>>>();
});

it("requires the manager and command arguments for an installation", () => {
  expectTypeOf<Extract<PackageExecution, { kind: "install" }>>().toEqualTypeOf<{
    readonly kind: "install";
    readonly manager: string;
    readonly commands: readonly { readonly command: string; readonly args: readonly string[] }[];
  }>();
});

it("keeps inline JS plugins typed and preserves module names in config inputs", () => {
  expectTypeOf<RegpickConfig["plugins"]>().toEqualTypeOf<(string | RegpickPlugin)[]>();
  expectTypeOf<PluginConfig["plugins"]>().toEqualTypeOf<RegpickPlugin[]>();
  expectTypeOf<RegpickConfigInput["install"]>().toEqualTypeOf<
    Partial<PluginConfig["install"]> | undefined
  >();
  const transform = {
    type: "file-transform",
    apiVersion: 1,
    version: "1",
    name: "target",
    transform({ content, path }) {
      return path + "/" + content;
    },
  } satisfies RegpickPlugin;
  const { plugins } = defineConfig({ plugins: [transform] });
  expect(plugins[0].version).toBe("1");
  expect(transform.transform({ component: "demo", path: "ui", content: "demo.ts" })).toBe(
    "ui/demo.ts",
  );
});

it("keeps named SDK options aligned with public method signatures", () => {
  expectTypeOf<Parameters<RegpickClient["doctor"]>[0]>().toEqualTypeOf<DoctorOptions | undefined>();
  expectTypeOf<Parameters<RegpickClient["validate"]>[1]>().toEqualTypeOf<
    ValidationOptions | undefined
  >();
  expectTypeOf<Parameters<Project["plan"]>[1]>().toEqualTypeOf<ProjectDisplayOptions | undefined>();
  expectTypeOf<Parameters<Project["resolve"]>[2]>().toEqualTypeOf<
    ProjectDisplayOptions | undefined
  >();
  expectTypeOf<Parameters<typeof testResources>[0]>().toEqualTypeOf<readonly ResourceTestCase[]>();
});
