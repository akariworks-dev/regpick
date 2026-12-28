// Private adapter for the Rust executable. Only the trusted project compiler
// and executable JavaScript extensions require Node. No CLI parser, planner,
// approval or writer runs here. Source bytes travel over pipes.
import { createInterface } from "node:readline";
import type { ProposedSource } from "./adapters/typescriptFiles.js";

type Request = {
  method: "typecheck";
  cwd: string;
  config: string;
  sources: ProposedSource[];
};

async function execute(request: Request) {
  const { checkProjectTypes } = await import("./adapters/typescript.js");
  return checkProjectTypes(request.cwd, request.config, request.sources);
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  try {
    const value = await execute(JSON.parse(line));
    process.stdout.write(JSON.stringify({ value }) + "\n");
  } catch {
    // Compiler exceptions may contain absolute paths or source text.
    process.stdout.write('{"error":"Project adapter failed."}\n');
  }
}
