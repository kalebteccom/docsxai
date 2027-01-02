// Which revision a pull reads, and the download of its artifacts. Shared by `docsxai pull` and the
// MCP `pull_pack` tool.
//
// The backend moves `head` when a revision is created, before its artifacts are uploaded, and a
// push finalizes the revision as its last step. Only a finalized revision is complete.

import { type BackendClient, type Revision, type RevisionArtifact } from "./backend-client.js";
import { type DocPackPayloads, fetchScreenshotBlobs } from "./doc-pack-io.js";
import { listFlowNamesInside } from "./workspace.js";

/** The artifact slots a revision holds; any other name in a revision is not requested. */
const KNOWN_ARTIFACTS: readonly RevisionArtifact[] = [
  "flows",
  "annotations",
  "screenshots",
  "style",
  "locators",
];

/** Revisions looked at, from `head` back, before a pull gives up on finding a finalized one. */
export const MAX_REVISIONS_WALKED = 50;

/** No finalized revision to pull: the named one is not finalized, or none from `head` back is. */
export class RevisionNotFinalizedError extends Error {
  constructor(
    message: string,
    /** The revision id the caller asked for; absent when it was `head`. */
    readonly requested?: string,
  ) {
    super(message);
    this.name = "RevisionNotFinalizedError";
  }
}

/**
 * The revision to pull. A named `rev` has to be finalized. `head` (the default) is the newest
 * finalized revision, found by walking the parents; `skippedHead` is the id of the head revision
 * when that is another one. Throws {@link RevisionNotFinalizedError} when there is none.
 */
export async function resolvePullRevision(
  client: Pick<BackendClient, "getRevision">,
  wsId: string,
  projectId: string,
  rev = "head",
): Promise<{ revision: Revision; skippedHead?: string }> {
  const first = await client.getRevision(wsId, projectId, rev);
  if (first.finalized) return { revision: first };
  if (rev !== "head") {
    throw new RevisionNotFinalizedError(
      `revision ${rev} is not finalized: its push is still running or stopped partway`,
      rev,
    );
  }
  let at = first;
  for (let looked = 1; looked < MAX_REVISIONS_WALKED && at.parent_revision_id; looked++) {
    at = await client.getRevision(wsId, projectId, at.parent_revision_id);
    if (at.finalized) return { revision: at, skippedHead: first.id };
  }
  throw new RevisionNotFinalizedError(
    at.parent_revision_id
      ? `none of the newest ${MAX_REVISIONS_WALKED} revisions is finalized`
      : "the project has no finalized revision yet",
  );
}

export interface DownloadedRevision {
  revision: Revision;
  /** Id of the head revision, when it is not finalized and an older one was downloaded. */
  skippedHead?: string;
  payloads: Partial<DocPackPayloads>;
  /** Screenshot bytes by manifest path; absent when the revision has no screenshots. */
  screenshotBytes?: Record<string, Uint8Array>;
  /** Artifact names the revision lists that this docsxai does not know. They were not requested. */
  skippedArtifacts: string[];
}

/** Resolve `rev` ({@link resolvePullRevision}) and fetch its artifacts. Writes nothing. */
export async function downloadRevision(
  client: BackendClient,
  wsId: string,
  projectId: string,
  rev?: string,
): Promise<DownloadedRevision> {
  const resolved = await resolvePullRevision(client, wsId, projectId, rev);
  const payloads: Partial<DocPackPayloads> = {};
  const skippedArtifacts: string[] = [];
  for (const artifact of resolved.revision.artifacts) {
    if (!KNOWN_ARTIFACTS.includes(artifact)) {
      skippedArtifacts.push(String(artifact));
      continue;
    }
    (payloads as Record<string, unknown>)[artifact] = await client.getArtifact(
      wsId,
      projectId,
      resolved.revision.id,
      artifact,
    );
  }
  // The screenshots artifact is a sha256 manifest, fetch the bytes behind it (integrity-checked).
  const screenshotBytes = payloads.screenshots
    ? await fetchScreenshotBlobs(payloads.screenshots, client)
    : undefined;
  return {
    ...resolved,
    payloads,
    ...(screenshotBytes ? { screenshotBytes } : {}),
    skippedArtifacts,
  };
}

/**
 * Names of the workspace's flows that the pulled pack does not have, sorted. A pull leaves their
 * files in place, and the next push uploads them again.
 */
export async function flowsNotInPack(
  workspaceDir: string,
  payloads: Partial<DocPackPayloads>,
): Promise<string[]> {
  const pulled = new Set(Object.keys(payloads.flows?.files ?? {}));
  const local = await listFlowNamesInside(workspaceDir);
  return local.filter((name) => !pulled.has(`${name}.flow.yaml`));
}
