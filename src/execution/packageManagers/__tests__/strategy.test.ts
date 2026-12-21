import { describe, expect, it } from "vitest";
import { builtIns, defaultManager } from "@/execution/packageManagers/strategy.js";

describe("package manager strategy", () => {
  it.each([
    ["npm", "install"],
    ["yarn", "add"],
    ["pnpm", "add"],
    ["bun", "add"],
  ])("builds %s commands in dependency order", (command, verb) => {
    const strategy = builtIns.find(({ name }) => name === command)!;
    expect(strategy.buildInstallCommands(["react"], ["@types/react"])).toEqual([
      { command, args: [verb, "react"] },
      { command, args: [verb, "-D", "@types/react"] },
    ]);
  });

  it("omits empty sections", () => {
    expect(defaultManager.buildInstallCommands([], [])).toEqual([]);
    expect(defaultManager.buildInstallCommands(["react"], [])).toEqual([
      { command: "npm", args: ["install", "react"] },
    ]);
  });
});
