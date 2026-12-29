// npm selects by os/cpu/libc. Keep the table shared by staging, the
// launcher and both SDK transports. Never search PATH for the engine.
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  closeSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  type BigIntStats,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const targets = [
  ["linux", "x64", "x86_64-unknown-linux-gnu"],
  ["linux", "arm64", "aarch64-unknown-linux-gnu"],
  ["darwin", "x64", "x86_64-apple-darwin"],
  ["darwin", "arm64", "aarch64-apple-darwin"],
  ["win32", "x64", "x86_64-pc-windows-msvc"],
].map(([os, cpu, triple]) => ({
  os,
  cpu,
  triple,
  libc: os === "linux" ? "glibc" : undefined,
  name:
    "@artur-wojtowicz/regpick-" +
    os +
    "-" +
    cpu +
    (os === "linux" ? "-gnu" : os === "win32" ? "-msvc" : ""),
  bin: os === "win32" ? "regpick.exe" : "regpick",
}));

export function selectTarget(os: string, cpu: string, libc?: string) {
  const match = targets.find((t) => t.os === os && t.cpu === cpu && t.libc === libc);
  if (!match) {
    throw new Error(
      "Unsupported Regpick platform " +
        [os, cpu, libc].filter(Boolean).join("/") +
        ". Supported platforms are Linux (glibc) and macOS on x64/arm64, and Windows on x64.",
    );
  }
  return match;
}

export function currentTarget() {
  let libc;
  if (process.platform === "linux") {
    const { header } = process.report.getReport() as { header: { glibcVersionRuntime?: string } };
    libc = header.glibcVersionRuntime ? "glibc" : "non-glibc";
  }
  return selectTarget(process.platform, process.arch, libc);
}

export function sha256(file: string) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const fd = openSync(file, "r");
  try {
    for (;;) {
      const n = readSync(fd, buffer);
      if (!n) return hash.digest("hex");
      hash.update(buffer.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
}

function sameFile(a: BigIntStats, b: BigIntStats) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

let verified: { file: string; stat: BigIntStats; digest: string } | undefined;
let platform: ReturnType<typeof currentTarget> | undefined;
const only = (items: unknown, value: string) =>
  Array.isArray(items) && items.length === 1 && items[0] === value;

export function engine() {
  const target = (platform ??= currentTarget());
  const root = dirname(import.meta.dirname);
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const id = target.name + "@" + pkg.version;
  let metadata: string;
  try {
    metadata = fileURLToPath(import.meta.resolve(target.name + "/package.json"));
  } catch {
    throw new Error("Missing " + id + ". Reinstall regpick with optional dependencies enabled.");
  }
  const file = join(dirname(metadata), "bin", target.bin);
  const invalid = () => new Error("Invalid or incompatible " + id + ". Reinstall regpick.");
  try {
    const binary = JSON.parse(readFileSync(metadata, "utf8"));
    if (
      pkg.name !== "regpick" ||
      pkg.regpickNative !== 1 ||
      (pkg.private === true
        ? binary.private !== true
        : pkg.optionalDependencies?.[target.name] !== pkg.version) ||
      binary.name !== target.name ||
      binary.version !== pkg.version ||
      binary.regpickNative !== 1 ||
      !only(binary.os, target.os) ||
      !only(binary.cpu, target.cpu) ||
      (target.libc ? !only(binary.libc, target.libc) : binary.libc !== undefined)
    )
      throw invalid();
    const stat = lstatSync(file, { bigint: true });
    if (!stat.isFile()) throw invalid();
    accessSync(file, constants.X_OK);
    if (!verified || verified.file !== file || !sameFile(verified.stat, stat)) {
      verified = { file, stat, digest: sha256(file) };
    }
    if (verified.digest !== binary.sha256) throw invalid();
  } catch {
    throw invalid();
  }
  return { file, args: ["--regpick-npm-v1", root, process.execPath] };
}
