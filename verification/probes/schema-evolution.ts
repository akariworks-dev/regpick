import assert from "node:assert/strict";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createRegpick } from "../../src/config.js";
import { parseRegpickResult, type RegpickResult } from "../../src/result.js";
import { evaluateRelease, summarizeProject } from "../../src/review.js";
import { withProject } from "./project.js";

function readVariants(
  original: RegpickResult,
  changed: RegpickResult,
  failure: RegpickResult,
  inconsistent: unknown,
) {
  const raw = JSON.stringify(original);
  const bytes = Buffer.from(raw);
  const version = JSON.stringify({ ...original, schemaVersion: 2 });
  const samples = {
    original: "\uFEFF" + raw,
    changed: JSON.stringify(changed),
    failure: JSON.stringify(failure),
    inconsistent: JSON.stringify(inconsistent),
    future: version,
    missing: JSON.stringify({ ...original, schemaVersion: undefined }),
    unknown: JSON.stringify({ ...original, status: "new_status" }),
    extra: JSON.stringify({ ...original, unchecked: true }),
    duplicate: '{"schema\\u0056ersion":2,' + raw.slice(1),
    encoding: Buffer.concat([bytes.subarray(0, 3), Buffer.of(0xff), bytes.subarray(3)]),
  };
  return Object.fromEntries(
    Object.entries(samples).map(([name, text]) => {
      const read = parseRegpickResult(text);
      const value = read.status === "parsed" ? read.result : undefined;
      const retained =
        value !== undefined &&
        isDeepStrictEqual(value, JSON.parse(text.toString().replace(/^\uFEFF/, "")));
      const status =
        read.status === "unsupported_version" ? "version_" + read.schemaVersion : read.status;
      return [name, { value, status, retained }];
    }),
  );
}

// Read the two documents independently. A wire-valid update or doctor result
// can still contain contradictory evidence, checked by the review API.
async function collectReports() {
  return withProject("schema evolution", async ({ cwd, project, commit, write }) => {
    const client = createRegpick({ cwd, offline: true });
    const registry = "catalog.json";
    const path = "ui/card.ts";
    const publish = (content: string) =>
      write(
        registry,
        JSON.stringify({
          name: "card",
          files: [{ path, target: path, content }],
        }),
      );
    await publish("original");
    const plan = await project.plan({ kind: "add", registry, components: ["card"] });
    assert(plan.status === "ready");
    await commit(plan.ref);
    const current = await client.planUpdate();
    const clean = await client.doctor();
    const error = await client.planUpdate({ components: [] });
    assert(current.status === "up_to_date" && clean.status === "ok" && error.status === "error");
    await publish("updated");
    const pending = await client.planUpdate();
    assert(pending.status === "updates_available");
    await rename(join(cwd, "ui"), join(cwd, "saved"));
    await write("ui", "local file");
    const blocked = await client.doctor();
    assert(
      blocked.status === "issues_found" &&
        blocked.issues.some((issue) => issue.code === "path_conflict"),
    );
    const updates = readVariants(current, pending, error, { ...current, planId: "a".repeat(64) });
    const doctors = readVariants(clean, blocked, error, { ...clean, issues: blocked.issues });
    function metadata(inputs: ReturnType<typeof readVariants>) {
      return Object.fromEntries(
        Object.entries(inputs).map(([name, { status, retained }]) => [name, { status, retained }]),
      );
    }
    const pairs = Object.fromEntries(
      Object.entries(updates).map(([u, update]) => [
        u,
        Object.fromEntries(
          Object.entries(doctors).map(([d, doctor]) => {
            const summary = summarizeProject(update.value, doctor.value);
            const { ok } = evaluateRelease([{ project: "app", owner: "team", summary }]);
            return [d, { outcome: summary.outcome, health: summary.doctor.status, ok }];
          }),
        ),
      ]),
    );
    return { updates: metadata(updates), doctors: metadata(doctors), pairs };
  });
}

export const reports = await collectReports();
