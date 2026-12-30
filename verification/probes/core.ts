// The libtest driver writes one JSON document outside the project. Its
// diagnostics and test runner output are never interpreted as an answer.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";

export async function observe<T>(probe: string, input: object = {}): Promise<T> {
  const file = process.env.REGPICK_TEST_CORE;
  assert(file, "Missing Rust core test driver");
  const dir = await mkdtemp(join(tmpdir(), "regpick-observation-"));
  try {
    const reply = join(dir, "reply.json");
    await execa(file, ["--ignored", "--exact", "probes::observe"], {
      timeout: 20_000,
      env: { REGPICK_TEST_REPLY: reply },
      input: JSON.stringify({ probe, ...input }),
    });
    const data = JSON.parse(await readFile(reply, "utf8"));
    if (data.error) throw new Error(data.error.message);
    assert.ok(Object.hasOwn(data, "value"));
    return data.value;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
