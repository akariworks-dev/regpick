import { execa } from "execa";
import { existsSync } from "node:fs";
import { useProject } from "../helpers/project.js";
import { beforeEach, expect, it } from "vitest";
import { completionScript } from "@/interfaces/cli/completion.js";
import { parseCliArgs } from "@/interfaces/cli/parser.js";
import { commandNames, supportedOptions } from "@/interfaces/cli/options.js";
import { readResult } from "../helpers/jsonResult.js";

const project = useProject("regpick completion");
const { attempt: run, files } = project;
beforeEach(() => project.write("regpick.config.mjs", 'throw new Error("config loaded")'));

it.each(["bash", "zsh"] as const)(
  "prints only the %s script without initializing a project",
  async (shell) => {
    const result = await run("completion", shell);
    expect(result.exitCode).toBe(0);
    expect(result.stdout + "\n").toBe(completionScript(shell));
    expect(result.stderr).toBe("");
    expect(await files()).toEqual(["regpick.config.mjs"]);
  },
);

it("documents supported shells and rejects unsupported output", async () => {
  const help = await run("help", "completion", "--json");
  expect(readResult(help.stdout).usage).toContain("completion <bash|zsh>");
  const result = await run("completion", "bash", "--json");
  expect(result.exitCode).toBe(1);
  expect(readResult(result.stdout).status).toBe("error");
});

it("suggests only unambiguous typos without executing them", async () => {
  for (const word of ["udpate", "updat", "upddate", "updite"])
    expect(() => parseCliArgs([word])).toThrow("Did you mean regpick update?");
  const result = await run("inti", "--yes");
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("Did you mean regpick init?");
  expect((await run("something-else")).stderr).not.toContain("Did you mean");
  expect(await files()).toEqual(["regpick.config.mjs"]);
});

for (const shell of ["bash", "zsh"] as const) {
  it.skipIf(!existsSync("/bin/" + shell))(
    `loads and completes contextually in ${shell}`,
    async () => {
      const script = completionScript(shell);
      const bash = shell === "bash";
      const setup = bash ? "" : 'compdef() { :; }\ncompadd() { shift; print -r -- "$@"; }';
      const probe = bash
        ? `COMP_WORDS=(regpick "$@")
    COMP_CWORD=$#
    _regpick
    echo "\${COMPREPLY[*]}"`
        : `words=(regpick "$@")
    CURRENT=$(( $# + 1 ))
    PREFIX="\${words[CURRENT]}"
    _regpick`;
      const input = `${setup}
${script}
probe() {
    ${probe}
}
probe ''
probe preview ''
probe preview update --
probe conflicts add --
probe --cwd 'a b' create plugin team --type ''
probe review apps.json --format ''
probe config set install.packageManager ''
probe cache list --
probe update '$(touch unexpected)' --
${Object.keys(supportedOptions)
  .map((command) => `probe ${command} --`)
  .join("\n")}
${bash ? "COMP_WORDBREAKS='='\nprobe review apps.json --format=j\nprobe review apps.json --format = j" : ""}
`;
      const { stdout, stderr } = await execa(
        "/bin/" + shell,
        bash ? ["--noprofile", "--norc"] : ["-f"],
        { cwd: project.cwd, input },
      );
      expect(stderr).toBe("");
      const lines = stdout.split("\n").map((line) => line.split(" "));
      expect(lines[0]).toEqual(commandNames);
      expect(lines[1]).toEqual(["add", "track", "update", "remove"]);
      expect(lines[2]).toContain("--merge");
      expect(lines[2]).not.toContain("--expect-plan");
      expect(lines[3]).not.toContain("--merge");
      expect(lines[4]).toEqual(["source", "transform", "resource"]);
      expect(lines[5]).toEqual(["markdown", "json"]);
      expect(lines[6]).toContain("pnpm");
      expect(lines[7]).toEqual(["--cwd", "--help", "--json"]);
      expect(lines[8]).toContain("--merge");
      for (const [i, options] of Object.values(supportedOptions).entries())
        expect(lines[9 + i]).toEqual(["--cwd", "--help", ...options.map((name) => "--" + name)]);
      if (bash) expect(lines.slice(-2)).toEqual([["json"], ["json"]]);
      expect(await files()).toEqual(["regpick.config.mjs"]);
    },
  );
}
