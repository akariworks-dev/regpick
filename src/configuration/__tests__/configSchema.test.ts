import { Ajv2020 } from "ajv/dist/2020.js";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { openProject } from "@/config.js";
import { useProject } from "@/__tests__/helpers/project.js";

const validateJson = new Ajv2020({ strict: true }).compile(
  JSON.parse(readFileSync("regpick.config.schema.json", "utf8")),
);

describe("published configuration schema", () => {
  const project = useProject();
  it.each([
    { input: {}, valid: true },
    { input: { install: {}, registry: {}, resolve: {} }, valid: true },
    {
      input: {
        $schema: "./regpick.config.schema.json",
        registry: { sources: { icons: "./icons" } },
      },
      valid: true,
    },
    {
      input: { resolve: { targets: { icon: "src/icons" }, aliases: { "@/lib": "~/lib" } } },
      valid: true,
    },
    { input: { plugins: ["./plugin.mjs"], install: { packageManager: "custom" } }, valid: true },
    {
      input: { resolve: { targets: { icon: "../icons" } }, install: { allowOutsideProject: true } },
      valid: true,
    },
    { input: { resolve: { targets: { icon: "../icons" } } }, valid: false },
    {
      input: { resolve: { targets: { icon: "/icons" } }, install: { allowOutsideProject: false } },
      valid: false,
    },
    { input: { registry: { sources: { foo: 42 } } }, valid: false },
    { input: { registry: { preferManifestTarget: "false" } }, valid: false },
    { input: { install: { packageManager: "" } }, valid: false },
    { input: { install: { overwritePolicy: "replace" } }, valid: false },
    { input: { install: { overwritePolicy: null } }, valid: false },
    { input: { plugins: [{}] }, valid: false },
    { input: { plugins: [""] }, valid: false },
    {
      input: { install: { cssTargets: ["src/styles/theme.css"], jsonTargets: ["tokens.json"] } },
      valid: true,
    },
    {
      input: { install: { cssTargets: ["../theme.css"], allowOutsideProject: true } },
      valid: false,
    },
    { input: { install: { cssTargets: ["src/node_modules/other/theme.css"] } }, valid: false },
    { input: { install: { cssTargets: ["theme.json"] } }, valid: false },
    { input: { install: { jsonTargets: ["package.json"] } }, valid: false },
    { input: { registryUrl: "./missing.json" }, valid: false },
    { input: { install: { targetPath: "./src" } }, valid: false },
    { input: { targetsByType: {} }, valid: false },
  ])("agrees with the Rust loader on $input", async ({ input, valid }) => {
    expect(validateJson(input)).toBe(valid);
    await project.write("regpick.config.json", input);
    await project.write(
      "plugin.mjs",
      'export default {type:"file-transform",apiVersion:1,version:"1",name:"test",transform:()=>null}',
    );
    await project.write("registry.json", [
      { name: "button", files: [{ target: "button.ts", content: "ok" }] },
    ]);
    const result = await openProject({ cwd: project.cwd, offline: true }).list("registry.json");
    if (valid) expect(result.status, JSON.stringify(result)).toBe("ok");
    else
      expect(result, JSON.stringify(result)).toMatchObject({
        status: "error",
        error: { code: "ConfigError" },
      });
  });
});
