// Publisher integration suite against the in-process fake Confluence server: idempotent
// re-publish (zero mutations), targeted update on prose change, page-tree nesting, v1
// attachment upload (the v2 resource answers 405), a retryable partial failure, token
// masking, and the load-through-the-REAL-resolvePlugins end-to-end row.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AdfProjection,
  type PluginLogger,
  type PublisherContext,
  projectDocPackToAdf,
  resolvePlugins,
} from "@docsxai/engine";
import {
  assertConfluenceBaseUrl,
  ConfluenceClient,
  MAX_ATTACHMENT_PAGES,
  MAX_RESPONSE_BYTES,
  readBoundedText,
} from "../src/confluence-client.js";
import {
  CONTENT_SHA_PROPERTY,
  createConfluencePublisher,
  PENDING_CONTENT_SHA,
} from "../src/publisher.js";
import { readRegularFile } from "../src/read-file.js";
import { type FakeConfluence, startFakeConfluence } from "./fake-confluence.js";

/** The fake Confluence server is plain http on loopback, which the publisher refuses unless told otherwise. */
const LOOPBACK = { allowLoopbackHttp: true } as const;

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TOKEN = "secret-api-token-abc123";
const EMAIL = "docs-bot@example.com";

const noopLog: PluginLogger = { info: () => {}, warn: () => {}, error: () => {} };

const tempDirs: string[] = [];
let server: FakeConfluence;

beforeAll(() => {
  process.env["CONFLUENCE_TOKEN"] = TOKEN;
  process.env["CONFLUENCE_EMAIL"] = EMAIL;
});
afterAll(async () => {
  delete process.env["CONFLUENCE_TOKEN"];
  delete process.env["CONFLUENCE_EMAIL"];
  for (const d of tempDirs) await fs.rm(d, { recursive: true, force: true });
});
beforeEach(async () => {
  server = await startFakeConfluence();
});
afterEach(async () => {
  await server.close();
});

const PNG_A = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const PNG_B = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 2]);

/** Two flows, one documented step each, enough to exercise both modes + attachments. */
async function makeWorkspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "docsxai-confluence-test-"));
  tempDirs.push(dir);
  for (const [flow, png] of [
    ["checkout", PNG_A],
    ["login", PNG_B],
  ] as const) {
    await fs.mkdir(path.join(dir, "flows"), { recursive: true });
    await fs.mkdir(path.join(dir, "docs", flow, "burned"), { recursive: true });
    await fs.writeFile(
      path.join(dir, "flows", `${flow}.flow.yaml`),
      `name: ${flow}\nsteps:\n  - id: step-1\n    action: navigate\n    value: /${flow}\n`,
      "utf8",
    );
    await fs.writeFile(path.join(dir, "docs", flow, "step-1.md"), `Go to **${flow}**.\n`, "utf8");
    await fs.writeFile(path.join(dir, "docs", flow, "burned", "step-1.png"), png);
  }
  return dir;
}

function makeCtx(
  workspaceDir: string,
  projection: AdfProjection,
  pageMap: Record<string, string> = {},
  extraConfig: Record<string, unknown> = {},
): PublisherContext {
  return {
    workspaceDir,
    projection,
    artifactsDir: workspaceDir,
    config: {
      base_url: server.baseUrl,
      space_id: "777",
      page_map: pageMap,
      ...extraConfig,
    },
    secretsEnv: { token: "CONFLUENCE_TOKEN", email: "CONFLUENCE_EMAIL" },
    log: noopLog,
  };
}

/** Rebuild the `{ section → pageId }` map from a publish result, merged over the prior map. */
function pageMapFrom(
  pages: Array<{ id: string; section?: string }>,
  prior: Record<string, string> = {},
): Record<string, string> {
  const next = { ...prior };
  for (const p of pages) if (p.section) next[p.section] = p.id;
  return next;
}

describe("confluence publisher, idempotency (fake server)", () => {
  it("publishes the same single-mode projection 3×: run 1 creates, runs 2-3 are all 'unchanged' with zero mutations", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    const publisher = createConfluencePublisher(LOOPBACK);

    const run1 = await publisher.publish(makeCtx(dir, projection));
    expect(run1.ok).toBe(true);
    expect(run1.pages).toHaveLength(1);
    expect(run1.pages[0]!.action).toBe("created");
    expect(run1.pages[0]!.section).toBe("project");
    expect(server.counts.pageCreates).toBe(1);
    expect(server.counts.attachmentUploads).toBe(2);
    const mutationsAfterRun1 = server.totalMutations();
    expect(mutationsAfterRun1).toBeGreaterThan(0);

    const pageMap = pageMapFrom(run1.pages);
    for (let i = 0; i < 2; i++) {
      const rerun = await publisher.publish(makeCtx(dir, projection, pageMap));
      expect(rerun.pages.map((p) => p.action)).toEqual(["unchanged"]);
      expect(rerun.pages[0]!.id).toBe(run1.pages[0]!.id);
      expect(server.totalMutations()).toBe(mutationsAfterRun1); // ZERO new mutations
    }
  });

  it("publishes a page-tree 3×: parent + children created and nested, then all 'unchanged' with zero mutations", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({
      workspaceDir: dir,
      options: { mode: "page-tree", title: "Shop docs" },
    });
    const publisher = createConfluencePublisher(LOOPBACK);

    const run1 = await publisher.publish(
      makeCtx(dir, projection, {}, { mode: "page-tree", title_prefix: "[Docs] " }),
    );
    expect(run1.pages.map((p) => [p.section, p.action])).toEqual([
      ["project", "created"],
      ["checkout", "created"],
      ["login", "created"],
    ]);
    const parentId = run1.pages[0]!.id;
    for (const child of run1.pages.slice(1)) {
      expect(server.pages.get(child.id)!.parentId).toBe(parentId);
    }
    expect(server.pages.get(parentId)!.title).toBe("[Docs] Shop docs");
    const mutationsAfterRun1 = server.totalMutations();

    const pageMap = pageMapFrom(run1.pages);
    for (let i = 0; i < 2; i++) {
      const rerun = await publisher.publish(
        makeCtx(dir, projection, pageMap, { mode: "page-tree", title_prefix: "[Docs] " }),
      );
      expect(rerun.pages.map((p) => p.action)).toEqual(["unchanged", "unchanged", "unchanged"]);
      expect(server.totalMutations()).toBe(mutationsAfterRun1);
    }
  });

  it("a prose mutation triggers exactly one page update (and no attachment re-uploads)", async () => {
    const dir = await makeWorkspace();
    const publisher = createConfluencePublisher(LOOPBACK);
    const projection = await projectDocPackToAdf({
      workspaceDir: dir,
      options: { mode: "page-tree" },
    });
    const run1 = await publisher.publish(makeCtx(dir, projection, {}, { mode: "page-tree" }));
    const pageMap = pageMapFrom(run1.pages);
    const baseline = server.totalMutations();

    // Touch one flow's prose only, screenshots stay byte-identical.
    await fs.writeFile(
      path.join(dir, "docs", "checkout", "step-1.md"),
      "Go to **checkout**, now with new copy.\n",
      "utf8",
    );
    const mutated = await projectDocPackToAdf({
      workspaceDir: dir,
      options: { mode: "page-tree" },
    });

    const run2 = await publisher.publish(makeCtx(dir, mutated, pageMap, { mode: "page-tree" }));
    expect(run2.pages.map((p) => [p.section, p.action])).toEqual([
      ["project", "unchanged"],
      ["checkout", "updated"],
      ["login", "unchanged"],
    ]);
    expect(server.totalMutations() - baseline).toBe(3); // the pending marker, 1 page update, the new sha
    expect(server.counts.attachmentUploads).toBe(2); // unchanged since run 1 (2 flows × 1 png)

    // And the mutated projection is itself stable on the next publish.
    const run3 = await publisher.publish(makeCtx(dir, mutated, pageMap, { mode: "page-tree" }));
    expect(run3.pages.map((p) => p.action)).toEqual(["unchanged", "unchanged", "unchanged"]);
  });

  it("masks the API token as <CONFLUENCE_TOKEN> in errors even when the server echoes it", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    const publisher = createConfluencePublisher(LOOPBACK);
    server.failEchoingToken = true;

    let message = "";
    const errLines: string[] = [];
    try {
      await publisher.publish({
        ...makeCtx(dir, projection),
        log: { ...noopLog, error: (m) => errLines.push(m) },
      });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain(TOKEN);
    expect(message).toContain("<CONFLUENCE_TOKEN>");
    for (const line of errLines) expect(line).not.toContain(TOKEN);
  });
});

describe("confluence publisher, attachments on the v1 resource", () => {
  it("uploads through child/attachment (never the read-only v2 resource) and patches media file ids", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    const run1 = await createConfluencePublisher(LOOPBACK).publish(makeCtx(dir, projection));

    expect(server.v2UploadAttempts).toBe(0);
    expect(server.counts.attachmentUploads).toBe(2);
    const body = server.pages.get(run1.pages[0]!.id)!.bodyValue;
    for (const att of server.attachments.get(run1.pages[0]!.id)!.values()) {
      expect(body).toContain(`"id":"${att.fileId}"`);
      expect(att.comment).toBe(`docsxai-sha256:${att.sha256}`);
    }
  });

  it("re-uploads a changed screenshot as a new version of the same attachment", async () => {
    const dir = await makeWorkspace();
    const publisher = createConfluencePublisher(LOOPBACK);
    const run1 = await publisher.publish(
      makeCtx(dir, await projectDocPackToAdf({ workspaceDir: dir })),
    );
    const pageId = run1.pages[0]!.id;
    const before = new Map(
      [...server.attachments.get(pageId)!.values()].map((a) => [a.title, a.id]),
    );

    await fs.writeFile(
      path.join(dir, "docs", "checkout", "burned", "step-1.png"),
      Buffer.concat([PNG_A, Buffer.from([9])]),
    );
    const changed = await projectDocPackToAdf({ workspaceDir: dir });
    const run2 = await publisher.publish(makeCtx(dir, changed, pageMapFrom(run1.pages)));

    expect(run2.pages.map((p) => p.action)).toEqual(["updated"]);
    expect(server.counts.attachmentUploads).toBe(3); // only the changed png
    const after = [...server.attachments.get(pageId)!.values()];
    expect(after).toHaveLength(2);
    for (const a of after) expect(a.id).toBe(before.get(a.title));
    expect(server.v2UploadAttempts).toBe(0);
  });
});

describe("confluence publisher, partial failure", () => {
  it("surfaces the created page when an upload fails, and a retry updates it instead of duplicating", async () => {
    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    const publisher = createConfluencePublisher(LOOPBACK);
    const warnLines: string[] = [];
    server.failAttachmentUploads = true;

    let caught: (Error & { partial?: { pages: Array<Record<string, unknown>> } }) | undefined;
    try {
      await publisher.publish({
        ...makeCtx(dir, projection),
        log: { ...noopLog, warn: (m) => warnLines.push(m) },
      });
    } catch (e) {
      caught = e as typeof caught;
    }
    expect(caught?.message).toContain("HTTP 500");
    expect(caught?.partial?.pages).toHaveLength(1);
    expect(caught?.partial?.pages[0]).toMatchObject({ section: "project", action: "created" });
    expect(server.pages.size).toBe(1);
    const pageId = caught!.partial!.pages[0]!["id"] as string;
    expect(server.pages.has(pageId)).toBe(true);
    expect(warnLines.join("\n")).toContain(pageId);

    // Retry with the surfaced identity: same page, no second create.
    server.failAttachmentUploads = false;
    const retry = await publisher.publish(
      makeCtx(dir, projection, pageMapFrom(caught!.partial!.pages as never)),
    );
    expect(retry.pages.map((p) => [p.id, p.action])).toEqual([[pageId, "updated"]]);
    expect(server.counts.pageCreates).toBe(1);
    expect(server.pages.size).toBe(1);
    expect(server.attachments.get(pageId)!.size).toBe(2);

    // And the repaired page is now idempotent.
    const mutations = server.totalMutations();
    const rerun = await publisher.publish(makeCtx(dir, projection, { project: pageId }));
    expect(rerun.pages.map((p) => p.action)).toEqual(["unchanged"]);
    expect(server.totalMutations()).toBe(mutations);
  });
});

describe("confluence publisher, interrupted updates and manual edits", () => {
  /** Publishes pack A, then returns it with a changed pack B and the state of the one page. */
  async function publishedPair() {
    const dir = await makeWorkspace();
    const publisher = createConfluencePublisher(LOOPBACK);
    const packA = await projectDocPackToAdf({ workspaceDir: dir });
    const run = await publisher.publish(makeCtx(dir, packA));
    await fs.writeFile(path.join(dir, "docs", "checkout", "step-1.md"), "Copy of B.\n", "utf8");
    const packB = await projectDocPackToAdf({ workspaceDir: dir });
    const pageId = run.pages[0]!.id;
    const publish = (pack: AdfProjection) =>
      publisher.publish(makeCtx(dir, pack, { project: pageId }));
    const property = () =>
      [...server.properties.get(pageId)!.values()].find((p) => p.key === CONTENT_SHA_PROPERTY)!;
    return { packA, packB, publish, property, page: server.pages.get(pageId)! };
  }

  it("publishes the first pack again after an update whose last property write failed", async () => {
    const { packA, packB, publish, property, page } = await publishedPair();
    let propertyWrites = 0;
    server.intercept = (request) =>
      /^PUT .*\/properties\//.test(request) && ++propertyWrites === 2 ? { status: 500 } : undefined;
    await expect(publish(packB)).rejects.toThrow(/HTTP 500/);
    expect(page.bodyValue).toContain("Copy of B.");
    expect(property().value).toBe(PENDING_CONTENT_SHA);

    server.intercept = null;
    const baseline = server.totalMutations();
    const again = await publish(packA);
    expect(again.pages.map((p) => p.action)).toEqual(["updated"]);
    expect(page.bodyValue).not.toContain("Copy of B.");
    expect(server.totalMutations() - baseline).toBe(2); // already pending: the page and the sha
    expect((await publish(packA)).pages.map((p) => p.action)).toEqual(["unchanged"]);
  });

  it("changes nothing on the page when the pending marker cannot be written", async () => {
    const { packA, packB, publish, page } = await publishedPair();
    const version = page.version.number;
    server.intercept = (request) =>
      /^PUT .*\/properties\//.test(request) ? { status: 500 } : undefined;
    await expect(publish(packB)).rejects.toThrow(/HTTP 500/);
    expect(page.version.number).toBe(version);
    server.intercept = null;
    expect((await publish(packA)).pages.map((p) => p.action)).toEqual(["unchanged"]);
  });

  it("keeps an edit made by hand while the pack is unchanged, for one read per page", async () => {
    const { packA, publish, page } = await publishedPair();
    page.version = { number: page.version.number + 1 };
    page.bodyValue = "edited by hand";
    const baseline = server.totalMutations();
    const requests: string[] = [];
    server.intercept = (request) => {
      requests.push(request);
      return undefined;
    };
    expect((await publish(packA)).pages.map((p) => p.action)).toEqual(["unchanged"]);
    expect(page.bodyValue).toBe("edited by hand");
    expect(server.totalMutations()).toBe(baseline);
    expect(requests).toEqual([`GET /wiki/api/v2/pages/${page.id}/properties`]);
  });
});

describe("confluence plugin, loads through the real engine plugin runtime", () => {
  it("resolvePlugins({path: <built package>}) loads confluence:push and refuses plain-http endpoints", async () => {
    const registerJs = path.join(PKG_ROOT, "dist", "register.js");
    await fs.access(registerJs); // built package required, run `pnpm -r build` first

    const dir = await makeWorkspace();
    const registry = await resolvePlugins({
      workspaceDir: dir,
      sources: [{ path: PKG_ROOT }],
      enabledCapabilities: ["egress:*.atlassian.net"],
    });

    const record = registry.pluginsInfo("confluence");
    expect(record?.status).toBe("loaded");
    expect(record?.artifacts).toEqual([{ kind: "publisher", name: "confluence:push" }]);

    // The loaded publisher takes no test option, so it refuses the plain-http fake server.
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    const publisher = registry.getPublisher("confluence:push");
    await expect(publisher.publish(makeCtx(dir, projection))).rejects.toThrow(
      "base_url must be https",
    );
    expect(server.counts.pageCreates).toBe(0);
  });

  it("is disabled (not loaded) when the egress capability is not operator-enabled", async () => {
    const dir = await makeWorkspace();
    const registry = await resolvePlugins({
      workspaceDir: dir,
      sources: [{ path: PKG_ROOT }],
      enabledCapabilities: [],
    });
    expect(registry.pluginsInfo("confluence")?.status).toBe("disabled-by-capability-mismatch");
  });
});

describe("confluence publisher security & edge cases", () => {
  it("validates base_url: https required, no credentials, query, or fragment", async () => {
    expect(assertConfluenceBaseUrl("https://acme.atlassian.net")).toBe(
      "https://acme.atlassian.net",
    );
    expect(assertConfluenceBaseUrl("https://acme.atlassian.net///")).toBe(
      "https://acme.atlassian.net",
    );
    const credentialedBaseUrl = new URL("https://acme.atlassian.net");
    credentialedBaseUrl.username = "user";
    credentialedBaseUrl.password = "pass";
    for (const bad of [
      "not-a-url",
      "http://acme.atlassian.net",
      credentialedBaseUrl.href.replace(/\/$/, ""),
      "https://acme.atlassian.net?foo=bar",
      "https://acme.atlassian.net#frag",
      "https://acme.atlassian.net?",
      "https://acme.atlassian.net#",
      "https://acme.atlassian.net:8443",
      "https://evil.example.com",
      "https://169.254.169.254",
      "https://atlassian.net",
      "https://evil-atlassian.net",
      "http://127.0.0.1:8080",
    ]) {
      expect(() => assertConfluenceBaseUrl(bad)).toThrow(/base_url/);
    }
    expect(assertConfluenceBaseUrl("http://127.0.0.1:8080", LOOPBACK)).toBe(
      "http://127.0.0.1:8080",
    );
    expect(() => new ConfluenceClient("https://evil.example.com", EMAIL, TOKEN, (s) => s)).toThrow(
      /atlassian\.net/,
    );

    const dir = await makeWorkspace();
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    await expect(
      createConfluencePublisher().publish(
        makeCtx(dir, projection, {}, { allowLoopbackHttp: true }),
      ),
    ).rejects.toThrow("base_url must be https");
    expect(server.counts.pageCreates).toBe(0);
  });

  it("refuses attachment sourcePath outside workspace and symlinks, and recomputes sha256 from bytes", async () => {
    const dir = await makeWorkspace();
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "docsxai-confluence-outside-"));
    tempDirs.push(outside);
    const secretFile = path.join(outside, "secret.txt");
    await fs.writeFile(secretFile, "super-secret", "utf8");

    const publisher = createConfluencePublisher(LOOPBACK);

    // Path traversal / outside workspace
    const escaped = await projectDocPackToAdf({ workspaceDir: dir });
    escaped.documents[0]!.attachments[0]!.sourcePath = secretFile;
    await expect(publisher.publish(makeCtx(dir, escaped))).rejects.toThrow(/escapes workspace/);
    expect(server.counts.pageCreates).toBe(0);

    // Symlink escaping workspace
    const extLink = path.join(dir, "docs", "checkout", "burned", "ext-link.png");
    await fs.symlink(secretFile, extLink);
    const symEscape = await projectDocPackToAdf({ workspaceDir: dir });
    symEscape.documents[0]!.attachments[0]!.sourcePath = extLink;
    await expect(publisher.publish(makeCtx(dir, symEscape))).rejects.toThrow(/escapes workspace/);
    expect(server.counts.pageCreates).toBe(0);

    // Symlink staying inside workspace (refused by readRegularFile)
    const intLink = path.join(dir, "docs", "checkout", "burned", "int-link.png");
    await fs.symlink(path.join(dir, "docs", "checkout", "burned", "step-1.png"), intLink);
    const symInternal = await projectDocPackToAdf({ workspaceDir: dir });
    symInternal.documents[0]!.attachments[0]!.sourcePath = intLink;
    await expect(publisher.publish(makeCtx(dir, symInternal))).rejects.toThrow(/symlink/);
    expect(server.counts.pageCreates).toBe(0);

    // Forged sha256 is ignored; actual bytes are hashed.
    const forged = await projectDocPackToAdf({ workspaceDir: dir });
    const att0 = forged.documents[0]!.attachments[0]!;
    const realSha = createHash("sha256")
      .update(await fs.readFile(att0.sourcePath))
      .digest("hex");
    att0.sha256 = "0".repeat(64);
    const res = await publisher.publish(makeCtx(dir, forged));
    const uploaded = server.attachments.get(res.pages[0]!.id)!.get(att0.fileName)!;
    expect(uploaded.comment).toBe(`docsxai-sha256:${realSha}`);

    // Size cap enforced by readRegularFile.
    const bigFile = path.join(dir, "docs", "checkout", "burned", "big.bin");
    await fs.writeFile(bigFile, Buffer.alloc(64, 1));
    await expect(readRegularFile(bigFile, 16)).rejects.toThrow(/larger than 16 bytes/);
  });

  it("refuses a FIFO attachment without hanging", async () => {
    const dir = await makeWorkspace();
    const fifo = path.join(dir, "docs", "checkout", "burned", "pipe.png");
    try {
      await promisify(execFile)("mkfifo", [fifo]);
    } catch {
      return; // skip if mkfifo unavailable
    }
    const projection = await projectDocPackToAdf({ workspaceDir: dir });
    projection.documents[0]!.attachments[0]!.sourcePath = fifo;
    await expect(
      createConfluencePublisher(LOOPBACK).publish(makeCtx(dir, projection)),
    ).rejects.toThrow(/not a regular file/);
  });

  it("uses Object.hasOwn on page_map so prototype keys like constructor/toString create pages", async () => {
    const dir = await makeWorkspace();
    const projection: AdfProjection = {
      mode: "single",
      documents: [
        {
          section: "constructor",
          title: "Constructor section",
          adf: { version: 1, type: "doc", content: [] },
          attachments: [],
        },
        {
          section: "toString",
          title: "toString section",
          adf: { version: 1, type: "doc", content: [] },
          attachments: [],
        },
      ],
      warnings: [],
    };
    const res = await createConfluencePublisher(LOOPBACK).publish(makeCtx(dir, projection, {}));
    expect(res.pages.map((p) => [p.section, p.action])).toEqual([
      ["constructor", "created"],
      ["toString", "created"],
    ]);
  });

  it("handles an empty page-tree projection without crashing", async () => {
    const dir = await makeWorkspace();
    const projection: AdfProjection = { mode: "page-tree", documents: [], warnings: [] };
    const res = await createConfluencePublisher(LOOPBACK).publish(makeCtx(dir, projection));
    expect(res.ok).toBe(true);
    expect(res.pages).toEqual([]);
    expect(server.totalMutations()).toBe(0);
  });
});

describe("ConfluenceClient encoding, pagination, and timeout", () => {
  it("encodes all path parameters and passes redirect:'error' + AbortSignal to fetch", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify({ results: [{ id: "att-1", title: "a.png" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    try {
      const client = new ConfluenceClient("https://acme.atlassian.net", EMAIL, TOKEN, (s) => s);
      const id = "a/b?c#d";
      const adf = { version: 1 as const, type: "doc" as const, content: [] };
      await client.getPage(id);
      await client.updatePage({ id, title: "t", version: 2, adf });
      await client.getContentProperty(id, "k&1");
      await client.createContentProperty(id, "k", "v");
      await client.updateContentProperty(
        id,
        { id: "p/1?x", key: "k", value: "v", version: { number: 1 } },
        "v2",
      );
      await client.listAttachments(id);
      await client.uploadAttachment({
        pageId: id,
        fileName: "shot.png",
        data: PNG_A,
        comment: "c",
        existingId: "e/1#2",
      });

      const enc = encodeURIComponent(id);
      expect(calls.map((c) => new URL(c.url).pathname + new URL(c.url).search)).toEqual([
        `/wiki/api/v2/pages/${enc}`,
        `/wiki/api/v2/pages/${enc}`,
        `/wiki/api/v2/pages/${enc}/properties?key=k%261`,
        `/wiki/api/v2/pages/${enc}/properties`,
        `/wiki/api/v2/pages/${enc}/properties/p%2F1%3Fx`,
        `/wiki/api/v2/pages/${enc}/attachments?limit=250`,
        `/wiki/rest/api/content/${enc}/child/attachment/e%2F1%232/data`,
      ]);
      for (const c of calls) {
        expect(c.init?.redirect).toBe("error");
        expect(c.init?.signal).toBeInstanceOf(AbortSignal);
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("retries a 429 after the wait Retry-After names", async () => {
    const waits: number[] = [];
    const client = new ConfluenceClient(server.baseUrl, EMAIL, TOKEN, (s) => s, {
      ...LOOPBACK,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    const requests: string[] = [];
    server.intercept = (request) => {
      requests.push(request);
      return requests.length === 1 ? { status: 429, headers: { "retry-after": "2" } } : undefined;
    };
    const page = await client.createPage({
      spaceId: "777",
      title: "Retried",
      adf: { version: 1, type: "doc", content: [] },
    });
    expect(server.pages.get(page.id)!.title).toBe("Retried");
    expect(requests).toEqual(["POST /wiki/api/v2/pages", "POST /wiki/api/v2/pages"]);
    expect(waits).toEqual([2000]);
    expect(server.counts.pageCreates).toBe(1);
  });

  it("follows _links.next pagination and refuses cross-origin, repeated, and runaway links", async () => {
    const client = new ConfluenceClient(server.baseUrl, EMAIL, TOKEN, (s) => s, LOOPBACK);
    const page = await client.createPage({
      spaceId: "777",
      title: "Paged",
      adf: { version: 1, type: "doc", content: [] },
    });
    for (let i = 0; i < 5; i++) {
      await client.uploadAttachment({
        pageId: page.id,
        fileName: `img-${i}.png`,
        data: PNG_A,
        comment: `c-${i}`,
      });
    }

    // Multi-page relative _links.next
    server.attachmentPageSize = 2;
    const listed = await client.listAttachments(page.id);
    expect(listed.map((a) => a.title)).toEqual([
      "img-0.png",
      "img-1.png",
      "img-2.png",
      "img-3.png",
      "img-4.png",
    ]);

    // Same-origin absolute _links.next works (one hop to a page without next)
    server.attachmentPageSize = undefined;
    const origFetch = globalThis.fetch;
    let hop = 0;
    globalThis.fetch = async () => {
      hop++;
      if (hop === 1) {
        return new Response(
          JSON.stringify({
            results: [{ id: "a1", title: "one.png" }],
            _links: { next: `${server.baseUrl}/wiki/api/v2/pages/${page.id}/attachments?cursor=2` },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ results: [{ id: "a2", title: "two.png" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    try {
      const absListed = await client.listAttachments(page.id);
      expect(absListed.map((a) => a.title)).toEqual(["one.png", "two.png"]);
    } finally {
      globalThis.fetch = origFetch;
    }

    // Cross-origin _links.next rejected
    server.attachmentNextLink = "https://evil.example/wiki/api/v2/pages/1/attachments?cursor=2";
    await expect(client.listAttachments(page.id)).rejects.toThrow(/escaped the configured origin/);

    // Repeated _links.next rejected
    server.attachmentNextLink = `/wiki/api/v2/pages/${page.id}/attachments?limit=250`;
    await expect(client.listAttachments(page.id)).rejects.toThrow(/repeated _links\.next/);

    // Runaway pagination capped at MAX_ATTACHMENT_PAGES
    let seq = 0;
    globalThis.fetch = async () => {
      seq++;
      return new Response(
        JSON.stringify({
          results: [{ id: `a-${seq}`, title: `f-${seq}.png` }],
          _links: { next: `/wiki/api/v2/pages/${page.id}/attachments?cursor=${seq}` },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    try {
      await expect(client.listAttachments(page.id)).rejects.toThrow(
        new RegExp(`exceeded ${MAX_ATTACHMENT_PAGES} pages`),
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("enforces bounded response reads, masks tokens before truncating, and rejects symlink projections", async () => {
    await expect(readBoundedText(new Response("x".repeat(100)), 10)).rejects.toThrow(
      /over 10 bytes/,
    );
    expect(await readBoundedText(new Response("y".repeat(100)), 10, true)).toBe("y".repeat(10));

    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response("x".repeat(495) + TOKEN, { status: 500 });
    try {
      const client = new ConfluenceClient("https://acme.atlassian.net", EMAIL, TOKEN, (s) =>
        s.split(TOKEN).join("<CONFLUENCE_TOKEN>"),
      );
      let msg = "";
      try {
        await client.getPage("1");
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toContain("<CONF");
      expect(msg).not.toContain(TOKEN.slice(0, 5));
    } finally {
      globalThis.fetch = origFetch;
    }

    globalThis.fetch = async () =>
      new Response("a".repeat(MAX_RESPONSE_BYTES + 1), { status: 200 });
    try {
      const client = new ConfluenceClient("https://acme.atlassian.net", EMAIL, TOKEN, (s) => s);
      await expect(client.getPage("1")).rejects.toThrow(/over 8388608 bytes/);
    } finally {
      globalThis.fetch = origFetch;
    }

    const dir = await makeWorkspace();
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "docsxai-confluence-proj-"));
    tempDirs.push(outside);
    const outsideProj = path.join(outside, "projection.json");
    await fs.writeFile(
      outsideProj,
      JSON.stringify({ mode: "single", documents: [], warnings: [] }),
    );
    await fs.mkdir(path.join(dir, ".export", "adf"), { recursive: true });
    await fs.symlink(outsideProj, path.join(dir, ".export", "adf", "projection.json"));
    const ctx = makeCtx(dir, undefined as unknown as AdfProjection);
    await expect(createConfluencePublisher(LOOPBACK).publish(ctx)).rejects.toThrow(
      /escapes workspace/,
    );
  });
});
