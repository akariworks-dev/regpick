import { projectOptions } from "@/bridge/context.js";
import { consentSchema, decode, reference } from "@/bridge/contract.js";
import type { ProjectReceipt, Writer } from "@/sdk/project.js";
import type { RegpickOptions } from "@/sdk/client.js";
import { request } from "./bridge/transport.js";

export type { ProjectReceipt, UpdateReceipt, WriteConsent, Writer } from "./sdk/project.js";

export function openWriter(options: RegpickOptions = {}): Writer {
  const context = projectOptions(options);
  return {
    apply: (referenceInput, consentInput) =>
      request<ProjectReceipt>(
        context,
        () => ({
          reference: decode(reference, structuredClone(referenceInput)),
          consent: decode(consentSchema, structuredClone(consentInput)),
        }),
        "write",
      ),
  };
}
