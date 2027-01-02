// Confluence Cloud publisher, the ONLY Confluence egress path in the docsxai tree.
//
// Consumes the engine's ADF projection (`docsxai export adf` / `projectDocPackToAdf`) and
// pushes it through the Confluence Cloud REST API (v2 pages, v1 attachment upload) with
// built-in `fetch`. Idempotent by content hash: every published page carries a
// `docsxai-content-sha` content-property holding the sha256 of its projected content (title +
// ADF + attachment shas). Re-publishing an unchanged projection reads that property, sees a
// match, and performs ZERO mutations, no version bumps, no attachment uploads. Before an update
// the property is set to a pending marker, which no hash equals, so an update that stops midway is
// redone by the next publish. Page identity is the `{ section → pageId }` map the caller passes in `config.page_map`; the result's `pages[]` entries echo `section` so the
// caller can persist the updated map.
//
// The API token is masked as `<CONFLUENCE_TOKEN>` (and its Basic-auth encoding likewise) in
// every error and log line this module produces.

import { createHash } from "node:crypto";
import {
  type AdfDoc,
  type AdfNode,
  type AdfProjection,
  type PluginLogger,
  type PublisherContext,
  type PublisherPlugin,
  type PublishResult,
  resolveWorkspacePathReal,
} from "@docsxai/engine";
import {
  assertConfluenceBaseUrl,
  ConfluenceClient,
  type ConfluenceClientOptions,
  type ConfluenceUrlOptions,
} from "./confluence-client.js";
import { readRegularFile } from "./read-file.js";

/** Options of the publisher itself, not of a publish call. */
export type ConfluencePublisherOptions = ConfluenceUrlOptions & ConfluenceClientOptions;

// Re-export the provider-neutral REST v2 transport + DTOs so external importers/tests can
// still reach them through this module's path after the split.
export {
  assertConfluenceBaseUrl,
  ConfluenceClient,
  type ConfluenceClientOptions,
  type ConfluenceUrlOptions,
  type V2Attachment,
  type V2Page,
  type V2Property,
} from "./confluence-client.js";

/** Pages already written when a publish failed; feed them into `page_map` to retry. */
export interface PartialPublish {
  pages: PublishResult["pages"];
}

/** A failed publish that still names the pages it created or updated before failing. */
export class ConfluencePublishError extends Error {
  constructor(
    message: string,
    readonly partial: PartialPublish,
  ) {
    super(message);
    this.name = "ConfluencePublishError";
  }
}

export const CONTENT_SHA_PROPERTY = "docsxai-content-sha";
/** Value of {@link CONTENT_SHA_PROPERTY} while an update of the page is under way. */
export const PENDING_CONTENT_SHA = "pending";
const SHA_COMMENT_PREFIX = "docsxai-sha256:";
const MAX_PROJECTION_BYTES = 32 * 1024 * 1024;

/** Collapse C0/C1 controls, DEL and Unicode line/paragraph separators into one space. */
function singleLine(value: string): string {
  return value.replace(/[\p{Cc}\u2028\u2029]+/gu, " ");
}

export interface ConfluencePublishConfig {
  /** Site origin, e.g. `https://acme.atlassian.net`. */
  base_url: string;
  /** Target space id (v2 numeric space id, as a string). */
  space_id: string;
  /** Mirrors the projection's mode; informational, the projection's own `mode` drives layout. */
  mode?: "single" | "page-tree";
  /** Page identity: projection section → existing Confluence page id. Absent section → create. */
  page_map?: Record<string, string>;
  /** Existing page to nest under (single mode page / page-tree parent). */
  parent_page_id?: string;
  /** Prefixed onto every page title, e.g. `"[Docs] "`. */
  title_prefix?: string;
}

// ---------------------------------------------------------------------------
// canonical hashing
// ---------------------------------------------------------------------------

/** JSON.stringify with object keys sorted at every level, stable hash input. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

// ---------------------------------------------------------------------------
// token masking
// ---------------------------------------------------------------------------

/** Replaces every occurrence of the secrets (raw and Basic-auth-encoded) with placeholders. */
export function makeMasker(secrets: string[]): (message: string) => string {
  const needles = secrets.filter((s) => s.length > 0);
  return (message: string) => {
    let out = message;
    for (const n of needles) out = out.split(n).join("<CONFLUENCE_TOKEN>");
    return out;
  };
}

// ---------------------------------------------------------------------------
// ADF media-id patching
// ---------------------------------------------------------------------------

/** Fills empty media `id`/`collection` attrs from the uploaded attachments, matching by `alt`. */
export function patchMediaIds(
  adf: AdfDoc,
  fileIdByName: Map<string, string>,
  pageId: string,
): AdfDoc {
  const visit = (node: AdfNode): AdfNode => {
    let next = node;
    if (node.type === "media" && node.attrs && typeof node.attrs["alt"] === "string") {
      const fileId = fileIdByName.get(node.attrs["alt"]);
      if (fileId) {
        next = {
          ...node,
          attrs: { ...node.attrs, id: fileId, collection: `contentId-${pageId}` },
        };
      }
    }
    if (next.content) next = { ...next, content: next.content.map(visit) };
    return next;
  };
  return { ...adf, content: adf.content.map(visit) };
}

// ---------------------------------------------------------------------------
// publish
// ---------------------------------------------------------------------------

function parsePageMap(raw: unknown): Record<string, string> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const out = Object.create(null) as Record<string, string>;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string" && v.length > 0) out[k] = v;
  }
  return out;
}

function parseConfig(
  raw: Record<string, unknown>,
  options: ConfluenceUrlOptions = {},
): ConfluencePublishConfig {
  const baseUrl = Object.hasOwn(raw, "base_url") ? raw["base_url"] : undefined;
  const spaceId = Object.hasOwn(raw, "space_id") ? raw["space_id"] : undefined;
  if (typeof baseUrl !== "string" || baseUrl.length === 0) {
    throw new Error('confluence: config.base_url is required (e.g. "https://acme.atlassian.net")');
  }
  if (typeof spaceId !== "string" || spaceId.length === 0) {
    throw new Error("confluence: config.space_id is required");
  }
  const mode = Object.hasOwn(raw, "mode") ? raw["mode"] : undefined;
  const pageMap = parsePageMap(Object.hasOwn(raw, "page_map") ? raw["page_map"] : undefined);
  const parentPageId = Object.hasOwn(raw, "parent_page_id") ? raw["parent_page_id"] : undefined;
  const titlePrefix = Object.hasOwn(raw, "title_prefix") ? raw["title_prefix"] : undefined;
  return {
    base_url: assertConfluenceBaseUrl(baseUrl, options),
    space_id: spaceId,
    ...(mode === "page-tree" || mode === "single" ? { mode } : {}),
    ...(pageMap ? { page_map: pageMap } : {}),
    ...(typeof parentPageId === "string" ? { parent_page_id: parentPageId } : {}),
    ...(typeof titlePrefix === "string" ? { title_prefix: titlePrefix } : {}),
  };
}

function isProjection(value: unknown): value is AdfProjection {
  return (
    value !== null &&
    typeof value === "object" &&
    Array.isArray((value as AdfProjection).documents) &&
    typeof (value as AdfProjection).mode === "string"
  );
}

async function loadProjection(ctx: PublisherContext): Promise<AdfProjection> {
  if (isProjection(ctx.projection)) return ctx.projection;
  // Fall back to the exported artifact (`docsxai export adf` writes it).
  const p = await resolveWorkspacePathReal(ctx.workspaceDir, ".export", "adf", "projection.json");
  let text: string;
  try {
    text = (await readRegularFile(p, MAX_PROJECTION_BYTES)).toString("utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `confluence: no ADF projection: pass one in ctx.projection or run \`docsxai export adf\` first (looked at ${p})`,
      );
    }
    throw e;
  }
  const parsed = JSON.parse(text) as unknown;
  if (!isProjection(parsed)) throw new Error(`confluence: ${p} is not an ADF projection`);
  return parsed;
}

/** sha over everything that affects the published page: title, body, attachment content. */
function contentShaOf(
  title: string,
  adf: AdfDoc,
  attachments: Array<{ fileName: string; sha256: string }>,
): string {
  return sha256Hex(
    canonicalJson({
      title,
      adf,
      attachments: attachments.map((a) => ({ fileName: a.fileName, sha256: a.sha256 })),
    }),
  );
}

interface ResolvedAttachment {
  fileName: string;
  data: Buffer;
  sha256: string;
}

/** Reads every attachment from inside the workspace and hashes the bytes actually read. */
async function readAttachments(
  workspaceDir: string,
  attachments: Array<{ fileName: string; sourcePath: string }>,
): Promise<ResolvedAttachment[]> {
  const resolved: ResolvedAttachment[] = [];
  for (const att of attachments) {
    // The projection can come from a caller, so the path is held inside the workspace and the
    // hash is taken from the bytes read, not from `att.sha256`.
    const data = await readRegularFile(
      await resolveWorkspacePathReal(workspaceDir, att.sourcePath),
    );
    resolved.push({ fileName: att.fileName, data, sha256: sha256Hex(data) });
  }
  return resolved;
}

interface PublishOneResult {
  page: { id: string; url?: string; action: "created" | "updated" | "unchanged"; section: string };
}

async function publishDocument(opts: {
  client: ConfluenceClient;
  config: ConfluencePublishConfig;
  log: PluginLogger;
  workspaceDir: string;
  section: string;
  title: string;
  adf: AdfDoc;
  attachments: Array<{ fileName: string; sourcePath: string; sha256: string }>;
  parentId?: string;
}): Promise<PublishOneResult> {
  const { client, config, log, workspaceDir, section, title, adf } = opts;
  const attachments = await readAttachments(workspaceDir, opts.attachments);
  const contentSha = contentShaOf(title, adf, attachments);
  const knownId =
    config.page_map && Object.hasOwn(config.page_map, section)
      ? config.page_map[section]
      : undefined;

  const pageUrl = (id: string) =>
    `${config.base_url}/wiki/spaces/${encodeURIComponent(config.space_id)}/pages/${encodeURIComponent(id)}`;

  if (knownId) {
    const existing = await client.getContentProperty(knownId, CONTENT_SHA_PROPERTY);
    if (existing && existing.value === contentSha) {
      log.info(`section "${section}": unchanged (page ${knownId})`);
      return { page: { id: knownId, url: pageUrl(knownId), action: "unchanged", section } };
    }

    // Changed: upload only attachments whose sha marker differs, then one version-bump update.
    const current = await client.getPage(knownId);
    const remote = await client.listAttachments(knownId);
    const remoteByName = new Map(remote.map((a) => [a.title, a]));
    // Marked before the first upload, which already changes what the page shows. The page version
    // can't stand in for the marker: an edit made by hand raises it too, and such an edit stays.
    let property = existing;
    if (existing && existing.value !== PENDING_CONTENT_SHA) {
      await client.updateContentProperty(knownId, existing, PENDING_CONTENT_SHA);
      property = { ...existing, version: { number: existing.version.number + 1 } };
    }
    const fileIdByName = new Map<string, string>();
    for (const att of attachments) {
      const found = remoteByName.get(att.fileName);
      if (found && found.comment === `${SHA_COMMENT_PREFIX}${att.sha256}`) {
        if (found.fileId) fileIdByName.set(att.fileName, found.fileId);
        continue;
      }
      const uploaded = await client.uploadAttachment({
        pageId: knownId,
        fileName: att.fileName,
        data: att.data,
        comment: `${SHA_COMMENT_PREFIX}${att.sha256}`,
        ...(found ? { existingId: found.id } : {}),
      });
      if (uploaded.fileId) fileIdByName.set(att.fileName, uploaded.fileId);
    }

    await client.updatePage({
      id: knownId,
      title,
      version: current.version.number + 1,
      adf: patchMediaIds(adf, fileIdByName, knownId),
    });
    if (property) await client.updateContentProperty(knownId, property, contentSha);
    else await client.createContentProperty(knownId, CONTENT_SHA_PROPERTY, contentSha);
    log.info(`section "${section}": updated page ${knownId}`);
    return { page: { id: knownId, url: pageUrl(knownId), action: "updated", section } };
  }

  // Create: page first (attachments need a page id), then uploads, then one body patch for
  // the media file ids, then the content property.
  const created = await client.createPage({
    spaceId: config.space_id,
    title,
    ...(opts.parentId ? { parentId: opts.parentId } : {}),
    adf,
  });
  const createdPage = { id: created.id, url: pageUrl(created.id), section };
  try {
    const fileIdByName = new Map<string, string>();
    for (const att of attachments) {
      const uploaded = await client.uploadAttachment({
        pageId: created.id,
        fileName: att.fileName,
        data: att.data,
        comment: `${SHA_COMMENT_PREFIX}${att.sha256}`,
      });
      if (uploaded.fileId) fileIdByName.set(att.fileName, uploaded.fileId);
    }
    if (fileIdByName.size > 0) {
      await client.updatePage({
        id: created.id,
        title,
        version: created.version.number + 1,
        adf: patchMediaIds(adf, fileIdByName, created.id),
      });
    }
    await client.createContentProperty(created.id, CONTENT_SHA_PROPERTY, contentSha);
  } catch (e) {
    // The page exists but is incomplete: hand its id back so a retry (page_map) updates it.
    throw new ConfluencePublishError((e as Error).message, {
      pages: [{ ...createdPage, action: "created" }],
    });
  }
  log.info(`section "${section}": created page ${created.id}`);
  return { page: { id: created.id, url: pageUrl(created.id), action: "created", section } };
}

export function createConfluencePublisher(
  options: ConfluencePublisherOptions = {},
): PublisherPlugin {
  return {
    async publish(ctx: PublisherContext): Promise<PublishResult> {
      const rawTokenVar = Object.hasOwn(ctx.secretsEnv, "token")
        ? ctx.secretsEnv["token"]
        : undefined;
      const tokenVar =
        typeof rawTokenVar === "string" && rawTokenVar.length > 0
          ? rawTokenVar
          : "CONFLUENCE_TOKEN";
      const rawEmailVar = Object.hasOwn(ctx.secretsEnv, "email")
        ? ctx.secretsEnv["email"]
        : undefined;
      const emailVar =
        typeof rawEmailVar === "string" && rawEmailVar.length > 0
          ? rawEmailVar
          : "CONFLUENCE_EMAIL";
      const token = process.env[tokenVar];
      const email = process.env[emailVar];
      if (!token) throw new Error(`confluence: missing API token: set ${tokenVar}`);
      if (!email) throw new Error(`confluence: missing account email: set ${emailVar}`);

      const mask = makeMasker([Buffer.from(`${email}:${token}`).toString("base64"), token]);
      const log: PluginLogger = {
        info: (m) => ctx.log.info(singleLine(mask(m))),
        warn: (m) => ctx.log.warn(singleLine(mask(m))),
        error: (m) => ctx.log.error(singleLine(mask(m))),
      };

      const pages: PublishResult["pages"] = [];
      try {
        const config = parseConfig(ctx.config, options);
        const projection = await loadProjection(ctx);
        const client = new ConfluenceClient(config.base_url, email, token, mask, options);

        const warnings = [...projection.warnings];
        const withTitle = (t: string) => `${config.title_prefix ?? ""}${t}`;

        if (projection.mode === "page-tree") {
          // Parent first ("project" section, or the first document), children nest under it.
          const docs = [...projection.documents];
          if (docs.length > 0) {
            const parentIdx = Math.max(
              docs.findIndex((d) => d.section === "project"),
              0,
            );
            const [parentDoc] = docs.splice(parentIdx, 1);
            if (parentDoc) {
              const parentResult = await publishDocument({
                client,
                config,
                log,
                workspaceDir: ctx.workspaceDir,
                section: parentDoc.section,
                title: withTitle(parentDoc.title),
                adf: parentDoc.adf,
                attachments: parentDoc.attachments,
                ...(config.parent_page_id ? { parentId: config.parent_page_id } : {}),
              });
              pages.push(parentResult.page);
              for (const doc of docs) {
                const r = await publishDocument({
                  client,
                  config,
                  log,
                  workspaceDir: ctx.workspaceDir,
                  section: doc.section,
                  title: withTitle(doc.title),
                  adf: doc.adf,
                  attachments: doc.attachments,
                  parentId: parentResult.page.id,
                });
                pages.push(r.page);
              }
            }
          }
        } else {
          for (const doc of projection.documents) {
            const r = await publishDocument({
              client,
              config,
              log,
              workspaceDir: ctx.workspaceDir,
              section: doc.section,
              title: withTitle(doc.title),
              adf: doc.adf,
              attachments: doc.attachments,
              ...(config.parent_page_id ? { parentId: config.parent_page_id } : {}),
            });
            pages.push(r.page);
          }
        }

        return {
          ok: true,
          target: `confluence:${config.base_url} space ${config.space_id}`,
          pages,
          warnings,
        };
      } catch (e) {
        const masked = singleLine(mask(e instanceof Error ? e.message : String(e)));
        const partial: PartialPublish = {
          pages: [...pages, ...(e instanceof ConfluencePublishError ? e.partial.pages : [])],
        };
        log.error(masked);
        if (partial.pages.length > 0) {
          const pageMap = Object.fromEntries(
            partial.pages.flatMap((p) => (p.section ? [[p.section, p.id] as const] : [])),
          );
          log.warn(
            `partial publish: keep these pages in page_map so a retry updates them: ${JSON.stringify(pageMap)}`,
          );
        }
        throw new ConfluencePublishError(masked, partial);
      }
    },
  };
}
