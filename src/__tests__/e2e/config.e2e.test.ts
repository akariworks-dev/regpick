import { useProject } from "../helpers/project.js";
import { execa } from "execa";
import { mkdir } from "node:fs/promises";
import { expect, it } from "vitest";

it("imports the public defineConfig API without running the CLI", async () => {
  const script = `
    import { defineConfig } from "regpick";
    const config = defineConfig({ install: { overwritePolicy: "skip" } });
    console.log(config.install.overwritePolicy);
  `;
  const result = await execa("node", ["--input-type=module", "-e", script]);
  expect(result.stdout).toBe("skip");
  expect(result.stderr).toBe("");
});

const project = useProject();
const { read, write, cli, command } = project;

it("keeps an existing config with init --yes and can replace it with --force", async () => {
  const file = "regpick.config.json";
  const invalid = '{"registryUrl":"old"}';
  await write(file, invalid);
  await command("init", "--yes");
  expect(await read(file)).toBe(invalid);
  await expect(cli("list", "utils")).rejects.toThrow(/ConfigError.*regpick.config.json/);
  await command("init", "--force");
  const config = JSON.parse(await read(file));
  expect(config.install.overwritePolicy).toBe("prompt");
  expect(config.registry.sources).toEqual({});
});

it.each([
  [
    "mjs",
    'import { defineConfig } from "regpick"; export default defineConfig({ plugins: ["local-transform"] });',
  ],
  [
    "cjs",
    'const { defineConfig } = require("regpick"); module.exports = defineConfig({ plugins: ["local-transform"] });',
  ],
])(
  "supports older %s init templates and project-local plugin packages under npx",
  async (ext, config) => {
    await write("regpick.config." + ext, config);
    const plugin = "node_modules/local-transform/";
    await mkdir(project.file(plugin), { recursive: true });
    await write(plugin + "package.json", {
      name: "local-transform",
      type: "module",
      exports: "./index.js",
    });
    await write(
      plugin + "index.js",
      'export default { name: "upper", type: "file-transform", apiVersion: 1, version: "1", transform: ({content: code}) => code.toUpperCase() };',
    );
    await project.manifest({ name: "demo", files: [{ path: "demo.txt", content: "test" }] });
    const result = await cli("add", "registry.json", "demo", "--yes");
    expect(result.stdout.match(/Done\./g)).toHaveLength(1);
    expect(await read("src/components/ui/demo.txt")).toBe("TEST");
  },
  15000,
);
