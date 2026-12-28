import { Effect } from "effect";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCommand } from "@/bootstrap.js";
import { defaultsOnly } from "@/configuration/loader.js";
import { LOCKFILE_NAME } from "@/domain/models/state.js";
import { parseCliArgs } from "./parser.js";

const button = (padding: number, height: number) => `export function Button() {
  return (
    <button
      className="px-${padding} py-2"
      type="button"
      style={{ minHeight: ${height} }}
    >
      Save
    </button>
  );
}
`;

// The standalone demo owns the process. Keep its cache and journal backups
// next to the project so even process.exit can clean up the whole fixture.
function demoProject() {
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), "regpick-demo-"));
  const keys = [process.platform === "win32" ? "TEMP" : "TMPDIR", "REGPICK_CACHE_DIR"];
  const previous = keys.map((key) => [key, process.env[key]] as const);
  for (const key of keys) process.env[key] = root;
  const remove = () => rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  process.once("exit", remove);
  return {
    cwd: path.join(root, "app"),
    release() {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      process.off("exit", remove);
      remove();
    },
  };
}

// Use the actual shadcn adapter, CLI plans, approvals and writer, all offline.
export const demo = () =>
  Effect.acquireUseRelease(
    Effect.sync(demoProject),
    Effect.fnUntraced(function* ({ cwd }: ReturnType<typeof demoProject>) {
      const step = Effect.fnUntraced(function* (...args: string[]) {
        console.log("\nregpick " + args.join(" "));
        const intent = parseCliArgs(["--cwd", cwd, ...args], false);
        if (!intent) throw new Error("Missing demo command");
        const { code, result } = yield* runCommand(intent);
        if (code !== 0) throw new Error("Demo command failed: " + args.join(" "));
        return result;
      });
      const file = path.join(cwd, "src/components/ui/button.tsx");
      const readLock = () => readFileSync(path.join(cwd, LOCKFILE_NAME), "utf8");
      const json = (name: string, value: unknown) =>
        writeFileSync(path.join(cwd, name), JSON.stringify(value));
      const publish = (content: string) =>
        json("r/button.json", {
          name: "button",
          type: "registry:ui",
          files: [{ path: "ui/button.tsx", type: "registry:ui", content }],
        });

      console.log("Offline demo in a temporary project. Only the demo approves its own writes.");
      mkdirSync(path.dirname(file), { recursive: true });
      mkdirSync(path.join(cwd, "r"));
      json("package.json", { private: true });
      json("components.json", {
        aliases: { components: "@/components", utils: "@/lib/utils" },
        registries: { "@demo": "r/{name}.json" },
      });
      json("tsconfig.json", { compilerOptions: { paths: { "@/*": ["./src/*"] } } });
      publish(button(3, 40));
      writeFileSync(file, button(3, 40));
      console.log("Verify the existing button and save its original before editing.");
      yield* step("track", "@demo/button", "--portable", "--offline", "--yes");

      console.log(
        "\nYou changed the padding from px-3 to px-5. The registry raised minHeight from 40 to 44.",
      );
      writeFileSync(file, button(5, 40));
      publish(button(3, 44));
      const update = ["update", "button", "--merge", "--offline"];
      const tracked = readLock();
      const preview = yield* step(...update, "--diff");
      if (
        preview?.command !== "update" ||
        !preview.planId ||
        preview.components[0]?.files.details[0]?.action !== "merge" ||
        readLock() !== tracked ||
        readFileSync(file, "utf8") !== button(5, 40)
      )
        throw new Error("Expected a read-only merge preview.");
      yield* step(...update, "--expect-plan", preview.planId, "--yes");
      if (readFileSync(file, "utf8") !== button(5, 44)) throw new Error("Demo merge failed.");

      console.log(
        "\nThe button keeps px-5 and now has minHeight 44. Check local edits and registry updates separately.",
      );
      const applied = readLock();
      const local = yield* step("status");
      const registry = yield* step(...update, "--check");
      if (
        local?.command !== "status" ||
        local.components[0]?.files[0]?.status !== "modified" ||
        registry?.command !== "update" ||
        registry.status !== "up_to_date"
      )
        throw new Error("Expected a customized button at the current registry revision.");
      console.log("The file is modified locally. The registry check reports up_to_date in JSON.");

      console.log(
        "\nThe registry now changes px-3 to px-4 on the same line you edited. It also raises minHeight to 48.",
      );
      publish(button(4, 48));
      const conflict = yield* step(...update, "--diff");
      if (
        conflict?.command !== "update" ||
        conflict.components[0]?.files.details[0]?.mergeIssue !== "overlap" ||
        readLock() !== applied ||
        readFileSync(file, "utf8") !== button(5, 44)
      )
        throw new Error("Expected a conflict with the local button unchanged.");

      console.log(
        "\nBoth choices cover the whole file. Keeping your file now would skip the height change on line 6.\nTo take just the height, edit it to 48, preview again and keep the reviewed local file.",
      );
      console.log(
        "\nLeave this update pending. In a separate removal, check that your edited file survives.",
      );
      yield* step("remove", "button", "--yes");
      if (readFileSync(file, "utf8") !== button(5, 44)) throw new Error("Demo lost local edits.");
      console.log("Removal stopped tracking and kept your edited file.");
    }),
    ({ release }) => Effect.sync(release),
  ).pipe(
    Effect.provideService(defaultsOnly, true),
    Effect.tap(() =>
      Effect.sync(() =>
        console.log("Demo cleaned up. Try regpick track in an interactive terminal."),
      ),
    ),
  );
