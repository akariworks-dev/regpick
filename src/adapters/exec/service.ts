import { projectMutation } from "@/adapters/mutation.js";
import { InstallError } from "@/core/errors.js";
import type { PlannedCommands } from "@/domain/models/plan.js";

export const runPackageCommand = (cwd: string, { command, args }: PlannedCommands[number]) =>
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
    catch: (cause) => new InstallError({ message: `Failed to execute ${command}`, cause }),
  });
