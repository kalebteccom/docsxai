// render_viewer: build the static viewer by resolving + spawning the docsxai-viewer bin
// (the engine's resolution order: DOCSX_VIEWER_BIN, the installed package, PATH).

import { spawn } from "node:child_process";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { formatViewerBinFailure, resolveViewerBin, resolveWorkspacePath } from "@docsxai/engine";
import {
  defineTool,
  fail,
  ok,
  requireWorkspace,
  type ToolResult,
  WORKSPACE_ARG,
} from "../shared.js";

const VIEWER_TIMEOUT_MS = 120_000;
const VIEWER_KILL_GRACE_MS = 5_000;
const MAX_OUTPUT_CHARS = 64 * 1024;

function appendTail(buf: string, chunk: string): string {
  if (!chunk) return buf;
  const next = buf + chunk;
  return next.length > MAX_OUTPUT_CHARS ? next.slice(-MAX_OUTPUT_CHARS) : next;
}

export const renderViewerTool = defineTool({
  name: "render_viewer",
  title: "Render the static viewer",
  description:
    "Build the interactive HTML viewer (screenshots with numbered call-outs) from the " +
    "workspace's docs/ into .viewer/. Use it after run_flows to review or share the result; it " +
    "only reads docs/, so run_flows has to have produced output first. Returns { outDir, " +
    "indexHtml, viewerSource, output }. Fails with the viewer's own message when the viewer " +
    "bin cannot be found or the build exits non-zero.",
  inputSchema: {
    workspace: WORKSPACE_ARG,
  },
  async handler(args, ctx) {
    const ws = await requireWorkspace(args.workspace, ctx);
    const docsDir = resolveWorkspacePath(ws, "docs");
    const outDir = resolveWorkspacePath(ws, ".viewer");
    const viewerBin = await resolveViewerBin();

    return new Promise<ToolResult>((resolve) => {
      const child = spawn(viewerBin.command, [...viewerBin.prefixArgs, "build", docsDir, outDir], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      let stdout = "";
      let stderr = "";
      let settled = false;
      let timedOut = false;
      let killTimer: NodeJS.Timeout | undefined;
      const finish = (result: ToolResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        clearTimeout(killTimer);
        resolve(result);
      };
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        killTimer = setTimeout(() => {
          if (!settled) child.kill("SIGKILL");
        }, VIEWER_KILL_GRACE_MS);
        killTimer.unref();
      }, VIEWER_TIMEOUT_MS);
      timeoutTimer.unref();

      child.stdout.on("data", (d: Buffer) => {
        stdout = appendTail(stdout, stdoutDecoder.write(d));
      });
      child.stderr.on("data", (d: Buffer) => {
        stderr = appendTail(stderr, stderrDecoder.write(d));
      });
      child.on("error", (e: NodeJS.ErrnoException) => {
        finish(
          e.code === "ENOENT"
            ? fail(formatViewerBinFailure(viewerBin))
            : fail(`viewer failed to launch: ${e.message}`),
        );
      });
      child.on("close", (code) => {
        stdout = appendTail(stdout, stdoutDecoder.end());
        stderr = appendTail(stderr, stderrDecoder.end());
        if (timedOut) {
          finish(
            fail(
              `viewer timed out after ${Math.round(VIEWER_TIMEOUT_MS / 1000)}s`,
              "reduce the workspace size or inspect docs/ for broken assets, then call render_viewer again.",
            ),
          );
          return;
        }
        if ((code ?? 1) === 0) {
          finish(
            ok({
              workspace: ws,
              outDir,
              indexHtml: path.join(outDir, "index.html"),
              viewerSource: viewerBin.source,
              output: stdout.trim(),
            }),
          );
        } else {
          finish(
            fail(
              `viewer exited with code ${code}: ${(stderr || stdout).trim().slice(-2000)}`,
              "Run run_flows first so docs/ has output, then call render_viewer again.",
            ),
          );
        }
      });
    });
  },
});
