import { projectMutation } from "@/adapters/mutation.js";
import { PackageCommandError } from "@/core/errors.js";
import type { PlannedCommands } from "@/domain/models/plan.js";

export const runPackageCommand = (cwd: string, { command, args }: PlannedCommands[number]) =>
  projectMutation({
    try: async (signal) => {
      const { default: spawn } = await import("nano-spawn");
      signal.throwIfAborted();
      // A bare "node" would inherit the SDK caller's flags, including -e.
      const node =
        command === "node" || (process.platform === "win32" && /^node(?:\.exe)?$/i.test(command));
      const file = node ? process.execPath : command;
      const child = spawn(file, [...args], { cwd, stdio: "inherit", shell: false, signal });

      // nano-spawn waits for close after SIGTERM. Bound that wait if a manager
      // ignores cancellation, keeping the project locked until the child exits.
      let timer: NodeJS.Timeout | undefined;
      const escalate = () => {
        timer = setTimeout(() => {
          void child.nodeChildProcess
            .then((proc) => {
              if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
            })
            .catch(() => undefined);
        }, 5000).unref();
      };
      signal.addEventListener("abort", escalate, { once: true });
      try {
        await child;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", escalate);
      }
    },
    catch: (cause) => new PackageCommandError(command, cause),
  });
