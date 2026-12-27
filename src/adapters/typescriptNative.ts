import { spawnSync } from "node:child_process";
import path from "node:path";
import { Option, Schema } from "effect";
import { typecheck, type TypecheckResult } from "@/domain/models/preview.js";
import type { ProposedSource } from "./typescriptFiles.js";

const decode = Schema.decodeUnknownOption(typecheck, { onExcessProperty: "error" });
const unavailable = {
  status: "incomplete",
  reason: "Could not verify the TypeScript 7 preview. Run tsc --noEmit in a separate copy.",
} as const;

// The native compiler uses a separate RPC process. A failed native launch
// can raise an asynchronous process error, and the server inherits stderr.
// Keep both outside the caller and accept only one checked result on stdout.
export function checkNativeTypes(
  load: NodeJS.Require,
  cwd: string,
  config: string,
  sources: readonly ProposedSource[],
): TypecheckResult | undefined {
  let compiler: string;
  try {
    compiler = load.resolve("typescript/unstable/async");
  } catch {
    return undefined;
  }
  try {
    const args = import.meta.filename.endsWith(".ts")
      ? [
          "--import",
          import.meta.resolve("tsx"),
          path.resolve(import.meta.dirname, "../typecheck7.ts"),
        ]
      : [path.join(import.meta.dirname, "typecheck7.mjs")];
    const child = spawnSync(process.execPath, args, {
      windowsHide: true,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 120_000,
      killSignal: "SIGKILL",
      input: JSON.stringify({
        compiler,
        cwd,
        config,
        sources: sources.map(({ id, before, content }) => ({
          id,
          before: { resolved: before.resolved, hash: before.hash },
          content,
        })),
      }),
    });
    if (child.error || child.status !== 0) return unavailable;
    const parsed = decode(JSON.parse(child.stdout));
    if (Option.isNone(parsed)) return unavailable;
    const result = parsed.value;
    if (result.status === "incomplete") return result;
    if (
      result.status === "no_changes" ||
      result.checkedFiles !== sources.length ||
      (result.status === "passed") !== (result.diagnosticCount === 0) ||
      result.diagnostics.length !== Math.min(20, result.diagnosticCount)
    )
      return unavailable;
    return result;
  } catch {
    return unavailable;
  }
}
