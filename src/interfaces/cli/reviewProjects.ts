import { Effect, Result, Schema as S } from "effect";
import path from "node:path";
import { reviewCheckout } from "@/application/read.js";
import { projectPath } from "@/adapters/fs/projectPath.js";
import { ValidationError } from "@/core/errors.js";
import { parseReviewJson } from "@/core/uniqueJson.js";
import { componentsSource } from "@/domain/namespaces.js";
import type { ReviewIntent } from "@/domain/models/intent.js";
import { ProjectReader } from "@/adapters/fs/port.js";
import { readSummary, summarizeReadiness } from "@/review/evidence.js";
import { assessRoster, type CheckedProject } from "@/review/readiness.js";
import { readCandidateFile } from "@/planning/candidate.js";
import { renderReadinessMarkdown } from "@/review/readinessMarkdown.js";

const label = S.NonEmptyString.check(S.isTrimmed(), S.isPattern(/^[^\p{Cc}]+$/u));
const fields = { project: label, owner: label, profile: S.optionalKey(label) };
const entry = S.Union([
  S.Struct({ ...fields, cwd: label, registry: label }),
  S.Struct({ ...fields, artifact: label }),
]);
const decodeEntry = S.decodeUnknownResult(entry, { onExcessProperty: "error" });

function parseRoster(input: unknown, base: string) {
  if (!Array.isArray(input) || !input.length)
    throw new ValidationError({ message: "Expected a non-empty JSON array of projects." });
  const names = new Set<string>();
  return input.map((value, i) => {
    const result = decodeEntry(value);
    if (Result.isFailure(result))
      throw new ValidationError({
        message: `Invalid project at row ${i + 1}. Provide project, owner, optional profile and either cwd with registry or artifact.`,
      });
    const row = result.success;
    if (names.has(row.project))
      throw new ValidationError({
        message: `Duplicate project at row ${i + 1}. Use unique project names.`,
      });
    names.add(row.project);
    return "artifact" in row
      ? { ...row, artifact: path.resolve(base, row.artifact) }
      : { ...row, cwd: projectPath(path.resolve(base, row.cwd)) };
  });
}

const duplicateCheckout = (index: number) =>
  new ValidationError({
    message: `Duplicate checkout and registry at row ${index + 1}. Check each pair once.`,
  });

// Identify a trusted row without echoing paths or artifact contents.
const warn = (index: number, message: string) =>
  process.stderr.write(`Review row ${index + 1}: ${message}\n`);

const readJson = Effect.fnUntraced(function* (file: string, files?: Set<string>) {
  const fs = yield* ProjectReader;
  const target = yield* fs.inspectPath(file);
  if (!target.exists || !target.regular) return yield* Effect.fail("unreadable" as const);
  const { dev, ino, bytes } = yield* fs.readIdentifiedFile(target.resolved);
  const id = ino === 0n ? target.resolved : `${dev}:${ino}`;
  if (files?.has(id)) return yield* Effect.fail("duplicate" as const);
  files?.add(id);
  return yield* Effect.try({
    try: () => parseReviewJson(bytes),
    catch: () => "invalid-json" as const,
  });
});

// Capture every CI observation before a checkout's configuration can
// create or overwrite reports. Independent jobs may produce identical bytes.
const collectArtifacts = Effect.fnUntraced(function* (projects: ReturnType<typeof parseRoster>) {
  const checkouts = new Set<string>();
  const reports = new Map<string, { summary?: CheckedProject["summary"]; warning?: string }>();
  const files = new Set<string>();
  for (const [index, row] of projects.entries()) {
    if ("cwd" in row) {
      const key = JSON.stringify([row.cwd, row.registry]);
      if (checkouts.has(key)) return yield* duplicateCheckout(index);
      checkouts.add(key);
      continue;
    }
    const duplicate = () =>
      new ValidationError({
        message: `Duplicate artifact at row ${index + 1}. Provide a distinct CI artifact for each project.`,
      });
    if (reports.has(row.artifact)) return yield* duplicate();
    const result = yield* Effect.result(readJson(row.artifact, files));
    if (Result.isFailure(result)) {
      if (result.failure === "duplicate") return yield* duplicate();
      reports.set(row.artifact, {
        warning:
          result.failure === "invalid-json"
            ? "Invalid JSON. Regenerate the CI artifact."
            : "Cannot read the CI artifact. Check its path relative to the roster.",
      });
      continue;
    }
    const summary = readSummary(result.success);
    reports.set(
      row.artifact,
      summary
        ? { summary }
        : {
            warning: "Expected a version 4 readiness summary. Regenerate the CI artifact.",
          },
    );
  }
  return reports;
});

export function reviewProjects({ roster, flags }: ReviewIntent) {
  return Effect.gen(function* () {
    const file = path.resolve(flags.cwd, roster);
    const base = path.dirname(file);
    const input = yield* readJson(file).pipe(
      Effect.mapError(
        () =>
          new ValidationError({ message: "Cannot read project roster. Supply a local JSON file." }),
      ),
    );
    const projects = yield* Effect.try({
      try: () => parseRoster(input, base),
      catch: (error) => error as ValidationError,
    });
    const candidate = path.resolve(flags.cwd, flags.candidate);
    const { id } = yield* readCandidateFile(flags.cwd, flags.candidate);
    const reports = yield* collectArtifacts(projects);
    const rows: CheckedProject[] = [];
    const sources = new Set<string>();
    // Keep compiler work sequential. Every expected project contributes one row.
    for (const [index, row] of projects.entries()) {
      const { project, owner, profile } = row;
      if ("artifact" in row) {
        const { summary, warning } = reports.get(row.artifact)!;
        if (warning) warn(index, warning);
        rows.push({ project, owner, profile, summary });
        continue;
      }
      const { preview, doctor } = yield* reviewCheckout(
        row.cwd,
        row.registry,
        candidate,
        !!flags.offline,
      );
      if (preview.status === "error")
        warn(
          index,
          "Preview failed. Check the installed registry and run regpick help update in the checkout.",
        );
      if (doctor.status === "error")
        warn(index, "Project inspection failed. Run regpick doctor --bases in the checkout.");
      // Aliases from project configuration can select the same installed
      // registry. Named shadcn namespaces share a source by design.
      const source =
        preview.status !== "error" && preview.command === "update"
          ? preview.provenance?.[0]?.source
          : undefined;
      if (source) {
        const key = JSON.stringify([
          row.cwd,
          source,
          source === componentsSource ? row.registry : null,
        ]);
        if (sources.has(key)) return yield* duplicateCheckout(index);
        sources.add(key);
      }
      const summary = readSummary(summarizeReadiness(preview, doctor));
      rows.push({ project, owner, profile, summary });
    }
    const report = assessRoster(rows, id);
    process.stdout.write(
      flags.format === "json"
        ? JSON.stringify(report) + "\n"
        : renderReadinessMarkdown(report, { maxRows: flags.maxRows }),
    );
    return { command: "review", ok: report.ok } as const;
  });
}
