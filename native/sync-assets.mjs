// During migration both CLIs ship the same static text. Check in plain
// assets so cargo build, help and scaffolding don't need Node or npm.
import { readFileSync, writeFileSync } from "node:fs";
import { format } from "oxfmt";
import { starterFiles } from "../src/domain/starters.ts";
import { cliUsage } from "../src/interfaces/cli/help.ts";
import { completionScript } from "../src/interfaces/cli/completion.ts";
import { commandNames } from "../src/interfaces/cli/options.ts";

const write = process.argv[2] === "--write";
function asset(name, text) {
  const path = new URL("./assets/" + name, import.meta.url);
  if (write) writeFileSync(path, text);
  else if (readFileSync(path, "utf8") !== text) {
    throw new Error(name + " is stale. Run node --import tsx native/sync-assets.mjs --write");
  }
}
async function document(name, data) {
  const result = await format(name, JSON.stringify(data));
  if (result.errors.length) throw new Error(result.errors[0].message);
  asset(name, result.code);
}

const starters = {};
for (const kind of ["registry", "source", "transform", "resource"]) {
  const files = starterFiles(kind, "regpick-example-name", "{{version}}", "{{node}}");
  starters[kind] = Object.fromEntries(
    Object.entries(files).map(([path, text]) => [
      path,
      text.replaceAll("regpick-example-name", "{{name}}").split("\n"),
    ]),
  );
}
await document("starters.json", starters);

const topics = { "": cliUsage([]).split("\n") };
for (const topic of [...commandNames, "start"]) {
  if (topic !== "help") topics[topic] = cliUsage(["help", topic]).split("\n");
}
await document("help.json", topics);
for (const shell of ["bash", "zsh"]) asset("regpick." + shell, completionScript(shell));
