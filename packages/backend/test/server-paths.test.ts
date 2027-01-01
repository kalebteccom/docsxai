import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serverPathHider } from "../src/server-paths.js";

let dir = "";
let hide: (text: string) => string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "docsxai-paths-"));
  hide = serverPathHider(dir);
});
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("serverPathHider", () => {
  it("names the temp workspace, by either of its paths, and keeps what is below it", () => {
    expect(hide(`no page in ${dir}/docs/f`)).toBe("no page in [workspace]/docs/f");
    expect(hide(`open '${fs.realpathSync(dir)}/a.png'`)).toBe("open '[workspace]/a.png'");
  });

  it.each([
    ["render: spawn /opt/acme/viewer EACCES", "render: spawn [path] EACCES"],
    [
      "Cannot find package 'x' imported from /srv/plugins/acme/index.js",
      "Cannot find package 'x' imported from [path]",
    ],
    ["open '/srv/my plugins/a.json'", "open '[path]'"],
    ["at file:///srv/a.mjs:3", "at [path]"],
    ["spawn //opt/acme/v EACCES", "spawn [path] EACCES"],
    ["open /srv/a,b/c.json", "open [path]"],
    ["open C:\\Users\\acme\\a.json", "open [path]"],
  ])("hides %j", (text, hidden) => {
    expect(hide(text)).toBe(hidden);
  });

  it.each([
    "published to confluence:https://acme.atlassian.net/wiki space 42: 1 created",
    "GET https://example.com:8443/a/b failed: 404",
    "confluence: POST /wiki/api/v2/pages failed: 403",
    "see https://example.com/g/-/tree/main",
    "documented 3 flows in docs/f, 0 drifted",
    "sharepoint:https://graph.microsoft.com/v1.0/drives/d/Docs/site",
  ])("leaves %j alone", (text) => {
    expect(hide(text)).toBe(text);
  });
});
