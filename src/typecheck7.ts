// Private entry for the trusted project's native TypeScript API. Source text
// travels over a pipe, never in arguments, temporary files or error output.
import { readFileSync } from "node:fs";
import { inspectNativeTypes } from "./adapters/nativeProgram.js";

try {
  const request = JSON.parse(readFileSync(0, "utf8"));
  const result = await inspectNativeTypes(request);
  process.stdout.write(JSON.stringify(result));
} catch {
  process.exitCode = 1;
}
