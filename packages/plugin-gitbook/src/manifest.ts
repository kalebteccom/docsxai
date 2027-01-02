// Push state, stored in GitBook itself as one hidden page.
//
// GitBook pages carry no field for arbitrary data (the `description` is public SEO text), so the
// plugin keeps one page titled `docsxai manifest` next to the pages it publishes. Its body is a
// single fenced `json` block: the page id and content hash of every section. The page is hidden
// from the navigation and from search, and it is written in the same change request as the pages
// it describes, so a merge always lands the pages and their hashes together. The block can also
// name the project the target belongs to. Anything read back from GitBook is validated before it
// is trusted.

import { singleLine } from "./adf-markdown.js";
import { ID_PATTERN } from "./gitbook-client.js";

export const MANIFEST_SCHEMA = "docsxai/gitbook-manifest@1";
export const MANIFEST_TITLE = "docsxai manifest";
export const MANIFEST_SLUG = "docsxai-manifest";

/** Invalid manifest entries named in the log; the rest are counted in one line. */
const MAX_MANIFEST_WARNINGS = 20;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const KEY = /^[A-Za-z0-9._-]{1,200}$/;

export interface PageEntry {
  pageId: string;
  /** Hash of what was last written, or "" while the page waits to be written again. */
  sha256: string;
}

export interface Manifest {
  schema: typeof MANIFEST_SCHEMA;
  /** Project the target belongs to; absent until a push sets `config.project`. */
  project?: string;
  pages: Record<string, PageEntry>;
}

/** A project name: 1 to 100 characters on one line, with no space at either end. */
export function isProjectName(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > 100) return false;
  return value === singleLine(value).trim();
}

/**
 * Checks that a push for `project` may write to the target of `manifest`, and throws when it
 * belongs to another project. Returns true when the push gives a target without one its project,
 * which takes a manifest write.
 */
export function claimProject(manifest: Manifest, project: string | undefined): boolean {
  const owner = manifest.project;
  if (owner === project) return false;
  if (owner !== undefined) {
    const name = JSON.stringify(owner);
    throw new Error(
      `gitbook: this target belongs to project ${name}, set config.project to ${name} or publish somewhere else`,
    );
  }
  manifest.project = project;
  return true;
}

export function emptyManifest(): Manifest {
  return { schema: MANIFEST_SCHEMA, pages: Object.create(null) as Record<string, PageEntry> };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A page entry keeps its page id whenever that is usable, so a damaged hash costs one in-place
 * update and never a second page. `ok` is false when anything was repaired. An empty hash is the
 * "redo me" marker the publisher leaves after a merge with conflicts, and is not damage.
 */
function validPage(value: unknown): { entry: PageEntry; ok: boolean } | null {
  if (!isObject(value)) return null;
  const { pageId, sha256 } = value;
  if (typeof pageId !== "string" || !ID_PATTERN.test(pageId)) return null;
  const good = typeof sha256 === "string" && (sha256 === "" || SHA256_HEX.test(sha256));
  return { entry: { pageId, sha256: good ? sha256 : "" }, ok: good };
}

export function manifestToMarkdown(manifest: Manifest): string {
  const pages = Object.fromEntries(
    Object.entries(manifest.pages).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  // `JSON.stringify` leaves an undefined project out.
  const json = JSON.stringify({ schema: manifest.schema, project: manifest.project, pages });
  return [
    "docsxai push state. Deleting or editing this page makes the next push redo the work it describes.",
    "```json",
    json,
    "```",
  ].join("\n\n");
}

/** The JSON text of the first fenced block, whatever language tag GitBook leaves on it. */
function fencedJson(markdown: string): string | null {
  const m = /^```[A-Za-z]*[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/m.exec(markdown);
  return m ? m[1]! : null;
}

/**
 * The manifest in a page's markdown. Content that is not a docsxai manifest throws, so a push never
 * starts over (and duplicates every page) because the state page was edited by hand. The same goes
 * for a `project` that is not a project name. Single entries that fail validation are dropped with a
 * warning and redone, and fields this version does not know are ignored.
 */
export function parseManifestMarkdown(
  markdown: string,
  warn: (message: string) => void,
  where: string,
): Manifest {
  const notManifest = () => new Error(`gitbook: ${where} is not a docsxai manifest`);
  const text = fencedJson(markdown);
  if (text === null) throw notManifest();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw notManifest();
  }
  if (!isObject(parsed) || parsed["schema"] !== MANIFEST_SCHEMA) throw notManifest();
  const pageMap = parsed["pages"];
  if (!isObject(pageMap)) throw notManifest();
  const { project } = parsed;
  if (project !== undefined && !isProjectName(project)) throw notManifest();
  const manifest = emptyManifest();
  if (project !== undefined) manifest.project = project;
  let dropped = 0;
  // Two keys naming one page would rewrite it twice with different content, so the later key is
  // dropped and gets a page of its own.
  const seen = new Set<string>();
  for (const [key, value] of Object.entries(pageMap)) {
    let checked = KEY.test(key) && !/^\.+$/.test(key) ? validPage(value) : null;
    if (checked && seen.has(checked.entry.pageId)) checked = null;
    if (checked) {
      seen.add(checked.entry.pageId);
      manifest.pages[key] = checked.entry;
    }
    if (checked?.ok) continue;
    dropped++;
    if (dropped <= MAX_MANIFEST_WARNINGS) {
      warn(`manifest entry ${JSON.stringify(key.slice(0, 80))} is not valid, redoing it`);
    }
  }
  if (dropped > MAX_MANIFEST_WARNINGS) {
    warn(`${dropped - MAX_MANIFEST_WARNINGS} more manifest entries are not valid, redoing them`);
  }
  return manifest;
}
