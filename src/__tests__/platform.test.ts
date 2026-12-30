import { expect, it } from "vitest";
import { matchesArchitecture, selectTarget, targets } from "../platform.js";

it("selects a distinct package and binary for every native target", () => {
  expect(targets.map(({ triple }) => triple).sort()).toEqual([
    "aarch64-apple-darwin",
    "aarch64-unknown-linux-gnu",
    "x86_64-apple-darwin",
    "x86_64-pc-windows-msvc",
    "x86_64-unknown-linux-gnu",
  ]);
  expect(new Set(targets.map((t) => t.name)).size).toBe(targets.length);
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

// Fixed machine header bytes for our five single-architecture formats.
// Test the parser independently of npm metadata and the native host OS.
it("accepts each executable header only for the matching platform", () => {
  const header = (hex: string) => {
    const data = Buffer.alloc(512);
    Buffer.from(hex, "hex").copy(data);
    return data;
  };
  const windows = header("4d5a");
  windows.writeUInt32LE(128, 0x3c);
  windows.write("504500006486", 128, "hex");
  windows.write("0b02", 128 + 24, "hex");
  const samples = new Map([
    ["x86_64-unknown-linux-gnu", header("7f454c4602010100000000000000000003003e00")],
    ["aarch64-unknown-linux-gnu", header("7f454c460201010000000000000000000200b700")],
    ["x86_64-apple-darwin", header("cffaedfe070000010300000002000000")],
    ["aarch64-apple-darwin", header("cffaedfe0c0000010000000002000000")],
    ["x86_64-pc-windows-msvc", windows],
  ]);
  for (const [triple, bytes] of samples) {
    expect(targets.filter((t) => matchesArchitecture(bytes, t)).map((t) => t.triple)).toEqual([
      triple,
    ]);
    for (const length of [0, 2, 63])
      expect(targets.some((t) => matchesArchitecture(bytes.subarray(0, length), t))).toBe(false);
  }
  for (const offset of [0, 500, 0xffffffff]) {
    windows.writeUInt32LE(offset, 0x3c);
    expect(targets.some((t) => matchesArchitecture(windows, t))).toBe(false);
  }
});
