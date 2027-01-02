// Keystone for selector redactions: real Chromium, the real driver.
//
// Claims: every visible match of a selector is masked, also when the first match is hidden; a match
// that shows up shortly after the capture starts is waited for; the rest of the page is not
// masked; a selector that does not parse leaves no file.
//
// Needs Chromium (see keystone.test.ts); skips without it.

import { existsSync, promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PNG } from "pngjs";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { launchPlaywrightSession, type PlaywrightSession } from "../src/playwright-driver.js";

let chromiumAvailable = false;
try {
  chromiumAvailable = existsSync(chromium.executablePath());
} catch {
  chromiumAvailable = false;
}

const ROW = "position:absolute;left:0;width:100px;height:20px;background:#fff";
const PAGE = `<body style="margin:0;background:#fff">
  <div class="secret" style="${ROW};top:0;display:none">hidden</div>
  <div class="secret" style="${ROW};top:40px"></div>
  <div class="secret" style="${ROW};top:80px"></div>
  <div class="open" style="${ROW};top:120px"></div>
  <div class="late" id="late" style="${ROW};top:160px;visibility:hidden"></div>
</body>`;

describe.skipIf(!chromiumAvailable)("keystone, selector redactions", () => {
  let tmp = "";
  let session: PlaywrightSession;
  beforeAll(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "docsxai-keystone-redactions-"));
    session = await launchPlaywrightSession({ docPackRoot: tmp });
  }, 120_000);
  afterAll(async () => {
    await session.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }, 120_000);
  beforeEach(async () => {
    await session.page.setContent(PAGE);
  });

  async function masked(selector: string): Promise<(y: number) => boolean> {
    await session.driver.screenshot("shot.png", [{ selector, style: "box" }]);
    const png = PNG.sync.read(await fs.readFile(path.join(tmp, "shot.png")));
    return (y) => png.data[(y * png.width + 50) * 4] === 0;
  }

  it("masks every visible match when the first one is hidden", async () => {
    const at = await masked(".secret");
    expect([50, 90].map(at)).toEqual([true, true]);
    expect([10, 70, 130].map(at)).toEqual([false, false, false]);
  }, 60_000);

  it("writes nothing for a selector that does not parse", async () => {
    await expect(
      session.driver.screenshot("bad.png", [{ selector: "div[", style: "box" }]),
    ).rejects.toMatchObject({ name: "RedactionError" });
    await expect(fs.access(path.join(tmp, "bad.png"))).rejects.toThrow();
  }, 60_000);

  it("waits for a match that becomes visible shortly after", async () => {
    await session.page.evaluate(() => {
      const page = globalThis as unknown as {
        document: { getElementById(id: string): { style: { visibility: string } } };
      };
      setTimeout(() => (page.document.getElementById("late").style.visibility = "visible"), 200);
    });
    const at = await masked(".late");
    expect(at(170)).toBe(true);
  }, 60_000);
});
