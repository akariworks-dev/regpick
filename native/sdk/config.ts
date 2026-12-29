import type { RegpickClient, RegpickOptions } from "../../src/sdk/client.js";
import type { Project } from "../../src/sdk/project.js";
import { client, projectReader } from "../../src/interfaces/project/frontend.js";
export { defineConfig, getMergeLimit } from "../../src/config.js";

const backend = {
  query: () => import("./read.js"),
  api: () => import("./read.js"),
};

export function createRegpick(options: RegpickOptions = {}): RegpickClient {
  return client(backend, options);
}

export function openProject(options: RegpickOptions = {}): Project {
  return projectReader(backend, options);
}
