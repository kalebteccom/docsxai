// Pure-Node tests for exportPaths() and requiredTarballPaths() in package-audit-rules.mjs.
// Run with `node --test scripts/package-audit-rules.test.mjs`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { exportPaths, requiredPaths, requiredTarballPaths } from "./package-audit-rules.mjs";

describe("exportPaths", () => {
  it("collects string, array, and nested conditional targets while skipping wildcards", () => {
    assert.deepEqual(exportPaths("./dist/index.js"), ["dist/index.js"]);
    assert.deepEqual(
      exportPaths({
        ".": {
          import: { types: "./dist/esm.d.ts", default: "./dist/esm.js" },
          require: { types: "./dist/cjs.d.ts", default: "./dist/cjs.cjs" },
        },
        "./cli": ["./dist/cli.js"],
        "./schemas/*.json": "./schemas/*.json",
      }),
      ["dist/esm.d.ts", "dist/esm.js", "dist/cjs.d.ts", "dist/cjs.cjs", "dist/cli.js"],
    );
  });
});

describe("requiredTarballPaths", () => {
  it("adds pkg.types and pkg.exports targets while keeping requiredPaths backwards-compatible", () => {
    const pkg = {
      name: "@docsxai/example",
      main: "./dist/index.js",
      types: "./dist/index.d.ts",
      bin: { example: "./bin.mjs" },
      exports: {
        ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
        "./cli": { default: "./dist/cli.js" },
        "./schemas/*.json": "./schemas/*.json",
      },
    };
    assert.deepEqual(requiredPaths("/nonexistent", pkg), ["dist/index.js", "bin.mjs"]);
    assert.deepEqual(requiredTarballPaths("/nonexistent", pkg), [
      "dist/index.js",
      "bin.mjs",
      "dist/index.d.ts",
      "dist/cli.js",
    ]);
  });
});
