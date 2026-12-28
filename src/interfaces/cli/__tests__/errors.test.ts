import { Cause } from "effect";
import { expect, it, vi } from "vitest";
import { failureResult } from "@/application/result.js";
import {
  type AppError,
  InstallError,
  operationError,
  PackageCommandError,
  ProjectUnlockError,
} from "@/core/errors.js";
import { reportError } from "../errors.js";

function render(error: AppError) {
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    reportError(error);
    expect(output).toHaveBeenCalledOnce();
    return String(output.mock.calls[0][0]);
  } finally {
    output.mockRestore();
  }
}

it.each([
  [{ signalName: "SIGKILL" }, "(SIGKILL)"],
  [{ exitCode: 17 }, "(exit code 17)"],
  [{ cause: Object.assign(new Error("private path"), { code: "ENOENT" }) }, "ENOENT"],
  [{ cause: Object.assign(new Error("private path"), { code: "EACCES" }) }, "EACCES"],
] as const)(
  "shows package failure details without replaying the command for %o",
  (details, reason) => {
    const error = new PackageCommandError("npm", Object.assign(new Error("private args"), details));
    const text = render(error);
    expect(text).toContain(reason);
    expect(text).toContain("regpick doctor");
    expect(text).toContain("installed packages");
    expect(text).not.toMatch(/private|Cause:|\n\s*at /);
    expect(failureResult(error)).toEqual({
      schemaVersion: 1,
      status: "error",
      error: { code: "InstallError", message: "Failed to execute npm" },
    });
  },
);

it("keeps the recovery advice and the lock warning when both operations fail", () => {
  const primary = new PackageCommandError("npm", new Error("private command"));
  const unlock = new ProjectUnlockError(new Error("private lock"));
  const error = operationError(Cause.combine(Cause.fail(primary), Cause.fail(unlock)));
  const text = render(error);
  expect(text).toContain("Cannot unlock project");
  expect(text).toContain("regpick.lock.json");
  expect(text).toContain("regpick doctor");
  expect(text).not.toContain("private");
  expect(failureResult(error).error).toEqual({
    code: "InstallError",
    message: primary.message + " " + unlock.message,
  });
});

it("does not claim files were saved when a command failed to plan", () => {
  const error = new InstallError({ message: "Cannot prepare installation commands for npm" });
  expect(render(error)).toBe("[InstallError] " + error.message);
});

it("keeps command names on one line and ignores unexpected subprocess details", () => {
  const cause = Object.assign(new Error("private"), {
    signalName: "SIGKILL\nforged",
    exitCode: -1,
  });
  const text = render(new PackageCommandError("custom\nmanager", cause));
  expect(text).not.toMatch(/\nmanager|private|forged|exit code -1/);
  expect(text).toContain("regpick doctor");
});
