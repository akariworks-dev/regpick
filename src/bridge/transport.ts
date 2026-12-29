//! One request per invocation. Use a pipe so input data is never parsed
//! as options, and wait for process exit before releasing the caller.
import { spawn } from "node:child_process";
import { projectReply, type Method } from "./reply.js";
import { engine } from "../platform.js";
import type { ProjectContext } from "@/bridge/context.js";
import { failureResult } from "@/bridge/result.js";
import { toAppError, UserCancelled } from "@/core/errors.js";
import type { RegpickFailure } from "@/sdk/client.js";

const cancelled = () => new UserCancelled({ message: "Operation cancelled." });

type Request =
  | { method: Method; input: unknown }
  | { reference: { planId: string }; consent: unknown };

function exchange(
  expected: Method | { planId: string },
  payload: string,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const channel = typeof expected === "string" ? "read" : "write";
    const { file, args } = engine();
    const child = spawn(file, [...args, `--regpick-project-${channel}-v1`], {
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
      // Cancellation before commit is a failure. A late abort must never
      // hide a receipt for files that were already durably published.
      if (signal?.aborted && (channel === "read" || code !== 0 || !chunks.length))
        return reject(cancelled());
      if (code !== 0 || !chunks.length)
        return reject(failure ?? new Error("The Regpick project worker failed."));
      try {
        const reply = projectReply(Buffer.concat(chunks), expected);
        if (signal?.aborted && reply.status !== "applied" && reply.status !== "packages_failed")
          return reject(cancelled());
        resolve(reply);
      } catch (error) {
        reject(error);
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
  read: () => Request,
): Promise<T | RegpickFailure> {
  const { cwd, offline, signal } = context;
  try {
    if (signal?.aborted) throw cancelled();
    const request = read();
    const expected = "method" in request ? request.method : { planId: request.reference.planId };
    const payload = JSON.stringify({ version: 1, cwd, offline, request });
    return (await exchange(expected, payload, signal)) as T | RegpickFailure;
  } catch (error) {
    return failureResult(toAppError(error));
  }
}
