// The upstream command helper returns a structured result before the CLI
// chooses an exit status. Run the same Rust entry point as the CLI in a test
// process so the JSON transport does not change write or prompt semantics.
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";

export async function command(cwd, ...args) {
  const dir = await mkdtemp(join(tmpdir(), "regpick-command-"));
  try {
    const reply = join(dir, "response.json");
    await appendFile(process.env.REGPICK_TEST_TRACE, "command\n");
    await execa(process.env.REGPICK_TEST_WRITER, ["--ignored", "--exact", "command_result"], {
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
