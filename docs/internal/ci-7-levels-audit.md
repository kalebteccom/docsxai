# CI 7-levels optimization audit

Audit of all five Woodpecker workflows, workspace scripts, test configuration, and repository automation (`action.yml`, `.github/dependabot.yml`, `netlify.toml`) against the 7 levels of CI optimization.

No GitHub Actions workflows or Dockerfiles exist in this repository. All CI and release automation runs on Woodpecker.

## Baseline inventory

| Workflow                           | Trigger                                  | Runner label      | Key steps                                                                                                                 |
| ---------------------------------- | ---------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `.woodpecker/ci.yaml`              | `push` (excluding `main`)                | default           | `setup`, `secret-scan`, `format-check`, `audit`, `architecture`, `build`, `typecheck`, `lint`, `package-contents`, `test` |
| `.woodpecker/release.yaml`         | `manual` only                            | default           | `setup`, `build`, `verify`, `dry-run`, `publish`                                                                          |
| `.woodpecker/bump-check.yaml`      | `manual` only                            | `browser: "true"` | `setup`, `build`, `determinism`, `emitted-site`, `og-card`                                                                |
| `.woodpecker/design-audit.yaml`    | `manual` only                            | `browser: "true"` | `setup`, `build`, `audit`                                                                                                 |
| `.woodpecker/visual-captures.yaml` | `push` (excluding `main`, path-filtered) | `browser: "true"` | `setup`, `build`, `capture`, `publish`                                                                                    |

Other CI-adjacent files:

- `action.yml`: composite GitHub Action for adopter drift gating (`docsxai run`, `docsxai diff`, in-place PR comment update).
- `.github/dependabot.yml`: weekly npm schedule, grouped dev-dependency patches, semver-major ignored, `open-pull-requests-limit: 10`, no `github-actions` ecosystem.
- `netlify.toml`: static `@docsxai/website` deploy with immutable cache headers for `/_astro/*` and `/showcase/*`.
- `scripts/gate-slot.sh`: shared concurrency slot wrapper (default 3 slots).
- `scripts/secret-scan-range.sh`: fail-closed TruffleHog scan over the pushed commit range using a fresh full clone.
- `packages/*/package.json` and `website/package.json`: 14 workspace packages (13 under `packages/*` running Vitest, 12 of which have `build` scripts plus the `packages/docsxai` meta-package, and `@docsxai/website` running `node --test`, totaling 13 buildable packages), plus 12 `scripts/*.test.mjs` files. No `vitest.config.*` files exist.

## Findings and actions by level

### Level 1: Faster machines and runner sizing

- Browser-heavy pipelines (`bump-check.yaml`, `design-audit.yaml`, `visual-captures.yaml`) are already isolated onto `labels: { browser: "true" }`.
- `ci.yaml` keeps `secret-scan` outside `gate-slot.sh` so it runs concurrently with `setup`.
- `ci.yaml` and `release.yaml` share the gate-slot pool with `npm_config_workspace_concurrency: "2"`.
- **Deferred (requires CI timing measurement):** benchmark whether `scripts/secret-scan-range.sh` benefits from a `--bare` or `--no-checkout` clone in the TruffleHog image to avoid working-tree checkout IO, without weakening fail-closed missing-tree handling.

### Level 2: Stop running work for no reason

**Implemented:**

- `.woodpecker/visual-captures.yaml`: changed `pnpm build` to `pnpm --filter @docsxai/viewer --filter @docsxai/website build`. Neither `@docsxai/viewer` nor `@docsxai/website` has workspace dependencies; `scripts/visual-capture.mjs` only resolves `playwright-core` from `packages/engine/package.json` and reads no `packages/engine/dist` output. Skips building 11 unused buildable packages (`backend`, `engine`, `mcp`, `plugin`, `skill`, and the 6 plugins: 5 publisher plugins plus `plugin-starlight`).
- `.woodpecker/design-audit.yaml`: changed `pnpm build` to `pnpm --filter @docsxai/viewer --filter @docsxai/website build`. `scripts/rendered-check.mjs`, `scripts/layout-audit.mjs`, and `packages/viewer/scripts/viewer-ui-matrix.mjs` only resolve `playwright-core` from `packages/engine/package.json` and consume `website/dist` and `packages/viewer/dist/index.js`.
- `.woodpecker/bump-check.yaml`: changed `pnpm build` to `pnpm --filter @docsxai/engine... --filter @docsxai/viewer build`. Preserves `@docsxai/backend`, `@docsxai/engine`, and `@docsxai/viewer` (covering `determinism` and `emitted-site`; `og-card` depends on `setup` and runs `website/scripts/gen-og.mjs` using `sharp` on an inline SVG, so it never reads `website/dist`) while skipping `@docsxai/website`, `mcp`, `plugin`, `skill`, and the 6 plugins (5 publisher plugins plus `plugin-starlight`).

**Deliberately NOT done (safety invariant):**

- No step-level `when.path` filter was added to required checks in `.woodpecker/ci.yaml`. Because `ci.yaml` runs on `push` events only (not `pull_request`), Woodpecker evaluates `when.path` against the latest push range rather than the full branch diff against `main`. On a multi-push PR where push 1 breaks TypeScript or tests and push 2 edits a Markdown file, step-level `when.path` would skip the broken check and report green at the head SHA, allowing a broken merge.
- No workflow-level docs-only skip was added to `ci.yaml`: `main` requires the `ci/woodpecker/push/ci` status check on every PR head SHA, and `pnpm build` also builds and validates the website (`prose-guard.mjs`, `check-agent-surface.mjs`, `check-a11y-surface.mjs`).

**Coverage observation (not changed in this commit):**

- `scripts/burn-probe-batch-plan.test.mjs` and `scripts/burn-probe-batch-rawcap.test.mjs` are not currently invoked by `.woodpecker/ci.yaml`'s `architecture` step or `website/package.json`'s `test` script. Confirm in a follow-up whether they should be added to `architecture`.

### Level 3: Maximum parallelism and test timing balance

**Already well structured in `ci.yaml`:**

- `setup` and `secret-scan` start immediately with `depends_on: []`.
- `format-check`, `audit`, `architecture`, and `build` run in parallel after `setup` (independent checks carry `runs_on: [success, failure]` so failures surface in one pass).
- `typecheck`, `lint`, `package-contents`, and `test` run in parallel after `build` (all legitimately depend on `dist/` output, including `lint`'s type-aware rules against `tsconfig.eslint.json`).
- `audit` and `architecture` already hold a single gate slot across their sub-commands to prevent re-queueing between commands.

**Implemented:**

- `.woodpecker/release.yaml`: consolidated the two separate `gate-slot.sh` calls in `verify` (`pnpm typecheck` and `pnpm test`) and in `dry-run` (`audit-package-contents.mjs` and `release-publish.sh dry-run`) into single-slot `bash -ec` invocations, matching the existing `ci.yaml` pattern so the release pipeline cannot lose its slot and re-queue mid-step.

**Deferred (requires CI timing measurement):**

- Test runtime balancing (`vitest` worker counts / per-file timing histograms) cannot be measured on this workstation and must be captured from Woodpecker CI logs before tuning concurrency beyond `npm_config_workspace_concurrency: "2"`.

### Level 4: Stop building or installing the same thing twice

- `.woodpecker/ci.yaml` already mounts a persistent pnpm store for `setup`.
- `.woodpecker/release.yaml` intentionally avoids any shared pnpm store so branch pipelines cannot influence published tarballs. Preserve this invariant.
- Browser pipelines (`bump-check.yaml`, `design-audit.yaml`, `visual-captures.yaml`) install into `/tmp/pnpm-store` and download Playwright browsers into `/tmp/docsxai-pw-${CI_PIPELINE_NUMBER}` on each run.
- **Deferred (requires runner verification and cold-vs-warm CI benchmark):** confirm whether the `browser: "true"` runner permits mounting a persistent pnpm store and/or Playwright browser cache, and benchmark warm vs cold install before adopting it.
- Note: `packages/viewer/package.json` runs `node scripts/bundle-overlay.mjs` in both `build` and `test`. Left intact so standalone `pnpm -C packages/viewer test` after editing `src/overlay-runtime.ts` never reads a stale bundle; measure overhead in CI before considering an mtime guard.

### Level 5: Delete useless and flaky tests (pending independent defender review)

No tests were deleted in this commit. Candidates identified by static scan for a separate defender review:

1. **Duplicate `main-module` helper tests across 3 packages (byte-identical 33-line files):**
   - `packages/engine/test/main-module.test.ts` (lines 1-33)
   - `packages/backend/test/main-module.test.ts` (lines 1-33)
   - `packages/viewer/test/main-module.test.ts` (lines 1-33)
   - What they assert: `isMainModule(metaUrl, argv1)` matches real path, symlinked bin path, and returns `false` for other file, missing path, or `undefined`.
   - Defender note: `@docsxai/backend` and `@docsxai/viewer` intentionally have zero workspace dependencies on `@docsxai/engine`, so each package ships its own `src/main-module.ts`. Only prune if the helper itself is consolidated into a shared package; while three copies exist, keeping all three tests prevents silent drift in one copy.
2. **Existing conditional skips (not dead tests, documented for completeness):**
   - Browser/keystone suites (`packages/engine/test/keystone*.test.ts`, `playwright-driver.test.ts`, `actionable.test.ts`, `packages/mcp/test/scripted-client.test.ts`) use `describe.skipIf(!chromiumAvailable)` and run on `.woodpecker/bump-check.yaml` (not quarantined).
   - Platform/permission skips (`process.platform === "win32"`, `isRoot`) preserve cross-platform/root CI compatibility.

No stub, empty, `.only`, `.todo`, or permanently quarantined test files were found.

### Level 6: Control forge / GitHub API rate limits

- `.woodpecker/ci.yaml` makes zero GitHub API calls from pipeline steps; Woodpecker posts a single commit status (`ci/woodpecker/push/ci`).
- `.github/dependabot.yml` uses a weekly schedule, groups dev-dependency patches, ignores semver-major, and caps open PRs at 10.
- `action.yml` uses `gh pr comment "$PR_NUMBER" --body-file "$REPORT" --edit-last --create-if-none` to update one comment in place instead of posting a new comment on every push.
- No PR-fan-out automation exists in this repository.

### Level 7: Check less on PRs, more post-merge and on release candidates

- Already cleanly separated:
  - Fast PR gate: `.woodpecker/ci.yaml` (no Chromium fetch, no emitted-site build, no multi-browser audit).
  - Informational path-filtered browser capture: `.woodpecker/visual-captures.yaml` (`failure: ignore`, not required).
  - Manual release-candidate / bump verification: `.woodpecker/bump-check.yaml` (real Chromium keystone determinism + emitted Starlight site build + OG card) and `.woodpecker/design-audit.yaml` (multi-engine `rendered-check`, `layout-audit`, `viewer-ui-matrix`).
  - Manual staged release: `.woodpecker/release.yaml` (full build, typecheck, test, dry-run, stage publish).
- `ci.yaml` does not re-run on pushes to `main` because `main` merges only on green at the exact PR head SHA.

## Safety invariants preserved

- `.woodpecker/ci.yaml` was not modified; required status `ci/woodpecker/push/ci`, push-only trigger (`branch.exclude: [main]`), secret-less posture, and full PR-head validation remain intact.
- `.woodpecker/release.yaml` preserves manual-only trigger, `RELEASE_PUBLISH_MODE: stage`, no shared pnpm store, and `npm_publish_token` scoped strictly to `publish`.
- `.woodpecker/bump-check.yaml`, `.woodpecker/design-audit.yaml`, and `.woodpecker/visual-captures.yaml` preserve `labels: { browser: "true" }`, `failure: ignore` where already set, and all existing timeouts and output paths.
- None of the `.woodpecker/*.yaml` files contain `verify-determinism` or `nightly-drift` (checked by `packages/engine/test/ci-examples.test.ts`).

## Pre-push operator note

Per `docs/bump-check.md`, modifying `.woodpecker/*.yaml` files requires updating their hashes on the CI guard allowlist before pushing. Files modified in this change:

- `.woodpecker/bump-check.yaml`
- `.woodpecker/design-audit.yaml`
- `.woodpecker/release.yaml`
- `.woodpecker/visual-captures.yaml`

## Verification plan in real Woodpecker CI

Local static checks cannot measure CI durations or cache hit rates. After allowlisting the updated workflow hashes and running them in Woodpecker CI, record before/after wall-clock durations for:

1. `visual-captures.yaml` `build` step (13 buildable packages -> 2 packages).
2. `design-audit.yaml` `build` step (13 buildable packages -> 2 packages).
3. `bump-check.yaml` `build` step (13 buildable packages -> 3 packages).
4. `release.yaml` `verify` and `dry-run` steps (confirm single gate-slot acquisition, no mid-step wait).
5. `ci.yaml` per-step timings and `pnpm-store` warm-vs-cold baseline before considering further Level 3/4 tuning.
