import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { WebhookConfig, WebhookStrategy } from "../src/api.js";
import { MemoryStore } from "../src/index.js";
import {
  MAX_PAGE_IDS_LENGTH,
  MAX_WARNING_LENGTH,
  publishDetail,
  publishStoppedDetail,
} from "../src/publish-summary.js";
import { runStrategy, type StrategyRunInfo } from "../src/strategy.js";
import type { WebhookJob } from "../src/webhook.js";

const FAKE_BIN = fileURLToPath(new URL("./fixtures/fake-engine.cjs", import.meta.url));
const PROJECTION_PLUGIN_DIR = fileURLToPath(
  new URL("./fixtures/projection-plugin", import.meta.url),
);
const RECORDER_PLUGIN_DIR = fileURLToPath(new URL("./fixtures/recorder-plugin", import.meta.url));

function makeJob(
  strategy: WebhookStrategy,
  payload: unknown,
  extra: Partial<WebhookConfig> = {},
): WebhookJob {
  return {
    delivery_id: "d-strategy",
    event: "push",
    workspace_id: "ws",
    project_id: "p",
    repo: "octo-org/docs-site",
    config: {
      repo: "octo-org/docs-site",
      events: ["push"],
      strategy,
      workspace_rev: "head",
      secret_env: "DOCSX_WEBHOOK_SECRET",
      enabled: true,
      ...extra,
    },
    payload,
  };
}

let workspaceDir = "";
let run: StrategyRunInfo;

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "docsxai-strategy-"));
  run = { ok: true, summary: "documented 3 flows, 0 drifted", workspace_dir: workspaceDir };
});
afterEach(() => {
  fs.rmSync(workspaceDir, { recursive: true, force: true });
});

// --- fake GitHub API ----------------------------------------------------------

interface RecordedRequest {
  method: string;
  url: string;
  auth: string | undefined;
  body: unknown;
}
let ghRequests: RecordedRequest[] = [];
let ghStatus = 201;
let ghServer: http.Server;
let ghBase = "";

beforeAll(async () => {
  ghServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      ghRequests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        auth: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null"),
      });
      res.writeHead(ghStatus, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: 1 }));
    });
  });
  ghBase = await new Promise<string>((resolve) => {
    ghServer.listen(0, "127.0.0.1", () => {
      const addr = ghServer.address() as { port: number };
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
});
afterAll(() => {
  ghServer.close();
});
beforeEach(() => {
  ghRequests = [];
  ghStatus = 201;
});

describe("pr-comment strategy", () => {
  const deps = () => ({
    githubApiBase: ghBase,
    env: { GITHUB_APP_TOKEN: "gh-token" } as NodeJS.ProcessEnv,
  });

  it("posts a PR issue-comment for pull_request payloads", async () => {
    const job = makeJob("pr-comment", { pull_request: { number: 7 } });
    job.event = "pull_request";
    const result = await runStrategy(job, run, deps());
    expect(result).toMatchObject({
      strategy: "pr-comment",
      ok: true,
      detail: "commented on PR #7",
    });
    expect(ghRequests).toHaveLength(1);
    expect(ghRequests[0]).toMatchObject({
      method: "POST",
      url: "/repos/octo-org/docs-site/issues/7/comments",
      auth: "Bearer gh-token",
    });
    const body = (ghRequests[0]!.body as { body: string }).body;
    expect(body).toContain("docsxai run passed");
    expect(body).toContain("documented 3 flows");
  });

  it("falls back to a commit comment for push payloads", async () => {
    const sha = "59b20b8d5c6ff8d09518454d4dd8b7b30f095ab5";
    const job = makeJob("pr-comment", { head_commit: { id: sha } });
    const result = await runStrategy(job, run, deps());
    expect(result.ok).toBe(true);
    expect(ghRequests[0]!.url).toBe(`/repos/octo-org/docs-site/commits/${sha}/comments`);
  });

  it("prefers an injected tokenProvider over the env token", async () => {
    const job = makeJob("pr-comment", { pull_request: { number: 1 } });
    await runStrategy(job, run, {
      ...deps(),
      tokenProvider: () => Promise.resolve("installation-token"),
    });
    expect(ghRequests[0]!.auth).toBe("Bearer installation-token");
  });

  it("fails without any token and posts nothing", async () => {
    const job = makeJob("pr-comment", { pull_request: { number: 1 } });
    const result = await runStrategy(job, run, { githubApiBase: ghBase, env: {} });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("no GitHub token");
    expect(ghRequests).toHaveLength(0);
  });

  it("surfaces GitHub API errors as a failed result", async () => {
    ghStatus = 502;
    const job = makeJob("pr-comment", { pull_request: { number: 1 } });
    const result = await runStrategy(job, run, deps());
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("502");
  });

  it("fails cleanly when the payload identifies neither a PR nor a commit", async () => {
    const job = makeJob("pr-comment", { zen: "Approachable is better than simple." });
    const result = await runStrategy(job, run, deps());
    expect(result.ok).toBe(false);
    expect(ghRequests).toHaveLength(0);
  });

  it("rejects traversal commit SHAs and non-positive/fractional PR numbers", async () => {
    for (const payload of [
      { head_commit: { id: "../../admin/foo" } },
      { after: "59b20b8d5c6ff8d09518454d4dd8b7b30f095ab5/extra" },
      { pull_request: { number: -1 } },
      { pull_request: { number: 1.5 } },
    ]) {
      const result = await runStrategy(makeJob("pr-comment", payload), run, deps());
      expect(result.ok).toBe(false);
    }
    expect(ghRequests).toHaveLength(0);
  });

  it("disables redirects and cancels response body on ok and error", async () => {
    for (const status of [201, 502]) {
      let seenRedirect: RequestInit["redirect"];
      let cancelled = false;
      const body = new ReadableStream({
        cancel() {
          cancelled = true;
        },
      });
      const fakeFetch: typeof fetch = (_input, init) => {
        seenRedirect = init?.redirect;
        return Promise.resolve(new Response(body, { status }));
      };
      const job = makeJob("pr-comment", { pull_request: { number: 3 } });
      const result = await runStrategy(job, run, { ...deps(), fetchImpl: fakeFetch });
      expect(seenRedirect).toBe("error");
      expect(cancelled).toBe(true);
      expect(result.ok).toBe(status === 201);
    }
  });
});

describe("viewer-refresh strategy", () => {
  it("re-renders the viewer with the engine and records the artifact as a blob", async () => {
    const store = new MemoryStore();
    const job = makeJob("viewer-refresh", {});
    const result = await runStrategy(job, run, { engineBin: FAKE_BIN, store });
    expect(result.ok).toBe(true);
    const rendered = fs.readFileSync(path.join(workspaceDir, ".viewer", "index.html"));
    expect(rendered.toString()).toBe("<html>fake viewer</html>");
    const sha = createHash("sha256").update(rendered).digest("hex");
    expect(store.hasBlob(sha)).toEqual({ sha256: sha, bytes: rendered.byteLength });
    expect(result.detail).toContain(`sha256 ${sha},`);
  });

  it("reports a failed render", async () => {
    const job = makeJob("viewer-refresh", {});
    const result = await runStrategy(job, run, {
      engineBin: FAKE_BIN,
      store: new MemoryStore(),
      env: { ...process.env, FAKE_ENGINE_EXIT: "3" },
    });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("exited 3");
  });
});

describe("wiki-push strategy", () => {
  const env = {
    DOCSX_BACKEND_PLUGIN_DIRS: [RECORDER_PLUGIN_DIR, PROJECTION_PLUGIN_DIR].join(path.delimiter),
  } as NodeJS.ProcessEnv;
  const deps = { env, engineBin: FAKE_BIN };
  const pushJob = (pluginConfig: Record<string, unknown> = {}, plugin = "projection:push") =>
    makeJob("wiki-push", {}, { plugin, plugin_config: pluginConfig });
  const readJson = (file: string) =>
    JSON.parse(fs.readFileSync(path.join(workspaceDir, file), "utf8"));
  const published = () => fs.existsSync(path.join(workspaceDir, "published"));

  /** An engine bin whose `export` runs `body` with the workspace path in `ws`. */
  function engineExporting(body: string): string {
    const bin = path.join(workspaceDir, "engine.cjs");
    fs.writeFileSync(
      bin,
      `const fs = require("node:fs"); const path = require("node:path");
const ws = process.argv[4]; const out = path.join(ws, ".export", "adf");
${body}
`,
    );
    return bin;
  }

  it("loads the publisher plugin from DOCSX_BACKEND_PLUGIN_DIRS and reports the PublishResult", async () => {
    const result = await runStrategy(pushJob({ space: "DOCS" }, "recorder:push"), run, deps);
    expect(result).toMatchObject({ strategy: "wiki-push", ok: true });
    expect(result.detail).toContain("fake-wiki/SPACE");
    expect(result.detail).toContain("1 created");
    expect(result.detail).toContain("1 updated");
    const call = readJson("publish-call.json");
    expect(call.config).toMatchObject({ space: "DOCS" });
    expect(call.projection).toEqual(readJson(".export/adf/projection.json"));
  });

  it("exports the projection with the engine and publishes it", async () => {
    const result = await runStrategy(pushJob(), run, deps);
    expect(result).toEqual({
      strategy: "wiki-push",
      ok: true,
      detail: 'published to projection-wiki: 1 created; page ids {"project":"1000"}',
    });
    expect(readJson("fake-export.json")).toEqual({
      argv: ["export", "adf", workspaceDir],
      cwd: fs.realpathSync(workspaceDir),
      guard: "1",
    });
  });

  it("exports a page per flow when plugin_config.mode is page-tree", async () => {
    const result = await runStrategy(pushJob({ mode: "page-tree" }), run, deps);
    expect(result.ok).toBe(true);
    expect(result.detail).toContain('page ids {"project":"1000","checkout":"1001"}');
    expect(readJson("fake-export.json").argv).toEqual([
      "export",
      "adf",
      workspaceDir,
      "--mode",
      "page-tree",
    ]);
  });

  it("publishes nothing when the run failed", async () => {
    const result = await runStrategy(pushJob(), { ...run, ok: false }, deps);
    expect(result).toEqual({
      strategy: "wiki-push",
      ok: false,
      detail: "nothing published because the run failed",
    });
    expect(fs.readdirSync(workspaceDir)).toEqual([]);
  });

  it("fails with the export's own message when the export exits non-zero", async () => {
    const engineBin = engineExporting(
      `process.stderr.write("export adf: bad flow file\\n  next: docsxai lint x\\n"); process.exit(1);`,
    );
    const result = await runStrategy(pushJob(), run, { env, engineBin });
    expect(result).toMatchObject({
      ok: false,
      detail: "export exited 1: export adf: bad flow file",
    });
    expect(published()).toBe(false);
  });

  it.each([
    ["is missing", "", "left no projection file"],
    [
      "is a symlink",
      `fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(ws, "p.json"), '{"mode":"single","documents":[]}'); fs.symlinkSync(path.join(ws, "p.json"), path.join(out, "projection.json"));`,
      "left no projection file",
    ],
    [
      "is not JSON",
      `fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, "projection.json"), "{");`,
      "not readable JSON",
    ],
  ])("publishes nothing when the projection %s", async (_label, body, reason) => {
    const result = await runStrategy(pushJob(), run, { env, engineBin: engineExporting(body) });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain(reason);
    expect(published()).toBe(false);
  });

  it("publishes nothing when the export directory leads outside the workspace", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "docsxai-outside-"));
    try {
      fs.writeFileSync(path.join(outside, "projection.json"), '{"mode":"single","documents":[]}');
      const engineBin = engineExporting(
        `fs.mkdirSync(path.dirname(out)); fs.symlinkSync(${JSON.stringify(outside)}, out, "dir");`,
      );
      const result = await runStrategy(pushJob(), run, { env, engineBin });
      expect(result).toMatchObject({ ok: false, detail: "the export left no projection file" });
      expect(published()).toBe(false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("quotes the last warning, on one line and cut short, when the publisher reports a failure", async () => {
    const result = await runStrategy(pushJob({ outcome: "refused" }), run, deps);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("the publisher reported a failure for projection-wiki");
    expect(result.detail).toContain("(2 warnings)");
    expect(result.detail).toContain("; last warning: conflict in [workspace]/docs xxx");
    expect(result.detail).not.toContain("first warning");
    expect(result.detail).not.toContain("\n");
    expect(result.detail.length).toBeLessThan(600);
  });

  it("keeps the ids of the pages written before the publisher stopped", async () => {
    const result = await runStrategy(pushJob({ outcome: "stopped" }), run, deps);
    expect(result).toEqual({
      strategy: "wiki-push",
      ok: false,
      detail: 'publishing stopped: upload failed with status 500; page ids {"project":"1000"}',
      log: "publishing stopped: upload failed\nwith status 500",
    });
  });

  it("fails when the configured publisher is not registered", async () => {
    const result = await runStrategy(pushJob({}, "confluence:push"), run, deps);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('publisher "confluence:push" not found');
    expect(result.detail).toContain("recorder:push");
  });
});

describe("publishStoppedDetail", () => {
  it("cuts a long error and keeps the page ids after it", () => {
    const page = { id: "1000", action: "created", section: "project" };
    const error = new Error(`failed in ${workspaceDir}/docs\n${"x".repeat(5000)}`);
    const detail = publishStoppedDetail(error, [page], workspaceDir);
    expect(detail).toContain("publishing stopped: failed in [workspace]/docs xxx");
    expect(detail.endsWith('...; page ids {"project":"1000"}')).toBe(true);
    expect(detail.length).toBeLessThan(MAX_WARNING_LENGTH + 100);
  });
});

describe("publishDetail", () => {
  it("keeps whole page id pairs within the limit and counts the rest", () => {
    const pages = Array.from({ length: 200 }, (_, i) => ({
      id: String(100000 + i),
      action: "updated",
      section: `flow-${i}`,
    }));
    const detail = publishDetail({ ok: true, target: "wiki", pages, warnings: [] }, workspaceDir);
    const m = /; page ids (\{.*\}) and (\d+) more$/.exec(detail);
    const shown = JSON.parse(m![1]!) as Record<string, string>;
    expect(m![1]!.length).toBeLessThanOrEqual(MAX_PAGE_IDS_LENGTH + 2);
    expect(shown["flow-0"]).toBe("100000");
    expect(Object.keys(shown).length + Number(m![2])).toBe(200);
  });
});
