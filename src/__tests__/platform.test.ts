import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { selectTarget, targets } from "../platform.js";

it("ships an exact dependency for every native target", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  expect(targets.map(({ triple }) => triple).sort()).toEqual([
    "aarch64-apple-darwin",
    "aarch64-unknown-linux-gnu",
    "x86_64-apple-darwin",
    "x86_64-pc-windows-msvc",
    "x86_64-unknown-linux-gnu",
  ]);
  expect(pkg.optionalDependencies).toEqual(
    Object.fromEntries(targets.map((t) => [t.name, pkg.version])),
  );
  for (const t of targets) {
    expect(selectTarget(t.os, t.cpu, t.libc)).toBe(t);
    expect(t.bin).toBe(t.os === "win32" ? "regpick.exe" : "regpick");
  }
});

it.each([
  ["linux", "x64", "musl"],
  ["linux", "arm64", undefined],
  ["linux", "riscv64", "glibc"],
  ["win32", "arm64", undefined],
  ["freebsd", "x64", undefined],
])("rejects an unsupported %s/%s/%s before launching", (os, cpu, libc) => {
  expect(() => selectTarget(os, cpu, libc)).toThrow(/Unsupported Regpick platform/);
});
