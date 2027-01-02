// Finds pages and databases nested in a block before it is deleted. Deleting a toggle, a column or
// any other container takes its children with it, and a nested page is somebody's page. Only blocks
// Notion reports children for are looked into, so the blocks the plugin writes cost no request.

import type { NotionChild } from "./notion-client.js";

/** Levels of containers looked into below a block of the page. */
export const MAX_NESTED_DEPTH = 8;
/** Listings read while one page is cleared. */
export const MAX_NESTED_LISTINGS = 200;

/** One listing of a block's children. */
type ListChildren = (
  id: string,
  cursor?: string,
) => Promise<{ children: NotionChild[]; next: string | null }>;

/** True for a block that is itself a page or a database. */
export function isPageBlock(block: NotionChild): boolean {
  return block.type === "child_page" || block.type === "child_database";
}

/**
 * Why `block` has to stay, or null when it holds no page or database at any level. A search that
 * reaches the depth limit or uses up `budget` is a reason to stay as well.
 */
export async function reasonToKeep(
  list: ListChildren,
  block: NotionChild,
  budget: { listings: number },
  depth = 1,
): Promise<string | null> {
  // The rows of a table are its only children and hold text.
  if (!block.hasChildren || block.type === "table") return null;
  if (depth > MAX_NESTED_DEPTH) return "is nested too deep to check for pages";
  let cursor: string | undefined;
  do {
    if (budget.listings <= 0) return "could not be checked for nested pages within the limit";
    budget.listings--;
    const { children, next } = await list(block.id, cursor);
    if (children.some(isPageBlock)) return "holds a nested page or database";
    for (const child of children) {
      const reason = await reasonToKeep(list, child, budget, depth + 1);
      if (reason !== null) return reason;
    }
    cursor = next ?? undefined;
  } while (cursor !== undefined);
  return null;
}
