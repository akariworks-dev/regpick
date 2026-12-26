import { conflictChoices } from "./conflicts.js";
import { Effect } from "effect";
import { UserCancelled, ValidationError } from "@/core/errors.js";
import type { ComponentChange } from "@/domain/changeSet.js";
import type { UpdateIntent } from "@/domain/models/intent.js";
import { changedPlan } from "@/planning/approval.js";
import { planUpdate } from "@/planning/update.js";
import { PromptPort } from "@/interfaces/prompt/port.js";
import { countLabel } from "@/interfaces/terminal.js";

const chooseRoots = (updates: readonly ComponentChange[], guided?: boolean) =>
  Effect.gen(function* () {
    const prompt = yield* PromptPort;
    if (!prompt.interactive)
      return yield* new ValidationError({
        message: "Select updates by name or use --all or --yes in a non-interactive terminal.",
      });
    if (guided) {
      const files = updates.flatMap((change) => change.files);
      const merges = files.filter((file) => file.action === "merge").length;
      const conflicts = files.filter((file) => file.action === "conflict");
      const missing = conflicts.filter((file) => file.mergeIssue === "missing_base").length;
      yield* prompt.info(
        `Available updates for ${countLabel(updates.length, "component")}. ${countLabel(merges, "automatic merge")}, ${countLabel(conflicts.length, "file conflict")}.`,
      );
      if (missing)
        yield* prompt.warn(
          `Missing verified originals for ${countLabel(missing, "file")}. Run regpick doctor --bases to investigate before replacing local edits.`,
        );
    }
    const selected = yield* prompt.multiselect({
      message: "Select components to update, including their required dependencies",
      options: updates.map(({ item, source, files }, i) => ({
        ...(guided && {
          hint: files.some((f) => f.action === "conflict")
            ? "Review file conflicts"
            : files.some((f) => f.action === "merge")
              ? "Includes automatic merges"
              : undefined,
        }),
        value: String(i),
        label: `${item.name} (${source})`,
      })),
    });
    return updates.filter((_, i) => selected.includes(String(i)));
  });

export const planCliUpdate = ({ flags }: UpdateIntent) =>
  Effect.gen(function* () {
    if (flags.candidate)
      return yield* new ValidationError({ message: "Candidates are read-only." });
    const prompt = yield* PromptPort;
    const interactive = !flags.all && !flags.yes && !flags.expectPlan;
    const pending = yield* planUpdate(
      { ...flags, diff: false },
      interactive
        ? {
            roots: (updates) => chooseRoots(updates, flags.guidedUpdate),
            ...(prompt.interactive
              ? conflictChoices("update", !!flags.guidedUpdate)
              : { skipped: () => Effect.void }),
          }
        : undefined,
    );
    if (flags.expectPlan) {
      if (
        "reason" in pending ||
        pending.stage !== "reviewed" ||
        pending.planId !== flags.expectPlan
      )
        return yield* changedPlan();
      if (
        !flags.yes &&
        !(yield* prompt.confirm({
          message: "Apply reviewed plan " + pending.planId + "?",
          initialValue: false,
        }))
      )
        return yield* new UserCancelled({ message: "Update cancelled." });
    }
    return pending;
  });
