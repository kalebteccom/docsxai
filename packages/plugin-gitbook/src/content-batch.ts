// The content batches of a push: the changes that write one page, the change that writes the
// manifest page, and the slugs new pages get. GitBook takes at most 20 files per `insert_files`
// change and 50 changes per batch, and rejects a slug a sibling already has.

import { withTitle } from "./adf-markdown.js";
import type { ContentChange, LivePage } from "./gitbook-client.js";
import { type Manifest, MANIFEST_SLUG, MANIFEST_TITLE, manifestToMarkdown } from "./manifest.js";

/** Files in one `insert_files` change. */
export const MAX_FILES_PER_CHANGE = 20;
/** Changes in one content batch. */
export const MAX_CHANGES_PER_BATCH = 50;
/** Screenshots sent with one page: every change of its batch but the one that writes the page. */
export const MAX_PAGE_FILES = (MAX_CHANGES_PER_BATCH - 1) * MAX_FILES_PER_CHANGE;
const MAX_SLUG_CHARS = 100;

export interface FileUpload {
  ref: string;
  name: string;
  contentType: string;
  base64: string;
}

/**
 * A free slug for every wanted one, in the same order. `siblings` is everything directly under the
 * target: documents and groups hold slugs, links hold none. A wanted slug nobody has is kept, so a
 * page never loses its slug to the suffix of another; the others get the first free of `<slug>-2`,
 * `<slug>-3` and so on. `wanted` holds no duplicates. Same input, same slugs.
 */
export function freeSlugs(wanted: string[], siblings: LivePage[]): Map<string, string> {
  const live = new Set(siblings.flatMap((p) => (p.slug ? [p.slug.toLowerCase()] : [])));
  const used = new Set([...live, ...wanted]);
  const chosen = new Map<string, string>();
  for (const slug of wanted) {
    let free = slug;
    for (let n = 2; live.has(slug) && used.has(free); n++) {
      const suffix = `-${n}`;
      free = `${slug.slice(0, MAX_SLUG_CHARS - suffix.length).replace(/-+$/, "")}${suffix}`;
    }
    used.add(free);
    chosen.set(slug, free);
  }
  return chosen;
}

/** The batch that writes one page: its screenshots, then an update of `pageId` or a new page at `slug`. */
export function pageChanges(
  page: { title: string; markdown: string; files: FileUpload[] },
  target: { pageId: string } | { slug: string; parentPageId: string | undefined },
): ContentChange[] {
  const changes: ContentChange[] = [];
  for (let i = 0; i < page.files.length; i += MAX_FILES_PER_CHANGE) {
    changes.push({
      operation: "insert_files",
      files: page.files.slice(i, i + MAX_FILES_PER_CHANGE),
    });
  }
  const content = { title: page.title, document: { markdown: page.markdown } };
  changes.push(
    "pageId" in target
      ? { operation: "update_page", page: target.pageId, ...content }
      : {
          operation: "insert_page",
          slug: target.slug,
          ...(target.parentPageId ? { into: target.parentPageId } : {}),
          ...content,
        },
  );
  return changes;
}

/** One manifest write: an update of the manifest page, or the hidden page created on the first push. */
export function manifestChange(
  manifest: Manifest,
  manifestPageId: string | undefined,
  parentPageId: string | undefined,
  slug = MANIFEST_SLUG,
): ContentChange {
  const document = { markdown: withTitle(MANIFEST_TITLE, manifestToMarkdown(manifest)) };
  return manifestPageId
    ? { operation: "update_page", page: manifestPageId, title: MANIFEST_TITLE, document }
    : {
        operation: "insert_page",
        title: MANIFEST_TITLE,
        slug,
        ...(parentPageId ? { into: parentPageId } : {}),
        hidden: true,
        noIndex: true,
        noRobotsIndex: true,
        document,
      };
}
