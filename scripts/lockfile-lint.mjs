#!/usr/bin/env node
// scripts/lockfile-lint.mjs
//
// Lint pnpm-lock.yaml for the same security properties lockfile-lint enforces
// on npm/yarn lockfiles. lockfile-lint (v4 / v5) does NOT parse pnpm-lock.yaml
//, neither its npm parser (expects JSON) nor its yarn parser (expects yarn-
// syml dependency map). Open upstream tracking issue:
//   https://github.com/lirantal/lockfile-lint/issues/203
//
// Until upstream lands pnpm support, this script is the equivalent gate.
// Mirrors the policy:
//   - allowed-hosts: [npm]               → tarball/git URLs must be on the
//                                          npm registry
//   - allowed-schemes: ["https:"]        → every URL must be https
//   - validate-https                     → no http://, git://, file:, etc.
//   - validate-integrity                 → every package entry has an
//                                          integrity hash, and every hash is
//                                          sha512
//   - validate-package-names             → keys parse as valid npm names
//
// Exits 0 on pass, 1 on fail with a list of offending lines/entries.

import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const LOCKFILE_PATH = resolve(REPO_ROOT, "pnpm-lock.yaml");

// Hosts that are allowed to serve tarballs / git refs. The pnpm registry default
// (registry.npmjs.org) is the canonical "npm" host; we accept the bare registry
// as well in case a mirror is configured per-project.
const ALLOWED_HOSTS = new Set(["registry.npmjs.org"]);

// npm package name regex (per https://github.com/npm/validate-npm-package-name).
const VALID_PACKAGE_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const VALID_SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;

function validateTarballUrl(rawUrl, lineNumber, errors) {
  const url = rawUrl.replace(/^['"]|['"]$/g, "");
  if (!url.startsWith("https://")) {
    errors.push(`line ${lineNumber}: tarball must use https://, got "${url}"`);
    return;
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") {
      errors.push(`line ${lineNumber}: tarball must use https:, got "${parsed.protocol}"`);
      return;
    }
    if (parsed.username || parsed.password) {
      errors.push(`line ${lineNumber}: tarball URL must not contain credentials`);
      return;
    }
    const host = parsed.hostname;
    if (!ALLOWED_HOSTS.has(host)) {
      errors.push(
        `line ${lineNumber}: tarball host "${host}" not in allowed-hosts (allowed: ${[...ALLOWED_HOSTS].join(", ")})`,
      );
    }
  } catch {
    errors.push(`line ${lineNumber}: malformed tarball URL "${url}"`);
  }
}

function validateIntegrity(rawIntegrity, lineNumber, packageKey, errors) {
  const integrity = rawIntegrity.replace(/^['"]|['"]$/g, "");
  if (!VALID_SHA512.test(integrity)) {
    const prefix = integrity.startsWith("sha512-")
      ? "malformed sha512"
      : `${integrity.split("-")[0]}-…`;
    errors.push(
      `line ${lineNumber}: integrity must be a valid sha512 hash, got "${prefix}" for ${packageKey ?? "(unknown)"}`,
    );
  }
}

export function lintLockfile(text) {
  const lines = text.split("\n");
  const errors = [];

  let resolutionCount = 0;
  let integrityCount = 0;
  let inPackagesBlock = false;
  let currentPackageKey = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    // Top-level section boundaries.
    if (/^packages:\s*$/.test(line)) {
      inPackagesBlock = true;
      continue;
    }
    if (/^[a-z]+:\s*$/.test(line) && !line.startsWith(" ")) {
      inPackagesBlock = /^packages:\s*$/.test(line);
    }

    // Package keys live at 2-space indent inside `packages:` and look like:
    //   '@scope/name@1.2.3':
    //   name@1.2.3:
    if (inPackagesBlock) {
      const keyMatch = line.match(/^ {2}'?(@?[^@'\s]+(?:\/[^@'\s]+)?)@[^']+'?:\s*$/);
      if (keyMatch) {
        currentPackageKey = keyMatch[1];
        if (!VALID_PACKAGE_NAME.test(currentPackageKey)) {
          errors.push(`line ${i + 1}: invalid npm package name "${currentPackageKey}"`);
        }
      }
    }

    // resolution: {integrity: sha512-...}
    // resolution: {tarball: https://...}
    // resolution: {tarball: https://..., integrity: sha512-...}
    if (trimmed.startsWith("resolution:")) {
      resolutionCount++;
      const integrityMatch = trimmed.match(/integrity:\s*([^,}\s]+)/);
      if (integrityMatch) {
        integrityCount++;
        validateIntegrity(integrityMatch[1], i + 1, currentPackageKey, errors);
      } else {
        // tarball-only resolutions are valid only if they explicitly use a
        // sibling `integrity:` line on the next line (not common in pnpm v9
        // format, but tolerated).
        const next = lines[i + 1]?.trim() ?? "";
        const siblingIntegrity = next.match(/^integrity:\s*([^,}\s]+)/);
        if (!siblingIntegrity) {
          errors.push(
            `line ${i + 1}: resolution has no integrity hash for ${currentPackageKey ?? "(unknown)"}`,
          );
        } else {
          integrityCount++;
          validateIntegrity(siblingIntegrity[1], i + 2, currentPackageKey, errors);
        }
      }

      const tarballMatch = trimmed.match(/tarball:\s*([^,}\s]+)/);
      if (tarballMatch) {
        validateTarballUrl(tarballMatch[1], i + 1, errors);
      } else {
        // Check sibling `tarball:` lines indented under this `resolution:` block.
        const resIndent = line.search(/\S/);
        for (let j = i + 1; j < lines.length; j++) {
          const sib = lines[j];
          const sibTrimmed = sib.trim();
          if (!sibTrimmed || sibTrimmed.startsWith("#")) continue;
          if (sib.search(/\S/) <= resIndent) break;
          const sibTarball = sibTrimmed.match(/^tarball:\s*([^,}\s]+)/);
          if (sibTarball) validateTarballUrl(sibTarball[1], j + 1, errors);
        }
      }
    }
  }

  if (resolutionCount === 0) {
    errors.push("no `resolution:` entries found. pnpm-lock.yaml may be empty or malformed");
  }

  return { errors, resolutionCount, integrityCount };
}

function main() {
  const { errors, resolutionCount, integrityCount } = lintLockfile(
    readFileSync(LOCKFILE_PATH, "utf8"),
  );

  if (errors.length > 0) {
    console.error(`lockfile-lint failed (${errors.length} issue(s)):`);
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }

  console.log(
    `lockfile-lint passed: ${resolutionCount} resolutions, ${integrityCount} integrity hashes verified (all sha512).`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
