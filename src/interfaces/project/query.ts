import { Effect } from "effect";
import { readProject } from "@/application/read.js";
import { runProject } from "./runtime.js";
import { commandResult } from "@/application/result.js";
import type { RegpickResponse } from "@/sdk/client.js";
import type { ProjectContext as Project } from "@/application/context.js";
import { query, type ReadCommand } from "./intent.js";

export async function runQuery<C extends ReadCommand>(
  project: Project,
  command: C,
  input: unknown,
): Promise<RegpickResponse<C>> {
  return runProject(project, () => {
    const intent = query(project, command, input);
    return readProject(intent).pipe(
      Effect.map((result) => {
        if (result.command !== command) throw new Error("Unexpected result from Regpick.");
        return commandResult(result) as RegpickResponse<C>;
      }),
    );
  });
}
