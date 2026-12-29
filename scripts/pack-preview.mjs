// Local private snapshots of a clean commit. No version edit, tag or publication.
import { resolve } from "node:path";
import { execa } from "execa";
const output = resolve(process.argv[2] ?? "dist-preview");
const git = async (...args) => (await execa("git", args)).stdout;
const head = await git("rev-parse", "--verify", "HEAD");
const check = async () => {
  const changes = await git("status", "--porcelain", "--untracked-files=normal");
  if (changes || (await git("rev-parse", "--verify", "HEAD")) !== head)
    throw new Error("Commit the sources and package metadata before packing a preview.");
};
await check();
await execa("npm", ["run", "build:js"], { stdio: "inherit" });
await check();
await execa(process.execPath, ["native/pack.mjs", "--out", output, "--preview", head], {
  stdio: "inherit",
});
