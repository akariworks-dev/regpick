// Only in the isolated interoperability checkout. All fault injection goes
// directly through the libtest binary in verification/probes/cli.ts.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

appendFileSync(process.env.REGPICK_TEST_TRACE, "rust\n");
const result = spawnSync(process.env.REGPICK_NATIVE_BIN, process.argv.slice(2), {
  stdio: "inherit",
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
