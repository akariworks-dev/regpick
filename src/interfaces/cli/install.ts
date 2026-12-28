import { sourceWrites } from "@/engine/operationPlan.js";
import { Effect } from "effect";
import type { PlannedPackages } from "@/domain/models/plan.js";
import { documentView } from "@/planning/documents.js";
import { showDocumentChanges, showFileDiff } from "./preview.js";
import { UserCancelled, ValidationError } from "@/core/errors.js";
import type { DependencyPlan, UpdateIntent } from "@/domain/models/index.js";
import { PromptPort } from "@/interfaces/prompt/port.js";
import { countLabel, terminalField, terminalLabel } from "@/interfaces/terminal.js";
import { checkInstallation, prepareExecution } from "@/planning/installation.js";
import type { Installation, PreparedInstallation } from "@/planning/changes.js";
import { describeDependency } from "@/planning/dependencies.js";
import { fileDiff } from "@/planning/diff.js";

export const approveDependencies = (
  plan: DependencyPlan,
  flags: UpdateIntent["flags"],
  execution: PlannedPackages,
) =>
  Effect.gen(function* () {
    const prompt = yield* PromptPort;
    if (flags.noInstall) {
      const required = [...plan.dependencies, ...plan.devDependencies];
      if (required.length)
        yield* prompt.warn(
          `Skipped package installation (--no-install). Required packages: ${required.map(terminalField).join(", ")}. Run regpick doctor to review undeclared dependencies.`,
        );
      return "deny" as const;
    }
    if (execution.kind === "offline")
      yield* prompt.warn(
        "Offline mode skipped package installation. Run regpick doctor to review undeclared dependencies.",
      );
    if (execution.kind !== "install") return "deny" as const;
    if (!flags.yes && !prompt.interactive)
      return yield* new ValidationError({
        message:
          "New packages require approval. Review the plan with --dry-run, then pass --yes to install them or --yes --no-install to skip package installation.",
      });
    if (
      flags.yes === true ||
      (yield* prompt.confirmDependencyInstall(
        plan.dependencies,
        plan.devDependencies,
        execution.manager,
      )) === true
    )
      return "allow" as const;
    if (flags.expectPlan) return "deny" as const;
    yield* prompt.warn(
      "Package installation skipped. Run regpick doctor to review undeclared dependencies.",
    );
    return "skip" as const;
  });

const reviewUpdate = (pending: Installation) =>
  Effect.gen(function* () {
    const prompt = yield* PromptPort;
    const { changes } = pending;
    const mutations = new Map(sourceWrites(pending.targets).map((file) => [file.id, file]));
    const privateWrites = changes.some(
      (change) =>
        !change.record.portableBases && change.files.some((file) => mutations.has(file.id)),
    );
    for (const change of changes) {
      yield* prompt.info(terminalLabel(`${change.item.name} (${change.source})`));
      for (const file of change.files)
        if (mutations.has(file.id))
          yield* prompt.log(terminalLabel(`  ${file.action} ${file.path}`));
    }
    while (true) {
      const answer = yield* prompt.select({
        message: `Update ${countLabel(changes.length, "component")}, write ${countLabel(mutations.size, "source file")} and update the lockfile?`,
        options: [
          ...(mutations.size ? [{ value: "diff", label: "Show planned file diffs" }] : []),
          { value: "cancel", label: "Cancel update" },
          ...(privateWrites
            ? [{ value: "save", label: "Apply and save private originals for future merges" }]
            : []),
          {
            value: "apply",
            label: privateWrites ? "Apply without saving private originals" : "Apply update",
          },
        ],
      });
      if (answer === "apply" || (privateWrites && answer === "save")) return answer === "save";
      if (answer !== "diff" || !mutations.size)
        return yield* new UserCancelled({ message: "Update cancelled." });
      for (const change of changes)
        for (const file of change.files) {
          const target = mutations.get(file.id);
          if (target) yield* showFileDiff(change, file, yield* fileDiff(target));
        }
    }
  });

export const reviewInstallation = (
  command: "add" | "update",
  flags: UpdateIntent["flags"],
  pending: Installation,
) =>
  Effect.gen(function* () {
    const prompt = yield* PromptPort;
    const { changes, packages, warnings } = pending;
    for (const issue of warnings) yield* prompt.warn(describeDependency(issue));
    const checked = yield* checkInstallation(pending);
    yield* showDocumentChanges(documentView(pending.targets, prompt.interactive && !flags.yes));
    if (
      pending.targets.some((doc) => doc.resource !== "file" && doc.kind === "write") &&
      !flags.yes &&
      !("expectPlan" in flags && flags.expectPlan)
    ) {
      if (!prompt.interactive)
        return yield* new ValidationError({
          message:
            "Review changes to shared CSS or JSON with --diff and use --yes to approve them.",
        });
      if (
        !(yield* prompt.confirm({
          message: "Apply these changes to shared CSS or JSON?",
          initialValue: false,
        }))
      )
        return yield* new UserCancelled({ message: "Shared document changes cancelled." });
    }
    for (const change of changes) {
      if (change.detached.length)
        yield* prompt.warn(`No longer tracked, left on disk: ${change.detached.join(", ")}`);
    }
    const prepared =
      checked.stage === "unprepared" ? yield* prepareExecution(checked, flags) : checked;
    const autoBase =
      command === "update" && flags.guidedUpdate ? yield* reviewUpdate(pending) : flags.autoBase;
    const consent = yield* approveDependencies(packages, flags, prepared.packageExecution);
    return { kind: command, pending: prepared, autoBase, packages: consent };
  });

export const reportInstallation = (
  command: "add" | "update",
  flags: UpdateIntent["flags"],
  pending: PreparedInstallation,
  cached: number | "failed",
) =>
  Effect.gen(function* () {
    const prompt = yield* PromptPort;
    const { changes } = pending;
    if (cached === "failed")
      yield* prompt.warn(
        "Installation succeeded but some private originals could not be saved. Check cache permissions and run regpick doctor --bases before editing.",
      );
    else if (cached)
      yield* prompt.info(`Saved ${countLabel(cached, "private original")} for future merges.`);
    if (command === "add" && prompt.interactive && !flags.yes) {
      const written = sourceWrites(pending.targets);
      yield* prompt.success(
        `Processed ${countLabel(changes.length, "component")}. Wrote ${countLabel(written.length, "source file")}.`,
      );
      for (const file of written) yield* prompt.info(terminalLabel(file.path));
      if (written.length && flags.saveBase)
        yield* prompt.info(
          flags.portable
            ? "Portable originals requested in .regpick/bases."
            : "Private originals requested for future merges.",
        );
      yield* prompt.info(
        "Check tracked files with regpick status and originals with regpick doctor --bases.",
      );
      if (written.length && !flags.saveBase && !flags.autoBase)
        yield* prompt.info(
          "Before editing, preview regpick update --save-base --diff to prepare for future merges.",
        );
      else yield* prompt.info("Review future changes with regpick preview update --merge --diff.");
    }
    if (command === "update") {
      for (const change of changes)
        for (const file of change.files)
          if (file.action === "merge") yield* prompt.success(`Merged ${file.path}`);
      yield* prompt.success(`Updated ${countLabel(changes.length, "component")}.`);
    }
  });
