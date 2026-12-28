// Offline comparison for three teams, with ten paired changes per team.
// Unknowns stay null. Never infer a pass from missing timing or safety data.
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export function template() {
  return {
    version: 2,
    reviews: [],
    teams: Array.from({ length: 3 }, (_, team) => ({
      setupSeconds: null,
      returned: null,
      changes: Array.from({ length: 10 }, (_, i) => ({
        first: (i + team) % 2 ? "regpick" : "shadcn",
        shadcnCompleted: null,
        regpickCompleted: null,
        shadcnSeconds: null,
        regpickSeconds: null,
        shadcnRepairs: null,
        regpickRepairs: null,
        unexpectedWrites: null,
        missedOperations: null,
        suggestion: null,
      })),
    })),
  };
}

function check(condition, label) {
  if (!condition) throw new Error("Invalid pilot field " + label + ".");
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Registry maintainers predeclare one anonymous row per application and
// release. Count a missing answer separately from a negative assessment.
function reviewSummary(rows) {
  check(Array.isArray(rows), "reviews");
  if (!rows.length) return null;
  for (const [i, row] of rows.entries()) {
    for (const key of ["affected", "shadcn", "regpick"])
      check(row?.[key] === null || typeof row?.[key] === "boolean", `reviews[${i}].${key}`);
  }
  const affected = rows.filter((row) => row.affected === true).length;
  const unaffected = rows.filter((row) => row.affected === false).length;
  function assess(method) {
    const known = rows.filter((row) => row.affected !== null && row[method] !== null);
    const missed = known.filter((row) => row.affected && !row[method]).length;
    const alarms = known.filter((row) => !row.affected && row[method]).length;
    const complete = known.length === rows.length;
    const rate = (n, total) => (complete && total ? Number(((100 * n) / total).toFixed(2)) : null);
    return {
      checked: known.length,
      missed: complete || missed ? missed : null,
      falseAlarms: complete || alarms ? alarms : null,
      missRatePercent: rate(missed, affected),
      falseAlarmRatePercent: rate(alarms, unaffected),
    };
  }
  return {
    expected: rows.length,
    affected,
    unaffected,
    shadcn: assess("shadcn"),
    regpick: assess("regpick"),
  };
}

export function summarize(pilot) {
  check([1, 2].includes(pilot?.version), "version");
  check(Array.isArray(pilot.teams) && pilot.teams.length === 3, "teams");
  const detailed = pilot.version === 2;
  const seconds = (n) => Number.isSafeInteger(n) && n > 0;
  const count = (n) => Number.isSafeInteger(n) && n >= 0;
  const decision = (value) => typeof value === "boolean";
  const fields = detailed
    ? {
        shadcnCompleted: decision,
        regpickCompleted: decision,
        shadcnRepairs: count,
        regpickRepairs: count,
      }
    : { completed: decision };
  const shadcnCounts = { blocked: 0, repairs: 0 };
  const regpickCounts = { blocked: 0, repairs: 0 };
  let repairPairs = 0;
  const suggestions = { none: 0, accepted: 0, edited: 0, rejected: 0 };
  const baseline = [],
    regpick = [],
    setup = [];
  let reported = 0,
    blocked = 0,
    completionChecks = 0,
    writeChecks = 0,
    operationChecks = 0,
    returned = 0,
    followUps = 0,
    unexpectedWrites = 0,
    missedOperations = 0;
  for (const [t, team] of pilot.teams.entries()) {
    const id = "teams[" + t + "]";
    check(Array.isArray(team?.changes) && team.changes.length === 10, id + ".changes");
    check(team.setupSeconds === null || count(team.setupSeconds), id + ".setupSeconds");
    check(team.returned === null || decision(team.returned), id + ".returned");
    if (team.setupSeconds !== null) setup.push(team.setupSeconds);
    if (team.returned !== null) followUps++;
    if (team.returned) returned++;
    let first = 0;
    for (const [i, row] of team.changes.entries()) {
      const field = id + ".changes[" + i + "]";
      check(["shadcn", "regpick"].includes(row?.first), field + ".first");
      if (row.first === "regpick") first++;
      for (const [key, valid] of Object.entries({
        ...fields,
        shadcnSeconds: seconds,
        regpickSeconds: seconds,
        unexpectedWrites: count,
        missedOperations: count,
        suggestion: (v) => typeof v === "string" && Object.hasOwn(suggestions, v),
      }))
        check(row[key] === null || valid(row[key]), field + "." + key);
      const outcomes = detailed ? [row.shadcnCompleted, row.regpickCompleted] : [row.completed];
      const incomplete = outcomes.includes(null);
      const failed = outcomes.includes(false);
      if (!incomplete) completionChecks++;
      if (failed) blocked++;
      if (detailed) {
        if (row.shadcnCompleted === false) shadcnCounts.blocked++;
        if (row.regpickCompleted === false) regpickCounts.blocked++;
        if (row.shadcnRepairs !== null && row.regpickRepairs !== null) {
          repairPairs++;
          shadcnCounts.repairs += row.shadcnRepairs;
          regpickCounts.repairs += row.regpickRepairs;
          check(count(shadcnCounts.repairs) && count(regpickCounts.repairs), field + ".repairs");
        }
      }
      if (row.unexpectedWrites !== null) {
        writeChecks++;
        unexpectedWrites += row.unexpectedWrites;
      }
      if (row.missedOperations !== null) {
        operationChecks++;
        missedOperations += row.missedOperations;
      }
      if (row.suggestion !== null) suggestions[row.suggestion]++;
      if (
        incomplete ||
        row.unexpectedWrites === null ||
        row.missedOperations === null ||
        row.suggestion === null
      )
        continue;
      if (!failed) {
        if (row.shadcnSeconds === null || row.regpickSeconds === null) continue;
        baseline.push(row.shadcnSeconds);
        regpick.push(row.regpickSeconds);
      }
      reported++;
    }
    check(first === 5, id + ".first");
  }
  const timed = baseline.length === 30;
  const before = timed ? median(baseline) : null;
  const after = timed ? median(regpick) : null;
  const reduction = timed ? (before - after) / before : null;
  const complete =
    reported === 30 && followUps === 3 && setup.length === 3 && (!detailed || repairPairs === 30);
  let outcome = "incomplete";
  if (unexpectedWrites) outcome = "stop";
  else if (missedOperations || blocked) outcome = "review";
  else if (complete)
    outcome = timed && reduction >= 0.3 && returned >= 2 ? "target_met" : "target_missed";
  return {
    outcome,
    reported,
    pairedTimes: baseline.length,
    completionChecks,
    blocked: completionChecks === 30 || blocked ? blocked : null,
    ...(detailed && {
      shadcnBlocked: completionChecks === 30 || shadcnCounts.blocked ? shadcnCounts.blocked : null,
      regpickBlocked:
        completionChecks === 30 || regpickCounts.blocked ? regpickCounts.blocked : null,
      repairPairs,
      shadcnRepairs: repairPairs === 30 ? shadcnCounts.repairs : null,
      regpickRepairs: repairPairs === 30 ? regpickCounts.repairs : null,
      reviews: reviewSummary(pilot.reviews),
    }),
    medianSetupSeconds: setup.length === 3 ? median(setup) : null,
    medianShadcnSeconds: before,
    medianRegpickSeconds: after,
    reductionPercent: timed ? Number((reduction * 100).toFixed(2)) : null,
    writeChecks,
    unexpectedWrites: writeChecks === 30 || unexpectedWrites ? unexpectedWrites : null,
    operationChecks,
    missedOperations: operationChecks === 30 || missedOperations ? missedOperations : null,
    suggestions,
    returned: followUps === 3 || returned ? returned : null,
    followUps,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file] = process.argv.slice(2);
  if (!file) throw new Error("Supply --template or a local pilot JSON file.");
  const report =
    file === "--template" ? template() : summarize(JSON.parse(await readFile(file, "utf8")));
  console.log(JSON.stringify(report, null, 2));
}
