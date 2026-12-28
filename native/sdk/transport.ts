//! One request per invocation. Use a pipe so input data is never parsed
//! as options, and wait for process exit before releasing the caller.
import { spawn } from "node:child_process";
import { join } from "node:path";
import type { ProjectContext } from "../../src/application/context.js";
import { failureResult } from "../../src/application/result.js";
import { toAppError, UserCancelled } from "../../src/core/errors.js";
import type { RegpickFailure } from "../../src/sdk/client.js";

const executable = join(
  import.meta.dirname,
  "../../bin",
  process.platform === "win32" ? "regpick.exe" : "regpick",
);
const cancelled = () => new UserCancelled({ message: "Operation cancelled." });

type Channel = "read" | "write";

function exchange(
  channel: Channel,
  payload: string,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [`--regpick-project-${channel}-v1`], {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    const abort = () => child.stdin.destroy();
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    // A worker can close its input on early failure. Only settle after
    // stdio closes, when the final response and exit status are known.
    let failure: Error | undefined;
    child.on("error", (error) => {
      failure = error;
    });
    child.stdout.on("error", (error) => {
      failure = error;
    });
    child.stdin.on("error", (error) => {
      failure = error;
    });
    child.on("close", (code) => {
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) return reject(cancelled());
      if (code !== 0 || !chunks.length)
        return reject(failure ?? new Error("The Regpick project worker failed."));
      try {
        const reply: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!reply || typeof reply !== "object" || !("status" in reply)) throw new Error();
        resolve(reply);
      } catch {
        reject(new Error("Invalid Regpick project response."));
      }
    });
    // EOF on this pipe cancels work on every supported OS. The child
    // otherwise runs until it has written one result and closed stdout.
    if (signal?.aborted) abort();
    else child.stdin.write(payload + "\n");
  });
}

export async function request<T>(
  context: ProjectContext,
  read: () => unknown,
  channel: Channel = "read",
): Promise<T | RegpickFailure> {
  const { cwd, offline, signal } = context;
  try {
    if (signal?.aborted) throw cancelled();
    const payload = JSON.stringify({ cwd, offline, request: read() });
    return (await exchange(channel, payload, signal)) as T | RegpickFailure;
  } catch (error) {
    return failureResult(toAppError(error));
  }
}
