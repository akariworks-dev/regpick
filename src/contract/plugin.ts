import { Schema as S } from "effect";
import { cssTarget, jsonTarget } from "./preview.js";
import { sha256, text } from "./resultFields.js";

const scalar = S.Union([text, S.Boolean, S.Finite, S.Null]);

export const pluginOutputs = {
  prepare: S.Null,
  source: S.Struct({ names: S.Array(text), id: sha256 }),
  resource: S.Array(
    S.Union([
      S.Struct({ ...jsonTarget.fields, value: scalar }),
      S.Struct({ ...cssTarget.fields, value: text }),
    ]),
  ),
  resources: S.Array(text),
};
