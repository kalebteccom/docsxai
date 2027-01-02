// The manifest card during one push: found, read, checked against `config.project` and written back.
//
// The card is saved before the first page card is written, with the hash of every page about to
// change set to "". An empty hash never matches, so a push that stops early is redone by the next
// one whatever it publishes. Each created card is saved as soon as Guru returns its id.

import type { PluginLogger } from "@docsxai/engine";
import { cardBody, type GuruPublishConfig } from "./config.js";
import type { GuruClient } from "./guru-client.js";
import {
  claimProject,
  emptyManifest,
  type ImageEntry,
  type Manifest,
  MANIFEST_TITLE,
  manifestToHtml,
  type PageEntry,
  parseManifestHtml,
} from "./manifest.js";

/** The manifest and the id of its card, pinned by `manifest_card_id` or found by title. */
async function readManifest(
  client: GuruClient,
  config: GuruPublishConfig,
  log: PluginLogger,
): Promise<{ manifest: Manifest; cardId?: string }> {
  let cardId = config.manifest_card_id;
  if (!cardId) {
    const hits = (await client.searchCards(MANIFEST_TITLE)).filter(
      (c) => c.preferredPhrase === MANIFEST_TITLE && c.collection?.id === config.collection_id,
    );
    if (hits.length > 1) {
      throw new Error(
        `guru: ${hits.length} cards titled "${MANIFEST_TITLE}" in the collection, delete the extra ones or set config.manifest_card_id`,
      );
    }
    cardId = hits[0]?.id;
  }
  if (!cardId) return { manifest: emptyManifest() };
  const card = await client.getCard(cardId);
  if (!card) {
    if (config.manifest_card_id) throw new Error(`guru: manifest card ${cardId} does not exist`);
    return { manifest: emptyManifest() };
  }
  if (card.collection?.id !== config.collection_id) {
    throw new Error(`guru: manifest card ${cardId} is not in collection ${config.collection_id}`);
  }
  const manifest = parseManifestHtml(
    card.content ?? "",
    (m) => log.warn(m),
    `manifest card ${cardId}`,
  );
  return { manifest, cardId };
}

export class ManifestCard {
  private unsaved: boolean;
  private prepared = false;
  private createTried = false;

  private constructor(
    private readonly client: GuruClient,
    private readonly config: GuruPublishConfig,
    private readonly log: PluginLogger,
    readonly manifest: Manifest,
    private cardId: string | undefined,
    private readonly adopted: boolean,
  ) {
    this.unsaved = adopted;
  }

  /** Reads the manifest and refuses a target that belongs to another project. Writes nothing. */
  static async load(
    client: GuruClient,
    config: GuruPublishConfig,
    log: PluginLogger,
  ): Promise<ManifestCard> {
    const { manifest, cardId } = await readManifest(client, config, log);
    const claimed = claimProject(manifest, config.project);
    return new ManifestCard(client, config, log, manifest, cardId, claimed && cardId !== undefined);
  }

  /** True when `id` is the manifest card itself. */
  isCard(id: string): boolean {
    return id === this.cardId;
  }

  recordImage(name: string, entry: ImageEntry): void {
    this.manifest.images[name] = entry;
    this.unsaved = true;
  }

  recordPage(key: string, entry: PageEntry): void {
    this.manifest.pages[key] = entry;
    this.unsaved = true;
  }

  /**
   * Runs once, before the first page card is written: creates the manifest card when there is none
   * and marks the pages in `changing` to be redone. Costs at most one write for the whole push.
   */
  async prepare(changing: Iterable<string>): Promise<void> {
    if (this.prepared) return;
    this.prepared = true;
    let needed = this.adopted || this.cardId === undefined;
    for (const key of changing) {
      const known = this.manifest.pages[key];
      if (!known || known.sha256 === "") continue;
      known.sha256 = "";
      needed = true;
    }
    if (!needed) return;
    this.unsaved = true;
    await this.save();
  }

  /**
   * Writes the manifest when it holds something the card does not. The card is created at most once
   * per push: a create that timed out may still have gone through, and a second one would leave two
   * manifest cards.
   */
  async save(): Promise<void> {
    if (!this.unsaved) return;
    const body = cardBody(this.config, MANIFEST_TITLE, manifestToHtml(this.manifest));
    if (this.cardId !== undefined) {
      await this.client.updateCard(this.cardId, body);
    } else {
      if (this.createTried) return;
      this.createTried = true;
      this.cardId = (await this.client.createCard(body)).id;
      this.log.info(
        `manifest card ${this.cardId} created, set config.manifest_card_id to skip the search for it`,
      );
    }
    this.unsaved = false;
  }
}
