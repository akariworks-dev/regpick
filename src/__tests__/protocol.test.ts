import { expect, it } from "vitest";
import { decodeReply, projectReply } from "../bridge/reply.js";

const encoded = (value: unknown) => Buffer.from(JSON.stringify(value));
const planId = "a".repeat(64);

it("accepts exactly one complete v1 machine envelope", () => {
  const value = { status: "ok", command: "status", schemaVersion: 1 };
  expect(projectReply(encoded({ version: 1, value }), "query")).toEqual(value);
  const error = { code: "ValidationError", message: "Invalid input" };
  expect(projectReply(encoded({ version: 1, error }), "plan")).toEqual({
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
  const decode = (value: unknown) => projectReply(encoded({ version: 1, value }), { planId });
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
  for (const method of ["query", "conflicts", "plan"] as const)
    expect(() => projectReply(encoded({ version: 1, value: receipt }), method)).toThrow();
});
