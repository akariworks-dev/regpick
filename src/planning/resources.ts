import { ProjectReader } from "@/adapters/fs/port.js";
import { Effect } from "effect";
import type { StateProposal } from "@/domain/models/state.js";
import {
  ownershipConflict,
  resourcePaths,
  checkResourceAccess,
  type ResourceAccess,
} from "@/engine/ownership.js";
import { indexResources, type ResourceIndex } from "@/domain/resources.js";
import { reconcileMembers } from "@/engine/members.js";
import { planDocuments, type DocumentAnswers } from "./documents.js";
import { resolveLocations } from "@/adapters/fs/targets.js";

// Both snapshots must agree on physical ownership, including symlink aliases.
type Locations = Pick<typeof ProjectReader.Service, "inspectPath"> & {
  known?: ReadonlyMap<string, string>;
};
export const checkOwnership = (cwd: string, resources: ResourceIndex, fs: Locations) =>
  Effect.gen(function* () {
    const locations = yield* resolveLocations(cwd, resourcePaths(resources), fs, fs.known);
    const error = ownershipConflict(resources, locations);
    if (error) return yield* error;
  });

// All consumer operations check the same index before reading declarations.
// Keep the original proposal for dependency selection, and the reconciled
// snapshot for the writer. Inspection passes the same state on both sides.
export const checkedResources = (
  cwd: string,
  proposal: StateProposal,
  access: ResourceAccess,
  fs: Locations,
) =>
  Effect.gen(function* () {
    const resources = indexResources(proposal);
    const error = checkResourceAccess(resources, access);
    if (error) return yield* error;
    yield* checkOwnership(cwd, resources, fs);
    return resources;
  });

export const prepareResources = (
  cwd: string,
  proposal: StateProposal,
  access: ResourceAccess,
  answers?: DocumentAnswers,
) =>
  Effect.gen(function* () {
    const resources = yield* checkedResources(cwd, proposal, access, yield* ProjectReader);
    return yield* reconcileResources(cwd, proposal, resources, answers);
  });

export const reconcileResources = (
  cwd: string,
  proposal: StateProposal,
  resources: ResourceIndex,
  answers?: DocumentAnswers,
) =>
  Effect.gen(function* () {
    const { ownership, documents } = yield* planDocuments(cwd, resources, answers);
    return { resources, documents, next: reconcileMembers(proposal.next, ownership) };
  });
