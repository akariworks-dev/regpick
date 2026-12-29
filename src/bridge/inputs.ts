import { Result, Schema as S } from "effect";
import { typecheckOption } from "./contract.js";
import { ValidationError } from "@/core/errors.js";
const name = S.NonEmptyString.check(S.isTrimmed());
const names = S.NonEmptyArray(name);
const validation = S.Struct({
  registry: name,
  options: S.Struct({
    format: S.optional(S.Literal("shadcn")),
    registry: S.optional(name),
    components: S.optional(names),
  }),
});
const preview = {
  typecheck: S.optional(typecheckOption),
  portable: S.optional(S.Boolean),
  diff: S.optional(S.Boolean),
  overwrite: S.optional(S.Boolean),
};
const add = S.Struct({ registry: name, components: names, ...preview });
const inspection = S.Struct({ bases: S.optional(S.Boolean) });
const tracking = S.Struct({
  ...inspection.fields,
  registry: name,
  components: names,
  from: S.optional(name),
  portable: S.optional(S.Boolean),
  diff: S.optional(S.Boolean),
});
const removal = S.Struct({ registry: S.optional(name), components: names });
function parse<A, I>(schema: S.Codec<A, I>, input: unknown) {
  const result = S.decodeUnknownResult(schema, { onExcessProperty: "error" })(input);
  if (Result.isFailure(result))
    throw new ValidationError({ message: `Invalid query: ${result.failure.message}` });
  return result.success;
}
export { add, inspection, name, parse, removal, tracking, validation };

export type ReadCommand = "status" | "doctor" | "list" | "validate" | "add" | "track" | "remove";
