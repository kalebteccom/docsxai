// Guards the drift-gate action.yml at the repo root. Text checks only: no YAML parser at the root.
// Run with `node --test scripts/action-yml.test.mjs`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const text = readFileSync(new URL("../action.yml", import.meta.url), "utf8");

describe("action.yml", () => {
  it("is a composite action with the documented inputs", () => {
    assert.match(text, /using: composite/);
    for (const name of ["workspace", "version", "base-url", "baseline", "fail-on", "comment"]) {
      assert.match(text, new RegExp(`^ {2}${name}:`, "m"), `input ${name}`);
    }
  });
  it("never interpolates inputs or event data straight into a shell script", () => {
    const blocks = text.split(/^ {6}run: /m).slice(1);
    assert.ok(blocks.length > 0);
    for (const block of blocks) {
      const script = block.split(/\n {4}- /)[0];
      assert.doesNotMatch(script, /\$\{\{/, `run block interpolates an expression:\n${script}`);
    }
  });
  it("installs the version the caller names", () => {
    assert.match(text, /DOCSXAI_VERSION: \$\{\{ inputs\.version \}\}/);
  });
  it("pins actions/setup-node to a full commit SHA", () => {
    assert.match(text, /uses: actions\/setup-node@[0-9a-f]{40}\b/);
  });
  it("restricts DOCSXAI_VERSION to safe registry tag/version characters", () => {
    assert.match(text, /\^\[0-9A-Za-z\._-\]\+\$/);
  });
  it("avoids unpinned npx downloads for playwright-core", () => {
    assert.match(text, /npx --no-install playwright-core/);
    assert.doesNotMatch(text, /npx playwright-core\b/);
  });
});
