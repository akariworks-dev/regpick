import assert from "node:assert/strict";
import { mkdir, rmdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { LOCKFILE_NAME } from "../../src/domain/models/state.js";
import { withProject } from "./project.js";

const registry = "registry.json";
const operations = [
  "add",
  "update",
  "alias",
  "joint",
  "move",
  "release",
  "neighbor",
  "document",
  "track",
] as const;
type Operation = (typeof operations)[number];
type Position = "parent" | "child";
const item = (name: string, path: string) => ({
  name,
  files: [{ path, target: path, content: name }],
});

// An absent target can still have an owner. Check the decision before apply,
// including plans assembled from two registries with separate target checks.
async function observe(position: Position, operation: Operation) {
  return withProject(
    position + " " + operation,
    async ({ cwd, project, commit, write, read, erase }) => {
      const parent = operation === "document" && position === "parent" ? "slot.json" : "slot";
      const child = parent + (operation === "document" ? "/data.json" : "/card.ts");
      const previous = position === "parent" ? parent : child;
      const incoming = position === "parent" ? child : parent;
      const next =
        operation === "neighbor"
          ? parent + "-copy"
          : operation === "alias"
            ? "link/" + incoming
            : incoming;
      const first = item("a", previous);
      const second = item("b", "before.ts");
      const add = async (source: string, ...components: string[]) => {
        const plan = await project.plan({ kind: "add", registry: source, components });
        assert(plan.status === "ready", JSON.stringify(plan));
        await commit(plan.ref);
      };
      if (operation === "joint") {
        await write(registry, JSON.stringify(item("a", "initial.ts")));
        await write("other.json", JSON.stringify(second));
        await add(registry, "a");
        await add("other.json", "b");
        await write(registry, JSON.stringify(first));
        await write("other.json", JSON.stringify(item("b", next)));
      } else {
        if (operation === "document") {
          await write(
            "regpick.config.json",
            JSON.stringify({ install: { jsonTargets: [previous] } }),
          );
          if (position === "child") await mkdir(join(cwd, parent));
          await write(previous, "{}");
          await write(
            registry,
            JSON.stringify({
              ...item("a", "theme.ts"),
              jsonProperties: [{ path: previous, pointer: "/gap", value: 1 }],
            }),
          );
        } else {
          await write(registry, JSON.stringify({ items: [first, second] }));
        }
        await add(registry, ...(operation === "update" ? ["a", "b"] : ["a"]));
        await erase(previous);
        if (position === "child") await rmdir(join(cwd, parent));
        if (operation === "release") {
          const remove = await project.plan({ kind: "remove", components: ["a"] });
          assert(remove.status === "ready", JSON.stringify(remove));
          await commit(remove.ref);
        }
        if (operation === "alias") await symlink(cwd, join(cwd, "link"), "junction");
        if (operation === "track") {
          await mkdir(join(cwd, parent));
          await write(next, "b");
        }
        await write(registry, JSON.stringify(item(operation === "move" ? "a" : "b", next)));
      }
      const before = await read(LOCKFILE_NAME);
      const plan =
        operation === "joint"
          ? await project.plan({ kind: "update" })
          : operation === "update" || operation === "move"
            ? await project.plan({ kind: "update", components: [operation === "move" ? "a" : "b"] })
            : await project.plan({
                kind: operation === "track" ? "track" : "add",
                registry,
                components: ["b"],
              });
      assert.equal(await read(LOCKFILE_NAME), before);
      if (plan.status === "error") {
        assert.equal(plan.error.code, "ValidationError");
        assert.match(plan.error.message, /required as a directory/);
        return "rejected";
      }
      assert(plan.status === "ready", JSON.stringify(plan));
      if (operation === "move" || operation === "release" || operation === "neighbor") {
        await commit(plan.ref);
        assert.equal(await read(next), operation === "move" ? "a" : "b");
        const doctor = await project.doctor();
        assert.equal(doctor.status, operation === "neighbor" ? "issues_found" : "ok");
      }
      return "ready";
    },
  );
}

export const layout: Record<Position, Record<string, string>> = { parent: {}, child: {} };
for (const position of ["parent", "child"] as const) {
  for (const operation of operations) {
    // Tracking an existing parent would already make a nested file unreadable.
    if (operation === "track" && position === "child") continue;
    layout[position][operation] = await observe(position, operation);
  }
}
