// `docsxai doctor`: the per-check probe catalogue.
//
// One pure(ish) function per row of the doctor checklist, each over injectable inputs (a workspace
// dir, an env source, a fake backend, a mocked chromium probe) so per-state coverage is cheap.
// `doctor.ts` orchestrates these into the printed checklist. Pure inspection throughout: no flow
// runs, no plugin code execution, no browser launch. The network touches are the opt-in GET of
// the configured backend's /v1/health here and the `app_url` HEAD in ./doctor-checks-config.js.

import { existsSync, promises as fs } from "node:fs";
import * as path from "node:path";
import { parseAuthStrategyFile, storageStateFileName } from "./auth.js";
import { requestLimits } from "./backend-client-fetch.js";
import { storedLoginFor } from "./backend-client-token.js";
import { redactUrl, redactUrlsIn, shellQuote } from "./cli-messages.js";
import {
  EGRESS_DENY_PRIVATE_ENV,
  EGRESS_GUARD_ENV,
  envFlagOff,
  envFlagOn,
} from "./egress-guard.js";
import { FlowFileError, parseFlowFile } from "./flow-file.js";
import { chromiumExecutablePath } from "./playwright-driver.js";
import { isConnectionStrategy } from "./run-auth.js";
import { resolveViewerBin, VIEWER_BIN_ENV, VIEWER_BIN_NAME, VIEWER_PACKAGE } from "./viewer-bin.js";
import { resolveWorkspacePath, WORKSPACE_CONFIG_FILE } from "./workspace.js";

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
  fix?: string;
  /** Informational row, printed with − instead of ✓/✗; never fails doctor. */
  info?: boolean;
}

export interface DoctorOptions {
  /** Workspace dir to inspect. Default: the current working directory. */
  workspaceDir?: string;
  /** Env source (tests inject). Default `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Node version under test (tests inject). Default `process.versions.node`. */
  nodeVersion?: string;
  /** Chromium probe override (tests inject; the real probe asks playwright-core). */
  chromiumProbe?: () => Promise<{ ok: boolean; detail: string }>;
  /** fetch override for the backend health probe (tests inject). */
  fetchImpl?: typeof globalThis.fetch;
  /** Clock override for session-freshness checks (tests inject). */
  now?: number;
  /** Skip the `app_url` reachability probe (`--offline`). */
  offline?: boolean;
}

const CHROMIUM_FIX = "npx playwright-core install chromium";

/** Layer-3 default probe: does playwright-core have a cached Chromium binary?
 *  Synchronous - the sole work is the sanctioned `chromiumExecutablePath()`
 *  helper (a sync `executablePath()` + `existsSync`), no IO to await. */
export function probeChromium(): { ok: boolean; detail: string } {
  try {
    // Goes through playwright-driver's helper, the one sanctioned playwright-core entry point,
    // so doctor doesn't open a second import site for the SDK.
    const p = chromiumExecutablePath();
    if (p) return { ok: true, detail: p };
    return { ok: false, detail: "playwright-core has no Chromium binary cached" };
  } catch (e) {
    return { ok: false, detail: (e as Error).message };
  }
}

async function readTextIfExists(p: string): Promise<string | null> {
  try {
    return await fs.readFile(p, "utf8");
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Individual checks (exported for per-state unit tests)
// ---------------------------------------------------------------------------

export function checkNode(nodeVersion: string): DoctorCheck {
  const major = Number(nodeVersion.split(".")[0]);
  if (Number.isFinite(major) && major >= 26) {
    return { name: "node", ok: true, detail: `v${nodeVersion}` };
  }
  return {
    name: "node",
    ok: false,
    detail: `v${nodeVersion}, needs 26 or newer`,
    fix: "install Node 26 or newer (https://nodejs.org)",
  };
}

export async function checkChromium(
  probe: () => { ok: boolean; detail: string } | Promise<{ ok: boolean; detail: string }>,
): Promise<DoctorCheck> {
  const r = await probe();
  return r.ok
    ? { name: "chromium", ok: true, detail: r.detail }
    : { name: "chromium", ok: false, detail: r.detail, fix: CHROMIUM_FIX };
}

interface WorkspaceProbe {
  check: DoctorCheck;
  /** Parsed `.docsxai.json` when valid (doctor reads the raw JSON, schema-checked here). */
  config: Record<string, unknown> | null;
  /** True when the dir looks like a workspace at all (config file or flows/ present). */
  present: boolean;
}

/** The workspace row when the path, or the config file in it, cannot be used as given. */
function unusableWorkspace(detail: string, fix: string, present: boolean): WorkspaceProbe {
  return { check: { name: "workspace", ok: false, detail, fix }, config: null, present };
}

const JSON_KINDS = (v: unknown): string =>
  v === null ? "null" : Array.isArray(v) ? "an array" : `a ${typeof v}`;

export async function checkWorkspace(workspaceDir: string): Promise<WorkspaceProbe> {
  const root = path.resolve(workspaceDir);
  const configPath = path.join(root, WORKSPACE_CONFIG_FILE);
  const dir = await fs.stat(root).catch(() => null);
  if (!dir) {
    return unusableWorkspace(
      `workspace directory ${workspaceDir} does not exist`,
      `docsxai init ${shellQuote(workspaceDir)} --app-url <url>, or fix the path`,
      false,
    );
  }
  if (!dir.isDirectory()) {
    return unusableWorkspace(
      `workspace path ${workspaceDir} is a file, not a directory`,
      "pass the workspace directory, or docsxai init <new-dir> --app-url <url>",
      false,
    );
  }
  let text: string | null = null;
  try {
    text = await fs.readFile(configPath, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      return unusableWorkspace(
        `${configPath} cannot be read (${code ?? (e as Error).message})`,
        `chmod u+r ${shellQuote(configPath)}`,
        true,
      );
    }
  }
  const flowsDirExists = existsSync(path.join(root, "flows"));
  if (text === null) {
    return {
      check: {
        name: "workspace",
        ok: true,
        info: true,
        detail: flowsDirExists
          ? `flows/ present but no ${WORKSPACE_CONFIG_FILE} at ${workspaceDir}, \`docsxai init\` writes one`
          : `no ${WORKSPACE_CONFIG_FILE} at ${workspaceDir}, not a docsxai workspace (pass <workspace-dir> or run doctor from one); workspace checks skipped`,
        fix: `docsxai init ${shellQuote(workspaceDir)} --app-url <url>, or run doctor with a workspace dir`,
      },
      config: null,
      present: flowsDirExists,
    };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return unusableWorkspace(
      `${configPath} is not valid JSON: ${(e as Error).message}`,
      `fix the JSON syntax in ${WORKSPACE_CONFIG_FILE} at the position above`,
      true,
    );
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return unusableWorkspace(
      `${configPath} holds ${JSON_KINDS(raw)}, not a JSON object`,
      `make ${WORKSPACE_CONFIG_FILE} an object that starts with "schema": "docsxai/workspace@1"`,
      true,
    );
  }
  const cfg = raw as Record<string, unknown>;
  if (cfg.schema !== "docsxai/workspace@1") {
    return unusableWorkspace(
      `${configPath} has schema "${String(cfg.schema)}", expected "docsxai/workspace@1"`,
      `set "schema": "docsxai/workspace@1" (or re-scaffold with \`docsxai init\`)`,
      true,
    );
  }
  const appUrl = typeof cfg.app_url === "string" ? cfg.app_url : undefined;
  return {
    check: {
      name: "workspace",
      ok: true,
      detail: `${configPath} (docsxai/workspace@1${appUrl ? `, app_url ${appUrl}` : ", no app_url"})`,
    },
    config: cfg,
    present: true,
  };
}

export async function checkFlows(workspaceDir: string): Promise<DoctorCheck> {
  const flowsDir = path.join(path.resolve(workspaceDir), "flows");
  let entries: string[];
  try {
    entries = (await fs.readdir(flowsDir)).filter((e) => e.endsWith(".flow.yaml")).sort();
  } catch {
    return {
      name: "flows",
      ok: false,
      detail: `no flows/ directory at ${flowsDir}`,
      fix: `mkdir ${shellQuote(flowsDir)}, then docsxai add-flow ${shellQuote(workspaceDir)} --from <flow.yaml>`,
    };
  }
  if (entries.length === 0) {
    return {
      name: "flows",
      ok: true,
      info: true,
      detail: "flows/ is empty, add one with add-flow, or hand-author flows/<name>.flow.yaml",
    };
  }
  for (const entry of entries) {
    const p = path.join(flowsDir, entry);
    try {
      parseFlowFile(await fs.readFile(p, "utf8"), entry);
    } catch (e) {
      const msg = e instanceof FlowFileError ? e.message : (e as Error).message;
      return {
        name: "flows",
        ok: false,
        detail: `${entry} does not parse: ${msg}`,
        fix: `fix the flow-file (then \`docsxai lint ${shellQuote(workspaceDir)}\` for the full static report)`,
      };
    }
  }
  return {
    name: "flows",
    ok: true,
    detail: `${entries.length} flow-file(s) parse`,
  };
}

export async function checkAuth(workspaceDir: string, now: number): Promise<DoctorCheck[]> {
  const descriptorPath = resolveWorkspacePath(workspaceDir, "auth", "strategy.yaml");
  const text = await readTextIfExists(descriptorPath);
  if (text === null) {
    return [
      {
        name: "auth",
        ok: true,
        info: true,
        detail: "no auth/strategy.yaml, flows run with a fresh, unauthenticated context",
      },
    ];
  }
  let descriptor;
  try {
    descriptor = parseAuthStrategyFile(text, descriptorPath);
  } catch (e) {
    return [
      {
        name: "auth",
        ok: false,
        detail: (e as Error).message.replace(/\n\s*/g, " "),
        fix: "fix auth/strategy.yaml against the descriptor schema (docsxai/auth-strategy@1)",
      },
    ];
  }
  const role = descriptor.default_role;
  const roles = Object.keys(descriptor.roles).join(", ");
  const checks: DoctorCheck[] = [
    {
      name: "auth",
      ok: true,
      detail: `auth/strategy.yaml ok, role(s) ${roles} (default "${role}", strategy ${descriptor.roles[role]!.strategy})`,
    },
  ];
  const { strategy, cache } = descriptor.roles[role]!;
  const elsewhere = isConnectionStrategy(strategy)
    ? `role "${role}" signs in on every run, so there is no session to cache`
    : cache.store === "backend"
      ? `the session for role "${role}" is cached on the backend, \`run\` checks it`
      : undefined;
  if (elsewhere) {
    checks.push({ name: "auth", ok: true, info: true, detail: elsewhere });
    return checks;
  }
  // Cached-session freshness for the default role (the one `run` loads).
  const sessionPath = resolveWorkspacePath(workspaceDir, ".auth", storageStateFileName(role));
  const sessionText = await readTextIfExists(sessionPath);
  if (sessionText === null) {
    checks.push({
      name: "auth",
      ok: true,
      info: true,
      detail: `no cached session for role "${role}", \`docsxai capture-auth ${shellQuote(workspaceDir)}\` before \`run\``,
    });
    return checks;
  }
  let expiresAt: number | undefined;
  try {
    const parsed = JSON.parse(sessionText) as { expiresAt?: unknown };
    expiresAt = typeof parsed.expiresAt === "number" ? parsed.expiresAt : undefined;
  } catch {
    expiresAt = undefined;
  }
  if (expiresAt === undefined) {
    checks.push({
      name: "auth",
      ok: false,
      detail: `cached session ${sessionPath} is corrupt (no expiresAt)`,
      fix: `re-capture: docsxai capture-auth ${shellQuote(workspaceDir)}`,
    });
  } else if (expiresAt <= now) {
    checks.push({
      name: "auth",
      ok: false,
      detail: `cached session for role "${role}" expired ${new Date(expiresAt).toISOString()}`,
      fix: `re-capture: docsxai capture-auth ${shellQuote(workspaceDir)}`,
    });
  } else {
    checks.push({
      name: "auth",
      ok: true,
      detail: `cached session for role "${role}" valid until ${new Date(expiresAt).toISOString()}`,
    });
  }
  return checks;
}

export async function checkBackend(
  workspaceDir: string,
  config: Record<string, unknown> | null,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof globalThis.fetch,
): Promise<DoctorCheck> {
  const backendUrl = typeof config?.backend_url === "string" ? config.backend_url : undefined;
  if (!backendUrl) {
    return {
      name: "backend",
      ok: true,
      info: true,
      detail: "no backend_url configured, the workspace operates fully locally",
    };
  }
  // Token presence is a note, not a gate, /v1/health is unauthenticated.
  const tokenNote = env.DOCSX_TOKEN
    ? "token: DOCSX_TOKEN set"
    : (await storedLoginFor(workspaceDir, backendUrl)) === "this-backend"
      ? "token: OAuth tokens at .auth/backend-token.json"
      : "no token, push/pull need DOCSX_TOKEN or `docsxai login --oauth`";
  const base = backendUrl.replace(/\/+$/, "");
  const shown = redactUrl(base);
  try {
    const res = await fetchImpl(`${base}/v1/health`, requestLimits(2000));
    if (!res.ok) {
      return {
        name: "backend",
        ok: false,
        detail: `${shown}/v1/health → HTTP ${res.status}`,
        fix: "the backend answered but is unhealthy, try again, then contact whoever runs it",
      };
    }
    return { name: "backend", ok: true, detail: `${shown}/v1/health ok (${tokenNote})` };
  } catch (e) {
    return {
      name: "backend",
      ok: false,
      detail: `${shown}/v1/health unreachable (${redactUrlsIn((e as Error).message)})`,
      fix: "start the backend (or fix backend_url in .docsxai.json)",
    };
  }
}

/**
 * The viewer row. It names the path that resolved, never the variable or lookup order: the
 * `docsxai` bin sets the variable itself, so naming it would show users a setting they never made.
 */
export async function checkViewer(
  env: NodeJS.ProcessEnv,
  resolveFrom?: string[],
): Promise<DoctorCheck> {
  const resolution = await resolveViewerBin({
    env: env,
    ...(resolveFrom ? { resolveFrom } : {}),
  });
  if (resolution.source === "env" || resolution.source === "package") {
    const found = resolution.prefixArgs[0] ?? resolution.command;
    return { name: "viewer", ok: true, detail: `found at ${found}` };
  }
  // The PATH lookup is "trust PATH": resolveViewerBin doesn't verify it, so doctor does.
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, VIEWER_BIN_NAME);
    if (existsSync(candidate)) return { name: "viewer", ok: true, detail: `found at ${candidate}` };
  }
  return {
    name: "viewer",
    ok: false,
    detail: "not found",
    fix: `npm install -g docsxai@next (it ships the viewer), or add ${VIEWER_PACKAGE} next to the engine`,
  };
}

/** DOCSX_* env vars the docsxai packages read (engine, viewer, backend + mcp). */
export const KNOWN_DOCSX_ENV_VARS: ReadonlyArray<string> = [
  "DOCSX_TOKEN",
  "DOCSX_CACHE_KEY",
  "DOCSX_VIEWER_BIN",
  "DOCSX_ENGINE_BIN",
  "DOCSX_DATA_DIR",
  "DOCSX_OAUTH_AUTO_APPROVE",
  "DOCSX_WEBHOOK_SECRET",
  "DOCSX_BACKEND_PLUGIN_DIRS",
  "DOCSX_BACKEND_PUBLISHER_ORIGINS",
  "DOCSX_BACKEND_PUBLISHER_ENV",
  "DOCSX_OAUTH_REFRESH_TTL_DAYS",
  "DOCSX_OXIPNG_BIN",
  "DOCSX_BACKEND_DENY_PRIVATE_APP_URL",
  "DOCSX_EGRESS_GUARD",
  "DOCSX_EGRESS_DENY_PRIVATE",
  "DOCSX_MCP_TOKEN",
  "DOCSX_DEBUG",
  "DOCSX_DEVICE_SCALE_FACTOR",
];

/** On/off switches: `1`, `true` or `yes` turns one on; anything else non-empty, `0`/`false`/`no` aside, is read as off. */
const FLAG_ENV_VARS: ReadonlyArray<string> = [
  "DOCSX_BACKEND_DENY_PRIVATE_APP_URL",
  EGRESS_GUARD_ENV,
  EGRESS_DENY_PRIVATE_ENV,
];

/** Server-side switch: a doctor row never prints its name to a user. */
const OPERATOR_ONLY_FLAG_ENV_VARS: ReadonlyArray<string> = ["DOCSX_BACKEND_DENY_PRIVATE_APP_URL"];

function misspelledFlags(env: NodeJS.ProcessEnv): DoctorCheck[] {
  return FLAG_ENV_VARS.filter((k) => {
    const v = env[k];
    return v !== undefined && v.trim() !== "" && !envFlagOn(v) && !envFlagOff(v);
  }).map((k) => ({
    name: "env",
    ok: false,
    detail: `${OPERATOR_ONLY_FLAG_ENV_VARS.includes(k) ? "a backend switch" : k}=${JSON.stringify(env[k])} is not an on/off value, so the switch is off`,
    fix: "use 1, true or yes to turn it on, or unset it",
  }));
}

/**
 * The env rows. A passing row counts the recognised variables and names none of them; the viewer
 * bin variable is left out because the `docsxai` bin sets it. A failing row names the one variable
 * the user set wrong, since that is what they have to fix.
 */
export function checkEnv(env: NodeJS.ProcessEnv): DoctorCheck[] {
  const set = Object.keys(env)
    .filter((k) => k.startsWith("DOCSX_"))
    .sort();
  const counted = set.filter((k) => KNOWN_DOCSX_ENV_VARS.includes(k) && k !== VIEWER_BIN_ENV);
  const checks: DoctorCheck[] = [];
  if (counted.length === 0 && set.every((k) => KNOWN_DOCSX_ENV_VARS.includes(k))) {
    checks.push({
      name: "env",
      ok: true,
      info: true,
      detail: "no docsxai variables set, defaults apply",
    });
  } else if (counted.length > 0) {
    const noun = counted.length === 1 ? "variable" : "variables";
    checks.push({ name: "env", ok: true, detail: `${counted.length} docsxai ${noun} set` });
  }
  checks.push(...misspelledFlags(env));
  const cacheKey = env.DOCSX_CACHE_KEY;
  if (cacheKey) {
    const decoded = Buffer.from(cacheKey, "base64");
    if (decoded.length !== 32) {
      checks.push({
        name: "env",
        ok: false,
        detail: `DOCSX_CACHE_KEY must decode to exactly 32 bytes (got ${decoded.length})`,
        fix: "regenerate: openssl rand -base64 32",
      });
    }
  }
  for (const k of set) {
    // `DOCSX_WEBHOOK_SECRET_<SUFFIX>` names a per-project webhook secret.
    if (!KNOWN_DOCSX_ENV_VARS.includes(k) && !k.startsWith("DOCSX_WEBHOOK_SECRET_")) {
      checks.push({
        name: "env",
        ok: false,
        detail: `${k} is not a DOCSX_* variable any docsxai package reads (typo?)`,
        fix: "unset it or fix the spelling (the CLI reference lists the names)",
      });
    }
  }
  return checks;
}
