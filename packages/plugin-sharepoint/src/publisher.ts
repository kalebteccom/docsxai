// SharePoint Online publisher: the only SharePoint egress path in the docsxai tree.
//
// Consumes the engine's ADF projection (`docsxai export adf`), renders each document to
// markdown and uploads it, plus its screenshots, into a folder of a document library through
// Microsoft Graph. Page identity is the file path, so no page map is needed.
//
// Idempotency: a `docsxai-manifest.json` file next to the pages records the sha256 and size of
// every file this plugin wrote. A push compares the local sha256 of each file with the
// manifest and uploads only what differs. An unchanged pack costs one read and zero writes.
// The manifest is written before the first upload and after the last one (see manifest.ts), so a
// push that stops midway is redone for the missing files. Without `force`, a push replaces a file
// only when the manifest records an upload of it, or when its bytes hash to what an earlier push
// that stopped midway was storing at that path.
//
// The bearer token is read from the environment variable named in `secretsEnv.token` and is
// masked as `<SHAREPOINT_TOKEN>` in every error and log line.

import { createHash } from "node:crypto";
import {
  type AdfAttachment,
  type AdfDocument,
  type AdfProjection,
  type PluginLogger,
  type PublisherContext,
  type PublisherPlugin,
  type PublishResult,
  resolveWorkspacePathReal,
} from "@docsxai/engine";
import {
  adfToMarkdown,
  IMAGES_DIR,
  imageAlts,
  quoted,
  safeName,
  singleLine,
  titleLine,
} from "./adf-markdown.js";
import { readRegularFile } from "./read-file.js";
import {
  assertGraphBaseUrl,
  type ConflictBehavior,
  DEFAULT_GRAPH_URL,
  GraphClient,
  type GraphClientOptions,
  GraphHttpError,
  type GraphUrlOptions,
} from "./graph-client.js";
import { FolderManifest, projectValue } from "./manifest.js";

export { isSharePointUrl, MANIFEST_FILE } from "./manifest.js";

const MAX_PROJECTION_BYTES = 32 * 1024 * 1024;

export interface SharePointPublishConfig {
  /** Document library id; takes precedence over `site_id`. */
  drive_id?: string;
  /** Site id; the site's default document library is used. */
  site_id?: string;
  /** Folder inside the library, no leading slash. Default `docsxai`. */
  folder: string;
  /**
   * Graph endpoint. Default `https://graph.microsoft.com/v1.0`. Must be `https` on
   * `graph.microsoft.com`, `graph.microsoft.us`, `microsoftgraph.chinacloudapi.cn` or `graph.microsoft.de`,
   * with the path `/v1.0` or `/beta` and no query or fragment.
   */
  graph_base_url: string;
  /** Prefixed onto every page title. */
  title_prefix?: string;
  /** Upload every file even when the manifest says it is unchanged, replacing any file in the way. */
  force?: boolean;
  /** Name of the pack this folder holds, kept in the manifest. A push with another name is refused. */
  project?: string;
}

/** Options of the publisher itself, not of a publish call. */
export type SharePointPublisherOptions = GraphUrlOptions & GraphClientOptions;

function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

/** Replaces every occurrence of the token with a placeholder. */
export function maskToken(token: string): (message: string) => string {
  return (message) => (token ? message.replaceAll(token, "<SHAREPOINT_TOKEN>") : message);
}

function optionalString(raw: Record<string, unknown>, key: string): string | undefined {
  if (!Object.hasOwn(raw, key)) return undefined;
  const v = raw[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** An id that goes into a request path: not a dot segment, and none of `/`, `\`, `?` or `#`. */
function idValue(raw: Record<string, unknown>, key: "drive_id" | "site_id"): string | undefined {
  const id = optionalString(raw, key);
  if (id !== undefined && (/^\.+$/.test(id) || /[/\\?#]/.test(id))) {
    throw new Error(
      `sharepoint: config.${key} must not be "." or "..", or contain "/", "\\", "?" or "#"`,
    );
  }
  return id;
}

export function parseConfig(
  raw: Record<string, unknown>,
  options: GraphUrlOptions = {},
): SharePointPublishConfig {
  const driveId = idValue(raw, "drive_id");
  const siteId = idValue(raw, "site_id");
  if (!driveId && !siteId) {
    throw new Error("sharepoint: config.drive_id or config.site_id is required");
  }
  const parts = (optionalString(raw, "folder") ?? "").split("/").filter(Boolean);
  const dotted = parts.find((p) => /^\.+$/.test(p));
  if (dotted !== undefined) {
    throw new Error(`sharepoint: config.folder must not contain a "${dotted}" segment`);
  }
  const folder = parts.length > 0 ? parts : ["docsxai"];
  const prefix = singleLine(optionalString(raw, "title_prefix") ?? "");
  const project = projectValue(
    Object.hasOwn(raw, "project") ? raw["project"] : undefined,
    "config.project",
  );
  return {
    ...(driveId ? { drive_id: driveId } : {}),
    ...(siteId ? { site_id: siteId } : {}),
    folder: folder.map(safeName).join("/"),
    graph_base_url: assertGraphBaseUrl(
      optionalString(raw, "graph_base_url") ?? DEFAULT_GRAPH_URL,
      options,
    ),
    ...(prefix ? { title_prefix: prefix } : {}),
    ...(Object.hasOwn(raw, "force") && raw["force"] === true ? { force: true } : {}),
    ...(project !== undefined ? { project } : {}),
  };
}

function isProjection(value: unknown): value is AdfProjection {
  const v = value as Partial<AdfProjection> | null;
  return typeof v === "object" && v !== null && Array.isArray(v.documents);
}

async function loadProjection(ctx: PublisherContext): Promise<AdfProjection> {
  if (isProjection(ctx.projection)) return ctx.projection;
  const p = await resolveWorkspacePathReal(ctx.workspaceDir, ".export", "adf", "projection.json");
  let text: string;
  try {
    text = (await readRegularFile(p, MAX_PROJECTION_BYTES)).toString("utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `sharepoint: no ADF projection, pass one in ctx.projection or run \`docsxai export adf\` first (looked at ${p})`,
      );
    }
    throw e;
  }
  const parsed = JSON.parse(text) as unknown;
  if (!isProjection(parsed)) throw new Error(`sharepoint: ${p} is not an ADF projection`);
  return parsed;
}

interface Upload {
  rel: string;
  data: Uint8Array;
  sha256: string;
  contentType: string;
}

/** Library-relative name of a document's page: the overview is `index`, a flow is its safe name. */
function pageName(doc: AdfDocument): string {
  return `${doc.section === "project" ? "index" : safeName(doc.section)}.md`;
}

function imageName(att: AdfAttachment): string {
  return `${IMAGES_DIR}/${safeName(att.fileName)}`;
}

/** A document links an image only through an attachment of the same name, so link and upload agree. */
function assertImagesAttached(doc: AdfDocument): void {
  const names = new Set(doc.attachments.map((att) => att.fileName));
  for (const alt of imageAlts(doc.adf)) {
    safeName(alt);
    if (!names.has(alt)) {
      throw new Error(
        `sharepoint: section ${quoted(doc.section)} links image ${quoted(alt)} but lists no screenshot with that file name`,
      );
    }
  }
}

/**
 * Refuses two documents or two screenshots that would land on one file. SharePoint names are case
 * insensitive and `safeName` folds spaces and punctuation, so `a b` and `a-b` (or `Login` and
 * `login`) are one path. A screenshot named twice with the same source is one file, not a clash.
 * Also checks every name the pack can produce (a section, a screenshot, an image link), so a name
 * `safeName` refuses fails here. Runs before any request, so a bad pack never leaves a half-written
 * folder behind.
 */
function assertNoCollisions(documents: readonly AdfDocument[], folder: string): void {
  const pages = new Map<string, string>();
  const images = new Map<string, { source: string; section: string; fileName: string }>();
  for (const doc of documents) {
    const rel = pageName(doc);
    const prior = pages.get(rel.toLowerCase());
    if (prior !== undefined) {
      throw new Error(
        `sharepoint: sections ${quoted(prior)} and ${quoted(doc.section)} both publish to ${folder}/${rel}`,
      );
    }
    pages.set(rel.toLowerCase(), doc.section);
    assertImagesAttached(doc);
    for (const att of doc.attachments) {
      const key = imageName(att).toLowerCase();
      const known = images.get(key);
      const source = `${att.fileName}\0${att.sourcePath}`;
      if (known !== undefined && known.source !== source) {
        throw new Error(
          `sharepoint: screenshots ${quoted(known.fileName)} (section ${quoted(known.section)}) and ${quoted(att.fileName)} (section ${quoted(doc.section)}) both upload to ${folder}/${imageName(att)}`,
        );
      }
      images.set(key, { source, section: doc.section, fileName: att.fileName });
    }
  }
}

/** Everything one document publishes: the page file and its screenshots, keyed by library-relative path. */
async function uploadsFor(
  workspaceDir: string,
  doc: AdfDocument,
  titlePrefix = "",
): Promise<{ page: Upload; images: Upload[] }> {
  const title = `${titlePrefix}${doc.title}`;
  // The page links each image by the path it is uploaded to.
  const paths = new Map(doc.attachments.map((att) => [att.fileName, imageName(att)]));
  const markdown = Buffer.from(`${titleLine(title)}\n\n${adfToMarkdown(doc.adf, paths)}\n`, "utf8");
  const images: Upload[] = [];
  for (const att of doc.attachments) {
    // The projection can come from a caller, so the path is held inside the workspace and the
    // hash is taken from the bytes read, not from `att.sha256`.
    const data = await readRegularFile(
      await resolveWorkspacePathReal(workspaceDir, att.sourcePath),
    );
    images.push({
      rel: imageName(att),
      data,
      sha256: sha256Hex(data),
      contentType: "image/png",
    });
  }
  const page = {
    rel: pageName(doc),
    data: markdown,
    sha256: sha256Hex(markdown),
    contentType: "text/markdown",
  };
  return { page, images };
}

/**
 * Library-relative paths this push uploads and their hashes, decided before any request that writes. Every file is
 * read here and again when it is uploaded, which keeps one document in memory at a time.
 */
async function changedFiles(
  workspaceDir: string,
  documents: readonly AdfDocument[],
  config: SharePointPublishConfig,
  manifest: FolderManifest,
): Promise<Map<string, string>> {
  const changed = new Map<string, string>();
  for (const doc of documents) {
    const { page, images } = await uploadsFor(workspaceDir, doc, config.title_prefix);
    for (const u of [...images, page]) {
      if (config.force || manifest.entry(u.rel)?.sha256 !== u.sha256) changed.set(u.rel, u.sha256);
    }
  }
  return changed;
}

/** True when Graph answered that it did not store the file. A 408 or a 5xx leaves that open. */
function notStored(e: unknown): boolean {
  return e instanceof GraphHttpError && e.status >= 400 && e.status < 500 && e.status !== 408;
}

export function createSharePointPublisher(
  options: SharePointPublisherOptions = {},
): PublisherPlugin {
  return {
    async publish(ctx: PublisherContext): Promise<PublishResult> {
      const rawTokenVar = Object.hasOwn(ctx.secretsEnv, "token")
        ? ctx.secretsEnv["token"]
        : undefined;
      const tokenVar =
        typeof rawTokenVar === "string" && rawTokenVar.length > 0
          ? rawTokenVar
          : "SHAREPOINT_TOKEN";
      const token = process.env[tokenVar];
      if (!token) throw new Error(`sharepoint: missing bearer token, set ${tokenVar}`);

      const mask = maskToken(token);
      const log: PluginLogger = {
        info: (m) => ctx.log.info(singleLine(mask(m))),
        warn: (m) => ctx.log.warn(singleLine(mask(m))),
        error: (m) => ctx.log.error(singleLine(mask(m))),
      };

      try {
        const config = parseConfig(ctx.config, options);
        const projection = await loadProjection(ctx);
        assertNoCollisions(projection.documents, config.folder);
        const root = config.drive_id
          ? `drives/${encodeURIComponent(config.drive_id)}`
          : `sites/${encodeURIComponent(config.site_id!)}/drive`;
        const client = new GraphClient(config.graph_base_url, { root }, token, mask, options);
        const manifest = await FolderManifest.load(client, config, log);
        const pending = await changedFiles(
          ctx.workspaceDir,
          projection.documents,
          config,
          manifest,
        );

        const push = async (u: Upload): Promise<boolean> => {
          if (!pending.delete(u.rel)) return false;
          const target = `${config.folder}/${u.rel}`;
          const upload = (conflict: ConflictBehavior) =>
            client.upload(target, u.data, u.contentType, conflict);
          const mayReplace = config.force === true || manifest.wasWritten(u.rel);
          try {
            const item = await upload(mayReplace ? "replace" : "fail").catch(async (e: unknown) => {
              if (mayReplace || !(e instanceof GraphHttpError) || e.status !== 409) throw e;
              if (await manifest.holdsEarlierAttempt(u.rel)) return upload("replace");
              manifest.forget(u.rel);
              throw new Error(
                `sharepoint: ${target} already exists and is not in the docsxai manifest, move or rename it, or set config.force to replace it`,
              );
            });
            manifest.record(u.rel, u.sha256, u.data.byteLength, item);
          } catch (e) {
            if (notStored(e)) manifest.unmark(u.rel);
            throw e;
          }
          return true;
        };

        const pages: PublishResult["pages"] = [];
        let failure: { error: unknown } | undefined;
        try {
          await manifest.begin(pending);
          for (const doc of projection.documents) {
            const { page, images } = await uploadsFor(ctx.workspaceDir, doc, config.title_prefix);
            let wrote = false;
            for (const image of images) wrote = (await push(image)) || wrote;
            wrote = (await push(page)) || wrote;
            const entry = manifest.entry(page.rel)!;
            const existed = manifest.wasWritten(page.rel);
            const action = !wrote ? "unchanged" : existed ? "updated" : "created";
            log.info(`section ${quoted(doc.section)}: ${action} (${config.folder}/${page.rel})`);
            pages.push({
              id: entry.id ?? `${config.folder}/${page.rel}`,
              ...(entry.webUrl ? { url: entry.webUrl } : {}),
              action,
              section: doc.section,
            });
          }
        } catch (e) {
          failure = { error: e };
          // Files the push never got to keep the entry they had.
          for (const rel of pending.keys()) manifest.unmark(rel);
        }
        // The manifest still records what was uploaded before a failure. A failed manifest write
        // is logged and the error that stopped the push is the one reported.
        try {
          await manifest.save();
        } catch (e) {
          if (!failure) throw e;
          log.error(`manifest write failed: ${singleLine((e as Error).message)}`);
        }
        if (failure) throw failure.error;

        return {
          ok: true,
          target: `sharepoint:${root}/${config.folder}`,
          pages,
          warnings: [...projection.warnings],
        };
      } catch (e) {
        // Paths and names from the pack reach error messages (the engine's path-escape error and
        // the filesystem's own errors embed them raw), so the message is one line before it is logged.
        const masked = singleLine(mask((e as Error).message));
        log.error(masked);
        throw new Error(masked);
      }
    },
  };
}
