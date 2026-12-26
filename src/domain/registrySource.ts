import path from "node:path";
import { fileURLToPath } from "node:url";

export function resolveRegistrySource(input: string, sources: Record<string, string>): string {
  return Object.hasOwn(sources, input) && sources[input] ? sources[input] : input;
}

const remote = /^[a-z][\w+.-]*:\/\//i;

// Relative registry paths travel with a checkout. A directory adapter or
// registry author may have written them using the other platform's separator.
export function relativeRegistryPath(source: string) {
  return path.win32.isAbsolute(source) ? source : source.replaceAll("\\", "/");
}

export function isLocalSource(source: string) {
  return source.startsWith("file://") || !remote.test(source);
}

export function localPath(source: string) {
  return source.startsWith("file://") ? fileURLToPath(source) : relativeRegistryPath(source);
}

export function builtInRegistryType(source: string) {
  if (isLocalSource(source)) return source.endsWith(".json") ? "file" : "directory";
  if (source.startsWith("shadcn://")) return "shadcn-v4";
  if (source.startsWith("http://") || source.startsWith("https://"))
    return source.includes("ui.shadcn.com") || (source.includes("/r/") && source.endsWith(".json"))
      ? "shadcn-v4"
      : "http";
}

// Resolve the same manifest for loading and ownership, without I/O.
// Keep custom plugin locators opaque and never follow registry symlinks.
export function manifestLocation(source: string) {
  switch (builtInRegistryType(source)) {
    case "file":
      return localPath(source);
    case "directory":
      return path.join(localPath(source), "registry.json");
    case "shadcn-v4":
      return shadcnUrl(source);
    default:
      return source;
  }
}

export function registryId(source: string, cwd: string) {
  const manifest = manifestLocation(source);
  return isLocalSource(source) ? path.resolve(cwd, manifest) : manifest;
}

function shadcnUrl(source: string) {
  if (source.startsWith("shadcn://"))
    return "https://ui.shadcn.com/r/" + source.slice("shadcn://".length);
  const url = new URL(source);
  if (url.hostname === "github.com" && url.pathname.includes("/blob/")) {
    url.hostname = "raw.githubusercontent.com";
    url.pathname = url.pathname.replace("/blob/", "/");
    return url.toString();
  }
  return source;
}
