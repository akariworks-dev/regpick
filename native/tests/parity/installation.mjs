import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { bin, native, project, hash } from "./project.mjs";

test("native add, npm review, native apply and immutable portable originals", (t) => {
  const { write, cwd, run, compare } = project(t);
  const original = "first\nsecond\nthird\n";
  const incoming = "first\nsecond\nTHIRD\n";
  const registry = (content) => ({
    items: [
      {
        name: "dep",
        version: "1",
        files: [{ path: "one.ts", target: "file.ts", content }],
        dependencies: ["foo@^1.0"],
      },
      {
        name: "main",
        registryDependencies: ["dep"],
        files: [{ target: "b.ts", content: 'import "./file"' }],
      },
    ],
  });
  const apply = (...args) => {
    const cmd = run(native, ...args, "--yes", "--no-install");
    assert.equal(cmd.status, 0, cmd.stderr);
  };
  write("lib.json", registry(original));
  compare("update", "--check");
  compare("add", "lib.json", "main", "--diff", "--portable");
  compare("preview", "add", "lib.json", "--all");
  assert.deepEqual(readdirSync(cwd), ["lib.json"]);
  apply("add", "lib.json", "main", "--portable");
  compare("doctor", "--bases");
  compare("update", "--dry-run");
  compare("status");
  assert.equal(readFileSync(join(cwd, ".regpick", "bases", hash(original)), "utf8"), original);
  write("file.ts", "FIRST\nsecond\nthird\n");
  write("lib.json", registry(incoming));
  compare("conflicts", "update", "--check");
  compare("conflicts", "update", "--check", "--merge");
  compare("update", "--diff", "--check", "--explain");
  compare("update", "main", "--diff", "--merge", "--no-install");
  const review = () =>
    JSON.parse(
      run(process.execPath, bin, "update", "--merge", "--no-install", "--diff", "--json").stdout,
    );
  const plan = review();
  assert.equal(plan.components[0].files.details[0].action, "merge");
  const lock = readFileSync(join(cwd, "regpick.lock.json"));
  write("file.ts", "FIRST v2\nsecond\nthird\n");
  const stale = run(
    native,
    "update",
    "--merge",
    "--no-install",
    "--yes",
    "--expect-plan",
    plan.planId,
  );
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /no longer matches/);
  assert.deepEqual(readFileSync(join(cwd, "regpick.lock.json")), lock);
  assert.equal(existsSync(join(cwd, ".regpick", "bases", hash(incoming))), false);
  apply("update", "--merge", "--expect-plan", review().planId);
  assert.equal(readFileSync(join(cwd, "file.ts"), "utf8"), "FIRST v2\nsecond\nTHIRD\n");
  assert.equal(readFileSync(join(cwd, ".regpick", "bases", hash(incoming)), "utf8"), incoming);
  compare("status");
  compare("update", "--check", "--merge");
  assert.equal(existsSync(join(cwd, ".regpick-journal.json")), false);
});

test("nested sources, aliases, host imports, packages and scoped updates share approval evidence", (t) => {
  const { write, cwd, run, compare } = project(t);
  mkdirSync(join(cwd, "reg"));
  write("regpick.config.json", {
    registry: { sources: { lib: "./reg" } },
    resolve: { aliases: { "@/": "./", "@/nested/": "./host/" } },
  });
  write("package.json", { name: "fixture", devDependencies: { react: "^19" } });
  write("reg/registry.json", [
    { name: "a", path: "nested.json" },
    {
      name: "b",
      files: [{ target: "b.ts", content: "export {a} from './a.js';" }],
      registryDependencies: ["a"],
    },
  ]);
  const nested = ["@org/pkg@^2", "react@^18 || ^19"];
  write("reg/nested.json", {
    name: "internal",
    files: [{ path: "one.ts", target: "a.ts" }],
    dependencies: nested,
  });
  write("reg/one.ts", "export const a = 1;\n");
  compare("add", "lib", "b", "--diff");
  const installed = run(native, "add", "lib", "b", "--save-base", "--yes", "--no-install");
  assert.equal(installed.status, 0, installed.stderr);
  compare("doctor", "--bases");
  write("reg/nested.json", {
    name: "internal",
    files: [{ path: "one.ts", target: "a.ts" }],
    dependencies: [...nested, "other@~2.1"],
    devDependencies: ["test@2"],
  });
  write("reg/one.ts", "export { a } from '@/nested/lib.js';\n");
  compare("update", "--registry", "lib", "a", "--check");
  mkdirSync(join(cwd, "host"));
  write("host/lib.ts", "export const a = 2;\n");
  write("yarn.lock", "# unchanged\n");
  compare("update", "--registry", "lib", "a", "--check", "--diff", "--explain");
  compare("update", "--exclude", "b", "--no-install", "--diff");
  compare("update", "--registry", "lib", "--exclude", "a", "--dry-run");
  compare("update", "b", "--offline", "--merge", "--diff");
  const plan = JSON.parse(run(native, "update", "a", "--dry-run", "--json", "--no-install").stdout);
  assert.match(plan.planId, /^[a-f0-9]{64}$/);
  const command = run(
    process.execPath,
    bin,
    "update",
    "a",
    "--expect-plan",
    plan.planId,
    "--no-install",
    "--yes",
  );
  assert.equal(command.status, 0, command.stderr);
  assert.equal(readFileSync(join(cwd, "a.ts"), "utf-8"), "export { a } from './host/lib.js';\n");
});

test("add protects untracked files, skips orphan dependencies and refuses incomplete plans", (t) => {
  const { write, cwd, compare, run } = project(t);
  const dep = { name: "dep", files: [{ target: "dep.ts", content: "export {}" }] };
  const app = {
    name: "app",
    registryDependencies: ["dep"],
    files: [{ target: "app.ts", content: "export {}" }],
  };
  write("lib.json", [app, dep]);
  write("app.ts", "untracked");
  compare("add", "lib.json", "--all", "--diff");
  compare("conflicts", "add", "lib.json", "app", "--check");
  const stopped = run(native, "add", "lib.json", "app", "--yes");
  assert.equal(stopped.status, 1);
  assert.equal(existsSync(join(cwd, "dep.ts")), false);
  write("regpick.config.json", { install: { overwritePolicy: "skip" } });
  compare("add", "lib.json", "app", "--diff");
  const skip = run(native, "add", "lib.json", "app", "--yes");
  assert.equal(skip.status, 0, skip.stderr);
  assert.equal(existsSync(join(cwd, "dep.ts")), false);
  compare("add", "lib.json", "app", "--overwrite", "--diff");
  write("lib.json", [{ ...app, registryDependencies: ["x"] }]);
  compare("add", "lib.json", "app", "--dry-run");
  write("lib.json", [app, { ...dep, registryDependencies: ["app"] }]);
  compare("add", "lib.json", "--all", "--diff");
  write("lib.json", [{ ...dep, dependencies: ["-D"] }]);
  compare("add", "lib.json", "--all", "--dry-run");
  write("lib.json", [{ ...dep, dependencies: ["x@1", "x@2"] }]);
  compare("add", "lib.json", "--all", "--dry-run");
  compare("conflicts", "add", "lib.json", "dep");
});

test("candidate comparison is local, immutable and never an apply ID", (t) => {
  const { write, cwd, compare, run } = project(t);
  const original = "a";
  write("a.ts", original);
  const record = {
    name: "a",
    installedAt: "today",
    source: "https://registry.invalid/test",
    version: "1",
    registryDependencies: [],
    files: [{ path: "a.ts", hash: hash(original) }],
  };
  write("regpick.lock.json", { lockfileVersion: 5, components: { a: record } });
  const args = [
    "update",
    "--offline",
    "--registry",
    record.source,
    "--candidate",
    "candidate.json",
  ];
  write("candidate.json", [{ name: "a", version: "2", files: [{ target: "a.ts", content: "b" }] }]);
  compare(...args, "--diff", "--explain");
  const preview = JSON.parse(run(native, ...args, "--json", "--check").stdout);
  assert.equal(preview.planId, undefined);
  assert.equal(preview.status, "updates_available");
  assert.equal(run(native, ...args, "--yes").status, 1);
  assert.equal(readFileSync(join(cwd, "a.ts"), "utf8"), original);
  write("candidate.json", [
    { name: "a", files: [{ url: "https://registry.invalid/file", content: "inline" }] },
  ]);
  compare(...args, "--diff");
  write("candidate.json", '[{"name":"a","name":"b","files":[]}]');
  compare(...args, "--check");
});

test("terminal line positions stay out of JSON, JSX hints cannot resolve conflicts or approve a write", (t) => {
  const { write, cwd, run, compare } = project(t);
  const base =
    'export function Button(props: Props) {\n  return <button type="button" {...props} />;\n}\n';
  const local = base.replace("{...props}", 'className="px-5" {...props}');
  const incoming = base.replace("<button ", '<button data-slot="button" ');
  const manifest = (content) =>
    write("registry.json", {
      name: "button",
      files: [{ path: "button.tsx", target: "button.tsx", content }],
    });
  manifest(base);
  assert.equal(run(native, "add", "registry.json", "button", "--portable", "--yes").status, 0);
  const lock = readFileSync(join(cwd, "regpick.lock.json"));
  write("button.tsx", local);
  manifest(incoming);
  const args = ["update", "button", "--merge"];
  compare(...args, "--dry-run");
  compare(...args, "--diff");
  const preview = (flag) => JSON.parse(run(native, ...args, flag, "--json").stdout);
  const detail = preview("--diff"),
    short = preview("--dry-run");
  assert.equal(detail.planId, short.planId);
  assert.ok(detail.planId);
  assert.deepEqual(short.components[0].files.details[0], {
    action: "conflict",
    path: "button.tsx",
    mergeIssue: "overlap",
  });
  const hint = detail.components[0].files.details[0].suggestion;
  assert.equal(hint.decision, "review_only");
  assert.equal(
    hint.openingTag,
    '<button data-slot="button" type="button" className="px-5" {...props} />',
  );
  const report = run(native, ...args, "--diff");
  assert.match(
    report.stdout,
    /Local +changed line 2\n +Registry +changed line 2\n +Comparison only/,
  );
  assert.match(report.stdout, /JSX suggestion for review only/);
  assert.match(report.stdout, /Update blocked by 1 file conflict/);
  assert.doesNotMatch(report.stdout, /Plan ID/);
  const blocked = run(native, ...args, "--yes", "--expect-plan", detail.planId);
  assert.equal(blocked.status, 1, blocked.stdout);
  assert.match(blocked.stderr, /overlapping edits/);
  assert.equal(readFileSync(join(cwd, "button.tsx"), "utf8"), local);
  assert.deepEqual(readFileSync(join(cwd, "regpick.lock.json")), lock);
});
test("merge review coalesces adjacent edits and suppresses ambiguous positions", (t) => {
  const { write, run } = project(t);
  const sample = (base, local, next) => {
    const registry = (content) =>
      write("sample.json", { name: "item", files: [{ target: "sample.txt", content }] });
    registry(base);
    const add = run(native, "add", "sample.json", "item", "--portable", "--yes", "--overwrite");
    assert.equal(add.status, 0, add.stderr);
    write("sample.txt", local);
    registry(next);
    const report = run(native, "update", "--merge", "--diff");
    assert.equal(report.status, 0, report.stderr);
    return report.stdout;
  };
  const review = sample("a\nb\nc\nd\ne\n", "a\nB\nC\nd\ne\n", "a\nb\nc\nd\ne\nf\n");
  assert.match(
    review,
    /Local +changed lines 2–3\n +Registry +inserted 1 line after line 5\n +Proposed merge/,
  );
  assert.match(review, /Plan ID [a-f0-9]{64}/);
  assert.match(sample("a\na\n", "a\n", "a\nA\n"), /ambiguous line positions/);
});

test("diff uses npm's line choices across repeats, adjacent context, CRLF and absent final newlines", (t) => {
  const { write, compare, run } = project(t);
  let seed = 16;
  const pick = (n) => {
    seed = (seed * 48271) % 2147483647;
    return seed % n;
  };
  const lines = ["a\n", "b\n", "c\n", "a\n", "x\n", "z\n", "f\r\n", "\n", "✨\n", "d\n"];
  const text = () =>
    Array.from({ length: pick(32) }, () => lines[pick(lines.length)]).join("") +
    (pick(3) === 0 ? "x" : "");
  const pairs = Array.from({ length: 192 }, () => [text(), text()]);
  for (const gap of [5, 6, 7, 8]) {
    const context = "repeat\r\n".repeat(gap);
    pairs.push(["old\n" + context + "old", "new\n" + context + "new"]);
  }
  pairs.push(["", "new"], ["old", ""], ["one\nsame\nsame\nlast", "one\nsame\nlast\n"]);
  const files = pairs.map(([old, content], i) => {
    const target = "text" + i + ".txt";
    write(target, old);
    return { target, content };
  });
  write("catalog.json", { name: "texts", files });
  const args = ["add", "catalog.json", "--all", "--diff"];
  compare(...args);
  const view = JSON.parse(run(native, ...args, "--json").stdout);
  assert.equal(
    view.components[0].files.details.filter((x) => typeof x.diff === "string").length,
    files.length,
  );
});

test("ambiguous three-way merges agree on conflicts, patches and approval IDs", (t) => {
  const { write, compare, run, cwd } = project(t);
  const alphabet = ["a\n", "a\n", "b\n", "c\n", "z\r\n", "✨\n"];
  let state = 0x611;
  const pick = (size) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 8) % size;
  };
  const sample = () => alphabet[pick(alphabet.length)];
  const change = (base, offset) => {
    const next = [...base];
    for (let k = 0; k < 3; k++) {
      const index = pick(next.length + 1);
      next.splice(index, pick(3), ...Array.from({ length: pick(3) }, sample));
    }
    next.splice(offset === 0 ? 0 : next.length, 0, offset === 0 ? "local\n" : "incoming\n");
    return next.join("");
  };
  const cases = Array.from({ length: 128 }, (_, i) => {
    const lines = Array.from({ length: 4 + pick(25) }, sample);
    return {
      target: "item" + i + ".txt",
      base: lines.join(""),
      local: change(lines, 0),
      incoming: change(lines, 1),
    };
  });
  const catalog = (key) =>
    write("catalog.json", {
      name: "items",
      files: cases.map((entry) => ({ target: entry.target, content: entry[key] })),
    });
  catalog("base");
  const add = run(native, "add", "catalog.json", "--all", "--portable", "--no-install", "--yes");
  assert.equal(add.status, 0, add.stderr);
  for (const { target, local } of cases) write(target, local);
  catalog("incoming");
  const args = ["update", "--diff", "--merge", "--no-install"];
  compare(...args);
  const report = JSON.parse(run(native, ...args, "--json").stdout);
  const actions = new Set(report.components[0].files.details.map((file) => file.action));
  assert.deepEqual(actions, new Set(["merge", "conflict"]));
  // Compare the v0.99 terminal-only review separately from the v1 JSON
  // result. Offsets refer to each side of the patch after earlier edits.
  const review = ({ status, stdout, stderr }) => {
    assert.equal(status, 0, stderr);
    return stdout
      .split("\n")
      .filter((line) =>
        /^\s*(?:conflict\s+item|Overlap |Adjacent edits |Same insertion point |Ambiguous alignment |Also review |\+\d+ more conflict site|Several alignments|A line count|Review the whole file)/.test(
          line,
        ),
      )
      .map((line) => line.trim());
  };
  const expected = review(run(process.execPath, bin, ...args));
  assert.ok(expected.length > 100);
  assert.deepEqual(review(run(native, ...args)), expected);
  assert.equal(typeof report.planId, "string");
  for (const { target, local } of cases)
    assert.equal(readFileSync(join(cwd, target), "utf8"), local);
});

test("the normal CLI cannot be interrupted by Cargo test settings", (t) => {
  const { cwd, write } = project(t);
  write("lib.json", [{ name: "a", files: [{ target: "a.ts", content: "kept" }] }]);
  const args = ["add", "lib.json", "a", "--yes"];
  const { status, stderr } = spawnSync(native, args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      REGPICK_CACHE_DIR: join(cwd, "..", "cache"),
      REGPICK_NATIVE_CRASH_TEST: JSON.stringify({
        args,
        interrupt: { stop: "write_journal", action: "exit" },
      }),
    },
  });
  assert.equal(status, 0, stderr);
  assert.equal(readFileSync(join(cwd, "a.ts"), "utf8"), "kept");
  assert.ok(existsSync(join(cwd, "regpick.lock.json")));
  assert.ok(!existsSync(join(cwd, ".regpick-journal.json")));
  assert.ok(!existsSync(join(cwd, ".regpick-lock")));
});
test("merge byte limits preserve plan IDs and distinguish a missing or damaged original", (t) => {
  const { write, cwd, run, compare } = project(t);
  const bytes = 1024 * 1024;
  const exact = "Ż".repeat(bytes / 2);
  const longer = exact + "!";
  const options = ["update", "--merge", "--dry-run"];
  mkdirSync(join(cwd, ".regpick", "bases"), { recursive: true });
  write("lib.json", { name: "asset", files: [{ target: "asset.txt", content: "incoming" }] });
  for (const [before, local, expected] of [
    [exact, "edited", "overlap"],
    [longer, "edited", "too_large"],
    ["original", exact, "overlap"],
    ["original", longer, "too_large"],
    [null, longer, "missing_base"],
  ]) {
    const key = hash(before ?? "absent");
    if (before) write(".regpick/bases/" + key, before);
    write("asset.txt", local);
    write("regpick.lock.json", {
      lockfileVersion: 5,
      components: {
        asset: {
          name: "asset",
          source: "lib.json",
          installedAt: "today",
          portableBases: true,
          files: [{ path: "asset.txt", hash: key }],
        },
      },
    });
    compare(...options);
    const report = JSON.parse(run(native, ...options, "--json").stdout);
    assert.equal(report.components[0].files.details[0].mergeIssue, expected);
    if (before === longer) {
      // The part beyond the merge budget still participates in validation.
      write(".regpick/bases/" + key, exact + "?");
      compare(...options);
      assert.match(run(native, ...options).stderr, /Checksum mismatch/);
    }
    assert.equal(readFileSync(join(cwd, "asset.txt"), "utf8"), local);
  }
});
