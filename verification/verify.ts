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
    minStates: 93,
    replay: replayRecovery,
    witnesses: [
      { phase: "done", published: true, installDependencies: false },
      { phase: "done", installed: true, warned: false },
      { phase: "done", installed: false, warned: true },
      { phase: "interrupted", replaced: true, secondReplaced: false, created: false },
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

const models = new Map<string, () => Model | Promise<Model>>([
  ["transaction", transaction],
  ["write-session", writeSession],
  ["ownership", ownership],
  ["packages", packagePlans],
]);
const names = process.argv.slice(2);
for (const name of names.length ? names : models.keys()) {
  const build = models.get(name);
  assert(build, `Unknown model ${name}. Choose from ${[...models.keys()].join(", ")}`);
  console.log(`Checking ${name}...`);
  await verify(await build());
}
