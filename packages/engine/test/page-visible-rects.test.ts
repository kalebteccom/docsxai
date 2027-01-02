// visibleRects runs in the page, but it only touches a few DOM members, so it can be driven here with
// stand-ins. The real-browser behaviour is covered by keystone-redactions.test.ts.

import { describe, expect, it } from "vitest";
import { visibleRects } from "../src/page-visible-rects.js";

interface FakeElement {
  parentElement: FakeElement | null;
  overflow: string;
  measured: number;
}
const view = {
  innerWidth: 800,
  innerHeight: 600,
  devicePixelRatio: 1,
  getComputedStyle: (el: FakeElement) => ({
    overflow: el.overflow,
    overflowX: el.overflow,
    overflowY: el.overflow,
  }),
};
function element(
  [left, top, right, bottom]: [number, number, number, number],
  parentElement: FakeElement | null = null,
  overflow = "visible",
  defaultView: typeof view = view,
): FakeElement {
  const el = {
    parentElement,
    overflow,
    measured: 0,
    ownerDocument: { defaultView },
    getBoundingClientRect(): Record<string, number> {
      el.measured++;
      return { left, top, right, bottom };
    },
  };
  return el;
}

describe("visibleRects", () => {
  it("measures every element, or a single one", () => {
    const a = element([10, 10, 30, 20]);
    const b = element([10, 40, 30, 50]);
    expect(visibleRects([a, b])).toEqual([
      { x: 10, y: 10, width: 20, height: 10 },
      { x: 10, y: 40, width: 20, height: 10 },
    ]);
    expect(visibleRects(a)).toEqual([{ x: 10, y: 10, width: 20, height: 10 }]);
  });

  it("cuts to clipping ancestors and the viewport, and leaves out what is not in view", () => {
    const scroller = element([0, 0, 100, 100], null, "auto");
    const partly = element([50, 90, 150, 120], scroller);
    const scrolledAway = element([0, 200, 50, 220], scroller);
    const offScreen = element([0, 700, 50, 720]);
    expect(visibleRects([partly, scrolledAway, offScreen])).toEqual([
      { x: 50, y: 90, width: 50, height: 10 },
    ]);
  });

  it("scales to device pixels", () => {
    const el = element([10, 10, 30, 20], null, "visible", { ...view, devicePixelRatio: 2 });
    expect(visibleRects([el])).toEqual([{ x: 20, y: 20, width: 40, height: 20 }]);
  });

  it("gives nested matches one rect and measures a shared ancestor once", () => {
    const scroller = element([0, 0, 800, 600], null, "hidden");
    const outer = element([0, 0, 100, 100], scroller);
    const nested = element([10, 10, 20, 20], outer);
    const rows = Array.from({ length: 50 }, (_, i) =>
      element([200, i * 10, 300, i * 10 + 8], scroller),
    );
    expect(visibleRects([outer, nested, ...rows])).toHaveLength(51);
    expect(scroller.measured).toBe(1);
  });
});
