// OAuth token plumbing: stored-token file, resolution precedence, refresh rotation, the PKCE
// login helper, and run-history recording, all against a real stub server.

import { createBackendStub } from "@docsxai/backend";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  BackendClient,
  BackendClientError,
  type BackendTokenFile,
  loadBackendTokenFile,
  oauthLogin,
  recordRunHistory,
  resolveBackendToken,
  saveBackendTokenFile,
  storedLoginFor,
} from "../src/backend-client.js";

const TOKEN = "ci-token";
let base = "";
let stub: ReturnType<typeof createBackendStub>;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  savedEnv.DOCSX_TOKEN = process.env.DOCSX_TOKEN;
  savedEnv.DOCSX_OAUTH_AUTO_APPROVE = process.env.DOCSX_OAUTH_AUTO_APPROVE;
  stub = createBackendStub({ token: TOKEN });
  base = await stub.listen(0);
});
afterAll(async () => {
  await stub.close();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
afterEach(() => {
  delete process.env.DOCSX_TOKEN;
  delete process.env.DOCSX_OAUTH_AUTO_APPROVE;
});

async function tmpWorkspace(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "docsxai-token-"));
}

/** Drive the full PKCE handshake; the "browser" is a fetch of the printed authorize URL. */
async function loginViaAutoApprove(): Promise<BackendTokenFile> {
  process.env.DOCSX_OAUTH_AUTO_APPROVE = "1";
  return oauthLogin({
    backendUrl: base,
    onAuthorizeUrl: (url) => {
      void fetch(url);
    },
  });
}

describe("backend token file", () => {
  it("saves under .auth/ with mode 0600 and round-trips", async () => {
    const ws = await tmpWorkspace();
    const tokens: BackendTokenFile = {
      access_token: "a",
      refresh_token: "r",
      expires_at: 1234567890,
      backend_origin: "https://backend.example.com",
    };
    const target = await saveBackendTokenFile(ws, tokens);
    expect(target).toBe(path.join(ws, ".auth", "backend-token.json"));
    const stat = await fs.stat(target);
    expect((stat.mode & 0o777).toString(8)).toBe("600");
    expect(await loadBackendTokenFile(ws)).toEqual(tokens);
  });

  it("treats a missing or corrupt token file as absent", async () => {
    const ws = await tmpWorkspace();
    expect(await loadBackendTokenFile(ws)).toBeNull();
    await fs.mkdir(path.join(ws, ".auth"), { recursive: true });
    await fs.writeFile(path.join(ws, ".auth", "backend-token.json"), "not json", "utf8");
    expect(await loadBackendTokenFile(ws)).toBeNull();
    await fs.writeFile(
      path.join(ws, ".auth", "backend-token.json"),
      JSON.stringify({ access_token: "a" }),
      "utf8",
    );
    expect(await loadBackendTokenFile(ws)).toBeNull();
  });
});

describe("resolveBackendToken precedence", () => {
  it("explicit option wins over the env var", async () => {
    process.env.DOCSX_TOKEN = "from-env";
    expect(await resolveBackendToken({ baseUrl: base, token: "explicit" })).toBe("explicit");
  });

  it("env var wins over the stored token file", async () => {
    const ws = await tmpWorkspace();
    await saveBackendTokenFile(ws, {
      access_token: "from-file",
      refresh_token: "r",
      expires_at: Date.now() + 3_600_000,
      backend_origin: base,
    });
    process.env.DOCSX_TOKEN = "from-env";
    expect(await resolveBackendToken({ baseUrl: base, workspaceDir: ws })).toBe("from-env");
  });

  it("falls back to a live stored token without touching the network", async () => {
    const ws = await tmpWorkspace();
    await saveBackendTokenFile(ws, {
      access_token: "from-file",
      refresh_token: "r",
      expires_at: Date.now() + 3_600_000,
      backend_origin: base,
    });
    const noNetwork = (() => {
      throw new Error("network must not be touched for a live token");
    }) as unknown as typeof fetch;
    expect(await resolveBackendToken({ baseUrl: base, workspaceDir: ws, fetch: noNetwork })).toBe(
      "from-file",
    );
  });

  it("throws a re-login hint when no token source exists", async () => {
    const ws = await tmpWorkspace();
    await expect(resolveBackendToken({ baseUrl: base, workspaceDir: ws })).rejects.toThrow(
      /docsxai login .*--oauth/,
    );
    await expect(resolveBackendToken({ baseUrl: base })).rejects.toThrow(/DOCSX_TOKEN/);
  });
});

describe("stored tokens belong to one backend", () => {
  const noNetwork = (() => {
    throw new Error("no request may be made");
  }) as unknown as typeof fetch;

  it.each([
    ["another backend", "https://other.example.com", "is for https://other.example.com"],
    ["a backend on another port", "http://127.0.0.1:1", "is for http://127.0.0.1:1"],
    ["no backend", undefined, "does not name its backend"],
  ])("refuses tokens from %s, live or expired, with no request", async (_from, origin, text) => {
    const ws = await tmpWorkspace();
    for (const expires_at of [Date.now() + 3_600_000, Date.now() - 1000]) {
      await saveBackendTokenFile(ws, {
        access_token: "stored-access",
        refresh_token: "stored-refresh",
        expires_at,
        ...(origin ? { backend_origin: origin } : {}),
      });
      const err = await resolveBackendToken({
        baseUrl: base,
        workspaceDir: ws,
        fetch: noNetwork,
      }).catch((e: Error) => e);
      expect(err).toBeInstanceOf(BackendClientError);
      const { message } = err as Error;
      expect(message).toContain(`no bearer token (the stored sign-in ${text}): set DOCSX_TOKEN`);
      expect(message).toContain(`docsxai login --backend-url ${base} --oauth`);
      expect(message).not.toMatch(/stored-access|stored-refresh/);
      expect(await storedLoginFor(ws, base)).toBe("other-backend");
    }
  });

  it("matches on the origin, whatever the path, credentials or trailing slash", async () => {
    const ws = await tmpWorkspace();
    expect(await storedLoginFor(ws, base)).toBe("none");
    await saveBackendTokenFile(ws, {
      access_token: "from-file",
      refresh_token: "r",
      expires_at: Date.now() + 3_600_000,
      backend_origin: "https://backend.example.com",
    });
    for (const baseUrl of [
      "https://backend.example.com/",
      "https://backend.example.com:443/docs",
      "https://u" + ":p@backend.example.com",
    ]) {
      expect(await resolveBackendToken({ baseUrl, workspaceDir: ws, fetch: noNetwork })).toBe(
        "from-file",
      );
      expect(await storedLoginFor(ws, baseUrl)).toBe("this-backend");
    }
    expect(await storedLoginFor(ws, "not a url")).toBe("other-backend");
  });
});

describe("oauthLogin + refresh-on-expiry", () => {
  it("completes the PKCE handshake and the access token authorizes API calls", async () => {
    const tokens = await loginViaAutoApprove();
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.refresh_token).toBeTruthy();
    expect(tokens.expires_at).toBeGreaterThan(Date.now());
    expect(tokens.backend_origin).toBe(base);

    const client = new BackendClient({ baseUrl: base, token: tokens.access_token });
    expect(await client.listWorkspaces()).toBeInstanceOf(Array);
  });

  it("refreshes an expired stored token, rotating the file contents", async () => {
    const tokens = await loginViaAutoApprove();
    const ws = await tmpWorkspace();
    await saveBackendTokenFile(ws, { ...tokens, expires_at: Date.now() - 1000 });

    const resolved = await resolveBackendToken({ baseUrl: base, workspaceDir: ws });
    expect(resolved).not.toBe(tokens.access_token);

    const rewritten = await loadBackendTokenFile(ws);
    expect(rewritten!.access_token).toBe(resolved);
    expect(rewritten!.refresh_token).not.toBe(tokens.refresh_token);
    expect(rewritten!.expires_at).toBeGreaterThan(Date.now());
    expect(rewritten!.backend_origin).toBe(base);

    // The refreshed access token is live.
    const client = new BackendClient({ baseUrl: base, token: resolved });
    expect(await client.listWorkspaces()).toBeInstanceOf(Array);
  });

  it("surfaces a refresh failure with the re-login hint", async () => {
    const ws = await tmpWorkspace();
    await saveBackendTokenFile(ws, {
      access_token: "stale",
      refresh_token: "bogus-refresh-token",
      expires_at: Date.now() - 1000,
      backend_origin: base,
    });
    await expect(resolveBackendToken({ baseUrl: base, workspaceDir: ws })).rejects.toThrow(
      /refresh failed.*docsxai login/,
    );
  });

  it("redacts credentials and query from a URL the refresh error quotes", async () => {
    const ws = await tmpWorkspace();
    await saveBackendTokenFile(ws, {
      access_token: "stale",
      refresh_token: "r",
      expires_at: Date.now() - 1000,
      backend_origin: "https://backend.example.com",
    });
    // Built by concatenation so no literal credentialed URL sits in the source.
    const leaky = "https://ops" + ":s3cret@backend.example.com/v1/oauth/token?sig=abc";
    const failingFetch = (() =>
      Promise.reject(new TypeError(`request to ${leaky} failed`))) as typeof fetch;
    const err = await resolveBackendToken({
      baseUrl: "https://backend.example.com",
      workspaceDir: ws,
      fetch: failingFetch,
    }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toContain("request to https://backend.example.com/v1/oauth/token failed");
    expect(message).not.toContain("s3cret");
    expect(message).not.toContain("sig=abc");
  });

  it("times out cleanly when the redirect never arrives", async () => {
    await expect(
      oauthLogin({ backendUrl: base, onAuthorizeUrl: () => undefined, timeoutMs: 100 }),
    ).rejects.toThrow(/timed out/);
  });
});

describe("recordRunHistory", () => {
  it("is a silent no-op for a workspace with no backend binding", async () => {
    const ws = await tmpWorkspace();
    const r = await recordRunHistory({
      workspaceDir: ws,
      config: {},
      ok: true,
      durationMs: 10,
      summary: "1/1 flows ok",
    });
    expect(r).toEqual({ recorded: false });
  });

  it("appends a run record for a bound workspace", async () => {
    process.env.DOCSX_TOKEN = TOKEN;
    const client = new BackendClient({ baseUrl: base, token: TOKEN });
    const bws = await client.createWorkspace("run-history-ws");
    const proj = await client.createProject(bws.id, "p");
    await client.createRevision(bws.id, proj.id, { kind: "calibrate", author: "vitest" });

    const ws = await tmpWorkspace();
    const r = await recordRunHistory({
      workspaceDir: ws,
      config: {
        backend_url: base,
        backend_workspace_id: bws.id,
        backend_project_id: proj.id,
      },
      ok: true,
      durationMs: 4321,
      summary: "2/3 flows ok",
    });
    expect(r).toEqual({ recorded: true });

    const runs = await client.listRuns(bws.id, proj.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ ok: true, duration_ms: 4321, summary: "2/3 flows ok" });
  });

  it("returns a warning instead of throwing when the backend is unreachable", async () => {
    process.env.DOCSX_TOKEN = TOKEN;
    const ws = await tmpWorkspace();
    const r = await recordRunHistory({
      workspaceDir: ws,
      config: {
        backend_url: "http://127.0.0.1:1",
        backend_workspace_id: "w",
        backend_project_id: "p",
      },
      ok: false,
      durationMs: 1,
      summary: "0/1 flows ok",
    });
    expect(r.recorded).toBe(false);
    expect(r.warning).toMatch(/failed to record run history/);
  });

  it("keeps credentials in the backend URL out of the warning", async () => {
    process.env.DOCSX_TOKEN = TOKEN;
    const r = await recordRunHistory({
      workspaceDir: await tmpWorkspace(),
      config: {
        backend_url: "http://ops" + ":s3cret@127.0.0.1:1",
        backend_workspace_id: "w",
        backend_project_id: "p",
      },
      ok: true,
      durationMs: 1,
      summary: "1/1 flows ok",
    });
    expect(r.warning).toContain("http://127.0.0.1:1/v1/");
    expect(r.warning).not.toContain("s3cret");
  });
});
