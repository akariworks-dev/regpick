// Read the locked crate sources offline. Several workspace crates point to
// a license at the repository root that is absent from the .crate archive.
// Include those notices with source links from the reviewed snapshots.
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";

const workspaceLicenses = new Map([
  ["https://github.com/madsmtm/objc2", "objc2"],
  ["https://github.com/rutrum/convert-case", "convert-case"],
  ["https://github.com/diesel-rs/diesel", "diesel"],
  ["https://github.com/Stranger6667/jsonschema", "jsonschema"],
  ["https://github.com/oxc-project/oxc", "oxc"],
  ["https://github.com/Nugine/simd", "simd"],
  ["https://github.com/verus-lang/verus", "verus"],
]);

async function licenses(pkg) {
  const root = dirname(pkg.manifest_path);
  const files = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!/^(licen[cs]es?|copying|notices?|third[-_]party)(?:[._-]|$)/i.test(entry.name)) continue;
    const file = join(root, entry.name);
    if (entry.isFile()) files.push(file);
    if (entry.isDirectory()) for (const name of await readdir(file)) files.push(join(file, name));
  }
  if (!files.length) {
    const key = workspaceLicenses.get(pkg.repository?.replace(/\/$/, ""));
    if (!key) throw new Error("Missing Rust dependency notice for " + pkg.id);
    files.push(join(import.meta.dirname, "licenses", key + ".txt"));
  }
  return files.sort();
}

export async function notices(packages) {
  const groups = new Map();
  for (const pkg of packages) {
    if (!pkg.source) continue;
    if (pkg.source !== "registry+https://github.com/rust-lang/crates.io-index" || !pkg.license)
      throw new Error("Review the source and license for " + pkg.id);
    // Name the exact upstream archive next to each notice. This also tells
    // recipients where to obtain the source for MPL-covered dependencies.
    const source =
      "https://static.crates.io/crates/" + pkg.name + "/" + pkg.name + "-" + pkg.version + ".crate";
    const name = pkg.name + " " + pkg.version + " (" + pkg.license + ")\n" + source;
    for (const license of await licenses(pkg)) {
      const content = (await readFile(license, "utf8")).trim();
      if (!content) throw new Error("Empty dependency notice for " + name);
      if (!groups.has(content)) groups.set(content, new Set());
      groups.get(content).add(name);
    }
  }
  return (
    "Rust dependencies\n\n" +
    "The source for each unmodified Rust dependency is available at the URL below its name.\n\n" +
    [...groups]
      .map(([text, names]) => [...names].sort().join("\n") + "\n\n" + text + "\n")
      .join("\n---\n\n")
  );
}
