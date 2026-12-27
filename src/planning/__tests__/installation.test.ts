import { useProject } from "@/__tests__/helpers/project.js";
import { applyOperation } from "@/application/apply.js";
import { withWriteSession, rejectPending } from "@/transactions/session.js";
import { openReview, prepareExecution } from "@/planning/installation.js";
import type { Installation, PreparedInstallation } from "../changes.js";
import { Effect } from "effect";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockPrompt } from "@/__tests__/helpers/integration.js";
import { computeHash } from "@/core/hash.js";
import { ConfigTag } from "@/configuration/port.js";
import { planComponent } from "@/domain/changeSet.js";
import { preparePackages } from "@/planning/packages.js";
import { planInstallation } from "../changes.js";
import { DEFAULT_CONFIG } from "@/domain/configModel.js";
import type { RegistryItem, ResolvedRegpickConfig } from "@/domain/models/index.js";
import { InputLayer } from "@/adapters/fs/snapshot.js";
import { ProjectLive } from "@/adapters/projectLayer.js";
import { PromptPort } from "@/interfaces/prompt/port.js";
import { approveDependencies } from "@/interfaces/cli/install.js";

const item: RegistryItem = {
  name: "button",
  type: "registry:component",
  sourceMeta: {},
  files: [
    { path: "old.ts", target: "old.ts" },
    { path: "new.ts", target: "new.ts" },
  ],
  dependencies: ["react"],
};
const cwdConfig: ResolvedRegpickConfig = { ...DEFAULT_CONFIG, plugins: [] };

describe("installation steps", () => {
  const project = useProject();
  let cwd: string;
  beforeEach(() => {
    cwd = project.cwd;
  });

  it("keeps candidate previews separate from reviewed updates and deferred adds", async () => {
    const change = planComponent("registry.json", item, undefined, [], [], "add", false);
    const session = {
      kind: "update" as const,
      previous: { components: {} },
      candidates: [change],
      selectedRoots: [change],
      lockHash: null,
    };
    const flags = { cwd, merge: true, offline: true };
    const candidate = { candidateId: "preview", externalDependencies: [] };
    await Effect.runPromise(
      Effect.gen(function* () {
        const preview = yield* openReview(flags, { ...session, candidate }).finish();
        expect(preview).toMatchObject({ stage: "candidate", candidate });
        expect(preview).not.toHaveProperty("packageExecution");
        expect(preview).not.toHaveProperty("planId");
        const reviewed = yield* openReview(flags, session).finish();
        expect(reviewed).toMatchObject({
          stage: "reviewed",
          planId: expect.stringMatching(/^[a-f0-9]{64}$/),
          saveBase: false,
          packageExecution: { kind: "offline" },
        });
        const draft = yield* planInstallation(cwd, session.previous, null, [change]);
        const prepared = yield* prepareExecution(
          {
            ...draft,
            stage: "unprepared",
            decisions: [],
            scope: { kind: "add", registry: "registry.json" },
          },
          { ...flags, saveBase: true },
        );
        expect(prepared).toMatchObject({ command: "add", stage: "reviewed", saveBase: true });
      }).pipe(
        Effect.provideService(ConfigTag, cwdConfig),
        Effect.provide(InputLayer),
        Effect.provide(ProjectLive),
      ),
    );
  });

  it("rejects malformed installation states before writing even without TypeScript", async () => {
    const draft = await Effect.runPromise(
      planInstallation(cwd, { components: {} }, null, []).pipe(
        Effect.provideService(ConfigTag, cwdConfig),
        Effect.provide(InputLayer),
        Effect.provide(ProjectLive),
      ),
    );
    const prepared = {
      ...draft,
      command: "add",
      stage: "reviewed",
      planId: computeHash("valid"),
      saveBase: false,
      allowOutside: false,
      packageExecution: { kind: "none", commands: [] },
      inputs: { files: {}, locations: {}, probes: {}, modules: [] },
    } satisfies PreparedInstallation;
    const candidate = { candidateId: "preview", externalDependencies: [] };
    // @ts-expect-error A candidate cannot be combined with a prepared execution.
    const mixed: Installation = { ...prepared, candidate };
    for (const pending of [
      draft,
      mixed,
      { ...prepared, stage: "candidate" },
      { ...prepared, planId: undefined },
      { ...prepared, command: "update" },
      { ...prepared, saveBase: undefined },
      ...[
        { kind: "install", manager: "npm", commands: [] },
        { kind: "offline", commands: [{ command: "npm", args: [] }] },
        { kind: "install", manager: "npm", commands: [{ command: "npm", args: [null] }] },
      ].map((packageExecution) => ({ ...prepared, packageExecution })),
    ]) {
      const operation = applyOperation({
        kind: "add",
        packages: "skip",
        pending: pending as PreparedInstallation,
      });
      await expect(
        Effect.runPromise(
          withWriteSession(cwd, rejectPending, operation).pipe(
            Effect.provide(InputLayer),
            Effect.provide(ProjectLive),
          ),
        ),
      ).rejects.toThrow("Invalid installation plan");
    }
  });

  it("detects the package manager once and plans commands for the approved manager", async () => {
    const prompt = createMockPrompt();
    const detect = vi.fn(() => true);
    const commands = [{ command: "custom", args: ["add", "react"] }];
    const buildInstallCommands = vi.fn(() => commands);
    const config: ResolvedRegpickConfig = {
      ...cwdConfig,
      plugins: [
        {
          type: "package-manager",
          apiVersion: 1,
          version: "1",
          name: "custom",
          detect,
          buildInstallCommands,
        },
      ],
    };
    const request = planComponent("registry.json", item, undefined, [], [], "add", false);
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const execution = yield* preparePackages(request.packages, { cwd }, []);
        const allowed = yield* approveDependencies(request.packages, { cwd }, execution);
        return { allowed, commands: execution.commands };
      }).pipe(
        Effect.provideService(ConfigTag, config),
        Effect.provideService(PromptPort, prompt),
        Effect.provide(InputLayer),
        Effect.provide(ProjectLive),
      ),
    );
    expect(detect).toHaveBeenCalledOnce();
    expect(prompt.confirmDependencyInstall).toHaveBeenCalledWith(["react"], [], "custom");
    expect(buildInstallCommands).toHaveBeenCalledWith(["react"], []);
    expect(result).toEqual({ allowed: "allow", commands });
  });
});
