import { projectMutation } from "@/execution/mutation.js";
import { Effect } from "effect";
import { PackageCommandError } from "@/core/errors.js";
import type { PlannedCommands } from "@/domain/models/plan.js";

export const installPackages = (cwd: string, commands: PlannedCommands) =>
  Effect.forEach(
    commands,
    ({ command, args }) =>
      projectMutation({
        try: async (signal) => {
          const { execa } = await import("execa");
          signal.throwIfAborted();
          await execa(command, args, {
            cwd,
            stdio: "inherit",
            shell: false,
            cancelSignal: signal,
          });
        },
        catch: (cause) => new PackageCommandError(command, cause),
      }),
    { discard: true, concurrency: 1 },
  );
