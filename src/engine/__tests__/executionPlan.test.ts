import { expect, it } from "vitest";
import { ValidationError } from "@/core/errors.js";
import { computeHash } from "@/core/hash.js";
import {
  buildChangeSet,
  planComponent,
  type FileChange,
  type ChangeSet,
} from "@/domain/changeSet.js";
import { indexResources } from "@/domain/resources.js";
import { planFileResources } from "../resourcePlan.js";
import {
  deletionBackups,
  installationExecution,
  removalExecution,
  documentInputs,
  trackingExecution,
  type Deletion,
} from "../executionPlan.js";

const sheet = () => ({
  resource: "stylesheet" as const,
  id: "/app/theme.css",
  path: "theme.css",
  before: { resolved: "/app/theme.css", hash: computeHash(":root {}") },
});

function changes(): ChangeSet {
  const local = {
    id: "/app/card.ts",
    path: "card.ts",
    content: "upstream",
    hash: computeHash("upstream"),
    before: { resolved: "/app/card.ts", hash: computeHash("local") },
  };
  const change = planComponent(
    "registry.json",
    { name: "card", sourceMeta: {}, type: "registry:file", files: [] },
    undefined,
    [local],
    [],
    "add",
    false,
  );
  const merged: FileChange = { ...local, action: "merge", mergedContent: "upstream + local" };
  const kept: FileChange = {
    ...local,
    path: "local.ts",
    id: "/app/local.ts",
    before: { resolved: "/app/local.ts", hash: computeHash("original") },
    action: "preserve",
  };
  const previous = { components: {} };
  const changes = [{ ...change, files: [merged, kept] }];
  const proposal = buildChangeSet("/app", previous, changes, "now");
  const mutations = planFileResources(indexResources(proposal).files, proposal.candidates);
  if (mutations instanceof ValidationError) throw mutations;
  return { cwd: "/app", changes, next: proposal.next, mutations };
}

it("plans reviewed bytes and retained inputs in order, and hashes the entire stylesheet once", () => {
  const plan = changes();
  const css = { ...sheet(), content: ":root { --gap: 1rem; --radius: 2rem; }" };
  const result = installationExecution(plan, [css], { kind: "none", commands: [] });
  expect(result.targets).toMatchObject([
    {
      kind: "write",
      resource: "file",
      path: "card.ts",
      content: "upstream + local",
      after: computeHash("upstream + local"),
    },
    { kind: "check", resource: "file", path: "local.ts", after: computeHash("original") },
    { kind: "write", resource: "stylesheet", path: "theme.css", after: computeHash(css.content) },
  ]);
  expect(result.targets[1]).not.toHaveProperty("content");
  expect(documentInputs(result)).toEqual({
    stylesheets: [
      {
        path: css.path,
        before: css.before,
        after: computeHash(css.content),
      },
    ],
  });
  expect(JSON.stringify(documentInputs(result))).not.toContain("--radius");
  expect(result).not.toHaveProperty("deletions");
});

it("keeps its own snapshots and package arguments when the inputs are reused", () => {
  const target = sheet();
  const command = { command: "pm", args: ["add", "kit"] };
  const result = installationExecution(changes(), [target], {
    kind: "install",
    manager: "pm",
    commands: [command],
  });
  target.before.hash = "changed";
  command.args[1] = "different";
  if (result.packages.kind !== "install") throw new Error("Missing installation commands");
  expect(result.packages.commands[0].args).toEqual(["add", "kit"]);
  expect(result.targets.at(-1)).toMatchObject({
    kind: "check",
    before: sheet().before,
    after: sheet().before.hash,
  });
});

it("keeps deletion evidence separate from a replacement with an empty file", () => {
  const deletion: Deletion = {
    kind: "delete",
    path: "card.ts",
    resolved: "/app/card.ts",
    before: computeHash("old"),
    mode: 0o640,
  };
  const result = removalExecution([{ ...sheet(), content: "" }], [deletion]);
  expect(result.targets).toMatchObject([{ kind: "write", content: "", after: computeHash("") }]);
  expect(deletionBackups(result)).toEqual([
    { path: "card.ts", before: deletion.before, mode: 0o640, after: null },
  ]);
  expect(result).not.toHaveProperty("packages");
  expect(deletionBackups(removalExecution([sheet()], []))).toEqual([]);
});

it("only allows verification in a tracking plan and rejects pending stylesheet edits", () => {
  const candidates = changes().changes;
  const tracking = trackingExecution(candidates, [sheet()]);
  if (tracking instanceof ValidationError) throw tracking;
  expect(tracking.targets.map((op) => op.kind)).toEqual(["check", "check", "check"]);
  expect(tracking).not.toHaveProperty("packages");
  expect(tracking).not.toHaveProperty("deletions");
  expect(trackingExecution(candidates, [{ ...sheet(), content: "" }])).toBeInstanceOf(
    ValidationError,
  );
  expect(documentInputs(tracking)).toEqual({
    stylesheets: [
      {
        path: "theme.css",
        before: sheet().before,
        after: sheet().before.hash,
      },
    ],
  });
});

it("binds JSON and CSS documents independently without exposing unrelated values", () => {
  const json = {
    resource: "json" as const,
    id: "/app/data.json",
    path: "data.json",
    before: { resolved: "/app/data.json", hash: computeHash("{}") },
    content: '{"private": 1}',
  };
  const result = removalExecution([sheet(), json], []);
  const inputs = documentInputs(result);
  expect(inputs.stylesheets).toHaveLength(1);
  expect(inputs.jsonDocuments).toEqual([
    { path: json.path, before: json.before, after: computeHash(json.content) },
  ]);
  expect(JSON.stringify(inputs)).not.toContain("private");
  expect(trackingExecution([], [json])).toBeInstanceOf(ValidationError);
});

it("retains reviewed merge bytes when the component list is copied", () => {
  const plan = changes();
  const copied = plan.changes.map((change) => ({
    ...change,
    files: change.files.map((file) => ({ ...file })),
  }));
  const result = installationExecution({ ...plan, changes: copied }, [], {
    kind: "none",
    commands: [],
  });
  expect(result.targets[0]).toMatchObject({
    kind: "write",
    content: "upstream + local",
    after: computeHash("upstream + local"),
  });
  expect(result.targets[1].kind).toBe("check");
});
