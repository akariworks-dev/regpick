import { Effect } from "effect";
import { commandProgram } from "@/bootstrap.js";
import { ProjectLive } from "@/adapters/projectLayer.js";
import { parseCliArgs } from "@/interfaces/cli/parser.js";
import { nonInteractive } from "@/interfaces/prompt/nonInteractive.js";
import { PromptPort } from "@/interfaces/prompt/port.js";

// Real parser, filesystem, journal and writer. No process or renderer.
export function command(cwd: string, ...args: string[]) {
  const intent = parseCliArgs([...args, "--cwd", cwd], false);
  if (!intent) throw new Error("Expected an executable command.");
  return Effect.runPromise(
    commandProgram(intent).pipe(
      Effect.provideService(PromptPort, nonInteractive),
      Effect.provide(ProjectLive),
    ),
  );
}
