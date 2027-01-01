import { describe, expect, it } from "vitest";
import {
  BADGE_FILL,
  DARK_TOKENS,
  LIGHT_TOKENS,
  SCROLLBAR_THUMB_ALPHA,
  SCROLLBAR_THUMB_HOVER_ALPHA,
  VIEWER_STYLE,
  scrollbarTokenCss,
  tokenCss,
  type ViewerTokens,
} from "../src/viewer-style.js";

// WCAG 2.x relative luminance and contrast ratio.
function luminance(hex: string): number {
  const n = hex.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(n.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}
// `fg` at `alpha` composited over the opaque `bg`, as a hex colour.
function over(fg: string, bg: string, alpha: number): string {
  const ch = (hex: string, i: number) => parseInt(hex.replace("#", "").slice(i, i + 2), 16);
  return (
    "#" +
    [0, 2, 4]
      .map((i) => Math.round(alpha * ch(fg, i) + (1 - alpha) * ch(bg, i)))
      .map((v) => v.toString(16).padStart(2, "0"))
      .join("")
  );
}

// Every text-on-background pair the stylesheet uses, by token name.
const TEXT_PAIRS: Array<[keyof ViewerTokens, keyof ViewerTokens]> = [
  ["fg", "bg"],
  ["fg", "surface"],
  ["fg", "surface2"],
  ["muted", "bg"],
  ["muted", "surface"],
  ["muted", "surface2"],
  ["link", "bg"],
  ["link", "surface"],
  ["danger", "bg"],
  ["danger", "surface"],
];

describe("contrast helper", () => {
  it("matches known WCAG values", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
  });
});

describe.each([
  ["light", LIGHT_TOKENS],
  ["dark", DARK_TOKENS],
])("%s tokens", (_name, tokens) => {
  it.each(TEXT_PAIRS)("%s on %s meets WCAG AA (4.5:1)", (fg, bg) => {
    expect(contrast(tokens[fg], tokens[bg])).toBeGreaterThanOrEqual(4.5);
  });

  it("focus ring meets the 3:1 non-text minimum against the page", () => {
    expect(contrast(tokens.focus, tokens.bg)).toBeGreaterThanOrEqual(3);
  });

  it.each(["bg", "surface", "surface2"] as const)(
    "scrollbar thumb meets the 3:1 non-text minimum on %s",
    (surface) => {
      const bg = tokens[surface];
      expect(contrast(over(tokens.fg, bg, SCROLLBAR_THUMB_ALPHA), bg)).toBeGreaterThanOrEqual(3);
    },
  );
});

describe("overlay colours (fixed in both schemes)", () => {
  it("badge number (white, 12 px bold) on the badge fill meets AA", () => {
    expect(contrast("#ffffff", BADGE_FILL)).toBeGreaterThanOrEqual(4.5);
  });

  it("callout text meets AA", () => {
    expect(contrast("#ffffff", "#1c1c1c")).toBeGreaterThanOrEqual(4.5);
  });
});

describe("stylesheet", () => {
  it("declares both token sets, the dark one behind prefers-color-scheme", () => {
    expect(VIEWER_STYLE).toContain(
      `:root { ${tokenCss(LIGHT_TOKENS)} ${scrollbarTokenCss(LIGHT_TOKENS)} color-scheme: light dark;`,
    );
    expect(VIEWER_STYLE).toContain(
      `@media (prefers-color-scheme: dark) { :root { ${tokenCss(DARK_TOKENS)} ${scrollbarTokenCss(DARK_TOKENS)} } }`,
    );
  });

  it("emits tokens in a fixed order", () => {
    expect(tokenCss(LIGHT_TOKENS).split(" ")[0]).toBe("--fg:");
    expect(tokenCss(DARK_TOKENS)).toMatch(/^--fg: #e8e8e8; --bg: #121212;/);
  });

  it("uses no raw page-text greys that the tokens replaced", () => {
    for (const grey of ["#888", "#777", "#999", "#555"]) {
      expect(VIEWER_STYLE).not.toContain(`color: ${grey}`);
    }
    expect(VIEWER_STYLE).not.toContain("opacity:.6");
  });

  it("shows a visible focus ring on keyboard focus", () => {
    expect(VIEWER_STYLE).toContain(":focus-visible { outline: 3px solid var(--focus);");
  });

  it("hides the skip link with a transform and reveals it on focus", () => {
    expect(VIEWER_STYLE).toContain("transform: translateY(-200%);");
    expect(VIEWER_STYLE).toContain(
      ".skip-link:focus, .skip-link:focus-visible { transform: none; }",
    );
  });
});

describe("scrollbars", () => {
  it.each([
    ["light", LIGHT_TOKENS],
    ["dark", DARK_TOKENS],
  ])("derives the three tokens from the %s text colour", (_name, tokens) => {
    expect(scrollbarTokenCss(tokens)).toBe(
      `--scrollbar-track: transparent; --scrollbar-thumb: color-mix(in srgb, ${tokens.fg} 50%, transparent); --scrollbar-thumb-hover: color-mix(in srgb, ${tokens.fg} 70%, transparent);`,
    );
    expect(SCROLLBAR_THUMB_HOVER_ALPHA).toBeGreaterThan(SCROLLBAR_THUMB_ALPHA);
  });

  it("sets the standard properties on the root and every element", () => {
    expect(VIEWER_STYLE).toContain(
      ":root, * { scrollbar-width: thin; scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track); }",
    );
  });

  it("falls back to a 12px webkit bar where scrollbar-color is unsupported", () => {
    const start = VIEWER_STYLE.indexOf("@supports not (scrollbar-color: auto) {");
    expect(start).toBeGreaterThan(0);
    const fallback = VIEWER_STYLE.slice(start, VIEWER_STYLE.indexOf("@media", start));
    expect(fallback).toContain("* { scrollbar-width: auto; }");
    expect(fallback).toContain("::-webkit-scrollbar { width: 12px; height: 12px; }");
    expect(fallback).toContain("::-webkit-scrollbar-track { background: var(--scrollbar-track); }");
    expect(fallback).toContain(
      "::-webkit-scrollbar-thumb { background: var(--scrollbar-thumb); border: 3px solid transparent; background-clip: content-box; border-radius: 6px; }",
    );
    expect(fallback).toContain(
      "::-webkit-scrollbar-thumb:hover { background: var(--scrollbar-thumb-hover); background-clip: content-box; }",
    );
  });

  it("hands the bar back to the system under forced colours or more contrast, after the custom rule", () => {
    const reset =
      "@media (forced-colors: active), (prefers-contrast: more) { :root, * { scrollbar-width: auto; scrollbar-color: auto; } }";
    expect(VIEWER_STYLE).toContain(reset);
    expect(VIEWER_STYLE.indexOf(reset)).toBeGreaterThan(VIEWER_STYLE.indexOf(":root, * {"));
  });

  it("never hides a scrollbar", () => {
    expect(VIEWER_STYLE).not.toMatch(/scrollbar-width:\s*none/);
    expect(VIEWER_STYLE).not.toMatch(
      /::-webkit-scrollbar[\w-]*(?::[\w-]+)?\s*\{[^}]*display:\s*none/,
    );
  });
});

describe("call-outs without a mouse", () => {
  it("shows the callout on keyboard focus and when pinned by a tap, and hides it after Escape", () => {
    expect(VIEWER_STYLE).toContain(".sd-ann:focus-within .sd-callout");
    expect(VIEWER_STYLE).toContain(".sd-ann.sd-open .sd-callout");
    const reveal = VIEWER_STYLE.indexOf(".sd-ann.sd-open .sd-arrow { display: block; }");
    const dismissed = VIEWER_STYLE.indexOf(
      ".sd-ann.sd-dismissed .sd-callout, .sd-ann.sd-dismissed .sd-arrow { display: none; }",
    );
    // same specificity, so the dismissed rule must come later to win
    expect(reveal).toBeGreaterThan(0);
    expect(dismissed).toBeGreaterThan(reveal);
  });

  it("draws a two-tone focus ring on the halo, readable on light and dark screenshots", () => {
    expect(VIEWER_STYLE).toContain(
      ".sd-halo:focus-visible { outline: 2px solid #fff; outline-offset: 0; box-shadow: 0 0 0 5px #0b57d0;",
    );
    expect(contrast("#0b57d0", "#ffffff")).toBeGreaterThanOrEqual(3);
  });

  it("gives halo and badge a touch target of at least 44 px", () => {
    expect(VIEWER_STYLE).toContain("width: max(100%, 44px); height: max(100%, 44px)");
    // badge: 22 px content + 2 x 6 px padding wide, 22 px tall; the hit area adds 11 px per side
    expect(VIEWER_STYLE).toContain(
      '.sd-badge::before { content: ""; position: absolute; inset: -11px; }',
    );
    expect(22 + 2 * 11).toBeGreaterThanOrEqual(44);
  });
});

describe("motion", () => {
  it("animates only opacity (no box-shadow, size or position keyframes)", () => {
    const frames = VIEWER_STYLE.match(/@keyframes [\w-]+ \{(.*?\} )+\}/g) ?? [];
    expect(frames.length).toBeGreaterThan(0);
    for (const f of frames) {
      const props = [...f.matchAll(/\{ ([a-z-]+):/g)].map((m) => m[1]);
      expect(new Set(props)).toEqual(new Set(["opacity"]));
    }
    expect(VIEWER_STYLE).not.toMatch(/transition:\s*(box-shadow|width|height|top|left|margin)/);
  });

  it("stops the pulse under prefers-reduced-motion", () => {
    expect(VIEWER_STYLE).toContain(
      "@media (prefers-reduced-motion: reduce) { .sd-halo::after { animation: none; opacity: 0; } }",
    );
  });
});

describe("mobile", () => {
  it("breaks long ids and code so a 390 px page does not scroll sideways", () => {
    expect(VIEWER_STYLE).toContain(
      ".sd-id, .md code, .shot-missing code { overflow-wrap: anywhere; }",
    );
  });

  it("tightens the page padding and stacks flow cards on narrow screens", () => {
    expect(VIEWER_STYLE).toMatch(
      /@media \(max-width: 600px\) \{\s*body \{ padding: 1rem; \}[^@]*\.flow-grid \{ grid-template-columns: 1fr; \}/,
    );
  });

  it("gives header links, disclosures and Retry a 44 px touch target", () => {
    expect(VIEWER_STYLE).toContain(
      ".flow-nav a { display: inline-flex; align-items: center; min-height: 44px;",
    );
    expect(VIEWER_STYLE).toContain("summary { padding: 10px 0; min-height: 44px;");
    expect(VIEWER_STYLE).toMatch(/button\.shot-retry \{[^}]*min-height: 44px; min-width: 44px;/);
  });
});

describe("no layout shift between states", () => {
  const rule = (sel: string) => {
    const m = VIEWER_STYLE.match(
      new RegExp(`(?:^|[\\s}])${sel.replace(/[.[\]]/g, "\\$&")} \\{([^}]*)\\}`),
    );
    return m ? m[1]! : "";
  };

  it("overlays the screenshot error inside the reserved box", () => {
    expect(rule(".shot")).toContain("position: relative");
    expect(rule(".shot-error")).toContain("position: absolute; inset: 0;");
    expect(rule(".shot-error[hidden]")).toContain("display: none");
  });

  it("holds the same floor for an unsized screenshot while loading and after failing", () => {
    expect(VIEWER_STYLE).toContain(
      ".shot.is-loading img:not([height]), .shot.is-broken img:not([height]) { min-height: 160px; }",
    );
  });

  it("keeps a failed index thumbnail as tall as the image it replaces", () => {
    // 130 px image plus its 1 px border; the placeholder's padding must fit inside that box.
    expect(rule(".flow-card img")).toMatch(/height: 130px;.*border-bottom: 1px/);
    expect(rule(".flow-card .thumb-missing")).toContain(
      "box-sizing: border-box; min-height: 131px;",
    );
  });

  it("gives Retry a fixed width, so its working label never resizes it", () => {
    expect(rule("button.shot-retry")).toMatch(/width: \d+ch;/);
  });

  it("stacks every copy label in one grid cell and only toggles visibility", () => {
    expect(rule(".sd-copy")).toContain("display: inline-grid");
    expect(rule(".sd-copy-label")).toContain("grid-area: 1 / 1; visibility: hidden;");
    expect(VIEWER_STYLE).not.toMatch(/\.sd-copy[^{]*\{[^}]*display: none(?! !important)/);
  });
});

describe("print", () => {
  const print = VIEWER_STYLE.slice(VIEWER_STYLE.indexOf("@media print"));

  it("has a print block that hides page chrome and the screen-positioned overlay", () => {
    expect(print).toContain(
      ".skip-link, .site-header, .sd-ann, .shot-error { display: none !important; }",
    );
  });

  it("prints black on white whatever the screen scheme", () => {
    expect(print).toContain("--fg: #000000; --bg: #ffffff;");
    expect(print).toContain("color-scheme: light;");
    // after the dark block, so it wins in print
    expect(VIEWER_STYLE.indexOf("@media print")).toBeGreaterThan(
      VIEWER_STYLE.indexOf("@media (prefers-color-scheme: dark)"),
    );
  });

  it("keeps a figure on one page and a step heading with its figure", () => {
    expect(print).toContain(".shot-figure { break-inside: avoid; }");
    expect(print).toContain("h2, .id-row { break-after: avoid; }");
  });
});
