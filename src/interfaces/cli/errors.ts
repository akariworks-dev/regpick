import { constants } from "node:os";
import { PackageCommandError, type AppError } from "@/core/errors.js";
import { JOURNAL_NAME, LOCKFILE_NAME } from "@/domain/models/state.js";
import { terminalField, terminalText } from "../terminal.js";

// The manager already wrote its own diagnostics. Its exception can contain
// the entire command line, including registry URLs and private arguments.
function packageFailureReason(cause: unknown) {
  if (!(cause instanceof Error)) return "";
  if (
    "signalName" in cause &&
    typeof cause.signalName === "string" &&
    Object.hasOwn(constants.signals, cause.signalName)
  )
    return ` (${cause.signalName})`;
  if (
    "exitCode" in cause &&
    typeof cause.exitCode === "number" &&
    Number.isSafeInteger(cause.exitCode) &&
    cause.exitCode > 0
  )
    return ` (exit code ${cause.exitCode})`;
  const reason = cause.cause;
  if (reason instanceof Error && "code" in reason) {
    if (reason.code === "ENOENT") return " (ENOENT). Check the command path and working directory.";
    if (reason.code === "EACCES" || reason.code === "EPERM")
      return ` (${reason.code}). Check execution permissions.`;
  }
  return "";
}

export function reportError(error: AppError) {
  const write = (message: string) => console.error(terminalText(message));
  if (error._tag === "UserCancelled") {
    write(error.message);
    return;
  }

  if (error instanceof PackageCommandError) {
    write(
      [
        `[${error._tag}] Failed to execute ${terminalField(error.command)}${packageFailureReason(error.cause)}`,
        `Regpick saved the component files and ${LOCKFILE_NAME}. Dependency installation may be incomplete.`,
        error.unlockWarning ?? `Keep ${JOURNAL_NAME} and any backups.`,
        "Run regpick doctor in the affected project. Verify the installed packages before retrying.",
      ].join("\n"),
    );
    return;
  }

  let msg = `[${error._tag || "Error"}] ${error.message}`;

  if (error.message.startsWith("Unknown components:"))
    msg += "\nRun regpick list <registry> to check names or regpick add to choose interactively.";
  if (error.message.includes("requires components.json"))
    msg +=
      "\nSet up shadcn first (npx shadcn@latest init). Regpick init only configures Regpick. Try regpick demo without shadcn.";
  if (error.message.startsWith("Specify a registry for list"))
    msg += "\nTry regpick list ./registry.json or run regpick demo for an offline example.";

  if (error.cause) {
    if (error.cause instanceof Error) {
      msg += `\n\nCause:\n${error.cause.stack || error.cause.message}`;
    } else if (typeof error.cause === "object") {
      try {
        msg += `\n\nCause:\n${JSON.stringify(error.cause, null, 2)}`;
      } catch {
        msg += `\n\nCause: ${String(error.cause)}`;
      }
    } else {
      msg += `\n\nCause: ${String(error.cause)}`;
    }
  }

  write(msg);
}
