import { Ajv2020 } from "ajv/dist/2020.js";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { openProject } from "@/config.js";
import { useProject } from "@/__tests__/helpers/project.js";

const schema = JSON.parse(readFileSync("regpick.registry.schema.json", "utf8"));
const validate = new Ajv2020({ strict: true }).compile(schema);

const project = useProject();

it.each(
  [
    { items: [] },
    [{ name: "theme", dependencies: ["@org/theme@workspace:*"], extension: { color: "red" } }],
    { title: "icon", files: [{ content: "", target: "icon.ts" }] },
    { name: "link", files: [{ url: "https://example.com/file.ts" }] },
    { items: [{ url: "a.json" }, { href: "./b.json", name: "alias" }, { path: "c.json" }] },
    [{ name: "inline", url: "metadata", files: [{ path: "button.ts" }] }],
  ].map((input) => ({ input })),
)("accepts supported manifests $input", ({ input }) => {
  expect(validate(input), JSON.stringify(validate.errors)).toBe(true);
});

it.each(
  [
    {},
    { name: "missing-files" },
    { items: "wrong" },
    [null],
    { name: "invalid-list", files: [], items: [null] },
    { files: [] },
    [{ name: " " }],
    [{ name: " ", title: "title" }],
    [{ title: " " }],
    [{ href: "" }],
    [{ name: "bad", path: false }],
    [{ name: "bad", url: "a", files: false }],
    [{ name: "bad", files: [{ content: 3 }] }],
    [{ name: "bad", files: [{ target: "missing-source.ts" }] }],
    [{ name: "bad", registryDependencies: ["  "] }],
    [{ name: "bad", devDependencies: [123] }],
  ].map((input) => ({ input })),
)("rejects malformed entries $input", ({ input }) => {
  expect(validate(input)).toBe(false);
});

it("matches the Rust validator on both dependency fields", async () => {
  for (const spec of [
    "",
    " ",
    " --flag",
    "a\nb",
    "a\rb",
    "a\0b",
    "ui@^1 || ^2",
    "@org/pkg@file:./my package",
    "next@canary",
    "git+ssh://git@host/repo.git",
  ]) {
    for (const group of ["dependencies", "devDependencies"]) {
      const registry = [{ name: "button", [group]: [spec] }];
      await project.write("registry.json", registry);
      const result = await openProject({ cwd: project.cwd, offline: true }).validate(
        "registry.json",
      );
      expect(result.status).not.toBe("error");
      expect(validate(registry), spec + " " + JSON.stringify(result)).toBe(result.status === "ok");
    }
  }
});

it("accepts both example registries with local schema links", () => {
  for (const name of ["simple-utils-registry", "complex-ui-registry"]) {
    const file = JSON.parse(readFileSync("examples/" + name + "/registry.json", "utf8"));
    expect(file.$schema).toBe("../../regpick.registry.schema.json");
    expect(validate(file), JSON.stringify(validate.errors)).toBe(true);
  }
});

it("accepts the downloadable website demo", () => {
  const demo = JSON.parse(readFileSync("website/src/data/demo.json", "utf8"));
  expect(validate(demo), JSON.stringify(validate.errors)).toBe(true);
});
