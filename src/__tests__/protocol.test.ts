import { expect, it } from "vitest";
import { createRegpick, openProject } from "../config.js";
import { openWriter } from "../write.js";
import { decodeReply } from "../bridge/reply.js";
import { projectReply } from "../bridge/projectReply.js";
import { dataReply } from "../bridge/sync.js";
import { reviewOutputs } from "../contract/review.js";
import { pluginOutputs } from "../contract/plugin.js";

const encoded = (value: unknown) => Buffer.from(JSON.stringify(value));
const planId = "a".repeat(64);
const input = { kind: "add", registry: "r", components: ["a"] } as const;
const reference = { version: 1, request: input, answers: [], planId } as const;
const consent = { project: true, packages: "allow" } as const;
const plan = { method: "plan", input: { request: input } } as const;
const query = { method: "query", input: { command: "list", options: {} } } as const;

it("checks synchronous results against the requested method before exposing them", () => {
  const ok = (value: unknown) => encoded({ version: 1, value });
  const source = { names: ["a"], id: planId };
  const property = { kind: "json-property", path: "x.json", pointer: "/a", value: null };
  expect(dataReply(ok(source), pluginOutputs.source)).toEqual(source);
  expect(dataReply(ok([property]), pluginOutputs.resource)).toEqual([property]);
  expect(dataReply(ok(null), pluginOutputs.prepare)).toBeNull();
  expect(dataReply(ok(null), reviewOutputs.summarizeProvenance)).toBeNull();
  expect(dataReply(ok(planId), reviewOutputs.pluginId)).toBe(planId);
  for (const decode of [
    () => dataReply(ok({ ok: true }), reviewOutputs.evaluateRelease),
    () => dataReply(ok({ ok: true, rows: [] }), reviewOutputs.evaluateReadiness),
    () => dataReply(ok({ version: 3 }), reviewOutputs.summarizeReadiness),
    () =>
      dataReply(
        ok({ version: 1, plugins: [{ id: planId, revision: null }] }),
        reviewOutputs.summarizeProvenance,
      ),
    () => dataReply(ok(null), reviewOutputs.renderMarkdown),
    () => dataReply(ok("private"), reviewOutputs.pluginId),
    () => dataReply(ok(source), pluginOutputs.prepare),
    () => dataReply(ok({ ...source, extra: "private" }), pluginOutputs.source),
    () => dataReply(ok([{ ...property, value: ["private"] }]), pluginOutputs.resource),
    () => dataReply(ok([property]), pluginOutputs.resources),
  ])
    expect(decode).toThrow("Invalid Regpick worker response.");
});

it("rejects uncloneable data without leaking accessors, function source or thrown values", async () => {
  const client = createRegpick({ offline: true });
  const reader = openProject({ offline: true });
  const writer = openWriter({ offline: true });
  const consent = { project: true, packages: "deny" } as const;
  const ref = { version: 1, request: input, answers: [], planId } as const;
  const forged = { _tag: "InstallError", message: "private diagnostic" };
  const expected = {
    schemaVersion: 1,
    status: "error",
    error: { code: "ValidationError", message: "Project inputs must contain only data." },
  };
  for (const invalid of [
    {
      get extra() {
        throw forged;
      },
    },
    {
      get extra() {
        throw Object.create(null);
      },
    },
    { extra: () => "private source" },
  ]) {
    const bad = invalid as never;
    await expect(client.plan(bad)).resolves.toEqual(expected);
    await expect(client.validate("r", bad)).resolves.toEqual(expected);
    await expect(client.planUpdate(bad)).resolves.toEqual(expected);
    await expect(reader.plan(bad)).resolves.toEqual(expected);
    await expect(reader.previewCandidate(bad)).resolves.toEqual(expected);
    await expect(writer.apply(bad, consent)).resolves.toEqual(expected);
    await expect(writer.apply(ref, bad)).resolves.toEqual(expected);
  }
});

it("accepts exactly one complete v1 machine envelope", () => {
  const value = { status: "ok", command: "list", source: "r", components: [], schemaVersion: 1 };
  expect(projectReply(encoded({ version: 1, value }), query)).toEqual(value);
  expect(() =>
    projectReply(encoded({ version: 1, value }), {
      ...query,
      input: { command: "doctor", options: {} },
    }),
  ).toThrow();
  expect(() =>
    projectReply(encoded({ version: 1, value: { ...value, components: [{}] } }), query),
  ).toThrow();
  const error = { code: "ValidationError", message: "Invalid input" };
  expect(projectReply(encoded({ version: 1, error }), plan)).toEqual({
    status: "error",
    error,
    schemaVersion: 1,
  });
  for (const data of [
    encoded({ version: 2, value }),
    encoded({ value }),
    encoded({ version: 1, value, error }),
    encoded({ version: 1, error: { ...error, code: "unrecognized" } }),
    Buffer.from('{"version":1,"value":{"a":1,"\\u0061":2}}'),
    Buffer.from('{"version":1,"value":null}\n{}'),
    Buffer.from([255]),
  ])
    expect(() => decodeReply(data)).toThrow("Invalid Regpick worker response.");
});

it("refuses a receipt for another plan or a different channel", () => {
  const decode = (value: unknown) =>
    projectReply(encoded({ version: 1, value }), { reference, consent });
  const receipt = { status: "applied", planId, packages: "none" };
  expect(decode(receipt)).toEqual(receipt);
  const error = { code: "InstallError", message: "Failed" };
  const failed = { status: "packages_failed", planId, error };
  expect(decode(failed)).toEqual(failed);
  for (const value of [
    { ...receipt, packages: "unknown" },
    { ...receipt, error },
    { ...failed, packages: "installed" },
    { status: "recovery_required", planId },
    { status: "stale", packages: "none" },
    { ...receipt, planId: "0".repeat(64) },
    { status: "packages_failed", planId },
    { status: "ready", planId },
    { status: "error" },
  ])
    expect(() => decode(value)).toThrow();
  for (const method of [query, { method: "conflicts", input }, plan] as const)
    expect(() => projectReply(encoded({ version: 1, value: receipt }), method)).toThrow();
});

it("binds package outcomes to the write permission, operation and offline mode", () => {
  const denied = { reference, consent: { ...consent, packages: "deny" } } as const;
  const allowed = { reference, consent };
  const remove = { ...reference, request: { kind: "remove", components: ["a"] } } as const;
  const applied = { status: "applied", planId, packages: "installed" };
  const failed = {
    status: "packages_failed",
    planId,
    error: { code: "InstallError", message: "Failed" },
  };
  for (const receipt of [applied, failed]) {
    const bytes = encoded({ version: 1, value: receipt });
    expect(projectReply(bytes, allowed)).toEqual(receipt);
    expect(() => projectReply(bytes, denied)).toThrow();
    expect(() => projectReply(bytes, allowed, true)).toThrow();
    expect(() => projectReply(bytes, { reference: remove, consent })).toThrow();
  }
  const deferred = { ...applied, packages: "deferred" };
  const bytes = encoded({ version: 1, value: deferred });
  expect(projectReply(bytes, denied, true)).toEqual(deferred);
  expect(() => projectReply(bytes, allowed)).toThrow();
});

it("requires the same operation in the returned draft regardless of key order", () => {
  const decision = (request: unknown) => ({
    status: "needs_decision",
    draftId: planId,
    replay: { version: 1, request, answers: [] },
    questions: [{ id: planId, component: "a", source: "r", path: "a.ts" }],
  });
  const read = (request: unknown) =>
    projectReply(encoded({ version: 1, value: decision(request) }), plan);
  expect(read({ components: ["a"], registry: "r", kind: "add" })).toEqual(decision(input));
  for (const changed of [{ registry: "s" }, { components: ["b"] }, { overwrite: true }]) {
    const different = { ...input, ...changed };
    expect(() => read(different)).toThrow("Invalid Regpick worker response.");
    const value = {
      status: "reviewed",
      version: 1,
      total: 0,
      conflicts: [],
      unverifiedPackages: [],
      counts: { file: 0, package: 0, "json-property": 0, "css-variable": 0 },
      draft: decision(different),
    };
    expect(() =>
      projectReply(encoded({ version: 1, value }), { method: "conflicts", input }),
    ).toThrow("Invalid Regpick worker response.");
  }
});

it("does not expose malformed views, question IDs or plan references as typed responses", () => {
  const view = {
    schemaVersion: 1,
    command: "add",
    status: "preview",
    components: [],
    skipped: [],
    packages: { dependencies: [], devDependencies: [] },
    warnings: [],
  };
  const replay = {
    version: 1,
    request: { kind: "add", registry: "r", components: ["a"] },
    answers: [],
  };
  const ref = { ...replay, planId };
  const ready = { status: "ready", ref, view, execution: { kind: "none", commands: [] } };
  const draft = {
    status: "needs_decision",
    draftId: planId,
    replay,
    questions: [{ id: planId, component: "a", source: "r", path: "a.ts" }],
  };
  const decode = (value: unknown) => projectReply(encoded({ version: 1, value }), plan);
  expect(decode(ready)).toEqual(ready);
  expect(decode(draft)).toEqual(draft);
  for (const issue of ["too_large", "too_complex"]) {
    const limited = { ...draft, questions: [{ ...draft.questions[0], issue }] };
    expect(decode(limited)).toEqual(limited);
  }
  for (const value of [
    { ...ready, view: { schemaVersion: 1 } },
    { ...ready, ref: { version: 1, planId } },
    { ...ready, ref: { ...ref, request: { ...input, overwrite: true } } },
    { ...ready, status: "unchanged" },
    { status: "stale", ref },
    { status: "stale" },
    { ...ready, view: { ...view, typecheck: { status: "no_changes" } } },
    { ...ready, view: { ...view, reason: "no_selection" } },
    { status: "unchanged", view },
    { ...ready, ref: { ...ref, answers: [{ id: planId, choice: "force" }] } },
    { ...ready, ref: { ...ref, answers: [{ id: planId, choice: "local" }] } },
    { ...ready, ref: { ...ref, planId: "invalid" } },
    { ...ready, execution: { kind: "install", commands: [] } },
    { ...ready, execution: { kind: "install", manager: "npm", commands: [] } },
    { ...ready, execution: { kind: "offline", commands: [] } },
    { ...draft, questions: [] },
    { ...draft, documents: [] },
    { ...draft, questions: [{ ...draft.questions[0], issue: "unknown" }] },
    { ...draft, questions: [{ ...draft.questions[0], issue: "too_large", limit: "complexity" }] },
    { ...draft, questions: [{ ...draft.questions[0], id: "bad" }] },
    { ...draft, replay: { ...replay, request: { kind: "remove", components: ["a"] } } },
  ])
    expect(() => decode(value)).toThrow("Invalid Regpick worker response.");
});

it("names the required pair when a JavaScript caller omits one candidate field", async () => {
  const project = openProject({ offline: true });
  const client = createRegpick({ offline: true });
  for (const result of [
    // @ts-expect-error An installed registry alone is a live update.
    project.previewCandidate({ registry: "lib.json" }),
    // @ts-expect-error Both readers require the installed registry.
    project.previewCandidate({ candidate: "next.json" }),
    // @ts-expect-error The read-only client also validates plain JavaScript input.
    client.planUpdate({ candidate: "next.json" }),
  ]) {
    await expect(result).resolves.toMatchObject({
      status: "error",
      error: {
        code: "ValidationError",
        message: expect.stringContaining("registry and candidate"),
      },
    });
  }
});

it("binds candidate evidence to a candidate query, without an approval ID", () => {
  const decode = (command: "update" | "candidate", value: unknown) =>
    projectReply(encoded({ version: 1, value }), {
      method: "query",
      input: {
        command,
        options: command === "candidate" ? { registry: "r", candidate: "next.json" } : {},
      },
    });
  const live = {
    schemaVersion: 1,
    command: "update",
    status: "up_to_date",
    reason: "no_updates",
    components: [],
    scope: { registries: 1, components: 1 },
    skipped: [],
    packages: { dependencies: [], devDependencies: [] },
    warnings: [],
  };
  const candidate = { ...live, candidateId: planId, externalDependencies: [] };
  expect(decode("update", live)).toEqual(live);
  expect(decode("candidate", candidate)).toEqual(candidate);
  expect(() => decode("update", candidate)).toThrow("Invalid Regpick worker response.");
  for (const invalid of [
    live,
    { ...candidate, candidateId: undefined },
    { ...candidate, externalDependencies: undefined },
    { ...candidate, scope: undefined },
    { ...candidate, planId },
    { ...candidate, reason: "no_components" },
  ])
    expect(() => decode("candidate", invalid)).toThrow("Invalid Regpick worker response.");
});

it("rejects preview-only evidence and impossible states in writable plans", () => {
  const request = { kind: "update" } as const;
  const decode = (value: unknown) =>
    projectReply(encoded({ version: 1, value }), { method: "plan", input: { request } });
  const ref = { ...reference, request };
  const shared = {
    schemaVersion: 1,
    command: "update",
    components: [],
    skipped: [],
    packages: { dependencies: [], devDependencies: [] },
    warnings: [],
  };
  const view = { ...shared, status: "updates_available", planId };
  const ready = { status: "ready", ref, view, execution: { kind: "none", commands: [] } };
  const current = { ...shared, status: "up_to_date", reason: "no_updates" };
  const unchanged = { status: "unchanged", view: current };
  expect(decode(ready)).toEqual(ready);
  expect(decode(unchanged)).toEqual(unchanged);
  for (const invalid of [
    { ...ready, view: { ...view, status: "up_to_date" } },
    { ...ready, view: { ...view, candidateId: planId } },
    { ...ready, view: { ...view, externalDependencies: [] } },
    { ...ready, view: { ...view, typecheck: { status: "no_changes" } } },
    { ...ready, view: { ...view, planId: "b".repeat(64) } },
    { ...unchanged, view: { ...current, planId } },
    { ...unchanged, view: { ...current, status: "updates_available" } },
  ])
    expect(() => decode(invalid)).toThrow("Invalid Regpick worker response.");

  const remove = { kind: "remove", components: ["a"] } as const;
  const preview = { schemaVersion: 1, command: "remove", status: "preview", components: [] };
  const read = (value: unknown) =>
    projectReply(encoded({ version: 1, value }), { method: "plan", input: { request: remove } });
  const removal = { ...ready, ref: { ...ref, request: remove }, view: preview };
  expect(read(removal)).toEqual(removal);
  for (const status of ["unchanged", "blocked"])
    expect(() => read({ status, view: preview })).toThrow("Invalid Regpick worker response.");
  expect(() => read({ ...removal, execution: { kind: "offline", commands: [] } })).toThrow();
});

it("preserves prior decisions and correlates newly selected answers in order", () => {
  const first = { id: "1".repeat(64), choice: "registry" } as const;
  const second = { id: "2".repeat(64), choice: "local" } as const;
  const third = { id: "3".repeat(64), choice: "local" } as const;
  const last = { id: "4".repeat(64), choice: "registry" } as const;
  const group = { ids: [second.id, third.id], choice: "local" } as const;
  const resume = { draftId: planId, answers: [group, last] };
  const call = { method: "plan", input: { request: input, answers: [first], resume } } as const;
  const read = (answers: unknown[]) =>
    projectReply(
      encoded({
        version: 1,
        value: {
          status: "needs_decision",
          draftId: planId,
          replay: { version: 1, request: input, answers },
          questions: [{ id: planId, component: "a", source: "r", path: "a.ts" }],
        },
      }),
      call,
    );
  expect(read([first, second, third, last]).status).toBe("needs_decision");
  // Keeping the first file can deactivate its dependent within the group.
  expect(read([first, second, last]).status).toBe("needs_decision");
  for (const answers of [
    [second, last],
    [first, third, last],
    [first, second],
    [first, { ...second, choice: "registry" }, last],
    [first, second, last, third],
  ])
    expect(() => read(answers)).toThrow("Invalid Regpick worker response.");
});
