// Shared tool plumbing: the {ok, …} | {ok:false, error, hint} result convention, the
// default-workspace context, workspace validation, and flow-file loading helpers every
// tool reuses. Tools live one-per-file under src/tools/; only src/server.ts composes them.

import { promises as fs } from "node:fs";
import * as path from "node:path";
import {
  FlowFileError,
  listDirInside,
  parseFlowFile,
  resolveFlowExtends,
  resolveWorkspacePath,
  resolveWorkspacePathReal,
  WORKSPACE_CONFIG_FILE,
  WorkspacePathEscapeError,
  type FlowFile,
} from "@docsxai/engine";
import { z } from "zod";
import { resolveInsideRoot, WorkspaceRootError } from "./workspace-root.js";

// ---------------------------------------------------------------------------
// Result convention
// ---------------------------------------------------------------------------

export type ToolOk = { ok: true } & Record<string, unknown>;
export type ToolFail = { ok: false; error: string; hint?: string };
export type ToolResult = ToolOk | ToolFail;

export function ok(fields: Record<string, unknown> = {}): ToolOk {
  return { ...fields, ok: true };
}

export function fail(error: string, hint?: string): ToolFail {
  return { ok: false, error, ...(hint ? { hint } : {}) };
}

// ---------------------------------------------------------------------------
// Tool definition shape
// ---------------------------------------------------------------------------

/** Server-wide context every handler receives (the `--workspace <dir>` default). */
export interface ToolContext {
  /** Default workspace dir from the bin's `--workspace` flag; used when a call omits `workspace`. */
  defaultWorkspace?: string;
  /**
   * Set by the HTTP transport: the real path every caller-supplied path must stay inside. It is
   * also the workspace for calls that omit `workspace` when no default is set. Unset on stdio.
   */
  workspaceRoot?: string;
}

/**
 * One tool = one file under src/tools/, exporting a `ToolDefinition`. `handler` is declared
 * with method syntax (bivariant) so each tool can type its args precisely via its own schema.
 */
export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: z.ZodRawShape;
  handler(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

/** Identity helper that pins the precise per-tool arg type onto the erased interface. */
export function defineTool<Shape extends z.ZodRawShape>(def: {
  name: string;
  title: string;
  description: string;
  inputSchema: Shape;
  handler(args: z.output<z.ZodObject<Shape>>, ctx: ToolContext): Promise<ToolResult>;
}): ToolDefinition {
  return def;
}

// ---------------------------------------------------------------------------
// Workspace + flow-file helpers
// ---------------------------------------------------------------------------

/** Thrown by helpers; the server wrapper converts it to {ok:false, error, hint}. */
export class ToolInputError extends Error {
  constructor(
    message: string,
    readonly hint?: string,
  ) {
    super(message);
    this.name = "ToolInputError";
  }
}

/** The `workspace` argument every tool but `init_workspace` takes. */
export const WORKSPACE_ARG = z
  .string()
  .min(1)
  .optional()
  .describe(
    "Workspace directory, the one that holds .docsxai.json. Omit it to use the server's " +
      "--workspace default (over HTTP, the workspace root). Relative paths start at the " +
      "server's working directory, or at the workspace root over HTTP.",
  );

export const NO_WORKSPACE_HINT =
  "pass `workspace` in the tool arguments, or start docsxai-mcp with --workspace <dir>";

/**
 * Resolve a caller-supplied path. Without a workspace root (stdio) it is `path.resolve`; with one
 * (HTTP) it must land inside the root, symlinks resolved, and relative paths start at the root.
 */
export async function resolveToolPath(dir: string, ctx: ToolContext): Promise<string> {
  if (!ctx.workspaceRoot) return path.resolve(dir);
  try {
    return await resolveInsideRoot(ctx.workspaceRoot, dir);
  } catch (e) {
    if (e instanceof WorkspaceRootError) {
      throw new ToolInputError(e.message, "use a path inside the server's workspace root");
    }
    throw e;
  }
}

/**
 * Resolve the workspace dir (explicit arg wins over the server default, which wins over the
 * workspace root) and verify it is a docsxai workspace (a `.docsxai.json` marker exists).
 * Returns the absolute path.
 */
export async function requireWorkspace(
  explicit: string | undefined,
  ctx: ToolContext,
): Promise<string> {
  const dir = explicit ?? ctx.defaultWorkspace ?? ctx.workspaceRoot;
  if (!dir) throw new ToolInputError("no workspace directory given", NO_WORKSPACE_HINT);
  const abs = await resolveToolPath(dir, ctx);
  try {
    await fs.access(path.join(abs, WORKSPACE_CONFIG_FILE));
  } catch {
    throw new ToolInputError(
      `${abs} is not a docsxai workspace (no ${WORKSPACE_CONFIG_FILE} found)`,
      "create one with the init_workspace tool (or `docsxai init <dir>`)",
    );
  }
  return abs;
}

/** Absolute paths of every `flows/*.flow.yaml` in the workspace, sorted. */
export async function listFlowFiles(workspace: string): Promise<string[]> {
  const dir = resolveWorkspacePath(workspace, "flows");
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    throw new ToolInputError(
      `no flows directory at ${dir}`,
      "write flows/<name>.flow.yaml first (a browser tool such as browxai finds the selectors)",
    );
  }
  const out: string[] = [];
  for (const e of entries) {
    if (!e.endsWith(".flow.yaml")) continue;
    try {
      out.push(await resolveWorkspacePathReal(workspace, "flows", e));
    } catch (err) {
      if (err instanceof WorkspacePathEscapeError) continue;
      throw err;
    }
  }
  return out.sort();
}

const VARIANT_OUTPUT = new Set(["annotations.json", "screenshots", "halts"]);

/**
 * The variants a flow with a matrix has output for: the directories below `docs/<flow>/` that hold
 * what a run writes, sorted. Empty for a flow without a matrix. A directory that cannot be listed is
 * left out.
 */
export async function listVariantDirs(workspace: string, flow: string): Promise<string[]> {
  const names: string[] = [];
  for (const entry of await listDirInside(workspace, "docs", flow).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const files = await listDirInside(workspace, "docs", flow, entry.name).catch(() => []);
    if (files.some((f) => VARIANT_OUTPUT.has(f.name))) names.push(entry.name);
  }
  return names.sort();
}

/** Parse every flow-file in the workspace into a name → FlowFile map (extends NOT resolved). */
export async function loadFlowsByName(workspace: string): Promise<Map<string, FlowFile>> {
  const flowsByName = new Map<string, FlowFile>();
  for (const p of await listFlowFiles(workspace)) {
    try {
      const flow = parseFlowFile(await fs.readFile(p, "utf8"), path.basename(p));
      flowsByName.set(flow.name, flow);
    } catch (e) {
      const msg = e instanceof FlowFileError ? e.message : (e as Error).message;
      throw new ToolInputError(`parse error in ${p}: ${msg}`, "fix that flow-file, then retry");
    }
  }
  return flowsByName;
}

/** Load one flow by name and resolve its `extends` chain into the merged flow. */
export async function loadMergedFlow(workspace: string, name: string): Promise<FlowFile> {
  const loadFlowFile = async (n: string): Promise<FlowFile> => {
    let fp: string;
    try {
      fp = await resolveWorkspacePathReal(workspace, "flows", `${n}.flow.yaml`);
    } catch (e) {
      if (e instanceof WorkspacePathEscapeError) {
        throw new ToolInputError(
          `flow "${n}" escapes the workspace root`,
          "keep flow-files and their symlink targets inside the workspace",
        );
      }
      throw e;
    }
    let text: string;
    try {
      text = await fs.readFile(fp, "utf8");
    } catch {
      throw new FlowFileError(`no flow named "${n}" at ${fp}`);
    }
    return parseFlowFile(text, fp);
  };
  const parsed = await loadFlowFile(name);
  return parsed.extends ? resolveFlowExtends(parsed, loadFlowFile) : parsed;
}

/** Standard error → ToolResult conversion for the server wrapper. */
export function toFailure(e: unknown): ToolFail {
  if (e instanceof ToolInputError) return fail(e.message, e.hint);
  if (e instanceof FlowFileError) {
    return fail(
      e.message,
      "fix the flow-file the error names, or check the flow name with list_flows",
    );
  }
  return fail(e instanceof Error ? e.message : String(e));
}
