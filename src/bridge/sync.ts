import { spawnSync } from "node:child_process";
import { decodeReply } from "./reply.js";
import { engine } from "../platform.js";

export function call<T>(channel: "plugin" | "review", request: object): T {
  const { file, args } = engine();
  const result = spawnSync(file, [...args, "--regpick-" + channel + "-v1"], {
    input: JSON.stringify({ version: 1, request }),
    maxBuffer: 128 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("The Regpick data worker failed.");
  const response = decodeReply(result.stdout);
  if ("error" in response) throw new Error(response.error.message);
  return response.value as T;
}
