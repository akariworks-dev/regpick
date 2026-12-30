import { spawnSync } from "node:child_process";
import { Option, Schema as S } from "effect";
import { decodeReply, invalid } from "./reply.js";
import { engine } from "../platform.js";

type Output = S.ConstraintDecoder<unknown>;

export function dataReply<A extends Output>(bytes: Uint8Array, output: A): A["Type"] {
  const response = decodeReply(bytes);
  if ("error" in response) throw new Error(response.error.message);
  const decoded = S.decodeUnknownOption(output, { onExcessProperty: "error" })(response.value);
  if (Option.isNone(decoded)) throw invalid();
  return decoded.value;
}

// The method selects both the protocol tag and the checked result type.
export function dataChannel<Outputs extends Record<string, Output>>(
  channel: "plugin" | "review",
  outputs: Outputs,
) {
  return <K extends keyof Outputs & string>(method: K, input: object): Outputs[K]["Type"] => {
    const request = { ...input, method };
    const { file, args } = engine();
    const result = spawnSync(file, [...args, "--regpick-" + channel + "-v1"], {
      input: JSON.stringify({ version: 1, request }),
      maxBuffer: 128 * 1024 * 1024,
      windowsHide: true,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error("The Regpick data worker failed.");
    return dataReply(result.stdout, outputs[method]);
  };
}
