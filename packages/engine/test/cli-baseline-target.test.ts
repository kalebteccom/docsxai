// Where `baseline --out` may write: not over the workspace's own pack, and over an existing flows/ or
// docs/ only when they come from an earlier baseline.

import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";

const MARKER = ".docsxai-baseline.json";
let tmp = "";
let ws = "";
let err = "";

async function put(root: string, rel: string, text = "x"): Promise<void> {
  const file = path.join(root, ...rel.split("/"));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}
const read = (root: string, rel: string) => fs.readFile(path.join(root, ...rel.split("/")), "utf8");

beforeEach(async () => {
  err = "";
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "docsxai-baseline-target-"));
  ws = path.join(tmp, "ws");
  await put(ws, "flows/f.flow.yaml", "name: f\n");
  await put(ws, "docs/f/annotations.json", "{}");
  await put(ws, "docs/f/open.md", "Open.\n");
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err += String(chunk);
    return true;
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(tmp, { recursive: true, force: true });
});

const baseline = (out: string) => main(["baseline", ws, "--out", out]);

describe("baseline --out and the workspace's own files", () => {
  it.each([
    ["inside flows/", "ws/flows"],
    ["below docs/", "ws/docs/snap"],
    ["a directory above the workspace", "."],
  ])("refuses %s", async (_label, rel) => {
    expect(await baseline(path.join(tmp, rel))).toBe(2);
    expect(err).toContain("--out cannot be the workspace itself");
    expect(await read(ws, "flows/f.flow.yaml")).toBe("name: f\n");
    expect((await fs.readdir(path.join(ws, "docs"))).sort()).toEqual(["f"]);
  });

  it("refuses the workspace reached through a symlink", async () => {
    const link = path.join(tmp, "link");
    await fs.symlink(ws, link);
    expect(await baseline(link)).toBe(2);
    expect(await read(ws, "docs/f/open.md")).toBe("Open.\n");
    await expect(fs.access(path.join(ws, MARKER))).rejects.toThrow();
  });
});

describe("baseline --out over an existing directory", () => {
  it("writes the marker and replaces its own snapshot, whatever was added since", async () => {
    const out = path.join(tmp, "snap");
    expect(await baseline(out)).toBe(0);
    expect(JSON.parse(await read(out, MARKER))).toEqual({ schema: "docsxai/baseline@1" });
    await put(out, "docs/notes.txt");
    expect(await baseline(out)).toBe(0);
    await expect(read(out, "docs/notes.txt")).rejects.toThrow();
  });

  it.each([
    ["a docs/ with other files", "docs/guide.md"],
    ["a docs/ whose directories are not flow outputs", "docs/guides/intro.md"],
    ["a flows/ with other files", "flows/build.yaml"],
  ])("refuses %s and changes nothing", async (_label, rel) => {
    const out = path.join(tmp, "project");
    await put(out, rel, "mine");
    expect(await baseline(out)).toBe(1);
    expect(err).toContain(`${out} has a flows/ or docs/ that is not from docsxai baseline`);
    expect(err).toContain("an empty or another directory");
    expect(await read(out, rel)).toBe("mine");
    await expect(fs.access(path.join(out, MARKER))).rejects.toThrow();
  });

  it("refuses another workspace", async () => {
    const other = path.join(tmp, "other");
    await put(other, ".docsxai.json", "{}");
    await put(other, "flows/g.flow.yaml", "name: g\n");
    expect(await baseline(other)).toBe(1);
    expect(await read(other, "flows/g.flow.yaml")).toBe("name: g\n");
  });

  it("replaces a snapshot without a marker when it holds only what a baseline writes", async () => {
    const out = path.join(tmp, "older");
    await put(out, "flows/old.flow.yaml");
    await put(out, "docs/locators.yaml");
    await put(out, "docs/old/annotations.json", "{}");
    await put(out, "docs/old/open.md");
    await put(out, "docs/old/screenshots/open.png");
    expect(await baseline(out)).toBe(0);
    expect(await fs.readdir(path.join(out, "flows"))).toEqual(["f.flow.yaml"]);
    expect(await fs.readdir(path.join(out, "docs"))).toEqual(["f"]);
    await fs.access(path.join(out, MARKER));
  });

  it.each([
    ["prose", "docs/old/open.md"],
    ["screenshots", "docs/old/screenshots/open.png"],
  ])("accepts a flow with only %s when its flow file is in the snapshot", async (_label, rel) => {
    const out = path.join(tmp, "older");
    await put(out, "flows/old.flow.yaml");
    await put(out, rel);
    expect(await baseline(out)).toBe(0);
    await expect(read(out, rel)).rejects.toThrow();
  });

  it("refuses prose next to a flow file of another name, or with other files beside it", async () => {
    const out = path.join(tmp, "older");
    await put(out, "flows/old.flow.yaml");
    await put(out, "docs/guides/intro.md", "mine");
    expect(await baseline(out)).toBe(1);
    expect(await read(out, "docs/guides/intro.md")).toBe("mine");
    await fs.rename(path.join(out, "docs", "guides"), path.join(out, "docs", "old"));
    await put(out, "docs/old/logo.svg");
    expect(await baseline(out)).toBe(1);
    expect(await read(out, "docs/old/intro.md")).toBe("mine");
  });

  it("writes next to unrelated files in a directory without flows/ or docs/", async () => {
    const out = path.join(tmp, "mixed");
    await put(out, "README.md", "mine");
    expect(await baseline(out)).toBe(0);
    expect(await read(out, "README.md")).toBe("mine");
  });

  it("replaces the workspace's own .baseline/ without asking what is in it", async () => {
    await put(ws, ".baseline/docs/notes.txt");
    expect(await main(["baseline", ws])).toBe(0);
    await expect(read(ws, ".baseline/docs/notes.txt")).rejects.toThrow();
  });
});
