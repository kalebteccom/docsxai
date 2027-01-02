// Push state of one library folder: the `docsxai-manifest.json` file next to the pages.
//
// It records the sha256 and size of every file this plugin wrote, and the project the folder
// belongs to when one is set. Before the first upload every file about to change is saved with the
// hash "". An empty hash never matches, so a push that stops early is redone by the next one whatever
// it publishes.
//
// A file the plugin has not written yet also carries `creating`, the hashes of what pushes tried to
// store at its path. Until an upload is recorded the path is not the plugin's to replace: the next
// push uploads with `fail` again, and when the path is taken it replaces the file only if its bytes
// hash to one of `creating`.

import type { PluginLogger } from "@docsxai/engine";
import { quoted, singleLine } from "./adf-markdown.js";
import { type DriveItem, type GraphClient, SHAREPOINT_DOMAINS } from "./graph-client.js";

export const MANIFEST_FILE = "docsxai-manifest.json";
const MANIFEST_SCHEMA = "docsxai/sharepoint-manifest@1";

export interface ManifestEntry {
  /** Hash of the file as uploaded, or "" while it has to be uploaded again. */
  sha256: string;
  size: number;
  id?: string;
  webUrl?: string;
  /** Set while no upload of the file has been recorded: hashes of the contents pushes tried to store. */
  creating?: string[];
}

interface Manifest {
  schema: typeof MANIFEST_SCHEMA;
  /** `config.project` of the pack that owns the folder. */
  project?: string;
  files: Record<string, ManifestEntry>;
}

/** True for an `https:` URL on a SharePoint domain, with no credentials. */
export function isSharePointUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    SHAREPOINT_DOMAINS.some((d) => url.hostname === d || url.hostname.endsWith(`.${d}`))
  );
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Hashes kept in one `creating` list; the oldest go first. */
const MAX_CREATING = 10;

/** Invalid manifest entries named in the log; the rest are counted in one line. */
const MAX_MANIFEST_WARNINGS = 20;

/** A manifest entry as the publisher wrote it, or null when anything about it is off. */
function validEntry(value: unknown): ManifestEntry | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const e = value as Record<string, unknown>;
  const sha256 = e["sha256"];
  if (typeof sha256 !== "string" || (sha256 !== "" && !SHA256_HEX.test(sha256))) return null;
  if (typeof e["size"] !== "number" || !Number.isSafeInteger(e["size"]) || e["size"] < 0) {
    return null;
  }
  if (e["id"] !== undefined && (typeof e["id"] !== "string" || e["id"].length > 256)) return null;
  if (e["webUrl"] !== undefined && !isSharePointUrl(e["webUrl"])) return null;
  const creating = e["creating"];
  if (creating !== undefined) {
    const usable = (h: unknown): h is string => typeof h === "string" && SHA256_HEX.test(h);
    if (sha256 !== "" || !Array.isArray(creating) || !creating.every(usable)) return null;
    return { sha256, size: e["size"], creating: creating.slice(-MAX_CREATING) };
  }
  return {
    sha256,
    size: e["size"],
    ...(e["id"] !== undefined ? { id: e["id"] } : {}),
    ...(e["webUrl"] !== undefined ? { webUrl: e["webUrl"] } : {}),
  };
}

/**
 * Stands in for an invalid entry: the file is uploaded again. It stays listed as one the plugin
 * wrote, unless the entry has a `creating` field, which says that no upload was recorded.
 */
function repairedEntry(value: unknown): ManifestEntry {
  const unrecorded = typeof value === "object" && value !== null && "creating" in value;
  return { sha256: "", size: 0, ...(unrecorded ? { creating: [] } : {}) };
}

/** A `project` value: 1 to 100 characters on one line, with no space at either end. */
export function projectValue(value: unknown, where: string): string | undefined {
  if (value === undefined) return undefined;
  const usable = typeof value === "string" && value !== "" && value.length <= 100;
  if (usable && singleLine(value).trim() === value) return value;
  throw new Error(
    `sharepoint: ${where} must be 1 to 100 characters on one line, with no space at either end`,
  );
}

async function readManifest(
  client: GraphClient,
  folder: string,
  log: PluginLogger,
): Promise<Manifest> {
  const files: Record<string, ManifestEntry> = Object.create(null) as Record<string, ManifestEntry>;
  const where = `${folder}/${MANIFEST_FILE}`;
  const text = await client.readText(where);
  if (text === null) return { schema: MANIFEST_SCHEMA, files };
  const parsed = JSON.parse(text) as Partial<Manifest> | null;
  if (
    parsed === null ||
    parsed.schema !== MANIFEST_SCHEMA ||
    typeof parsed.files !== "object" ||
    parsed.files === null ||
    Array.isArray(parsed.files)
  ) {
    throw new Error(`sharepoint: ${where} is not a docsxai manifest`);
  }
  const project = projectValue(parsed.project, `"project" in ${where}`);
  let invalid = 0;
  for (const [rel, value] of Object.entries(parsed.files)) {
    const entry = validEntry(value);
    files[rel] = entry ?? repairedEntry(value);
    if (entry) continue;
    invalid++;
    if (invalid <= MAX_MANIFEST_WARNINGS) {
      log.warn(
        `manifest entry ${JSON.stringify(rel.slice(0, 80))} is not valid, uploading it again`,
      );
    }
  }
  if (invalid > MAX_MANIFEST_WARNINGS) {
    log.warn(
      `${invalid - MAX_MANIFEST_WARNINGS} more manifest entries are not valid, uploading them again`,
    );
  }
  return { schema: MANIFEST_SCHEMA, ...(project !== undefined ? { project } : {}), files };
}

/** The manifest of a folder during one push. */
export class FolderManifest {
  // Both are read when the push starts and keyed by lower-cased path, as SharePoint names are case
  // insensitive.
  /** Files an earlier push recorded as uploaded. */
  private readonly written = new Set<string>();
  /** Hashes earlier pushes tried to store at paths without a recorded upload. */
  private readonly attempted = new Map<string, string[]>();
  /** Entries `begin` marked, as they were before; undefined for a file that was not listed. */
  private readonly marked = new Map<string, ManifestEntry | undefined>();
  private unsaved = false;

  private constructor(
    private readonly client: GraphClient,
    private readonly folder: string,
    private readonly manifest: Manifest,
    private readonly adopted: boolean,
  ) {
    for (const [rel, { creating }] of Object.entries(manifest.files)) {
      const key = rel.toLowerCase();
      if (creating) this.attempted.set(key, [...(this.attempted.get(key) ?? []), ...creating]);
      else this.written.add(key);
    }
  }

  /** Reads the manifest and refuses a folder that belongs to another project. Writes nothing. */
  static async load(
    client: GraphClient,
    config: { folder: string; project?: string },
    log: PluginLogger,
  ): Promise<FolderManifest> {
    const manifest = await readManifest(client, config.folder, log);
    const { project: owner } = manifest;
    if (owner !== undefined && owner !== config.project) {
      const name = quoted(owner);
      throw new Error(
        `sharepoint: this target belongs to project ${name}, set config.project to ${name} or publish somewhere else`,
      );
    }
    const adopted = owner === undefined && config.project !== undefined;
    if (config.project !== undefined) manifest.project = config.project;
    return new FolderManifest(client, config.folder, manifest, adopted);
  }

  entry(rel: string): ManifestEntry | undefined {
    return this.manifest.files[rel];
  }

  /** True when an earlier push recorded an upload of this file, so the plugin may replace it. */
  wasWritten(rel: string): boolean {
    return this.written.has(rel.toLowerCase());
  }

  /**
   * True when the file at a path without a recorded upload holds what an earlier push tried to store
   * there. Reads the file once, and not at all when no earlier push got as far as marking the path.
   */
  async holdsEarlierAttempt(rel: string): Promise<boolean> {
    const hashes = this.attempted.get(rel.toLowerCase()) ?? [];
    return hashes.length > 0 && (await this.client.hashIn(`${this.folder}/${rel}`, hashes));
  }

  /**
   * Marks the files about to be uploaded, given as path and hash, and saves the manifest once when
   * that changed it.
   */
  async begin(changing: ReadonlyMap<string, string>): Promise<void> {
    const { files } = this.manifest;
    for (const [rel, sha256] of changing) {
      const known = files[rel];
      if (this.wasWritten(rel)) {
        if (known?.sha256 === "") continue;
        this.marked.set(rel, known);
        files[rel] = { size: 0, ...known, sha256: "" };
        continue;
      }
      if (known?.creating?.includes(sha256)) continue;
      const tried = this.attempted.get(rel.toLowerCase()) ?? [];
      this.marked.set(rel, known);
      files[rel] = { sha256: "", size: 0, creating: [...tried, sha256].slice(-MAX_CREATING) };
    }
    this.unsaved = this.adopted || this.marked.size > 0;
    await this.save();
  }

  /** Puts back the entry of a file that was not written; one that was not listed is removed. */
  unmark(rel: string): void {
    if (!this.marked.has(rel)) return;
    const before = this.marked.get(rel);
    if (before) this.manifest.files[rel] = before;
    else delete this.manifest.files[rel];
    this.unsaved = true;
  }

  /** Drops a path that holds somebody else's file. */
  forget(rel: string): void {
    delete this.manifest.files[rel];
    this.unsaved = true;
  }

  record(rel: string, sha256: string, size: number, item: DriveItem): void {
    this.manifest.files[rel] = {
      sha256,
      size,
      ...(typeof item.id === "string" && item.id.length <= 256 ? { id: item.id } : {}),
      ...(isSharePointUrl(item.webUrl) ? { webUrl: item.webUrl } : {}),
    };
    this.unsaved = true;
  }

  /** Writes the manifest when it holds something the library does not. */
  async save(): Promise<void> {
    if (!this.unsaved) return;
    const { schema, project } = this.manifest;
    const files = Object.fromEntries(
      Object.entries(this.manifest.files).sort(([a], [b]) => (a < b ? -1 : 1)),
    );
    const json = JSON.stringify(
      { schema, ...(project !== undefined ? { project } : {}), files },
      null,
      2,
    );
    const body = Buffer.from(`${json}\n`, "utf8");
    await this.client.upload(`${this.folder}/${MANIFEST_FILE}`, body, "application/json");
    this.unsaved = false;
  }
}
