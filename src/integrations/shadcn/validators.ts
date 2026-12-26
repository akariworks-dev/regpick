import { Ajv } from "ajv";
import registry from "./schema/registry.json" with { type: "json" };
import item from "./schema/registry-item.json" with { type: "json" };

// Vendored from shadcn-ui/ui at a3ba5d44947e53034ac124f728e20b3b5b20e53f.
// Only these two schemas are compiled. Documents cannot supply code or URLs.
const $schema = "http://json-schema.org/draft-07/schema#";
export const ajv = new Ajv({
  strict: true,
  strictRequired: false,
  allErrors: true,
  ownProperties: true,
  code: { source: true, esm: true },
})
  .addSchema(
    { ...item, $schema, $id: "https://ui.shadcn.com/schema/registry-item.json" },
    "itemSchema",
  )
  .addSchema({ ...registry, $schema }, "registrySchema");

// Source runs use Ajv directly. The build emits the same two validators as ESM.
export const itemSchema = ajv.getSchema("itemSchema")!;
export const registrySchema = ajv.getSchema("registrySchema")!;
