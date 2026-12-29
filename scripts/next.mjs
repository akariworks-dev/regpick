import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { prerelease, valid } from "semver";

// Keep both expectations independent of the registry being checked.
export function nextCandidate(version, latest, archive, platform) {
  assert.ok(
    valid(latest) === latest && !prerelease(latest),
    "Supply the exact stable latest version.",
  );
  assert.ok(
    valid(version) === version && prerelease(version),
    "Expected a pre-release archive for --verify-next.",
  );
  const sri = (bytes) => "sha512-" + createHash("sha512").update(bytes).digest("base64");
  const integrity = sri(archive);
  const nativeIntegrity = sri(platform);
  return {
    version,
    latest,
    checkTags(tags, stage) {
      assert.equal(tags.latest, latest, "Unexpected regpick@latest " + stage + " verification");
      assert.equal(tags.next, version, "Unexpected regpick@next " + stage + " verification");
    },
    checkInstall(entry, engine) {
      assert.equal(entry?.version, version, "Unexpected regpick version in package-lock.json.");
      assert.equal(
        entry.integrity,
        integrity,
        "The npm next archive differs from the reviewed bytes.",
      );
      assert.equal(engine?.version, version, "Unexpected platform package version.");
      assert.equal(
        engine.integrity,
        nativeIntegrity,
        "The native package differs from the reviewed bytes.",
      );
    },
  };
}
