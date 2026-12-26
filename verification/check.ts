import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  check,
  compile,
  formatValue,
  parseConfig,
  type TraceStep,
  type CheckOptions,
  type Value,
} from "tla";

type StateGraph = NonNullable<CheckOptions["stateGraph"]>;
export type State = Record<string, Value>;
export type Step = { from: State; to: State; action: string };

export type Model = {
  name: string;
  dependency: string;
  original: string;
  actions: string[];
  minStates: number;
  witnesses: Record<string, string | boolean | number>[];
  // Each invariant must detect one specific fault in the imported module.
  controls: Record<string, string>;
  replay?: (steps: Step[]) => Promise<void>;
};

const actionName = (step: TraceStep) => step.label?.split(" line ")[0] ?? step.action ?? "Init";

function trace(steps: TraceStep[]) {
  return steps
    .map((step) => {
      const values = Object.entries(step.state).map(
        ([name, value]) => name + "=" + formatValue(value),
      );
      return actionName(step) + "  " + values.join(", ");
    })
    .join("\n");
}

export async function verify(model: Model) {
  const name = model.name;
  const source = readFileSync(new URL(`./models/${name}.tla.ts`, import.meta.url), "utf8");
  const invariants = Object.keys(model.controls);
  assert(invariants.length > 0, "A model needs at least one invariant with a control");
  assert(model.actions.length > 0 && model.minStates > 1, "Missing exploration requirements");
  assert(model.witnesses.length > 0, "Missing required scenarios");
  const functions =
    new Set(model.actions.map((signature) => signature.split("(")[0])).size + invariants.length;

  async function run(dependency: string, expected?: string) {
    const spec = await compile({
      source,
      fileName: `/verification/models/${name}.tla.ts`,
      files: new Map([[model.dependency, dependency]]),
    });
    const config = parseConfig(spec.config);
    assert.deepEqual(config.invariants.toSorted(), invariants.toSorted(), "Unexpected invariants");
    assert.deepEqual([...config.constraints, ...config.actionConstraints], [], "Restricted search");
    // TLA-ts 0.0.27 exposes these extra diagnostics at runtime. Fail closed
    // on an incompatible upgrade or a skipped, sampled or partial export.
    assert.deepEqual("notes" in spec && spec.notes, [], "Compiler notes");
    assert.deepEqual(
      "exportCounts" in spec && spec.exportCounts,
      { functions, called: functions, calledOnLiterals: 0, partlyChecked: 0 },
      "Incomplete exports",
    );

    const states = new Map<bigint, State>();
    const steps: Step[] = [];
    function remember(node: Parameters<StateGraph["addInitialState"]>[0]) {
      const id = node.getFingerprint();
      const known = states.get(id);
      if (known) return known;
      const state = node.getAlias();
      assert(state, "Missing model state");
      states.set(id, state);
      return state;
    }
    const result = await check({
      ...spec,
      seed: 1n,
      workers: 1,
      onProgress(event) {
        if (event.kind === "warning") throw new Error(event.text);
        if (event.kind === "endless-counter") throw new Error(`Unbounded counter: ${event.name}`);
      },
      stateGraph: expected
        ? undefined
        : {
            addInitialState: remember,
            addStep(current, next, action) {
              assert(action, "Unlabelled transition");
              steps.push({ from: remember(current), to: remember(next), action: action.signature });
            },
          },
    });
    if (result.failure)
      throw new Error(result.failure.message + "\n" + trace(result.failure.trace));
    if (result.status === "invariant-violation" && result.violation) {
      const { name: violated, trace: steps, traceFailure } = result.violation;
      if (
        violated !== expected ||
        traceFailure ||
        result.violation.hasReportedThrow ||
        result.additionalViolation ||
        steps.length < 2
      )
        throw new Error(`${name} violated ${violated}\n${trace(steps)}`);
      const path = steps.slice(1).map(actionName);
      console.log(`  Control caught by ${violated} after ${path.join(" → ")}`);
      return;
    }
    assert.equal(result.status, "success", result.violation?.message);
    assert(!expected, `Fault escaped detection: ${expected}`);
    assert(!result.violation && !result.additionalViolation, "Unexpected violation");
    assert.equal(result.queuedStates, 0, "Incomplete state graph");
    assert(
      result.distinctStates >= model.minStates,
      `Only ${result.distinctStates} states explored`,
    );
    assert.equal(states.size, result.distinctStates, "Incomplete graph capture");
    const actions = new Set(steps.map((step) => step.action));
    const reachable = [...states.values()];
    const missing = model.witnesses.filter(
      (witness) =>
        !reachable.some((state) =>
          Object.entries(witness).every(([key, value]) => state[key] === value),
        ),
    );
    assert.deepEqual(actions, new Set(model.actions), "Unexpected action coverage");
    assert.deepEqual(missing, [], "Required scenarios were unreachable");
    console.log(
      `${name}: ${result.distinctStates} states, ${actions.size} action variants, ${invariants.length} invariants`,
    );
    await model.replay?.(steps);
  }

  await run(model.original);
  for (const [invariant, fault] of Object.entries(model.controls)) {
    assert.notEqual(fault, model.original, `Missing fault for ${invariant}`);
    await run(fault, invariant);
  }
}
