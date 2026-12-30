// Scope compiler inputs and diagnostics to the project. Rust independently
// checks the plan and all paths before any filesystem mutation.
import path from "node:path";

export function isGitMetadata(relative: string): boolean {
  return /(?:^|[\\/])\.git(?:[\\/]|$)/i.test(relative);
}

export function isProjectFile(projectRoot: string, file: string): boolean {
  return isProjectRelativePath(path.relative(projectRoot, file));
}

// Only pass the normalized result of path.relative, never a raw registry path.
function isProjectRelativePath(relative: string): boolean {
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}
