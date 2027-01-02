// Push state, stored in Notion itself as one page.
//
// A Notion page created through the API has no custom property to hold data (a page under a page
// has only its title), so the plugin keeps one page, titled `docsxai manifest`, next to the pages
// it publishes. Its body is code blocks holding compact JSON: the page id and content hash of
// every published page, and the project the target belongs to when one is configured. Anything read
// back from Notion is validated before it is trusted.
//
// A write appends the new state after the old one and then deletes the old blocks, so the page can
// hold several states when a write stopped in between. Each starts at the note paragraph, and the
// last one that is complete counts.

import { isNotionUrl, type NotionChild, normalizeId } from "./notion-client.js";
import { codeBlocks, type NotionBlock } from "./notion-blocks.js";

export const MANIFEST_SCHEMA = "docsxai/notion-manifest@1";
export const MANIFEST_TITLE = "docsxai manifest";

/** How the note above the JSON starts. A paragraph that starts like this opens a saved state. */
const NOTE_START = "docsxai push state.";

/** Invalid manifest entries named in the log; the rest are counted in one line. */
const MAX_MANIFEST_WARNINGS = 20;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const KEY = /^[A-Za-z0-9._-]{1,200}$/;

export interface PageEntry {
  pageId: string;
  /** Hash of what was last written, or "" while a write was in progress or failed. */
  sha256: string;
  url?: string;
}

export interface Manifest {
  schema: typeof MANIFEST_SCHEMA;
  /** Project the target belongs to; absent until a push sets `config.project`. */
  project?: string;
  pages: Record<string, PageEntry>;
}

/** A project name: 1 to 100 characters on one line, with no space at either end. */
export function isProjectName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 100 &&
    /^\S(.*\S)?$/u.test(value) &&
    !/[\p{Cc}\u2028\u2029]/u.test(value)
  );
}

/**
 * Checks that a push for `project` may write to the target of `manifest`, and throws when it
 * belongs to another project. Returns true when the push gives a target without one its project,
 * which takes a manifest write.
 */
export function claimProject(manifest: Manifest, project: string | undefined): boolean {
  if (manifest.project === undefined) {
    manifest.project = project;
    return project !== undefined;
  }
  if (manifest.project === project) return false;
  const owner = JSON.stringify(manifest.project);
  throw new Error(
    `notion: this target belongs to project ${owner}, set config.project to ${owner} or publish somewhere else`,
  );
}

const nullMap = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

export function emptyManifest(): Manifest {
  return { schema: MANIFEST_SCHEMA, pages: nullMap() };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A page entry keeps its page id whenever that is usable, so a damaged hash or URL costs one
 * in-place rewrite and never a second page. `ok` is false when anything was repaired. An empty
 * hash is the "redo me" marker the publisher leaves, and is not damage.
 */
function validPage(value: unknown): { entry: PageEntry; ok: boolean } | null {
  if (!isObject(value)) return null;
  const pageId = normalizeId(value["pageId"]);
  if (pageId === null) return null;
  const { sha256, url } = value;
  const goodSha = typeof sha256 === "string" && (sha256 === "" || SHA256_HEX.test(sha256));
  return {
    entry: {
      pageId,
      sha256: typeof sha256 === "string" && goodSha ? sha256 : "",
      ...(isNotionUrl(url) ? { url } : {}),
    },
    ok: goodSha && (url === undefined || isNotionUrl(url)),
  };
}

function sortedPages(manifest: Manifest): Record<string, PageEntry> {
  return Object.fromEntries(Object.entries(manifest.pages).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** The blocks of the manifest page: a short note, then the JSON in code blocks. */
export function manifestBlocks(manifest: Manifest): NotionBlock[] {
  const { schema, project } = manifest;
  // `JSON.stringify` leaves an undefined project out.
  const json = JSON.stringify({ schema, project, pages: sortedPages(manifest) });
  const note = `${NOTE_START} Deleting or editing this page makes the next push redo the work it describes.`;
  return [
    { type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: note } }] } },
    ...codeBlocks(json),
  ];
}

/**
 * The manifest in the blocks of its page: the last saved state that is complete. Without one, the
 * text of all code blocks together has to be a manifest, whatever paragraphs sit between them.
 */
export function parseManifestBlocks(
  blocks: NotionChild[],
  warn: (message: string) => void,
  where: string,
): Manifest {
  const states: string[][] = [[]];
  for (const block of blocks) {
    if (block.paragraphText?.startsWith(NOTE_START)) states.push([]);
    states.at(-1)!.push(block.codeText ?? "");
  }
  for (const state of [...states].reverse()) {
    const manifest = readManifestText(state.join(""), warn);
    if (!manifest) continue;
    if (state !== states.at(-1)) {
      warn(`${where} ends with an incomplete state, so the one saved before it is used`);
    }
    return manifest;
  }
  return parseManifestText(states.flat().join(""), warn, where);
}

/**
 * The manifest in `text`. Content that is not a docsxai manifest throws, so a push never starts over
 * (and duplicates every page) because the state page was edited by hand.
 */
export function parseManifestText(
  text: string,
  warn: (message: string) => void,
  where: string,
): Manifest {
  const manifest = readManifestText(text, warn);
  if (!manifest) throw new Error(`notion: ${where} is not a docsxai manifest`);
  return manifest;
}

/**
 * The manifest in `text`, or null when it is not one; a `project` that is not a project name counts
 * as that too. Single entries that fail validation are dropped with a warning and redone, and
 * fields this version does not know are ignored.
 */
function readManifestText(text: string, warn: (message: string) => void): Manifest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(parsed) || parsed["schema"] !== MANIFEST_SCHEMA) return null;
  const pageMap = parsed["pages"];
  if (!isObject(pageMap)) return null;
  const { project } = parsed;
  if (project !== undefined && !isProjectName(project)) return null;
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
