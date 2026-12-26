import { expect, it } from "vitest";
import { ValidationError } from "@/core/errors.js";
import { computeHash } from "@/core/hash.js";
import { planComponent, type FileChange } from "@/domain/changeSet.js";
import { documentTargets, installationTargets, trackingTargets } from "@/engine/operationPlan.js";

const before = (path: string) => ({ resolved: "/app/" + path, hash: computeHash("local") });
const sheet = () => ({
  resource: "stylesheet" as const,
  id: "/app/theme.css",
  path: "theme.css",
  before: before("theme.css"),
  changes: [],
});

it("keeps the reviewed bytes across copies and checks even unchanged dependencies", () => {
  const change = planComponent(
    "registry.json",
    { name: "card", sourceMeta: {}, type: "registry:file", files: [] },
    undefined,
    [],
    [],
    "add",
    false,
  );
  const file: FileChange = {
    id: "/app/card.ts",
    path: "card.ts",
    before: before("card.ts"),
    hash: computeHash("upstream"),
    content: "upstream",
    action: "merge",
    mergedContent: "upstream + local",
  };
  const kept: FileChange = {
    ...file,
    path: "local.ts",
    id: "/app/local.ts",
    before: before("local.ts"),
    action: "preserve",
  };
  const scope = [
    { ...change, files: [{ ...file }] },
    { ...change, changed: false, files: [kept] },
  ];
  const css = sheet();
  const targets = installationTargets(
    scope,
    new Map([[file.id, { file, content: file.mergedContent }]]),
    [css],
  );
  css.before.hash = "changed";
  expect(targets).toMatchObject([
    { kind: "write", content: file.mergedContent, after: computeHash(file.mergedContent) },
    { kind: "check", path: "local.ts", after: kept.before.hash },
    { kind: "check", resource: "stylesheet", before: before("theme.css") },
  ]);
  expect(trackingTargets(scope, targets)).toMatchObject([
    { kind: "check", after: file.before.hash },
    { kind: "check" },
    { kind: "check" },
  ]);
});

it.each(["stylesheet", "json"] as const)(
  "treats an empty %s as a write and refuses it during tracking",
  (resource) => {
    const targets = documentTargets([{ ...sheet(), resource, content: "" }]);
    expect(targets).toMatchObject([{ kind: "write", content: "", after: computeHash("") }]);
    expect(trackingTargets([], targets)).toBeInstanceOf(ValidationError);
  },
);
