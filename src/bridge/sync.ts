import { spawnSync } from "node:child_process";
import { engine } from "../platform.js";

export function call<T>(channel: "plugin" | "review", request: object): T {
  const { file, args } = engine();
  const result = spawnSync(file, [...args, "--regpick-" + channel + "-v1"], {
    input: JSON.stringify({ version: 1, request }),
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("The Regpick data worker failed.");
  const response: unknown = JSON.parse(result.stdout);
  if (response && typeof response === "object" && "version" in response && response.version === 1) {
    if (
      "error" in response &&
      response.error &&
      typeof response.error === "object" &&
      "message" in response.error &&
      typeof response.error.message === "string"
    ) {
      throw new Error(response.error.message);
    }
    if ("value" in response && !("error" in response)) return response.value as T;
  }
  throw new Error("Invalid Regpick data response.");
}
