import { JOURNAL_NAME, PROJECT_LOCK } from "@/domain/models/state.js";

// Preload this module only in a test child. Act after the real filesystem
// operation completes, with no production failure hooks or timing assumptions.
export const interruptAfter = (step: string, action: "exit" | "replaceLock" = "exit") => `
  import fs from "node:fs/promises";
  import path from "node:path";
  import { syncBuiltinESMExports } from "node:module";
  const stop = ${JSON.stringify(step)};
  async function interrupt(target) {
    if (${action === "exit"}) process.exit(86);
    // These fixtures restore a top-level file. Reuse the marker name so that
    // checking only its existence would miss the replacement directory.
    const root = path.dirname(target);
    const lock = path.join(root, "${PROJECT_LOCK}");
    const [marker] = await fs.readdir(lock);
    await fs.rename(lock, path.join(root, "old-lock"));
    await fs.mkdir(lock);
    await fs.writeFile(path.join(lock, marker), "replacement");
  }
  for (const method of ["rename", "link"]) {
    const publish = fs[method];
    fs[method] = async (from, to) => {
      await publish(from, to);
      const file = path.basename(to);
      const step = file === "${JOURNAL_NAME}"
        ? JSON.parse(await fs.readFile(to, "utf8")).lastCompletedStep
        : file;
      if (step === stop) await interrupt(to);
    };
  }
  const unlink = fs.unlink;
  fs.unlink = async file => {
    await unlink(file);
    if (path.basename(file) === stop) await interrupt(file);
  };
  syncBuiltinESMExports();
`;
