import { executable } from "../verification/drivers.ts";
import { installLocal } from "./distribution.mjs";

// Exercise exactly the installed resolver in development. npm ci recreates
// node_modules, so build a fresh platform dependency on every local build.
const binary = await executable("regpick", "build", "--bin", "regpick");
await installLocal(process.cwd(), binary);
