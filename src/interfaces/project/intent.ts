import { ValidationError } from "@/core/errors.js";
import { add, inspection, name, parse, removal, tracking, validation } from "./inputs.js";
import type { CommandIntent } from "@/domain/models/intent.js";
import type { ProjectContext as Project } from "@/application/context.js";
type Query =
  | Extract<CommandIntent, { command: "list" | "validate" | "status" | "doctor" }>
  | (Extract<CommandIntent, { command: "add" | "track" | "remove" }> & {
      flags: { dryRun: true };
    });
export type ReadCommand = Query["command"];

// Construct a closed set of read-only intents. Caller options can never
// override the project, enable writes or opt into a package installation.
export function query({ cwd, offline }: Project, command: ReadCommand, input: unknown): Query {
  const flags = { cwd, json: true, offline };
  switch (command) {
    case "status":
      return { command, flags: { cwd, json: true } };
    case "doctor":
      return { command, flags: { cwd, json: true, ...parse(inspection, input) } };
    case "list":
      return { command, source: input === undefined ? undefined : parse(name, input), flags };
    case "validate": {
      const { registry, options } = parse(validation, input);
      if ((options.registry || options.components) && !options.format)
        throw new ValidationError({
          message: "Specify format shadcn to select a build namespace or components.",
        });
      return { command, source: registry, flags: { ...flags, ...options } };
    }
    case "add": {
      const { registry, components, diff, overwrite, portable, typecheck } = parse(add, input);
      return {
        command,
        source: registry,
        flags: {
          ...flags,
          components: [...components],
          diff,
          overwrite,
          portable,
          typecheck,
          dryRun: true,
        },
      };
    }
    case "track": {
      const { registry, components, from, diff, portable, bases } = parse(tracking, input);
      return {
        command,
        source: registry,
        flags: { ...flags, components: [...components], from, diff, portable, bases, dryRun: true },
      };
    }
    case "remove": {
      const { components, registry } = parse(removal, input);
      return {
        command,
        flags: { cwd, registry, components: [...new Set(components)], json: true, dryRun: true },
      };
    }
  }
}
