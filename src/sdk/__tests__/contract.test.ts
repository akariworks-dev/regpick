import { expect, expectTypeOf, it } from "vitest";
import {
  type CandidatePreview,
  defineConfig,
  type ConflictReport,
  type Project,
  type ProjectPlan,
  type ProjectReference,
  type ProjectRequest,
  type ProjectSelection,
  type ProjectDraft,
  type RegpickClient,
  type UpdatePlanOptions,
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

it("requires a registry for a candidate and returns evidence without a plan ID", () => {
  expectTypeOf<{ candidate: string }>().not.toExtend<UpdatePlanOptions>();
  expectTypeOf<{ registry: string; candidate: string }>().toExtend<UpdatePlanOptions>();
  expectTypeOf<{ registry: string }>().toExtend<UpdatePlanOptions>();
  type Assessed = Exclude<Awaited<ReturnType<Project["previewCandidate"]>>, { status: "error" }>;
  expectTypeOf<Assessed>().toEqualTypeOf<CandidatePreview>();
  expectTypeOf<Assessed["candidateId"]>().toEqualTypeOf<string>();
  expectTypeOf<Assessed["scope"]["components"]>().toEqualTypeOf<number>();
  expectTypeOf<Assessed["externalDependencies"]["length"]>().toEqualTypeOf<number>();
  expectTypeOf<Assessed>().not.toHaveProperty("planId");
});

it("keeps all engine kinds represented in the shared conflict report", () => {
  expectTypeOf<ResourceKind>().toEqualTypeOf<
    "file" | "css-variable" | "json-property" | "package"
  >();
  expectTypeOf<ConflictReport["counts"]>().toEqualTypeOf<Readonly<Record<ResourceKind, number>>>();
});

it("requires the manager and command arguments for an installation", () => {
  type Command = { readonly command: string; readonly args: readonly string[] };
  expectTypeOf<Extract<PackageExecution, { kind: "install" }>>().toEqualTypeOf<{
    readonly kind: "install";
    readonly manager: string;
    readonly commands: readonly [Command, ...Command[]];
  }>();
});

it("links each plan state to the operation, view and permissions", () => {
  type Ready = Extract<ProjectPlan, { status: "ready" }>;
  type Removal = Extract<Ready, { view: { command: "remove" } }>;
  expectTypeOf<ProjectPlan<"remove">["status"]>().toEqualTypeOf<"ready" | "error">();
  expectTypeOf<Removal["ref"]>().toEqualTypeOf<ProjectReference<"remove">>();
  expectTypeOf<Removal["execution"]["kind"]>().toEqualTypeOf<"none">();
  expectTypeOf<Removal["ref"]["request"]>().toEqualTypeOf<ProjectRequest<"remove">>();
  type Blocked = Extract<ProjectPlan, { status: "blocked" }>;
  expectTypeOf<Blocked["view"]["command"]>().toEqualTypeOf<"track">();
  expectTypeOf<Blocked["view"]["status"]>().toEqualTypeOf<"unverified">();
  type Update = Extract<ProjectPlan<"update">, { status: "ready" }>;
  expectTypeOf<Update["view"]["planId"]>().toEqualTypeOf<string>();
  expectTypeOf<Update["view"]["status"]>().toEqualTypeOf<"updates_available">();
  expectTypeOf<Update["view"]>().not.toHaveProperty("candidateId");
});

it("keeps file and document rounds separate and selects by id or ids", () => {
  type Mixed = { id: string; ids: string[]; choice: "local" };
  expectTypeOf<Mixed>().not.toExtend<ProjectSelection>();
  type Documents = Extract<ProjectDraft, { documents: readonly unknown[] }>;
  expectTypeOf<Documents["questions"]>().toEqualTypeOf<readonly []>();
  expectTypeOf<Documents["documents"][0]["id"]>().toEqualTypeOf<string>();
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
