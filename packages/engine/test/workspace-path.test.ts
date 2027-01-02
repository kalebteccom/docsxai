import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  listFlowNamesInside,
  readFileInside,
  resolveWorkspacePath,
  resolveWorkspacePathReal,
  WorkspacePathEscapeError,
} from "../src/workspace.js";

let tmp = "";
beforeEach(async () => {
  // realpath up front, macOS tmpdir is itself a symlink (/var → /private/var)
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "docsxai-wsp-test-")));
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("resolveWorkspacePath", () => {
  it("joins plain segments under the workspace root", () => {
    expect(resolveWorkspacePath(tmp, "flows")).toBe(path.join(tmp, "flows"));
  });

  it("joins nested segments", () => {
    expect(resolveWorkspacePath(tmp, "docs", "my-flow", "screenshots", "step-1.png")).toBe(
      path.join(tmp, "docs", "my-flow", "screenshots", "step-1.png"),
    );
  });

  it("returns the root itself for zero segments", () => {
    expect(resolveWorkspacePath(tmp)).toBe(tmp);
  });

  it("rejects `..` traversal out of the workspace", () => {
    expect(() => resolveWorkspacePath(tmp, "..", "outside.txt")).toThrow(WorkspacePathEscapeError);
    expect(() => resolveWorkspacePath(tmp, "docs", "..", "..", "outside.txt")).toThrow(
      WorkspacePathEscapeError,
    );
  });

  it("allows `..` that stays inside the workspace", () => {
    expect(resolveWorkspacePath(tmp, "docs", "..", "flows")).toBe(path.join(tmp, "flows"));
  });

  it("rejects a sibling directory that shares the root as a string prefix", () => {
    const root = path.join(tmp, "docs");
    expect(() => resolveWorkspacePath(root, "..", "docs-evil")).toThrow(WorkspacePathEscapeError);
  });

  it("rejects an absolute segment that escapes the workspace", () => {
    expect(() => resolveWorkspacePath(tmp, "/etc/passwd")).toThrow(WorkspacePathEscapeError);
    expect(() => resolveWorkspacePath(tmp, path.join(os.tmpdir(), "elsewhere"))).toThrow(
      WorkspacePathEscapeError,
    );
  });
});

describe("resolveWorkspacePathReal", () => {
  it("resolves paths whose parents don't exist yet", async () => {
    await expect(
      resolveWorkspacePathReal(tmp, "docs", "new-flow", "annotations.json"),
    ).resolves.toBe(path.join(tmp, "docs", "new-flow", "annotations.json"));
  });

  it("rejects a symlink inside the workspace pointing outside", async () => {
    const outside = path.join(tmp, "outside");
    const ws = path.join(tmp, "ws");
    await fs.mkdir(outside, { recursive: true });
    await fs.mkdir(ws, { recursive: true });
    await fs.symlink(outside, path.join(ws, "escape"));
    await expect(resolveWorkspacePathReal(ws, "escape", "halt.png")).rejects.toThrow(
      WorkspacePathEscapeError,
    );
  });

  it("allows a symlink that stays inside the workspace", async () => {
    const ws = path.join(tmp, "ws2");
    await fs.mkdir(path.join(ws, "docs"), { recursive: true });
    await fs.symlink(path.join(ws, "docs"), path.join(ws, "docs-link"));
    await expect(resolveWorkspacePathReal(ws, "docs-link", "x.png")).resolves.toBe(
      path.join(ws, "docs-link", "x.png"),
    );
  });

  it("rejects a symlink to a file outside the workspace that does not exist yet", async () => {
    const ws = path.join(tmp, "ws3");
    await fs.mkdir(path.join(ws, "flows"), { recursive: true });
    await fs.symlink(path.join(tmp, "missing.yaml"), path.join(ws, "flows", "a.flow.yaml"));
    await expect(resolveWorkspacePathReal(ws, "flows", "a.flow.yaml")).rejects.toThrow(
      WorkspacePathEscapeError,
    );
    await expect(readFileInside(ws, "flows", "a.flow.yaml")).resolves.toBeNull();
    await expect(listFlowNamesInside(ws)).resolves.toEqual([]);
  });

  it("rejects a path below a symlinked directory outside that does not exist yet", async () => {
    const ws = path.join(tmp, "ws4");
    await fs.mkdir(ws);
    await fs.symlink(path.join("..", "later"), path.join(ws, "docs"));
    await expect(resolveWorkspacePathReal(ws, "docs", "f", "annotations.json")).rejects.toThrow(
      WorkspacePathEscapeError,
    );
  });

  it("follows each link of a target in turn, so `..` counts from where the link leads", async () => {
    const ws = path.join(tmp, "ws5");
    await fs.mkdir(path.join(tmp, "elsewhere", "deep"), { recursive: true });
    await fs.mkdir(ws);
    await fs.symlink(path.join(tmp, "elsewhere", "deep"), path.join(ws, "hop"));
    // Read as text this is `ws5/file`; through the link it is `elsewhere/file`.
    await fs.symlink("hop/../file", path.join(ws, "a"));
    await expect(resolveWorkspacePathReal(ws, "a")).rejects.toThrow(WorkspacePathEscapeError);
  });

  it("rejects a symlink that loops", async () => {
    const ws = path.join(tmp, "ws6");
    await fs.mkdir(ws);
    await fs.symlink("b", path.join(ws, "a"));
    await fs.symlink("a", path.join(ws, "b"));
    await expect(resolveWorkspacePathReal(ws, "a")).rejects.toThrow(WorkspacePathEscapeError);
  });

  it("allows a symlink to a file inside the workspace that does not exist yet", async () => {
    const ws = path.join(tmp, "ws7");
    await fs.mkdir(path.join(ws, "flows"), { recursive: true });
    await fs.symlink("later.yaml", path.join(ws, "flows", "a.flow.yaml"));
    await expect(resolveWorkspacePathReal(ws, "flows", "a.flow.yaml")).resolves.toBe(
      path.join(ws, "flows", "a.flow.yaml"),
    );
  });

  it("rejects lexical `..` traversal like the sync variant", async () => {
    await expect(resolveWorkspacePathReal(tmp, "..", "outside.txt")).rejects.toThrow(
      WorkspacePathEscapeError,
    );
  });
});
