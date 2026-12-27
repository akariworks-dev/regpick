// Pipe the update result to stdin and pass a local doctor result with --doctor.
// Only share the validated summary. Never upload either CLI result.
import { open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { reviewTable, summarizeCandidate, summarizeProject } from "regpick/review";

const { values } = parseArgs({
  options: {
    readiness: { type: "boolean" },
    "max-rows": { type: "string" },
    json: { type: "boolean" },
    doctor: { type: "string" },
    project: { type: "string" },
    owner: { type: "string" },
    export: { type: "boolean" },
    collect: { type: "string" },
    "candidate-id": { type: "string" },
  },
});

const readiness = values.readiness;
const expected = values["candidate-id"];
const maxRows = values["max-rows"] === undefined ? undefined : Number(values["max-rows"]);
if (readiness && !/^[0-9a-f]{64}$/.test(expected ?? ""))
  throw new Error("Readiness requires --candidate-id with the producer's SHA-256.");
if (readiness && !values.collect && !values.doctor)
  throw new Error("Pass --doctor with the local result or use --collect.");
if (values.json && (!readiness || values.export))
  throw new Error("Use --json for a readiness report, separately from --export.");
if (
  maxRows !== undefined &&
  (!readiness || values.json || values.export || !Number.isSafeInteger(maxRows) || maxRows < 1)
)
  throw new Error("Use --max-rows with a positive integer for readiness Markdown.");
const api = readiness ? await import("regpick/review") : undefined;

// Keep this single-file example dependency-free beyond regpick. In valid
// JSON each colon outside a string introduces one object member. A repeated
// key (even an escaped one) loses at least one member on a round trip.
function members(text) {
  let count = 0,
    quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ":") count++;
  }
  return count;
}
function parse(bytes) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const value = JSON.parse(text);
  if (members(text) !== members(JSON.stringify(value))) throw new Error("Duplicate JSON key.");
  return value;
}

async function aggregate(rosterFile) {
  let roster;
  try {
    roster = parse(await readFile(rosterFile));
  } catch {
    throw new Error("Expected a readable roster with unique JSON keys.");
  }
  if (!Array.isArray(roster) || !roster.length)
    throw new Error("Provide an array of expected projects.");
  const paths = new Set();
  const files = new Set();
  const projects = [];
  // Bound open files even for a large roster. Preserve the trusted input order.
  for (let start = 0; start < roster.length; start += 32) {
    const batch = await Promise.all(
      roster.slice(start, start + 32).map(async ({ project, owner, profile, artifact }) => {
        if (
          typeof project !== "string" ||
          typeof owner !== "string" ||
          typeof artifact !== "string" ||
          !artifact.trim()
        )
          throw new Error("Expected project, owner and artifact for each project.");
        const file = path.resolve(path.dirname(rosterFile), artifact);
        let handle, id, summary;
        try {
          if ((await stat(file)).isFile()) {
            handle = await open(file, "r");
            const info = await handle.stat({ bigint: true });
            if (info.ino !== 0n) id = String(info.dev) + "/" + info.ino;
            summary = parse(await handle.readFile());
          }
        } catch {
          // Retain a row for each unavailable or malformed response.
        } finally {
          await handle?.close();
        }
        if (paths.has(file) || (id && files.has(id)))
          throw new Error("Provide a distinct artifact for each project.");
        paths.add(file);
        if (id) files.add(id);
        return { project, owner, ...(readiness && { profile }), summary };
      }),
    );
    projects.push(...batch);
  }
  return projects;
}

async function fromCli() {
  const input = [];
  for await (const chunk of process.stdin) input.push(chunk);
  let result;
  try {
    result = parse(Buffer.concat(input));
  } catch {
    /* A missing or malformed response is unassessed. */
  }
  let doctor;
  try {
    if (values.doctor) doctor = parse(await readFile(values.doctor));
  } catch {
    // Still show upstream changes when the local check failed to produce JSON.
  }
  return [
    {
      project: values.project ?? "Current project",
      owner: values.owner ?? "Maintainers",
      summary: api
        ? api.summarizeReadiness(result, doctor)
        : result?.candidateId || expected
          ? summarizeCandidate(result, doctor)
          : summarizeProject(result, doctor),
    },
  ];
}

if (values.collect && (values.export || values.doctor))
  throw new Error("Use --collect separately from --doctor and --export.");
const projects = values.collect ? await aggregate(values.collect) : await fromCli();
const report = api
  ? api.evaluateReadiness(projects, expected)
  : reviewTable(projects, expected, {
      requireDoctor: true,
      requireExternalRevisions: values["candidate-id"] !== undefined,
    });
if (values.export) process.stdout.write(JSON.stringify(projects[0].summary) + "\n");
else if (values.json) process.stdout.write(JSON.stringify(report) + "\n");
else process.stdout.write(api ? api.renderReadinessMarkdown(report, { maxRows }) : report.markdown);
process.exitCode = report.ok ? 0 : 1;
