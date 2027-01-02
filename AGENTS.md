# docsxai: agent operating guide

Authoritative, agent-agnostic working rules for this repository. Every harness loads this file (Claude Code via `CLAUDE.md`, Cursor via `.cursor/rules/00-substrate.mdc`, Codex via `.codex/config.toml`, and any AGENTS.md-conformant harness directly). **Per-harness pointers reference this file; they never duplicate its content.** When a rule changes here, every harness picks it up on the next session. No per-harness edits required.

## Substrate at a glance

docsxai is an LLM-agnostic engine + Claude Code plugin that walks a web application, follows written flows, and emits screenshot-rich user documentation. The engine ships the `docsxai` CLI binary, a deterministic Playwright-backed runtime, calibration-aid helpers (`lint`, `diagnose`, `flow-tree`, `style`), the flow-file parser, and the target-site auth strategies. The plugin is the first-class invocation surface that drives calibration through any MCP-speaking host agent. A small authenticated backend persists doc packs. The product, the CLI, and the npm scope all share one name: `docsxai` (GitHub repo `kalebteccom/docsxai`, npm org `@docsxai`).

The architecture splits into two modes: **calibration** (AI-assisted, rare; host agent + browser bridge author flows) and **execution** (deterministic, continuous; `docsxai run` replays the doc pack with zero agent involvement, zero LLM calls). The engine never imports a model-provider SDK. That boundary is load-bearing.

## Operating rules

- **Commits.** A commit is a conventional-commit subject (`type(scope): subject` or `type: subject`), **≤72 characters**. A body and trailers are allowed; no attribution line is required or forbidden. Merge commits are exempt. The repo's `.claude/hooks/block-*.sh`, `.codex/hooks/block-*.sh` and `.githooks/commit-msg` enforce the subject cap and prefix on visible `git commit -m` invocations (`pnpm test:hooks` exercises them). Allowed types: `build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`, `style`, `test`.
- **Package manager.** Use `pnpm` (≥9). Never `npm` or `yarn`. The repo uses pnpm via Corepack.
- **Filenames.** kebab-case for all new files and directories.
- **Preserve user work.** Never run `git reset`, `git checkout <path>`, `git clean`, or `git revert` without explicit user request. If a working tree looks broken, surface it. Don't sweep it.
- **Search with `rg`.** Prefer `rg` / `rg --files` over `grep` / `find` for searching.
- **Code is the source of truth.** Before naming an API, import, schema field, config key, or generated type, read the file. Plan snippets, memory, and old review notes can be stale. Hallucinated APIs are a recurring failure mode.
- **No internal tracker IDs in source or comments.** Ticket / plan / round / PR refs (`W-X#`, `Round-N`, `ask #N`, `TICKET-N`, `JIRA-N`, `#1234`) are project-management artifacts, not code context. They rot, mean nothing to a future reader, and belong in the commit/PR body. State the actual reason instead: write _why_ the code is the way it is, not _which ticket asked for it_.

### Naming policy

One name everywhere: the product, the GitHub repo (`kalebteccom/docsxai`), the CLI command (`docsxai`), and the npm org (`@docsxai`, registered) are all `docsxai`. Scoped packages are `@docsxai/<name>` (bins `docsxai-<name>`); the bare `docsxai` package is the batteries-included CLI meta-package (bin wraps `@docsxai/engine`'s CLI in-process; depends on `@docsxai/viewer` so `render` works from one global install). Env vars use the `DOCSX_*` prefix (family precedent: browxai's `BROWX_*`), the workspace config file is `.docsxai.json`, schema ids are `docsxai/<thing>@N`, and the backend API version header is `Docsxai-Api-Version`. There are no compatibility aliases. `docsxai` is the only identity these surfaces answer to. The plugin runtime keeps `site-docs` in `RESERVED_NAMESPACES` so no plugin can squat that identity.

## Commands the agent must not run

Agents reading this file must not invoke the commands below unless the operator explicitly authorizes the specific invocation in the same session.

| Pattern                                                             | Decision       | Why                                                                                                                                                              |
| ------------------------------------------------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm publish`, `npm publish`                                       | forbidden      | Releases go only through the Woodpecker release pipeline (`.woodpecker/release.yaml`, manual trigger). No human or agent runs publish locally (baseline rule 8). |
| `npm install -g <anything>`                                         | prompt         | Global installs are a typosquat vector and route around the project lockfile (baseline rules 41 / 49).                                                           |
| `git push --force` (and `--force-with-lease` to protected branches) | forbidden      | Branch ruleset rejects this server-side; the agent layer is defense-in-depth (baseline rule 26).                                                                 |
| `pnpm -C packages/engine exec playwright-core install chromium`     | explicit allow | Documented Playwright/Chromium fetch, the legit exception to `--ignore-scripts` (baseline rule 39). Must not be blocked by any blanket install rule.             |
| `gh pr merge --admin`                                               | forbidden      | Bypasses branch protection and CODEOWNERS review (baseline rules 25 / 26).                                                                                       |
| `curl <url> \| bash`, `wget <url> \| bash`                          | forbidden      | Unverified pipe-to-shell is the Codecov-2021 class. Fetch + SHA-256 verify instead (baseline rule 41).                                                           |
| `git reset --hard`                                                  | forbidden      | Never discard local work. Use a targeted revert if asked.                                                                                                        |
| `git checkout -- <path>`                                            | forbidden      | Never overwrite local files with checkout.                                                                                                                       |
| `git clean`                                                         | prompt         | Deletes untracked work; needs explicit operator review.                                                                                                          |
| `rm -rf`                                                            | prompt         | Recursive deletion needs explicit operator review.                                                                                                               |

Enforcement is idiomatic per harness: hard-blocks land in the Claude Code `PreToolUse` hooks under `.claude/hooks/` and equivalents for Codex / Cursor; advisory where not yet wired.

## Repo map

- `packages/engine/`: `@docsxai/engine`. The flow-file parser + deterministic runtime, the `docsxai` CLI (`init`, `capture-auth`, `add-flow` (formerly `calibrate`), `inspect`, `run`, `render`, `burn`, `pack` (and `pack --check`), `lint`, `flow-tree`, `diagnose`, `style`, `zip`, `plugins`, `export`, `push`, `pull`, `login`, plus drift tooling as it lands), the target-site auth-strategy catalogue (`src/auth/`), the workspace plugin runtime (`src/plugins/`: publishers / renderers / lint-rules / auth-strategies), pure exporters (`src/export/`), the `BrowserDriver` interface + `PlaywrightDriver` implementation, calibration-aid helpers. The engine never calls a model API. That's the load-bearing contract.
- `packages/plugin/`: `@docsxai/plugin`. The Claude Code plugin: add-flow + diagnose skills (`calibrate` kept as a deprecated alias skill until 0.5.0), deterministic commands (run, render, login, push, pull, doctor, plugins, export). The recommended invocation surface for agent-driven workflows.
- `packages/backend/`: `@docsxai/backend`. Authenticated doc-pack persistence service: REST + per-resource endpoints, filesystem or in-memory store, content-addressed blobs, finalized linear-immutable revisions, OAuth 2.1 + PKCE (CI bearer path retained), client-side-encrypted auth-cache relay, and the GitHub App webhook surface (signed dispatch → deterministic execution → output strategies). Loopback by default; hosted deployment is owner-gated.
- `packages/skill/`: `@docsxai/skill`. Optional vendorable `.claude/skills/` fallback that delegates to the installed plugin. For teams that prefer version-pinning in the consumer repo.
- `packages/mcp/`: `@docsxai/mcp`. Standalone stdio MCP server (`docsxai-mcp` bin) for any MCP-speaking host: calibration meta-orchestration + read-only doc-pack introspection over the engine surface. No browser primitives. Live-page discovery is browxai's. Tool registry discipline: `docs/ai-context/tool-registration/mcp-tool-registry.md`.
- `packages/viewer/`: `@docsxai/viewer`. The rendering surface: single-file interactive viewer (halo + numbered badges + Popper-placed callouts over clean screenshots), the browser-free `burn` renderer (Satori + resvg baked annotations for static delivery), the screenshot pack (`pack` / `pack --check`, `docsxai/screens-pack@2`), and the Astro Starlight site emitter (production docs-site output).
- `packages/plugin-confluence/`: `@docsxai/plugin-confluence`. First-party publisher plugin (`confluence:push`): idempotent Confluence Cloud REST v2 push behind the `egress:*.atlassian.net` capability. The reference implementation for publisher plugins.
- `packages/plugin-gitbook/`: `@docsxai/plugin-gitbook`. First-party publisher plugin (`gitbook:push`): idempotent markdown page push into a GitBook space through a change request that is merged, screenshots sent inline, behind the `egress:api.gitbook.com` capability. In the npm release set, experimental, on the `next` tag.
- `packages/plugin-guru/`: `@docsxai/plugin-guru`. First-party publisher plugin (`guru:push`): idempotent card push into a Guru collection, screenshots uploaded as Guru-hosted attachments, behind the `egress:api.getguru.com` capability. In the npm release set, experimental, on the `next` tag.
- `packages/plugin-notion/`: `@docsxai/plugin-notion`. First-party publisher plugin (`notion:push`): idempotent page push under a Notion page or into a database, screenshots uploaded through the Notion file upload API, behind the `egress:api.notion.com` capability. In the npm release set, experimental, on the `next` tag.
- `packages/plugin-sharepoint/`: `@docsxai/plugin-sharepoint`. First-party publisher plugin (`sharepoint:push`): idempotent markdown + image push into a SharePoint Online document library via Microsoft Graph behind eight `egress:` capabilities, one per Graph host and SharePoint download domain (public and national clouds). Published to npm, experimental, in the release set since `0.3.0-rc.3`.
- `packages/plugin-starlight/`: `@docsxai/plugin-starlight`. First-party renderer plugin (`starlight:site`) wrapping the viewer's Starlight emitter.
- `docs/`. Runbooks + cross-repo contracts: `agent-runbook.md`, `agent-guidance.md` (the reach-for-this-not-that footgun map for calibration agents), `running-against-an-app-repo.md`, `actionability-contract.md` (portable `actionable()` predicate contract for browser-bridge consumers).
- `docs/archive/phase-plans/PHASE-0.md`, `docs/archive/phase-plans/PHASE-1.md`: recorded decision history. Consult for the rationale behind a fixed boundary; the standing spec and scope live in `AGENTS.md`, `docs/`, and `docs/ai-context/`, not here.
- `RELEASING.md`: release checklist (Woodpecker release pipeline with an npm stage-only token).

## Trust + execution posture

Safe by default. The engine reads URLs the operator provides, captures screenshots and text, and **never executes JavaScript the visited site provides** in any privileged context. All page interaction goes through Playwright's locator API and a curated step vocabulary (`click`, `fill`, `select`, `wait_for`, `assert`, …). Flow-files are parsed against a Zod schema; nothing in the flow is `eval`'d.

Surface-by-surface:

| Surface       | Trust posture                                                                                                                                                                                                                                                                                                                                 |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Engine (CLI)  | No model API calls, ever. Reads target URLs the operator names; writes only under the configured workspace root. Auth strategies cache cookies/tokens; secrets never appear in artifacts.                                                                                                                                                     |
| Plugin        | Runs inside Claude Code's plugin sandbox. Delegates execution to the engine binary. Calibration skills emit structured questions; commands are deterministic engine invocations.                                                                                                                                                              |
| Backend       | Stateless HTTP surface, loopback by default. OAuth 2.1 auth wires hosted deployment post-MVP. Webhook `wiki-push` runs publisher plugins, and only from directories the operator lists in `DOCSX_BACKEND_PLUGIN_DIRS`; nothing a bearer holder writes names code, an env var to read or a host to call. Otherwise CRUD on doc-pack resources. |
| Viewer        | Static HTML; no runtime fetch from third-party CDNs. CSP `default-src 'none'` posture on emitted pages.                                                                                                                                                                                                                                       |
| `docsxai run` | Deterministic. No agent in the loop. Same flow-file + same target state → byte-identical doc pack (keystone-enforced).                                                                                                                                                                                                                        |

Egress boundary: the engine's only built-in outbound HTTP path is the backend client (`backend-client.ts`), besides the target-site navigation Playwright drives. Wiki/VCS egress lives exclusively in capability-declared publisher plugins and the backend. The engine core emits projections (files/payloads) only.

## Build + run discipline: the dist-rebuild trap

`docsxai` runs the compiled `packages/engine/dist/cli.js`. **Source changes are NOT live until `pnpm -r build`.** A stale `dist/` that predates a runtime change can crash the CLI at startup or, worse, silently run old behaviour against new tests.

- After any source change, rebuild: `pnpm -r build`.
- A running Claude Code / Codex session may hold the plugin daemon process in memory. Node's `import()` is one-shot at boot. Any `dist/` rebuild after the daemon started means the running daemon is executing stale code. **Restart the daemon and surface the new PID explicitly to the operator** before declaring the change verified.
- Before pushing: `pnpm typecheck && pnpm test && pnpm lint && pnpm format:check && pnpm build` (all exit 0). CI runs the same gate. The keystone test (`packages/engine/test/keystone.test.ts`) requires Chromium; it's the regression gate for runtime behaviour.

## Two-mode architecture: the load-bearing split

The engine has two modes: **calibration** (AI-assisted, rare) and **execution** (deterministic, continuous). The split is load-bearing:

- The engine **never** calls a model API. The host agent supplies inference at calibration time; execution has no agent in the loop.
- `docsxai run` reproduces a doc pack byte-identically from the same flow-file + same target state. The keystone test asserts this against a real browser.
- Adding model-provider code anywhere in `packages/{engine,plugin,backend,viewer,skill}/` is a contract violation.

Write-time signal beats run-time control. `actionable()`, the halt-cause prefix, `lint`, `diagnose`, `flow-tree`: these let the calibration agent decide _before_ committing a step whether it'll hold. Future contract work biases here. Agent orchestration belongs in the agent's tooling layer; the engine is the deterministic floor (parse, run, emit) plus write-time signal. Do not re-introduce in-engine agent-orchestration state machines: the engine carries no `DiscoveryStage`/`MappingStage`/`CommitStage`-style pipeline (rationale recorded in `docs/archive/phase-plans/PHASE-1.md`).

## Browser-driver decoupling

The engine sits behind a `BrowserDriver` interface, not hard-wired to Playwright. The one Playwright integration point (`PlaywrightDriver`) stays small. `BrowserDriver` is a proven seam: a second real implementation exists (browxai slots in as the model-agnostic discovery driver during calibration), so the port earns its keep. Keep this boundary sharp: any new browser-touching surface goes through `BrowserDriver`, not a direct Playwright import.

## Conditional UI + the flow-file format

"The happy path always happens" is the wrong default for real SPAs. Modals-that-sometimes-appear, first-run tooltips, cookie banners: `optional: true` on a step is the first-class affordance. Don't hack conditionality into selectors; declare it in the flow.

## Workspace + paths

All file IO is workspace-rooted, never `cwd`. A `docsxai` workspace is the directory passed as the CLI argument (e.g. `~/docsxai/my-app`); all artifacts (flow-files, `annotations.json`, screenshots, locator manifest, auth descriptor, halt context, viewer output) live under it. Internal Kalebtec paths do not appear in code, comments, tests, or public docs. The one exception is the CI runner's lock and cache mount paths in `.woodpecker/*.yaml` and `scripts/gate-slot.sh`; they name directories on the CI host and carry no secrets.

## Worktree conventions

Parallel agents that modify the same working tree collide. Dispatch multi-agent work into git worktrees under `.worktrees/` (or `<repo-parent>/<repo>-worktrees/<phase>/`). One agent = one worktree = one branch. Sibling agents declare ownership boundaries up front to avoid file conflicts at merge.

## Documentation contracts

Three doc surfaces with distinct contracts:

- **`docs/`**: public adopter contract. Runbooks (`agent-runbook.md`, `running-against-an-app-repo.md`) and cross-repo contracts (`actionability-contract.md`). Every public behavior change updates the relevant runbook. The rendered docs site is for end users: agent-only notes go in a `**For agents:**` blockquote (or a `:::caution[For agents]` aside in `website/src/content/`), which the HTML build strips and the plaintext `.md` twin linked from `llms.txt` keeps. `agent-runbook.md` and `agent-guidance.md` render as `.md` only. See `docs/README.md`.
- **Colocated `README.md`**: per-package internal contracts (`packages/engine/README.md`, `packages/plugin/README.md`, …). Each package describes its own surface, not the whole repo.
- **`docs/archive/phase-plans/PHASE-N.md`**: recorded decision history. The source of truth for current spec and scope is the repo-local docs (`AGENTS.md`, `docs/`, `docs/ai-context/`); these archives hold the rationale behind fixed boundaries, not live references.

Every behavior-change diff includes a docs-impact pass: update the relevant runbook, update `CHANGELOG.md`, update `AGENTS.md` if a rule changed, and surface scope/shape movement to the owner.

## What to read first

For a new agent session in this repo, read in order:

1. `README.md`: substrate at a glance + install + quick start + package map.
2. This file (`AGENTS.md`): operating rules + repo map + trust posture.
   Before you touch UI or any user-facing text, read the "UI and copy rules" section below and `docs/ui-rules.md`.
3. `docs/ai-context/README.md`: agent-facing routing layer; points at the right subdir for the area you're touching. For any change that moves a boundary, adds a world-touching surface, or sits on a hot path, read `docs/ai-context/architecture/architecture-principles.md` (the Kalebtec architecture doctrine) alongside `docs/ai-context/agent-process/code-quality.md`. For where new code goes and what to call it, read `docs/ai-context/architecture/hexagonal-and-ddd.md` (the layer map + ubiquitous language); for the one-reason-to-change file/module size budget, `docs/ai-context/architecture/module-and-file-size.md`; for what is mechanically enforced, `docs/ai-context/architecture/fitness-functions.md`. The standing _why_ behind the engine's shape lives in these architecture docs.
4. For tests, read the testing doctrine trio: `docs/ai-context/testing/tdd-and-test-strategy.md` (test-first workflow + the layers), `docs/ai-context/testing/qa-patterns.md` (the QA playbook), and `docs/ai-context/testing/unit-vs-keystone.md` (why boundary behavior is keystone-tested against a real browser). The keystone test is the regression gate; these docs govern what to test, at which layer, and why.
5. `docs/agent-runbook.md`: the hand-to-an-agent workflow for calibration.
6. The package READMEs under `packages/*/README.md` for the area you're touching.
7. `docs/actionability-contract.md` for browser-bridge work.
8. `docs/archive/phase-plans/PHASE-1.md`: recorded decision history; consult when you need the rationale behind a fixed boundary, not as primary onboarding.

## UI and copy rules

Full detail in `docs/ui-rules.md`. These apply to every feature, fix and copy change, in every locale and both themes.

- Copy: no operator or private information on any user-visible surface (environment variable names a user doesn't set, config keys, internal ids, hostnames, ticket ids, procedures, infrastructure detail, internal tool names). Documented variables, flags and tool names a user is meant to set stay in reference pages. Empty states and errors say what the user does next. Cut words by about 50%, plain language, no filler, no heading restated in the next line. Never change a published promise, price or legal text.
- Design system: one spacing, radius and type scale. One component per pattern; a pattern in two places is a shared component. No raw padding, margin or font classes outside the primitives. Touch targets at least 44 px, visible focus, reduced motion respected. One floating action at most.
- Type and surface: mono only in code (code blocks, inline code, command snippets, file contents); labels, eyebrows, numbers, chips and nav chrome use the sans body font in sentence case with no letter-spacing and no uppercase. No grid backgrounds, glows, blurred shadows or side-stripe borders. The site's `check-type-tells` test guards it.
- Geometry: icons centred in buttons, equal left and right insets, no block flush to the screen edge, no horizontal scroll, clipped or covered content. Check 320, 360, 390, 430, 768, 1024, 1280 and 1920, portrait and landscape, keyboard open, safe areas, long strings and large text.
- Status, helper, error and progress lines never shift layout: reserve the space before the line appears (fixed-height slot or in-container overlay). Proof: element top and height are identical across idle, pending, slow, failed and done.
- While one action is pending, conflicting actions are disabled and the inputs it uses are read-only. One pending action at a time, no double submit, state restores on failure.
- Mobile-native controls ship with every pattern: swipe (snap, keyboard arrows, counter inside the frame) on carousels, galleries, lightboxes, tab strips and steppers; drag down to dismiss on sheets, drawers and modals; scrollable chip and tab rows with an edge fade; swipe or long-press row actions and a touch equivalent for every hover-only affordance; pull to refresh where data refreshes; the composer flush above the keyboard.
- Proof before push: real screenshots at 390 and 1280, before and after pairs for UI changes, one gate per batch. Every UI or copy pull request says `ui-rules checked: yes, <what was checked>`; reviewers reject it without that line.
- Strings shown to users or models (error messages, tool descriptions, refusal text) never cite ticket, decision-record or other internal ids.
- Lazy-loaded chunks need a stale-build path: a dead hashed chunk after a deploy reloads once and never retries forever, and a chunk that lands late never steals focus.
- Audits and sweeps read real main with `git archive refs/remotes/origin/main` after a fetch, never a working tree or a bare `origin/main`, which can resolve to a stale local ref.
- Learning loop: a correction, an audit finding or a repeating bug class becomes a rule in `docs/ui-rules.md`, `AGENTS.md` and `CLAUDE.md` in the same pull request. Builder and sub-agent briefs say "follow CLAUDE.md and docs/ui-rules.md".

## Multi-harness auto-discovery

`AGENTS.md` is the single source of truth. Per-harness pointer files reference this file and never duplicate content:

- **Claude Code:** `CLAUDE.md` at repo root. Short pointer to `AGENTS.md`. Claude-Code-specific addenda (hooks, Skills) live under `.claude/`.
- **Cursor:** `.cursor/rules/00-substrate.mdc`. MDC frontmatter with `alwaysApply: true`, body `@AGENTS.md`.
- **Codex:** `.codex/config.toml` references `AGENTS.md` as the canonical rules file. Expert agent definitions live in `.codex/agents/`.
- **AGENTS.md-conformant harnesses** (future): load `AGENTS.md` directly. No further config needed.

Adding a new harness: place a pointer file in the harness's discovery location, reference `AGENTS.md`. Do not copy rules.

## Quality gate contract

All of the following must exit 0 on a clean branch before pushing:

```
pnpm typecheck
pnpm test
pnpm lint
pnpm format:check
pnpm build
pnpm depcruise
pnpm jscpd:check
```

The viewer and engine `test` scripts pass `--testTimeout=30000` because the shared CI box is slow, so tests you add must pass under it.

`pnpm depcruise` is the graph-level layering gate (no runtime import cycles; the
no-`playwright-core`-outside-the-driver and no-model-SDK bans are additionally
enforced by eslint). `pnpm jscpd:check` is the duplication budget. Both are part
of the gate; see `docs/ai-context/architecture/fitness-functions.md`.

The keystone test (`packages/engine/test/keystone.test.ts`) requires Chromium and runs the runtime end-to-end against a real browser. Run it for anything touching page interaction, the runtime, or auth strategies.

Every behavior-change diff verifies this gate locally before pushing. Never push and hope CI catches it. CI runs the same gate; a CI failure on push is a self-inflicted wound.

## CI and the merge gate

- The merge gate is the Woodpecker pipeline in `.woodpecker/ci.yaml` at the exact head commit of the pull request. Woodpecker runs on push events only, so a pull request gets its status from the push to its branch. Merge only when the pipeline for the head SHA being merged is green. A green run on an earlier commit of the branch does not count.
- The `main` ruleset requires the Woodpecker status `ci/woodpecker/push/ci` besides blocking branch deletion and force push. `ci.yaml` does not run on pushes to `main`: a PR merges on green at its exact head, so main equals the gated tree and is not gated twice.
- Pipeline steps: setup, build, typecheck, lint, format-check, architecture (depcruise, jscpd, the screenshot plan test), test, audit (`pnpm audit:prod`, licenses, lockfile lint), package-contents (`scripts/audit-package-contents.mjs`) and secret-scan (trufflehog over the pushed commit range, `scripts/secret-scan-range.sh`).
- `build` also builds the docs site (the website package is part of `pnpm build`, with its prose, agent-surface and accessibility checks), so there is no separate docs step. The keystone suite skips itself in the `test` step because the CI image has no Chromium binary.
- `.woodpecker/browser-tests.yaml` runs the keystone suite and the browser cases of `egress-proxy.test.ts` in real Chromium, on pushes to branches other than `main` that change `packages/engine/`, `packages/viewer/`, `pnpm-lock.yaml` or the workflow file. The `main` ruleset does not require its status, so check `ci/woodpecker/push/browser-tests` by hand before merging an engine change. The filter reads the files of one push: when a later push does not run it, look at the last commit that did.
- Releases run in `.woodpecker/release.yaml`, a separate Woodpecker workflow on the `manual` event only. The owner, or an agent the owner authorises, starts it with `RELEASE_TAG`; after verify and dry-run it stages the eleven packages on npm with a stage-only token (no provenance); the owner approves each staged version with 2FA, in one command with `scripts/release-approve.mjs`. Its `publish` step is the only place the publish secret is named, and the secret is restricted to the `manual` event. See `RELEASING.md`.
- `.woodpecker/visual-captures.yaml` is an informational job, not a required check: on pushes to branches other than `main` that change `website/`, `packages/viewer/` or `scripts/visual-*.mjs`, it renders the docs site and a sample viewer pack in Chromium (390 and 1280 px, light and dark) on a CI runner, and its capture step has `failure: ignore`.
- Its screenshots land in a host folder per pipeline number, folders older than 14 days are pruned, and the `publish` step prints the folder and the file list in the log. See `docs/ai-context/ux/visual-captures.md`.
- No GitHub Actions workflow remains. CI and releases run on Woodpecker.

## Related

- [`SECURITY.md`](SECURITY.md): vulnerability reporting + trust posture.
- [`CONTRIBUTING.md`](CONTRIBUTING.md): contributor workflow + DCO posture.
- [`MAINTAINERS.md`](MAINTAINERS.md): maintainer roster + decision-making.
- [`RELEASING.md`](RELEASING.md): release checklist.
- [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md): runtime third-party dependencies.
