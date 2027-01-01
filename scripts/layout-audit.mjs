#!/usr/bin/env node
// Layout audit for the docs site and the viewer, run by hand on a machine with Chromium. It opens
// each page at eight widths, portrait and landscape, and reports:
//   - horizontal page overflow (the scrolling element is wider than the viewport),
//   - elements whose box runs past the left or right edge of the viewport and that no ancestor
//     clips (an ancestor with overflow-x other than visible is a scroller or a crop, so its
//     children are skipped),
//   - centring: for each element marked data-center (its child is the value as a selector, or its
//     first element child) and each pair in the config, the child's centre must sit within 1 px of
//     the parent's centre on both axes, and the left and right insets must differ by at most 1 px.
// It prints one table and exits 1 when it finds anything, 2 on a usage error.
//
// `--engine chromium|webkit|firefox` picks the browser (default chromium). Install the others with
// `npx playwright-core install webkit firefox`. Firefox has no mobile emulation, so below 768 px
// it runs with touch but without the mobile viewport.
//
// `--mode states` checks that status, helper, error and progress lines never shift layout. For each
// entry in the config's "states" list it loads the page once per state, runs that state's steps
// (set or remove an attribute, run a snippet, click, wait), records the box of every element the
// entry's selector matches, and reports any element whose top or height differs from the first
// state's by more than 1 px. An entry whose selector matches nothing on a page is skipped there.
//
//   node scripts/layout-audit.mjs --url https://docsxai.dev/ [--path /getting-started/quickstart/]...
//   node scripts/layout-audit.mjs --engine webkit --url https://docsxai.dev/
//   node scripts/layout-audit.mjs --dir website/dist [--path /]... [--config layout.json]
//   node scripts/layout-audit.mjs --mode states --dir website/dist --config scripts/layout-audit.states.json
//
// The config is JSON: { "paths": ["/"], "center": [{ "parent": "css", "child": "css" }],
// "ignore": ["css"], "states": [{ "element": "css", "states": [{ "name": "idle", "steps": [] },
// { "name": "copied", "steps": [{ "set": "css", "attr": "data-state", "value": "copied" }] }] }],
// "pageStates": [{ "name": "lightbox", "click": "css", "scroll": "bottom", "wait": "css" }] }.
// A center pair takes an optional "maxViewport" (px): it is checked only at viewport widths up to
// that, for icons that are centred in a narrow layout and sit beside a label in a wide one.
// A step is one of { "set", "attr", "value" }, { "remove", "attr" }, { "eval": "js" },
// { "click": "css" } or { "wait": ms }. Paths given with --path win over the config's.
//
// In the default mode each page is audited as loaded, then once per page state on a fresh load:
// the state scrolls to the bottom in screen-sized steps (so lazy images load and near-viewport
// overlays draw), clicks its element, and waits for its selector and for every image to finish. A
// state whose click element isn't on the page is skipped there. scripts/layout-audit.states.json
// holds both lists for the viewer and site emit. Playwright comes from @docsxai/engine's
// playwright-core, like scripts/visual-capture.mjs.

import { createServer } from "node:http";
import { createRequire } from "node:module";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

/** Browser engines `--engine` accepts. */
export const ENGINES = ["chromium", "webkit", "firefox"];

/** The audited widths, in CSS px. */
export const WIDTHS = [320, 360, 390, 430, 768, 1024, 1280, 1920];

/**
 * Viewports for one width. The width stays the one named; portrait is 16:9 tall and landscape
 * 9:16 short, so a phone width in landscape shows a short window with the keyboard-open height.
 */
export function viewportsFor(width) {
  return [
    { width, height: Math.round((width * 16) / 9), orientation: "portrait" },
    { width, height: Math.max(240, Math.round((width * 9) / 16)), orientation: "landscape" },
  ];
}

/** Every viewport the audit opens: eight widths, each portrait and landscape. */
export function allViewports(widths = WIDTHS) {
  return widths.flatMap(viewportsFor);
}

/** True when the page scrolls sideways: scrollWidth beyond clientWidth by more than `tol` px. */
export function pageOverflows(scrollWidth, clientWidth, tol = 0) {
  return scrollWidth - clientWidth > tol;
}

/**
 * How far a box runs past the viewport's left or right edge, in px, or null when it fits.
 * `box` is a DOMRect-like { x, width }; a zero-width box never counts.
 */
export function horizontalSpill(box, viewportWidth, tol = 0.5) {
  if (!(box.width > 0)) return null;
  const left = -box.x;
  const right = box.x + box.width - viewportWidth;
  const spill = Math.max(left, right);
  return spill > tol ? Math.round(spill * 10) / 10 : null;
}

/**
 * Centring of `child` inside `parent` (DOMRect-like boxes). dx and dy are the child's centre minus
 * the parent's, insetDelta the left inset minus the right one. `ok` when all three are within `tol`.
 */
export function centring(parent, child, tol = 1) {
  const r = (n) => Math.round(n * 10) / 10;
  const dx = r(child.x + child.width / 2 - (parent.x + parent.width / 2));
  const dy = r(child.y + child.height / 2 - (parent.y + parent.height / 2));
  const insetLeft = child.x - parent.x;
  const insetRight = parent.x + parent.width - (child.x + child.width);
  const insetDelta = r(insetLeft - insetRight);
  const ok = Math.abs(dx) <= tol && Math.abs(dy) <= tol && Math.abs(insetDelta) <= tol;
  return { dx, dy, insetDelta, ok };
}

/** The findings as an aligned plain-text table. */
export function formatTable(rows) {
  const head = ["page", "viewport", "kind", "element", "detail"];
  const body = rows.map((f) => [f.page, f.viewport, f.kind, f.element, f.detail]);
  const widths = head.map((h, i) =>
    Math.max(h.length, ...body.map((row) => String(row[i]).length)),
  );
  const line = (cells) =>
    cells
      .map((c, i) => String(c).padEnd(widths[i]))
      .join("  ")
      .trimEnd();
  return [line(head), line(widths.map((w) => "-".repeat(w))), ...body.map(line)].join("\n");
}

/** True for a well-formed state step (see the header comment). */
export function isStep(step) {
  if (!step || typeof step !== "object") return false;
  if (typeof step.set === "string")
    return typeof step.attr === "string" && typeof step.value === "string";
  if (typeof step.remove === "string") return typeof step.attr === "string";
  if (typeof step.eval === "string" || typeof step.click === "string") return true;
  return Number.isFinite(step.wait) && step.wait >= 0;
}

/** The "states" entries with a selector and at least two named states of well-formed steps. */
function readStates(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const entry of v) {
    if (!entry || typeof entry.element !== "string" || !Array.isArray(entry.states)) continue;
    const states = entry.states
      .filter((st) => st && typeof st.name === "string")
      .map((st) => ({
        name: st.name,
        steps: Array.isArray(st.steps) ? st.steps.filter(isStep) : [],
      }));
    if (states.length >= 2) out.push({ element: entry.element, states });
  }
  return out;
}

/** Normalise a parsed config file; unknown keys are ignored. */
export function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const list = (v) => (Array.isArray(v) ? v.filter((s) => typeof s === "string") : []);
  const center = Array.isArray(cfg.center)
    ? cfg.center
        .filter((c) => c && typeof c.parent === "string" && typeof c.child === "string")
        .map(({ parent, child, maxViewport }) =>
          Number.isFinite(maxViewport) ? { parent, child, maxViewport } : { parent, child },
        )
    : [];
  return {
    paths: list(cfg.paths),
    center,
    ignore: list(cfg.ignore),
    states: readStates(cfg.states),
    pageStates: readPageStates(cfg.pageStates),
  };
}

/**
 * How each state's box moved against the first state's, for one element. `boxes` is
 * [{ state, box: { y, height } }] in state order; the first is the reference. Returns one row per
 * later state with dTop and dHeight rounded to 0.1 px and `ok` when both are within `tol`.
 */
export function stateShifts(boxes, tol = 1) {
  if (boxes.length < 2) return [];
  const r = (n) => Math.round(n * 10) / 10;
  const ref = boxes[0];
  return boxes.slice(1).map(({ state, box }) => {
    const dTop = r(box.y - ref.box.y);
    const dHeight = r(box.height - ref.box.height);
    return {
      state,
      against: ref.state,
      dTop,
      dHeight,
      ok: Math.abs(dTop) <= tol && Math.abs(dHeight) <= tol,
    };
  });
}

/**
 * Findings for one page at one viewport in states mode. `measured` is
 * [{ name, boxes: [{ state, box }] }], one entry per matched element; an element whose state count
 * differs from `expected` (it vanished in some state) is reported as missing.
 */
export function stateFindingsFor(page, viewport, measured, expected) {
  const vp = `${viewport.width}x${viewport.height} ${viewport.orientation}`;
  const out = [];
  for (const el of measured) {
    if (el.boxes.length !== expected) {
      const seen = new Set(el.boxes.map((b) => b.state));
      out.push({
        page,
        viewport: vp,
        kind: "state-missing",
        element: el.name,
        detail: `not found in ${expected - seen.size} state(s)`,
      });
      continue;
    }
    for (const s of stateShifts(el.boxes)) {
      if (s.ok) continue;
      out.push({
        page,
        viewport: vp,
        kind: "state-shift",
        element: el.name,
        detail: `${s.state} vs ${s.against}: top ${s.dTop} height ${s.dHeight}`,
      });
    }
  }
  return out;
}

/** The `pageStates` list: each needs a name; `click` and `wait` are selectors, `scroll` is "bottom". */
export function readPageStates(raw) {
  if (!Array.isArray(raw)) return [];
  const str = (v) => (typeof v === "string" && v ? v : undefined);
  return raw
    .filter((st) => st && typeof st.name === "string" && st.name)
    .map((st) => ({
      name: st.name,
      click: str(st.click),
      scroll: st.scroll === "bottom" ? "bottom" : undefined,
      wait: str(st.wait),
    }));
}

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".woff2": "font/woff2",
  ".json": "application/json",
};

async function isFile(p) {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

/** A static server for a built directory on 127.0.0.1, a random port. */
export async function serve(dir) {
  const root = resolve(dir);
  const rootPrefix = root.endsWith(sep) ? root : root + sep;
  const server = createServer(async (req, res) => {
    let clean;
    try {
      clean = decodeURIComponent((req.url ?? "/").split("?")[0]);
    } catch {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("bad request");
      return;
    }
    const rel = (clean.endsWith("/") ? `${clean}index.html` : clean).replace(/^[/\\]+/, "");
    const file = resolve(root, rel);
    if (file.startsWith(rootPrefix) && (await isFile(file))) {
      res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
      res.end(await readFile(file));
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

// Runs in the page: boxes for the spill and centring checks. Kept free of closures over Node code.
function collect({ center, ignore }) {
  const { document, getComputedStyle } = globalThis;
  const ignored = (el) => ignore.some((sel) => el.closest(sel));
  const name = (el) => {
    const id = el.id ? `#${el.id}` : "";
    const cls = [...el.classList]
      .slice(0, 2)
      .map((c) => `.${c}`)
      .join("");
    return `${el.tagName.toLowerCase()}${id}${cls}`;
  };
  const clippedByAncestor = (el) => {
    for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
      if (getComputedStyle(a).overflowX !== "visible") return true;
    }
    return false;
  };
  const box = (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  };
  const visible = (el) => {
    const s = getComputedStyle(el);
    return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
  };
  const se = document.scrollingElement ?? document.documentElement;
  const elements = [];
  for (const el of document.body.querySelectorAll("*")) {
    if (!visible(el) || ignored(el) || clippedByAncestor(el)) continue;
    const r = el.getBoundingClientRect();
    // The 1 px clipped box of the visually-hidden recipe is not on screen.
    if (r.width <= 1 && r.height <= 1) continue;
    elements.push({ name: name(el), box: box(el) });
  }
  const pairs = [];
  for (const el of document.querySelectorAll("[data-center]")) {
    const sel = el.getAttribute("data-center");
    const child = sel ? el.querySelector(sel) : el.firstElementChild;
    if (child) pairs.push({ name: name(el), parent: box(el), child: box(child) });
  }
  for (const { parent, child, maxViewport } of center) {
    if (maxViewport !== undefined && globalThis.innerWidth > maxViewport) continue;
    for (const p of document.querySelectorAll(parent)) {
      const c = p.querySelector(child);
      if (c && visible(p) && visible(c))
        pairs.push({ name: `${name(p)} > ${child}`, parent: box(p), child: box(c) });
    }
  }
  return { scrollWidth: se.scrollWidth, clientWidth: se.clientWidth, elements, pairs };
}

// Runs in the page: apply one set or remove step. Kept free of closures over Node code.
function applyStep(step) {
  const { document } = globalThis;
  if (typeof step.set === "string")
    for (const el of document.querySelectorAll(step.set)) el.setAttribute(step.attr, step.value);
  else if (typeof step.remove === "string")
    for (const el of document.querySelectorAll(step.remove)) el.removeAttribute(step.attr);
}

// Runs in the page: document-relative boxes of every element the selector matches.
function boxesOf(selector) {
  const { document, scrollY } = globalThis;
  return [...document.querySelectorAll(selector)].map((el, i) => {
    const r = el.getBoundingClientRect();
    const id = el.id ? `#${el.id}` : "";
    return {
      name: `${selector}[${i}]${id}`,
      box: { x: r.x, y: r.y + scrollY, width: r.width, height: r.height },
    };
  });
}

/** Boxes per state for one config entry on the open page; reloads the page for every state. */
async function measureStates(page, url, entry) {
  const byName = new Map();
  for (const st of entry.states) {
    await page.goto(url, { waitUntil: "load" });
    for (const step of st.steps) {
      if (typeof step.click === "string") await page.click(step.click);
      else if (Number.isFinite(step.wait)) await page.waitForTimeout(step.wait);
      else if (typeof step.eval === "string") await page.evaluate(step.eval);
      else await page.evaluate(applyStep, step);
    }
    for (const { name, box } of await page.evaluate(boxesOf, entry.element)) {
      if (!byName.has(name)) byName.set(name, { name, boxes: [] });
      byName.get(name).boxes.push({ state: st.name, box });
    }
  }
  return [...byName.values()];
}

/** Findings for one page at one viewport, from the boxes `collect` returned. */
export function findingsFor(page, viewport, data) {
  const vp = `${viewport.width}x${viewport.height} ${viewport.orientation}`;
  const out = [];
  if (pageOverflows(data.scrollWidth, data.clientWidth)) {
    out.push({
      page,
      viewport: vp,
      kind: "page-overflow",
      element: "document",
      detail: `scrollWidth ${data.scrollWidth} > clientWidth ${data.clientWidth}`,
    });
  }
  for (const el of data.elements) {
    const spill = horizontalSpill(el.box, data.clientWidth);
    if (spill !== null) {
      out.push({
        page,
        viewport: vp,
        kind: "spill",
        element: el.name,
        detail: `${spill}px past the edge`,
      });
    }
  }
  for (const p of data.pairs) {
    const c = centring(p.parent, p.child);
    if (!c.ok) {
      out.push({
        page,
        viewport: vp,
        kind: "off-centre",
        element: p.name,
        detail: `dx ${c.dx} dy ${c.dy} inset L-R ${c.insetDelta}`,
      });
    }
  }
  return out;
}

// Puts the page in a state from the config. False when its click element isn't on the page.
async function enterState(page, state) {
  if (state.scroll === "bottom") {
    await page.evaluate(async () => {
      const { document, window } = globalThis;
      const se = document.scrollingElement ?? document.documentElement;
      while (se.scrollTop + window.innerHeight < se.scrollHeight) {
        se.scrollTop += window.innerHeight;
        await new Promise((ok) => window.requestAnimationFrame(() => window.setTimeout(ok, 50)));
      }
    });
  }
  if (state.click) {
    const el = await page.$(state.click);
    if (!el) return false;
    await el.click();
  }
  if (state.wait) await page.waitForSelector(state.wait, { timeout: 5000 });
  await page
    .waitForFunction(() => [...globalThis.document.images].every((i) => i.complete), null, {
      timeout: 5000,
    })
    .catch(() => {});
  return true;
}

async function main() {
  const { values } = parseArgs({
    options: {
      url: { type: "string" },
      dir: { type: "string" },
      path: { type: "string", multiple: true },
      config: { type: "string" },
      mode: { type: "string", default: "layout" },
      engine: { type: "string", default: "chromium" },
    },
  });
  if (!ENGINES.includes(values.engine)) {
    console.error("layout-audit: --engine is chromium, webkit or firefox");
    return 2;
  }
  if (values.mode !== "layout" && values.mode !== "states") {
    console.error("layout-audit: --mode is layout or states");
    return 2;
  }
  if (!values.url === !values.dir) {
    console.error("layout-audit: pass exactly one of --url <origin> or --dir <built-dir>");
    return 2;
  }
  const config = readConfig(values.config ? JSON.parse(await readFile(values.config, "utf8")) : {});
  const paths = values.path?.length ? values.path : config.paths.length ? config.paths : ["/"];
  if (values.mode === "states" && config.states.length === 0) {
    console.error('layout-audit: --mode states needs a config with a "states" list');
    return 2;
  }

  const engineRequire = createRequire(new URL("../packages/engine/package.json", import.meta.url));
  const playwright = engineRequire("playwright-core");
  const served = values.dir ? await serve(values.dir) : null;
  const origin = served ? served.origin : values.url.replace(/\/$/, "");
  const browser = await playwright[values.engine].launch();
  const findings = [];
  try {
    for (const viewport of allViewports()) {
      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        reducedMotion: "reduce",
        hasTouch: viewport.width < 768,
        // Firefox has no mobile emulation, so it gets the touch flag and the viewport only.
        ...(values.engine === "firefox" ? {} : { isMobile: viewport.width < 768 }),
      });
      const page = await context.newPage();
      const opts = { center: config.center, ignore: config.ignore };
      for (const p of paths) {
        if (values.mode === "states") {
          for (const entry of config.states) {
            const measured = await measureStates(page, `${origin}${p}`, entry);
            findings.push(...stateFindingsFor(p, viewport, measured, entry.states.length));
          }
          continue;
        }
        await page.goto(`${origin}${p}`, { waitUntil: "load" });
        findings.push(...findingsFor(p, viewport, await page.evaluate(collect, opts)));
        for (const state of config.pageStates) {
          await page.goto(`${origin}${p}`, { waitUntil: "load" });
          if (!(await enterState(page, state))) continue;
          const data = await page.evaluate(collect, opts);
          findings.push(...findingsFor(`${p} [${state.name}]`, viewport, data));
        }
      }
      await context.close();
    }
  } finally {
    await browser.close();
    served?.server.close();
  }
  if (findings.length === 0) {
    console.log(
      `layout-audit: ${paths.length} page(s) x ${allViewports().length} viewports, no findings`,
    );
    return 0;
  }
  console.log(formatTable(findings));
  console.log(`\nlayout-audit: ${findings.length} finding(s)`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(await main());
}
