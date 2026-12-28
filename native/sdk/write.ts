import { projectOptions } from "../../src/application/context.js";
import { consentSchema, decode, reference } from "../../src/application/contract.js";
import type { ProjectReceipt, Writer } from "../../src/sdk/project.js";
import type { RegpickOptions } from "../../src/sdk/client.js";
import { request } from "./transport.js";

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
