// Starlight site emitter (pure emission), `emitStarlightSite` writes a complete, buildable Astro
// Starlight project from a doc pack: one MDX page per flow (H2 per step, the step's .md prose with
// MDX code turned into plain text, and an `<AnnotatedShot>` figure preferring the burned PNG over
// the clean screenshot), a landing page of flow cards, a sidebar ordered by the workspace's `extends` graph (alphabetical
// fallback), and theme accents derived from the style artifact's `visual` section.
//
// The emitted project is standalone (its own package.json with exact-pinned astro +
// @astrojs/starlight) and self-contained: no remote fonts, no CDN fetches, Starlight ships its
// own assets and Pagefind search at build time. The toolchain integration that runs `astro build`
// lives beside this file in `starlight-build.ts`; this half is deterministic and has no
// child_process: same doc pack + same config → byte-identical file tree (no timestamps, sorted
// traversal). The interactive single-HTML viewer (`render.ts`) is untouched, this is the
// production docs-site renderer beside it, not a replacement.

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { mixHex } from "./color.js";
import { inertMdx } from "./mdx-inert.js";
import { annotatedShotAstro, copyIdAstro } from "./starlight-components.js";
import { shotLightboxAstro } from "./starlight-lightbox.js";
import { accentContrastWarnings } from "./starlight-contrast.js";
import { pruneStale } from "./starlight-prune.js";
import { SCROLLBARS_CSS, SCROLLBARS_CSS_PATH } from "./starlight-scrollbars.js";
import {
  flowSlugs,
  pickFlows,
  readStyleVisual,
  readSteps,
  type StepPage,
} from "./starlight-sources.js";
import { fmt, langFallbackWarning, uiStrings, type UiStrings } from "./ui-strings.js";

/** Exact versions pinned into the emitted site's package.json, verified to install + build. */
export const ASTRO_VERSION = "7.4.13";
export const STARLIGHT_VERSION = "0.43.1";

export interface StarlightSiteConfig {
  /** Site title. Default: `"Documentation"` (`"Documentación"` for a Spanish site). */
  title?: string;
  /**
   * Locale tag of the site (`es`, `es-ES`; unknown tags give English). It sets Starlight's own
   * language, so its built-in labels follow, and the language of the text the components add.
   * Default: English.
   */
  lang?: string;
  /** Accent color (`#rrggbb`); overrides the style artifact's `visual` accent keys. */
  accent?: string;
  /** Logo image path (absolute, or relative to the workspace); overrides `visual.logo`. */
  logo?: string;
  /** Restrict to these flow names; default = all flows found under `docs/`. */
  flows?: string[];
}

export interface EmitStarlightSiteOptions {
  /** A docsxai workspace (reads `<workspaceDir>/docs` + `<workspaceDir>/flows`). */
  workspaceDir: string;
  /** Where the Starlight project is written (created if missing). */
  outDir: string;
  config?: StarlightSiteConfig;
}

export interface EmitStarlightSiteResult {
  /** Paths (POSIX-relative to `outDir`) of every emitted file, sorted. */
  files: string[];
  /** Flows included, in sidebar order. */
  flows: string[];
  title: string;
  /** Normalized `#rrggbb` accent in effect, or null when neither config nor style supplied one. */
  accent: string | null;
  /** Emitted logo path (relative to `outDir`), or null. */
  logo: string | null;
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Small fs helpers (duplicated from render.ts on purpose, render.ts stays untouched).
// `exists` is shared with the build half (`starlight-build.ts` imports it from here).
// ---------------------------------------------------------------------------

async function readTextIfExists(p: string): Promise<string | null> {
  try {
    return await fs.readFile(p, "utf8");
  } catch {
    return null;
  }
}
export async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Accent color, normalize + derive the Starlight custom-property scale.
// ---------------------------------------------------------------------------

/** Normalize `#rgb` / `rgb` / `#rrggbb` / `rrggbb` to lowercase `#rrggbb`; throw on anything else. */
export function normalizeAccent(input: string): string {
  const raw = input.trim().replace(/^#/, "").toLowerCase();
  if (/^[0-9a-f]{6}$/.test(raw)) return `#${raw}`;
  if (/^[0-9a-f]{3}$/.test(raw)) {
    const [r, g, b] = raw;
    return `#${r!}${r!}${g!}${g!}${b!}${b!}`;
  }
  throw new Error(`invalid accent color "${input}": expected a hex color like #2563eb`);
}

/** The `--sl-color-accent-*` scale for both themes, derived deterministically from one hex. */
function themeCss(accent: string): string {
  const darkLow = mixHex(accent, "#000000", 0.65);
  const darkHigh = mixHex(accent, "#ffffff", 0.7);
  const lightLow = mixHex(accent, "#ffffff", 0.85);
  const lightHigh = mixHex(accent, "#000000", 0.5);
  return `/* Generated by docsxai, accent scale derived from ${accent}. No remote imports. */
:root {
  --sl-color-accent-low: ${darkLow};
  --sl-color-accent: ${accent};
  --sl-color-accent-high: ${darkHigh};
}
:root[data-theme="light"] {
  --sl-color-accent-low: ${lightLow};
  --sl-color-accent: ${accent};
  --sl-color-accent-high: ${lightHigh};
}
`;
}

// ---------------------------------------------------------------------------
// Sidebar order, the `extends` graph from `flows/*.flow.yaml`, cheaply derived.
// ---------------------------------------------------------------------------

/**
 * Order `flows` by the workspace's flow `extends` graph: roots alphabetical, children DFS'd
 * alphabetically under their parent (matching `docsxai flow-tree`'s shape). Parsed with a
 * line regex, no YAML dependency; flows absent from `flows/` append alphabetically.
 */
export async function deriveFlowOrder(workspaceDir: string, flows: string[]): Promise<string[]> {
  const known = new Set(flows);
  const flowsDir = path.join(workspaceDir, "flows");
  let entries: string[] = [];
  try {
    entries = (await fs.readdir(flowsDir)).filter((f) => /\.flow\.ya?ml$/.test(f)).sort();
  } catch {
    return [...flows].sort();
  }

  const extendsOf = new Map<string, string | null>();
  for (const file of entries) {
    const text = await readTextIfExists(path.join(flowsDir, file));
    if (text === null) continue;
    const name =
      /^name:[ \t]*["']?([^"'\n#]+?)["']?[ \t]*$/m.exec(text)?.[1]?.trim() ??
      file.replace(/\.flow\.ya?ml$/, "");
    const parent = /^extends:[ \t]*["']?([^"'\n#]+?)["']?[ \t]*$/m.exec(text)?.[1]?.trim() ?? null;
    if (!extendsOf.has(name)) extendsOf.set(name, parent);
  }

  const children = new Map<string, string[]>();
  const roots: string[] = [];
  for (const [name, parent] of extendsOf) {
    if (parent !== null && extendsOf.has(parent)) {
      children.set(parent, [...(children.get(parent) ?? []), name]);
    } else {
      roots.push(name); // true roots + orphans (extends target not in the workspace)
    }
  }

  const ordered: string[] = [];
  const seen = new Set<string>();
  const visit = (name: string) => {
    if (seen.has(name)) return; // cycle guard
    seen.add(name);
    if (known.has(name)) ordered.push(name);
    for (const child of [...(children.get(name) ?? [])].sort()) visit(child);
  };
  for (const root of roots.sort()) visit(root);
  for (const flow of [...flows].sort()) if (!seen.has(flow)) ordered.push(flow);
  return ordered;
}

// ---------------------------------------------------------------------------
// MDX / config text generation.
// ---------------------------------------------------------------------------

/** Double-quoted YAML scalar (frontmatter values). */
const yamlQuote = (s: string) =>
  `"${s
    .replace(/[\p{Cc}\u2028\u2029]+/gu, " ")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')}"`;

/** Backslash-escape the characters MDX would otherwise parse as JSX, expressions, emphasis, links or entities. */
const escapeMdxText = (s: string) => s.replace(/([\\<>{}`*_[\]&~])/g, "\\$1");

/**
 * A JSX attribute value. A JSX string has no escapes and decodes entities, so a value holding a
 * quote, a backslash, `&`, `<`, `{` or a line break goes in as an expression instead.
 */
const jsxAttr = (v: string) =>
  /^[^"\\&<>{}\r\n\u2028\u2029]*$/.test(v) ? JSON.stringify(v) : `{${JSON.stringify(v)}}`;

function flowMdx(flow: string, slug: string, steps: StepPage[], ui: UiStrings): string {
  const imports = [
    'import AnnotatedShot from "../../../components/AnnotatedShot.astro";',
    'import CopyId from "../../../components/CopyId.astro";',
  ];
  const sections: string[] = [];
  steps.forEach((step, i) => {
    const parts = [`## ${escapeMdxText(step.id)}`];
    if (step.md !== null && step.md.trim() !== "") parts.push(inertMdx(step.md.trim()));
    if (step.imageSrc !== null) {
      const ident = `shot${String(i)}`;
      imports.push(
        `import ${ident} from ${JSON.stringify(`../../../assets/flows/${slug}/${step.asset}.png`)};`,
      );
      parts.push(
        `<AnnotatedShot src={${ident}} alt=${jsxAttr(step.id)} burned={${String(step.burned)}} items={${JSON.stringify(step.items)}} />`,
      );
    } else {
      parts.push(
        `<AnnotatedShot missing alt={${JSON.stringify(step.id)}} flow={${JSON.stringify(flow)}} items={${JSON.stringify(step.items)}} />`,
      );
    }
    sections.push(parts.join("\n\n"));
  });
  return `---
title: ${yamlQuote(flow)}
---

${imports.join("\n")}

<CopyId value={${JSON.stringify(flow)}} kind="${ui.kinds["flow id"]}" />

${sections.join("\n\n")}
`;
}

function indexMdx(
  title: string,
  flows: Array<{ flow: string; slug: string; steps: number; annotations: number }>,
  ui: UiStrings,
): string {
  const t = ui.index;
  const cards = flows
    .map((f) => {
      const steps = fmt(f.steps === 1 ? t.stepOne : t.stepMany, { n: f.steps });
      const anns = f.annotations
        ? `, ${fmt(f.annotations === 1 ? t.annOne : t.annMany, { n: f.annotations })}`
        : "";
      const sub = steps + anns;
      return `  <LinkCard title=${jsxAttr(f.flow)} href=${jsxAttr(`/flows/${f.slug}/`)} description=${JSON.stringify(sub)} />`;
    })
    .join("\n");
  const grid = flows.length ? `<CardGrid>\n${cards}\n</CardGrid>` : ui.site.noFlows;
  return `---
title: ${yamlQuote(title)}
description: ${yamlQuote(ui.site.description)}
---

import { CardGrid, LinkCard } from "@astrojs/starlight/components";

${grid}
`;
}

function astroConfigMjs(opts: {
  title: string;
  accent: string | null;
  logoRel: string | null;
  flows: Array<{ flow: string; slug: string }>;
  ui: UiStrings;
}): string {
  const lines: string[] = [];
  lines.push(`      title: ${JSON.stringify(opts.title)},`);
  // Starlight translates its own labels (skip link, search, table of contents) from the root locale's lang.
  if (opts.ui.lang !== "en") {
    const root = `{ label: ${JSON.stringify(opts.ui.langLabel)}, lang: ${JSON.stringify(opts.ui.lang)} }`;
    lines.push(`      defaultLocale: "root",`, `      locales: { root: ${root} },`);
  }
  if (opts.logoRel !== null) {
    lines.push(`      logo: { src: ${JSON.stringify(`./${opts.logoRel}`)} },`);
  }
  const css = [SCROLLBARS_CSS_PATH, ...(opts.accent !== null ? ["src/styles/theme.css"] : [])];
  lines.push(`      customCss: [${css.map((f) => JSON.stringify(`./${f}`)).join(", ")}],`);
  // The code block theme's own webkit scrollbar rules would override the site scrollbar.
  lines.push(`      expressiveCode: { useThemedScrollbars: false },`);
  if (opts.flows.length > 0) {
    const items = opts.flows
      .map(
        (f) =>
          `            { label: ${JSON.stringify(f.flow)}, slug: ${JSON.stringify(`flows/${f.slug}`)} },`,
      )
      .join("\n");
    lines.push(
      `      sidebar: [\n        {\n          label: ${JSON.stringify(opts.ui.site.flowsLabel)},\n          items: [\n${items}\n          ],\n        },\n      ],`,
    );
  }
  return `// @ts-check
// Generated by docsxai: Starlight config from the doc pack + style artifact.
// Self-contained: default Starlight theme + Pagefind search, no remote fonts, no CDN imports.
import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";

export default defineConfig({
  integrations: [
    starlight({
${lines.join("\n")}
    }),
  ],
});
`;
}

const CONTENT_CONFIG_TS = `// Generated by docsxai, Starlight docs collection.
import { defineCollection } from "astro:content";
import { docsLoader } from "@astrojs/starlight/loaders";
import { docsSchema } from "@astrojs/starlight/schema";

export const collections = {
  docs: defineCollection({ loader: docsLoader(), schema: docsSchema() }),
};
`;

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect x="5" y="3" width="22" height="26" rx="3" fill="#1c1c2e"/><rect x="9" y="8" width="14" height="3" rx="1.5" fill="#e8590c"/><rect x="9" y="14" width="14" height="2" rx="1" fill="#9a9ab0"/><rect x="9" y="19" width="10" height="2" rx="1" fill="#9a9ab0"/></svg>
`;

const GITIGNORE = `node_modules/
dist/
.astro/
`;

function sitePackageJson(): string {
  return `${JSON.stringify(
    {
      name: "docsxai-starlight-site",
      private: true,
      type: "module",
      scripts: { dev: "astro dev", build: "astro build", preview: "astro preview" },
      dependencies: { "@astrojs/starlight": STARLIGHT_VERSION, astro: ASTRO_VERSION },
    },
    null,
    2,
  )}\n`;
}

const SITE_TSCONFIG = `${JSON.stringify(
  { extends: "astro/tsconfigs/base", include: [".astro/types.d.ts", "**/*"], exclude: ["dist"] },
  null,
  2,
)}\n`;

// ---------------------------------------------------------------------------
// Emit.
// ---------------------------------------------------------------------------

function visualString(visual: Record<string, unknown> | undefined, keys: string[]): string | null {
  for (const key of keys) {
    const v = visual?.[key];
    if (typeof v === "string" && v.trim() !== "") return v;
  }
  return null;
}

/**
 * The logo file to copy in, or null. The explicit `logo` option is the operator's and may be
 * absolute. `visual.logo` comes from the doc pack, so it must name a file inside the workspace,
 * after symlinks too: otherwise a pack could copy any file the builder can read into the site.
 * One warning covers a missing and an outside file, so it says nothing about files outside.
 */
async function resolveLogo(
  workspaceDir: string,
  explicit: string | undefined,
  fromStyle: string | null,
  warnings: string[],
): Promise<string | null> {
  if (explicit !== undefined) {
    const resolved = path.resolve(workspaceDir, explicit);
    if (await exists(resolved)) return resolved;
    warnings.push(`logo not found: ${resolved}, emitting without a logo`);
    return null;
  }
  if (fromStyle === null) return null;
  const resolved = path.resolve(workspaceDir, fromStyle);
  const real = path.isAbsolute(fromStyle) ? null : await fs.realpath(resolved).catch(() => null);
  if (real !== null && (await fs.stat(real)).isFile()) {
    const rel = path.relative(await fs.realpath(workspaceDir), real);
    if (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) return real;
  }
  warnings.push(
    `style.json visual.logo ${JSON.stringify(fromStyle)} ignored: it must name a file inside the workspace, so the site has no logo`,
  );
  return null;
}

/** Write a complete, buildable Astro Starlight project for the workspace's doc pack. */
export async function emitStarlightSite(
  opts: EmitStarlightSiteOptions,
): Promise<EmitStarlightSiteResult> {
  const docsDir = path.join(opts.workspaceDir, "docs");
  const config = opts.config ?? {};
  const warnings: string[] = [];

  const wanted = await pickFlows(docsDir, config.flows, warnings);
  const flows = await deriveFlowOrder(opts.workspaceDir, wanted);

  // Style artifact (docs/style.json, the derived form) → visual keys.
  const visual = await readStyleVisual(docsDir, warnings);

  let accent: string | null = null;
  if (config.accent !== undefined) {
    accent = normalizeAccent(config.accent); // explicit config: invalid is an error
  } else {
    const fromStyle = visualString(visual, ["brand_color", "accent", "primary_color"]);
    if (fromStyle !== null) {
      try {
        accent = normalizeAccent(fromStyle);
      } catch (e) {
        warnings.push(`style artifact visual accent ignored: ${(e as Error).message}`);
      }
    }
  }

  const logoSrc = await resolveLogo(
    opts.workspaceDir,
    config.logo,
    visualString(visual, ["logo"]),
    warnings,
  );
  const logoRel = logoSrc !== null ? `src/assets/logo${path.extname(logoSrc) || ".png"}` : null;

  const ui = uiStrings(config.lang);
  const langWarning = langFallbackWarning(config.lang);
  if (langWarning) warnings.push(langWarning);
  // Line breaks and other control characters would break the front matter; a blank title is none.
  const title = (config.title ?? "").replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim() || ui.siteTitle;

  const slugs = flowSlugs(flows, warnings);
  const flowPages: Array<{ flow: string; slug: string; steps: StepPage[] }> = [];
  for (const flow of flows) {
    const steps = await readSteps(docsDir, flow, ui.lang, warnings);
    flowPages.push({ flow, slug: slugs.get(flow)!, steps });
  }

  // Assemble the file tree, then write it in sorted order (deterministic bytes + listing).
  const textFiles = new Map<string, string>();
  textFiles.set("package.json", sitePackageJson());
  textFiles.set("tsconfig.json", SITE_TSCONFIG);
  textFiles.set(".gitignore", GITIGNORE);
  textFiles.set(
    "astro.config.mjs",
    astroConfigMjs({ title, accent, logoRel, flows: flowPages, ui }),
  );
  textFiles.set("src/content.config.ts", CONTENT_CONFIG_TS);
  textFiles.set("src/components/AnnotatedShot.astro", annotatedShotAstro(ui));
  textFiles.set("src/components/CopyId.astro", copyIdAstro(ui));
  textFiles.set("src/components/ShotLightbox.astro", shotLightboxAstro(ui));
  textFiles.set("public/favicon.svg", FAVICON_SVG);
  textFiles.set(SCROLLBARS_CSS_PATH, SCROLLBARS_CSS);
  if (accent !== null) textFiles.set("src/styles/theme.css", themeCss(accent));
  textFiles.set(
    "src/content/docs/index.mdx",
    indexMdx(
      title,
      flowPages.map((p) => ({
        flow: p.flow,
        slug: p.slug,
        steps: p.steps.length,
        annotations: p.steps.reduce((n, s) => n + s.items.length, 0),
      })),
      ui,
    ),
  );
  for (const page of flowPages) {
    textFiles.set(
      `src/content/docs/flows/${page.slug}.mdx`,
      flowMdx(page.flow, page.slug, page.steps, ui),
    );
  }

  const copies = new Map<string, string>(); // rel dest → abs source
  if (logoSrc !== null && logoRel !== null) copies.set(logoRel, logoSrc);
  for (const page of flowPages) {
    for (const step of page.steps) {
      if (step.imageSrc !== null) {
        copies.set(`src/assets/flows/${page.slug}/${step.asset}.png`, step.imageSrc);
      }
    }
  }

  const files = [...textFiles.keys(), ...copies.keys()].sort();
  await pruneStale(opts.outDir, new Set(files));
  for (const rel of files) {
    const dest = path.join(opts.outDir, rel);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    const text = textFiles.get(rel);
    if (text !== undefined) await fs.writeFile(dest, text, "utf8");
    else await fs.copyFile(copies.get(rel)!, dest);
  }

  if (accent !== null) warnings.push(...accentContrastWarnings(accent));
  return { files, flows, title, accent, logo: logoRel, warnings };
}
