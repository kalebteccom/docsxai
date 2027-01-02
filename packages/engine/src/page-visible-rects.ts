// In-page measurement behind `BrowserDriver.boundingBox` and selector redactions.
//
// `visibleRects` runs inside the page (Playwright serializes it), so it must stay self-contained:
// no imports of values, no references to module scope. The DOM lib isn't in this package's
// TypeScript config, so the few DOM shapes it touches are declared locally.

import { type BoundingBox } from "./doc-pack.js";

interface DomRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
interface DomElement {
  getBoundingClientRect(): DomRect;
  parentElement: DomElement | null;
  ownerDocument: {
    defaultView: {
      innerWidth: number;
      innerHeight: number;
      devicePixelRatio: number;
      getComputedStyle(el: unknown): { overflow: string; overflowX: string; overflowY: string };
    };
  };
}

/**
 * The part of each element the screenshot shows, in screenshot pixels: its rect cut to the viewport
 * and to every ancestor that clips its overflow. Takes one element or a list. Elements with nothing
 * in view are left out, and so is a rect that lies inside the one kept before it (a match nested in
 * another match).
 *
 * `getBoundingClientRect` + innerWidth/Height are CSS pixels; `page.screenshot()` produces a
 * *device-pixel* image (CSS × devicePixelRatio, e.g. ~2× on a Retina/zoomed Chrome attached over
 * CDP). The viewer scales the bbox by clientWidth/naturalWidth where naturalWidth is the PNG's
 * device-pixel width, so the rects must be in that same device-pixel space. dpr === 1 (headless
 * default) is a no-op.
 */
export function visibleRects(arg: unknown): BoundingBox[] {
  const elements = (Array.isArray(arg) ? arg : [arg]) as DomElement[];
  // What is left visible inside an element, kept so that matches sharing ancestors measure them once.
  const clips = new Map<DomElement, DomRect>();
  const clipInside = (start: DomElement): DomRect => {
    const view = start.ownerDocument.defaultView;
    const chain: DomElement[] = [];
    let cur: DomElement | null = start;
    while (cur && !clips.has(cur)) {
      chain.push(cur);
      cur = cur.parentElement;
    }
    let clip: DomRect = (cur && clips.get(cur)) || {
      left: 0,
      top: 0,
      right: view.innerWidth,
      bottom: view.innerHeight,
    };
    for (const el of chain.reverse()) {
      const cs = view.getComputedStyle(el);
      if (cs.overflow !== "visible" || cs.overflowX !== "visible" || cs.overflowY !== "visible") {
        const r = el.getBoundingClientRect();
        clip = {
          left: Math.max(clip.left, r.left),
          top: Math.max(clip.top, r.top),
          right: Math.min(clip.right, r.right),
          bottom: Math.min(clip.bottom, r.bottom),
        };
      }
      clips.set(el, clip);
    }
    return clip;
  };

  const out: BoundingBox[] = [];
  let last: DomRect | undefined;
  for (const el of elements) {
    const view = el.ownerDocument.defaultView;
    const r = el.getBoundingClientRect();
    const clip = el.parentElement
      ? clipInside(el.parentElement)
      : { left: 0, top: 0, right: view.innerWidth, bottom: view.innerHeight };
    const left = Math.max(r.left, clip.left);
    const top = Math.max(r.top, clip.top);
    const right = Math.min(r.right, clip.right);
    const bottom = Math.min(r.bottom, clip.bottom);
    if (right <= left || bottom <= top) continue;
    if (
      last &&
      left >= last.left &&
      top >= last.top &&
      right <= last.right &&
      bottom <= last.bottom
    ) {
      continue;
    }
    last = { left, top, right, bottom };
    const dpr = view.devicePixelRatio || 1;
    out.push({
      x: left * dpr,
      y: top * dpr,
      width: (right - left) * dpr,
      height: (bottom - top) * dpr,
    });
  }
  return out;
}
