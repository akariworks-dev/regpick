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
export const checkOwnership = (
  cwd: string,
  resources: ResourceIndex,
  fs: Locations,
  access: ResourceAccess,
) =>
  Effect.gen(function* () {
    const reader =
      typeof access === "string"
        ? { inspectPath: (file: string) => fs.inspectPath(file, "recorded") }
        : fs;
    const locations = yield* resolveLocations(cwd, resourcePaths(resources), reader, fs.known);
    // Inspection can describe an old layout. Every proposed layout, including
    // the one left after removal, must still satisfy the directory rule.
    const conflicts = new Map<string, string>();
    const error = ownershipConflict(
      resources,
      locations,
      access === "inspect" ? conflicts : undefined,
    );
    if (error) return yield* error;
    return conflicts;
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
    const conflicts = yield* checkOwnership(cwd, resources, fs, access);
    return { resources, conflicts };
  });

export const prepareResources = (
  cwd: string,
  proposal: StateProposal,
  access: ResourceAccess,
  answers?: DocumentAnswers,
) =>
  Effect.gen(function* () {
    const { resources, conflicts } = yield* checkedResources(
      cwd,
      proposal,
      access,
      yield* ProjectReader,
    );
    return { ...(yield* reconcileResources(cwd, proposal, resources, answers)), conflicts };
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
