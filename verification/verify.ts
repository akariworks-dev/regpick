import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { verify, type Model } from "./check.js";
import { replayRecovery } from "./probes/recovery.js";

function transaction(): Model {
  const original = readFileSync(new URL("../src/domain/transaction.ts", import.meta.url), "utf8");
  function change(from: string, to: string) {
    assert.equal(original.split(from).length, 2, `Expected one occurrence of ${from}`);
    return original.replace(from, to);
  }
  return {
    name: "transaction",
    dependency: "/src/domain/transaction.ts",
    original,
    actions: ["begin(TRUE)", "begin(FALSE)", "advance", "crash", "recover"],
    minStates: 119,
    replay: replayRecovery,
    witnesses: [
      { phase: "done", published: true, installDependencies: false },
      { phase: "done", installed: true, warned: false },
      { phase: "done", installed: false, warned: true },
      { phase: "interrupted", replaced: true, secondReplaced: false, created: false },
      { phase: "interrupted", created: true, secondCreated: false, published: false },
      { phase: "interrupted", created: false, secondCreated: true, published: true },
      {
        phase: "interrupted",
        lastCompletedStep: "commit_files",
        published: true,
        replaced: false,
        secondReplaced: true,
        created: true,
      },
      { phase: "done", lastCompletedStep: "commit_files", published: false },
    ],
    controls: {
      consistentRecovery: change('"rollback_full"', '"rollback_files"'),
      committedBytesSurvive: change('"warn_deps_incomplete"', '"rollback_full"'),
      dependenciesAfterCommit: change('next: "commit_lockfile"', 'next: "reconcile_deps"'),
      incompleteInstallReported: change('"warn_deps_incomplete"', '"cleanup_journal"'),
    },
  };
}

// Pass only the finite outcomes of production calls to the in-memory compiler.
// No Effect runtime, host file paths or Node services enter the state graph.
function probe<T>(name: string, data: T) {
  return (mutate?: (copy: T) => void) => {
    const copy = structuredClone(data);
    mutate?.(copy);
    return `export const ${name} = ${JSON.stringify(copy)};`;
  };
}

async function writeSession(): Promise<Model> {
  const { session } = await import("./probes/session.js");
  const { replayApprovals } = await import("./probes/approval.js");
  const guards = probe("session", session);
  return {
    name: "write-session",
    dependency: "/verification/probes/session.ts",
    original: guards(),
    actions: [
      "leaveJournal",
      "reviseLockfile",
      "admit",
      "edit",
      "loseLock(TRUE)",
      "loseLock(FALSE)",
      "compete",
      "pause",
      "retry",
      "publish",
    ],
    minStates: 33,
    replay: replayApprovals,
    witnesses: [
      { stage: "published", lock: "original" },
      { stage: "blocked", pending: true, revised: false },
      { stage: "blocked", pending: false, revised: true },
      { stage: "blocked", lock: "original", pending: false, revised: false, edited: true },
      { stage: "blocked", lock: "lostMarker", edited: false },
      { stage: "blocked", lock: "vacant", edited: false },
      { stage: "blocked", lock: "replacement", contender: true, edited: false },
      { stage: "blocked", lock: "original", peerWrote: true },
    ],
    controls: {
      exclusiveSession: guards((s) => {
        s.contended = true;
      }),
      pendingStopsApproval: guards((s) => {
        s.pending = true;
      }),
      reviewedRevisionOnly: guards((s) => {
        s.revised = true;
      }),
      currentOwnerOnly: guards((s) => {
        s.replaced = true;
      }),
      approvedBytesOnly: guards((s) => {
        s.stale = true;
      }),
      peerWriteSurvives: guards((s) => {
        s.staleAfterPeer = true;
      }),
    },
  };
}

async function ownership(): Promise<Model> {
  const { ownership } = await import("./probes/ownership.js");
  const { replayReleases } = await import("./probes/release.js");
  const decisions = probe("ownership", ownership);
  return {
    name: "ownership",
    dependency: "/verification/probes/ownership.ts",
    original: decisions(),
    actions: [
      ...[
        "clean",
        "edited",
        "missing",
        "unknown",
        "unread",
        "unowned",
        "wrongOwner",
        "retained",
        "transfer",
        "duplicate",
        "unaffected",
      ].map((kind) => `removeFile("${kind}")`),
      ...["none", "first", "second", "alias"].map((key) => `updateFile("${key}")`),
      'share("css",TRUE)',
      'share("css",FALSE)',
      'share("json",TRUE)',
      'share("json",FALSE)',
      ...["clean", "edited", "formatted", "missing"].map((text) => `change("${text}")`),
      'resolve("local")',
      'resolve("registry")',
      "release",
    ],
    minStates: 134,
    replay: replayReleases,
    witnesses: [
      { resource: "file", fileEvidence: "clean" },
      { resource: "file", fileEvidence: "edited" },
      { before: "first", requested: "second", holder: "first", accepted: false },
      { before: "second", requested: "alias", holder: "second", accepted: false },
      { before: "second", requested: "second", holder: "second", accepted: true },
      { before: "none", released: "first", holder: "second", accepted: true },
      ...["css", "json"].flatMap((resource): Model["witnesses"] => [
        { resource, owners: 1, managed: true },
        { resource, owners: 2, choice: "local", local: "missing", managed: false },
        { resource, owners: 1, choice: "registry", local: "clean", managed: true },
        { resource, owners: 0, choice: "local", local: "clean", deleted: false },
        { resource, owners: 0, choice: "registry", local: "clean", deleted: true },
        { resource, owners: 0, deleted: true },
        { resource, owners: 0, projectOwned: true, local: "clean", deleted: false },
        { resource, owners: 0, projectOwned: false, local: "formatted", deleted: false },
      ]),
    ],
    controls: {
      verifiedFileOnly: decisions((o) => {
        o.file.edited = "delete";
      }),
      noImplicitTransfer: decisions((o) => {
        o.updates.first.second = true;
      }),
      validUpdateAccepted: decisions((o) => {
        o.updates.second.second = false;
      }),
      retainedMemberSurvives: decisions((o) => {
        o.css.managed.shared.clean.action = "delete";
      }),
      localMemberSurvives: decisions((o) => {
        o.json.unmanaged.last.clean.action = "delete";
      }),
      managementStaysReleased: decisions((o) => {
        o.css.managed.resolveOne.missing.local = true;
      }),
      registryChoiceManaged: decisions((o) => {
        o.json.unmanaged.resolveBoth.edited.registry = false;
      }),
      intactLastMemberRemoved: decisions((o) => {
        o.json.managed.last.clean.action = "preserve";
      }),
    },
  };
}

async function packagePlans(): Promise<Model> {
  const { packages, replayPackages } = await import("./probes/packages.js");
  const offers = probe("packages", packages);
  return {
    name: "packages",
    dependency: "/verification/probes/packages.ts",
    original: offers(),
    actions: [
      ...["empty", "one", "two", "three"].map((key) => `configure("${key}")`),
      ...["a", "b", "c"].flatMap((name) => [`add("${name}")`, `remove("${name}")`]),
    ],
    minStates: 50,
    replay: replayPackages,
    witnesses: [
      { manifest: "empty", a: true, b: true, c: false, requested: "c", outcome: "blocked" },
      { manifest: "empty", a: true, b: false, c: true, outcome: "dev", majors: "1" },
      { manifest: "empty", a: false, b: true, c: true, outcome: "runtime", majors: "3" },
      { manifest: "one", a: true, c: true, outcome: "keep" },
      { manifest: "two", a: true, b: true, outcome: "keep" },
      { manifest: "three", b: true, c: true, outcome: "keep" },
    ],
    controls: {
      jointCompatibility: offers((p) => {
        p.empty.abc.outcome = "runtime";
      }),
      effectiveDeclaration: offers((p) => {
        p.two.ab.outcome = "blocked";
      }),
      packageSection: offers((p) => {
        p.empty.ab.outcome = "dev";
      }),
      sharedRange: offers((p) => {
        p.empty.ac.majors = "13";
      }),
    },
  };
}

async function projectManifests(): Promise<Model> {
  const { manifests, replayManifests } = await import("./probes/manifest.js");
  const plans = probe("manifests", manifests);
  return {
    name: "manifest",
    dependency: "/verification/probes/manifest.ts",
    original: plans(),
    actions: [
      ...["empty", "one", "two"].flatMap((key) => [`start("${key}")`, `offer("${key}")`]),
      ...["create", "local", "registry", "update", "merge", "retained"].map(
        (kind) => `select("${kind}")`,
      ),
      'remove("alone")',
      'remove("together")',
    ],
    minStates: 57,
    replay: replayManifests,
    witnesses: [
      { before: "empty", incoming: "one", choice: "create", result: "accept" },
      { before: "one", incoming: "two", choice: "registry", result: "block" },
      { before: "two", incoming: "one", choice: "update", result: "accept" },
      { before: "one", incoming: "empty", choice: "update", result: "install" },
      { before: "empty", incoming: "two", choice: "merge", result: "install" },
      { before: "one", incoming: "empty", choice: "retained", result: "block" },
      { choice: "alone", result: "block" },
    ],
    controls: {
      createdManifest: plans((p) => {
        p.empty.one.create = "install";
      }),
      registryResolution: plans((p) => {
        p.one.two.registry = "accept";
      }),
      localResolution: plans((p) => {
        p.two.one.local = "accept";
      }),
      updatedManifest: plans((p) => {
        p.one.empty.update = "accept";
      }),
      mergedDeclarations: plans((p) => {
        p.two.one.merge = "accept";
      }),
      retainedRequirements: plans((p) => {
        p.one.two.retained = "accept";
      }),
      removalKeepsRequirements: plans((p) => {
        p.one.none.alone = "accept";
      }),
      jointRemovalAllowed: plans((p) => {
        p.one.none.together = "block";
      }),
    },
  };
}

async function packageManagers(): Promise<Model> {
  const { managers } = await import("./probes/managers.js");
  const plans = probe("managers", managers);
  return {
    name: "managers",
    dependency: "/verification/probes/managers.ts",
    original: plans(),
    actions: [
      ...["auto", "existing", "explicit", "offline", "satisfied"].map(
        (kind) => `configure("${kind}")`,
      ),
      ...["yarn", "pnpm", "bun", "binary", "team"].map((kind) => `offer("${kind}")`),
      ...["root", "nested", "skipped"].map((kind) => `select("${kind}")`),
    ],
    minStates: 106,
    witnesses: [
      { mode: "auto", marker: "pnpm", placement: "root", result: "pnpm" },
      { mode: "auto", marker: "yarn", placement: "skipped", result: "npm" },
      { mode: "explicit", marker: "binary", placement: "root", result: "pnpm" },
      { mode: "existing", marker: "team", placement: "root", result: "team" },
    ],
    controls: {
      plannedLockfile: plans((p) => {
        p.auto.yarn.root = "npm";
      }),
      otherFilesIgnored: plans((p) => {
        p.auto.bun.skipped = "bun";
      }),
      detectionOrder: plans((p) => {
        p.existing.team.root = "npm";
      }),
      explicitManager: plans((p) => {
        p.explicit.yarn.root = "yarn";
      }),
      offlineDefers: plans((p) => {
        p.offline.binary.root = "bun";
      }),
      declaredNeedsNoCommand: plans((p) => {
        p.satisfied.pnpm.root = "pnpm";
      }),
    },
  };
}

async function skippedPaths(): Promise<Model> {
  const { skipped, replaySkipped } = await import("./probes/skipped.js");
  const plans = probe("skipped", skipped);
  return {
    name: "skipped",
    dependency: "/verification/probes/skipped.ts",
    original: plans(),
    actions: [
      'withdraw("add")',
      'withdraw("update")',
      "erase",
      ...["update", "overwriteUpdate", "add", "overwriteAdd"].map((key) => `offer("${key}")`),
    ],
    minStates: 30,
    replay: replaySkipped,
    witnesses: [
      { gap: "add", missing: true, request: "add", proposal: "skip" },
      { gap: "direct", missing: false, request: "add", proposal: "ask" },
      { gap: "update", missing: false, request: "overwriteUpdate", proposal: "skip" },
      { gap: "update", missing: true, request: "overwriteAdd", proposal: "create" },
    ],
    controls: {
      rememberedExclusion: plans((p) => {
        p.update.excluded = false;
      }),
      updatesLeaveSkipped: plans((p) => {
        p.add.present.overwriteUpdate = "replace";
      }),
      addRequiresConsent: plans((p) => {
        p.direct.missing.add = "create";
      }),
      explicitAddResumes: plans((p) => {
        p.update.missing.overwriteAdd = "skip";
      }),
    },
  };
}

async function reviewChoices(): Promise<Model> {
  const { review, replayReview } = await import("./probes/review.js");
  const plans = probe("review", review);
  return {
    name: "review",
    dependency: "/verification/probes/review.ts",
    original: plans(),
    actions: [
      ...["add", "update", "installed"].map((kind) => `start("${kind}")`),
      'keepGroup("forward")',
      'keepGroup("reverse")',
      ...["left", "right"].flatMap((file) =>
        ["local", "registry", "skip"].map((choice) => `answer("${file}","${choice}")`),
      ),
    ],
    minStates: 52,
    replay: replayReview,
    witnesses: [
      { origin: "update", left: "local", right: "local", part: false },
      { origin: "installed", left: "local", right: "local", part: true },
      { origin: "add", left: "registry", right: "local", requested: true },
      { origin: "installed", left: "skip", right: "registry", card: false, shared: true },
      { origin: "update", group: "forward", shared: true, card: false },
      { origin: "installed", group: "reverse", shared: true, requested: false },
    ],
    controls: {
      activeGroupsResolve: plans((p) => {
        p.add.forward.shared = false;
      }),
      dependencyChoice: plans((p) => {
        p.update.neither.part = true;
      }),
      consumerChoice: plans((p) => {
        p.add.skip.card = true;
      }),
      onlyRequiredPackages: plans((p) => {
        p.update.neither.requested = true;
      }),
      sharedBranchSurvives: plans((p) => {
        p.installed.skip.shared = false;
      }),
    },
  };
}

async function portableBases(): Promise<Model> {
  const { portable, replayPortable } = await import("./probes/portable.js");
  const plans = probe("portable", portable);
  return {
    name: "portable",
    dependency: "/verification/probes/portable.ts",
    original: plans(),
    actions: [
      ...["local", "private", "portable", "unknown"].map((kind) => `start("${kind}")`),
      'damageBase("missing")',
      'damageBase("corrupt")',
      ...["ordinary", "convert", "same"].map((kind) => `offer("${kind}")`),
    ],
    minStates: 25,
    replay: replayPortable,
    witnesses: [
      { origin: "private", request: "convert", accepted: false },
      { origin: "local", request: "convert", accepted: true },
      { origin: "portable", damage: "missing", request: "ordinary", accepted: false },
      { origin: "portable", damage: "missing", request: "same", accepted: true },
      { origin: "portable", damage: "corrupt", request: "same", accepted: false },
      { origin: "unknown", request: "same", accepted: false },
    ],
    controls: {
      privateAndLocalAllowed: plans((p) => {
        p.local.convert = false;
      }),
      verifiedBaseUsable: plans((p) => {
        p.portable.ordinary = false;
      }),
      noIncompleteConversion: plans((p) => {
        p.private.convert = true;
      }),
      damagedBaseBlocks: plans((p) => {
        p.corrupt.ordinary = true;
      }),
      identicalOriginalReusable: plans((p) => {
        p.missing.same = false;
      }),
    },
  };
}

async function publicationChecks(): Promise<Model> {
  const { publication } = await import("./probes/publication.js");
  const outcomes = probe("publication", publication);
  return {
    name: "publication",
    dependency: "/verification/probes/publication.ts",
    original: outcomes(),
    actions: [
      ...["add", "update", "retained", "track"].map((kind) => `save("${kind}")`),
      'change("missing")',
      'change("corrupt")',
      "leaveJournal",
      "publish",
      "recover",
    ],
    minStates: 33,
    witnesses: [
      { operation: "add", edit: "intact", stage: "published" },
      { operation: "track", edit: "missing", stage: "stopped", restored: true },
      { operation: "track", edit: "journal", stage: "stopped", restored: true },
      { operation: "update", edit: "corrupt", stage: "pending" },
      { operation: "retained", edit: "missing", stage: "recovered", restored: true },
    ],
    controls: {
      intactPublishes: outcomes((p) => {
        p.track.intact.published = false;
      }),
      newOriginalRequired: outcomes((p) => {
        p.update.missing.published = true;
      }),
      retainedOriginalRequired: outcomes((p) => {
        p.retained.corrupt.published = true;
      }),
      trackingNeedsIdleProject: outcomes((p) => {
        p.track.journal.published = true;
      }),
      trackingNeedsOriginal: outcomes((p) => {
        p.track.missing.published = true;
      }),
      interruptedWritesRollBack: outcomes((p) => {
        p.add.corrupt.restored = false;
      }),
    },
  };
}

async function mergeLines(): Promise<Model> {
  const { merge, replayMerge } = await import("./probes/merge.js");
  const results = probe("merge", merge);
  return {
    name: "merge",
    dependency: "/verification/probes/merge.ts",
    original: results(),
    actions: [
      ...["early", "late", "retained", "removed", "unique"].map((kind) => `revise("${kind}")`),
      ...["header", "middle", "footer"].map((line) => `edit("${line}")`),
      'combine("local")',
      'combine("registry")',
    ],
    minStates: 54,
    replay: replayMerge,
    witnesses: [
      { history: "early", editor: "local", target: "middle", result: "overlap" },
      { history: "removed", editor: "registry", target: "middle", result: "overlap" },
      { history: "retained", editor: "local", target: "footer", result: "footer" },
      { history: "unique", editor: "registry", target: "middle", result: "third" },
    ],
    controls: {
      independentLinesMerge: results((m) => {
        m.shift.registry.header = "overlap";
      }),
      uniqueShiftMerges: results((m) => {
        m.unique.local.middle = "overlap";
      }),
      noRelocation: results((m) => {
        m.shift.local.middle = "first";
      }),
      noResurrection: results((m) => {
        m.loss.registry.middle = "third";
      }),
    },
  };
}

async function reviewRoster(): Promise<Model> {
  const { roster } = await import("./probes/roster.js");
  const results = probe("roster", roster);
  return {
    name: "roster",
    dependency: "/verification/probes/roster.ts",
    original: results(),
    actions: [
      ...Object.keys(roster).map((mode) => `list("${mode}")`),
      ...Object.keys(roster.independent).map((report) => `supply("${report}")`),
      "checkRoster",
    ],
    minStates: 49,
    witnesses: [
      { source: "independent", report: "current", result: "current" },
      { source: "relative", result: "invalid" },
      { source: "linked", result: "invalid" },
      { source: "configured", result: "invalid" },
      { source: "during", report: "failed", result: "blocked" },
      { source: "during", report: "missing", result: "incomplete" },
      { source: "independent", report: "doctor", result: "incomplete" },
      { source: "independent", report: "failed", result: "blocked" },
    ],
    controls: {
      independentJobs: results((r) => {
        r.independent.current = "invalid";
      }),
      distinctPaths: results((r) => {
        r.relative.current = "current";
      }),
      distinctFiles: results((r) => {
        r.linked.current = "current";
      }),
      distinctCheckouts: results((r) => {
        r.configured.current = "accepted";
      }),
      unambiguousInputs: results((r) => {
        r.roster.current = "current";
      }),
      missingOrWrong: results((r) => {
        r.independent.wrong = "current";
      }),
      failedBlocks: results((r) => {
        r.independent.failed = "current";
      }),
      beforeCheckout: results((r) => {
        r.during.failed = "current";
      }),
      unambiguousResult: results((r) => {
        r.independent.doctor = "current";
      }),
    },
  };
}

async function localReadiness(): Promise<Model> {
  const { readiness } = await import("./probes/readiness.js");
  const results = probe("readiness", readiness);
  return {
    name: "readiness",
    dependency: "/verification/probes/readiness.ts",
    original: results(),
    actions: [
      ...Object.keys(readiness).map((plan) => `preview("${plan}")`),
      ...Object.keys(readiness.current).map((doctor) => `inspect("${doctor}")`),
      "collect",
    ],
    minStates: 158,
    witnesses: [
      { plan: "none", health: "same" },
      { plan: "upgrade", health: "none" },
      { plan: "current", health: "same", decision: "current" },
      { plan: "introduce", health: "subset", decision: "ready" },
      { plan: "merge", health: "edited", decision: "ready" },
      { plan: "merge", health: "same", decision: "incomplete" },
      { plan: "upgrade", health: "version", decision: "incomplete" },
      { plan: "conflict", health: "missing", decision: "blocked" },
    ],
    controls: {
      explicitFailure: results((r) => {
        r.conflict.missing = "incomplete";
      }),
      compatibleResults: results((r) => {
        r.introduce.subset = "incomplete";
      }),
      sameComponent: results((r) => {
        r.current.source = "current";
      }),
      installedVersion: results((r) => {
        r.upgrade.version = "ready";
      }),
      distinctOwners: results((r) => {
        r.upgrade.path = "ready";
      }),
      inspectionRequired: results((r) => {
        r.introduce.missing = "ready";
      }),
      compilerEvidence: results((r) => {
        r.diagnostics.same = "current";
      }),
      mergeEvidence: results((r) => {
        r.overlap.same = "ready";
      }),
      localEditRequired: results((r) => {
        r.merge.same = "ready";
      }),
    },
  };
}

async function targetLayout(): Promise<Model> {
  const { layout } = await import("./probes/layout.js");
  const results = probe("layout", layout);
  return {
    name: "layout",
    dependency: "/verification/probes/layout.ts",
    original: results(),
    actions: [
      'install("parent")',
      'install("child")',
      "unlink",
      "removeOwner",
      ...Object.keys(layout.parent)
        .filter((op) => op !== "release")
        .map((op) => `request("${op}")`),
      "review",
    ],
    minStates: 41,
    witnesses: [
      { position: "parent", operation: "add", result: "rejected" },
      { position: "child", operation: "update", result: "rejected" },
      { position: "parent", operation: "track", result: "rejected" },
      { position: "child", operation: "joint", result: "rejected" },
      { position: "child", operation: "document", result: "rejected" },
      { position: "child", operation: "move", result: "ready" },
      { operation: "add", released: true, result: "ready" },
    ],
    controls: {
      retainedFile: results((r) => {
        r.child.update = "ready";
      }),
      physicalAlias: results((r) => {
        r.parent.alias = "ready";
      }),
      bothSources: results((r) => {
        r.parent.joint = "ready";
      }),
      sharedDocument: results((r) => {
        r.child.document = "ready";
      }),
      noTrackingCollision: results((r) => {
        r.parent.track = "ready";
      }),
      separatePaths: results((r) => {
        r.child.neighbor = "rejected";
      }),
      detachedPath: results((r) => {
        r.parent.release = "rejected";
      }),
    },
  };
}

async function legacyRecovery(): Promise<Model> {
  const { legacy } = await import("./probes/legacy-recovery.js");
  const results = probe("legacy", legacy);
  return {
    name: "legacy-recovery",
    dependency: "/verification/probes/legacy-recovery.ts",
    original: results(),
    actions: [
      ...["single", "both", "dependent"].map((kind) => `record("${kind}")`),
      ...["file", "directory", "absent"].map((kind) => `replace("${kind}")`),
      "inspect",
      "preview",
      "restore",
      "apply",
    ],
    minStates: 43,
    witnesses: [
      { claims: "single", layout: "file", action: "keep_unsafe", receipt: "applied" },
      { claims: "both", layout: "file", reason: "parent_file", detached: true },
      { claims: "both", layout: "directory", reason: "directory", health: "ok" },
      { claims: "both", layout: "absent", reason: "tracked_parent", health: "issues_found" },
      { claims: "dependent", layout: "file", action: "dependent" },
      { claims: "single", layout: "file", restored: true, receipt: "stale" },
    ],
    controls: {
      diagnosis: results((r) => {
        r.file.both.stable.reason = "none";
      }),
      previewOnly: results((r) => {
        r.directory.single.stable.readOnly = false;
      }),
      safeAction: results((r) => {
        r.file.single.stable.action = "delete";
      }),
      requiredOwner: results((r) => {
        r.file.dependent.stable.action = "keep_unsafe";
      }),
      releaseSelected: results((r) => {
        r.file.both.stable.detached = false;
      }),
      keepLocal: results((r) => {
        r.directory.both.stable.preserved = false;
      }),
      restoredTarget: results((r) => {
        r.file.single.restored.receipt = "applied";
      }),
      remainingIssues: results((r) => {
        r.absent.both.stable.health = "ok";
      }),
    },
  };
}

async function aliasRetarget(): Promise<Model> {
  const { aliases } = await import("./probes/alias-retarget.js");
  const results = probe("aliases", aliases);
  return {
    name: "alias-retarget",
    dependency: "/verification/probes/alias-retarget.ts",
    original: results(),
    actions: [
      'approve("create")',
      'approve("replace")',
      "advance",
      "redirect",
      "finish",
      "recover",
    ],
    minStates: 33,
    witnesses: [
      { operation: "create", point: "stable", outcome: "applied" },
      { operation: "replace", point: "review", outcome: "stale" },
      { operation: "create", point: "first", stage: "recovered", wrote: false },
      { operation: "replace", point: "sync", stage: "recovered", wrote: false },
      { operation: "replace", point: "published", stage: "recovered", wrote: true },
    ],
    controls: {
      stableWrite: results((r) => {
        r.create.stable.wrote = false;
      }),
      reviewBound: results((r) => {
        r.replace.review.outcome = "applied";
      }),
      beforeWrite: results((r) => {
        r.create.first.wrote = true;
      }),
      beforePublish: results((r) => {
        r.replace.sync.wrote = true;
      }),
      noRedirectedWrite: results((r) => {
        r.create.published.peerSafe = false;
      }),
      noCommit: results((r) => {
        r.replace.published.committed = true;
      }),
      interruptedWrite: results((r) => {
        r.create.sync.pending = false;
      }),
      physicalRollback: results((r) => {
        r.replace.published.restored = false;
      }),
    },
  };
}

async function planDrift(): Promise<Model> {
  const { drift } = await import("./probes/plan-drift.js");
  const results = probe("drift", drift);
  return {
    name: "plan-drift",
    dependency: "/verification/probes/plan-drift.ts",
    original: results(),
    actions: [
      ...Object.keys(drift).map((kind) => `approve("${kind}")`),
      ...Object.keys(drift.add).map((input) => `edit("${input}")`),
      "restore",
      "apply",
    ],
    minStates: 101,
    witnesses: [
      { operation: "add", input: "config", phase: "edited", receipt: "stale" },
      { operation: "update", input: "target", phase: "edited", receipt: "stale" },
      { operation: "track", input: "lock", phase: "restored", receipt: "applied" },
      { operation: "remove", input: "source", phase: "edited", receipt: "applied" },
    ],
    controls: {
      fileEvidence: results((r) => {
        r.remove.target.edited.status = "error";
      }),
      registryEvidence: results((r) => {
        r.track.source.edited.status = "error";
      }),
      projectEvidence: results((r) => {
        r.add.config.edited.status = "error";
      }),
      independentRemoval: results((r) => {
        r.remove.manifest.edited.status = "error";
      }),
      unrelatedEdit: results((r) => {
        r.update.unrelated.edited.status = "error";
      }),
      exactRestore: results((r) => {
        r.track.source.restored.status = "error";
      }),
      staleIsReadOnly: results((r) => {
        r.update.lock.edited.untouched = false;
      }),
      approvedBytes: results((r) => {
        r.add.target.restored.matches = false;
      }),
    },
  };
}

async function concurrentWriters(): Promise<Model> {
  const { writers } = await import("./probes/concurrent-writers.js");
  const results = probe("writers", writers);
  return {
    name: "concurrent-writers",
    dependency: "/verification/probes/concurrent-writers.ts",
    original: results(),
    actions: [
      'start("direct")',
      'start("alias")',
      'reach("file")',
      'reach("lock")',
      'reach("committed")',
      "compete",
      'close("finish")',
      'close("crash")',
      "retryPlan",
      "recover",
      "replay",
    ],
    minStates: 57,
    witnesses: [
      { name: "alias", point: "lock", phase: "contested", refused: true },
      { name: "direct", point: "file", exit: "finish", retry: "stale" },
      {
        name: "direct",
        point: "lock",
        exit: "crash",
        phase: "pending",
        retry: "recovery_required",
      },
      { name: "alias", point: "lock", exit: "crash", final: "applied" },
      { name: "alias", point: "committed", exit: "crash", final: "stale" },
    ],
    controls: {
      liveExclusion: results((r) => {
        r.alias.lock.finish.refused = false;
      }),
      activeFilesIntact: results((r) => {
        r.direct.file.crash.preserved = false;
      }),
      afterCommit: results((r) => {
        r.direct.committed.finish.retry = "applied";
      }),
      explicitRecovery: results((r) => {
        r.alias.lock.crash.retry = "applied";
      }),
      retryReadOnly: results((r) => {
        r.alias.file.crash.retrySafe = false;
      }),
      durableState: results((r) => {
        r.direct.lock.crash.stable = false;
      }),
      replayAfterRollback: results((r) => {
        r.direct.file.crash.final = "stale";
      }),
      staleAfterCommit: results((r) => {
        r.alias.committed.crash.final = "applied";
      }),
      singleOwner: results((r) => {
        r.alias.lock.finish.single = false;
      }),
    },
  };
}

async function recoveryInterleaving(): Promise<Model> {
  const { edits } = await import("./probes/recovery-interleaving.js");
  const results = probe("edits", edits);
  return {
    name: "recovery-interleaving",
    dependency: "/verification/probes/recovery-interleaving.ts",
    original: results(),
    actions: [
      'interrupt("replace")',
      'interrupt("create")',
      'interrupt("delete")',
      "restoreFile",
      "edit",
      "check",
      "retry",
      "setAsideAndRetry",
    ],
    minStates: 43,
    witnesses: [
      { operation: "replace", point: "before", phase: "blocked", restored: false },
      { operation: "delete", point: "between", phase: "retried", restored: true },
      { operation: "create", point: "between", phase: "done", clean: true },
      { operation: "create", point: "after", phase: "done", saved: true },
      { operation: "replace", point: "stable", phase: "done", retained: false },
    ],
    controls: {
      stopOnEdit: results((r) => {
        r.replace.before.completed = true;
      }),
      journalRetained: results((r) => {
        r.delete.between.retained = false;
      }),
      preserveEdit: results((r) => {
        r.create.after.saved = false;
      }),
      wholePreflight: results((r) => {
        r.create.before.restored = true;
      }),
      restoredPrefix: results((r) => {
        r.replace.between.restored = false;
      }),
      safeRetry: results((r) => {
        r.delete.between.repeatSafe = false;
      }),
      finishUncontested: results((r) => {
        r.delete.stable.completed = false;
      }),
      finalContents: results((r) => {
        r.create.between.clean = false;
      }),
    },
  };
}

async function dependencyClosure(): Promise<Model> {
  const { closure } = await import("./probes/dependency-closure.js");
  const results = probe("closure", closure);
  return {
    name: "dependency-closure",
    dependency: "/verification/probes/dependency-closure.ts",
    original: results(),
    actions: [
      ...Object.keys(closure).map((graph) => `install("${graph}")`),
      ...Object.keys(closure.healthy).map((choice) => `review("${choice}")`),
      "finish",
    ],
    minStates: 55,
    witnesses: [
      { graph: "cycle", selection: "exclude", outcome: "cycle", untouched: true },
      { graph: "foreign", selection: "exclude", outcome: "missing" },
      { graph: "ambiguous", selection: "skip", outcome: "applied", keptRoot: true },
      { graph: "missing", selection: "refresh", outcome: "applied", dependency: true },
      { graph: "unknown", selection: "local", outcome: "applied", root: true },
    ],
    controls: {
      readOnlyReview: results((r) => {
        r.cycle.local.reviewed = false;
      }),
      mixedCycle: results((r) => {
        r.cycle.exclude.outcome = "unknown";
      }),
      sameRegistry: results((r) => {
        r.foreign.exclude.outcome = "unknown";
      }),
      knownEdges: results((r) => {
        r.unknown.exclude.outcome = "missing";
      }),
      uniqueSource: results((r) => {
        r.ambiguous.exclude.outcome = "missing";
      }),
      rejectedBatch: results((r) => {
        r.missing.exclude.untouched = false;
      }),
      independentRoot: results((r) => {
        r.cycle.skip.independent = false;
      }),
      skipConsumers: results((r) => {
        r.unknown.skip.keptRoot = false;
      }),
      retainedVersion: results((r) => {
        r.healthy.exclude.keptDependency = false;
      }),
      newEdges: results((r) => {
        r.ambiguous.local.dependency = false;
      }),
      preserveLeaf: results((r) => {
        r.foreign.refresh.preserved = false;
      }),
    },
  };
}

async function directoryImports(): Promise<Model> {
  const { imports } = await import("./probes/imports.js");
  const results = probe("imports", imports);
  return {
    name: "imports",
    dependency: "/verification/probes/imports.ts",
    original: results(),
    actions: [
      ...Object.keys(imports).map((name) => `refer("${name}")`),
      'supply("catalog")',
      'supply("project")',
      'supply("neighbor")',
      "declareDependency",
      "validate",
      "preview",
    ],
    minStates: 161,
    witnesses: [
      { reference: "current", provider: "missing", validation: "missing", plan: "error" },
      { reference: "short", provider: "declared", validation: "ok", plan: "ready" },
      { reference: "parent", provider: "catalog", validation: "hint", plan: "error" },
      { reference: "root", provider: "project", validation: "missing", plan: "ready" },
      { reference: "trailing", provider: "neighbor", validation: "missing", plan: "error" },
    ],
    controls: {
      selfContained: results((r) => {
        r.current.project.catalog = "ok";
      }),
      nameProvider: results((r) => {
        r.parent.catalog.catalog = "missing";
      }),
      plannedIndex: results((r) => {
        r.nested.declared.catalog = "missing";
      }),
      missingIndex: results((r) => {
        r.root.missing.plan = "ready";
      }),
      localIndex: results((r) => {
        r.repeated.project.plan = "error";
      }),
      requiredIndex: results((r) => {
        r.short.declared.plan = "error";
      }),
      directoryOnly: results((r) => {
        r.trailing.neighbor.plan = "ready";
      }),
    },
  };
}

async function typescriptOverlay(): Promise<Model> {
  const { overlay } = await import("./probes/overlay.js");
  const results = probe("overlay", overlay);
  return {
    name: "overlay",
    dependency: "/verification/probes/overlay.ts",
    original: results(),
    actions: [
      ...Object.keys(overlay).flatMap((name) => [`writeVia("${name}")`, `readVia("${name}")`]),
      'propose("break")',
      'propose("repair")',
      'propose("create")',
      'propose("root")',
      "typecheck",
      "planTogether",
      "install",
    ],
    minStates: 232,
    witnesses: [
      { destination: "linked", consumer: "real", change: "root", actual: "failed", codes: "2322" },
      { destination: "real", consumer: "other", change: "root", actual: "passed" },
      { destination: "real", consumer: "linked", change: "break", actual: "failed", codes: "2322" },
      { destination: "other", consumer: "real", change: "repair", actual: "passed" },
      {
        destination: "linked",
        consumer: "other",
        change: "create",
        actual: "passed",
        joint: "ready",
      },
    ],
    controls: {
      detectBreak: results((r) => {
        r.real.linked.break.preview = "passed";
      }),
      configuredRoot: results((r) => {
        r.other.real.root.preview = "passed";
      }),
      seeRepair: results((r) => {
        r.other.real.repair.preview = "failed";
      }),
      newDirectories: results((r) => {
        r.linked.other.create.preview = "failed";
      }),
      diagnosticCodes: results((r) => {
        r.linked.real.break.codes = "2307";
      }),
      plannedProvider: results((r) => {
        r.real.other.create.joint = "error";
      }),
    },
  };
}

async function programCoverage(): Promise<Model> {
  const { coverage } = await import("./probes/program-coverage.js");
  const results = probe("coverage", coverage);
  return {
    name: "program-coverage",
    dependency: "/verification/probes/program-coverage.ts",
    original: results(),
    actions: [
      ...Object.keys(coverage).map((s) => 'configure("' + s + '")'),
      ...Object.keys(coverage.files).map((s) => 'reach("' + s + '")'),
      'declare("valid")',
      'declare("invalid")',
      "preview",
      "inspectReview",
      "compileCopy",
    ],
    minStates: 203,
    witnesses: [
      {
        selection: "files",
        route: "omitted",
        change: "valid",
        membership: "omitted",
        status: "incomplete",
        actualCodes: "2304",
        token: "none",
        review: "not_checked",
      },
      {
        selection: "include",
        route: "listed",
        change: "valid",
        membership: "included",
        status: "passed",
        token: "same",
        review: "ready",
      },
      {
        selection: "exclude",
        route: "import",
        change: "invalid",
        membership: "included",
        status: "failed",
        previewCodes: "2322",
        token: "none",
        review: "failed",
      },
      {
        selection: "inherited",
        route: "reference",
        change: "valid",
        membership: "included",
        status: "passed",
        token: "same",
      },
    ],
    controls: {
      outsideIncomplete: results((r) => {
        r.files.omitted.valid.status = "passed";
      }),
      coveredPass: results((r) => {
        r.include.listed.valid.status = "incomplete";
      }),
      coveredFailure: results((r) => {
        r.exclude.import.invalid.status = "passed";
      }),
      coveredCodes: results((r) => {
        r.inherited.reference.invalid.previewCodes = "2304";
      }),
      noUncheckedApproval: results((r) => {
        r.exclude.omitted.valid.token = "same";
      }),
      sameCheckedPlan: results((r) => {
        r.files.import.valid.token = "different";
      }),
      correctReview: results((r) => {
        r.include.omitted.invalid.review = "ready";
      }),
    },
  };
}

async function schemaEvolution(): Promise<Model> {
  const { reports } = await import("./probes/schema-evolution.js");
  const results = probe("reports", reports);
  return {
    name: "schema-evolution",
    dependency: "/verification/probes/schema-evolution.ts",
    original: results(),
    actions: [
      ...Object.keys(reports.updates).map((key) => 'readUpdate("' + key + '")'),
      ...Object.keys(reports.doctors).map((key) => 'readDoctor("' + key + '")'),
      "review",
    ],
    minStates: 221,
    witnesses: [
      { update: "original", doctor: "original", accepted: true },
      { update: "changed", doctor: "changed", outcome: "ready", health: "issues_found" },
      { update: "failure", doctor: "future", outcome: "failed", health: "not_checked" },
      { update: "duplicate", doctor: "failure", health: "failed" },
      {
        update: "inconsistent",
        doctor: "inconsistent",
        outcome: "not_checked",
        health: "not_checked",
      },
    ],
    controls: {
      losslessRead: results((r) => {
        r.doctors.changed.retained = false;
      }),
      futureVersion: results((r) => {
        r.updates.future.status = "parsed";
      }),
      closedContract: results((r) => {
        r.doctors.extra.status = "parsed";
      }),
      unambiguousText: results((r) => {
        r.updates.duplicate.status = "parsed";
      }),
      onlyCurrentPasses: results((r) => {
        r.pairs.original.changed.ok = true;
      }),
      changedEvidence: results((r) => {
        r.pairs.changed.original.outcome = "current";
      }),
      failedCommand: results((r) => {
        r.pairs.failure.failure.health = "ok";
      }),
      unverifiableEvidence: results((r) => {
        r.pairs.inconsistent.original.outcome = "current";
      }),
    },
  };
}

const models = new Map<string, () => Model | Promise<Model>>([
  ["transaction", transaction],
  ["write-session", writeSession],
  ["ownership", ownership],
  ["packages", packagePlans],
  ["manifest", projectManifests],
  ["managers", packageManagers],
  ["skipped", skippedPaths],
  ["review", reviewChoices],
  ["portable", portableBases],
  ["publication", publicationChecks],
  ["merge", mergeLines],
  ["roster", reviewRoster],
  ["readiness", localReadiness],
  ["layout", targetLayout],
  ["legacy-recovery", legacyRecovery],
  ["alias-retarget", aliasRetarget],
  ["plan-drift", planDrift],
  ["concurrent-writers", concurrentWriters],
  ["recovery-interleaving", recoveryInterleaving],
  ["dependency-closure", dependencyClosure],
  ["imports", directoryImports],
  ["overlay", typescriptOverlay],
  ["program-coverage", programCoverage],
  ["schema-evolution", schemaEvolution],
]);
const names = process.argv.slice(2);
for (const name of names.length ? names : models.keys()) {
  const build = models.get(name);
  assert(build, `Unknown model ${name}. Choose from ${[...models.keys()].join(", ")}`);
  console.log(`Checking ${name}...`);
  await verify(await build());
}
