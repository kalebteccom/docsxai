// The login run_flows gives its browser sessions: connection-level strategies from the descriptor and
// the server's environment, cached sessions from the store the role names. The launcher is stubbed,
// so the options it gets are what is checked.

import { promises as fs } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const launched = vi.hoisted(() => ({ opts: [] as Array<Record<string, unknown>> }));
vi.mock("@docsxai/engine", async (orig) => ({
  ...(await orig<typeof import("@docsxai/engine")>()),
  launchPlaywrightSession: (opts: Record<string, unknown>) => {
    launched.opts.push(opts);
    return Promise.reject(new Error("stub launcher"));
  },
}));
const { BackendStateCache } = await import("@docsxai/engine");
const { runFlowsTool } = await import("../src/tools/run-flows.js");

const SECRET = "a-secret-value";
const APP = "http://127.0.0.1:3000";
const PAT = { strategy: "pat-header", creds_env: { token: "APP_TOKEN" } };
let root = "";
let ws = "";

beforeEach(async () => {
  launched.opts = [];
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "docsxai-mcp-login-")));
  ws = path.join(root, "ws");
  await fs.mkdir(path.join(ws, "flows"), { recursive: true });
  await fs.mkdir(path.join(ws, "auth"));
  await fs.writeFile(
    path.join(ws, "flows", "f.flow.yaml"),
    "name: f\nlocators: { b: '#b' }\nsteps:\n  - id: s\n    action: hover\n    target: $b\n    success: { visible: $b }\n",
  );
  await writeConfig({});
  vi.stubEnv("APP_TOKEN", SECRET);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

async function writeConfig(extra: Record<string, unknown>): Promise<void> {
  const base = { schema: "docsxai/workspace@1", created_at: "2026-01-01T00:00:00.000Z" };
  await fs.writeFile(
    path.join(ws, ".docsxai.json"),
    JSON.stringify({ ...base, app_url: APP, ...extra }),
  );
}
async function writeRole(role: Record<string, unknown>): Promise<void> {
  await fs.writeFile(
    path.join(ws, "auth", "strategy.yaml"),
    JSON.stringify({
      schema: "docsxai/auth-strategy@1",
      default_role: "editor",
      roles: { editor: role },
    }),
  );
}
const run = async (args: Record<string, unknown> = {}, overHttp = false) =>
  (await runFlowsTool.handler(
    { workspace: ws, ...args },
    overHttp ? { workspaceRoot: root } : {},
  )) as unknown as { ok: boolean; error?: string; hint?: string };

describe("run_flows, a role that signs in on every connection", () => {
  it("launches with the header for the app's origin", async () => {
    await writeRole(PAT);
    for (const overHttp of [false, true]) {
      launched.opts = [];
      const res = await run({}, overHttp);
      expect(launched.opts[0]!.contextOptions).toEqual({
        originHeaders: { origin: APP, headers: { Authorization: `Bearer ${SECRET}` } },
      });
      expect(JSON.stringify(res)).not.toContain(SECRET);
    }
  });

  it("over HTTP is used for the origin of app_url only", async () => {
    await writeRole(PAT);
    const baseUrl = "http://127.0.0.1:4000/";
    const refused = await run({ baseUrl }, true);
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("signs in to the origin of app_url only");
    expect(launched.opts).toEqual([]);
    expect((await run({ baseUrl: `${APP}/other` }, true)).ok).toBe(true);
    // On stdio the caller is the operator.
    await run({ baseUrl });
    expect(launched.opts.at(-1)!.contextOptions).toMatchObject({
      originHeaders: { origin: "http://127.0.0.1:4000" },
    });
  });

  it("names an unset variable on stdio and not over HTTP", async () => {
    await writeRole(PAT);
    vi.stubEnv("APP_TOKEN", "");
    const local = await run();
    expect(local.error).toContain("$APP_TOKEN");
    expect(local.hint).toContain("docsxai capture-auth");
    const remote = await run({}, true);
    expect(remote.error).toBe("the role's login is not set up on the server");
    expect(launched.opts).toEqual([]);
  });

  it("is not loaded for an attached browser", async () => {
    await writeRole(PAT);
    await run({ cdp: "http://127.0.0.1:9222" });
    expect(launched.opts).toHaveLength(1);
    expect(launched.opts[0]).not.toHaveProperty("contextOptions");
  });
});

describe("run_flows, a session cached on the backend", () => {
  const TOKEN = "ci-token";
  const cacheKey = Buffer.alloc(32, 7).toString("base64");
  const role = { strategy: "manual-capture", cache: { enabled: true, store: "backend" } };
  const storageState = { cookies: [], origins: [{ origin: APP, localStorage: [] }] };
  let server: Server;

  beforeEach(async () => {
    // The one backend route in play: it keeps the envelope it is given.
    let envelope = "";
    server = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        res.writeHead(401).end();
      } else if (req.url !== "/v1/workspaces/w1/auth-cache/editor") {
        res.writeHead(404).end();
      } else if (req.method === "PUT") {
        req.setEncoding("utf8");
        req.on("data", (c: string) => (envelope += c));
        req.on("end", () => res.writeHead(204).end());
      } else {
        res.writeHead(200, { "content-type": "application/json" }).end(envelope);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await writeConfig({ backend_url: baseUrl, backend_workspace_id: "w1" });
    await writeRole(role);
    vi.stubEnv("DOCSX_TOKEN", TOKEN);
    vi.stubEnv("DOCSX_CACHE_KEY", cacheKey);
    await new BackendStateCache({ baseUrl, token: TOKEN, workspaceId: "w1", cacheKey }).save(
      "editor",
      { storageState },
      { cache: { ttl: "1h" } },
    );
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("is read from there", async () => {
    await run();
    expect(launched.opts[0]!.storageState).toEqual(storageState);
  });

  it("is an error with a next step when no key is set or the token is refused", async () => {
    vi.stubEnv("DOCSX_CACHE_KEY", "");
    expect((await run()).error).toContain("requires DOCSX_CACHE_KEY");
    vi.stubEnv("DOCSX_CACHE_KEY", cacheKey);
    vi.stubEnv("DOCSX_TOKEN", "another-token");
    const res = await run();
    expect(res.error).toContain("401");
    expect(res.hint).toContain("sign in");
    expect(launched.opts).toEqual([]);
  });
});
