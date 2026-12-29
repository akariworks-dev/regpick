import { Option, Schema } from "effect";
import { schemaVersion, validationDetails } from "@/domain/models/resultFields.js";
import { ValidationError, type AppError } from "@/core/errors.js";
import type { RegpickFailure } from "@/sdk/client.js";

const decodeDetails = Schema.decodeUnknownOption(validationDetails);

// Never serialize a thrown cause, a stack or an arbitrary plugin payload.
export function failureResult(error: AppError): RegpickFailure {
  const details =
    error instanceof ValidationError && error.details
      ? Option.getOrUndefined(decodeDetails(error.details))
      : undefined;
  return {
    schemaVersion,
    status: "error",
    error: { code: error._tag, message: error.message, ...(details && { details }) },
  };
}
