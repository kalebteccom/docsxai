// `docsxai` CLI help text. Split out of cli.ts so the dispatch barrel and every command cluster
// can share the one authoritative USAGE string (commands print it on a missing-arg bail; the
// barrel prints it for --help / unknown-command). Text only, no imports, the truest leaf.

export const USAGE = `docsxai: deterministic execution CLI

Usage:
  docsxai init <workspace-dir> [--app-url <url>] [--auth manual-capture|none] [--role <role>]
      [--ttl <dur>] [--capture-trigger console|button] [--auth-cookie <name>]
      [--ignore-https-errors] [--persist tmp] [--force] [--example]
  docsxai add-flow <workspace-dir> --from <flow.md|.yaml> [--name <flow>] [--force]
  docsxai inspect <workspace-dir> [--url <url>] [--selector <css>] [--cdp <endpoint>]
      [--wait <ms>] [--wait-for <css>] [--headed] [--ignore-https-errors] [--role <role>]
  docsxai run <workspace-dir> [--flow <name>] [--base-url <url>] [--headed]
      [--ignore-https-errors] [--stop-after <step-id>] [--start-from <step-id>]
      [--variant <id>] [--cdp <endpoint>] [--pause] [--concurrency <N>]
      [--device-scale-factor <1-4>]
  docsxai run <workspace-dir> --verify-determinism [--runs <2-5>] [--format text|md|json]
      [--flow <name>] [--base-url <url>] [--concurrency <N>]
  docsxai lint <workspace-dir> [--flow <name>] [--format text|json]
  docsxai flow-tree <workspace-dir> [--format text|json]
  docsxai diagnose <workspace-dir> --flow <name> --step <step-id> [--variant <id>]
      [--cdp <endpoint>] [--format text|json]
  docsxai doctor [<workspace-dir>] [--offline] [--format text|json]
  docsxai style <workspace-dir> [--check] [--format text|json]
  docsxai zip <workspace-dir> [--out <output.zip>] [--include-viewer]
  docsxai baseline <workspace-dir> [--out <dir>]
  docsxai diff <workspace-dir> [--against <dir>] [--format text|md|json] [--fail-on warn|fail]
  docsxai export adf <workspace-dir> [--flow <name>] [--mode single|page-tree]
      [--title <text>] [--out <dir>]
  docsxai export playwright <workspace-dir> [--flow <name>] [--out <dir>]
  docsxai plugins <list|info|sync> <workspace-dir> [<namespace>] [--format text|json]
  docsxai login --backend-url <url> [--oauth <workspace-dir>]
  docsxai push <workspace-dir> [--kind calibrate|run|edit] [--author <name>]
  docsxai pull <workspace-dir> [--rev <id>]
  docsxai render <workspace-dir> [--lang <locale>] [--open]
  docsxai burn <workspace-dir> [--flow <name>] [--out <dir>] [--report <file>]
      [--no-connector-outline] [--strict-glyphs]
  docsxai site <workspace-dir> [--out <dir>] [--build] [--title <text>] [--accent <hex>]
      [--lang <locale>] [--flow <name>]
  docsxai pack <workspace-or-raw-dir> [--from-raw] [--out <dir>] [--public-prefix <path>]
      [--no-optimise] [--generated-for <text>]
  docsxai pack <workspace-or-raw-dir> --check --against <pack-dir> [--from-raw]
      [--threshold <pct>]
  docsxai capture-auth <workspace-dir> [--base-url <url>] [--role <role>] [--auth-cookie <name>]
      [--cdp <endpoint>] [--fresh] [--headless] [--ignore-https-errors]
  docsxai --help
  docsxai --version

Notes:
  • A *workspace* (created by \`init\`) holds flows/<flow>.flow.yaml, docs/, auth/strategy.yaml, .auth/, .viewer/,
    and a .docsxai.json config. Put it OUTSIDE the app's source repo, docsxai documents a running app from
    outside and never writes into the app repo.
  • init --example makes a workspace for https://example.com with no login and writes
    flows/hello.flow.yaml, so run and render --open are all that's left. It can't be combined with
    --app-url, --auth, --role, --ttl, --capture-trigger or --auth-cookie.
  • run / capture-auth read app_url + ignore_https_errors from .docsxai.json if you don't pass the flags.
  • run launches Chromium; if no browser binary is present, install one:  npx playwright-core install chromium
  • --ignore-https-errors accepts self-signed/invalid TLS (e.g. an app's local HTTPS dev cert)
  • run --stop-after <step-id> runs only a prefix of the flow (up to & incl. that step; later steps keep
    their annotations and screenshots); --pause keeps the
    (headed) browser open at the last step run, so you can inspect the live state mid-flow when calibrating
    (pair with --flow <name>). For waiting on a slow backend op, give a step a wait_for of the form
    { selector: $x, timeout_ms: 180000 }, a per-step override of the default ~30s selector-wait timeout.
    For a page that settles late (web fonts swapping, images arriving), use wait_for: settled: it waits for
    fonts, the images in view and the layout of what's on screen to stop changing, within the step's
    timeout_ms (default 10s), and halts with the cause if the page never settles.
  • run --concurrency <N> runs up to N flows in parallel (each its own Chromium session, isolated; default 1).
    Useful when several flows share a long preamble, total wall time = max(per-flow), not sum. Force-clamped
    to 1 when --pause / --stop-after / --start-from / --cdp is set. The target app must tolerate multiple sessions from one user.
  • run --device-scale-factor <1-4> captures at that many device pixels per CSS pixel (a whole number or one
    decimal, default 1): at 2 a 1280 by 800 viewport gives a 2560 by 1600 PNG. DOCSX_DEVICE_SCALE_FACTOR sets it
    when the flag is absent. annotations.json records device_scale_factor above 1; its boxes are in the PNG's
    own pixels, and burn reads the factor from it. Not combinable with --cdp (the attached browser owns its scale).
  • run --start-from <step-id> --flow <name> SKIPS every step before <step-id> and starts execution there,
    the inverse of --stop-after. Pair with --cdp to attach to a Chrome that's already in the post-prior-steps
    state (e.g. left over from a paused previous run) and iterate on the new tail step in seconds rather
    than re-walking the whole extends chain. New annotations MERGE into the existing annotations.json by
    step id; the other steps' annotations and screenshots are preserved.
  • A flow with a top-level \`matrix:\` (locales, color_schemes, viewports) expands into one variant per
    combination. run gives each variant its own Chromium session and writes docs/<flow>/<variant>/
    {screenshots/, annotations.json, halts/} (variant id: <locale>.<scheme>.<viewport>, axes the matrix
    leaves out are dropped). run --variant <id> runs one variant. lint lists the variants (R015), flow-tree
    prints them, diagnose --variant <id> picks one. --cdp cannot run a matrix flow.
  • run --cdp <endpoint> attaches to a running Chrome (start it with --remote-debugging-port=N) instead of
    launching one. docsxai won't close that Chrome. When --cdp is set, the cached storageState is NOT
    loaded into the context, the attached Chrome keeps its own auth state. Useful with --start-from for a
    fast iteration loop on long-async flows.
  • run --verify-determinism runs the selected flows N times (--runs, 2 to 5, default 2), each into its own
    root under <ws>/.docsxai-verify/run-<k>/, then byte-compares every artefact: annotations.json, screenshots,
    step markdown, locators, halt context. The workspace output is written only when every run agrees (run 1's
    files are copied in, the bytes a plain run writes); on any difference or halt it is left untouched. The run
    roots are removed at the end. The report goes to stdout (--format text|md|json, default text; progress goes to
    stderr) and names the first differing artefact by path with a cause: the JSON key path, the changed-pixel
    region of a PNG, the first differing line of text, or the sizes. Exit 0 identical, 1 differing or a flow
    halted, 2 bad flags. Not combinable with --pause / --stop-after / --start-from / --cdp.
  • capture-auth runs the role's auth strategy (manual-capture: a headed, instrumented browser you log
    into; window.__docsxai.capture() or an injected button snapshots the session) and caches
    it to <workspace-dir>/.auth/<role>.json for subsequent \`run\`s. It prints the captured cookie jar so you
    can identify the app's real auth/session cookie.
  • capture-auth keeps a persistent Chrome profile at <workspace>/.auth/chrome-profile/ (gitignored), re-running
    it reuses the login (just trigger capture again). Use --fresh for a clean profile (forces a fresh login).
  • --cdp <endpoint> makes capture-auth *attach to an already-running Chrome* (start it with
    --remote-debugging-port=N --disable-web-security --user-data-dir=<dir>) instead of launching a fresh one,
    use this to capture from the Chrome you are already logged into (and that a browser agent may be
    driving for discovery), so you don't log in twice. docsxai won't close that Chrome. (--cdp ignores --fresh.)
  • auth_cookie (set via \`init --auth-cookie\`, \`capture-auth --auth-cookie\`, or hand-edited into
    auth/strategy.yaml) names that cookie; when set, the cached session's expiry tracks *that* cookie's
    expiry and not the \`ttl\` guess (an interactive SSO login leaves ephemeral IdP scratch cookies, so
    \`min(cookie.expires)\` ≈ now, don't rely on it). If unset/unfound, \`ttl\` (or a 1h default) is used.
  • inspect opens the app in a headless (or --headed) browser *with the cached session loaded* and prints the
    page's [data-testid] elements (or, with --selector, matching elements' HTML), for pinning locators when
    hand-authoring a flow-file (the captured session can't be replayed in a browser the agent's MCP controls
    because the auth cookie is usually httpOnly; inspect does the storageState→Playwright bridge for you). On a
    slow SPA, settle before the snapshot with --wait <ms> (default 800) or --wait-for '<css>'. --cdp <endpoint>
    attaches to an already-running Chrome (e.g. the one from capture-auth --cdp) instead of launching one.
    --ignore-https-errors accepts a self-signed/invalid TLS certificate (also read from ignore_https_errors in .docsxai.json).
  • add-flow (calibrate is deprecated since 0.3.0 and removed in 0.5.0) takes a *structured flow-guide* (a flow-file in
    YAML, or a .md with a yaml fenced block) and writes flows/<name>.flow.yaml + a default docs/style.yaml.
    Loose-prose descriptions / live element-picking need the host agent, that's the /docsxai:add-flow *skill*
    (see the plugin), which then refines/produces the flow-file; this CLI command covers only the
    deterministic structured-input case. A flow file that is already there with different content is
    left alone (exit 1) unless --force is given.
  • lint runs pure-static checks across the workspace's flow-files, no Playwright, no live page. Rules:
    R001 (deep extends chain), R002 (annotation anchored to a likely-unmounting click/navigate target),
    R003 (selector wait_for with no timeout_ms on a long-async-looking step), R004 (bare [data-*=…]
    selector that may hit hidden duplicates), R005 (missing extends target), R006 (unused locator),
    R007 (terminal step with no success criterion), R008 (optional step with no wait_for or success),
    R009 (wait_for: element_stable with no target), R010 (annotation on a redacted element),
    R011 (optional step with no timeout_ms), R012 (hide step with no target), R013 (step targets or
    anchors an element hidden earlier), R014 (wait step that only sleeps), R015 (matrix variants in
    run order), R016 (unused copy_by_locale key), R017 (flow name differs from file name).
    Exit 1 if any warning/error; 0 otherwise. --format json emits machine-readable output for tooling.
  • flow-tree prints the workspace's extends graph (root flows + their descendants), plus any orphans
    (flows whose extends parent isn't in the workspace) and resolution issues (cycles / step-id collisions
    across the merge). Pure-static, ~no I/O beyond reading the flow files. Exit 1 if any issues.
  • diagnose gathers halt context for a specific step (the step's selector/wait_for/success, the halt
    screenshot if one exists, and, with --cdp, a live actionable() probe of the target on the running
    page) and prints recommendations (selector / wait_for / success / annotation_target / split_step /
    investigate). The engine never patches the flow-file itself, that's the agent's explicit opt-in
    action. --format json emits machine-readable output for an agent to act on. Pair with
    --start-from <step-id> --cdp on a follow-up run to validate the fix in seconds.
  • doctor health-checks the environment + workspace: Node >= 26, Chromium presence (with the install
    command), .docsxai.json found + valid (fields, burn.theme shape), write access to the workspace and
    its output dirs, flow-file parses, auth descriptor + cached-session freshness, a short HEAD to
    app_url (--offline skips it), backend reachability and login state (when backend_url is set), the
    plugin declarations and lock (same inspection as \`plugins list\`, no plugin code is executed),
    where the viewer was found, and environment settings. The first line is the docsxai version; one
    \`ok:\` or \`fail:\` line per check follows, and the last line names the next command for the
    workspace's state (init --example, add-flow, run or render --open). --format json prints one
    document (schema docsxai/doctor@1). Exit 1 if any line is \`fail:\`.
  • style initialises docs/style.yaml + derived docs/style.json if absent (otherwise validates the
    existing YAML against the schema and rederives the JSON). --check additionally scans every
    docs/<flow>/<step>.md user-facing write-up for jargon leaks against the style's pruning_rules
    (e.g. VERIFY / WAIT / data-testid leaking into user-facing prose). The engine never re-shapes
    prose itself (LLM-agnostic), the agent does that at calibration time; this command is the
    enforcement layer for the semantic-reshape exit criterion. --format json emits machine-readable
    output for tooling.
  • zip packages the workspace's doc pack into a single archive for hand-off. Includes flows/, docs/,
    .docsxai.json, auth/strategy.yaml (env-var names only, no creds), README.md. Excludes .auth/
    (local session state), **/halts/ (debug screenshots), .viewer/ by default (re-renderable
    from the doc pack; pass --include-viewer to bundle it). Defaults output to <workspace-name>.zip
    in the current dir; override with --out <path>. Zips in-process (no system 'zip' binary needed)
    and deterministically, sorted entries, fixed mtime, fixed compression, so the same doc pack
    always produces a byte-identical archive.
  • baseline snapshots the doc pack, flows/, docs/<flow>/*.md, annotations.json, screenshots/, and
    docs/locators.yaml, into <ws>/.baseline/ (or --out <dir>). Commit the baseline: it's the "before"
    that diff compares against in CI. --out replaces an existing flows/ or docs/ only when they come
    from a baseline.
  • diff compares the workspace against a baseline (default <ws>/.baseline/, or --against <dir>) and
    emits a deterministic drift report: per flow, step field deltas (id-keyed), annotation moves,
    screenshot pixel diffs (changed-pixel count / % / changed-region bbox; dimension changes flagged
    distinctly), prose line-change counts, and locator changes. --format md is PR-comment-ready.
    --fail-on warn|fail exits 1 when the report severity is at/above the threshold (screenshot
    severity: ≥1% changed pixels = warn, ≥5% = fail; structural changes = warn).
  • export playwright emits one self-contained Playwright .spec.ts per flow (extends resolved) into
    <ws>/.export/tests/ (or --out <dir>), locators as consts, steps as page actions, success criteria
    as expect() assertions, environment as test.use(); optional steps are try/catch-wrapped. Generated
    files say so in a header: regenerate, don't hand-edit.
  • render builds the static viewer by spawning the docsxai-viewer bin, resolved in order: the
    DOCSX_VIEWER_BIN env var (path to the viewer's bin script), the @docsxai/viewer
    package installed next to the engine, then \`docsxai-viewer\` on PATH. --lang sets the language of the
    text the viewer adds, e.g. es or es-ES (default en; a tag with no translation gives en). --open then
    opens .viewer/index.html in the default browser; where none can be opened it prints the path instead.
  • burn bakes each flow's annotations (halo, badge, callout) into copies of its clean screenshots, for
    surfaces that can't run the interactive viewer, via the same viewer bin as render. Reads
    <ws>/docs/<flow>/annotations.json and writes docs/<flow>/burned/<step>.png (or <out>/<flow>/<step>.png
    with --out). --flow limits it to named flows (repeatable); the default is every flow with annotations.
    --report <file> writes a JSON placement report (callout and badge boxes, overlaps, callouts flagged
    unplaceable), resolved under the workspace when relative. The workspace's burn.theme block (.docsxai.json)
    sets the look; see docs/burn-theming.md. --no-connector-outline skips reading the screenshot's pixels: an
    arrow or stem stays plain ink (by default one over a dark part gets a white outline), a themed line keeps
    the callout's outline colour, and no text is estimated from the pixels. A caption with characters the
    font can't draw (Japanese, Arabic, Hebrew, Thai with the bundled Inter) prints a warning naming the
    annotation and script and gets missing_glyphs in the report; --strict-glyphs makes it exit 1.
  • site writes an Astro Starlight docs site project from <ws>/docs and <ws>/flows into --out (default
    <ws>/site), preferring burned images. --build also runs the Astro build into <out>/dist. --title names
    the site (default "Documentation"), --accent sets the accent colour as a hex value, --lang sets the
    site's language (same rule as render), --flow limits it to named flows (repeatable). Runs the viewer's
    \`site\` through the same bin resolution as render; its exit code is the command's.
  • pack builds the screenshot pack a docs site or README ships: it burns each step's annotations into its
    clean screenshot, optimises the PNG losslessly with the external \`oxipng\` binary (on PATH, or
    $DOCSX_OXIPNG_BIN; \`brew install oxipng\`; --no-optimise skips it), names it
    <flow>/<step>.<hash8>.png from the final bytes, and writes manifest.json (docsxai/screens-pack@2: flows,
    steps, localised alt, variants keyed <locale>.<theme>.<viewport> with src, size and callouts). <dir> is a
    workspace (docs/ plus a pack.json naming which capture flow feeds which variant, and the alt text) or,
    with --from-raw or no docs/, a raw capture directory (<flow>/<step>/<locale>.<theme>.<viewport>.png with a
    .json sidecar, step.json and flow.json). --out defaults to <workspace>/.screens and is required for a raw
    directory. Files the previous manifest listed and the new one does not are deleted by exact path; nothing
    else in --out is touched. Loopback and private-network addresses, emails, non-Bearer Authorization headers,
    URL-query tokens and obvious secrets in alt, caption, title or callout text stop the build. Runs the
    viewer's \`pack\` through the same bin resolution as render.
  • pack --check rebuilds the pack in memory (no oxipng, nothing written) and compares it with the committed pack
    in --against (required): equal hash is unchanged, otherwise a pixel diff gives changed %, the changed region and
    a pass or fail against --threshold (default 0.5). A resized, new or missing variant, or a committed file
    that does not match its name, always fails. Exit 1 on any failure, 2 on a bad argument. The report has no
    timestamps. The old \`docsxai drift\` still works for now: it prints a deprecation warning and runs pack --check.
  • login validates a bearer token against a backend URL, hits /v1/health, /v1/workspaces. Reads
    the token from DOCSX_TOKEN env var. Prints what the backend sees if the call succeeds,
    or a clear error if not. Stateless: doesn't store anything; configure the env var in your shell.
    login --oauth <workspace-dir> instead signs in as a person: OAuth 2.1 authorization code + PKCE against
    the backend. It prints a URL to open in a browser and stores the tokens at
    <workspace-dir>/.auth/backend-token.json (mode 0600); push, pull and run read them from there.
  • push serialises the workspace's doc pack (flows + annotations + screenshots + style + locators)
    and POSTs it as a new revision against the backend named in .docsxai.json (backend_url +
    optionally backend_workspace_id / backend_project_id; created on first push if absent and
    persisted to the config). --kind defaults to "calibrate"; --author defaults to the OS user.
  • pull fetches a revision's artifacts back into the workspace files (default: the newest finalized
    revision). Useful for syncing with someone else's edits or rolling back to a named revision. It
    deletes no flow: local flows the revision lacks are kept and listed.
  • A command that works on a workspace takes its directory as the first argument. Reports and data go to
    stdout; progress lines and warnings go to stderr where a command already splits them. Output has no
    colour. An error prints \`<command>: what failed\`, then \`next: <command to run>\` when there is one.
    Exit 0 success, 1 runtime failure, 2 usage error; Ctrl-C prints one line with the command to rerun and
    exits 130. An error no command handled is a bug: it prints one \`docsxai: unexpected error\` line; set
    DOCSX_DEBUG=1 to print its stack trace.
  • --version (or -v) prints \`docsxai <version>\` and exits 0.
  • --format json (lint, flow-tree, diagnose, style, diff, plugins, doctor, run --verify-determinism) is the
    machine-readable output; the text formats are for people and may change.
  • run, add-flow, burn, pack, zip, baseline, push, pull and doctor end with one line,
    \`<command>: <result> …\`, naming the counts and where the output went (run --verify-determinism
    ends with its report).

Examples:
  docsxai init ~/docsxai/my-app --app-url https://app.example.com
  docsxai capture-auth ~/docsxai/my-app
  docsxai add-flow ~/docsxai/my-app --from login.flow.yaml
  docsxai inspect ~/docsxai/my-app --url https://app.example.com/login
  docsxai run ~/docsxai/my-app --flow login
  docsxai run ~/docsxai/my-app --verify-determinism --runs 3 --format md
  docsxai lint ~/docsxai/my-app --format json
  docsxai flow-tree ~/docsxai/my-app
  docsxai diagnose ~/docsxai/my-app --flow login --step submit
  docsxai style ~/docsxai/my-app --check
  docsxai zip ~/docsxai/my-app --out my-app.zip
  docsxai export adf ~/docsxai/my-app --flow login --mode single
  docsxai export playwright ~/docsxai/my-app --out ./e2e
  docsxai plugins list ~/docsxai/my-app
  docsxai login --backend-url https://docsxai.example.com
  docsxai render ~/docsxai/my-app
  docsxai render ~/docsxai/my-app --lang es
  docsxai burn ~/docsxai/my-app --flow login --out ~/docsxai/my-app/burned
  docsxai site ~/docsxai/my-app --title "Help centre" --build
  docsxai pack ~/docsxai/my-app --out ~/docsxai/my-app/.screens
  docsxai pack ~/docsxai/my-app --check --against ./public/screens
  docsxai baseline ~/docsxai/my-app
  docsxai diff ~/docsxai/my-app --fail-on warn
  docsxai doctor ~/docsxai/my-app
  docsxai push ~/docsxai/my-app --kind run
  docsxai pull ~/docsxai/my-app --rev r12`;
