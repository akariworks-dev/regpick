// The command helper returns a structured result before the CLI
// chooses an exit status. Run the same Rust entry point as the CLI in a test
// process so the JSON transport does not change write or prompt semantics.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";

import type { RegpickResult } from "@/sdk/results.generated.js";

type CommandOutput<T> = T extends { command: string } ? Omit<T, "schemaVersion"> : never;

export async function command(
  cwd: string,
  ...args: string[]
): Promise<CommandOutput<RegpickResult> | undefined> {
  const dir = await mkdtemp(join(tmpdir(), "regpick-command-"));
  try {
    const reply = join(dir, "response.json");
    const binary = process.env.REGPICK_TEST_WRITER;
    if (!binary) throw new Error("Missing Rust command driver.");
    await execa(binary, ["--ignored", "--exact", "command_result"], {
      env: { REGPICK_TEST_REPLY: reply },
      input: JSON.stringify([...args, "--cwd", cwd]),
    });
    const { error, result } = JSON.parse(await readFile(reply, "utf8"));
    if (error) {
      throw Object.assign(new Error(error.message), { _tag: error.code, details: error.details });
    }
    if (result?.command) {
      // The public CLI wraps the command result with a schema version.
      delete result.schemaVersion;
      return result;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
