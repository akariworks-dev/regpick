import { join } from "node:path";

export const executable = join(
  import.meta.dirname,
  "../../bin",
  process.platform === "win32" ? "regpick.exe" : "regpick",
);
