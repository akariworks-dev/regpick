import { expect, it } from "vitest";
import { decodeReply } from "../bridge/reply.js";
import { projectReply } from "../bridge/projectReply.js";

const encoded = (value: unknown) => Buffer.from(JSON.stringify(value));
const planId = "a".repeat(64);
const input = { kind: "add", registry: "r", components: ["a"] } as const;
const plan = { method: "plan", input: { request: input } } as const;
const query = { method: "query", input: { command: "list", options: {} } } as const;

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
    projectReply(encoded({ version: 1, value }), { reference: { planId }, consent: {} });
  const receipt = { status: "applied", planId, packages: "none" };
  expect(decode(receipt)).toEqual(receipt);
  for (const value of [
    { ...receipt, packages: "unknown" },
    { ...receipt, planId: "0".repeat(64) },
    { status: "packages_failed", planId },
    { status: "ready", planId },
    { status: "error" },
  ])
    expect(() => decode(value)).toThrow();
  for (const method of [query, { method: "conflicts", input }, plan] as const)
    expect(() => projectReply(encoded({ version: 1, value: receipt }), method)).toThrow();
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
  for (const value of [
    { ...ready, view: { schemaVersion: 1 } },
    { ...ready, ref: { version: 1, planId } },
    { ...ready, ref: { ...ref, answers: [{ id: planId, choice: "force" }] } },
    { ...ready, ref: { ...ref, planId: "invalid" } },
    { ...ready, execution: { kind: "install", commands: [] } },
    { ...draft, questions: [{ ...draft.questions[0], id: "bad" }] },
    { ...draft, replay: { ...replay, request: { kind: "remove", components: ["a"] } } },
  ])
    expect(() => decode(value)).toThrow("Invalid Regpick worker response.");
});
