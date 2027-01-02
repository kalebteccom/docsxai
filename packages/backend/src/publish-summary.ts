// The run-history text for a publisher's result. Page identity lives with the caller, so the section
// and page id pairs go in the text in the shape a `page_map` takes. Everything here is bounded and on
// one line.

import { serverPathHider } from "./server-paths.js";

/** Longest run of section and page id pairs in a detail. */
export const MAX_PAGE_IDS_LENGTH = 1000;
/** Longest publisher warning or error quoted in a detail. */
export const MAX_WARNING_LENGTH = 300;

export interface PublishedPage {
  id: string;
  action: string;
  section?: string;
}

/** What a publisher returns (mirrors `PublishResult` in `@docsxai/engine`). */
export interface PublishOutcome {
  ok: boolean;
  target: string;
  pages: PublishedPage[];
  warnings: string[];
}

const oneLine = (text: string): string => text.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();

const clip = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max)}...` : text;

/** A publisher's own text for a detail. Paths are hidden before the cut, which could otherwise split one. */
export const quote = (text: string, workspaceDir: string): string =>
  clip(serverPathHider(workspaceDir)(oneLine(text)), MAX_WARNING_LENGTH);

/** `; page ids {"<section>":"<id>",...}` with whole pairs only, or nothing when no page names a section. */
function pageIds(pages: PublishedPage[]): string {
  const pairs = pages.flatMap((p) =>
    p.section ? [`${JSON.stringify(p.section)}:${JSON.stringify(p.id)}`] : [],
  );
  if (pairs.length === 0) return "";
  const shown: string[] = [];
  let length = 0;
  for (const pair of pairs) {
    length += pair.length + 1;
    if (length > MAX_PAGE_IDS_LENGTH) break;
    shown.push(pair);
  }
  const rest = pairs.length - shown.length;
  return oneLine(`; page ids {${shown.join(",")}}${rest > 0 ? ` and ${rest} more` : ""}`);
}

function actionCounts(pages: PublishedPage[]): string {
  const counts = new Map<string, number>();
  for (const p of pages) counts.set(p.action, (counts.get(p.action) ?? 0) + 1);
  return [...counts].map(([action, n]) => `${n} ${action}`).join(", ") || "0 pages";
}

/** The detail for a publisher that returned, with its last warning when it reports a failure. */
export function publishDetail(result: PublishOutcome, workspaceDir: string): string {
  const { ok, target, pages, warnings } = result;
  const count = warnings.length ? ` (${warnings.length} warnings)` : "";
  const last = ok ? undefined : warnings.at(-1);
  const why = last ? `; last warning: ${quote(last, workspaceDir)}` : "";
  const outcome = ok ? "published to" : "the publisher reported a failure for";
  return `${outcome} ${target}: ${actionCounts(pages)}${count}${pageIds(pages)}${why}`;
}

/** The pages a publisher wrote before it threw (`partial.pages` on the error), or none. */
export function partialPages(error: unknown): PublishedPage[] {
  const pages = (error as { partial?: { pages?: unknown } } | null)?.partial?.pages;
  if (!Array.isArray(pages)) return [];
  return (pages as Array<Partial<PublishedPage> | null>).filter(
    (p): p is PublishedPage => typeof p?.section === "string" && typeof p.id === "string",
  );
}

/** The detail for a publisher that threw after it had written `pages`. */
export function publishStoppedDetail(
  error: unknown,
  pages: PublishedPage[],
  workspaceDir: string,
): string {
  const message = error instanceof Error ? error.message : String(error);
  return `publishing stopped: ${quote(message, workspaceDir)}${pageIds(pages)}`;
}
