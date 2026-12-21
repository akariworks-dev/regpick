import { Cause, Data } from "effect";

type ErrorFields = {
  readonly message: string;
  readonly cause?: unknown;
};

export class ConfigError extends Data.TaggedError("ConfigError")<ErrorFields> {}
export class RegistryError extends Data.TaggedError("RegistryError")<ErrorFields> {}
export class InstallError extends Data.TaggedError("InstallError")<ErrorFields> {}
export class UserCancelled extends Data.TaggedError("UserCancelled")<ErrorFields> {}
export class ValidationError extends Data.TaggedError("ValidationError")<
  ErrorFields & { readonly details?: Record<string, unknown> }
> {}
class RuntimeError extends Data.TaggedError("RuntimeError")<ErrorFields> {}
export class FileSystemError extends Data.TaggedError("FileSystemError")<ErrorFields> {}
export class JsonError extends Data.TaggedError("JsonError")<ErrorFields> {}
export class NetworkError extends Data.TaggedError("NetworkError")<ErrorFields> {}
export class PluginError extends Data.TaggedError("PluginError")<ErrorFields> {}

// Keep the order stable in the generated CLI schema and SDK declarations.
const errors = {
  ConfigError,
  RegistryError,
  InstallError,
  UserCancelled,
  ValidationError,
  RuntimeError,
  FileSystemError,
  JsonError,
  NetworkError,
  PluginError,
};

export type AppError = InstanceType<(typeof errors)[keyof typeof errors]>;
export type AppErrorKind = AppError["_tag"];
export const appErrorKinds = Object.keys(errors) as readonly AppErrorKind[];

export function appError(kind: AppErrorKind, message: string, cause?: unknown): AppError {
  return new errors[kind]({ message, cause });
}

export function toAppError(error: unknown, fallbackKind: AppErrorKind = "RuntimeError"): AppError {
  if (
    error !== null &&
    typeof error === "object" &&
    "_tag" in error &&
    typeof error._tag === "string" &&
    "message" in error &&
    typeof error.message === "string" &&
    Object.hasOwn(errors, error._tag)
  ) {
    return error as AppError;
  }

  if (error instanceof Error) {
    return appError(fallbackKind, error.message, error);
  }

  const message =
    error !== null && typeof error === "object" && "message" in error
      ? String(error.message)
      : String(error);

  return appError(fallbackKind, message, error);
}

export function operationError(cause: Cause.Cause<unknown>, signal?: AbortSignal): AppError {
  return signal?.aborted && Cause.hasInterruptsOnly(cause)
    ? new UserCancelled({ message: "Operation cancelled." })
    : toAppError(Cause.squash(cause));
}
