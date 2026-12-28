import type { RegpickClient, RegpickOptions } from "@/sdk/client.js";
import type { Project } from "@/sdk/project.js";
import { client, projectReader, type Backend } from "./frontend.js";

const backend: Backend = {
  query: () => import("./query.js"),
  api: () => import("./api.js"),
};

/** Create an isolated project reader. Loading a config never starts the CLI. */
export function createRegpick(options: RegpickOptions = {}): RegpickClient {
  return client(backend, options);
}

/** The project API has no writer. Snapshot caller-owned inputs before lazy loading. */
export function openProject(options: RegpickOptions = {}): Project {
  return projectReader(backend, options);
}
