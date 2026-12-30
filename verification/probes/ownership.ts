import { observe } from "./core.js";

type Local = "clean" | "edited" | "formatted" | "missing";
type Policy = Record<"shared" | "last", Record<Local, { action: string; managed: boolean }>> &
  Record<
    "resolveOne" | "resolveBoth",
    Record<Exclude<Local, "clean">, { local: boolean; registry: boolean }>
  >;
type Owner = "none" | "first" | "second";
type Ownership = {
  updates: Record<Owner, Record<Owner | "alias", boolean>>;
  file: Record<string, string>;
  css: Record<"managed" | "unmanaged", Policy>;
  json: Record<"managed" | "unmanaged", Policy>;
};
export const ownership = await observe<Ownership>("ownership");
