// Test child only. Retarget the directory link at a completed I/O boundary
// so a change during the second write does not depend on scheduler timing.
export const retarget = (cwd: string, point: "first" | "sync" | "published") => `
  import fs from "node:fs/promises";
  import path from "node:path";
  import { syncBuiltinESMExports } from "node:module";
  const cwd = ${JSON.stringify(cwd)};
  const point = ${JSON.stringify(point)};
  const redirect = async () => {
    const link = path.join(cwd, "linked");
    await fs.rm(link);
    await fs.symlink(path.join(cwd, "other"), link, "junction");
  };
  for (const method of ["rename", "link"]) {
    const publish = fs[method];
    fs[method] = async (from, to) => {
      await publish(from, to);
      if ((point === "first" && path.basename(to) === "first.ts") ||
          (point === "published" && path.basename(to) === "target.ts")) await redirect();
    };
  }
  const open = fs.open;
  fs.open = async (file, ...args) => {
    const handle = await open(file, ...args);
    if (point === "sync" && path.basename(path.dirname(file)) === "original" &&
        path.basename(file).endsWith(".tmp")) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => { await sync(); await redirect(); };
    }
    return handle;
  };
  syncBuiltinESMExports();
`;
