import path from "node:path";
import { describe, expect, it } from "vitest";
import { ValidationError } from "@/core/errors.js";
import { completionScript } from "../completion.js";
import { cliUsage } from "../help.js";
import { parseCliArgs } from "../parser.js";
import { supportedOptions } from "../options.js";

describe("CLI arguments", () => {
  it("normalizes the working directory and accepts the documented selection forms", () => {
    const intent = parseCliArgs([
      "--cwd",
      "./nested",
      "add",
      "ui",
      "button",
      "--select",
      "icon, card, label, button",
      "-y",
    ]);
    expect(intent).toMatchObject({
      command: "add",
      source: "ui",
      flags: {
        cwd: path.resolve("nested"),
        components: ["button", "icon", "card", "label"],
        yes: true,
      },
    });
  });

  it("keeps local shadcn build commands distinct from source manifests and online checks", () => {
    const flags = ["--format", "shadcn", "--registry", "@team"];
    expect(parseCliArgs(["pack", "public/r", ...flags])).toMatchObject({
      command: "pack",
      source: "public/r",
      output: "release.json",
      flags: { format: "shadcn", registry: "@team" },
    });
    expect(parseCliArgs(["validate", "public/r", ...flags, "--json"])).toMatchObject({
      command: "validate",
      flags: { format: "shadcn", registry: "@team", offline: true, json: true },
    });
    expect(parseCliArgs(["pack", "src"])).toMatchObject({
      output: path.join("src", "registry.json"),
    });
    for (const args of [
      ["pack", "r", "--select", "foo"],
      ["pack", "r", "--format", "other"],
      ["pack", "r", "--registry", "@test"],
      ["validate", "r", ...flags, "--cache"],
      ["validate", "r", "--format", "shadcn", "--registry", "@test/card"],
    ])
      expect(() => parseCliArgs(args), args.join(" ")).toThrow(/--format shadcn/);
  });

  it("only lets the terminal supply omitted selections and install confirmations", () => {
    expect(() => parseCliArgs(["track", "@team/button"], false)).toThrow(/--yes/);
    expect(() => parseCliArgs(["track", "@team/button", "--overwrite"])).toThrow(/Unsupported/);
    expect(parseCliArgs(["add", "ui"], true)).toMatchObject({ command: "add" });
    expect(() => parseCliArgs(["add", "ui", "--yes"], false)).toThrow(/--all/);
    expect(() => parseCliArgs(["add", "ui", "button"], false)).toThrow(/--yes/);
    expect(parseCliArgs(["add", "ui", "button", "--diff"], false)).toMatchObject({
      flags: { dryRun: true },
    });
    expect(parseCliArgs(["add", "ui", "-ay"], false)).toMatchObject({
      flags: { all: true, yes: true },
    });
  });

  it("supports help, short flags and a positional separator", () => {
    expect(parseCliArgs([])).toBeNull();
    expect(parseCliArgs(["add", "--help"])).toBeNull();
    expect(parseCliArgs(["update", "-ay"])).toMatchObject({
      command: "update",
      flags: { all: true, yes: true },
    });
    expect(parseCliArgs(["init", "-f"])).toMatchObject({ command: "init", flags: { force: true } });
    expect(parseCliArgs(["list", "--", "-custom"])).toMatchObject({
      command: "list",
      source: "-custom",
    });
  });

  it("combines update names, registry aliases, exclusions and previews", () => {
    expect(
      parseCliArgs([
        "update",
        "button",
        "dialog",
        "button",
        "--registry",
        "ui",
        "--exclude=legacy, old",
        "--exclude",
        "unused",
        "--check",
        "--json",
      ]),
    ).toMatchObject({
      command: "update",
      flags: {
        components: ["button", "dialog"],
        registry: "ui",
        exclude: ["legacy", "old", "unused"],
        dryRun: true,
        check: true,
        json: true,
      },
    });
  });

  it("rejects repeated values except for exclusions", () => {
    expect(() => parseCliArgs(["status", "--cwd", "a", "--cwd=b"])).toThrow(/only once/);
    expect(() => parseCliArgs(["add", "ui", "--select=button", "--select", "card"])).toThrow(
      /only once/,
    );
  });

  it("lists each command once in the overview and keeps its options in local help", () => {
    const overview = cliUsage(["--help"]);
    expect(overview).not.toContain("--expect-plan");
    for (const [command, options] of Object.entries(supportedOptions)) {
      expect(
        overview.split("\n").filter((line) => line.startsWith("  " + command + " ")),
      ).toHaveLength(1);
      const help = cliUsage([command, "--help"]);
      const expected = ["cwd", "help", ...options].map((name) => "--" + name).sort();
      const listed = help
        .split("Options:\n")
        .at(-1)
        ?.match(/^  --[a-z-]+/gm);
      expect(listed?.map((flag) => flag.trim()).sort()).toEqual(expected);
      for (const shell of ["bash", "zsh"] as const) {
        const route = completionScript(shell)
          .split("\n")
          .find((line) => line.trimStart().startsWith(command + "|"));
        expect(route?.match(/--[a-z-]+/g)?.sort()).toEqual(expected);
      }
      expect(help.includes("--explain")).toBe(command === "update");
    }
  });

  it.each(["--dry-run", "--diff", "--check", "--explain", "--typecheck"])(
    "keeps %s read-only for candidates and reviewed plans",
    (flag) => {
      expect(cliUsage(["update", "--help"])).toContain("[" + flag + "]");
      const candidate = ["update", "--candidate", "release.json", "--registry", "@acme", "--json"];
      expect(parseCliArgs([...candidate, flag], false)).toMatchObject({
        flags: {
          dryRun: true,
          candidate: "release.json",
          ...(flag === "--explain" && { explain: true }),
        },
      });
      expect(() =>
        parseCliArgs(["update", flag, "--expect-plan", "a".repeat(64), "--yes"], false),
      ).toThrow(flag);
    },
  );

  it("only accepts compiler options on explicit read-only previews", () => {
    const add = ["add", "ui", "button"];
    expect(parseCliArgs([...add, "--typecheck", "--json", "--yes"], false)).toMatchObject({
      flags: { dryRun: true, typecheck: true },
    });
    expect(parseCliArgs(["update", "--tsconfig", "app.json", "--typecheck"], false)).toMatchObject({
      flags: { dryRun: true, typecheck: "app.json" },
    });
    expect(() => parseCliArgs([...add, "--tsconfig", "app.json"])).toThrow(/--typecheck/);
    expect(() => parseCliArgs(["track", "ui", "button", "--typecheck"])).toThrow(/Unsupported/);
  });

  it("only removes explicit component names and permits JSON previews", () => {
    expect(
      parseCliArgs(["remove", "card", "icon", "card", "--registry", "ui", "--dry-run", "--json"]),
    ).toMatchObject({
      command: "remove",
      flags: { components: ["card", "icon"], registry: "ui", dryRun: true, json: true },
    });
  });

  it.each([
    ["add ui --yes=false", /--yes/],
    ["add ui --overwrite=false", /--overwrite/],
    ["update --all=false", /--all/],
    ["list --cwd=", /value for --cwd/],
    ["add ui --select", /--select/],
    ["add ui --components=button", /--components/],
    ["add ui --select=card,", /names for --select/],
    ["add ui --all --select=button", /either --all/],
    ["add ui --explain", /Unsupported option/],
    ["update --merge --overwrite", /--merge or --overwrite/],
    ["update button --all", /either --all/],
    ["update --exclude=a,,b", /names for --exclude/],
    ["update button --exclude=old,button", /both update and exclude/],
    ["list source extra", /at most one/],
    ["list ui --offline --cache", /--cache.*--offline/],
    ["cache clear", /list or cache clean/],
    ["cache list ui", /list or cache clean/],
    ["validate", /Expected validate/],
    ["validate ui other", /Expected validate/],
    ["remove", /Expected remove/],
    ["remove card --all", /Unsupported option/],
    ["remove card --overwrite", /Unsupported option/],
    ["remove card --force", /Unsupported option/],
    ["pack src dest extra", /Expected pack/],
    ["demo --yes", /demo without options/],
    ["completion", /completion bash/],
    ["completion fish", /completion bash/],
    ["completion bash extra", /completion bash/],
    ["completion zsh --yes", /Unsupported option/],
    ["review roster", /--candidate/],
    ["review roster --candidate file --max-rows 0", /positive integer/],
    ["review roster --candidate file --max-rows 1 --format json", /Markdown only/],
    ["review roster --candidate file --format csv", /markdown\|json/],
    ["review roster --candidate file --yes", /Unsupported option/],
    ["unknown", /Unknown command/],
  ] as const)("rejects %s for the intended reason", (line, reason) => {
    expect(() => parseCliArgs(line.split(" "))).toThrow(reason);
  });
});

describe("guided CLI", () => {
  it.each([
    ["add", "registry.json", "button", "--diff"],
    ["track", "@shadcn/button", "--from", "HEAD"],
    ["update", "--merge", "--exclude", "card"],
    ["remove", "--", "--preview"],
  ])("normalizes preview %s to the existing dry run", (...args) => {
    const global = ["--json", "--cwd", "nested"];
    expect(parseCliArgs([...global, "preview", ...args], false)).toEqual(
      parseCliArgs([...global, "--dry-run", ...args], false),
    );
  });

  it.each(["init", "preview"])("rejects preview %s", (command) => {
    expect(() => parseCliArgs(["preview", command, "--yes"])).toThrow(/preview with/);
  });

  it("keeps plan approval separate from preview", () => {
    expect(() =>
      parseCliArgs(["preview", "update", "--expect-plan", "a".repeat(64), "--yes"]),
    ).toThrow(/without preview/);
  });

  it("keeps command help identical across forms", () => {
    for (const command of Object.keys(supportedOptions)) {
      expect(parseCliArgs(["help", command])).toBeNull();
      expect(cliUsage(["help", command])).toEqual(cliUsage([command, "--help"]));
    }
    expect(cliUsage(["preview", "update", "--help"])).toEqual(cliUsage(["help", "update"]));
    expect(cliUsage(["preview"])).toEqual(cliUsage(["help", "preview"]));
    expect(() => parseCliArgs(["help", "missing"])).toThrow(/help start/);
    expect(() => parseCliArgs(["help", "add", "button"])).toThrow(/help start/);
  });
});

it.each([
  ["add", "ui", "button", " "],
  ["add", " ", "button"],
  ["track", " ", "button"],
  ["conflicts", "add", "ui", "button", ""],
  ["remove", " "],
  ["conflicts", "update", "button", "--exclude=button"],
  ["list", " "],
  ["pack", " ", "out.json"],
  ["pack", "src", " "],
])("rejects incomplete or contradictory positional arguments for %s", (...args) => {
  expect(() => parseCliArgs(args)).toThrow(ValidationError);
});

it.each([
  { args: ["add", "ui", "button"], previews: ["dry-run", "diff", "typecheck"] },
  { args: ["track", "ui", "button"], previews: ["dry-run", "diff", "bases"] },
  { args: ["update"], previews: ["dry-run", "diff", "check", "explain", "typecheck"] },
  { args: ["remove", "button"], previews: ["dry-run"] },
])("allows JSON only on read-only paths for $args", ({ args, previews }) => {
  for (const flag of previews) {
    expect(parseCliArgs([...args, "--" + flag, "--yes", "--json"], false)).toMatchObject({
      flags: { dryRun: true, json: true },
    });
  }
  expect(() => parseCliArgs([...args, "--yes", "--json"], false)).toThrow(/dry-run/);
});

it.each([
  { args: ["cache", "list"], omitted: ["yes", "http-only"] },
  { args: ["cache", "clean"], omitted: ["json"] },
  { args: ["create", "registry", "foo"], omitted: ["type"] },
  { args: ["conflicts", "add", "ui", "button"], omitted: ["registry", "exclude", "merge"] },
  ...[
    ["config", "show"],
    ["config", "get", "x"],
    ["registry", "list"],
    ["registry", "get", "x"],
  ].map((args) => ({ args, omitted: ["yes", "dry-run"] })),
])("agrees with both shells on excluded flags for $args", ({ args, omitted }) => {
  const route = args.slice(0, 2).join(":");
  for (const flag of omitted) {
    const suffix =
      flag === "type" ? "=source" : flag === "registry" || flag === "exclude" ? "=test" : "";
    expect(() => parseCliArgs([...args, "--" + flag + suffix])).toThrow(ValidationError);
    for (const shell of ["bash", "zsh"] as const) {
      const line = completionScript(shell)
        .split("\n")
        .find((line) => line.trimStart().startsWith(route + "|"));
      expect(line).toBeDefined();
      expect(line).not.toContain("--" + flag);
    }
  }
});

it("keeps plugin type selection tied to an explicit plugin command in guided mode", () => {
  expect(() => parseCliArgs(["create", "--type", "source"], true, "false")).toThrow(
    ValidationError,
  );
  expect(parseCliArgs(["create", "plugin", "--type", "source"], true, "false")).toMatchObject({
    kind: "plugin",
    plugin: "source",
  });
});
