// capture-auth: run a role's auth strategy against a live browser and cache the session.
// Split from cli-commands-session.ts to keep both files under the max-lines ceiling.

import { promises as fs } from "node:fs";
import * as path from "node:path";
import {
  makeStrategy,
  parseAuthStrategyFile,
  resolveCredsEnv,
  resolveStateCache,
  storageStateFileName,
} from "./auth.js";
import { describeBrowserLaunch } from "./browser-launch-error.js";
import { PlaywrightInstrumentedBrowser } from "./playwright-instrumented-browser.js";
import { loadWorkspaceConfig, resolveWorkspacePath } from "./workspace.js";
import { bareValueFlagExit } from "./cli-shared.js";
import { parseCommandFlags } from "./cli-flags.js";
import { redactUrlsIn, shellQuote, usageError, withNext } from "./cli-messages.js";
import { explainAuthFailure, warnUnusableConfig } from "./cli-backend-errors.js";
import { connectionAuth, isConnectionStrategy } from "./run-auth.js";

export async function cmdCaptureAuth(args: string[]): Promise<number> {
  const parsed = parseCommandFlags("capture-auth", args);
  if (typeof parsed === "number") return parsed;
  const { positionals, flags } = parsed;
  const projectDir = positionals[0];
  if (!projectDir) return usageError("capture-auth", "missing <workspace-dir>");
  const bare = bareValueFlagExit("capture-auth", flags, ["base-url", "role", "auth-cookie", "cdp"]);
  if (bare !== undefined) return bare;
  const wsCfg = await loadWorkspaceConfig(projectDir);
  if (!wsCfg) await warnUnusableConfig("capture-auth", projectDir);
  const baseURL =
    (typeof flags.get("base-url") === "string" ? (flags.get("base-url") as string) : undefined) ??
    wsCfg?.app_url;
  if (!baseURL) {
    return usageError(
      "capture-auth",
      "--base-url <url> is required (or set app_url in the workspace's .docsxai.json)",
    );
  }
  const headless = flags.get("headless") === true;
  const ignoreHTTPSErrors =
    flags.get("ignore-https-errors") === true || !!wsCfg?.ignore_https_errors;
  const authCookie =
    typeof flags.get("auth-cookie") === "string" ? (flags.get("auth-cookie") as string) : undefined;
  const cdp = typeof flags.get("cdp") === "string" ? (flags.get("cdp") as string) : undefined;
  const fresh = flags.get("fresh") === true;
  // Persistent Chrome profile under the workspace, re-running capture-auth reuses the login. (Not when attaching, or with --fresh.)
  const profileDir =
    fresh || cdp ? undefined : resolveWorkspacePath(projectDir, ".auth", "chrome-profile");

  const descriptorPath = resolveWorkspacePath(projectDir, "auth", "strategy.yaml");
  let descriptorText: string;
  try {
    descriptorText = await fs.readFile(descriptorPath, "utf8");
  } catch {
    process.stderr.write(
      `capture-auth: ${withNext(`no auth descriptor at ${descriptorPath} (a workspace made with --auth none has none; if the app needs no login, skip capture-auth)`, "write auth/strategy.yaml (`docsxai init <new-dir>` scaffolds an example to copy)")}\n`,
    );
    return 1;
  }
  let role: string;
  let roleAuth;
  try {
    const descriptor = parseAuthStrategyFile(descriptorText, descriptorPath);
    role =
      typeof flags.get("role") === "string"
        ? (flags.get("role") as string)
        : descriptor.default_role;
    const ra = descriptor.roles[role];
    if (!ra) {
      const roles = Object.keys(descriptor.roles).join(", ");
      process.stderr.write(
        `capture-auth: role "${role}" not in ${descriptorPath} (roles: ${roles}); pass --role <role>\n`,
      );
      return 1;
    }
    roleAuth = ra;
  } catch (e) {
    process.stderr.write(
      `capture-auth: ${withNext((e as Error).message, `fix ${shellQuote(descriptorPath)}, then docsxai capture-auth ${shellQuote(projectDir)}`)}\n`,
    );
    return 1;
  }

  let creds: Record<string, string>;
  try {
    creds = resolveCredsEnv(roleAuth);
  } catch (e) {
    process.stderr.write(
      `capture-auth: ${withNext((e as Error).message, `export the variables named above, then docsxai capture-auth ${shellQuote(projectDir)}`)}\n`,
    );
    return 1;
  }

  // These sign in on every connection, so there is nothing to launch or cache: check the config.
  if (isConnectionStrategy(roleAuth.strategy)) {
    try {
      await connectionAuth({ workspaceDir: projectDir, role, roleAuth, baseURL });
    } catch (e) {
      const next = `fix ${shellQuote(descriptorPath)} or the variables it names, then docsxai capture-auth ${shellQuote(projectDir)}`;
      process.stderr.write(`capture-auth: ${withNext((e as Error).message, next)}\n`);
      return 1;
    }
    process.stdout.write(
      `capture-auth: role "${role}" (${roleAuth.strategy}) is set up. It signs in on every run, so there is no session to cache\n` +
        `  next: docsxai run ${shellQuote(projectDir)}\n`,
    );
    return 0;
  }

  // Resolved before the browser opens: a cache that cannot be used stops here, not after a login.
  let cache;
  try {
    cache = await resolveStateCache(roleAuth, projectDir);
  } catch (e) {
    process.stderr.write(
      `capture-auth: ${explainAuthFailure(e, wsCfg?.backend_url, projectDir)}\n`,
    );
    return 1;
  }

  let strategy;
  try {
    strategy = makeStrategy(roleAuth, {
      instrumentedBrowser: () =>
        new PlaywrightInstrumentedBrowser({
          headless,
          ignoreHTTPSErrors,
          ...(cdp ? { connectOverCdp: cdp } : {}),
          ...(profileDir ? { profileDir } : {}),
        }),
    });
  } catch (e) {
    process.stderr.write(`capture-auth: ${(e as Error).message}\n`);
    return 1;
  }

  try {
    process.stdout.write(
      `capture-auth: launching browser for role "${role}" (${roleAuth.strategy})${cdp ? `, attaching to ${cdp}` : profileDir ? ", reusing saved profile if present" : ", fresh profile"}; log in if prompted, then trigger capture…\n`,
    );
    const result = await strategy.authenticate({ creds, options: roleAuth.options, baseURL, role });

    const cookies = result.storageState.cookies ?? [];
    process.stdout.write(
      `capture-auth: captured ${cookies.length} cookie(s)${cookies.length ? " (newest expiry first):" : ""}\n`,
    );
    for (const c of [...cookies].sort((a, b) => (b.expires || 0) - (a.expires || 0))) {
      const exp =
        c.expires && c.expires > 0 ? new Date(c.expires * 1000).toISOString() : "(session)";
      process.stdout.write(`    ${c.name}  @${c.domain}  expires ${exp}\n`);
    }

    const { expiresAt, source } = await cache
      .save(role, result, roleAuth, Date.now(), authCookie ? { authCookie } : {})
      .catch((e: unknown) => {
        // Explained here: a network error from the strategy itself is not about the backend.
        throw new Error(explainAuthFailure(e, wsCfg?.backend_url, projectDir));
      });
    const where =
      roleAuth.cache.store === "backend"
        ? "the backend (encrypted on this machine)"
        : path.join(projectDir, ".auth", storageStateFileName(role));
    process.stdout.write(
      `capture-auth: cached ${role} → ${where}\n` +
        `  expires ${new Date(expiresAt).toISOString()}  (from ${source}; re-run when it lapses)\n`,
    );
    if (!/^auth-cookie/.test(source)) {
      process.stdout.write(
        `  tip: pick the app's auth/session cookie from the list above and set 'cache.auth_cookie: <name>' in\n` +
          `       ${path.join(projectDir, "auth", "strategy.yaml")} (or pass --auth-cookie <name>) so the cache tracks its real expiry.\n`,
      );
    }
    return 0;
  } catch (e) {
    const problem = describeBrowserLaunch((e as Error).message, cdp);
    process.stderr.write(
      `capture-auth: ${problem.next ? withNext(problem.reason, problem.next) : redactUrlsIn((e as Error).message)}\n`,
    );
    return 1;
  }
}
