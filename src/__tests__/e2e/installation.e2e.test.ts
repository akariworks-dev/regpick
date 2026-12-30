import { mkdir } from "node:fs/promises";
import { beforeEach, describe, expect, it } from "vitest";
import { computeHash } from "@/__tests__/helpers/state.js";
import { useProject } from "../helpers/project.js";

describe("installation and update", () => {
  const { command, file, read, write, lock, manifest } = useProject();
  const writeRegistry = (value: string) =>
    manifest(
      { name: "other", files: [{ path: "other.ts", content: "unselected" }] },
      {
        name: "button",
        type: "registry:component",
        version: "2.0.0",
        files: [
          {
            path: "button.ts",
            content: 'import { x } from "@/util"; export const name = "' + value + '";',
          },
        ],
      },
    );

  beforeEach(async () => {
    await writeRegistry("initial");
    await mkdir(file("ui"));
    await write("ui/util.ts", "export const x = 1");
    await write(
      "regpick.config.mjs",
      `
      export default {
        install: { overwritePolicy: "skip" },
        resolve: { aliases: { "@/util": "./util" }, targets: { "registry:component": "ui" } },
        plugins: [{ type: "file-transform", apiVersion: 1, version: "1", name: "banner", transform: ({content: code}) => "// generated\\n" + code }],
      };`,
    );
  });

  it("compares and stores transformed content consistently across add and update", async () => {
    await command("add", "registry.json", "--select=button", "--yes");
    const content = await read("ui/button.ts");
    expect(content).toBe(
      '// generated\nimport { x } from "./util"; export const name = "initial";',
    );
    const before = await lock();
    expect(Object.keys(before.components)).toEqual(["button"]);
    expect(before.components.button).toMatchObject({
      version: "2.0.0",
      files: [{ path: "ui/button.ts", hash: computeHash(content) }],
    });
    await command("update", "--yes");
    expect(await lock()).toEqual(before);
    await writeRegistry("new");
    await command("update", "--yes");
    const after = await read("ui/button.ts");
    expect(after).toBe(content.replace("initial", "new"));
    expect((await lock()).components.button.files[0].hash).toBe(computeHash(after));
    await expect(read(".regpick-journal.json")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("preserves skipped files and their lock records until --overwrite is explicit", async () => {
    await command("add", "registry.json", "button", "--yes");
    const before = await lock();
    await write("ui/button.ts", "local edits");
    await writeRegistry("changed");
    await command("add", "registry.json", "button", "--yes");
    expect(await read("ui/button.ts")).toBe("local edits");
    expect(await lock()).toEqual(before);
    await command("add", "registry.json", "button", "--yes", "--overwrite");
    expect(await read("ui/button.ts")).toContain("changed");
  });

  it("reports a synchronous transform error before touching the journal or files", async () => {
    await write(
      "regpick.config.mjs",
      `
      export default { plugins: [{
        type: "file-transform", apiVersion: 1, version: "1", name: "bad", transform() { throw new Error("broken"); }
      }] };`,
    );
    await expect(command("add", "registry.json", "button", "--yes")).rejects.toThrow(
      /bad.*transform failed/,
    );
    for (const file of [
      ".regpick-journal.json",
      "regpick.lock.json",
      "src/components/ui/button.ts",
    ]) {
      await expect(read(file)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });
});
