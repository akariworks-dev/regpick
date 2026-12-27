import { expect, expectTypeOf, it } from "vitest";
import { parseRegpickResult, type ParsedRegpickResult, type RegpickResult } from "@/result.js";
import { validResult } from "./helpers/jsonResult.js";

const failure = {
  schemaVersion: 1,
  status: "error",
  error: {
    code: "ValidationError",
    message: "Still in use",
    details: { dependents: [{ name: "button", source: null, dependency: "ui" }] },
  },
};
const component = { name: "card", source: "ui" };
const doctor = {
  schemaVersion: 1,
  command: "doctor",
  status: "issues_found",
  components: [{ ...component, version: null, files: [{ path: "ui/card.ts", status: "blocked" }] }],
  issues: [
    {
      code: "path_conflict",
      component,
      path: "ui/card.ts",
      blockingPath: "ui",
      reason: "parent_file",
    },
  ],
  warnings: [],
};

it("accepts a failed command as data and retains all findings, including blocked paths", () => {
  expectTypeOf<RegpickResult>().toEqualTypeOf<import("@/config.js").RegpickResult>();
  const check: ParsedRegpickResult = parseRegpickResult(JSON.stringify(failure));
  expect(check).toStrictEqual({ status: "parsed", result: failure });
  for (const value of [failure, doctor, { ...doctor, command: "status" }]) {
    const raw = "\uFEFF " + JSON.stringify(value, null, 2) + "\n";
    for (const input of [raw, Buffer.from(raw), new TextEncoder().encode(raw)])
      expect(parseRegpickResult(input)).toStrictEqual({ status: "parsed", result: value });
  }
});

it("distinguishes unsupported protocol versions from invalid v1 envelopes", () => {
  for (const schemaVersion of [2, 17, Number.MAX_SAFE_INTEGER])
    expect(parseRegpickResult(JSON.stringify({ schemaVersion, status: "future" }))).toStrictEqual({
      status: "unsupported_version",
      schemaVersion,
    });
  for (const schemaVersion of [undefined, null, true, "1", 0, -1, 1.5, 2 ** 53])
    expect(parseRegpickResult(JSON.stringify({ ...doctor, schemaVersion }))).toStrictEqual({
      status: "invalid_result",
    });
});

it("rejects malformed or repeated input before trusting a version or a status", () => {
  for (const raw of [
    "",
    "log\n" + JSON.stringify(doctor),
    JSON.stringify(doctor) + "\n" + JSON.stringify(failure),
    '{"schemaVersion":2,"schema\\u0056ersion":1,"status":"help","usage":""}',
    '{"schemaVersion":1,"status":"help","status":"version","version":"1"}',
    '{"schemaVersion":1,"status":"error","error":{"code":"RuntimeError","message":"secret","mess\\u0061ge":""}}',
    '{"schemaVersion":2,"value":[{"path":"private","path":"shown"}]}',
    '{"schemaVersion":2,}',
    Buffer.concat([
      Buffer.from('{"schemaVersion":1,"status":"help","usage":"'),
      Buffer.of(0xff),
      Buffer.from('"}'),
    ]),
  ])
    expect(parseRegpickResult(raw)).toStrictEqual({ status: "invalid_json" });
});

it("rejects unknown members and codes at every level without disclosing the payload", () => {
  const unexpected = { payload: "secret" };
  for (const value of [
    null,
    [],
    "invalid",
    1,
    {},
    { ...doctor, ...unexpected },
    { ...doctor, ["__proto__"]: unexpected },
    { ...doctor, constructor: unexpected },
    { ...doctor, command: "list" },
    { ...doctor, issues: [{ ...doctor.issues[0], reason: "new" }] },
    { ...doctor, issues: [{ ...doctor.issues[0], component: { ...component, ...unexpected } }] },
    { ...doctor, issues: [{ ...doctor.issues[0], blockingPath: undefined }] },
    { ...doctor, components: [{ ...doctor.components[0], files: [{ path: "x", status: "new" }] }] },
    { ...failure, error: { ...failure.error, cause: "secret" } },
    { ...failure, error: { ...failure.error, code: "new" } },
    {
      ...failure,
      error: { ...failure.error, details: { ...failure.error.details, conflicts: [] } },
    },
  ]) {
    expect(validResult(value)).toBe(false);
    expect(parseRegpickResult(JSON.stringify(value))).toStrictEqual({ status: "invalid_result" });
  }
});

it("matches the JSON schema on nested numeric limits and exact payloads", () => {
  for (const bytes of [0, 1.1, -1, 12, Number.MAX_SAFE_INTEGER, 2 ** 53, "1", null]) {
    const value = {
      schemaVersion: 1,
      command: "cache",
      operation: "list",
      status: "ok",
      entries: [{ name: "résumé", bytes, modifiedAt: "now" }],
    };
    expect(parseRegpickResult(JSON.stringify(value))).toStrictEqual(
      validResult(value) ? { status: "parsed", result: value } : { status: "invalid_result" },
    );
  }
});

it("enforces the producer's digest formats even where the published v1 schema accepts any string", () => {
  const update = {
    schemaVersion: 1,
    command: "update",
    status: "updates_available",
    components: [],
    skipped: [],
    packages: { dependencies: [], devDependencies: [] },
    warnings: [],
  };
  const resolved = {
    name: "button",
    id: "b".repeat(64),
    version: null,
    revision: "c".repeat(64),
    status: "resolved",
  };
  for (const id of [
    "a0".repeat(32),
    "",
    "unverified",
    "F".repeat(64),
    "a".repeat(63),
    "b".repeat(65),
  ]) {
    for (const value of [
      { ...update, candidateId: id },
      { ...update, planId: id },
      { ...update, externalDependencies: [{ ...resolved, id }] },
      { ...update, externalDependencies: [{ ...resolved, revision: id }] },
      { ...update, externalDependencies: [{ name: "button", id, status: "retained" }] },
      {
        schemaVersion: 1,
        command: "validate",
        source: "catalog",
        status: "ok",
        componentCount: 0,
        fileCount: 0,
        issues: [],
        build: {
          registry: "catalog",
          total: 0,
          checked: 0,
          blocked: [],
          externalDependencies: [],
          externalImports: [],
          candidateId: id,
        },
      },
    ]) {
      expect(validResult(value)).toBe(true);
      expect(parseRegpickResult(JSON.stringify(value))).toStrictEqual(
        id === "a0".repeat(32) ? { status: "parsed", result: value } : { status: "invalid_result" },
      );
    }
  }
});
