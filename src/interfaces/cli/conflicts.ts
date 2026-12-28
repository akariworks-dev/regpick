import type { ProjectReader } from "@/adapters/fs/port.js";
import { Effect } from "effect";
import { UserCancelled, ValidationError } from "@/core/errors.js";
import type { FileQuestion, DocumentQuestion, ReviewChoices } from "@/planning/reviewChoices.js";
import { PromptPort } from "@/interfaces/prompt/port.js";
import { terminalLabel } from "@/interfaces/terminal.js";
import { fileDiff } from "@/planning/diff.js";
import { reviewFileLabel } from "./mergeReview.js";
import { showFileDiff } from "./preview.js";

const chooseFile = (operation: "add" | "update") => {
  let all: "local" | "registry" | undefined;
  return ({ file, component }: FileQuestion, remaining: number) =>
    Effect.gen(function* () {
      if (all) return all;
      const owner = component.item.name + " from " + component.source;
      const prompt = yield* PromptPort;
      const overlap = file.mergeIssue === "overlap";
      const fileLabel = yield* reviewFileLabel;
      while (true) {
        const choice = yield* prompt.select({
          message: `Conflict in ${fileLabel(component, file)} (${owner})`,
          options: [
            { value: "diff", label: "Show diff" },
            {
              value: "local",
              label: "Keep local changes",
              hint: overlap
                ? "Leave this path untouched and mark the update as handled"
                : "Leave this path untouched",
            },
            {
              value: "registry",
              label: "Accept registry version",
              hint: overlap ? "Replace the entire file, including local edits" : "Write this file",
            },
            ...(remaining > 1 && operation === "add"
              ? [
                  { value: "none", label: "Keep all remaining local files" },
                  { value: "all", label: "Accept all remaining registry files" },
                ]
              : remaining > 1
                ? [
                    {
                      value: "group",
                      label: "Review several files",
                      hint: `Choose from ${remaining} unresolved files`,
                    },
                  ]
                : []),
            {
              value: "skip",
              label: "Skip component",
              hint: "Also skip components that require it",
            },
            {
              value: "abort",
              label: "Abort",
              hint: operation === "add" ? "Cancel installation" : "Cancel the entire update",
            },
          ],
        });
        if (operation === "add" && remaining > 1 && (choice === "none" || choice === "all")) {
          all = choice === "none" ? "local" : "registry";
          return all;
        }
        if (choice === "local" || choice === "registry") return choice;
        if (choice === "skip") return "skip-component" as const;
        if (choice === "group" && operation === "update" && remaining > 1) return choice;
        if (choice !== "diff")
          return yield* new UserCancelled({
            message: operation === "add" ? "Installation cancelled." : "Update cancelled.",
          });
        yield* showFileDiff(component, file, yield* fileDiff(file));
      }
    });
};

const chooseGroup = (questions: readonly FileQuestion[]) =>
  Effect.gen(function* () {
    const prompt = yield* PromptPort;
    const fileLabel = yield* reviewFileLabel;
    const ids = yield* prompt.multiselect({
      message: "Select conflicts to review together (empty selection goes back)",
      required: false,
      options: questions.map(({ id, file, component }) => ({
        value: id,
        label: fileLabel(component, file),
        hint: component.item.name + " from " + component.source,
      })),
    });
    if (!ids.length) return;
    const selected = new Set(ids);
    const files = questions.filter((q) => selected.has(q.id));
    if (files.length !== ids.length)
      return yield* new ValidationError({ message: "Invalid conflict selection." });
    for (const { file, component } of files)
      yield* prompt.info(
        terminalLabel(
          `${fileLabel(component, file)} (${component.item.name} from ${component.source})`,
        ),
      );
    while (true) {
      const choice = yield* prompt.select({
        message: `Review selected conflicts (${files.length})`,
        options: [
          { value: "diff", label: "Show selected diffs" },
          {
            value: "local",
            label: "Keep local changes for selected files",
            hint: "Keep each whole file",
          },
          {
            value: "registry",
            label: "Accept registry versions for selected files",
            hint: "Replace each whole file",
          },
          { value: "back", label: "Back to individual review" },
          { value: "abort", label: "Abort update" },
        ],
      });
      if (choice === "back") return;
      if (choice === "diff") {
        for (const { file, component } of files) {
          yield* prompt.info(terminalLabel(fileLabel(component, file)));
          yield* showFileDiff(component, file, yield* fileDiff(file));
        }
        continue;
      }
      if (choice !== "registry" && choice !== "local")
        return yield* new UserCancelled({ message: "Update cancelled." });
      if (
        choice === "registry" &&
        !(yield* prompt.confirm({
          message: `Replace local changes in the selected files (${files.length}) with registry versions?`,
          initialValue: false,
        }))
      )
        return;
      return { ids: files.map(({ id }) => id), choice } as const;
    }
  });

const chooseDocument =
  (operation: "add" | "update") =>
  ({
    conflict,
    local,
    incoming,
    missingParent,
    allowLocal,
    allowRegistry,
    owners,
  }: DocumentQuestion) =>
    Effect.gen(function* () {
      const prompt = yield* PromptPort;
      const key =
        conflict.kind === "css-variable"
          ? conflict.selector + " " + conflict.name
          : conflict.pointer;
      yield* prompt.info(
        terminalLabel(`${conflict.path} · ${key} · Owners: ${conflict.owners.join(", ")}`),
      );
      if (!allowLocal)
        yield* prompt.warn(
          "Owners require different values. Select compatible components together.",
        );
      else {
        yield* prompt.log(terminalLabel("Local: " + (local ?? "(missing)")));
        if (incoming !== undefined) yield* prompt.log(terminalLabel("Registry: " + incoming));
        else if (missingParent)
          yield* prompt.warn("Create the missing parent object before restoring this property.");
        else yield* prompt.warn("A scalar cannot replace a local object or array.");
      }
      const choice = yield* prompt.select({
        message: "Resolve shared document conflict",
        options: [
          ...(allowLocal
            ? [
                {
                  value: "local",
                  label: local === undefined ? "Keep missing" : "Keep local value",
                  hint: "Leave this member unmanaged",
                },
              ]
            : []),
          ...(allowRegistry
            ? [
                {
                  value: "registry",
                  label: "Accept registry value",
                  hint: "Regpick will manage this member",
                },
              ]
            : []),
          ...owners.map(({ owner }, i) => ({
            value: "skip:" + i,
            label: terminalLabel("Skip component " + owner),
            hint: "Also skip components that require it",
          })),
          { value: "abort", label: operation === "add" ? "Cancel installation" : "Cancel update" },
        ],
      });
      const skipped = owners.find((_, i) => choice === "skip:" + i);
      if (skipped) return { skip: skipped.owner };
      if (choice === "local" || choice === "registry") return choice;
      return yield* new UserCancelled({
        message: operation === "add" ? "Installation cancelled." : "Update cancelled.",
      });
    });

export function conflictChoices(
  operation: "add" | "update",
  documents: boolean,
): ReviewChoices<PromptPort | ProjectReader> {
  return {
    files: { choose: chooseFile(operation), group: chooseGroup },
    document: documents ? chooseDocument(operation) : undefined,
    skipped: (removed) =>
      Effect.flatMap(PromptPort, (prompt) =>
        prompt.warn(
          terminalLabel(
            (operation === "update" ? "Skipped updates: " : "Skipped components: ") +
              removed.map((c) => c.item.name).join(", "),
          ),
        ),
      ),
  };
}
