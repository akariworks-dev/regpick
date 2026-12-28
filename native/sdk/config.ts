import type { RegpickClient, RegpickOptions } from "../../src/sdk/client.js";
import { client } from "../../src/interfaces/project/frontend.js";
export { defineConfig } from "../../src/config.js";

const backend = {
  query: () => import("./read.js"),
  api: () => import("./read.js"),
};

export function createRegpick(options: RegpickOptions = {}): RegpickClient {
  return client(backend, options);
}
