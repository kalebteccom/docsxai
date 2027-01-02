// Publisher suite against the in-process fake Graph server: idempotent re-push (zero writes),
// targeted update on a prose change, images attached, the bearer token absent from every log
// line and error, the exact capability declaration, and the load through the real plugin runtime.

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AdfMark,
  type AdfNode,
  type AdfProjection,
  type PluginLogger,
  type PublisherContext,
  markdownToAdf,
  projectDocPackToAdf,
  resolvePlugins,
} from "@docsxai/engine";
import { adfToMarkdown, safeName, singleLine, titleLine } from "../src/adf-markdown.js";
import {
  GRAPH_HOSTS,
  GraphClient,
  type GraphClientOptions,
  SHAREPOINT_DOMAINS,
  assertGraphBaseUrl,
  isDownloadUrl,
  readBoundedText,
} from "../src/graph-client.js";
import { MAX_IMAGE_BYTES } from "../src/read-file.js";
import {
  MANIFEST_FILE,
  createSharePointPublisher,
  isSharePointUrl,
  maskToken,
  parseConfig,
} from "../src/publisher.js";
import { type FakeGraph, startFakeGraph } from "./fake-graph.js";
import {
  PNG_A,
  PNG_B,
  capture,
  makeWorkspace as makeWorkspaceIn,
  removeWorkspaces,
} from "../../../scripts/publisher-test-support.js";

const makeWorkspace = () => makeWorkspaceIn("sharepoint");

/** The fake Graph server is plain http on loopback, which the publisher refuses unless told otherwise. */
const LOOPBACK = { allowLoopbackHttp: true } as const;

/** Every host the code can reach: the Graph endpoints and the SharePoint download domains. */
const ALL_CAPABILITIES = [
  "egress:graph.microsoft.com",
  "egress:graph.microsoft.us",
  "egress:microsoftgraph.chinacloudapi.cn",
  "egress:graph.microsoft.de",
  "egress:*.sharepoint.com",
  "egress:*.sharepoint.us",
  "egress:*.sharepoint.cn",
  "egress:*.sharepoint.de",
];

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TOKEN = "eyJ0eXAi.fake-graph-bearer-token.sig123";

let server: FakeGraph;

beforeAll(() => {
  process.env["SHAREPOINT_TOKEN"] = TOKEN;
});
afterAll(async () => {
  delete process.env["SHAREPOINT_TOKEN"];
  await removeWorkspaces();
});
beforeEach(async () => {
  server = await startFakeGraph(TOKEN);
});
afterEach(async () => {
  await server.close();
});

function makeCtx(
  workspaceDir: string,
  projection: AdfProjection,
  log: PluginLogger,
  extraConfig: Record<string, unknown> = {},
): PublisherContext {
  return {
    workspaceDir,
    projection,
    artifactsDir: workspaceDir,
    config: { drive_id: "b!drive-1", graph_base_url: server.baseUrl, ...extraConfig },
    secretsEnv: { token: "SHAREPOINT_TOKEN" },
    log,
  };
}

function text(file: string): string {
  return server.files.get(file)!.data.toString("utf8");
}

describe("sharepoint publisher: idempotency (fake Graph)", () => {
  it("pushes a single-mode pack twice: the second push performs zero writes", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    const publisher = createSharePointPublisher(LOOPBACK);
    const { log } = capture();

    const run1 = await publisher.publish(makeCtx(dir, projection, log));
    expect(run1.ok).toBe(true);
    expect(run1.pages.map((p) => [p.section, p.action])).toEqual([["project", "created"]]);
    expect(run1.pages[0]!.url).toContain("docsxai/index.md");
    expect(server.writes).toBe(5); // 2 images + index.md + manifest before and after
    expect([...server.files.keys()].sort()).toEqual([
      `docsxai/${MANIFEST_FILE}`,
      "docsxai/images/checkout--step-1.png",
      "docsxai/images/login--step-1.png",
      "docsxai/index.md",
    ]);

    const writesAfterRun1 = server.writes;
    const run2 = await publisher.publish(makeCtx(dir, projection, log));
    expect(run2.pages.map((p) => p.action)).toEqual(["unchanged"]);
    expect(run2.pages[0]!.id).toBe(run1.pages[0]!.id);
    expect(run2.pages[0]!.url).toBe(run1.pages[0]!.url);
    expect(server.writes).toBe(writesAfterRun1);
  });

  it("a prose change in one flow rewrites that page and the manifest only", async () => {
    const dir = await makeWorkspace();
    const publisher = createSharePointPublisher(LOOPBACK);
    const options = { mode: "page-tree" as const, title: "Shop docs" };
    const { log } = capture();

    const first = await projectDocPackToAdf({ workspaceDir: dir, options });
    const run1 = await publisher.publish(makeCtx(dir, first, log, { title_prefix: "[Docs] " }));
    expect(run1.pages.map((p) => [p.section, p.action])).toEqual([
      ["project", "created"],
      ["checkout", "created"],
      ["login", "created"],
    ]);
    expect(text("docsxai/index.md")).toMatch(/^# \\\[Docs\\\] Shop docs\n/);
    const baseline = server.writes;
    expect(baseline).toBe(7); // 2 images + 3 pages + manifest before and after

    await fs.writeFile(
      path.join(dir, "docs", "checkout", "step-1.md"),
      "Go to **checkout** with new copy.\n",
      "utf8",
    );
    const second = await projectDocPackToAdf({ workspaceDir: dir, options });
    const run2 = await publisher.publish(makeCtx(dir, second, log, { title_prefix: "[Docs] " }));
    expect(run2.pages.map((p) => [p.section, p.action])).toEqual([
      ["project", "unchanged"],
      ["checkout", "updated"],
      ["login", "unchanged"],
    ]);
    expect(server.writes - baseline).toBe(3); // checkout.md + manifest before and after
    expect(text("docsxai/checkout.md")).toContain("with new copy.");

    const settled = server.writes;
    const run3 = await publisher.publish(makeCtx(dir, second, log, { title_prefix: "[Docs] " }));
    expect(run3.pages.map((p) => p.action)).toEqual(["unchanged", "unchanged", "unchanged"]);
    expect(server.writes).toBe(settled);
  });

  it("a changed screenshot re-uploads that image and its page only", async () => {
    const dir = await makeWorkspace();
    const publisher = createSharePointPublisher(LOOPBACK);
    const { log } = capture();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    await publisher.publish(makeCtx(dir, projection, log));
    const baseline = server.writes;

    await fs.writeFile(
      path.join(dir, "docs", "login", "burned", "step-1.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]),
    );
    const changed = await projectDocPackToAdf({ workspaceDir: dir });
    const run2 = await publisher.publish(makeCtx(dir, changed, log));
    expect(run2.pages.map((p) => p.action)).toEqual(["updated"]);
    expect(server.writes - baseline).toBe(3); // one image + manifest twice, index.md bytes are identical
  });
});

describe("sharepoint publisher: images", () => {
  it("uploads each screenshot byte for byte and links it from the page", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    await createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, capture().log));

    expect(server.files.get("docsxai/images/checkout--step-1.png")!.data.equals(PNG_A)).toBe(true);
    expect(server.files.get("docsxai/images/login--step-1.png")!.data.equals(PNG_B)).toBe(true);
    expect(server.files.get("docsxai/images/login--step-1.png")!.contentType).toBe("image/png");
    const page = text("docsxai/index.md");
    expect(page).toContain("![checkout--step-1.png](images/checkout--step-1.png)");
    expect(page).toContain("![login--step-1.png](images/login--step-1.png)");
    expect(page).toContain("Go to **checkout**.");
  });

  it("targets the site's default library and a nested folder when site_id and folder are set", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    const config = {
      drive_id: undefined,
      site_id: "contoso.sharepoint.com,1,2",
      folder: "Docs/App",
    };
    const result = await createSharePointPublisher(LOOPBACK).publish(
      makeCtx(dir, projection, capture().log, config),
    );
    expect(result.target).toContain("sites/");
    expect(server.files.has("Docs/App/index.md")).toBe(true);
  });
});

describe("sharepoint publisher: token handling", () => {
  it("sends the token as a bearer header and keeps it out of logs and results", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    const { log, lines } = capture();

    const result = await createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, log));
    expect(server.authHeaders.length).toBeGreaterThan(0);
    expect(server.authHeaders.every((h) => h === `Bearer ${TOKEN}`)).toBe(true);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    for (const file of server.files.values())
      expect(file.data.toString("latin1")).not.toContain(TOKEN);
  });

  it("masks the token as <SHAREPOINT_TOKEN> when the server echoes it in an error", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    const { log, lines } = capture();
    server.failEchoingToken = true;

    let message = "";
    try {
      await createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, log));
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("HTTP 500");
    expect(message).toContain("<SHAREPOINT_TOKEN>");
    expect(message).not.toContain(TOKEN);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).not.toContain(TOKEN);
  });

  it("names the missing variable, never a value, when the token is not set", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    const ctx = makeCtx(dir, projection, capture().log);
    ctx.secretsEnv = { token: "SHAREPOINT_ABSENT_TOKEN" };
    await expect(createSharePointPublisher(LOOPBACK).publish(ctx)).rejects.toThrow(
      "set SHAREPOINT_ABSENT_TOKEN",
    );
    expect(server.writes).toBe(0);
  });

  it("requires a drive or a site", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    const ctx = makeCtx(dir, projection, capture().log);
    ctx.config = { graph_base_url: server.baseUrl };
    await expect(createSharePointPublisher(LOOPBACK).publish(ctx)).rejects.toThrow(
      "drive_id or config.site_id",
    );
  });
});

describe("adf to markdown", () => {
  it("reproduces the engine's markdown subset", () => {
    const source = [
      "Use **bold**, *em* and `code` with a [link](https://example.com/a).",
      "- first\n- second",
      "1. one\n2. two",
      "```\nnpm run build\n```",
    ].join("\n\n");
    const md = adfToMarkdown({ version: 1, type: "doc", content: markdownToAdf(source) });
    expect(md).toBe(source);
  });
});

const para = (...content: AdfNode[]): AdfNode => ({ type: "paragraph", content });
const txt = (text: string, ...marks: AdfMark[]): AdfNode => ({
  type: "text",
  text,
  ...(marks.length > 0 ? { marks } : {}),
});
const render = (...content: AdfNode[]): string =>
  adfToMarkdown({ version: 1, type: "doc", content });
const linked = (text: string, href: unknown): AdfNode =>
  txt(text, { type: "link", attrs: { href } });

describe("adf to markdown: injection", () => {
  it.each([
    ["a`b``c", "```a`b``c```"],
    ["`x", "`` `x ``"],
    ["x`", "`` x` ``"],
    [" a ", "`  a  `"],
    ["plain", "`plain`"],
    ["line one\n\nline two", "`line one  line two`"],
  ])("a code span of %j is %j", (text, expected) => {
    expect(render(para(txt(text, { type: "code" })))).toBe(expected);
  });

  it("drops an empty code span", () => {
    expect(render(para(txt("", { type: "code" }), txt("after")))).toBe("after");
  });

  it.each([
    "javascript:alert(1)",
    "  JavaScript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    "//evil.example.com/x",
    "/relative/path",
    "ftp://example.com/x",
    "\u0001javascript:alert(1)",
    42,
    undefined,
  ])("keeps the text and drops a link to %j", (href) => {
    expect(render(para(linked("click", href)))).toBe("click");
  });

  it("keeps http, https and mailto links, in any letter case", () => {
    expect(render(para(linked("a", "https://example.com/a")))).toBe("[a](https://example.com/a)");
    expect(render(para(linked("a", "HTTP://example.com/a")))).toBe("[a](HTTP://example.com/a)");
    expect(render(para(linked("m", "mailto:docs@example.com")))).toBe(
      "[m](mailto:docs@example.com)",
    );
  });

  it("percent-encodes parentheses, whitespace, brackets, quotes and angle brackets in a target", () => {
    expect(render(para(linked("t", "https://e.com/a)b c")))).toBe("[t](https://e.com/a%29b%20c)");
    expect(render(para(linked("t", "https://e.com/(a)")))).toBe("[t](https://e.com/%28a%29)");
    expect(render(para(linked("t", 'https://e.com/<x>[y]"z"\\')))).toBe(
      "[t](https://e.com/%3Cx%3E%5By%5D%22z%22%5C)",
    );
    expect(render(para(linked("t", "https://e.com/a\nb")))).toBe("[t](https://e.com/a%0Ab)");
  });

  it("escapes brackets in link text, so the text cannot end the link or start another", () => {
    expect(render(para(linked("a](https://evil.example.com)[b", "https://e.com/")))).toBe(
      "[a\\](https://evil.example.com)\\[b](https://e.com/)",
    );
  });

  it("escapes a trailing ! so text before a link cannot become an image", () => {
    const href = "https://e.com/x.png";
    expect(render(para(txt("Look!"), linked("t", href)))).toBe("Look\\![t](https://e.com/x.png)");
    expect(render(para(txt("Look!"), txt(""), linked("t", href)))).toBe(
      "Look\\![t](https://e.com/x.png)",
    );
    expect(render(para(txt("a!", { type: "strong" }), linked("t", href)))).toBe(
      "**a!**[t](https://e.com/x.png)",
    );
    // No link follows, so the text stays as written.
    expect(render(para(txt("Done!")))).toBe("Done!");
    expect(render(para(txt("Hi!"), txt(" there")))).toBe("Hi! there");
    expect(render(para(txt("Hi!"), linked("t", "javascript:alert(1)")))).toBe("Hi!t");
  });

  it.each([
    [0, "# t"],
    [-3, "# t"],
    [1, "# t"],
    [6, "###### t"],
    [7, "###### t"],
    [99, "###### t"],
    [2.7, "## t"],
    ["4", "#### t"],
    ["abc", "## t"],
    [undefined, "## t"],
    [null, "## t"],
  ])("a heading of level %j renders as %j", (level, expected) => {
    expect(render({ type: "heading", attrs: { level }, content: [txt("t")] })).toBe(expected);
  });

  it("keeps a heading and a list item on one line", () => {
    expect(render({ type: "heading", attrs: { level: 2 }, content: [txt("a\n# b")] })).toBe(
      "## a \\# b",
    );
    expect(
      render({
        type: "bulletList",
        content: [{ type: "listItem", content: [para(txt("a\n- b"))] }],
      }),
    ).toBe("- a \\- b");
  });

  it("lengthens a code fence past any fence inside the code", () => {
    const block = (code: string) => render({ type: "codeBlock", content: [txt(code)] });
    expect(block("plain")).toBe("```\nplain\n```");
    expect(block("a\n```\nb")).toBe("````\na\n```\nb\n````");
    expect(block("a\n````\n<script>")).toBe("`````\na\n````\n<script>\n`````");
  });

  it("escapes brackets and backslashes in alt text and keeps it on one line", () => {
    const alt = "x](javascript:alert(1)) \n![y\\";
    expect(render({ type: "mediaSingle", content: [{ type: "media", attrs: { alt } }] })).toBe(
      "![x\\](javascript:alert(1))  !\\[y\\\\](images/x-javascript-alert-1-y)",
    );
  });

  it("escapes characters that open a block at the head of a line", () => {
    expect(render(para(txt("# h\n- x\n+ y\n1. z\n2) w\n=== \n<b>hi</b> | a | b")))).toBe(
      "\\# h\n\\- x\n\\+ y\n1\\. z\n2\\) w\n\\=== \n\\<b\\>hi\\</b\\> \\| a \\| b",
    );
  });

  it("titleLine and singleLine put a title on one escaped line", () => {
    expect(singleLine("a\r\nb\u2028c\u0007d")).toBe("a b c d");
    expect(titleLine("  Docs\n# two\n\n![x](y)  ")).toBe("# Docs # two !\\[x\\](y)");
  });
});

describe("sharepoint publisher: log lines", () => {
  /** A line `singleLine` would change holds a newline or another control character. */
  const hasControls = (line: string): boolean => singleLine(line) !== line;

  it("logs a section name on one line, without control characters", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({
      workspaceDir: dir,
      options: { mode: "page-tree" },
    });
    projection.documents[1]!.section = "check\nINFO fake\u2028out\u0007\u009b";
    const { log, lines } = capture();
    await createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, log));
    const line = lines.find((l) => l.startsWith('section "check'));
    expect(line).toBe('section "check INFO fake out ": created (docsxai/check-INFO-fake-out.md)');
    expect(lines.filter(hasControls)).toEqual([]);
  });

  it("escapes a double quote in a section name so the quoting holds", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({
      workspaceDir: dir,
      options: { mode: "page-tree" },
    });
    projection.documents[1]!.section = 'say "hi" now';
    const { log, lines } = capture();
    await createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, log));
    expect(lines).toContain('section "say \\"hi\\" now": created (docsxai/say-hi-now.md)');
  });

  it.skipIf(process.platform === "win32")(
    "quotes an attachment path with a newline and a quote in a read error, on one line",
    async () => {
      const dir = await makeWorkspace();
      const link = path.join(dir, "docs", "checkout", "burned", 'x"\ny.png');
      await fs.symlink(path.join(dir, "docs", "login", "burned", "step-1.png"), link);
      const projection = await projectDocPackToAdf({ workspaceDir: dir });
      projection.documents[0]!.attachments[0]!.sourcePath = link;
      const { log, lines } = capture();
      const error = await createSharePointPublisher(LOOPBACK)
        .publish(makeCtx(dir, projection, log))
        .catch((e: Error) => e);
      const message = (error as Error).message;
      expect(message).toContain('x\\" y.png" is a symlink');
      expect(hasControls(message)).toBe(false);
      expect(lines.filter(hasControls)).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports a path-escape error on one line when the source path holds a newline",
    async () => {
      const dir = await makeWorkspace();
      const outside = await makeWorkspace();
      const file = path.join(outside, "a\nb.png");
      await fs.writeFile(file, PNG_A);
      const projection = await projectDocPackToAdf({ workspaceDir: dir });
      projection.documents[0]!.attachments[0]!.sourcePath = file;
      const { log, lines } = capture();
      const error = await createSharePointPublisher(LOOPBACK)
        .publish(makeCtx(dir, projection, log))
        .catch((e: Error) => e);
      expect((error as Error).message).toMatch(/escapes workspace root/);
      expect(hasControls((error as Error).message)).toBe(false);
      expect(lines.filter(hasControls)).toEqual([]);
      expect(lines.length).toBeGreaterThan(0);
    },
  );

  it("quotes a section name on one line in a collision error", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({
      workspaceDir: dir,
      options: { mode: "page-tree" },
    });
    projection.documents[1]!.section = "a\nb";
    projection.documents[2]!.section = "a b";
    const { log, lines } = capture();
    const error = await createSharePointPublisher(LOOPBACK)
      .publish(makeCtx(dir, projection, log))
      .catch((e: Error) => e);
    expect((error as Error).message).toMatch(/^sharepoint: sections "a b" and "a b" both publish/);
    expect(lines.filter(hasControls)).toEqual([]);
  });
});

describe("sharepoint publisher: titles", () => {
  it("writes a title and a title_prefix with newlines and markup as one escaped heading", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    projection.documents[0]!.title = "Docs\n# injected\n\n![x](y)";
    await createSharePointPublisher(LOOPBACK).publish(
      makeCtx(dir, projection, capture().log, { title_prefix: "[Pre]\n" }),
    );
    const lines = text("docsxai/index.md").split("\n");
    expect(lines[0]).toBe("# \\[Pre\\] Docs # injected !\\[x\\](y)");
    expect(lines[1]).toBe("");
    expect(text("docsxai/index.md")).not.toContain("\n# injected");
  });

  it("parseConfig turns control characters in title_prefix into spaces", () => {
    expect(parseConfig({ drive_id: "d", title_prefix: "[A]\n\t[B] " }).title_prefix).toBe(
      "[A] [B] ",
    );
  });
});

describe("sharepoint plugin: manifest and runtime", () => {
  it("declares every Graph host and SharePoint download domain, and is a publishable package", async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(PKG_ROOT, "package.json"), "utf8")) as {
      private?: boolean;
      publishConfig?: { access?: string };
      docsxai: { namespace: string; kinds: string[]; capabilities: string[]; trust: string };
    };
    expect(pkg.docsxai.capabilities).toEqual(ALL_CAPABILITIES);
    expect(pkg.docsxai.namespace).toBe("sharepoint");
    expect(pkg.docsxai.kinds).toEqual(["publisher"]);
    expect(pkg.private).toBeUndefined();
    expect(pkg.publishConfig?.access).toBe("public");
  });

  it("resolvePlugins loads sharepoint:push from the built package and it refuses a non-Graph endpoint", async () => {
    await fs.access(path.join(PKG_ROOT, "dist", "register.js")); // run `pnpm -r build` first

    const dir = await makeWorkspace();
    const registry = await resolvePlugins({
      workspaceDir: dir,
      sources: [{ path: PKG_ROOT }],
      enabledCapabilities: ALL_CAPABILITIES,
    });
    const record = registry.pluginsInfo("sharepoint");
    expect(record?.status).toBe("loaded");
    expect(record?.artifacts).toEqual([{ kind: "publisher", name: "sharepoint:push" }]);

    // The loaded publisher takes no test option, so it refuses the plain-http fake server.
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    await expect(
      registry.getPublisher("sharepoint:push").publish(makeCtx(dir, projection, capture().log)),
    ).rejects.toThrow("graph_base_url must be https");
    expect(server.authHeaders).toEqual([]);
  });

  it("declares a capability for every host the code accepts", () => {
    const declared = new Set(ALL_CAPABILITIES);
    for (const host of GRAPH_HOSTS) expect(declared.has(`egress:${host}`)).toBe(true);
    for (const domain of SHAREPOINT_DOMAINS) expect(declared.has(`egress:*.${domain}`)).toBe(true);
    expect(declared.size).toBe(GRAPH_HOSTS.length + SHAREPOINT_DOMAINS.length);
  });

  it("is disabled when the egress capability is not operator-enabled", async () => {
    const dir = await makeWorkspace();
    const registry = await resolvePlugins({
      workspaceDir: dir,
      sources: [{ path: PKG_ROOT }],
      enabledCapabilities: [],
    });
    expect(registry.pluginsInfo("sharepoint")?.status).toBe("disabled-by-capability-mismatch");
  });
});

describe("sharepoint publisher: graph_base_url", () => {
  const graphWithCredentials = new URL("https://graph.microsoft.com/v1.0");
  graphWithCredentials.username = "user";
  graphWithCredentials.password = "pw";

  it.each(GRAPH_HOSTS)("accepts https on %s and trims trailing slashes", (host) => {
    expect(assertGraphBaseUrl(`https://${host}/v1.0//`)).toBe(`https://${host}/v1.0`);
  });

  it.each([
    "http://graph.microsoft.com/v1.0",
    "https://evil.example.com/v1.0",
    "https://graph.microsoft.com.evil.example.com/v1.0",
    "https://evil.example.com/graph.microsoft.com",
    graphWithCredentials.toString(),
    "https://login.microsoftonline.com/v1.0",
    "ftp://graph.microsoft.com/v1.0",
    "graph.microsoft.com/v1.0",
    "http://127.0.0.1:4000/v1.0",
    "http://localhost/v1.0",
  ])("refuses %s", (url) => {
    expect(() => assertGraphBaseUrl(url)).toThrow(/graph_base_url/);
  });

  it.each([
    "https://graph.microsoft.com/v1.0?tenant=x",
    "https://graph.microsoft.com/v1.0?",
    "https://graph.microsoft.com/v1.0#frag",
    "https://graph.microsoft.com/v1.0#",
    "https://graph.microsoft.com",
    "https://graph.microsoft.com/",
    "https://graph.microsoft.com/v2.0",
    "https://graph.microsoft.com/v1.0/sites",
    "https://graph.microsoft.com/v1%2E0",
    "https://graph.microsoft.com/beta/v1.0",
  ])("refuses %s: a query, a fragment or a path other than /v1.0 and /beta", (url) => {
    expect(() => assertGraphBaseUrl(url)).toThrow(/graph_base_url/);
  });

  it("returns the parsed origin and path: /beta passes, the host is lower-cased, :443 is dropped", () => {
    expect(assertGraphBaseUrl("https://graph.microsoft.com/beta/")).toBe(
      "https://graph.microsoft.com/beta",
    );
    expect(assertGraphBaseUrl("https://GRAPH.Microsoft.com:443/v1.0")).toBe(
      "https://graph.microsoft.com/v1.0",
    );
  });

  it("refuses a port other than the default, and takes an explicit :443", () => {
    for (const url of [
      "https://graph.microsoft.com:8443/v1.0",
      "https://graph.microsoft.us:444/v1.0",
      "https://graph.microsoft.com:80/v1.0",
    ]) {
      expect(() => assertGraphBaseUrl(url)).toThrow(/default https port/);
    }
    expect(assertGraphBaseUrl("https://graph.microsoft.com:443/v1.0")).toBe(
      "https://graph.microsoft.com/v1.0",
    );
  });

  it("takes loopback http only under the explicit test option", () => {
    expect(assertGraphBaseUrl("http://127.0.0.1:4000/v1.0", LOOPBACK)).toBe(
      "http://127.0.0.1:4000/v1.0",
    );
    expect(() => assertGraphBaseUrl("http://evil.example.com/v1.0", LOOPBACK)).toThrow(
      /graph_base_url/,
    );
    expect(() => assertGraphBaseUrl("https://127.0.0.1/v1.0", LOOPBACK)).toThrow(/graph_base_url/);
  });

  it("parseConfig applies the same rule, and the default is the public Graph", () => {
    expect(parseConfig({ drive_id: "d" }).graph_base_url).toBe("https://graph.microsoft.com/v1.0");
    expect(() => parseConfig({ drive_id: "d", graph_base_url: "http://x.test/v1.0" })).toThrow(
      /graph_base_url/,
    );
  });

  it("the client refuses a host outside the allowlist before any request", () => {
    expect(
      () => new GraphClient("https://evil.example.com/v1.0", { root: "drives/d" }, "t", (s) => s),
    ).toThrow(/graph_base_url/);
  });

  it("publish with an off-list endpoint fails and sends nothing", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    const ctx = makeCtx(dir, projection, capture().log, {
      graph_base_url: "https://graph.microsoft.com.evil.example.com/v1.0",
    });
    await expect(createSharePointPublisher(LOOPBACK).publish(ctx)).rejects.toThrow(
      /graph_base_url/,
    );
    expect(server.authHeaders).toEqual([]);
  });
});

describe("sharepoint publisher: attachments", () => {
  it("refuses a source path outside the workspace and uploads nothing", async () => {
    const dir = await makeWorkspace();
    const outside = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    projection.documents[0]!.attachments[0]!.sourcePath = path.join(
      outside,
      "docs",
      "checkout",
      "burned",
      "step-1.png",
    );
    await expect(
      createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, capture().log)),
    ).rejects.toThrow(/escapes workspace root/);
    expect(server.writes).toBe(0);
  });

  it("refuses a source path that climbs out with ..", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    projection.documents[0]!.attachments[0]!.sourcePath = path.join(dir, "..", "etc-passwd");
    await expect(
      createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, capture().log)),
    ).rejects.toThrow(/escapes workspace root/);
  });

  it("refuses a symlink inside the workspace that points outside", async () => {
    const dir = await makeWorkspace();
    const outside = await makeWorkspace();
    const link = path.join(dir, "docs", "checkout", "burned", "link.png");
    await fs.symlink(path.join(outside, "docs", "login", "burned", "step-1.png"), link);
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    projection.documents[0]!.attachments[0]!.sourcePath = link;
    await expect(
      createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, capture().log)),
    ).rejects.toThrow(/escapes workspace root/);
  });

  it("hashes the bytes it read, not the sha256 the projection claims", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    for (const att of projection.documents[0]!.attachments) att.sha256 = "0".repeat(64);
    await createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, capture().log));
    const manifest = JSON.parse(text(`docsxai/${MANIFEST_FILE}`)) as {
      files: Record<string, { sha256: string }>;
    };
    expect(manifest.files["images/login--step-1.png"]!.sha256).toBe(
      createHash("sha256").update(PNG_B).digest("hex"),
    );
    // A second push with the same wrong claim still sees the images as unchanged.
    const before = server.writes;
    await createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, capture().log));
    expect(server.writes).toBe(before);
  });
});

describe("sharepoint publisher: attachment reads", () => {
  async function publishWith(
    dir: string,
    edit: (att: { sourcePath: string; sha256: string }) => void,
  ): Promise<unknown> {
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    edit(projection.documents[0]!.attachments[0]);
    return createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, capture().log));
  }

  it.skipIf(process.platform === "win32")(
    "refuses a FIFO without waiting for a writer",
    async () => {
      const dir = await makeWorkspace();
      const fifo = path.join(dir, "docs", "checkout", "burned", "pipe.png");
      await promisify(execFile)("mkfifo", [fifo]);
      const outcome = await Promise.race([
        publishWith(dir, (att) => {
          att.sourcePath = fifo;
        }).then(
          () => "published",
          (e: unknown) => (e as Error).message,
        ),
        new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 5000)),
      ]);
      expect(outcome).toContain("is not a regular file");
      expect(server.writes).toBe(0);
    },
    10_000,
  );

  it("refuses a symlink to a file inside the workspace", async () => {
    const dir = await makeWorkspace();
    const link = path.join(dir, "docs", "checkout", "burned", "link.png");
    await fs.symlink(path.join(dir, "docs", "login", "burned", "step-1.png"), link);
    await expect(
      publishWith(dir, (att) => {
        att.sourcePath = link;
      }),
    ).rejects.toThrow(/is a symlink/);
    expect(server.writes).toBe(0);
  });

  it("refuses a file over the size cap before reading it", async () => {
    const dir = await makeWorkspace();
    const big = path.join(dir, "docs", "checkout", "burned", "big.png");
    await fs.writeFile(big, "");
    await fs.truncate(big, MAX_IMAGE_BYTES + 1); // sparse, costs no disk
    await expect(
      publishWith(dir, (att) => {
        att.sourcePath = big;
      }),
    ).rejects.toThrow(/is larger than/);
    expect(server.writes).toBe(0);
  });

  it("reads a file bigger than one read chunk byte for byte", async () => {
    const dir = await makeWorkspace();
    const data = Buffer.alloc(2 * 1024 * 1024 + 5, 3);
    const file = path.join(dir, "docs", "checkout", "burned", "step-1.png");
    await fs.writeFile(file, data);
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    await createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, capture().log));
    expect(server.files.get("docsxai/images/checkout--step-1.png")!.data.equals(data)).toBe(true);
  });
});

describe("sharepoint publisher: redirects", () => {
  it("does not follow a redirect on a write, so the token stays on the first host", async () => {
    const other = await startFakeGraph(TOKEN);
    try {
      server.redirectWritesTo = `${other.baseUrl}/drives/d/root:/docsxai/index.md:/content`;
      const dir = await makeWorkspace();
      const projection = await projectDocPackToAdf({ workspaceDir: dir });
      await expect(
        createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, capture().log)),
      ).rejects.toThrow(/PUT .* failed/);
      expect(other.authHeaders).toEqual([]);
      expect(other.files.size).toBe(0);
    } finally {
      await other.close();
    }
  });
});

/** A client on the fake server, as the publisher builds it. */
function clientFor(options: GraphClientOptions = {}): GraphClient {
  return new GraphClient(server.baseUrl, { root: "drives/d" }, TOKEN, maskToken(TOKEN), {
    ...LOOPBACK,
    ...options,
  });
}

function seed(itemPath: string, content: string): void {
  server.files.set(itemPath, { data: Buffer.from(content), contentType: "text/plain", id: "seed" });
}

describe("sharepoint client: read redirected to a download URL", () => {
  it("follows the one hop without the bearer token and returns the file", async () => {
    seed("docsxai/a.txt", "hello");
    expect(await clientFor().readText("docsxai/a.txt")).toBe("hello");
    expect(server.authHeaders).toEqual([`Bearer ${TOKEN}`]);
    expect(server.downloadAuthHeaders).toEqual([""]);
  });

  it("still reads a plain 200 answer, and a missing item is null without a hop", async () => {
    server.redirectReadsToDownload = false;
    seed("docsxai/a.txt", "direct");
    expect(await clientFor().readText("docsxai/a.txt")).toBe("direct");
    expect(await clientFor().readText("docsxai/none.txt")).toBeNull();
    expect(server.downloadAuthHeaders).toEqual([]);
  });

  it("a second push reads its manifest through the redirect and writes nothing", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    const publisher = createSharePointPublisher(LOOPBACK);
    await publisher.publish(makeCtx(dir, projection, capture().log));
    const settled = server.writes;
    const run2 = await publisher.publish(makeCtx(dir, projection, capture().log));
    expect(run2.pages.map((p) => p.action)).toEqual(["unchanged"]);
    expect(server.writes).toBe(settled);
    expect(server.downloadAuthHeaders).toEqual([""]);
  });

  it("an error answer from the download URL fails the read, it is not read as a missing file", async () => {
    seed("docsxai/a.txt", "hello");
    server.redirectReadsTo = `${new URL(server.baseUrl).origin}/download/nope`;
    await expect(clientFor().readText("docsxai/a.txt")).rejects.toThrow(/HTTP 404/);
  });

  it.each([
    "https://evil.example.com/x",
    "https://contoso.sharepoint.com.evil.example.com/x",
    "https://evilsharepoint.com/x",
    "https://sharepoint.com/x",
    "http://contoso.sharepoint.com/x",
    "https://contoso.sharepoint.com:8443/x",
    "https://" + "user" + ":" + "pw" + "@contoso.sharepoint.com/x",
    "ftp://contoso.sharepoint.com/x",
  ])("refuses a redirect to %s and sends nothing there", async (location) => {
    seed("docsxai/a.txt", "hello");
    server.redirectReadsTo = location;
    await expect(clientFor().readText("docsxai/a.txt")).rejects.toThrow(
      /not a SharePoint download URL/,
    );
    expect(server.downloadAuthHeaders).toEqual([]);
  });

  it("refuses a download URL that redirects again", async () => {
    seed("docsxai/a.txt", "hello");
    server.downloadRedirectsTo = "https://contoso.sharepoint.com/x";
    await expect(clientFor().readText("docsxai/a.txt")).rejects.toThrow(/redirected again/);
  });

  it("isDownloadUrl takes https on a SharePoint subdomain, and loopback http only under the test option", () => {
    for (const ok of [
      "https://contoso.sharepoint.com/a",
      "https://contoso-my.sharepoint.com/a?tempauth=x",
      "https://contoso.sharepoint.us/a",
      "https://contoso.sharepoint.cn/a",
      "https://contoso.sharepoint.de/a",
      "https://contoso.sharepoint.com:443/a",
    ]) {
      expect(isDownloadUrl(ok)).toBe(true);
    }
    expect(isDownloadUrl("http://127.0.0.1:4000/a")).toBe(false);
    expect(isDownloadUrl("http://127.0.0.1:4000/a", LOOPBACK)).toBe(true);
    expect(isDownloadUrl("http://contoso.sharepoint.com/a", LOOPBACK)).toBe(false);
    expect(isDownloadUrl("not a url")).toBe(false);
  });
});

describe("sharepoint client: throttling", () => {
  it("retries a 429 after the wait Retry-After names", async () => {
    const waits: number[] = [];
    let puts = 0;
    server.intercept = () =>
      ++puts === 1 ? { status: 429, headers: { "retry-after": "2" } } : undefined;
    const sleep = async (ms: number) => {
      waits.push(ms);
    };
    await clientFor({ sleep }).upload("docsxai/a.txt", Buffer.from("hello"), "text/plain", "fail");
    expect(text("docsxai/a.txt")).toBe("hello");
    expect(puts).toBe(2);
    expect(waits).toEqual([2000]);
  });
});

describe("sharepoint client: timeouts and error bodies", () => {
  const FAST = { apiTimeoutMs: 300, uploadTimeoutMs: 300 };

  it("ends a stalled read with a timeout error", async () => {
    server.stall = ["GET docsxai/a.txt"];
    const started = Date.now();
    await expect(clientFor(FAST).readText("docsxai/a.txt")).rejects.toThrow(
      /GET docsxai\/a.txt timed out after 300 ms/,
    );
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("ends a response body that never finishes with a timeout error", async () => {
    server.stallBody = ["GET docsxai/a.txt"];
    await expect(clientFor(FAST).readText("docsxai/a.txt")).rejects.toThrow(
      /timed out reading the response/,
    );
  });

  it("ends a stalled upload with a timeout error and stores nothing", async () => {
    server.stall = ["PUT docsxai/a.txt"];
    await expect(
      clientFor(FAST).upload("docsxai/a.txt", new Uint8Array([1]), "text/plain"),
    ).rejects.toThrow(/PUT docsxai\/a.txt timed out after 300 ms/);
    expect(server.writes).toBe(0);
  });

  it("masks the token before cutting an error body, so no part of it survives the cut", async () => {
    server.failEchoingToken = true;
    server.errorPadding = 452; // the echoed token starts at character 490 and ends past 500
    let message = "";
    try {
      await clientFor().readText("docsxai/a.txt");
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("HTTP 500");
    expect(message).not.toContain(TOKEN.slice(0, 10));
  });
});

describe("sharepoint publisher: colliding targets", () => {
  /** A page-tree projection: documents are `project`, `checkout` and `login`. */
  async function tree(): Promise<{ dir: string; projection: AdfProjection }> {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({
      workspaceDir: dir,
      options: { mode: "page-tree" },
    });
    return { dir, projection };
  }

  /** The `media` node of a document's first image, to rename in a test. */
  function mediaOf(doc: AdfProjection["documents"][number]): Record<string, unknown> {
    return doc.adf.content.find((n) => n.type === "mediaSingle")!.content![0]!.attrs!;
  }

  /** Renames a document's first screenshot and the image that links it, as the projection pairs them. */
  function renameShot(doc: AdfProjection["documents"][number], fileName: string): void {
    doc.attachments[0]!.fileName = fileName;
    mediaOf(doc)["alt"] = fileName;
  }

  async function refused(dir: string, projection: AdfProjection, message: RegExp): Promise<void> {
    await expect(
      createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, capture().log)),
    ).rejects.toThrow(message);
    // Nothing was asked of the server, not even the manifest read.
    expect(server.authHeaders).toEqual([]);
    expect(server.writes).toBe(0);
  }

  it('refuses sections "a b" and "a-b", naming both and the file', async () => {
    const { dir, projection } = await tree();
    projection.documents[1]!.section = "a b";
    projection.documents[2]!.section = "a-b";
    await refused(dir, projection, /sections "a b" and "a-b" both publish to docsxai\/a-b\.md/);
  });

  it("refuses sections that differ only by case, as SharePoint names do not", async () => {
    const { dir, projection } = await tree();
    projection.documents[1]!.section = "Login";
    projection.documents[2]!.section = "login";
    await refused(dir, projection, /sections "Login" and "login"/);
  });

  it("refuses a flow named like the overview page", async () => {
    const { dir, projection } = await tree();
    projection.documents[1]!.section = "index";
    await refused(
      dir,
      projection,
      /sections "project" and "index" both publish to docsxai\/index\.md/,
    );
  });

  it("refuses two sections with the same name", async () => {
    const { dir, projection } = await tree();
    projection.documents[2]!.section = projection.documents[1]!.section;
    await refused(dir, projection, /sections "checkout" and "checkout"/);
  });

  it("refuses two screenshots that share an image path", async () => {
    const { dir, projection } = await tree();
    renameShot(projection.documents[1], "x y.png");
    renameShot(projection.documents[2], "x-y.png");
    await refused(
      dir,
      projection,
      /screenshots "x y.png" \(section "checkout"\) and "x-y.png" \(section "login"\) both upload to docsxai\/images\/x-y\.png/,
    );
  });

  it("refuses an image named .., before any request", async () => {
    const { dir, projection } = await tree();
    mediaOf(projection.documents[1])["alt"] = "..";
    await refused(dir, projection, /not a usable file name/);
  });

  it("refuses a screenshot named .. that its image links, before any request", async () => {
    const { dir, projection } = await tree();
    renameShot(projection.documents[1], "..");
    await refused(dir, projection, /not a usable file name/);
  });

  it("refuses an image that no screenshot of its document carries, before any request", async () => {
    const { dir, projection } = await tree();
    mediaOf(projection.documents[1])["alt"] = "other.png";
    await refused(
      dir,
      projection,
      /section "checkout" links image "other\.png" but lists no screenshot with that file name/,
    );
  });

  it("links an image by the name its screenshot is uploaded under", async () => {
    const { dir, projection } = await tree();
    renameShot(projection.documents[1], "Shot A!.png");
    await createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, capture().log));
    expect(text("docsxai/checkout.md")).toContain("(images/Shot-A-.png)");
    expect(server.files.get("docsxai/images/Shot-A-.png")!.data.equals(PNG_A)).toBe(true);
  });

  it('refuses sections "a." and "a", which SharePoint stores as one file', async () => {
    const { dir, projection } = await tree();
    projection.documents[1]!.section = "a.";
    projection.documents[2]!.section = "a";
    await refused(dir, projection, /sections "a\." and "a" both publish to docsxai\/a\.md/);
  });

  it('refuses screenshots "x.png." and "x.png", which SharePoint stores as one file', async () => {
    const { dir, projection } = await tree();
    renameShot(projection.documents[1], "x.png.");
    renameShot(projection.documents[2], "x.png");
    await refused(
      dir,
      projection,
      /screenshots "x\.png\." \(section "checkout"\) and "x\.png" \(section "login"\) both upload to docsxai\/images\/x\.png/,
    );
  });

  it("takes one screenshot listed by two documents, and still pushes", async () => {
    const { dir, projection } = await tree();
    projection.documents[2]!.attachments = [{ ...projection.documents[1]!.attachments[0]! }];
    mediaOf(projection.documents[2])["alt"] = "checkout--step-1.png";
    const result = await createSharePointPublisher(LOOPBACK).publish(
      makeCtx(dir, projection, capture().log),
    );
    expect(result.ok).toBe(true);
    expect(server.files.has("docsxai/images/checkout--step-1.png")).toBe(true);
  });
});

describe("sharepoint publisher: timeouts", () => {
  const FAST = { ...LOOPBACK, apiTimeoutMs: 300, uploadTimeoutMs: 300 };

  it("ends a stalled manifest read with a timeout error and writes nothing", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    server.stall = [`GET docsxai/${MANIFEST_FILE}`];
    const started = Date.now();
    await expect(
      createSharePointPublisher(FAST).publish(makeCtx(dir, projection, capture().log)),
    ).rejects.toThrow(/GET docsxai\/docsxai-manifest\.json timed out after 300 ms/);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(server.writes).toBe(0);
  });

  it("ends a stalled upload with a timeout error", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    server.stall = ["PUT docsxai/images/checkout--step-1.png"];
    await expect(
      createSharePointPublisher(FAST).publish(makeCtx(dir, projection, capture().log)),
    ).rejects.toThrow(/PUT docsxai\/images\/checkout--step-1\.png timed out after 300 ms/);
    expect(server.files.has("docsxai/index.md")).toBe(false);
  });

  it("a manifest write that hangs after a failed upload keeps the first error and logs the second", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    // The manifest and both images go up, then the page and the closing manifest write time out.
    server.stall = ["PUT docsxai/index.md"];
    let manifestWrites = 0;
    server.intercept = (request) =>
      request === `PUT docsxai/${MANIFEST_FILE}` && ++manifestWrites === 2 ? "stall" : undefined;
    const { log, lines } = capture();
    const started = Date.now();
    await expect(
      createSharePointPublisher(FAST).publish(makeCtx(dir, projection, log)),
    ).rejects.toThrow(/PUT docsxai\/index\.md timed out after 300 ms/);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(lines.some((l) => l.includes("manifest write failed"))).toBe(true);
    expect(lines.some((l) => l.includes("docsxai-manifest.json timed out"))).toBe(true);
    expect(server.writes).toBe(3);
  });

  it("the manifest records the uploaded files and the one left open by a failed upload", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    server.stall = ["PUT docsxai/index.md"];
    await expect(
      createSharePointPublisher(FAST).publish(makeCtx(dir, projection, capture().log)),
    ).rejects.toThrow(/index\.md timed out/);
    const { files } = JSON.parse(text(`docsxai/${MANIFEST_FILE}`)) as {
      files: Record<string, { sha256: string }>;
    };
    expect(Object.keys(files).sort()).toEqual([
      "images/checkout--step-1.png",
      "images/login--step-1.png",
      "index.md",
    ]);
    // The timed out page may have been stored, so it is listed without a hash and uploaded again.
    expect(files["index.md"]!.sha256).toBe("");
    expect(files["images/login--step-1.png"]!.sha256).not.toBe("");
  });

  it("a manifest write that times out fails a push that had no other error", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    server.stall = [`PUT docsxai/${MANIFEST_FILE}`];
    await expect(
      createSharePointPublisher(FAST).publish(makeCtx(dir, projection, capture().log)),
    ).rejects.toThrow(/PUT docsxai\/docsxai-manifest\.json timed out after 300 ms/);
    expect(server.files.size).toBe(0);
  });
});

describe("sharepoint publisher: interrupted pushes", () => {
  const MANIFEST_PATH = `docsxai/${MANIFEST_FILE}`;

  it("writes the first pack again after an update whose manifest write failed", async () => {
    const dir = await makeWorkspace();
    const publisher = createSharePointPublisher(LOOPBACK);
    const packA = await projectDocPackToAdf({ workspaceDir: dir });
    await publisher.publish(makeCtx(dir, packA, capture().log));

    await fs.writeFile(path.join(dir, "docs", "checkout", "step-1.md"), "Copy of B.\n", "utf8");
    const packB = await projectDocPackToAdf({ workspaceDir: dir });
    let manifestWrites = 0;
    server.intercept = (request) =>
      request === `PUT ${MANIFEST_PATH}` && ++manifestWrites === 2 ? { status: 500 } : undefined;
    await expect(publisher.publish(makeCtx(dir, packB, capture().log))).rejects.toThrow(/HTTP 500/);
    expect(text("docsxai/index.md")).toContain("Copy of B.");

    server.intercept = null;
    const { log, lines } = capture();
    const run3 = await publisher.publish(makeCtx(dir, packA, log));
    expect(run3.pages.map((p) => p.action)).toEqual(["updated"]);
    expect(text("docsxai/index.md")).not.toContain("Copy of B.");
    expect(lines.filter((l) => l.includes("is not valid"))).toEqual([]);
  });

  type Files = Record<string, { sha256: string; creating?: string[] }>;
  const listedFiles = () => (JSON.parse(text(MANIFEST_PATH)) as { files: Files }).files;
  const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

  /** Pushes `projection` while every request fails from the `n`th PUT on, as when the push is killed. */
  async function killedAtPut(n: number, dir: string, projection: AdfProjection): Promise<void> {
    let puts = 0;
    server.intercept = (request) => {
      if (request.startsWith("PUT ")) puts++;
      return puts >= n ? { status: 500 } : undefined;
    };
    await expect(
      createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, capture().log)),
    ).rejects.toThrow(/HTTP 500/);
    server.intercept = null;
    server.conflicts.length = 0;
  }

  it("marks every new file before the first upload, and a retry takes back the one it created", async () => {
    const dir = await makeWorkspace();
    const publisher = createSharePointPublisher(LOOPBACK);
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    await killedAtPut(3, dir, projection); // the manifest and one image go through
    const files = listedFiles();
    expect(Object.keys(files)).toEqual([
      "images/checkout--step-1.png",
      "images/login--step-1.png",
      "index.md",
    ]);
    for (const entry of Object.values(files)) {
      expect(entry.sha256).toBe("");
      expect(entry.creating).toHaveLength(1);
    }
    expect(files["images/checkout--step-1.png"]!.creating).toEqual([sha(PNG_A)]);

    server.downloadAuthHeaders.length = 0;
    const run2 = await publisher.publish(makeCtx(dir, projection, capture().log));
    expect(run2.pages.map((p) => p.action)).toEqual(["created"]);
    expect(server.conflicts).toEqual([
      "fail docsxai/images/checkout--step-1.png",
      "replace docsxai/images/checkout--step-1.png",
      "fail docsxai/images/login--step-1.png",
      "fail docsxai/index.md",
      `replace ${MANIFEST_PATH}`,
    ]);
    // The manifest and the one file in the way were read, without the bearer token.
    expect(server.downloadAuthHeaders).toEqual(["", ""]);
    for (const entry of Object.values(listedFiles())) expect(entry.creating).toBeUndefined();

    const settled = server.writes;
    const run3 = await publisher.publish(makeCtx(dir, projection, capture().log));
    expect(run3.pages.map((p) => p.action)).toEqual(["unchanged"]);
    expect(server.writes).toBe(settled);
  });

  it("completes killed pushes with a pack that changed in between, without force", async () => {
    const dir = await makeWorkspace();
    const packA = await projectDocPackToAdf({ workspaceDir: dir });
    await killedAtPut(5, dir, packA); // everything but the closing manifest write
    const pageA = sha(server.files.get("docsxai/index.md")!.data);

    await fs.writeFile(path.join(dir, "docs", "checkout", "step-1.md"), "Copy of B.\n", "utf8");
    const packB = await projectDocPackToAdf({ workspaceDir: dir });
    // Only the manifest and the two refused image uploads' replacements get through: the page is
    // still the one of pack A, and its marker names both versions.
    await killedAtPut(6, dir, packB);
    expect(sha(server.files.get("docsxai/index.md")!.data)).toBe(pageA);
    expect(listedFiles()["index.md"]!.creating).toHaveLength(2);
    expect(listedFiles()["index.md"]!.creating![0]).toBe(pageA);

    const run = await createSharePointPublisher(LOOPBACK).publish(
      makeCtx(dir, packB, capture().log),
    );
    expect(run.ok).toBe(true);
    expect(text("docsxai/index.md")).toContain("Copy of B.");
    expect(listedFiles()["index.md"]!.sha256).toBe(sha(server.files.get("docsxai/index.md")!.data));
  });

  it("leaves somebody else's file at a marked path as it is, and stops", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    await killedAtPut(2, dir, projection); // only the manifest goes through
    expect(listedFiles()["index.md"]!.creating).toHaveLength(1);
    seed("docsxai/index.md", "team notes");
    for (let i = 0; i < 2; i++) {
      await expect(
        createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, capture().log)),
      ).rejects.toThrow("docsxai/index.md already exists and is not in the docsxai manifest");
      expect(text("docsxai/index.md")).toBe("team notes");
      expect(listedFiles()["index.md"]).toBeUndefined();
    }
    expect(server.conflicts).not.toContain("replace docsxai/index.md");
  });

  it("does not replace a file behind a marker whose hashes are not usable", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    const files = { "index.md": { sha256: "", size: 0, creating: ["nope"] } };
    seed(MANIFEST_PATH, JSON.stringify({ schema: "docsxai/sharepoint-manifest@1", files }));
    seed("docsxai/index.md", "team notes");
    await expect(
      createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, capture().log)),
    ).rejects.toThrow("docsxai/index.md already exists");
    expect(text("docsxai/index.md")).toBe("team notes");
  });

  it("hashIn compares a file's bytes, and a missing or larger file is no match", async () => {
    seed("docsxai/a.txt", "hello");
    const hello = [sha(Buffer.from("other")), sha(Buffer.from("hello"))];
    expect(await clientFor().hashIn("docsxai/a.txt", hello)).toBe(true);
    expect(await clientFor().hashIn("docsxai/a.txt", hello.slice(0, 1))).toBe(false);
    expect(await clientFor().hashIn("docsxai/a.txt", hello, 4)).toBe(false);
    expect(await clientFor().hashIn("docsxai/none.txt", hello)).toBe(false);
  });

  it("does not list files the push never got to", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    server.intercept = (request) =>
      request === "PUT docsxai/images/checkout--step-1.png" ? { status: 500 } : undefined;
    await expect(
      createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, capture().log)),
    ).rejects.toThrow(/HTTP 500/);
    const { files } = JSON.parse(text(MANIFEST_PATH)) as { files: object };
    expect(Object.keys(files)).toEqual(["images/checkout--step-1.png"]);
  });
});

describe("sharepoint publisher: files it did not write", () => {
  it("stops on a file the manifest does not list, leaves it unlisted, and replaces it under force", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    const push = (extra: Record<string, unknown> = {}) =>
      createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, capture().log, extra));
    seed("docsxai/index.md", "team notes");
    // The second push reads the manifest the first one left, and answers the same.
    for (let i = 0; i < 2; i++) {
      await expect(push()).rejects.toThrow(
        "sharepoint: docsxai/index.md already exists and is not in the docsxai manifest, move or rename it, or set config.force to replace it",
      );
      expect(text("docsxai/index.md")).toBe("team notes");
      const { files } = JSON.parse(text(`docsxai/${MANIFEST_FILE}`)) as { files: object };
      expect(Object.keys(files)).toEqual([
        "images/checkout--step-1.png",
        "images/login--step-1.png",
      ]);
    }
    await push({ force: true });
    expect(text("docsxai/index.md")).toContain("Go to **checkout**.");
  });

  it("replaces a listed file whose name differs only by case", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({
      workspaceDir: dir,
      options: { mode: "page-tree" },
    });
    const push = () =>
      createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, capture().log));
    projection.documents[2]!.section = "Login";
    await push();
    expect(server.conflicts).toContain("fail docsxai/Login.md");
    projection.documents[2]!.section = "login";
    await push();
    expect(server.conflicts).toContain("replace docsxai/login.md");
  });
});

describe("sharepoint publisher: project", () => {
  async function pushed(config: Record<string, unknown>) {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    const push = (extra: Record<string, unknown>) =>
      createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, capture().log, extra));
    await push(config);
    return { push, writes: server.writes };
  }
  const storedProject = () =>
    (JSON.parse(text(`docsxai/${MANIFEST_FILE}`)) as { project?: string }).project;

  it("refuses a folder that belongs to another project, before any write, forced or not", async () => {
    const { push, writes } = await pushed({ project: "shop" });
    const message =
      'sharepoint: this target belongs to project "shop", set config.project to "shop" or publish somewhere else';
    for (const extra of [{ project: "admin" }, {}, { project: "admin", force: true }]) {
      await expect(push(extra)).rejects.toThrow(message);
    }
    expect(server.writes).toBe(writes);
    expect((await push({ project: "shop" })).pages.map((p) => p.action)).toEqual(["unchanged"]);
    expect(server.writes).toBe(writes);
  });

  it("adopts a project on a manifest without one, with one write when nothing else changed", async () => {
    const { push, writes } = await pushed({});
    expect(storedProject()).toBeUndefined();
    const run = await push({ project: "shop" });
    expect(run.pages.map((p) => p.action)).toEqual(["unchanged"]);
    expect(server.writes - writes).toBe(1);
    expect(storedProject()).toBe("shop");
  });

  it("stops on a manifest whose project is not usable", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    seed(
      `docsxai/${MANIFEST_FILE}`,
      JSON.stringify({ schema: "docsxai/sharepoint-manifest@1", project: 7, files: {} }),
    );
    await expect(
      createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, capture().log)),
    ).rejects.toThrow(/"project" in docsxai\/docsxai-manifest\.json must be 1 to 100 characters/);
    expect(server.writes).toBe(0);
  });

  it("parseConfig takes 1 to 100 characters on one line", () => {
    const project = "p".repeat(100);
    expect(parseConfig({ drive_id: "d", project }).project).toBe(project);
    expect(parseConfig({ drive_id: "d" }).project).toBeUndefined();
    for (const bad of ["", "p".repeat(101), "a\nb", " a", "a ", 7, null]) {
      expect(() => parseConfig({ drive_id: "d", project: bad })).toThrow(/config\.project/);
    }
  });
});

describe("sharepoint publisher: file names and folder", () => {
  it.each([".", "..", "...", "-.-", " .. "])("safeName refuses the all-dot name %j", (raw) => {
    expect(() => safeName(raw)).toThrow(/not a usable file name/);
  });

  it.each([
    ["a.", "a"],
    ["a...", "a"],
    ["a. ", "a"],
    ["a.-", "a"],
    ["a-.", "a"],
    ["x.png.", "x.png"],
  ])("safeName drops the trailing dot of %j, as SharePoint does", (raw, expected) => {
    expect(safeName(raw)).toBe(expected);
  });

  it.each([".-.", ".-.-", "-.-.", ".--.", " .- . "])(
    "safeName falls back to item when the trailing strip leaves %j empty",
    (raw) => {
      expect(safeName(raw)).toBe("item");
    },
  );

  it("publishes a section named .-.- as item.md, never as .md", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({
      workspaceDir: dir,
      options: { mode: "page-tree" },
    });
    projection.documents[1]!.section = ".-.-";
    const { log, lines } = capture();
    await createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, log));
    expect(lines).toContain('section ".-.-": created (docsxai/item.md)');
    expect(text("docsxai/item.md")).toMatch(/^# /);
  });

  it("safeName keeps ordinary names, dots inside included", () => {
    expect(safeName("a..b")).toBe("a..b");
    expect(safeName("checkout--step-1.png")).toBe("checkout--step-1.png");
    expect(safeName("")).toBe("item");
  });

  it.each(["..", "../x", "a/../b", "./a", "a/./b", "..."])("refuses folder %j", (folder) => {
    expect(() => parseConfig({ drive_id: "d", folder })).toThrow(/config\.folder/);
  });

  it.each(["drive_id", "site_id"])("refuses a %s that would change the request path", (key) => {
    for (const id of ["..", ".", "...", "a/b", "../x", "a\\b", "a?x=1", "a#b", "/"]) {
      expect(() => parseConfig({ [key]: id }), `${key} ${id}`).toThrow(
        new RegExp(`config\\.${key} must not be`),
      );
    }
  });

  it("refuses a bad drive_id even when site_id is fine, and a bad site_id beside a good drive_id", () => {
    expect(() => parseConfig({ drive_id: "..", site_id: "s" })).toThrow(/config\.drive_id/);
    expect(() => parseConfig({ drive_id: "d", site_id: "a/b" })).toThrow(/config\.site_id/);
  });

  it("keeps real ids: a drive id with !, a site id with commas and dots", () => {
    const cfg = parseConfig({ drive_id: "b!Abc-_123", site_id: "contoso.sharepoint.com,1a,2b" });
    expect(cfg.drive_id).toBe("b!Abc-_123");
    expect(cfg.site_id).toBe("contoso.sharepoint.com,1a,2b");
  });

  it("refuses a bad id before any request", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    await expect(
      createSharePointPublisher(LOOPBACK).publish(
        makeCtx(dir, projection, capture().log, { drive_id: ".." }),
      ),
    ).rejects.toThrow(/config\.drive_id must not be/);
    expect(server.authHeaders).toEqual([]);
    expect(server.writes).toBe(0);
  });

  it("keeps a nested folder and drops empty segments", () => {
    expect(parseConfig({ drive_id: "d", folder: "/Docs//App/" }).folder).toBe("Docs/App");
  });
});

describe("sharepoint publisher: remote manifest", () => {
  const goodEntry = (sha: string) => ({ sha256: sha, size: 1 });

  it("isSharePointUrl wants https on a SharePoint domain", () => {
    expect(isSharePointUrl("https://contoso.sharepoint.com/sites/a/b.md")).toBe(true);
    expect(isSharePointUrl("https://contoso.sharepoint.us/x")).toBe(true);
    expect(isSharePointUrl("http://contoso.sharepoint.com/x")).toBe(false);
    expect(isSharePointUrl("https://evil.example.com/x")).toBe(false);
    expect(isSharePointUrl("https://sharepoint.com.evil.example.com/x")).toBe(false);
    const withCredentials = new URL("https://contoso.sharepoint.com/x");
    withCredentials.username = "u";
    withCredentials.password = "p";
    expect(isSharePointUrl(withCredentials.toString())).toBe(false);
    expect(isSharePointUrl("javascript:alert(1)")).toBe(false);
    expect(isSharePointUrl(42)).toBe(false);
  });

  async function seedManifest(files: Record<string, unknown>) {
    server.files.set(`docsxai/${MANIFEST_FILE}`, {
      data: Buffer.from(JSON.stringify({ schema: "docsxai/sharepoint-manifest@1", files })),
      contentType: "application/json",
      id: "manifest",
    });
  }

  it("drops entries with a bad sha256, size, id or webUrl and uploads those files again", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    const { log, lines } = capture();
    await createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, log));
    const good = JSON.parse(text(`docsxai/${MANIFEST_FILE}`)) as {
      files: Record<string, { sha256: string; size: number; webUrl?: string }>;
    };
    const index = good.files["index.md"]!;
    const writes = server.writes;

    await seedManifest({
      ...good.files,
      "index.md": { ...index, webUrl: "https://evil.example.com/phish" },
      "images/login--step-1.png": { ...good.files["images/login--step-1.png"], sha256: "XYZ" },
      "images/checkout--step-1.png": { ...good.files["images/checkout--step-1.png"], size: -1 },
    });
    lines.length = 0;
    const run = await createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, log));
    expect(server.writes - writes).toBe(4); // 3 re-uploads + manifest
    expect(lines.filter((l) => l.includes("is not valid")).length).toBe(3);
    expect(run.pages[0]!.url).toContain("sharepoint.com");
    expect(JSON.stringify(run)).not.toContain("evil.example.com");
    expect(text(`docsxai/${MANIFEST_FILE}`)).not.toContain("evil.example.com");
  });

  it("names at most 20 invalid manifest entries, then counts the rest in one line", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    const bad = Object.fromEntries(
      Array.from({ length: 25 }, (_, i) => [`images/x-${i}.png`, { sha256: "nope", size: 1 }]),
    );
    await seedManifest(bad);
    const { log, lines } = capture();
    await createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, log));
    expect(lines.filter((l) => l.includes("is not valid, uploading it again")).length).toBe(20);
    expect(lines.filter((l) => l.includes("5 more manifest entries are not valid")).length).toBe(1);
  });

  it("refuses a manifest whose files is not an object", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    server.files.set(`docsxai/${MANIFEST_FILE}`, {
      data: Buffer.from(JSON.stringify({ schema: "docsxai/sharepoint-manifest@1", files: [1] })),
      contentType: "application/json",
      id: "m",
    });
    await expect(
      createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, capture().log)),
    ).rejects.toThrow("is not a docsxai manifest");
  });

  it("keeps a __proto__ key in the manifest from touching prototypes", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    server.files.set(`docsxai/${MANIFEST_FILE}`, {
      data: Buffer.from(
        `{"schema":"docsxai/sharepoint-manifest@1","files":{"__proto__":${JSON.stringify(goodEntry("a".repeat(64)))}}}`,
      ),
      contentType: "application/json",
      id: "m",
    });
    await createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, capture().log));
    expect(({} as Record<string, unknown>)["sha256"]).toBeUndefined();
  });

  it("refuses a manifest over 8 MiB", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    server.files.set(`docsxai/${MANIFEST_FILE}`, {
      data: Buffer.alloc(8 * 1024 * 1024 + 1, 0x20),
      contentType: "application/json",
      id: "m",
    });
    await expect(
      createSharePointPublisher(LOOPBACK).publish(makeCtx(dir, projection, capture().log)),
    ).rejects.toThrow(/over 8388608 bytes/);
    expect(server.writes).toBe(0);
  });
});

describe("sharepoint client: bounded reads", () => {
  it("refuses a body over the limit, with or without a content-length", async () => {
    await expect(readBoundedText(new Response("x".repeat(100)), 10)).rejects.toThrow(
      /over 10 bytes/,
    );
    const streamed = new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode("x".repeat(6)));
          c.enqueue(new TextEncoder().encode("x".repeat(6)));
          c.close();
        },
      }),
    );
    await expect(readBoundedText(streamed, 10)).rejects.toThrow(/over 10 bytes/);
  });

  it("reads a body at the limit and truncates an error body instead of refusing it", async () => {
    expect(await readBoundedText(new Response("x".repeat(10)), 10)).toBe("x".repeat(10));
    expect(await readBoundedText(new Response("y".repeat(100)), 10, true)).toBe("y".repeat(10));
  });

  it("rejects dot segments and backslashes in GraphClient itemPath", async () => {
    const client = new GraphClient(
      "https://graph.microsoft.com/v1.0",
      { root: "drives/d1" },
      "t",
      (s) => s,
    );
    for (const bad of ["../secret", "a/./b", "a\\b"]) {
      await expect(client.readText(bad)).rejects.toThrow(/dot segments or backslashes/);
    }
  });

  it("refuses a symlinked fallback projection.json escaping the workspace", async () => {
    const dir = await makeWorkspace();
    const outside = await makeWorkspace();
    const outsideProj = path.join(outside, "projection.json");
    await fs.writeFile(
      outsideProj,
      JSON.stringify({ mode: "single", documents: [], warnings: [] }),
    );
    await fs.mkdir(path.join(dir, ".export", "adf"), { recursive: true });
    await fs.symlink(outsideProj, path.join(dir, ".export", "adf", "projection.json"));
    const ctx = makeCtx(dir, undefined as unknown as AdfProjection, capture().log);
    await expect(createSharePointPublisher(LOOPBACK).publish(ctx)).rejects.toThrow(
      /escapes workspace/,
    );
  });
});
