import { JOURNAL_NAME, LOCKFILE_NAME, PROJECT_LOCK } from "@/domain/models/state.js";

// Preload this module only in a test child. Act after the real filesystem
// operation completes, with no production failure hooks or timing assumptions.
export const interruptAfter = (
  step: string,
  action:
    | "exit"
    | "exitAfterLink"
    | "pause"
    | "replaceLock"
    | "editJournal"
    | "editLockfile"
    | "SIGINT"
    | "SIGTERM"
    | { journal: string }
    | { base: string; edit: "missing" | "corrupt" } = "exit",
) => `
  import fs from "node:fs/promises";
  import path from "node:path";
  import { syncBuiltinESMExports } from "node:module";
  const stop = ${JSON.stringify(step)};
  const action = ${JSON.stringify(action)};
  // The interoperability runner shares this trigger with Cargo's test binary.
  // Normal npm tests interrupt the Node writer directly as before.
  // A test that examines the linked temporary name needs Node's actual
  // link-before-unlink boundary. A completed Rust publication has no alias.
  if (process.env.REGPICK_TEST_WRITER && action !== "exitAfterLink" && action !== "pause") {
    globalThis[Symbol.for("regpick.test.interrupt")] = { stop, action };
  }
  async function interrupt(target) {
    if (action === "exit") process.exit(86);
    if (action === "pause") {
      const resume = new Promise(resolve => process.once("message", resolve));
      process.send(stop);
      if (await resume === "crash") process.exit(86);
      process.disconnect();
      return;
    }
    if (typeof action === "object") {
      if ("journal" in action) return fs.writeFile(action.journal, "pending", { flag: "wx" });
      // Use the original unlink even when the new base itself was the trigger.
      await fs.access(action.base);
      if (action.edit === "missing") await unlink(action.base);
      else await fs.writeFile(action.base, "damaged");
      return;
    }
    // These fixtures restore or remove a top-level file.
    const root = path.dirname(target);
    if (action === "editJournal" || action === "editLockfile") {
      const file = action === "editJournal" ? "${JOURNAL_NAME}" : "${LOCKFILE_NAME}";
      await fs.appendFile(path.join(root, file), "\\n");
      return;
    }
    const lock = path.join(root, "${PROJECT_LOCK}");
    if (action !== "replaceLock") {
      // Enter the CLI's cancellation handler while the write is still pending.
      if (!process.emit(action)) throw new Error("Missing signal handler");
      await new Promise(resolve => setImmediate(resolve));
      await fs.access(lock);
      return;
    }
    // Reuse the marker name to test the identity of the directory itself.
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
      if (step !== stop) return;
      if (action === "exitAfterLink") {
        if (method !== "link") throw new Error("Expected hard-link publication.");
        process.exit(86);
      }
      await interrupt(to);
    };
  }
  const unlink = fs.unlink;
  fs.unlink = async file => {
    await unlink(file);
    if (action !== "exitAfterLink" && path.basename(file) === stop) await interrupt(file);
  };
  syncBuiltinESMExports();
`;
