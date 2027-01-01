// node --test scripts/lockfile-lint.test.mjs
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lintLockfile } from "./lockfile-lint.mjs";

const VALID_SHA512 = `sha512-${"A".repeat(86)}==`;

describe("lintLockfile", () => {
  it("accepts a clean pnpm-lock entry with valid sha512 and npm registry tarball", () => {
    const yaml = `packages:
  foo@1.0.0:
    resolution: {integrity: ${VALID_SHA512}, tarball: https://registry.npmjs.org/foo/-/foo-1.0.0.tgz}
`;
    const res = lintLockfile(yaml);
    assert.deepEqual(res.errors, []);
    assert.equal(res.resolutionCount, 1);
    assert.equal(res.integrityCount, 1);
  });

  it("rejects http tarballs, non-npm hosts, and URLs with embedded credentials", () => {
    const credentialedTarball = new URL("https://registry.npmjs.org/foo/-/foo-1.0.0.tgz");
    credentialedTarball.username = "user";
    credentialedTarball.password = "pass";
    const cases = [
      ["http://registry.npmjs.org/foo/-/foo-1.0.0.tgz", /must use https:\/\//],
      ["https://evil.example/foo/-/foo-1.0.0.tgz", /not in allowed-hosts/],
      [credentialedTarball.href, /must not contain credentials/],
    ];
    for (const [url, pattern] of cases) {
      const yaml = `packages:
  foo@1.0.0:
    resolution: {integrity: ${VALID_SHA512}, tarball: ${url}}
`;
      const res = lintLockfile(yaml);
      assert.equal(res.errors.length, 1, url);
      assert.match(res.errors[0], pattern);
    }
  });

  it("rejects missing, non-sha512, and malformed sha512 integrity hashes", () => {
    const missing = `packages:
  foo@1.0.0:
    resolution: {tarball: https://registry.npmjs.org/foo/-/foo-1.0.0.tgz}
`;
    assert.match(lintLockfile(missing).errors[0], /no integrity hash/);

    const sha1 = `packages:
  foo@1.0.0:
    resolution: {integrity: sha1-abc123}
`;
    assert.match(lintLockfile(sha1).errors[0], /valid sha512/);

    const shortSha512 = `packages:
  foo@1.0.0:
    resolution: {integrity: sha512-tooshort}
`;
    assert.match(lintLockfile(shortSha512).errors[0], /malformed sha512/);
  });

  it("rejects invalid npm package names and empty lockfiles", () => {
    const badName = `packages:
  'git+https://evil.example/repo.git@1.0.0':
    resolution: {integrity: ${VALID_SHA512}}
`;
    assert.match(lintLockfile(badName).errors[0], /invalid npm package name/);
    assert.match(lintLockfile("").errors[0], /no `resolution:` entries found/);
  });
});
