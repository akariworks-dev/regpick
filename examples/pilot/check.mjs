// Synthetic boundary checks only. These timings are not field results.
import assert from "node:assert/strict";
import { summarize, template } from "./measure.mjs";

const pilot = template();
assert.equal(summarize(pilot).outcome, "incomplete");
const blank = summarize(pilot);
for (const name of [
  "reductionPercent",
  "unexpectedWrites",
  "blocked",
  "shadcnBlocked",
  "regpickBlocked",
  "shadcnRepairs",
  "regpickRepairs",
  "missedOperations",
  "returned",
]) {
  assert.equal(blank[name], null, name);
}
assert.equal(blank.writeChecks, 0);
assert.equal(blank.repairPairs, 0);
assert.equal(blank.reviews, null);
assert.equal(blank.operationChecks, 0);
assert.equal(blank.followUps, 0);
const early = template();
const unfinished = early.teams[0].changes[0];
unfinished.shadcnCompleted = false;
assert.equal(summarize(early).outcome, "review");
assert.equal(summarize(early).blocked, 1);
assert.equal(summarize(early).regpickBlocked, null);
assert.equal(summarize(early).shadcnBlocked, 1);
unfinished.regpickCompleted = false;
assert.equal(summarize(early).blocked, 1);
assert.equal(summarize(early).regpickBlocked, 1);
unfinished.shadcnCompleted = unfinished.regpickCompleted = null;
early.teams[0].changes[0].unexpectedWrites = 1;
assert.equal(summarize(early).outcome, "stop");
assert.equal(summarize(early).unexpectedWrites, 1);
early.teams[0].changes[0].unexpectedWrites = 0;
early.teams[0].changes[0].missedOperations = 2;
assert.equal(summarize(early).outcome, "review");
assert.equal(summarize(early).unexpectedWrites, null);
assert.equal(summarize(early).missedOperations, 2);
for (const [index, team] of pilot.teams.entries()) {
  team.setupSeconds = 120 + index;
  team.returned = index !== 2;
  for (const change of team.changes)
    Object.assign(change, {
      shadcnCompleted: true,
      regpickCompleted: true,
      shadcnRepairs: 2,
      regpickRepairs: 0,
      shadcnSeconds: 100,
      regpickSeconds: 70,
      unexpectedWrites: 0,
      missedOperations: 0,
      suggestion: "none",
    });
}
const sample = pilot.teams[0].changes[0];
sample.suggestion = "edited";
sample.regpickSeconds = 1800;
const result = summarize(pilot);
assert.equal(result.outcome, "target_met");
assert.equal(result.pairedTimes, 30);
assert.equal(result.operationChecks, 30);
assert.equal(result.writeChecks, 30);
assert.equal(result.unexpectedWrites, 0);
assert.equal(result.missedOperations, 0);
assert.equal(result.blocked, 0);
assert.equal(result.regpickBlocked, 0);
assert.equal(result.shadcnBlocked, 0);
assert.equal(result.repairPairs, 30);
assert.equal(result.shadcnRepairs, 60);
assert.equal(result.regpickRepairs, 0);
assert.equal(result.returned, 2);
assert.equal(result.medianSetupSeconds, 121);
assert.equal(result.reductionPercent, 30);
assert.equal(result.suggestions.edited, 1);
sample.regpickRepairs = null;
const missing = summarize(pilot);
assert.equal(missing.outcome, "incomplete");
assert.equal(missing.repairPairs, 29);
assert.equal(missing.shadcnRepairs, null);
assert.equal(missing.regpickRepairs, null);
assert.equal(missing.pairedTimes, 30);
sample.regpickRepairs = -1;
assert.throws(() => summarize(pilot), /regpickRepairs/);
sample.regpickRepairs = 0;
const legacy = structuredClone(pilot);
legacy.version = 1;
delete legacy.reviews;
for (const team of legacy.teams) {
  for (const change of team.changes) {
    change.completed = true;
    for (const method of ["shadcn", "regpick"]) {
      delete change[method + "Completed"];
      delete change[method + "Repairs"];
    }
  }
}
assert.equal(summarize(legacy).outcome, "target_met");
assert(!("repairPairs" in summarize(legacy)));
legacy.teams[0].changes[0].completed = false;
assert.equal(summarize(legacy).outcome, "review");
assert.throws(() => summarize({ ...legacy, version: 2 }), /shadcnCompleted/);
const roster = template();
roster.reviews = [
  { affected: true, shadcn: true, regpick: false },
  { affected: true, shadcn: false, regpick: true },
  { affected: false, shadcn: false, regpick: true },
  { affected: false, shadcn: false, regpick: false },
  { affected: false, shadcn: true, regpick: null },
];
const partial = summarize(roster).reviews;
assert.equal(partial.expected, 5);
assert.equal(partial.regpick.checked, 4);
assert.equal(partial.regpick.missed, 1);
assert.equal(partial.regpick.missRatePercent, null);
assert.equal(partial.shadcn.missRatePercent, 50);
roster.reviews[4].regpick = false;
assert.deepEqual(summarize(roster).reviews.regpick, {
  checked: 5,
  missed: 1,
  falseAlarms: 1,
  missRatePercent: 50,
  falseAlarmRatePercent: 33.33,
});
roster.reviews = [{ affected: true, shadcn: true, regpick: true }];
assert.equal(summarize(roster).reviews.regpick.falseAlarmRatePercent, null);
assert.equal(summarize(roster).reviews.regpick.missRatePercent, 0);
roster.reviews[0].affected = null;
assert.equal(summarize(roster).reviews.regpick.missed, null);
roster.reviews[0].shadcn = "unknown";
assert.throws(() => summarize(roster), /reviews\[0\].shadcn/);
pilot.teams[0].returned = false;
assert.equal(summarize(pilot).outcome, "target_missed");
pilot.teams[0].returned = null;
assert.equal(summarize(pilot).outcome, "incomplete");
pilot.teams[0].returned = true;
for (const team of pilot.teams) for (const change of team.changes) change.regpickSeconds = 71;
assert.equal(summarize(pilot).outcome, "target_missed");
sample.shadcnSeconds = null;
assert.equal(summarize(pilot).outcome, "incomplete");
assert.equal(summarize(pilot).reductionPercent, null);
sample.regpickCompleted = false;
assert.equal(summarize(pilot).outcome, "review");
sample.unexpectedWrites = 1;
assert.equal(summarize(pilot).outcome, "stop");
sample.unexpectedWrites = -1;
assert.throws(() => summarize(pilot), /unexpectedWrites/);
assert.throws(() => summarize({ ...pilot, teams: [] }), /teams/);
const uneven = template();
uneven.teams[0].changes[0].first = "regpick";
assert.throws(() => summarize(uneven), /first/);
console.log("Pilot calculator verified with synthetic test cases.");
