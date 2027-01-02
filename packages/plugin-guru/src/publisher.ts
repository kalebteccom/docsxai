// Guru publisher: the only Guru egress path in the docsxai tree.
//
// Consumes the engine's ADF projection (`docsxai export adf`), renders each document to HTML and
// creates or updates one card per document in a Guru collection, with its screenshots uploaded as
// Guru-hosted attachments and embedded in the card. Page identity is the section name, mapped to
// a card id in the manifest card (see manifest.ts).
//
// Idempotency: the manifest records the content hash of every card and the hash and hosted URL of
// every image. A push uploads only images whose bytes changed, writes only cards whose rendered
// content, title, share status or collection changed, and writes the manifest only when something
// was written. An unchanged pack costs a search, a read of the manifest card and zero writes.
// The manifest is saved before the first card write, after every created card and at the end (see
// manifest-card.ts), so a push that stops midway is redone for the missing parts.
//
// The user email and token are read from the environment variables named in `secretsEnv.email` and
// `secretsEnv.token` and are masked in every error and log line.

import { createHash } from "node:crypto";
import {
  type AdfDocument,
  type AdfProjection,
  type PluginLogger,
  type PublisherContext,
  type PublisherPlugin,
  type PublishResult,
  resolveWorkspacePathReal,
} from "@docsxai/engine";
import { adfToHtml, imageAlts, quoted, safeName, singleLine } from "./adf-html.js";
import { cardBody, type GuruPublishConfig, maskSecrets, parseConfig } from "./config.js";
import { GuruClient, type GuruClientOptions, type GuruUrlOptions } from "./guru-client.js";
import { cardUrl, type Manifest, MANIFEST_TITLE, validKey } from "./manifest.js";
import { ManifestCard } from "./manifest-card.js";
import { readRegularFile } from "./read-file.js";

/** Options of the publisher itself, not of a publish call. */
export type GuruPublisherOptions = GuruUrlOptions & GuruClientOptions;

const MAX_PROJECTION_BYTES = 32 * 1024 * 1024;

function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function isProjection(value: unknown): value is AdfProjection {
  const v = value as { documents?: unknown } | null;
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
        `guru: no ADF projection, pass one in ctx.projection or run \`docsxai export adf\` first (looked at ${p})`,
      );
    }
    throw e;
  }
  const parsed = JSON.parse(text) as unknown;
  if (!isProjection(parsed)) throw new Error(`guru: ${p} is not an ADF projection`);
  return parsed;
}

/** A card title on one line: the prefix and the document title, joined and cut at line breaks. */
function cardTitle(titlePrefix: string | undefined, title: string): string {
  return singleLine(`${titlePrefix ?? ""}${title}`).trim();
}

/** Manifest key of a section: the overview is `index`, a flow is its safe name. */
function sectionKey(section: string): string {
  return section === "project" ? "index" : safeName(section);
}

/** Refuses a name the manifest would not read back. `safeName` leaves only the length to check. */
function assertKeyFits(what: string, name: string, key: string): void {
  if (validKey(key)) return;
  throw new Error(
    `guru: ${what} ${quoted(`${name.slice(0, 80)}...`)} has a name over 200 characters, shorten it`,
  );
}

/**
 * Refuses a projection whose cards would share an identity: two sections with one manifest key
 * (`a b` and `a-b`), which would share a card, a section titled like the manifest card, which a
 * later push would take for it, and two different screenshots with one safe name, which would
 * share an upload. A name `safeName` refuses (a section, a screenshot, an image link) and a name
 * too long for a manifest key fail here too. Runs before any request, so a bad pack never leaves a half-written collection behind.
 */
function assertDistinctSections(documents: readonly AdfDocument[], titlePrefix?: string): void {
  const keys = new Map<string, string>();
  const images = new Map<string, { source: string; fileName: string }>();
  for (const doc of documents) {
    const key = sectionKey(doc.section);
    assertKeyFits("section", doc.section, key);
    const other = keys.get(key);
    if (other !== undefined) {
      throw new Error(
        `guru: sections ${quoted(other)} and ${quoted(doc.section)} share the manifest key ${quoted(key)}, rename one of them`,
      );
    }
    keys.set(key, doc.section);
    if (cardTitle(titlePrefix, doc.title) === MANIFEST_TITLE) {
      throw new Error(
        `guru: section ${quoted(doc.section)} is titled like the manifest card "${MANIFEST_TITLE}", rename it`,
      );
    }
    for (const alt of imageAlts(doc.adf)) safeName(alt);
    for (const att of doc.attachments) {
      const name = safeName(att.fileName);
      assertKeyFits("screenshot", att.fileName, name);
      const source = `${att.fileName}\0${att.sourcePath}`;
      const known = images.get(name);
      if (known !== undefined && known.source !== source) {
        throw new Error(
          `guru: screenshots ${quoted(known.fileName)} and ${quoted(att.fileName)} both upload as ${quoted(name)}, rename one of them`,
        );
      }
      images.set(name, { source, fileName: att.fileName });
    }
  }
}

interface Image {
  name: string;
  data: Uint8Array;
  sha256: string;
}

/** A document's screenshots, read from inside the workspace and hashed as read. */
async function readImages(workspaceDir: string, doc: AdfDocument): Promise<Image[]> {
  const images: Image[] = [];
  for (const att of doc.attachments) {
    // The projection can come from a caller, so the path is held inside the workspace and the
    // hash is taken from the bytes read, not from `att.sha256`.
    const data = await readRegularFile(
      await resolveWorkspacePathReal(workspaceDir, att.sourcePath),
    );
    images.push({ name: safeName(att.fileName), data, sha256: sha256Hex(data) });
  }
  return images;
}

/** A document as the card it becomes, and the hash that decides whether the card is written. */
function renderCard(
  doc: AdfDocument,
  config: GuruPublishConfig,
  links: ReadonlyMap<string, string>,
): { title: string; html: string; sha256: string } {
  const title = cardTitle(config.title_prefix, doc.title);
  const html = adfToHtml(doc.adf, (name) => links.get(name));
  const sha256 = sha256Hex(
    JSON.stringify([title, config.share_status, config.collection_id, html]),
  );
  return { title, html, sha256 };
}

/**
 * Manifest keys of the sections this push writes, decided before any request that writes. A new
 * upload gets a new URL, so a section with a changed image always changes. Every file is read here
 * and again when it is uploaded, which keeps one document's images in memory at a time.
 */
async function changedSections(
  workspaceDir: string,
  documents: readonly AdfDocument[],
  config: GuruPublishConfig,
  manifest: Manifest,
): Promise<Set<string>> {
  const changed = new Set<string>();
  for (const doc of documents) {
    const key = sectionKey(doc.section);
    const links = new Map<string, string>();
    let same = config.force !== true;
    for (const image of await readImages(workspaceDir, doc)) {
      const known = manifest.images[image.name];
      if (known?.sha256 === image.sha256) links.set(image.name, known.link);
      else same = false;
    }
    if (!same || manifest.pages[key]?.sha256 !== renderCard(doc, config, links).sha256) {
      changed.add(key);
    }
  }
  return changed;
}

export function createGuruPublisher(options: GuruPublisherOptions = {}): PublisherPlugin {
  return {
    async publish(ctx: PublisherContext): Promise<PublishResult> {
      const rawTokenVar = Object.hasOwn(ctx.secretsEnv, "token")
        ? ctx.secretsEnv["token"]
        : undefined;
      const tokenVar =
        typeof rawTokenVar === "string" && rawTokenVar.length > 0 ? rawTokenVar : "GURU_USER_TOKEN";
      const rawEmailVar = Object.hasOwn(ctx.secretsEnv, "email")
        ? ctx.secretsEnv["email"]
        : undefined;
      const emailVar =
        typeof rawEmailVar === "string" && rawEmailVar.length > 0 ? rawEmailVar : "GURU_USER_EMAIL";
      const token = process.env[tokenVar];
      const email = process.env[emailVar];
      if (!token) throw new Error(`guru: missing user token, set ${tokenVar}`);
      if (!email) throw new Error(`guru: missing user email, set ${emailVar}`);

      const mask = maskSecrets([
        {
          value: Buffer.from(`${email}:${token}`).toString("base64"),
          placeholder: "<GURU_BASIC_AUTH>",
        },
        { value: token, placeholder: "<GURU_USER_TOKEN>" },
        { value: email, placeholder: "<GURU_USER_EMAIL>" },
      ]);
      const log: PluginLogger = {
        info: (m) => ctx.log.info(singleLine(mask(m))),
        warn: (m) => ctx.log.warn(singleLine(mask(m))),
        error: (m) => ctx.log.error(singleLine(mask(m))),
      };

      try {
        const config = parseConfig(ctx.config, options);
        const projection = await loadProjection(ctx);
        assertDistinctSections(projection.documents, config.title_prefix);
        const client = new GuruClient(config.base_url, email, token, mask, options);
        const state = await ManifestCard.load(client, config, log);
        const { manifest } = state;
        const changed = await changedSections(
          ctx.workspaceDir,
          projection.documents,
          config,
          manifest,
        );

        let unverifiableWarned = false;
        const pages: PublishResult["pages"] = [];
        let failure: { error: unknown } | null = null;
        try {
          for (const doc of projection.documents) {
            const key = sectionKey(doc.section);
            const known = manifest.pages[key];
            if (known && !changed.has(key)) {
              log.info(`section ${quoted(doc.section)}: unchanged (card ${known.cardId})`);
              pages.push({
                id: known.cardId,
                ...(known.url ? { url: known.url } : {}),
                action: "unchanged",
                section: doc.section,
              });
              continue;
            }

            const links = new Map<string, string>();
            for (const image of await readImages(ctx.workspaceDir, doc)) {
              const uploaded = manifest.images[image.name];
              if (!config.force && uploaded?.sha256 === image.sha256) {
                links.set(image.name, uploaded.link);
                continue;
              }
              const link = await client.uploadAttachment(image.name, image.data, "image/png");
              state.recordImage(image.name, {
                sha256: image.sha256,
                size: image.data.byteLength,
                link,
              });
              links.set(image.name, link);
            }
            const { title, html, sha256 } = renderCard(doc, config, links);

            await state.prepare(changed);
            let existing = known ? await client.getCard(known.cardId) : null;
            // The card id comes from a manifest anyone with edit rights on that card can change, so a
            // card is only updated when it is in the target collection and is not the manifest itself.
            if (
              existing &&
              known &&
              (existing.collection?.id !== config.collection_id || state.isCard(existing.id))
            ) {
              if (existing.collection === undefined && !state.isCard(existing.id)) {
                // Fail closed all the same: without the collection the card cannot be verified, so a
                // new card is created on every push until Guru returns the field. Say so once.
                if (!unverifiableWarned) {
                  log.warn(
                    `Guru returned card ${known.cardId} without a collection, so it cannot be verified as a page in collection ${config.collection_id}: new cards are created instead of updating (this repeats for every section and on every push until the card read includes its collection)`,
                  );
                  unverifiableWarned = true;
                }
              } else {
                log.warn(
                  `section ${quoted(doc.section)}: card ${known.cardId} is not a page in collection ${config.collection_id}, creating a new card`,
                );
              }
              existing = null;
            }
            const body = cardBody(config, title, html);
            const card = existing
              ? await client.updateCard(existing.id, {
                  ...body,
                  // An update without tags removes them, so the card's own come back unchanged.
                  ...(existing.tags ? { tags: existing.tags } : {}),
                })
              : await client.createCard(body);
            const url = cardUrl(card.slug);
            state.recordPage(key, { cardId: card.id, sha256, ...(url ? { url } : {}) });
            const action = existing ? "updated" : "created";
            log.info(`section ${quoted(doc.section)}: ${action} (card ${card.id})`);
            pages.push({
              id: card.id,
              ...(url ? { url } : {}),
              action,
              section: doc.section,
            });
            if (!existing) await state.save();
          }
        } catch (e) {
          failure = { error: e };
        }
        // The manifest still records what was written before a failure. Each call is bounded by the
        // client timeout, and a failed manifest write never hides the error that stopped the push.
        try {
          await state.save();
        } catch (e) {
          if (!failure) throw e;
          log.error(`manifest write failed: ${(e as Error).message}`);
        }
        if (failure) throw failure.error;

        return {
          ok: true,
          target: `guru:collection/${config.collection_id}`,
          pages,
          warnings: [...projection.warnings],
        };
      } catch (e) {
        const masked = singleLine(mask((e as Error).message));
        log.error(masked);
        throw new Error(masked);
      }
    },
  };
}
