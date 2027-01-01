// Operator-only settings for the wiki-push strategy. Which publisher code runs, which env vars it
// is handed and which hosts a config URL may name all come from the backend's environment, never
// from a webhook config (any bearer holder can write one) or the materialised workspace.

import * as fs from "node:fs";
import * as path from "node:path";

/** Publisher plugin directories, absolute, separated by `path.delimiter`. */
export const PLUGIN_DIRS_ENV = "DOCSX_BACKEND_PLUGIN_DIRS";
/** Comma-separated https origins a `plugin_config` URL may point at. */
export const PUBLISHER_ORIGINS_ENV = "DOCSX_BACKEND_PUBLISHER_ORIGINS";
/** Comma-separated env var names passed to the publisher as `secretsEnv`. */
export const PUBLISHER_ENV_ENV = "DOCSX_BACKEND_PUBLISHER_ENV";

/** `plugin_config` keys checked as URLs: `url`, `base_url`, `graph_base_url`, ... */
const URL_KEY_RE = /(^|_)url$/;

const csv = (v: string | undefined): string[] =>
  (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

const originOf = (o: string): string => {
  try {
    return new URL(o).origin;
  } catch {
    return "";
  }
};

/** The configured plugin dirs, in the order they are listed. */
export function pluginDirs(env: NodeJS.ProcessEnv): string[] {
  return (env[PLUGIN_DIRS_ENV] ?? "").split(path.delimiter).filter(Boolean);
}

/**
 * A publisher plugin directory that could not be used. The message ends up in run history, which
 * project token holders read, so it gives the directory's position in the list and never a path.
 */
export class PublisherLoadError extends Error {
  constructor(position: number, reason: string, cause?: unknown) {
    super(`publisher plugin directory ${position} ${reason}`, { cause });
    this.name = "PublisherLoadError";
  }
}

/** Real path of the plugin's `register` module, or undefined when it leaves the plugin dir. */
export function registerModulePath(dir: string, register: string): string | undefined {
  const root = fs.realpathSync(dir);
  const entry = fs.realpathSync(path.resolve(root, register));
  return entry.startsWith(root + path.sep) ? entry : undefined;
}

/**
 * Why `plugin_config` is refused, or undefined. `sources` is never accepted, and every URL-valued
 * key must be an https URL without credentials on an origin in `DOCSX_BACKEND_PUBLISHER_ORIGINS`.
 */
export function pluginConfigProblem(
  config: Record<string, unknown> | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (!config) return undefined;
  if ("sources" in config) {
    return `plugin_config.sources is not accepted: publisher directories come from ${PLUGIN_DIRS_ENV} on the backend`;
  }
  const origins = new Set(csv(env[PUBLISHER_ORIGINS_ENV]).map(originOf));
  for (const [key, value] of Object.entries(config)) {
    if (!URL_KEY_RE.test(key)) continue;
    const field = `plugin_config.${key}`;
    if (typeof value !== "string") return `${field} must be a string URL`;
    let u: URL;
    try {
      u = new URL(value);
    } catch {
      return `${field} is not a valid URL`;
    }
    if (u.protocol !== "https:") return `${field} must be an https URL`;
    if (u.username || u.password) return `${field} must not contain credentials`;
    if (!origins.has(u.origin)) {
      return `${field} origin ${u.origin} is not in ${PUBLISHER_ORIGINS_ENV}`;
    }
  }
  return undefined;
}

/** The env vars named in `DOCSX_BACKEND_PUBLISHER_ENV` that are set. */
export function publisherSecretsEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const name of csv(env[PUBLISHER_ENV_ENV])) {
    const v = env[name];
    if (typeof v === "string") out[name] = v;
  }
  return out;
}
