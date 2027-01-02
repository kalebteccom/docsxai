// Calibration: the deterministic, structured-input path.
//
// `docsxai add-flow <workspace> --from <flow.md|.yaml>` takes a *structured flow-guide*, a flow-file in
// YAML, or a Markdown doc containing a ```yaml fenced block that parses as one (the the first-consumer testing guide
// shape: prerequisites + locators reference + per-step actions + success criteria), and writes it as
// `<workspace>/flows/<name>.flow.yaml`, plus a default `docs/style.yaml` if absent. Then `docsxai run`
// exercises it against the live app to fill in screenshots + bounding boxes + the real `annotations.json`.
//
// Loose-prose flow descriptions (and live element-picking / ambiguity resolution) need the host agent,
// that's the `/docsxai:add-flow` *skill* (see packages/plugin/skills/add-flow/SKILL.md); ambiguity
// signalling lives at the MCP/skill layer. This module covers only the part that's deterministic.

import { promises as fs } from "node:fs";
import { writeFileAtomic } from "./atomic-write.js";
import { FlowName, type FlowFile } from "./doc-pack.js";
import { FlowFileError, parseFlowFile, serializeFlowFile } from "./flow-file.js";
import { initStyleIfAbsent } from "./style.js";
import { resolveWorkspacePath, resolveWorkspacePathReal } from "./workspace.js";

export class CalibrateError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
    /**
     * What to change when it is not the guide: `"name-flag"` for the `--name` the operator passed,
     * `"exists"` for a flow file that is already there.
     */
    readonly field?: "name-flag" | "exists",
  ) {
    super(message);
    this.name = "CalibrateError";
  }
}

const YAML_FENCE = /```ya?ml\s*\n([\s\S]*?)\n```/i;

/**
 * Extract a flow-file from a structured flow-guide. Accepts: the YAML of a flow-file directly, or a Markdown
 * doc whose first ```yaml fenced block parses as one. Throws {@link CalibrateError} if neither works (which is
 * the signal that the input is loose prose → use the add-flow skill / agent path instead).
 */
export function extractFlowFile(text: string, source = "<flow-guide>"): FlowFile {
  // 1. The whole text as flow-file YAML.
  try {
    return parseFlowFile(text, source);
  } catch (e) {
    if (!(e instanceof FlowFileError)) throw e;
    // A `.yaml` file is a flow-file, not a guide: its own error names the field or the line.
    if (/\.ya?ml$/i.test(source)) throw new CalibrateError(e.message, e);
  }
  // 2. A ```yaml fenced block.
  const m = YAML_FENCE.exec(text);
  if (m) {
    try {
      return parseFlowFile(m[1]!, `${source} (yaml block)`);
    } catch (e) {
      if (e instanceof FlowFileError) {
        throw new CalibrateError(
          `${source}: found a yaml block but it isn't a valid flow-file:\n${e.message}`,
          e,
        );
      }
      throw e;
    }
  }
  throw new CalibrateError(
    `${source}: not a structured flow-guide (no parseable flow-file YAML found).\n` +
      `\`add-flow --from\` only takes a flow-file in YAML, or a Markdown doc with a \`\`\`yaml fenced block that *is* one.\n` +
      `Loose prose (a hand-written test guide whose fenced blocks are numbered prose pseudo-steps for an agent\n` +
      `to *test*, not flow-file YAML) must be turned into a flow-file by hand: follow the /docsxai:add-flow skill\n` +
      `(walk the live app via Claude in Chrome, pin one canonical locator per step), then \`add-flow --from\` it or just \`run\`.`,
  );
}

// Default style is owned by the style module so `docsxai style init` and `add-flow` agree.

export interface CalibrateOptions {
  workspaceDir: string;
  /** The flow-guide text. */
  fromText: string;
  /** Where it came from (for error messages). */
  fromSource?: string;
  /** Override the flow name (default: the flow-file's `name`). */
  flowName?: string;
  /** Replace an existing flow file whose content differs. Without it that is a {@link CalibrateError}. */
  force?: boolean;
}

export interface CalibrateResult {
  flow: FlowFile;
  /** Path the flow-file was written to. */
  flowFilePath: string;
  /** Path of the style artifact (whether newly written or pre-existing). */
  stylePath: string;
  /** True if the style artifact was newly written (false if it already existed and was left alone). */
  wroteStyle: boolean;
}

/** The text of `file`, or `null` when there is none. */
async function readIfThere(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/**
 * Run the deterministic calibration step: extract the flow-file from a structured guide, write it + a
 * default style. An existing flow file with other content is only replaced with `force`.
 */
export async function calibrate(opts: CalibrateOptions): Promise<CalibrateResult> {
  const flow = extractFlowFile(opts.fromText, opts.fromSource ?? "<flow-guide>");
  const name = opts.flowName ?? flow.name;
  const checked = FlowName.safeParse(name);
  if (!checked.success) {
    throw new CalibrateError(
      `flow name "${name}" is not usable: ${checked.error.issues.map((i) => i.message).join("; ")}`,
      undefined,
      opts.flowName === undefined ? undefined : "name-flag",
    );
  }

  await fs.mkdir(resolveWorkspacePath(opts.workspaceDir, "flows"), { recursive: true });
  // The flow name is guide-supplied, resolve with the symlink-aware variant before writing.
  const flowFilePath = await resolveWorkspacePathReal(
    opts.workspaceDir,
    "flows",
    `${name}.flow.yaml`,
  );
  const content = serializeFlowFile(flow);
  const existing = await readIfThere(flowFilePath);
  if (existing !== null && existing !== content && !opts.force) {
    throw new CalibrateError(
      `${flowFilePath} already exists with different content, so it was left as it is`,
      undefined,
      "exists",
    );
  }
  if (existing !== content) await writeFileAtomic(flowFilePath, content, "utf8");

  const { paths, created } = await initStyleIfAbsent(opts.workspaceDir);
  return { flow, flowFilePath, stylePath: paths.yamlPath, wroteStyle: created };
}
