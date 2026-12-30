// Isolated 0.99.1 writer. Stop after a real write, optionally between
// linking a new file and unlinking its staging name.
export const interruptAfter = (step: string, requireLink = false) => `
  import fs from "node:fs/promises";
  import path from "node:path";
  import { syncBuiltinESMExports } from "node:module";
  const stop = ${JSON.stringify(step)};
  for (const method of ["rename", "link"]) {
    const publish = fs[method];
    fs[method] = async (from, to) => {
      await publish(from, to);
      const file = path.basename(to);
      const step = file === ".regpick-journal.json"
        ? JSON.parse(await fs.readFile(to, "utf8")).lastCompletedStep
        : file;
      if (step !== stop) return;
      if (${requireLink} && method !== "link") throw new Error("Expected hard-link publication.");
      process.exit(86);
    };
  }
  syncBuiltinESMExports();
`;
