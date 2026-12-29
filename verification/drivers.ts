// Resolve exact artifacts from Cargo rather than guessing hashed libtest names.
import assert from "node:assert/strict";
import { execa } from "execa";

export async function executable(name: string, ...args: string[]): Promise<string> {
  const { stdout } = await execa("cargo", [...args, "--locked", "--message-format=json"], {
    cwd: process.cwd(),
    stderr: "inherit",
  });
  const targets = stdout
    .trim()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as { reason: string; target: { name: string }; executable: string },
    )
    .filter(
      (msg) => msg.reason === "compiler-artifact" && msg.target.name === name && msg.executable,
    );
  assert.equal(targets.length, 1, "Missing or ambiguous executable " + name);
  return targets[0].executable;
}
