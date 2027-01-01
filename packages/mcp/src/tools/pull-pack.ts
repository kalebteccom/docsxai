// pull_pack: fetch a revision's artifacts from the backend back into the workspace files.

import { promises as fs } from "node:fs";
import {
  createBackendClient,
  fetchScreenshotBlobs,
  resolveWorkspacePath,
  UnsafePackNameError,
  writeDocPack,
  type DocPackPayloads,
  type RevisionArtifact,
} from "@docsxai/engine";
import { z } from "zod";
import { backendFailure } from "../backend-failure.js";
import { assertBaseUrlAllowed } from "../http-egress.js";
import { defineTool, fail, ok, requireWorkspace, WORKSPACE_ARG } from "../shared.js";

/** The artifact slots a revision holds; any other name in a revision is not requested. */
const KNOWN_ARTIFACTS: readonly RevisionArtifact[] = [
  "flows",
  "annotations",
  "screenshots",
  "style",
  "locators",
];

const BINDING_KEYS = ["backend_url", "backend_workspace_id", "backend_project_id"] as const;

/**
 * The backend keys of `.docsxai.json`, without asking for its `schema` marker: push_pack writes the
 * ids into a file that lacks one, so a pull has to read them back. A missing or invalid file has no
 * keys; other read errors are thrown.
 */
async function readBinding(
  ws: string,
): Promise<Partial<Record<(typeof BINDING_KEYS)[number], string>>> {
  let text: string;
  try {
    text = await fs.readFile(resolveWorkspacePath(ws, ".docsxai.json"), "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return {};
    throw e;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  if (parsed === null || typeof parsed !== "object") return {};
  const cfg = parsed as Record<string, unknown>;
  return Object.fromEntries(
    BINDING_KEYS.filter((k) => typeof cfg[k] === "string").map((k) => [k, cfg[k]]),
  );
}

export const pullPackTool = defineTool({
  name: "pull_pack",
  title: "Pull a doc-pack revision from the backend",
  description:
    "Download a doc-pack revision from the backend and write it into the workspace, to pick up " +
    "someone else's edits or to roll back to a named revision. Overwrites the local flow, " +
    "annotation, screenshot, style and locator files the revision contains, so push_pack first " +
    "if you have local edits you want to keep. Needs the workspace bound to a backend " +
    "(backend_url plus workspace and project ids in .docsxai.json; push_pack creates the ids) " +
    "and a valid backend token. Returns { revision, kind, author, filesWritten } (plus " +
    "skippedArtifacts when the revision lists unrecognized artifact names).",
  inputSchema: {
    workspace: WORKSPACE_ARG,
    rev: z.string().min(1).optional().describe("Revision id to pull (default: the head revision)"),
  },
  async handler(args, ctx) {
    const ws = await requireWorkspace(args.workspace, ctx);
    const wsCfg = await readBinding(ws);
    if (!wsCfg.backend_url || !wsCfg.backend_workspace_id || !wsCfg.backend_project_id) {
      const missing = BINDING_KEYS.filter((k) => !wsCfg[k]);
      return fail(
        `the workspace is not bound to a backend: .docsxai.json has no ${missing.join(", ")}`,
        "set backend_url in .docsxai.json and run push_pack, which creates the workspace and " +
          "project ids, or fill in backend_workspace_id and backend_project_id to pull from an " +
          "existing project",
      );
    }
    await assertBaseUrlAllowed(wsCfg.backend_url, ctx);
    try {
      const client = await createBackendClient({ baseUrl: wsCfg.backend_url, workspaceDir: ws });
      const rev = await client.getRevision(
        wsCfg.backend_workspace_id,
        wsCfg.backend_project_id,
        args.rev ?? "head",
      );
      const payloads: Partial<DocPackPayloads> = {};
      const skippedArtifacts: string[] = [];
      for (const artifact of rev.artifacts) {
        if (!KNOWN_ARTIFACTS.includes(artifact)) {
          skippedArtifacts.push(String(artifact));
          continue;
        }
        (payloads as Record<string, unknown>)[artifact] = await client.getArtifact(
          wsCfg.backend_workspace_id,
          wsCfg.backend_project_id,
          rev.id,
          artifact,
        );
      }
      const screenshotBytes = payloads.screenshots
        ? await fetchScreenshotBlobs(payloads.screenshots, client)
        : undefined;
      const r = await writeDocPack(ws, payloads, screenshotBytes ? { screenshotBytes } : {});
      return ok({
        workspace: ws,
        revision: rev.id,
        kind: rev.kind,
        author: rev.author,
        filesWritten: r.filesWritten,
        ...(skippedArtifacts.length > 0 ? { skippedArtifacts } : {}),
      });
    } catch (e) {
      if (e instanceof UnsafePackNameError) {
        return fail(
          ctx.workspaceRoot ? "the revision names an unsafe file path" : e.message,
          "the revision names a file a workspace would not produce; nothing was written",
        );
      }
      const failure = backendFailure(e, ctx);
      if (failure) return failure;
      throw e;
    }
  },
});
