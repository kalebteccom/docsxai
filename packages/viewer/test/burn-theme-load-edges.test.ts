// Workspace theme loading edges: tokens files that cannot be used, `from` values, config files
// that are not objects, and theme fonts that are short, in another format, truncated or missing.

import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderBurn } from "../src/burn.js";
import { DEFAULT_BURN_THEME } from "../src/burn-theme.js";
import { loadBurnTheme, loadThemeFont } from "../src/burn-theme-load.js";
import { solidPng } from "./helpers/png.js";

const FONT = await fs.readFile(new URL("../assets/fonts/inter-regular.ttf", import.meta.url));

let ws: string;
beforeEach(async () => {
  ws = await fs.mkdtemp(path.join(os.tmpdir(), "burn-theme-edges-"));
});
afterEach(async () => {
  await fs.rm(ws, { recursive: true, force: true });
});

const writeRaw = (rel: string, data: string | Buffer) =>
  fs
    .mkdir(path.dirname(path.join(ws, rel)), { recursive: true })
    .then(() => fs.writeFile(path.join(ws, rel), data));
const writeConfig = (config: unknown) => writeRaw(".docsxai.json", JSON.stringify(config));
const messageOf = async (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: Error) => e.message,
  );
const fontMessage = async (data: string | Buffer): Promise<string> => {
  await writeRaw("fonts/brand.ttf", data);
  await writeConfig({ burn: { theme: { font: "fonts/brand.ttf" } } });
  return messageOf(loadBurnTheme(ws));
};

describe("a tokens file that cannot be used", () => {
  const fromTokens = () => writeConfig({ burn: { theme: { from: "tokens.json" } } });

  it("says so for a document that is a list", async () => {
    await writeRaw("tokens.json", "[]");
    await fromTokens();
    expect(await messageOf(loadBurnTheme(ws))).toBe(
      ".docsxai.json burn.theme: from: tokens.json is not usable: must be a JSON object of tokens",
    );
  });

  it("says so for an empty file", async () => {
    await writeRaw("tokens.json", "");
    await fromTokens();
    expect(await messageOf(loadBurnTheme(ws))).toContain("from: tokens.json is not usable");
  });

  it("reports a directory in its place as unreadable", async () => {
    await fs.mkdir(path.join(ws, "tokens.json"));
    await fromTokens();
    expect(await messageOf(loadBurnTheme(ws))).toContain(
      "from: tokens.json does not exist or cannot be read",
    );
  });

  it("refuses a symlinked tokens file", async () => {
    await writeRaw("real.json", JSON.stringify({ accent: "#2563eb" }));
    await fs.symlink(path.join(ws, "real.json"), path.join(ws, "tokens.json"));
    await fromTokens();
    expect(await messageOf(loadBurnTheme(ws))).toContain("is a symlink");
  });

  it("refuses a tokens file behind a symlinked directory leaving the workspace", async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "burn-theme-outside-"));
    try {
      await fs.writeFile(path.join(outside, "tokens.json"), JSON.stringify({ accent: "#2563eb" }));
      await fs.symlink(outside, path.join(ws, "linked"), "dir");
      await writeConfig({ burn: { theme: { from: "linked/tokens.json" } } });
      expect(await messageOf(loadBurnTheme(ws))).toContain("is outside the workspace");
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it("refuses a symlinked .docsxai.json", async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "burn-theme-cfg-"));
    try {
      const target = path.join(outside, "cfg.json");
      await fs.writeFile(target, JSON.stringify({ burn: { theme: {} } }));
      await fs.symlink(target, path.join(ws, ".docsxai.json"));
      expect(await messageOf(loadBurnTheme(ws))).toContain("is a symlink");
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it.each([
    ["/etc/tokens.json", '"/etc/tokens.json" must be a path inside the workspace'],
    ["tokens.txt", '"tokens.txt" is not a .json file'],
    ["", "must be the path of a tokens file"],
    [5, "must be the path of a tokens file"],
    ["a/../../x.json", '"a/../../x.json" is outside the workspace'],
  ])("refuses from: %j", async (from, message) => {
    await writeConfig({ burn: { theme: { from } } });
    expect(await messageOf(loadBurnTheme(ws))).toContain(`from: ${message}`);
  });
});

describe("a config file that is not shaped like one", () => {
  it.each([["null"], ["[]"], ["5"]])("has no theme when it is %s", async (text) => {
    await writeRaw(".docsxai.json", text);
    expect(await loadBurnTheme(ws)).toBeUndefined();
  });

  it.each([[null], [[]]])("refuses burn: %j", async (burn) => {
    await writeConfig({ burn });
    expect(await messageOf(loadBurnTheme(ws))).toBe(
      ".docsxai.json burn: must be an object holding theme",
    );
  });

  it("refuses a theme of null", async () => {
    await writeConfig({ burn: { theme: null } });
    expect(await messageOf(loadBurnTheme(ws))).toContain("must be an object, for example");
  });

  it("takes an empty theme block as today's look, with no warning", async () => {
    await writeConfig({ burn: { theme: {} } });
    const loaded = await loadBurnTheme(ws);
    expect(loaded?.theme).toEqual(DEFAULT_BURN_THEME);
    expect(loaded?.warnings).toEqual([]);
  });
});

describe("a theme font that cannot be used", () => {
  it("is undefined for a theme without a font file", async () => {
    expect(await loadThemeFont(DEFAULT_BURN_THEME)).toBeUndefined();
  });

  it("is refused when it is shorter than an sfnt header", async () => {
    expect(await fontMessage(Buffer.from([0, 1, 0, 0]))).toContain(
      "is not a TrueType or OpenType font",
    );
  });

  it("is refused as a WOFF file and as a collection", async () => {
    const woff = Buffer.concat([Buffer.from("wOFF"), Buffer.alloc(20)]);
    const collection = Buffer.concat([Buffer.from("ttcf"), Buffer.alloc(20)]);
    expect(await fontMessage(woff)).toContain("is not a TrueType or OpenType font");
    expect(await fontMessage(collection)).toContain("is not a TrueType or OpenType font");
  });

  it("is refused when the header is right and there are no tables", async () => {
    const header = Buffer.alloc(12);
    header.writeUInt32BE(0x00010000, 0);
    expect(await fontMessage(header)).toContain(
      "cannot be measured: font is missing the head table",
    );
    header.write("OTTO", 0, "latin1");
    expect(await fontMessage(header)).toContain("cannot be measured");
  });

  it("is refused when a real font is cut off", async () => {
    expect(await fontMessage(FONT.subarray(0, 100))).toContain("cannot be measured");
  });

  it("stops a burn before any drawing when the file is gone", async () => {
    const theme = { ...DEFAULT_BURN_THEME, fontFile: path.join(ws, "gone.ttf") };
    await expect(
      renderBurn({ screenshotBuffer: solidPng(40, 30), annotations: [], options: { theme } }),
    ).rejects.toThrow(/burn\.theme font .*gone\.ttf does not exist/);
  });

  it("refuses fonts behind a symlinked directory leaving the workspace", async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "burn-theme-font-out-"));
    try {
      await fs.writeFile(path.join(outside, "brand.ttf"), FONT);
      await fs.symlink(outside, path.join(ws, "fonts-link"), "dir");
      await writeConfig({ burn: { theme: { font: "fonts-link/brand.ttf" } } });
      expect(await messageOf(loadBurnTheme(ws))).toContain("is outside the allowed directory");
      await writeConfig({ burn: { theme: { font_fallback: ["fonts-link/brand.ttf"] } } });
      expect(await messageOf(loadBurnTheme(ws))).toContain("is outside the allowed directory");
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
});
