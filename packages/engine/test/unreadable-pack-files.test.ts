// A pack file or directory that is there but cannot be read stops `push`, `export` and
// `style --check` with the path, so none of them reports a result that silently lacks it.

import { createBackendStub } from "@docsxai/backend";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { readDocPack } from "../src/doc-pack-io.js";

const TOKEN = "unreadable-pack-token";
// Permission bits do not stop root, and Windows has none.
const modesIgnored = process.platform === "win32" || process.getuid?.() === 0;

let stub: ReturnType<typeof createBackendStub>;
let base = "";
let tmp = "";
let ws = "";
let out = "";
let err = "";

beforeAll(async () => {
  stub = createBackendStub({ token: TOKEN });
  base = await stub.listen(0);
  process.env.DOCSX_TOKEN = TOKEN;
});
afterAll(async () => {
  await stub.close();
  delete process.env.DOCSX_TOKEN;
});
beforeEach(async () => {
  out = "";
  err = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err += String(chunk);
    return true;
  });
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "docsxai-unreadable-"));
  ws = path.join(tmp, "ws");
  await fs.mkdir(path.join(ws, "flows"), { recursive: true });
  await fs.mkdir(path.join(ws, "docs", "f", "screenshots"), { recursive: true });
  await fs.writeFile(
    path.join(ws, ".docsxai.json"),
    JSON.stringify({ schema: "docsxai/workspace@1", backend_url: base }),
  );
  await fs.writeFile(
    path.join(ws, "flows", "f.flow.yaml"),
    "name: f\nsteps:\n  - id: s\n    action: navigate\n    value: /\n",
  );
  await fs.writeFile(path.join(ws, "docs", "f", "annotations.json"), "{}");
  await fs.writeFile(path.join(ws, "docs", "f", "screenshots", "s.png"), "PNG");
  await fs.writeFile(path.join(ws, "docs", "f", "s.md"), "Open the page.\n");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(tmp, { recursive: true, force: true });
});

async function withMode(target: string, run: () => Promise<void>): Promise<void> {
  const { mode } = await fs.stat(target);
  await fs.chmod(target, 0o000);
  try {
    await run();
  } finally {
    await fs.chmod(target, mode);
  }
}

describe("readDocPack", () => {
  it.each([
    ["flows", "g.flow.yaml"],
    ["docs", "f", "screenshots", "t.png"],
    ["docs", "style.yaml"],
    ["docs", "locators.yaml"],
  ])("rejects a directory where a pack file belongs: %s/%s", async (...segments) => {
    const target = path.join(ws, ...segments);
    await fs.mkdir(target);
    await expect(readDocPack(ws)).rejects.toThrow(`${target} is a directory, not a file`);
  });

  it
    .skipIf(modesIgnored)
    .each([
      ["flows"],
      ["flows", "f.flow.yaml"],
      ["docs"],
      ["docs", "f"],
      ["docs", "f", "annotations.json"],
      ["docs", "f", "screenshots"],
      ["docs", "f", "screenshots", "s.png"],
    ])("rejects an entry the user may not read: %s/%s/%s/%s", async (...segments) => {
    await withMode(path.join(ws, ...segments.filter(Boolean)), async () => {
      await expect(readDocPack(ws)).rejects.toThrow(/EACCES/);
    });
  });

  it("still takes missing directories and files as an empty pack", async () => {
    await fs.rm(path.join(ws, "flows"), { recursive: true });
    await fs.rm(path.join(ws, "docs"), { recursive: true });
    expect(await readDocPack(ws)).toEqual({
      flows: null,
      annotations: null,
      screenshots: null,
      style: null,
      locators: null,
    });
  });
});

describe("the commands", () => {
  it("push names the entry and creates nothing on the backend", async () => {
    await fs.mkdir(path.join(ws, "docs", "f", "screenshots", "t.png"));
    expect(await main(["push", ws])).toBe(1);
    expect(err).toContain(path.join("screenshots", "t.png"));
    expect(out).not.toContain("finalized");
    const cfg = JSON.parse(await fs.readFile(path.join(ws, ".docsxai.json"), "utf8")) as object;
    expect(cfg).not.toHaveProperty("backend_workspace_id");
  });

  it.each([
    ["export adf", ["export", "adf"], ["flows", "g.flow.yaml"], []],
    ["export playwright", ["export", "playwright"], ["flows", "g.flow.yaml"], []],
    ["style --check", ["style"], ["docs", "f", "t.md"], ["--check"]],
    ["style", ["style"], ["docs", "style.yaml"], []],
  ])("%s names a directory where a file belongs", async (_label, command, segments, flags) => {
    const target = path.join(ws, ...segments);
    await fs.mkdir(target);
    expect(await main([...command, ws, ...flags])).toBe(1);
    expect(err).toContain(`${target} is a directory, not a file`);
    expect(err).toContain("next: ");
    expect(err).not.toContain("unexpected error");
  });

  it.skipIf(modesIgnored)("push ignores halts/ it may not read", async () => {
    const halts = path.join(ws, "docs", "f", "halts");
    await fs.mkdir(halts);
    await withMode(halts, async () => {
      expect(Object.keys((await readDocPack(ws)).screenshots?.files ?? {})).toEqual([
        "f/screenshots/s.png",
      ]);
    });
  });

  it.skipIf(modesIgnored)("leaves out a link into a directory it may not search", async () => {
    const closed = path.join(tmp, "closed");
    await fs.mkdir(closed);
    await fs.writeFile(path.join(closed, "g.flow.yaml"), "name: g\n");
    await fs.symlink(path.join(closed, "g.flow.yaml"), path.join(ws, "flows", "g.flow.yaml"));
    await withMode(closed, async () => {
      expect(Object.keys((await readDocPack(ws)).flows?.files ?? {})).toEqual(["f.flow.yaml"]);
      expect(await main(["export", "playwright", ws])).toBe(0);
    });
  });

  it.skipIf(modesIgnored)("zip names a directory it may not search", async () => {
    const auth = path.join(ws, "auth");
    await fs.mkdir(auth);
    await fs.writeFile(path.join(auth, "strategy.yaml"), "x\n");
    await withMode(auth, async () => {
      expect(await main(["zip", ws, "--out", path.join(tmp, "out.zip")])).toBe(1);
    });
    expect(err).toContain("EACCES");
  });

  it.skipIf(modesIgnored).each([
    ["export", "adf"],
    ["export", "playwright"],
  ])("%s %s names a flow file it may not read", async (...command) => {
    const flow = path.join(ws, "flows", "f.flow.yaml");
    await withMode(flow, async () => {
      expect(await main([...command, ws])).toBe(1);
    });
    expect(err).toContain(`cannot access ${flow} (EACCES`);
    expect(err).not.toContain("unexpected error");
  });

  it.skipIf(modesIgnored)("style --check names a write-up it may not read", async () => {
    const writeUp = path.join(ws, "docs", "f", "s.md");
    await withMode(writeUp, async () => {
      expect(await main(["style", ws, "--check"])).toBe(1);
    });
    expect(err).toContain(`cannot access ${writeUp} (EACCES`);
    expect(out).not.toContain("no jargon leaks");
  });
});
