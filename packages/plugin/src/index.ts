// @docsxai/plugin, the Claude Code plugin (first-class invocation surface).
//
// The plugin itself is the markdown/JSON tree alongside this file:
//   .claude-plugin/plugin.json: manifest
//   commands/*.md, deterministic slash commands (thin wrappers over the `docsxai` CLI)
//   skills/*/SKILL.md, calibration skills (agent-driven; the host supplies inference)
// This module is a small TS surface over that tree, for tooling/tests.

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/** Absolute path to the plugin root (the directory containing `.claude-plugin/`). */
export const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export interface PluginManifest {
  name: string;
  version: string;
  description: string;
  author?: { name: string };
  homepage?: string;
}

/** Read and parse `.claude-plugin/plugin.json`. */
export async function readManifest(): Promise<PluginManifest> {
  const text = await fs.readFile(path.join(pluginDir, ".claude-plugin", "plugin.json"), "utf8");
  return JSON.parse(text) as PluginManifest;
}

/** Names of the slash commands the plugin ships (from `commands/*.md`). */
export async function listCommands(): Promise<string[]> {
  const entries = await fs.readdir(path.join(pluginDir, "commands")).catch(() => [] as string[]);
  return entries
    .filter((e) => e.endsWith(".md"))
    .map((e) => e.replace(/\.md$/, ""))
    .sort();
}

/** Names of the skills the plugin ships (directories under `skills/` that contain a `SKILL.md`). */
export async function listSkills(): Promise<string[]> {
  const entries = await fs
    .readdir(path.join(pluginDir, "skills"), { withFileTypes: true })
    .catch(() => []);
  const out: string[] = [];
  for (const e of entries) {
    if (e.isDirectory()) {
      const has = await fs
        .access(path.join(pluginDir, "skills", e.name, "SKILL.md"))
        .then(() => true)
        .catch(() => false);
      if (has) out.push(e.name);
    }
  }
  return out.sort();
}

// ---------------------------------------------------------------------------
// Static validation, runs in tests; also usable from a CLI / CI lint pass.
// ---------------------------------------------------------------------------

export interface ValidationIssue {
  severity: "error" | "warning";
  where: string;
  message: string;
}

/** True for an `http:` or `https:` URL with no embedded credentials. */
function isHttpUrlWithoutCredentials(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password
    );
  } catch {
    return false;
  }
}

/** Escape regex metacharacters so a literal filename cannot alter a pattern. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Validate the manifest's shape + content. Synchronous; no I/O beyond what the caller already did. */
export function validateManifest(m: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const where = ".claude-plugin/plugin.json";
  if (typeof m !== "object" || m === null) {
    return [{ severity: "error", where, message: "manifest must be an object" }];
  }
  const o = m as Record<string, unknown>;
  const name = Object.hasOwn(o, "name") ? o.name : undefined;
  const version = Object.hasOwn(o, "version") ? o.version : undefined;
  const description = Object.hasOwn(o, "description") ? o.description : undefined;
  const homepage = Object.hasOwn(o, "homepage") ? o.homepage : undefined;
  const author = Object.hasOwn(o, "author") ? o.author : undefined;
  if (typeof name !== "string" || name.length === 0) {
    issues.push({ severity: "error", where, message: "missing or empty `name`" });
  }
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) {
    issues.push({
      severity: "error",
      where,
      message: `\`version\` must be semver (got ${JSON.stringify(version)})`,
    });
  }
  if (typeof description !== "string" || description.length < 20) {
    issues.push({
      severity: "warning",
      where,
      message: "`description` is missing or under 20 chars",
    });
  }
  if (homepage !== undefined) {
    if (typeof homepage !== "string" || !isHttpUrlWithoutCredentials(homepage)) {
      issues.push({ severity: "warning", where, message: "`homepage` should be an http(s) URL" });
    }
  }
  if (author !== undefined) {
    if (
      typeof author !== "object" ||
      author === null ||
      !Object.hasOwn(author, "name") ||
      typeof (author as Record<string, unknown>).name !== "string"
    ) {
      issues.push({ severity: "warning", where, message: "`author` should be { name: string }" });
    }
  }
  return issues;
}

/** Parse a `.md` file's leading `---` YAML-ish frontmatter into a `key: value` record (no nested parsing). */
function parseFrontmatter(text: string): Record<string, string> | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return null;
  const out = Object.create(null) as Record<string, string>;
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^(\w+):\s*(.+)$/.exec(line);
    if (kv) out[kv[1]!] = kv[2]!.trim();
  }
  return out;
}

/** Validate the whole plugin bundle. Cross-checks command names against the optional `knownCliCommands` list. */
export async function validatePluginBundle(
  opts: { knownCliCommands?: string[] } = {},
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];

  // Manifest
  let manifest: unknown;
  try {
    manifest = await readManifest();
  } catch (e) {
    return [
      {
        severity: "error",
        where: ".claude-plugin/plugin.json",
        message: `unreadable: ${(e as Error).message}`,
      },
    ];
  }
  issues.push(...validateManifest(manifest));

  // Commands
  const cmdNames = await listCommands();
  if (cmdNames.length === 0) {
    issues.push({ severity: "warning", where: "commands/", message: "no commands declared" });
  }
  const seenCmd = new Set<string>();
  for (const cmd of cmdNames) {
    if (seenCmd.has(cmd)) {
      issues.push({
        severity: "error",
        where: `commands/${cmd}.md`,
        message: "duplicate command name",
      });
    }
    seenCmd.add(cmd);
    const file = path.join(pluginDir, "commands", `${cmd}.md`);
    const text = await fs.readFile(file, "utf8");
    const fm = parseFrontmatter(text);
    if (!fm) {
      issues.push({
        severity: "error",
        where: `commands/${cmd}.md`,
        message: "missing YAML frontmatter (`--- … ---`)",
      });
      continue;
    }
    if (!fm.description || fm.description.length < 5) {
      issues.push({
        severity: "error",
        where: `commands/${cmd}.md`,
        message: "frontmatter `description:` missing or too short",
      });
    }
    // Body should reference an underlying engine command of the same name (`docsxai <cmd>`).
    const body = text.slice(text.indexOf("---", 3) + 3);
    if (!new RegExp(`\\bdocsxai\\s+${escapeRegExp(cmd)}\\b`).test(body)) {
      issues.push({
        severity: "warning",
        where: `commands/${cmd}.md`,
        message: `body doesn't appear to invoke \`docsxai ${cmd}\`: wrapper may be misaligned with the underlying CLI`,
      });
    }
    if (opts.knownCliCommands && !opts.knownCliCommands.includes(cmd)) {
      issues.push({
        severity: "warning",
        where: `commands/${cmd}.md`,
        message: `\`docsxai ${cmd}\` isn't in the engine CLI surface (known: ${opts.knownCliCommands.join(", ")})`,
      });
    }
  }

  // Skills
  for (const skill of await listSkills()) {
    const file = path.join(pluginDir, "skills", skill, "SKILL.md");
    const text = await fs.readFile(file, "utf8");
    const fm = parseFrontmatter(text);
    if (!fm) {
      issues.push({
        severity: "error",
        where: `skills/${skill}/SKILL.md`,
        message: "missing frontmatter",
      });
      continue;
    }
    if (!fm.name || fm.name.length === 0) {
      issues.push({
        severity: "error",
        where: `skills/${skill}/SKILL.md`,
        message: "frontmatter `name:` missing",
      });
    }
    if (!fm.description || fm.description.length < 20) {
      issues.push({
        severity: "warning",
        where: `skills/${skill}/SKILL.md`,
        message: "frontmatter `description:` missing or under 20 chars",
      });
    }
  }

  return issues;
}
