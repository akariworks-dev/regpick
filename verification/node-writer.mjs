// Filesystem preloads can only stop a Node writer. In a native archive
// interrupt its bundled JS implementation and exercise recovery with the
// installed Rust CLI. Rust publication tests also stop the Rust writer.
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";

export async function nodeWriter(consumer) {
  const pkg = join(consumer, "node_modules/regpick");
  const metadata = JSON.parse(await readFile(join(pkg, "package.json"), "utf8"));
  return realpath(join(pkg, metadata.regpickNative === 1 ? "dist/index.mjs" : "bin/regpick.js"));
}
