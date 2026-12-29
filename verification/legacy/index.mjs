// Isolate the last JS engine from both the package and the checkout's
// node_modules/.bin. Tests must never resolve the package under development.
import { referenceBin } from "./cli.ts";

export const bin = referenceBin();
export * as sdk from "regpick";
export * as review from "regpick/review";
export { parseRegpickResult } from "regpick/result";
export { openWriter } from "regpick/write";
