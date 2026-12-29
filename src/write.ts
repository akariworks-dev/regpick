import { capture, projectOptions } from "@/bridge/context.js";
import { consentSchema, decode, reference } from "@/bridge/contract.js";
import type { ProjectReceipt, Writer } from "@/sdk/project.js";
import type { RegpickOptions } from "@/sdk/client.js";
import { request } from "./bridge/transport.js";

export type { ProjectReceipt, UpdateReceipt, WriteConsent, Writer } from "./sdk/project.js";

export function openWriter(options: RegpickOptions = {}): Writer {
  const context = projectOptions(options);
  return {
    apply: (ref, consent) =>
      request<ProjectReceipt>(context, () => {
        const input = capture({ ref, consent });
        if ("error" in input) return input;
        return {
          reference: decode(reference, input.data.ref),
          consent: decode(consentSchema, input.data.consent),
        };
      }),
  };
}
