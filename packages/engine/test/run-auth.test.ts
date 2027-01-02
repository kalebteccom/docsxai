// The login a run starts with. Connection-level strategies (HTTP Basic, client certificate, token
// header) are read from the descriptor and the environment on every run and cached nowhere; the rest
// load the session `capture-auth` cached, locally or encrypted on the backend. The browser launcher
// is stubbed, so the options it gets are what is checked.

import { createBackendStub } from "@docsxai/backend";
import { existsSync, promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackendClient } from "../src/backend-client.js";
import { makeFixtureJwt } from "./fixtures/auth-servers.js";

const launched = vi.hoisted(() => ({ opts: [] as Array<Record<string, unknown>> }));
vi.mock("../src/playwright-driver.js", async (orig) => ({
  ...(await orig<typeof import("../src/playwright-driver.js")>()),
  launchPlaywrightSession: (opts: Record<string, unknown>) => {
    launched.opts.push(opts);
    return Promise.reject(new Error("stub launcher"));
  },
}));
const { main } = await import("../src/cli.js");
const { launchPlaywrightSession } = await vi.importActual<
  typeof import("../src/playwright-driver.js")
>("../src/playwright-driver.js");

const tlsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "tls");
const CERT = path.join(tlsDir, "test-only-client.pem");
const KEY = path.join(tlsDir, "test-only-client.key");
const SECRET = "a-secret-value";

let ws = "";
let out = "";
let err = "";
beforeEach(async () => {
  launched.opts = [];
  out = "";
  err = "";
  ws = await fs.mkdtemp(path.join(os.tmpdir(), "docsxai-run-auth-"));
  await fs.mkdir(path.join(ws, "flows"));
  await fs.mkdir(path.join(ws, "auth"));
  await fs.writeFile(
    path.join(ws, "flows", "f.flow.yaml"),
    "name: f\nlocators: { b: '#b' }\nsteps:\n  - id: s\n    action: hover\n    target: $b\n    success: { visible: $b }\n",
  );
  await writeConfig({});
  vi.stubEnv("APP_USER", "ada");
  vi.stubEnv("APP_SECRET", SECRET);
  vi.stubEnv("APP_CERT", CERT);
  vi.stubEnv("APP_KEY", KEY);
  vi.spyOn(process.stdout, "write").mockImplementation((c: unknown) => {
    out += String(c);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((c: unknown) => {
    err += String(c);
    return true;
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(ws, { recursive: true, force: true });
});

async function writeConfig(extra: Record<string, unknown>): Promise<void> {
  const base = {
    schema: "docsxai/workspace@1",
    created_at: "2026-01-01T00:00:00.000Z",
    app_url: "https://app.example.test/start",
  };
  await fs.writeFile(path.join(ws, ".docsxai.json"), JSON.stringify({ ...base, ...extra }));
}

async function writeRole(role: Record<string, unknown>): Promise<void> {
  const descriptor = {
    schema: "docsxai/auth-strategy@1",
    default_role: "editor",
    roles: { editor: role },
  };
  // JSON is YAML, so the descriptor needs no template.
  await fs.writeFile(path.join(ws, "auth", "strategy.yaml"), JSON.stringify(descriptor));
}

const BASIC = {
  strategy: "http-basic",
  creds_env: { username: "APP_USER", password: "APP_SECRET" },
};
const PAT = { strategy: "pat-header", creds_env: { token: "APP_SECRET" } };
const MTLS = { strategy: "mtls", creds_env: { cert: "APP_CERT", key: "APP_KEY" } };
const ORIGIN = "https://app.example.test";

const CONTEXT_OPTIONS: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
  ["http-basic", BASIC, { httpCredentials: { username: "ada", password: SECRET, origin: ORIGIN } }],
  [
    "pat-header",
    PAT,
    { originHeaders: { origin: ORIGIN, headers: { Authorization: `Bearer ${SECRET}` } } },
  ],
  ["mtls", MTLS, { clientCertificates: [{ origin: ORIGIN, certPath: CERT, keyPath: KEY }] }],
];

describe("connection-level strategies", () => {
  it.each(CONTEXT_OPTIONS)("run launches %s with its context options", async (_n, role, want) => {
    await writeRole(role);
    expect(await main(["run", ws])).toBe(1); // the stub launcher always fails
    expect(launched.opts).toHaveLength(1);
    expect(launched.opts[0]).toMatchObject({
      contextOptions: want,
      storageState: { cookies: [], origins: [] },
    });
    expect(out + err).not.toContain(SECRET);
    expect(existsSync(path.join(ws, ".auth"))).toBe(false);
  });

  it("binds them to --base-url when it is given", async () => {
    await writeRole(PAT);
    await main(["run", ws, "--base-url", "http://localhost:3000/app"]);
    expect(launched.opts[0]!.contextOptions).toMatchObject({
      originHeaders: { origin: "http://localhost:3000" },
    });
  });

  it.each(CONTEXT_OPTIONS)("inspect uses %s too", async (_name, role, want) => {
    await writeRole(role);
    expect(await main(["inspect", ws])).toBe(1);
    expect(launched.opts[0]).toMatchObject({ contextOptions: want });
    expect(err).not.toContain("no valid cached session");
  });

  it.each(CONTEXT_OPTIONS)(
    "capture-auth checks %s, launches nothing and caches nothing",
    async (name, role) => {
      await writeRole(role);
      expect(await main(["capture-auth", ws])).toBe(0);
      expect(out).toContain(`capture-auth: role "editor" (${name}) is set up.`);
      expect(out).toContain("there is no session to cache");
      expect(out).toContain(`next: docsxai run ${ws}`);
      expect(out).not.toContain(SECRET);
      expect(launched.opts).toEqual([]);
      expect(existsSync(path.join(ws, ".auth"))).toBe(false);
    },
  );

  it("run stops before a launch when a variable is unset, and names it", async () => {
    await writeRole(PAT);
    vi.stubEnv("APP_SECRET", "");
    expect(await main(["run", ws])).toBe(1);
    expect(err).toContain("token → $APP_SECRET");
    expect(launched.opts).toEqual([]);
  });

  it("run and capture-auth report a descriptor the strategy refuses", async () => {
    await writeRole({ ...PAT, creds_env: { tokn: "APP_SECRET" } });
    for (const cmd of ["run", "capture-auth"]) {
      err = "";
      expect(await main([cmd, ws])).toBe(1);
      expect(err).toContain('pat-header: creds_env must map "token"');
      expect(err).not.toContain(SECRET);
    }
  });
});

describe("launchPlaywrightSession with a header for one origin", () => {
  it("adds it with a route, not as an option of the whole context", async () => {
    let contextOptions: Record<string, unknown> = {};
    const routes: unknown[] = [];
    vi.spyOn(chromium, "launch").mockResolvedValue({
      newContext: (o: Record<string, unknown>) => {
        contextOptions = o;
        return Promise.resolve({
          route: (matches: unknown) => {
            routes.push(matches);
            return Promise.resolve();
          },
          newPage: () => Promise.reject(new Error("stop here")),
        });
      },
      close: () => Promise.resolve(),
    } as never);
    vi.stubEnv("DOCSX_EGRESS_GUARD", "");
    await expect(
      launchPlaywrightSession({
        contextOptions: { originHeaders: { origin: ORIGIN, headers: { "X-Key": SECRET } } },
      }),
    ).rejects.toThrow("stop here");
    expect(contextOptions).toEqual({});
    expect(routes).toHaveLength(1);
    const matches = routes[0] as (url: URL) => boolean;
    expect(matches(new URL(`${ORIGIN}/x`))).toBe(true);
    expect(matches(new URL("https://elsewhere.example.test/x"))).toBe(false);
  });
});

describe("a session cached on the backend", () => {
  const TOKEN = "ci-token";
  const KEY_32 = Buffer.alloc(32, 7).toString("base64");
  const ROLE = {
    strategy: "jwt-injection",
    options: { token_env: "APP_JWT", inject: { localStorage: [{ key: "t" }] } },
    cache: { enabled: true, store: "backend", ttl: "1h" },
  };
  let stub: ReturnType<typeof createBackendStub>;

  beforeEach(async () => {
    stub = createBackendStub({ token: TOKEN });
    const backend_url = await stub.listen(0);
    const bound = await new BackendClient({ baseUrl: backend_url, token: TOKEN }).createWorkspace(
      "w",
    );
    await writeConfig({ backend_url, backend_workspace_id: bound.id });
    await writeRole(ROLE);
    vi.stubEnv("DOCSX_TOKEN", TOKEN);
    vi.stubEnv("DOCSX_CACHE_KEY", KEY_32);
    vi.stubEnv("APP_JWT", makeFixtureJwt({ sub: "u" }));
  });
  afterEach(() => stub.close());

  it("is written by capture-auth and read by run and inspect, with no local copy", async () => {
    expect(await main(["capture-auth", ws])).toBe(0);
    expect(out).toContain("cached editor → the backend (encrypted on this machine)");
    expect(existsSync(path.join(ws, ".auth", "editor.json"))).toBe(false);
    for (const cmd of ["run", "inspect"]) {
      launched.opts = [];
      await main([cmd, ws]);
      expect(launched.opts[0]!.storageState).toEqual({
        cookies: [],
        origins: [{ origin: ORIGIN, localStorage: [{ name: "t", value: process.env.APP_JWT }] }],
      });
    }
  });

  it("run says the session is missing on the backend before one is captured", async () => {
    expect(await main(["run", ws])).toBe(1);
    expect(err).toContain("there is no valid cached session on the backend (missing or expired)");
    expect(err).toContain(`next: docsxai capture-auth ${ws}`);
  });

  it("capture-auth explains a backend that refuses the session, and only that one", async () => {
    vi.stubEnv("DOCSX_TOKEN", "another-token");
    expect(await main(["capture-auth", ws])).toBe(1);
    expect(err).toContain("rejected the token");
    err = "";
    await writeRole({
      ...ROLE,
      creds_env: { client_id: "APP_USER", client_secret: "APP_SECRET" },
      options: { ...ROLE.options, token_env: undefined, token_url: "http://127.0.0.1:1/token" },
    });
    expect(await main(["capture-auth", ws])).toBe(1);
    expect(err).toBe("capture-auth: fetch failed\n");
  });

  it("capture-auth and run stop before a browser when no key is set", async () => {
    vi.stubEnv("DOCSX_CACHE_KEY", "");
    for (const cmd of ["capture-auth", "run"]) {
      err = "";
      out = "";
      expect(await main([cmd, ws])).toBe(1);
      expect(err).toContain(`${cmd}: cache.store: backend requires DOCSX_CACHE_KEY`);
      expect(out).not.toContain("launching browser");
    }
    expect(launched.opts).toEqual([]);
  });
});
