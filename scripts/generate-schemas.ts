// The config and registry schemas are maintained as declarative JSON.
// Their conformance tests exercise the Rust loader and validator directly.
import { writeFile } from "node:fs/promises";
import { createResultJsonSchema, createResultTypes } from "../src/contract/resultSchema.js";

await writeFile(
  new URL("../regpick.result.schema.json", import.meta.url),
  JSON.stringify(createResultJsonSchema(), null, 2) + "\n",
);
await writeFile(
  new URL("../src/sdk/results.generated.ts", import.meta.url),
  await createResultTypes(),
);
