// Starlight site emitter suite: golden emit tree for a two-flow fixture, MDX content
// correctness (headings, verbatim prose, image refs, captions numbered to the burned badge
// indexes), config generation from the style artifact's `visual` keys + explicit overrides,
// burned-image preference with clean-screenshot fallback, extends-graph sidebar ordering,
// byte-identical determinism, the no-external-URL self-containment check, and the `site` CLI
// argument paths. The real `astro build` E2E is gated behind DOCSX_STARLIGHT_BUILD=1 so the
// default run stays fast.

import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ASTRO_VERSION,
  STARLIGHT_VERSION,
  buildStarlightSite,
  deriveFlowOrder,
  emitStarlightSite,
  normalizeAccent,
  resolveAstroBin,
} from "../src/starlight.js";
import { runViewerCli } from "../src/index.js";
import { encodePng } from "./helpers/png.js";

function solidPng(r: number, g: number, b: number): Buffer {
  const w = 8;
  const h = 6;
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = 255;
  }
  return encodePng(rgba, w, h);
}

const CLEAN_PNG = solidPng(40, 80, 200);
const BURNED_PNG = solidPng(200, 60, 40);

interface StepSpec {
  id: string;
  annotations?: Array<{ copy: string; index?: number }>;
  md?: string;
  /** Write `screenshots/<id>.png`. Default true. */
  screenshot?: boolean;
  /** Also write `burned/<id>.png`. Default false. */
  burned?: boolean;
}

interface FlowSpec {
  name: string;
  extendsFlow?: string;
  steps: StepSpec[];
  /** Skip the `flows/<name>.flow.yaml` file (flow exists only under docs/). */
  noFlowFile?: boolean;
}

interface WorkspaceSpec {
  flows: FlowSpec[];
  /** Becomes `docs/style.json`'s `visual` object. */
  visual?: Record<string, unknown>;
  /** Extra files to create (relative path → bytes). */
  extraFiles?: Record<string, Buffer>;
}

const tempDirs: string[] = [];
afterAll(async () => {
  for (const d of tempDirs) await fs.rm(d, { recursive: true, force: true });
});

async function makeWorkspace(spec: WorkspaceSpec): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "docsxai-starlight-test-"));
  tempDirs.push(dir);
  await fs.mkdir(path.join(dir, "docs"), { recursive: true });
  for (const flow of spec.flows) {
    const flowDir = path.join(dir, "docs", flow.name);
    await fs.mkdir(path.join(flowDir, "screenshots"), { recursive: true });
    const annotations = flow.steps.flatMap((step) =>
      (step.annotations ?? []).map((a) => ({
        step: step.id,
        selector: "#target",
        bounding_box: { x: 1, y: 1, width: 3, height: 2 },
        copy: a.copy,
        ...(a.index !== undefined ? { index: a.index } : {}),
      })),
    );
    await fs.writeFile(
      path.join(flowDir, "annotations.json"),
      JSON.stringify({ schema: "docsxai/annotations@1", flow: flow.name, annotations }, null, 2),
      "utf8",
    );
    for (const step of flow.steps) {
      if (step.screenshot !== false) {
        await fs.writeFile(path.join(flowDir, "screenshots", `${step.id}.png`), CLEAN_PNG);
      }
      if (step.burned) {
        await fs.mkdir(path.join(flowDir, "burned"), { recursive: true });
        await fs.writeFile(path.join(flowDir, "burned", `${step.id}.png`), BURNED_PNG);
      }
      if (step.md !== undefined) {
        await fs.writeFile(path.join(flowDir, `${step.id}.md`), step.md, "utf8");
      }
    }
    if (!flow.noFlowFile) {
      await fs.mkdir(path.join(dir, "flows"), { recursive: true });
      const ext = flow.extendsFlow !== undefined ? `extends: ${flow.extendsFlow}\n` : "";
      await fs.writeFile(
        path.join(dir, "flows", `${flow.name}.flow.yaml`),
        `name: ${flow.name}\n${ext}steps: []\n`,
        "utf8",
      );
    }
  }
  if (spec.visual !== undefined) {
    await fs.mkdir(path.join(dir, "docs"), { recursive: true });
    await fs.writeFile(
      path.join(dir, "docs", "style.json"),
      JSON.stringify({ schema: "docsxai/style@1", visual: spec.visual }, null, 2),
      "utf8",
    );
  }
  for (const [rel, bytes] of Object.entries(spec.extraFiles ?? {})) {
    const p = path.join(dir, rel);
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, bytes);
  }
  return dir;
}

/** The reference fixture: `checkout` extends `login`, mixed burned/clean/missing images. */
function goldenSpec(): WorkspaceSpec {
  return {
    flows: [
      {
        name: "login",
        steps: [
          {
            id: "step-1",
            annotations: [{ copy: "Enter your email" }],
            burned: true,
          },
          {
            id: "step-2",
            annotations: [
              { copy: "Open the menu", index: 1 },
              { copy: "Pick a workspace", index: 2 },
            ],
            md: "Click **Submit** to continue.\n",
          },
        ],
      },
      {
        name: "checkout",
        extendsFlow: "login",
        steps: [{ id: "pay-1", annotations: [{ copy: "Confirm the total" }], burned: true }],
      },
    ],
    visual: { brand_color: "#2563EB", logo: "assets/logo.png" },
    extraFiles: { "assets/logo.png": CLEAN_PNG },
  };
}

async function outDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "docsxai-starlight-out-"));
  tempDirs.push(dir);
  return dir;
}

const read = (root: string, rel: string) => fs.readFile(path.join(root, rel), "utf8");

describe("normalizeAccent", () => {
  it.each([
    ["#2563eb", "#2563eb"],
    ["2563EB", "#2563eb"],
    ["#abc", "#aabbcc"],
    ["F0a", "#ff00aa"],
  ])("normalizes %s to %s (lowercase, # added, shorthand expanded)", (input, expected) => {
    expect(normalizeAccent(input)).toBe(expected);
  });

  it("throws on anything that is not a 3- or 6-digit hex color", () => {
    expect(() => normalizeAccent("#12345")).toThrow(/invalid accent color/);
    expect(() => normalizeAccent("bluish")).toThrow(/invalid accent color/);
    expect(() => normalizeAccent("")).toThrow(/invalid accent color/);
  });
});

describe("deriveFlowOrder", () => {
  it("orders roots alphabetically with extends-children DFS'd under their parent", async () => {
    const ws = await makeWorkspace({
      flows: [
        { name: "signup", steps: [] },
        { name: "checkout", extendsFlow: "signup", steps: [] },
        { name: "admin", steps: [] },
      ],
    });
    const order = await deriveFlowOrder(ws, ["admin", "checkout", "signup"]);
    expect(order).toEqual(["admin", "signup", "checkout"]);
  });

  it("falls back to alphabetical when the workspace has no flows/ directory", async () => {
    const ws = await makeWorkspace({
      flows: [
        { name: "b-flow", steps: [], noFlowFile: true },
        { name: "a-flow", steps: [], noFlowFile: true },
      ],
    });
    const order = await deriveFlowOrder(ws, ["b-flow", "a-flow"]);
    expect(order).toEqual(["a-flow", "b-flow"]);
  });

  it("appends flows absent from flows/ alphabetically after the graph", async () => {
    const ws = await makeWorkspace({
      flows: [
        { name: "zeta", steps: [] },
        { name: "orphan-b", steps: [], noFlowFile: true },
        { name: "orphan-a", steps: [], noFlowFile: true },
      ],
    });
    const order = await deriveFlowOrder(ws, ["orphan-b", "zeta", "orphan-a"]);
    expect(order).toEqual(["zeta", "orphan-a", "orphan-b"]);
  });

  it("never loses flows to an extends cycle, every flow appears exactly once", async () => {
    const ws = await makeWorkspace({
      flows: [
        { name: "ping", extendsFlow: "pong", steps: [] },
        { name: "pong", extendsFlow: "ping", steps: [] },
      ],
    });
    const order = await deriveFlowOrder(ws, ["pong", "ping"]);
    expect([...order].sort()).toEqual(["ping", "pong"]);
    expect(order).toHaveLength(2);
  });
});

describe("emitStarlightSite, file tree golden", () => {
  it("emits exactly the golden file list for the two-flow fixture", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const out = await outDir();
    const r = await emitStarlightSite({ workspaceDir: ws, outDir: out });
    expect(r.files).toEqual([
      ".gitignore",
      "astro.config.mjs",
      "package.json",
      "public/favicon.svg",
      "src/assets/flows/checkout/pay-1.png",
      "src/assets/flows/login/step-1.png",
      "src/assets/flows/login/step-2.png",
      "src/assets/logo.png",
      "src/components/AnnotatedShot.astro",
      "src/components/CopyId.astro",
      "src/components/ShotLightbox.astro",
      "src/content.config.ts",
      "src/content/docs/flows/checkout.mdx",
      "src/content/docs/flows/login.mdx",
      "src/content/docs/index.mdx",
      "src/styles/scrollbars.css",
      "src/styles/theme.css",
      "tsconfig.json",
    ]);
  });

  it("writes every listed file to disk", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const out = await outDir();
    const r = await emitStarlightSite({ workspaceDir: ws, outDir: out });
    for (const rel of r.files) await fs.access(path.join(out, rel));
  });

  it("reports flows in sidebar order plus the normalized accent and logo", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const out = await outDir();
    const r = await emitStarlightSite({ workspaceDir: ws, outDir: out });
    expect(r.flows).toEqual(["login", "checkout"]);
    expect(r.title).toBe("Documentation");
    expect(r.accent).toBe("#2563eb");
    expect(r.logo).toBe("src/assets/logo.png");
    expect(r.warnings).toEqual([]);
  });
});

describe("emitStarlightSite, MDX content", () => {
  it("renders an H2 per step in annotation order with the step prose verbatim", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const out = await outDir();
    await emitStarlightSite({ workspaceDir: ws, outDir: out });
    const mdx = await read(out, "src/content/docs/flows/login.mdx");
    const h2s = [...mdx.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
    expect(h2s).toEqual(["step-1", "step-2"]);
    expect(mdx).toContain("Click **Submit** to continue.");
  });

  it("imports each step image and passes burned + items into <AnnotatedShot>", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const out = await outDir();
    await emitStarlightSite({ workspaceDir: ws, outDir: out });
    const mdx = await read(out, "src/content/docs/flows/login.mdx");
    expect(mdx).toContain('import AnnotatedShot from "../../../components/AnnotatedShot.astro";');
    expect(mdx).toContain('import shot0 from "../../../assets/flows/login/step-1.png";');
    expect(mdx).toContain('import shot1 from "../../../assets/flows/login/step-2.png";');
    expect(mdx).toContain(
      '<AnnotatedShot src={shot0} alt="step-1" burned={true} items={[{"n":1,"copy":"Enter your email"}]} />',
    );
    expect(mdx).toContain(
      '<AnnotatedShot src={shot1} alt="step-2" burned={false} items={[{"n":1,"copy":"Open the menu"},{"n":2,"copy":"Pick a workspace"}]} />',
    );
  });

  it("numbers caption items by the annotation's burned badge index, not list position", async () => {
    const ws = await makeWorkspace({
      flows: [
        {
          name: "reversed",
          steps: [
            {
              id: "step-1",
              annotations: [
                { copy: "Second badge first in the file", index: 2 },
                { copy: "First badge second in the file", index: 1 },
              ],
            },
          ],
        },
      ],
    });
    const out = await outDir();
    await emitStarlightSite({ workspaceDir: ws, outDir: out });
    const mdx = await read(out, "src/content/docs/flows/reversed.mdx");
    expect(mdx).toContain(
      'items={[{"n":2,"copy":"Second badge first in the file"},{"n":1,"copy":"First badge second in the file"}]}',
    );
  });

  it("emits a placeholder and a warning for a step with no screenshot at all", async () => {
    const ws = await makeWorkspace({
      flows: [
        {
          name: "ghost",
          steps: [{ id: "step-1", annotations: [{ copy: "Look here" }], screenshot: false }],
        },
      ],
    });
    const out = await outDir();
    const r = await emitStarlightSite({ workspaceDir: ws, outDir: out });
    expect(r.warnings).toEqual(['flow "ghost" step "step-1": no screenshot']);
    const mdx = await read(out, "src/content/docs/flows/ghost.mdx");
    expect(mdx).toContain(
      '<AnnotatedShot missing alt={"step-1"} flow={"ghost"} items={[{"n":1,"copy":"Look here"}]} />',
    );
    expect(mdx).not.toContain("AnnotatedShot src=");
    expect(mdx).not.toContain("import shot0");
  });

  it("puts a copy button for the flow id above the steps", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const out = await outDir();
    await emitStarlightSite({ workspaceDir: ws, outDir: out });
    const mdx = await read(out, "src/content/docs/flows/login.mdx");
    expect(mdx).toContain('import CopyId from "../../../components/CopyId.astro";');
    expect(mdx).toContain('<CopyId value={"login"} kind="flow id" />');
    expect(mdx.indexOf("<CopyId")).toBeLessThan(mdx.indexOf("## step-1"));
  });
});

// Step prose and names come from the doc pack. MDX runs `import`/`export` lines and `{expr}` when
// Astro builds the site, so none of it may reach an .mdx file as code.
const EXPLOIT_MD = [
  'export const pwned = (await import("node:child_process")).execSync("id");',
  "",
  'import fs from "node:fs";',
  "",
  "Total: {globalThis.process.exit(1)} and <Danger onClick={() => 1} />.",
  "",
].join("\n");

const AUTHOR_MD = [
  "### Before you start",
  "",
  "- Sign in first",
  "- Pick a **workspace**",
  "  1. nested item",
  "",
  "Call `useState({ open: false })` or `{name}` inline.",
  "",
  "```ts",
  "const config = { retries: 3, onError: () => {} };",
  "```",
  "",
  "> Note: braces {like these} are plain text.",
  "",
].join("\n");

describe("emitStarlightSite, step prose and names stay inert", () => {
  const proseSpec = (md: string, id = "step-1"): WorkspaceSpec => ({
    flows: [{ name: "tour", steps: [{ id, annotations: [{ copy: "Here" }], md }] }],
  });

  it("turns MDX import/export lines, expressions and JSX in step prose into plain text", async () => {
    const ws = await makeWorkspace(proseSpec(EXPLOIT_MD));
    const out = await outDir();
    await emitStarlightSite({ workspaceDir: ws, outDir: out });
    const mdx = await read(out, "src/content/docs/flows/tour.mdx");
    expect(mdx).toContain(
      '&#101;xport const pwned = (await import("node:child_process")).execSync("id");',
    );
    expect(mdx).toContain('&#105;mport fs from "node:fs";');
    expect(mdx).toContain(
      "Total: \\{globalThis.process.exit(1)\\} and \\<Danger onClick=\\{() => 1\\} />.",
    );
    expect(mdx).not.toMatch(/^(import|export) (const pwned|fs)/m);
  });

  it("keeps author markdown byte-for-byte, braces in code included", async () => {
    const ws = await makeWorkspace(proseSpec(AUTHOR_MD));
    const out = await outDir();
    await emitStarlightSite({ workspaceDir: ws, outDir: out });
    const mdx = await read(out, "src/content/docs/flows/tour.mdx");
    const expected = AUTHOR_MD.trim().replace("{like these}", "\\{like these\\}");
    expect(mdx).toContain(`## step-1\n\n${expected}\n\n<AnnotatedShot `);
  });

  it("leaves an existing backslash escape alone and escapes the brace after an escaped backslash", async () => {
    const ws = await makeWorkspace(proseSpec("a \\{b} c \\\\{d}"));
    const out = await outDir();
    await emitStarlightSite({ workspaceDir: ws, outDir: out });
    const mdx = await read(out, "src/content/docs/flows/tour.mdx");
    expect(mdx).toContain("a \\{b\\} c \\\\\\{d\\}");
  });

  it("escapes braces in an indented block and in a code span holding a pipe", async () => {
    // MDX has no indented code, and a GFM table cell split on `|` can break a code span.
    const md = "Intro.\n\n    {indented}\n\n| a | `{x|` |\n|---|---|\n";
    const ws = await makeWorkspace(proseSpec(md));
    const out = await outDir();
    await emitStarlightSite({ workspaceDir: ws, outDir: out });
    const mdx = await read(out, "src/content/docs/flows/tour.mdx");
    expect(mdx).toContain("    \\{indented\\}");
    expect(mdx).toContain("| a | `\\{x|` |");
  });

  it("keeps fence info strings and a fence nested in a list as written", async () => {
    const md = "```js {1,3}\nconst a = {};\n```\n\n-\tlist\n\n\t```\n\t{x}\n\t```\n";
    const ws = await makeWorkspace(proseSpec(md));
    const out = await outDir();
    await emitStarlightSite({ workspaceDir: ws, outDir: out });
    const mdx = await read(out, "src/content/docs/flows/tour.mdx");
    expect(mdx).toContain("```js {1,3}\nconst a = {};\n```");
    expect(mdx).toContain("-\tlist\n\n\t```\n\t{x}\n\t```");
  });

  it("neutralises bare-CR import and export lines", async () => {
    const md = 'intro\rimport x from "evil"\rexport const y = 1;\r';
    const ws = await makeWorkspace(proseSpec(md));
    const out = await outDir();
    await emitStarlightSite({ workspaceDir: ws, outDir: out });
    const mdx = await read(out, "src/content/docs/flows/tour.mdx");
    // The page's own component imports sit above the first step heading; the prose follows it.
    const heading = mdx.indexOf("## step-1");
    expect(heading).toBeGreaterThan(-1);
    const prose = mdx.slice(heading);
    expect(prose).not.toMatch(/^\s*(import|export)\s/m);
    expect(prose).toContain('&#105;mport x from "evil"');
    expect(prose).toContain("&#101;xport const y = 1;");
  });

  it("passes a step id with a double quote as an expression, so it cannot add attributes", async () => {
    const id = 'pay" burned={globalThis.process.exit(1)} x="';
    const ws = await makeWorkspace(proseSpec("Text.", id));
    const out = await outDir();
    await emitStarlightSite({ workspaceDir: ws, outDir: out });
    const mdx = await read(out, "src/content/docs/flows/tour.mdx");
    expect(mdx).toContain(`alt={${JSON.stringify(id)}}`);
    expect(mdx).not.toContain('alt="');
  });

  it("skips a step id that would read outside the pack, with a warning", async () => {
    const ws = await makeWorkspace({
      flows: [{ name: "tour", steps: [{ id: "ok", annotations: [{ copy: "Here" }] }] }],
      extraFiles: {
        "docs/secret.md": Buffer.from("TOP-SECRET-PROSE"),
        "docs/secret.png": CLEAN_PNG,
      },
    });
    const annPath = path.join(ws, "docs", "tour", "annotations.json");
    const ann = JSON.parse(await fs.readFile(annPath, "utf8")) as {
      annotations: Array<Record<string, unknown>>;
    };
    ann.annotations.push({ ...ann.annotations[0], step: "../secret", copy: "Leak" });
    await fs.writeFile(annPath, JSON.stringify(ann), "utf8");
    const out = await outDir();
    const r = await emitStarlightSite({ workspaceDir: ws, outDir: out });
    expect(r.warnings.some((w) => w.includes('step "../secret" skipped'))).toBe(true);
    expect(r.files.some((f) => f.includes("secret"))).toBe(false);
    const mdx = await read(out, "src/content/docs/flows/tour.mdx");
    expect(mdx).not.toContain("secret");
    expect(mdx).toContain("## ok");
  });

  it("passes a flow name with a quote to the landing page cards as an expression", async () => {
    const flow = 'a" description={globalThis.process.exit(1)} x="';
    const ws = await makeWorkspace({
      flows: [{ name: flow, noFlowFile: true, steps: [{ id: "s", annotations: [{ copy: "c" }] }] }],
    });
    const out = await outDir();
    await emitStarlightSite({ workspaceDir: ws, outDir: out });
    const index = await read(out, "src/content/docs/index.mdx");
    expect(index).toContain(`<LinkCard title={${JSON.stringify(flow)}} `);
    expect(index).not.toMatch(/title="a"/);
  });

  it("skips a flow whose name holds a bidi control, with a warning", async () => {
    const ws = await makeWorkspace({
      flows: [
        { name: "tour\u202e", steps: [{ id: "s", annotations: [{ copy: "c" }] }] },
        { name: "plain", steps: [{ id: "s", annotations: [{ copy: "c" }] }] },
      ],
    });
    const out = await outDir();
    const r = await emitStarlightSite({ workspaceDir: ws, outDir: out });
    expect(r.flows).toEqual(["plain"]);
    expect(r.warnings.some((w) => w.includes('flow "tour\\u202e" skipped'))).toBe(true);
  });
});

describe("emitStarlightSite micro-states", () => {
  it("CopyId holds three stacked labels, names the button and has a polite status span", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const out = await outDir();
    await emitStarlightSite({ workspaceDir: ws, outDir: out });
    const copy = await read(out, "src/components/CopyId.astro");
    expect(copy).toContain("const COPIED_MS = 1500;");
    for (const label of ["Copy", "Copied", "Press Ctrl+C"])
      expect(copy).toContain(`>${label}</span>`);
    expect(copy).toContain("grid-area: 1 / 1;");
    expect(copy).toContain("visibility: hidden;");
    expect(copy).toContain('role="status" aria-live="polite"');
    expect(copy).toContain("min-height: 44px;");
    expect(copy).toContain(":focus-visible");
    // the ring follows the text colour, so a custom accent cannot drop it under 3:1
    expect(copy).toMatch(/:focus-visible \{\s*outline: 3px solid var\(--sl-color-white\);/);
    expect(copy).toContain("navigator.clipboard");
    expect(copy).not.toMatch(/transition|animation/);
    // theme variables only: no hard-coded colours
    expect(copy).not.toMatch(/#[0-9a-fA-F]{3,6}\b/);
  });

  it("AnnotatedShot reserves the image box, offers Retry, and explains a missing image", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const out = await outDir();
    await emitStarlightSite({ workspaceDir: ws, outDir: out });
    const shot = await read(out, "src/components/AnnotatedShot.astro");
    expect(shot).toContain("width={width}");
    expect(shot).toContain("height={height}");
    expect(shot).toContain(
      "Could not load screenshot for step {alt}. Check your connection, then press Retry.",
    );
    expect(shot).toContain('class="annotated-shot-retry"');
    expect(shot).toContain('role="alert" hidden');
    expect(shot).toContain("file not found when this site was built");
    expect(shot).toContain("--start-from");
    expect(shot).toContain("min-height: 160px;");
    expect(shot).toContain('<CopyId value={alt} kind="step id" />');
    expect(shot).toContain("alt={`Screenshot of step ${alt}`}");
    expect(shot).toMatch(/:focus-visible \{\s*outline: 3px solid var\(--sl-color-white\);/);
    expect(shot).not.toMatch(/transition|animation/);
    expect(shot).not.toMatch(/#[0-9a-fA-F]{3,6}\b/);
  });

  it("CopyId and AnnotatedShot keep their box across states and run one action at a time", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const out = await outDir();
    await emitStarlightSite({ workspaceDir: ws, outDir: out });
    const copy = await read(out, "src/components/CopyId.astro");
    expect(copy).toContain('if (!btn || btn.getAttribute("aria-busy") === "true") return;');
    expect(copy).toContain('btn.setAttribute("aria-busy", "true");');
    expect(copy.match(/btn\.removeAttribute\("aria-busy"\)/g)).toHaveLength(2);
    expect(copy).toContain('.docsx-copy[aria-busy="true"] {\n    cursor: progress;\n  }');
    expect(copy.indexOf("try {")).toBeLessThan(
      copy.indexOf('btn.setAttribute("aria-busy", "true")'),
    );
    const shot = await read(out, "src/components/AnnotatedShot.astro");
    // the error line is an overlay inside the image frame, after the zoom link around the image
    expect(shot).toMatch(
      /<div class="annotated-shot-frame">\s*<a\s[^>]*data-docsx-zoom[^>]*>\s*<img[^>]*\/>[^]*?<\/a>\s*<p class="annotated-shot-error"[^]*?<\/p>\s*<\/div>/,
    );
    expect(shot).toMatch(/\.annotated-shot-frame \{\s*position: relative;/);
    expect(shot).toMatch(/\.annotated-shot-error \{\s*position: absolute;\s*inset: 1px;/);
    expect(shot).toContain(
      "style={width && height ? `aspect-ratio: ${width} / ${height}` : undefined}",
    );
    expect(shot).toMatch(/\.annotated-shot-retry \{[^}]*width: \d+ch;/);
  });

  it("builds the landing page from one LinkCard per flow with step/annotation counts", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const out = await outDir();
    await emitStarlightSite({ workspaceDir: ws, outDir: out });
    const index = await read(out, "src/content/docs/index.mdx");
    expect(index).toContain(
      '<LinkCard title="login" href="/flows/login/" description="2 steps, 3 annotations" />',
    );
    expect(index).toContain(
      '<LinkCard title="checkout" href="/flows/checkout/" description="1 step, 1 annotation" />',
    );
    // login before checkout, card order follows the sidebar order.
    expect(index.indexOf('title="login"')).toBeLessThan(index.indexOf('title="checkout"'));
  });

  it("emits an empty-state landing page when the workspace has no flows", async () => {
    const ws = await makeWorkspace({ flows: [] });
    const out = await outDir();
    const r = await emitStarlightSite({ workspaceDir: ws, outDir: out });
    expect(r.flows).toEqual([]);
    const index = await read(out, "src/content/docs/index.mdx");
    expect(index).toContain("no flows yet");
    expect(r.files.filter((f) => f.startsWith("src/content/docs/flows/"))).toEqual([]);
  });
});

describe("emitStarlightSite, config generation", () => {
  it("defaults: title Documentation, scrollbar CSS only, no logo, no remote anything", async () => {
    const ws = await makeWorkspace({
      flows: [{ name: "solo", steps: [{ id: "step-1", annotations: [{ copy: "Here" }] }] }],
    });
    const out = await outDir();
    const r = await emitStarlightSite({ workspaceDir: ws, outDir: out });
    expect(r.accent).toBeNull();
    expect(r.logo).toBeNull();
    const config = await read(out, "astro.config.mjs");
    expect(config).toContain('title: "Documentation",');
    expect(config).toContain('customCss: ["./src/styles/scrollbars.css"],');
    expect(config).not.toContain("theme.css");
    expect(config).not.toContain("logo:");
    expect(r.files).toContain("src/styles/scrollbars.css");
    expect(r.files).not.toContain("src/styles/theme.css");
  });

  it("derives the accent scale from the style artifact's visual.brand_color", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const out = await outDir();
    const r = await emitStarlightSite({ workspaceDir: ws, outDir: out });
    expect(r.accent).toBe("#2563eb");
    const config = await read(out, "astro.config.mjs");
    expect(config).toContain(
      'customCss: ["./src/styles/scrollbars.css", "./src/styles/theme.css"],',
    );
    const css = await read(out, "src/styles/theme.css");
    expect(css).toContain("--sl-color-accent: #2563eb;");
    expect(css).toContain(':root[data-theme="light"]');
  });

  it("prefers visual.brand_color over accent over primary_color", async () => {
    const ws1 = await makeWorkspace({
      flows: [],
      visual: { brand_color: "#333333", accent: "#111111", primary_color: "#222222" },
    });
    const r1 = await emitStarlightSite({ workspaceDir: ws1, outDir: await outDir() });
    expect(r1.accent).toBe("#333333");

    const ws2 = await makeWorkspace({
      flows: [],
      visual: { accent: "#111111", primary_color: "#222222" },
    });
    const r2 = await emitStarlightSite({ workspaceDir: ws2, outDir: await outDir() });
    expect(r2.accent).toBe("#111111");

    const ws3 = await makeWorkspace({ flows: [], visual: { primary_color: "#222222" } });
    const r3 = await emitStarlightSite({ workspaceDir: ws3, outDir: await outDir() });
    expect(r3.accent).toBe("#222222");
  });

  it("lets config.accent override the style artifact", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const out = await outDir();
    const r = await emitStarlightSite({
      workspaceDir: ws,
      outDir: out,
      config: { accent: "C2185B" },
    });
    expect(r.accent).toBe("#c2185b");
    expect(await read(out, "src/styles/theme.css")).toContain("--sl-color-accent: #c2185b;");
  });

  describe("accent contrast", () => {
    const emitWith = async (accent: string | undefined) => {
      const ws = await makeWorkspace({ flows: [] });
      const out = await outDir();
      const r = await emitStarlightSite({
        workspaceDir: ws,
        outDir: out,
        ...(accent !== undefined ? { config: { accent } } : {}),
      });
      return { r, out };
    };

    it("warns on the light background with both ratios when the accent fails link text and UI", async () => {
      const { r } = await emitWith("#e0b000");
      expect(r.warnings).toEqual([
        "accent #e0b000 on light background is 2.0:1, WCAG AA needs 4.5:1 for link text and 3:1 for the focus ring and buttons",
      ]);
    });

    it("warns for link text only when the light ratio is between 3:1 and 4.5:1", async () => {
      const { r } = await emitWith("#777777");
      expect(r.warnings).toEqual([
        "accent #777777 on light background is 4.4:1, WCAG AA needs 4.5:1 for link text",
      ]);
    });

    it("warns on the dark background when the accent fails UI contrast there", async () => {
      const { r } = await emitWith("#1e3a8a");
      expect(r.warnings).toEqual([
        "accent #1e3a8a on dark background is 1.7:1, WCAG AA needs 3:1 for the focus ring and buttons",
      ]);
    });

    it("is silent for an accent that passes, and for no accent", async () => {
      expect((await emitWith("#2563eb")).r.warnings).toEqual([]);
      expect((await emitWith(undefined)).r.warnings).toEqual([]);
    });

    it("never changes the emitted files or colours", async () => {
      const low = await emitWith("#e0b000");
      const good = await emitWith("#2563eb");
      expect(low.r.files).toEqual(good.r.files);
      const css = await read(low.out, "src/styles/theme.css");
      expect(css).toContain("--sl-color-accent: #e0b000;");
      expect(await read(good.out, "src/styles/theme.css")).toContain("--sl-color-accent: #2563eb;");
    });
  });

  it("warns and skips theme CSS when the style artifact accent is unparsable", async () => {
    const ws = await makeWorkspace({ flows: [], visual: { brand_color: "cornflower" } });
    const out = await outDir();
    const r = await emitStarlightSite({ workspaceDir: ws, outDir: out });
    expect(r.accent).toBeNull();
    expect(r.warnings.some((w) => w.includes("visual accent ignored"))).toBe(true);
    expect(r.files).not.toContain("src/styles/theme.css");
  });

  it("throws on an explicitly configured invalid accent", async () => {
    const ws = await makeWorkspace({ flows: [] });
    await expect(
      emitStarlightSite({ workspaceDir: ws, outDir: await outDir(), config: { accent: "nope" } }),
    ).rejects.toThrow(/invalid accent color/);
  });

  it("copies the logo and wires it into the config; config.logo beats visual.logo", async () => {
    const spec = goldenSpec();
    spec.extraFiles!["assets/alt-logo.svg"] = Buffer.from("<svg/>", "utf8");
    const ws = await makeWorkspace(spec);
    const out = await outDir();
    const r = await emitStarlightSite({
      workspaceDir: ws,
      outDir: out,
      config: { logo: "assets/alt-logo.svg" },
    });
    expect(r.logo).toBe("src/assets/logo.svg");
    expect(await read(out, "astro.config.mjs")).toContain(
      'logo: { src: "./src/assets/logo.svg" },',
    );
    expect(await fs.readFile(path.join(out, "src/assets/logo.svg"), "utf8")).toBe("<svg/>");
  });

  describe("visual.logo stays inside the workspace", () => {
    const outside = async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "docsxai-starlight-outside-"));
      tempDirs.push(dir);
      await fs.writeFile(path.join(dir, "secret.png"), BURNED_PNG);
      return path.join(dir, "secret.png");
    };
    const expectNoLogo = async (ws: string, config: { logo?: string } = {}): Promise<string[]> => {
      const out = await outDir();
      const r = await emitStarlightSite({ workspaceDir: ws, outDir: out, config });
      expect(r.logo).toBeNull();
      expect(r.files.some((f) => f.includes("logo"))).toBe(false);
      expect(await read(out, "astro.config.mjs")).not.toContain("logo:");
      return r.warnings;
    };

    it("refuses an absolute path, naming the field", async () => {
      const secret = await outside();
      const ws = await makeWorkspace({ flows: [], visual: { logo: secret } });
      const warnings = await expectNoLogo(ws);
      expect(warnings).toEqual([
        `style.json visual.logo ${JSON.stringify(secret)} ignored: it must name a file inside the workspace, so the site has no logo`,
      ]);
    });

    it("refuses a .. path that leaves the workspace", async () => {
      const secret = await outside();
      const ws = await makeWorkspace({ flows: [], visual: { logo: "" } });
      const rel = path.relative(ws, secret);
      await fs.writeFile(
        path.join(ws, "docs", "style.json"),
        JSON.stringify({ visual: { logo: rel } }),
      );
      const warnings = await expectNoLogo(ws);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("visual.logo");
      expect(warnings[0]).toContain("inside the workspace");
      // A missing file outside gets the same line, so the warning reveals nothing about it.
      const missing = await makeWorkspace({ flows: [], visual: { logo: "../../nope/x.png" } });
      expect(await expectNoLogo(missing)).toEqual([
        'style.json visual.logo "../../nope/x.png" ignored: it must name a file inside the workspace, so the site has no logo',
      ]);
    });

    it("refuses a symlink inside the workspace that points outside it", async () => {
      const secret = await outside();
      const ws = await makeWorkspace({ flows: [], visual: { logo: "assets/logo.png" } });
      await fs.mkdir(path.join(ws, "assets"), { recursive: true });
      await fs.symlink(secret, path.join(ws, "assets", "logo.png"));
      const warnings = await expectNoLogo(ws);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("visual.logo");
    });

    it("follows a symlink that stays inside the workspace", async () => {
      const ws = await makeWorkspace({
        flows: [],
        visual: { logo: "assets/link.png" },
        extraFiles: { "brand/logo.png": CLEAN_PNG },
      });
      await fs.mkdir(path.join(ws, "assets"), { recursive: true });
      await fs.symlink(path.join(ws, "brand", "logo.png"), path.join(ws, "assets", "link.png"));
      const out = await outDir();
      const r = await emitStarlightSite({ workspaceDir: ws, outDir: out });
      expect(r.logo).toBe("src/assets/logo.png");
      expect(r.warnings).toEqual([]);
    });

    it("still takes an absolute path from the explicit logo option", async () => {
      const secret = await outside();
      const ws = await makeWorkspace({ flows: [] });
      const out = await outDir();
      const r = await emitStarlightSite({
        workspaceDir: ws,
        outDir: out,
        config: { logo: secret },
      });
      expect(r.logo).toBe("src/assets/logo.png");
      expect(r.warnings).toEqual([]);
    });
  });

  it("warns and emits without a logo when the configured logo file is missing", async () => {
    const ws = await makeWorkspace({ flows: [], visual: { logo: "assets/nope.png" } });
    const out = await outDir();
    const r = await emitStarlightSite({ workspaceDir: ws, outDir: out });
    expect(r.logo).toBeNull();
    expect(r.warnings).toEqual([
      'style.json visual.logo "assets/nope.png" ignored: it must name a file inside the workspace, so the site has no logo',
    ]);
    const r2 = await emitStarlightSite({
      workspaceDir: ws,
      outDir: out,
      config: { logo: "assets/nope.png" },
    });
    expect(r2.warnings.some((w) => w.startsWith("logo not found:"))).toBe(true);
    expect(await read(out, "astro.config.mjs")).not.toContain("logo:");
  });

  it("emits the sidebar in extends order with lowercase slugs", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const out = await outDir();
    await emitStarlightSite({ workspaceDir: ws, outDir: out });
    const config = await read(out, "astro.config.mjs");
    const login = config.indexOf('{ label: "login", slug: "flows/login" },');
    const checkout = config.indexOf('{ label: "checkout", slug: "flows/checkout" },');
    expect(login).toBeGreaterThan(-1);
    expect(checkout).toBeGreaterThan(login);
  });

  it("restricts the site to config.flows when given", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const out = await outDir();
    const r = await emitStarlightSite({
      workspaceDir: ws,
      outDir: out,
      config: { flows: ["checkout"] },
    });
    expect(r.flows).toEqual(["checkout"]);
    expect(r.files).not.toContain("src/content/docs/flows/login.mdx");
    expect(await read(out, "astro.config.mjs")).not.toContain('"login"');
  });
});

describe("emitStarlightSite, image selection", () => {
  it("prefers the burned PNG byte-for-byte when burned/<step>.png exists", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const out = await outDir();
    await emitStarlightSite({ workspaceDir: ws, outDir: out });
    const copied = await fs.readFile(path.join(out, "src/assets/flows/login/step-1.png"));
    expect(copied.equals(BURNED_PNG)).toBe(true);
  });

  it("falls back to the clean screenshot byte-for-byte when no burned image exists", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const out = await outDir();
    await emitStarlightSite({ workspaceDir: ws, outDir: out });
    const copied = await fs.readFile(path.join(out, "src/assets/flows/login/step-2.png"));
    expect(copied.equals(CLEAN_PNG)).toBe(true);
  });
});

describe("emitStarlightSite, determinism + self-containment", () => {
  it("two emits of the same workspace are byte-identical across the whole tree", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const outA = await outDir();
    const outB = await outDir();
    const a = await emitStarlightSite({ workspaceDir: ws, outDir: outA });
    const b = await emitStarlightSite({ workspaceDir: ws, outDir: outB });
    expect(a.files).toEqual(b.files);
    for (const rel of a.files) {
      const bytesA = await fs.readFile(path.join(outA, rel));
      const bytesB = await fs.readFile(path.join(outB, rel));
      expect(bytesA.equals(bytesB), `${rel} differs between emits`).toBe(true);
    }
  });

  it("no emitted text file references an external URL", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const out = await outDir();
    const r = await emitStarlightSite({ workspaceDir: ws, outDir: out });
    const textFiles = r.files.filter((f) => !f.endsWith(".png"));
    expect(textFiles.length).toBeGreaterThan(0);
    for (const rel of textFiles) {
      // The SVG xmlns is an XML namespace identifier, never dereferenced, not a fetch.
      const text = (await read(out, rel)).replaceAll('xmlns="http://www.w3.org/2000/svg"', "");
      expect(text, `${rel} must not fetch from the network`).not.toMatch(/https?:\/\//);
    }
  });

  it("pins the exact astro + starlight versions this package was verified against", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const out = await outDir();
    await emitStarlightSite({ workspaceDir: ws, outDir: out });
    const sitePkg = JSON.parse(await read(out, "package.json")) as {
      dependencies: Record<string, string>;
    };
    expect(sitePkg.dependencies).toEqual({
      "@astrojs/starlight": STARLIGHT_VERSION,
      astro: ASTRO_VERSION,
    });
    // The pins must match the devDependencies this repo actually installs + tests with.
    const viewerPkg = JSON.parse(
      await fs.readFile(
        path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"),
        "utf8",
      ),
    ) as { devDependencies: Record<string, string> };
    expect(viewerPkg.devDependencies["astro"]).toBe(ASTRO_VERSION);
    expect(viewerPkg.devDependencies["@astrojs/starlight"]).toBe(STARLIGHT_VERSION);
  });
});

// Starlight's default palette as hsl(h, s%, l%), from `style/props.css` of the pinned
// @astrojs/starlight. `white` is the thumb's base colour; it flips with the theme.
type Hsl = [number, number, number];
const STARLIGHT_SURFACES: Record<"dark" | "light", { white: Hsl; surfaces: Record<string, Hsl> }> =
  {
    dark: {
      white: [0, 0, 100],
      surfaces: {
        "--sl-color-bg": [224, 10, 10],
        "--sl-color-bg-sidebar and --sl-color-bg-nav": [224, 14, 16],
      },
    },
    light: {
      white: [224, 10, 10],
      surfaces: {
        "--sl-color-bg and --sl-color-bg-sidebar": [0, 0, 100],
        "--sl-color-bg-nav": [224, 19, 97],
        "gray-6 (inline code, hairlines)": [224, 20, 94],
      },
    },
  };

function hslToRgb([h, s, l]: Hsl): [number, number, number] {
  const sat = s / 100;
  const lig = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = sat * Math.min(lig, 1 - lig);
  const f = (n: number) => lig - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0) * 255, f(8) * 255, f(4) * 255];
}

function luminance([r, g, b]: number[]): number {
  const [lr, lg, lb] = [r!, g!, b!].map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * lr! + 0.7152 * lg! + 0.0722 * lb!;
}

function contrastRatio(a: number[], b: number[]): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

describe("emitStarlightSite, scrollbars", () => {
  async function emitCss(): Promise<string> {
    const ws = await makeWorkspace({ flows: [] });
    const out = await outDir();
    await emitStarlightSite({ workspaceDir: ws, outDir: out });
    return read(out, "src/styles/scrollbars.css");
  }

  it("wires the stylesheet and turns off the code block theme's own scrollbars", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const out = await outDir();
    await emitStarlightSite({ workspaceDir: ws, outDir: out });
    const config = await read(out, "astro.config.mjs");
    expect(config).toContain("expressiveCode: { useThemedScrollbars: false },");
    expect(config).toContain('"./src/styles/scrollbars.css"');
  });

  it("defines the three override tokens on :root, mapped to --sl-color-white", async () => {
    const css = await emitCss();
    expect(css).toContain("--scrollbar-track: transparent;");
    expect(css).toContain(
      "--scrollbar-thumb: color-mix(in srgb, var(--sl-color-white) 50%, transparent);",
    );
    expect(css).toContain(
      "--scrollbar-thumb-hover: color-mix(in srgb, var(--sl-color-white) 70%, transparent);",
    );
  });

  it("sets the standard properties on :root and every element, from the tokens", async () => {
    const css = await emitCss();
    expect(css).toContain(
      ":root,\n* {\n  scrollbar-width: thin;\n  scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track);\n}",
    );
  });

  it("falls back to a 12px webkit bar with a 3px inset thumb where scrollbar-color is missing", async () => {
    const css = await emitCss();
    const start = css.indexOf("@supports not (scrollbar-color: auto) {");
    expect(start).toBeGreaterThan(-1);
    const fallback = css.slice(start, css.indexOf("@media", start));
    expect(fallback).toContain("scrollbar-width: auto;");
    expect(fallback).toMatch(/::-webkit-scrollbar \{\s*width: 12px;\s*height: 12px;/);
    expect(fallback).toContain("background: var(--scrollbar-track);");
    expect(fallback).toMatch(
      /::-webkit-scrollbar-thumb \{[^}]*background: var\(--scrollbar-thumb\);/,
    );
    expect(fallback).toMatch(/border: 3px solid transparent;\s*background-clip: content-box;/);
    expect(fallback).toMatch(
      /::-webkit-scrollbar-thumb:hover \{[^}]*var\(--scrollbar-thumb-hover\)/,
    );
  });

  it("hands the bar back to the system under forced colors and prefers-contrast: more", async () => {
    const css = await emitCss();
    const start = css.indexOf("@media (forced-colors: active), (prefers-contrast: more) {");
    expect(start).toBeGreaterThan(-1);
    const block = css.slice(start);
    expect(block).toContain("scrollbar-width: auto;");
    expect(block).toContain("scrollbar-color: auto;");
  });

  it("hides no scrollbar and forces none to show", async () => {
    const css = await emitCss();
    expect(css).not.toMatch(/scrollbar-width:\s*none/);
    expect(css).not.toMatch(/display:\s*none/);
    expect(css).not.toMatch(/overflow(-[xy])?:/);
    expect(css).not.toMatch(/https?:\/\//);
  });

  it.each(["dark", "light"] as const)(
    "%s theme: thumb and hover thumb reach 3:1 against every Starlight surface",
    async (theme) => {
      const css = await emitCss();
      const pct = (name: string): number => {
        const m = new RegExp(
          `--${name}: color-mix\\(in srgb, var\\(--sl-color-white\\) (\\d+)%, transparent\\);`,
        ).exec(css);
        expect(m, `--${name} token`).not.toBeNull();
        return Number(m![1]) / 100;
      };
      const { white, surfaces } = STARLIGHT_SURFACES[theme];
      const fg = hslToRgb(white);
      for (const [surface, hsl] of Object.entries(surfaces)) {
        const bg = hslToRgb(hsl);
        for (const token of ["scrollbar-thumb", "scrollbar-thumb-hover"]) {
          const alpha = pct(token);
          const thumb = fg.map((c, i) => alpha * c + (1 - alpha) * bg[i]!);
          expect(
            contrastRatio(thumb, bg),
            `${theme} ${token} on ${surface}`,
          ).toBeGreaterThanOrEqual(3);
        }
      }
    },
  );
});

describe("site CLI subcommand", () => {
  let out: ReturnType<typeof vi.spyOn>;
  let err: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });
  afterEach(() => {
    out.mockRestore();
    err.mockRestore();
  });

  it("site <workspace> --out --title --accent emits the site and exits 0", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const dest = path.join(await outDir(), "site");
    const code = await runViewerCli([
      "site",
      ws,
      "--out",
      dest,
      "--title",
      "Acme Guide",
      "--accent",
      "0a0a0a",
    ]);
    expect(code).toBe(0);
    const config = await read(dest, "astro.config.mjs");
    expect(config).toContain('title: "Acme Guide",');
    expect(await read(dest, "src/styles/theme.css")).toContain("--sl-color-accent: #0a0a0a;");
  });

  it("prints an accent contrast warning on stderr and still exits 0", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const dest = path.join(await outDir(), "site");
    const code = await runViewerCli(["site", ws, "--out", dest, "--accent", "#e0b000"]);
    expect(code).toBe(0);
    const lines = err.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(lines).toContain(
      "site: warning: accent #e0b000 on light background is 2.0:1, WCAG AA needs 4.5:1 for link text and 3:1 for the focus ring and buttons\n",
    );
  });

  it("defaults --out to <workspace>/site", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const code = await runViewerCli(["site", ws]);
    expect(code).toBe(0);
    await fs.access(path.join(ws, "site", "astro.config.mjs"));
  });

  it("--flow restricts the emitted pages", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const dest = path.join(await outDir(), "site");
    const code = await runViewerCli(["site", ws, "--out", dest, "--flow", "login"]);
    expect(code).toBe(0);
    await fs.access(path.join(dest, "src/content/docs/flows/login.mdx"));
    await expect(
      fs.access(path.join(dest, "src/content/docs/flows/checkout.mdx")),
    ).rejects.toThrow();
  });

  it("exits 2 without a workspace argument", async () => {
    expect(await runViewerCli(["site"])).toBe(2);
  });

  it("exits 2 on an invalid --accent, a bad flag value", async () => {
    const ws = await makeWorkspace(goldenSpec());
    const code = await runViewerCli(["site", ws, "--out", await outDir(), "--accent", "nope"]);
    expect(code).toBe(2);
  });
});

describe("resolveAstroBin", () => {
  it("resolves the workspace-installed astro bin to an existing script", async () => {
    const bin = resolveAstroBin();
    expect(path.isAbsolute(bin)).toBe(true);
    await fs.access(bin);
  });
});

// Real `astro build` E2E, opt-in only (DOCSX_STARLIGHT_BUILD=1). Builds the golden fixture
// site against the workspace-pinned astro + starlight via the node_modules symlink path. The
// site is emitted under this package (not os.tmpdir): the zero-install build shortcut requires
// a shared filesystem ancestor with the astro install, see buildStarlightSite's contract.
describe.runIf(process.env["DOCSX_STARLIGHT_BUILD"] === "1")(
  "astro build E2E (DOCSX_STARLIGHT_BUILD=1)",
  () => {
    it("builds the emitted site to dist/ with a page per flow", async () => {
      const ws = await makeWorkspace(goldenSpec());
      const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
      const out = await fs.mkdtemp(path.join(pkgRoot, ".tmp-starlight-e2e-"));
      tempDirs.push(out);
      await emitStarlightSite({ workspaceDir: ws, outDir: out });
      const built = await buildStarlightSite({ siteDir: out });
      if (!built.ok) {
        // Surface the astro output, this is the one test where it matters.
        console.error(built.stdout);
        console.error(built.stderr);
      }
      expect(built.ok).toBe(true);
      await fs.access(path.join(built.distDir, "index.html"));
      await fs.access(path.join(built.distDir, "flows", "login", "index.html"));
      await fs.access(path.join(built.distDir, "flows", "checkout", "index.html"));
      console.log(`astro build completed in ${Math.round(built.durationMs)}ms`);
    }, 600_000);

    it("builds step prose as inert text: no ESM, expressions or JSX run, markdown intact", async () => {
      const marker = path.join(os.tmpdir(), `docsxai-pwned-${String(process.pid)}`);
      const write = (v: string) =>
        `(await import("node:fs")).writeFileSync(${JSON.stringify(marker)}, "${v}")`;
      const md = [
        `export const pwned = ${write("esm")};`,
        "",
        `Sum {${write("expr")}} and <span data-x={${write("jsx")}} /> here.`,
        "",
        "- nested",
        "",
        "\t```",
        "\t{not code? }",
        "\t```",
        "",
        AUTHOR_MD,
      ].join("\n");
      const id = 'pay" burned={globalThis.process.exit(1)} x="';
      const ws = await makeWorkspace({
        flows: [{ name: "tour", steps: [{ id, annotations: [{ copy: "Here" }], md }] }],
      });
      const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
      const out = await fs.mkdtemp(path.join(pkgRoot, ".tmp-starlight-e2e-"));
      tempDirs.push(out);
      await emitStarlightSite({ workspaceDir: ws, outDir: out });
      const built = await buildStarlightSite({ siteDir: out });
      if (!built.ok) console.error(built.stdout, built.stderr);
      expect(built.ok).toBe(true);
      expect(
        await fs.access(marker).then(
          () => true,
          () => false,
        ),
      ).toBe(false);
      const html = await fs.readFile(
        path.join(built.distDir, "flows", "tour", "index.html"),
        "utf8",
      );
      expect(html).toContain("export const pwned");
      expect(html).toContain("&lt;span data-x={");
      expect(html).toContain('data-code="{not code? }"');
      // Author markdown keeps Starlight's treatment: heading anchors, TOC entry, dir="auto" code.
      expect(html).toMatch(
        /<h3 id="before-you-start">Before you start<\/h3><a class="sl-anchor-link"/,
      );
      expect(html).toContain('href="#before-you-start"');
      expect(html).toMatch(/<li>Pick a <strong>workspace<\/strong>/);
      expect(html).toContain('<code dir="auto">useState({ open: false })</code>');
      expect(html).toContain('<code dir="auto">{name}</code>');
      expect(html).toContain("braces {like these} are plain text.");
      expect(html).toContain("expressive-code");
    }, 600_000);
  },
);
