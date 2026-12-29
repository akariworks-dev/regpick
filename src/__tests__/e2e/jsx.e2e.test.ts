import { useProject } from "../helpers/project.js";
import { expect, it } from "vitest";
import { readResult } from "../helpers/jsonResult.js";
import { LOCKFILE_NAME } from "@/__tests__/helpers/state.js";
import { summarizeUpdate } from "@/review.js";

const project = useProject();
const { cli: run, read, write } = project;

it("keeps a JSX suggestion out of writes and all output without --diff", async () => {
  const file = "button.tsx";
  const base =
    'export function Button(props: Props) {\n  return <button type="button" {...props} />;\n}\n';
  const local = base.replace("{...props}", 'className="px-5" {...props}');
  const manifest = (content: string) =>
    project.manifest({ name: "button", files: [{ path: file, target: file, content }] });
  await manifest(base);
  await project.command("add", "registry.json", "button", "--portable", "--yes");
  const lock = await read(LOCKFILE_NAME);
  await write(file, local);
  await manifest(base.replace("<button ", '<button data-slot="button" '));
  const args = ["update", "button", "--merge"];
  const summary = readResult((await run(...args, "--dry-run", "--json")).stdout);
  expect(summary.components[0].files.details[0]).toEqual({
    path: "button.tsx",
    action: "conflict",
    mergeIssue: "overlap",
  });
  const result = readResult((await run(...args, "--diff", "--json")).stdout);
  expect(result.planId).toBe(summary.planId);
  expect(result.components[0].files.details[0]).toMatchObject({
    action: "conflict",
    mergeIssue: "overlap",
    suggestion: {
      kind: "jsx_attributes",
      decision: "review_only",
      openingTag: '<button data-slot="button" type="button" className="px-5" {...props} />',
      warning: expect.stringContaining("override"),
    },
  });
  expect(summarizeUpdate(result)).toMatchObject({ outcome: "conflict", merges: 0, writes: 0 });
  expect((await run(...args, "--diff")).stdout).toContain("review only");
  await expect(run(...args, "--yes", "--expect-plan", result.planId)).rejects.toThrow(
    /overlapping edits/,
  );
  expect(await read(file)).toBe(local);
  expect(await read(LOCKFILE_NAME)).toBe(lock);
}, 15000);
