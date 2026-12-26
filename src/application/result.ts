import { Option, Schema } from "effect";
import { validationDetails } from "@/domain/models/resultFields.js";
import { ValidationError, type AppError } from "@/core/errors.js";
import type { CommandResult } from "@/domain/models/results.js";
import type { RegpickFailure } from "@/sdk/client.js";
import type { RegpickResult } from "@/sdk/results.generated.js";

export const schemaVersion = 1;

export function commandResult<T extends CommandResult>(
  result: T,
): T & { readonly schemaVersion: typeof schemaVersion };
export function commandResult(result: CommandResult) {
  return { schemaVersion, ...result } as const satisfies RegpickResult;
}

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
