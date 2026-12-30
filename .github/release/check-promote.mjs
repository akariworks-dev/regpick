// Release checks have no token, network or live npm writes.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { dependencies } from "../../native/manifest.mjs";
import { audit, metadata, registry } from "./archive.mjs";
import { expectedFiles } from "./artifacts.mjs";
import { checkSource, promote } from "./promote.mjs";

const version = "0.100.0";
const items = expectedFiles(version).map((item) => ({ ...item, version }));
const main = items.at(-1);
const [first, second] = items;
const bytes = (item) => Buffer.from(item.file);
const hash = (data, name, encoding) => createHash(name).update(data).digest(encoding);
const latest = registry + "/regpick/latest";
const firstIndex = registry + "/@artur-wojtowicz%2fregpick-linux-x64-gnu";

function fake() {
  const values = new Map([[latest, JSON.stringify({ version: "0.99.1" })]]);
  const writes = [];
  function record(item, data = bytes(item)) {
    const { name, version } = item;
    const tarball = registry + "/" + name + "/-/" + name.split("/").at(-1) + "-" + version + ".tgz";
    values.set(tarball, data);
    const pkg = {
      name,
      version,
      regpickNative: 1,
      dist: { tarball, integrity: "sha512-" + hash(data, "sha512", "base64") },
      ...(name === "regpick" ? { optionalDependencies: dependencies(version) } : {}),
    };
    values.set(metadata(name, version), JSON.stringify(pkg));
    values.set(
      registry + "/" + name.replace("/", "%2f"),
      JSON.stringify({ versions: { [version]: pkg } }),
    );
    if (name === "regpick") values.set(latest, JSON.stringify(pkg));
    return tarball;
  }
  return {
    values,
    writes,
    record,
    get: async (url) => {
      if (!values.has(url)) throw Object.assign(new Error("Missing " + url), { status: 404 });
      return values.get(url);
    },
    read: bytes,
    publish: (item) => {
      writes.push(item);
      return record(item);
    },
    wait: () => assert.fail("Unexpected delay"),
  };
}

test("only successful main builds on this repository and commit are eligible", () => {
  const repository = { full_name: "owner/name" };
  const run = {
    path: ".github/workflows/pull-request.yml",
    repository,
    head_repository: repository,
    head_sha: "reviewed",
    head_branch: "main",
    event: "push",
    conclusion: "success",
  };
  const check = (changes) => checkSource({ ...run, ...changes }, "reviewed", repository.full_name);
  check({});
  for (const change of [
    { path: "another.yml" },
    { repository: { full_name: "fork" } },
    { head_repository: { full_name: "fork" } },
    { head_sha: "stale" },
    { head_branch: "topic" },
    { event: "pull_request" },
    { conclusion: "failure" },
  ])
    assert.throws(() => check(change));
});

test("publish the five native packages first and resume only the missing archives", async () => {
  const state = fake();
  assert.equal(items.length, 6);
  assert.equal(main.name, "regpick");
  state.record(first);
  await promote(items, state);
  assert.deepEqual(state.writes, items.slice(1));
  await promote(items, state);
  assert.deepEqual(state.writes, items.slice(1));
});

test("refuse conflicts, partial sets and a backwards latest before any write", async () => {
  for (const setup of [
    (state) => state.record(main, Buffer.from("other archive")),
    (state) => state.record(second, Buffer.from("other binary")),
    (state) => state.values.delete(state.record(second)),
    (state) => {
      state.record(first);
      state.values.set(firstIndex, JSON.stringify({ versions: {} }));
    },
    (state) => {
      state.record(first);
      const index = JSON.parse(state.values.get(firstIndex));
      index.versions[version].dist.integrity = "unexpected";
      state.values.set(firstIndex, JSON.stringify(index));
    },
    (state) => state.values.set(latest, JSON.stringify({ version: "0.100.1" })),
    (state) => state.values.set(latest, JSON.stringify({ version })),
    (state) => {
      state.get = async (url) => {
        if (url === latest) return state.values.get(url);
        throw Object.assign(new Error("Forbidden"), { status: 403 });
      };
    },
  ]) {
    const state = fake();
    setup(state);
    await assert.rejects(promote(items, state));
    assert.deepEqual(state.writes, []);
  }
  const state = fake();
  for (const partial of [items.slice(1), items.toReversed(), items.concat([main])])
    await assert.rejects(promote(partial, state));
  assert.deepEqual(state.writes, []);
});

test("wait for npm to process a new package without repeating the upload", async () => {
  const state = fake();
  const publish = state.publish;
  let elapsed = 0;
  state.publish = (item) => {
    if (item === first) state.writes.push(item);
    else publish(item);
  };
  state.wait = (ms) => {
    assert.deepEqual(state.writes, [first]);
    elapsed += ms;
    if (elapsed >= 3 * 60_000) state.record(first);
  };
  await promote(items, state);
  assert.deepEqual(state.writes, items);
});

test("wait for a delayed tarball only after the upload", async () => {
  const state = fake();
  const publish = state.publish;
  state.publish = (item) => {
    const tarball = publish(item);
    if (item === first) state.values.delete(tarball);
  };
  state.wait = () => {
    assert.deepEqual(state.writes, [first]);
    state.record(first);
  };
  await promote(items, state);
  assert.deepEqual(state.writes, items);
});

test("wait for npm install to see the version without downloading the archive again", async () => {
  const state = fake();
  const { get, publish } = state;
  let index;
  let tarball;
  let reads = 0;
  let polls = 0;
  state.get = async (url) => {
    if (url === tarball) reads++;
    return get(url);
  };
  state.publish = (item) => {
    if (item !== first) return publish(item);
    tarball = publish(item);
    index = state.values.get(firstIndex);
    state.values.delete(firstIndex);
  };
  state.wait = () => {
    assert.deepEqual(state.writes, [first]);
    state.values.set(firstIndex, ++polls === 1 ? JSON.stringify({ versions: {} }) : index);
  };
  await promote(items, state);
  assert.equal(polls, 2);
  assert.equal(reads, 1);
  assert.deepEqual(state.writes, items);
});

test("reject a different archive immediately after publishing", async () => {
  const state = fake();
  state.publish = (item) => {
    state.writes.push(item);
    state.record(item, Buffer.from("unexpected upload"));
  };
  await assert.rejects(promote(items, state), /integrity mismatch/);
  assert.deepEqual(state.writes, [first]);
});

test("a failed or unconfirmed native upload prevents the main package", async () => {
  for (const fail of [true, false]) {
    const state = fake();
    const delays = [];
    state.wait = (ms) => delays.push(ms);
    state.publish = (item) => {
      state.writes.push(item);
      if (fail) throw new Error("upload failed");
    };
    await assert.rejects(
      promote(items, state),
      fail ? /upload failed/ : /Missing registry confirmation/,
    );
    assert.deepEqual(state.writes, [first]);
    assert.equal(
      delays.reduce((sum, ms) => sum + ms, 0),
      fail ? 0 : 10 * 60_000,
    );
    assert.ok(delays.every((ms) => ms > 0 && ms <= 30_000));
    assert.ok(delays.length < 25);
  }
});

test("a native release needs all six registry archives, assets and checksum entries", async () => {
  const state = fake();
  const url = "https://github.com/akariworks-dev/regpick/releases/download/v" + version + "/";
  const files = [main, ...items.slice(0, -1)];
  let sums = "";
  for (const item of files) {
    state.record(item);
    const data = bytes(item);
    state.values.set(url + item.file, data);
    sums += hash(data, "sha256", "hex") + "  " + item.file + "\n";
  }
  state.values.set(url + "SHA256SUMS", Buffer.from(sums));
  await audit(version, state.get);
  for (const item of files) {
    state.values.set(url + item.file, Buffer.from("unreviewed"));
    await assert.rejects(audit(version, state.get), /integrity mismatch/);
    state.values.set(url + item.file, bytes(item));
  }
  state.values.delete(url + first.file);
  await assert.rejects(audit(version, state.get), /Missing/);
});
