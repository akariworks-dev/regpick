import { externalId } from "@/__tests__/helpers/state.js";
import { expect, it } from "vitest";
import {
  evaluateReadiness,
  renderReadinessMarkdown,
  reviewTable,
  summarizeReadiness,
  summarizeCandidate,
  summarizeUpdate,
  summarizeProject,
  pluginId,
  reviewProvenance,
} from "@/review.js";

const digest = "a".repeat(64);
const source = "private-registry.json";
const name = "private-button";
const path = "src/private-button.ts";
const doctor = {
  schemaVersion: 1,
  command: "doctor",
  status: "ok",
  issues: [],
  warnings: [],
  mergeBases: {
    total: 1,
    verified: 1,
    portable: 1,
    committed: 1,
    skipped: 0,
    ready: true,
    commit: "c".repeat(40),
    lockfile: "matches",
  },
  components: [
    {
      name,
      source,
      version: null,
      files: [{ path, status: "modified" }],
      mergeBases: {
        storage: "portable",
        total: 1,
        verified: 1,
        unreadable: 0,
        files: [{ path, status: "verified", head: "matches" }],
      },
    },
  ],
};
const preview = (action = "replace", version = "1") => ({
  schemaVersion: 1,
  command: "update",
  status: "updates_available",
  candidateId: digest,
  externalDependencies: [],
  scope: { components: 1, registries: 1 },
  provenance: [
    {
      source,
      component: name,
      version: null,
      changed: true,
      adapter: "private-source",
      plugins: [{ name: "private-plugin", type: "source", version, apiVersion: 1 }],
    },
  ],
  typecheck: { status: "passed", checkedFiles: 1, diagnosticCount: 0, diagnostics: [] },
  components: [
    {
      name,
      source,
      currentVersion: null,
      availableVersion: null,
      files: {
        created: 0,
        modified: action === "conflict" ? 0 : 1,
        conflicts: action === "conflict" ? 1 : 0,
        details: [{ path, action, diff: "private-diff" }],
      },
    },
  ],
  skipped: [],
  packages: { dependencies: [], devDependencies: [] },
  warnings: [],
});
const project = (project: string, summary: unknown, profile?: string) => ({
  project,
  summary,
  profile,
  owner: "Team",
});
const summary = summarizeReadiness(preview(), doctor);
const web = project("web", summary);
const report = (value: unknown) =>
  evaluateReadiness([project("app", value)], { candidate: digest });

function unchanged(version: string | null = null) {
  const plan = preview();
  return {
    ...plan,
    status: "up_to_date",
    reason: "no_updates",
    components: [],
    provenance: [{ ...plan.provenance[0], version, changed: false }],
    typecheck: { status: "no_changes" },
  };
}

it("compares installed versions before redacting the component identities", () => {
  const base = preview();
  const change = { ...base.components[0], currentVersion: "1", availableVersion: "2" };
  const plan = {
    ...base,
    components: [change],
    provenance: [{ ...base.provenance[0], version: "2" }],
  };
  const record = { ...doctor.components[0], version: "1" };
  const local = { ...doctor, components: [record] };
  expect(report(summarizeReadiness(plan, local)).ready).toBe(1);
  expect(report(summarizeReadiness(unchanged("1"), local)).current).toBe(1);
  expect(report(summarizeReadiness(unchanged(), local)).current).toBe(1);
  expect(report(summarizeReadiness(unchanged("0.0.0"), doctor)).current).toBe(1);
  for (const edited of [
    { source: "other.json" },
    { name: "other" },
    { version: "2" },
    { version: null },
    { source: "file://%invalid" },
  ]) {
    const mixed = { ...doctor, components: [{ ...record, ...edited }] };
    for (const input of [plan, unchanged("1")]) {
      const evidence = summarizeReadiness(input, mixed);
      expect(evidence.bases).toBe("not_checked");
      expect(report(evidence)).toMatchObject({
        incomplete: 1,
        rows: [{ blockers: ["doctor", "bases"] }],
      });
      expect(summarizeProject(input, mixed).doctor.status).toBe("not_checked");
      expect(summarizeCandidate(input, mixed).doctor.status).toBe("not_checked");
      expect(JSON.stringify(evidence)).not.toMatch(/private-|other|invalid/);
    }
  }
  const inconsistent = { ...plan, components: [{ ...change, availableVersion: "3" }] };
  expect(reviewProvenance(inconsistent)).toBeUndefined();
  expect(report(summarizeReadiness(inconsistent, local)).incomplete).toBe(1);
});

it("supports a new dependency and requires an installed root in the explained scope", () => {
  const plan = preview("create");
  const added = plan.components[0];
  added.name = "new";
  added.files.details[0].path = "new.ts";
  Object.assign(added.files, { created: 1, modified: 0 });
  plan.provenance[0].component = "new";
  expect(report(summarizeReadiness(plan, doctor)).incomplete).toBe(1);
  plan.provenance.push({ ...unchanged().provenance[0], version: null });
  plan.scope.components++;
  expect(report(summarizeReadiness(plan, doctor)).ready).toBe(1);
  plan.provenance[1].source = "elsewhere.json";
  expect(summarizeReadiness(plan, doctor).candidate.doctor.status).toBe("not_checked");
});

it("recognizes equivalent registry paths and accounts for detached files", () => {
  const plan = preview();
  const record = { ...doctor.components[0], source: "./" + source };
  const local = { ...doctor, components: [record] };
  expect(report(summarizeReadiness(plan, local)).ready).toBe(1);
  const details = plan.components[0].files.details;
  details[0].path = "other.ts";
  expect(report(summarizeReadiness(plan, local)).incomplete).toBe(1);
  details.push({ path, action: "untrack", diff: "" });
  expect(report(summarizeReadiness(plan, local)).ready).toBe(1);
});

it("accepts mixed absolute and relative manifest paths only alongside a matching root", () => {
  const plan = unchanged();
  const sibling = structuredClone(doctor.components[0]);
  sibling.source = "/checkout/" + source;
  expect(report(summarizeReadiness(plan, { ...doctor, components: [sibling] })).incomplete).toBe(1);
  sibling.name = "sibling";
  sibling.files[0].path = sibling.mergeBases.files[0].path = "sibling.ts";
  plan.scope.components++;
  plan.provenance.push({ ...plan.provenance[0], component: sibling.name });
  const local = {
    ...doctor,
    mergeBases: { ...doctor.mergeBases, total: 2, verified: 2, portable: 2, committed: 2 },
    components: [sibling, doctor.components[0]],
  };
  expect(report(summarizeReadiness(plan, local)).current).toBe(1);
  sibling.source = "/checkout/different.json";
  expect(report(summarizeReadiness(plan, local)).incomplete).toBe(1);
});

it("accepts independent owners with the same name but rejects duplicated records and files", () => {
  const other = structuredClone(doctor.components[0]);
  other.source = "second.json";
  other.files[0].path = other.mergeBases.files[0].path = "second.ts";
  const local = {
    ...doctor,
    mergeBases: { ...doctor.mergeBases, total: 2, verified: 2, portable: 2, committed: 2 },
    components: [other, doctor.components[0]],
  };
  expect(report(summarizeReadiness(preview(), local)).ready).toBe(1);
  other.source = "./" + source;
  expect(report(summarizeReadiness(preview(), local)).incomplete).toBe(1);
  other.source = "second.json";
  other.files[0].path = other.mergeBases.files[0].path = path;
  expect(report(summarizeReadiness(preview(), local)).incomplete).toBe(1);
});

it("rejects diagnostics and failure reasons on a successful no-op", () => {
  for (const extra of [
    { diagnosticCount: 1 },
    { diagnostics: [{ code: 2322 }] },
    { checkedFiles: 1 },
    { reason: "private-install" },
  ]) {
    const result = { ...unchanged(), typecheck: { status: "no_changes", ...extra } };
    expect(summarizeUpdate(result).outcome).toBe("not_checked");
    const evidence = summarizeReadiness(result, doctor);
    expect(evidence.typecheck).toBe("not_checked");
    expect(report(evidence)).toMatchObject({ incomplete: 1, rows: [{ blockers: ["types"] }] });
  }
  const passed = { ...preview(), typecheck: { ...preview().typecheck, reason: "private-install" } };
  expect(report(summarizeReadiness(passed, doctor)).incomplete).toBe(1);
  expect(summarizeUpdate(passed).outcome).toBe("not_checked");
});

it("distinguishes checked updates, clean merges and current consumers without exporting project details", () => {
  const current = summarizeReadiness(
    {
      ...preview(),
      status: "up_to_date",
      reason: "no_updates",
      components: [],
      provenance: preview().provenance.map((p) => ({ ...p, changed: false })),
      typecheck: { status: "no_changes" },
    },
    doctor,
  );
  const merged = summarizeReadiness(preview("merge"), doctor);
  const result = evaluateReadiness([web, project("docs", current), project("mobile", merged)], {
    candidate: digest,
  });
  expect(result).toMatchObject({
    ok: true,
    total: 3,
    current: 1,
    ready: 2,
    blocked: 0,
    incomplete: 0,
  });
  expect(result.rows.map((r) => r.status)).toEqual(["ready", "current", "merge"]);
  expect(JSON.stringify([summary, current, result])).not.toMatch(/private-|cccccccccccc/);
  expect(reviewTable([web], { candidate: digest }).ok).toBe(false);
  expect(report(summarizeCandidate(preview(), doctor)).ok).toBe(false);
});

it("retains conflicts alongside incomplete checks and sanitizes compiler diagnostics", () => {
  const conflicts = summarizeReadiness(
    { ...preview("conflict"), typecheck: { status: "incomplete", reason: "private-problem" } },
    doctor,
  );
  const failed = summarizeReadiness(
    {
      ...preview(),
      typecheck: {
        status: "failed",
        checkedFiles: 1,
        diagnosticCount: 1,
        diagnostics: [{ code: 2322, file: path }],
      },
    },
    doctor,
  );
  const result = evaluateReadiness([project("one", conflicts), project("two", failed)], {
    candidate: digest,
  });
  expect(result).toMatchObject({
    ok: false,
    blocked: 2,
    rows: [
      { status: "conflict", counts: { conflicts: 1 }, blockers: ["conflict", "types"] },
      { status: "ready", typecheck: "failed", blockers: ["types"] },
    ],
  });
  expect(JSON.stringify([conflicts, failed, result])).not.toMatch(/private-|2322/);
});

it("rejects absent and contradictory evidence including local-only bases", () => {
  const { provenance: _provenance, ...plain } = preview();
  const { mergeBases, ...local } = doctor;
  for (const invalid of [
    undefined,
    null,
    {},
    { ...summary, version: 3 },
    { ...summary, provenance: null },
    {
      ...summary,
      provenance: {
        version: 1,
        plugins: [...summary.provenance!.plugins, ...summary.provenance!.plugins],
      },
    },
    { ...summary, candidate: { ...summary.candidate, conflicts: 1 } },
    { ...summary, candidate: { ...summary.candidate, candidateId: "f".repeat(64) } },
    { ...summary, typecheck: "no_changes" },
    summarizeReadiness(plain, doctor),
    summarizeReadiness(preview(), local),
    summarizeReadiness(preview(), { ...doctor, mergeBases: { ...mergeBases, committed: 0 } }),
    summarizeReadiness(
      { ...preview(), typecheck: { ...preview().typecheck, checkedFiles: 2 } },
      doctor,
    ),
    summarizeReadiness(
      { ...preview(), typecheck: { ...preview().typecheck, diagnosticCount: 1 } },
      doctor,
    ),
  ])
    expect(report(invalid)).toMatchObject({ ok: false, incomplete: 1 });
  expect(
    report(
      summarizeReadiness(preview(), { ...doctor, mergeBases: { ...mergeBases, ready: false } }),
    ),
  ).toMatchObject({ ok: false, blocked: 1, rows: [{ blockers: ["bases"] }] });
  expect(evaluateReadiness([], { candidate: digest }).ok).toBe(false);
  // @ts-expect-error A readiness policy needs a candidate.
  expect(() => evaluateReadiness([web], {})).toThrow(/candidate SHA-256/);
  // @ts-expect-error Never drop approval requirements from an old positional call.
  expect(() => evaluateReadiness([web], digest, { approval: {} })).toThrow(/policy/);
  expect(() =>
    // @ts-expect-error Revision evidence is always required for readiness.
    evaluateReadiness([web], { candidate: digest, requireExternalRevisions: false }),
  ).toThrow(/Invalid/);
  expect(() => evaluateReadiness([web, web], { candidate: digest })).toThrow(/unique/);
  expect(() => evaluateReadiness([web], { candidate: "invalid" })).toThrow(/SHA-256/);
});

it("isolates plugin revisions by trusted profile and ignores evidence from another release", () => {
  const newer = summarizeReadiness(preview("replace", "2"), doctor);
  const changed = project("store", newer);
  const conflict = evaluateReadiness([web, changed], { candidate: digest });
  expect(conflict).toMatchObject({ ok: false, blocked: 2 });
  for (const entry of conflict.rows)
    expect(entry.differentPluginIds).toEqual([pluginId("private-plugin")]);
  expect(evaluateReadiness([web, { ...changed, profile: "next" }], { candidate: digest }).ok).toBe(
    true,
  );
  const wrong = { ...newer, candidate: { ...newer.candidate, candidateId: "b".repeat(64) } };
  expect(evaluateReadiness([web, project("other", wrong)], { candidate: digest })).toMatchObject({
    ready: 1,
    incomplete: 1,
  });
});

it("respects revision approvals, untrusted extra fields and markdown boundaries", () => {
  const dirty = project("app|x\n<script>", {
    ...summary,
    secret: "private-extra",
    profile: "private-profile",
  });
  const result = evaluateReadiness([dirty], {
    candidate: digest,
    approval: { candidateId: digest, projects: [] },
  });
  expect(result.rows[0].blockers).toContain("approval");
  expect(renderReadinessMarkdown(result)).not.toMatch(/app\|x|<script>/);
  expect(JSON.stringify(result)).not.toContain("private-");
});

it("reports local health problems, unavailable checks and external drift independently", () => {
  const broken = summarizeReadiness(preview(), {
    ...doctor,
    status: "issues_found",
    issues: [{ code: "missing_package", spec: "private-package" }],
  });
  expect(report(broken)).toMatchObject({ blocked: 1, rows: [{ blockers: ["doctor"] }] });
  const withoutCompiler = summarizeReadiness(
    { ...preview(), typecheck: { status: "incomplete", reason: "private-reason" } },
    doctor,
  );
  expect(report(withoutCompiler)).toMatchObject({ incomplete: 1, rows: [{ blockers: ["types"] }] });
  const consumer = (projectName: string, revision: string) =>
    project(projectName, {
      ...summary,
      candidate: {
        ...summary.candidate,
        scope: { components: 2, registries: 2 },
        externalDependencies: [{ id: "b".repeat(64), revision: revision.repeat(64) }],
      },
    });
  const drift = evaluateReadiness([consumer("one", "1"), consumer("two", "2"), web], {
    candidate: digest,
  });
  expect(drift).toMatchObject({
    blocked: 2,
    ready: 1,
    rows: [{ blockers: ["external"] }, { blockers: ["external"] }, { blockers: [] }],
  });
  expect(JSON.stringify([broken, withoutCompiler, drift])).not.toContain("private-");
});

it("keeps the v4 decision independent of formatting", () => {
  const options = { approval: { candidateId: digest, projects: [] } };
  const evaluation = evaluateReadiness([web], { ...options, candidate: digest });
  expect(evaluation).not.toHaveProperty("markdown");
  expect(evaluation.rows[0].blockers).toEqual(["approval"]);
  const markdown = renderReadinessMarkdown(evaluation);
  expect(renderReadinessMarkdown(JSON.parse(JSON.stringify(evaluation)))).toBe(markdown);
  expect(renderReadinessMarkdown(evaluation, { maxRows: 1 })).toBe(markdown);
  expect(evaluateReadiness([], { candidate: digest })).toMatchObject({ ok: false, total: 0 });
});

it("limits only the rendered rows, prioritizing missing results and blockers in roster order", () => {
  const roster = [
    web,
    project("absent", undefined),
    project("mobile", { ...summary, bases: "not_ready" }),
    project("last", summary),
  ];
  const evaluation = evaluateReadiness(roster, { candidate: digest });
  const original = JSON.stringify(evaluation);
  const markdown = renderReadinessMarkdown(evaluation, { maxRows: 2 });
  expect(markdown).toContain("Showing 2 of 4");
  expect(markdown).toContain("2 ready for review");
  expect(markdown).toContain("1 blocked · 1 incomplete");
  expect(markdown).not.toMatch(/`web`|`last`/);
  expect(markdown).toMatch(/absent[\s\S]*mobile/);
  expect(renderReadinessMarkdown(evaluation, { maxRows: 3 })).toMatch(/mobile[\s\S]*`web`/);
  expect(JSON.stringify(evaluation)).toBe(original);
  expect(evaluation.ok).toBe(false);
  for (const maxRows of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
    expect(() => renderReadinessMarkdown(evaluation, { maxRows })).toThrow(/maxRows/);
});

it("rejects malformed or contradictory nested evidence before indexing shared revisions", () => {
  for (const candidate of [
    { ...summary.candidate, version: 2 },
    { ...summary.candidate, doctor: { status: "ok", issues: 1, warnings: 0 } },
    { ...summary.candidate, merges: 2, outcome: "merge" },
    { ...summary.candidate, scope: { components: 0, registries: 1 } },
    { ...summary.candidate, externalDependencies: [{ id: digest, revision: digest }] },
  ]) {
    const other = project("other", {
      ...summary,
      candidate,
      provenance: { version: 1, plugins: [{ id: pluginId("private-plugin"), revision: digest }] },
    });
    expect(evaluateReadiness([web, other], { candidate: digest })).toMatchObject({
      ready: 1,
      incomplete: 1,
      blocked: 0,
    });
  }
});

it("reports shared plugin drift across the entire roster even when only one row is displayed", () => {
  const roster = Array.from({ length: 1000 }, (_, i) => project(String(i), summary));
  roster.push(project("last", summarizeReadiness(preview("replace", "2"), doctor)));
  const report = evaluateReadiness(roster, { candidate: digest });
  expect(report).toMatchObject({ ok: false, total: 1001, blocked: 1001 });
  expect(renderReadinessMarkdown(report, { maxRows: 1 })).toContain("Align shared plugin versions");
  expect(report.rows[1000].blockers).toEqual(["drift"]);
});

it("exports v4 evidence and collects trusted files with bounded output and full JSON", async () => {
  const { execa } = await import("execa");
  const { link, mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join, resolve } = await import("node:path");
  const cwd = await mkdtemp(join(tmpdir(), "review-ci-"));
  const run = (...args: string[]) =>
    execa(
      process.execPath,
      [resolve("examples/ci/review.mjs"), "--readiness", "--candidate-id", digest, ...args],
      { cwd, input: JSON.stringify(preview()), reject: false },
    );
  try {
    await writeFile(join(cwd, "doctor.json"), JSON.stringify(doctor));
    const local = await run("--export", "--doctor", "doctor.json");
    expect(local.exitCode).toBe(0);
    expect(JSON.parse(local.stdout)).toEqual(summary);
    const projects = Array.from({ length: 34 }, (_, i) => ({
      project: "app" + i,
      owner: "Team",
      profile: "web",
      artifact: i + ".json",
    }));
    await writeFile(join(cwd, "roster.json"), JSON.stringify(projects));
    for (const row of projects.slice(0, 32)) await writeFile(join(cwd, row.artifact), local.stdout);
    await writeFile(join(cwd, "33.json"), "{bad-json");
    const collect = (...args: string[]) => run("--collect", "roster.json", ...args);
    const result = await collect("--json");
    expect(result.exitCode).toBe(1);
    const full = JSON.parse(result.stdout);
    expect(full).toMatchObject({ total: 34, ready: 32, incomplete: 2 });
    expect(full.rows[0].profile).toBe("web");
    expect(full).not.toHaveProperty("markdown");
    const limited = await collect("--max-rows", "1");
    expect(limited.exitCode).toBe(1);
    expect(limited.stdout).toContain("`app32`");
    expect(limited.stdout).not.toContain("`app0`");
    for (const row of projects.slice(32)) await writeFile(join(cwd, row.artifact), local.stdout);
    expect((await collect("--json")).exitCode).toBe(0);
    await writeFile(
      join(cwd, "33.json"),
      local.stdout.replace('"typecheck":', '"typecheck":"failed","type\\u0063heck":'),
    );
    const ambiguous = await collect("--json");
    expect(ambiguous.exitCode).toBe(1);
    expect(JSON.parse(ambiguous.stdout)).toMatchObject({ total: 34, ready: 33, incomplete: 1 });
    const extra = {
      ...summary,
      extra: ['escaped " : field', "backslash \\", { ":": "https://private-url" }],
    };
    await writeFile(join(cwd, "33.json"), "\uFEFF" + JSON.stringify(extra, null, 2));
    const valid = await collect("--json");
    expect(valid.exitCode).toBe(0);
    expect(valid.stdout).not.toContain("private-url");
    await link(join(cwd, "0.json"), join(cwd, "alias.json"));
    projects[33].artifact = "alias.json";
    await writeFile(join(cwd, "roster.json"), JSON.stringify(projects));
    expect((await collect("--json")).stderr).toContain("distinct artifact");
    projects[33].artifact = "33.json";
    projects[1].artifact = projects[0].artifact;
    await writeFile(join(cwd, "roster.json"), JSON.stringify(projects));
    expect((await collect("--json")).stderr).toContain("distinct artifact");
    await writeFile(
      join(cwd, "roster.json"),
      JSON.stringify(projects).replace('"artifact":', '"artifact":"secret-file","artifact":'),
    );
    const invalid = await collect("--json");
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stderr).toContain("unique JSON keys");
    expect(invalid.stderr).not.toContain("secret-file");
    await writeFile(
      join(cwd, "doctor.json"),
      JSON.stringify(doctor).replace('"status":', '"status":"issues_found","status":'),
    );
    const mixed = await run("--export", "--doctor", "doctor.json");
    expect(mixed.exitCode).toBe(1);
    expect(JSON.parse(mixed.stdout).candidate.doctor.status).toBe("not_checked");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 30000);

it.each(["created", "modified", "conflicts"] as const)(
  "rejects a preview whose %s count contradicts the file actions",
  (field) => {
    const plan = preview();
    plan.components[0].files[field]++;
    const evidence = summarizeReadiness(plan, doctor);
    expect(evidence.candidate.outcome).toBe("not_checked");
    expect(evidence.provenance).toBeNull();
    expect(report(evidence)).toMatchObject({ ok: false, incomplete: 1 });
    expect(summarizeUpdate(plan).outcome).toBe("not_checked");
    expect(summarizeProject(plan, doctor).outcome).toBe("not_checked");
    expect(summarizeCandidate(plan, doctor).outcome).toBe("not_checked");
  },
);

it("requires a supported doctor response before reporting verified originals", () => {
  for (const schemaVersion of [undefined, 2]) {
    const result = summarizeReadiness(preview(), { ...doctor, schemaVersion });
    expect(result.bases).toBe("not_checked");
    expect(result.candidate.doctor.status).toBe("not_checked");
    expect(report(result).ok).toBe(false);
  }
});

it("never reuses a previous decision after input edits", () => {
  const plan = preview();
  const original = structuredClone(plan);
  expect(report(summarizeReadiness(plan, doctor)).ok).toBe(true);
  expect(plan).toEqual(original);
  plan.components[0].files.details[0].action = "conflict";
  plan.components[0].files.modified = 0;
  plan.components[0].files.conflicts = 1;
  expect(report(summarizeReadiness(plan, doctor))).toMatchObject({ ok: false, blocked: 1 });
  expect(summarizeReadiness(plan, doctor).candidate.conflicts).toBe(1);
});

it("requires the inspected local edit for a merge or sync", () => {
  const clean = structuredClone(doctor);
  clean.components[0].files[0].status = "clean";
  expect(report(summarizeReadiness(preview(), clean)).ready).toBe(1);
  for (const action of ["merge", "sync"]) {
    const plan = preview(action);
    if (action === "sync") {
      const files = plan.components[0].files;
      files.created = 1;
      files.modified = 0;
      files.details.push({ path: "new.ts", action: "create", diff: "" });
    }
    expect(report(summarizeReadiness(plan, doctor)).ready).toBe(1);
    expect(report(summarizeReadiness(plan, clean))).toMatchObject({
      incomplete: 1,
      rows: [{ blockers: ["doctor", "bases"] }],
    });
    expect(summarizeCandidate(plan, clean).doctor.status).toBe("not_checked");
  }
});

it("does not accept an unrelated original for a new file action", () => {
  for (const action of ["merge", "sync", "preserve", "untrack"]) {
    const plan = preview();
    const files = plan.components[0].files;
    files.details.push({ path: "untracked.ts", action, diff: "" });
    if (action === "merge") {
      files.modified++;
      plan.typecheck.checkedFiles++;
    }
    expect(report(summarizeReadiness(plan, doctor)).incomplete).toBe(1);
  }
  const create = preview("create");
  Object.assign(create.components[0].files, { created: 1, modified: 0 });
  expect(report(summarizeReadiness(create, doctor)).incomplete).toBe(1);
});

it("does not accept duplicate TypeScript write paths as coverage for distinct files", () => {
  const plan = preview();
  const files = plan.components[0].files;
  files.details.push({ ...files.details[0] });
  files.modified++;
  plan.typecheck.checkedFiles++;
  const evidence = summarizeReadiness(plan, doctor);
  expect(report(evidence)).toMatchObject({ ok: false, incomplete: 1 });
});

it("does not strip contradictory metadata from retained dependencies before validation", () => {
  const plan = preview();
  const retained = {
    name: "@ui/label",
    id: externalId(digest, "@ui/label"),
    status: "retained",
    revision: digest,
  };
  const evidence = summarizeReadiness({ ...plan, externalDependencies: [retained] }, doctor);
  expect(evidence.candidate.outcome).toBe("not_checked");
});

it("keeps extra properties private even when reading local plugin details", () => {
  const plan = preview();
  Object.assign(plan.provenance[0], { secret: "private-extra" });
  Object.assign(plan.provenance[0].plugins[0], { url: "private-extra" });
  const result = reviewProvenance(plan);
  expect(result).toHaveLength(1);
  expect(JSON.stringify(result)).not.toContain("private-extra");
  expect(JSON.stringify(summarizeReadiness(plan, doctor))).not.toContain("private-extra");
});

it.each([
  "missing_base",
  "deleted",
  "unsupported",
  "too_large",
  "too_complex",
  "overlap",
  "untracked",
])("never hides %s behind an apparent replacement", (mergeIssue) => {
  const plan = preview();
  Object.assign(plan.components[0].files.details[0], { mergeIssue });
  expect(summarizeUpdate(plan).outcome).toBe("not_checked");
  expect(report(summarizeReadiness(plan, doctor))).toMatchObject({ ok: false, incomplete: 1 });
});

it("counts writes and unresolved files independently of the compiler outcome in v4", () => {
  const plan = preview();
  const files = plan.components[0].files;
  const details = ["create", "replace", "merge", "sync", "preserve", "untrack", "conflict"].map(
    (action) => ({
      path: action === "conflict" ? path : action + ".ts",
      action,
      ...(action === "conflict" && { mergeIssue: "missing_base" }),
    }),
  );
  Object.assign(files, { created: 1, modified: 2, conflicts: 1, details });
  const local = structuredClone(doctor);
  const record = local.components[0];
  const tracked = details.filter((f) => f.action !== "create");
  record.files = tracked.map(({ path }) => ({ path, status: "modified" }));
  record.mergeBases.files = tracked.map(({ path }) => ({
    path,
    status: "verified",
    head: "matches",
  }));
  record.mergeBases.total = record.mergeBases.verified = tracked.length;
  for (const key of ["total", "verified", "portable", "committed"] as const)
    local.mergeBases[key] = tracked.length;
  const update = { ...plan, typecheck: { status: "incomplete", reason: "private-diagnostic" } };
  expect(summarizeCandidate(update, local).outcome).toBe("not_checked");
  const evidence = summarizeReadiness(update, local);
  expect(evidence.candidate).toMatchObject({
    outcome: "missing_base",
    writes: 3,
    merges: 1,
    conflicts: 1,
    missingBases: 1,
    detached: 1,
  });
  expect(report(evidence)).toMatchObject({
    blocked: 1,
    rows: [{ blockers: ["missing_base", "types"] }],
  });
  expect(JSON.stringify(evidence)).not.toContain("private-");
});

it("rejects readiness headlines and row decisions that disagree with the checks", () => {
  const report = evaluateReadiness([{ project: "app", owner: "Team" }], { candidate: digest });
  expect(report).toMatchObject({ ok: false, incomplete: 1 });
  const ready = { ...report, ready: 1, incomplete: 0, ok: true };
  for (const changed of [
    ready,
    { ...report, ok: true },
    { ...report, rows: [{ ...report.rows[0], blockers: [] }] },
    { ...ready, rows: [{ ...ready.rows[0], decision: "ready" as const, blockers: [] }] },
  ])
    expect(() => renderReadinessMarkdown(changed)).toThrow(/Invalid readiness report/);
});

it("does not silently ignore malformed readiness or rendering options", () => {
  const evaluation = evaluateReadiness([web], { candidate: digest });
  for (const policy of [
    null,
    [],
    { candidate: digest, aproval: {} },
    { candidate: digest, approval: null },
  ]) {
    // @ts-expect-error The policy can come from an untyped CI configuration.
    expect(() => evaluateReadiness([web], policy)).toThrow(/Invalid/);
  }
  for (const options of [null, [], { maxrows: 1 }, { maxRows: null }]) {
    // @ts-expect-error The only accepted display option is a positive maxRows.
    expect(() => renderReadinessMarkdown(evaluation, options)).toThrow(/Invalid|maxRows/);
  }
});

it("does not present conflicting files or an empty change as ready for review", () => {
  const evaluation = evaluateReadiness([web], { candidate: digest });
  expect(evaluation.ready).toBe(1);
  const [row] = evaluation.rows;
  for (const counts of [
    { ...row!.counts, conflicts: 1 },
    { ...row!.counts, components: 0 },
    { ...row!.counts, merges: 1 },
  ])
    expect(() => renderReadinessMarkdown({ ...evaluation, rows: [{ ...row!, counts }] })).toThrow(
      /Invalid readiness report/,
    );
});
