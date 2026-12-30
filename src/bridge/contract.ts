import { Result, Schema as S } from "effect";
import { RequestError } from "./result.js";
import { sha256 } from "@/contract/digest.js";

const name = S.NonEmptyString.check(S.isTrimmed());
const fields = {
  registry: S.optionalKey(name),
  components: S.optionalKey(S.NonEmptyArray(name)),
  exclude: S.optionalKey(S.Array(name)),
  merge: S.optionalKey(S.Boolean),
  overwrite: S.optionalKey(S.Boolean),
  portable: S.optionalKey(S.Boolean),
};
const reviewDocuments = S.optionalKey(S.Boolean);
const update = S.Struct({
  reviewDocuments,
  ...fields,
  kind: S.Literal("update"),
  saveBase: S.optionalKey(S.Boolean),
});
const display = S.Struct({ diff: S.optionalKey(S.Boolean), explain: S.optionalKey(S.Boolean) });
export const typecheckOption = S.Union([S.Boolean, name]);
export const previewRequest = S.Struct({
  typecheck: S.optionalKey(typecheckOption),
  ...fields,
  candidate: S.optionalKey(name),
  ...display.fields,
});
const answer = S.Struct({
  id: sha256,
  choice: S.Literals(["local", "registry", "skip-component"]),
});
const required = { registry: name, components: S.NonEmptyArray(name) };
const add = S.Struct({
  reviewDocuments,
  kind: S.Literal("add"),
  ...required,
  portable: fields.portable,
  overwrite: fields.overwrite,
  saveBase: S.optionalKey(S.Boolean),
});
const track = S.Struct({
  kind: S.Literal("track"),
  ...required,
  portable: fields.portable,
  from: S.optionalKey(name),
});
const remove = S.Struct({
  kind: S.Literal("remove"),
  registry: fields.registry,
  components: required.components,
});
export const install = S.Union([add, update]);
const request = S.Union([install, track, remove]);
export const replay = S.Struct({
  version: S.Literal(1),
  request: install,
  answers: S.Array(answer),
});
export const consentSchema = S.Struct({
  project: S.Literal(true),
  packages: S.Literals(["allow", "deny"]),
});

export const reference = S.Struct({ ...replay.fields, request, planId: sha256 });
export const planInput = S.Union([
  S.Struct({ request, display }),
  S.Struct({
    draft: S.Struct({
      status: S.Literal("needs_decision"),
      draftId: sha256,
      replay,
      // Presentation is never trusted or replayed.
      questions: S.Array(S.Unknown),
      documents: S.optionalKey(S.Array(S.Unknown)),
    }),
    answers: S.NonEmptyArray(
      S.Union([answer, S.Struct({ ids: S.NonEmptyArray(sha256), choice: answer.fields.choice })]),
    ),
    display,
  }),
]);

export function decode<A, I>(schema: S.Codec<A, I>, value: unknown) {
  const result = S.decodeUnknownResult(schema, { onExcessProperty: "error" })(value);
  if (Result.isFailure(result))
    throw new RequestError("ValidationError", "Invalid project request, answers or consent.");
  return result.success;
}
