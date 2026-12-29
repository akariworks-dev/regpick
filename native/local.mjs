import { parseArgs } from "node:util";
import { executable } from "../verification/drivers.ts";
import { installLocal } from "./distribution.mjs";

// Exercise exactly the installed resolver in development. npm ci recreates
// node_modules, so build a fresh platform dependency on every local build.
const { values } = parseArgs({ options: { release: { type: "boolean" } } });
const binary = await executable(
  "regpick",
  "build",
  "--bin",
  "regpick",
  ...(values.release ? ["--release"] : []),
);
await installLocal(process.cwd(), binary);
