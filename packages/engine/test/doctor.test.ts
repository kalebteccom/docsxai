// `docsxai doctor`: per-check state coverage. Every check is a pure(ish) function over
// injectable inputs (fixture workspaces, a fake backend, a mocked chromium probe), plus one
// chromium-gated probe of the real playwright-core path and a CLI-dispatch smoke test.

import { createBackendStub } from "@docsxai/backend";
import { existsSync, promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { chromium } from "playwright-core";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storageStateFileName } from "../src/auth.js";
import { saveBackendTokenFile } from "../src/backend-client.js";
import { main } from "../src/cli.js";
import {
  buildDoctorChecks,
  checkAuth,
  checkBackend,
  checkChromium,
  checkEnv,
  checkFlows,
  checkNode,
  checkPlugins,
  checkViewer,
  checkWorkspace,
  formatDoctorChecks,
  probeChromium,
} from "../src/doctor.js";
import { PLUGINS_LOCK_SCHEMA, sha256Hex } from "../src/plugins/lock.js";
import { cleanupWorkspaces, makeWorkspace, writeTempPlugin } from "./plugins-helpers.js";

let chromiumAvailable = false;
try {
  chromiumAvailable = existsSync(chromium.executablePath());
} catch {
  chromiumAvailable = false;
}

const NOW = Date.parse("2026-06-12T12:00:00.000Z");

const CLEAN_FLOW = `name: clean
locators: { btn: '#btn' }
steps:
  - id: s1
    action: hover
    target: $btn
    success: { visible: $btn }
`;

const DESCRIPTOR = `schema: docsxai/auth-strategy@1
default_role: editor
roles:
  editor:
    strategy: manual-capture
    options: { capture_trigger: console }
    cache: { enabled: true, store: local, ttl: 1h }
`;

let tmp = "";
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "docsxai-doctor-"));
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});
afterAll(async () => {
  await cleanupWorkspaces();
});

describe("checkNode", () => {
  it("passes on Node >= 26", () => {
    const c = checkNode("26.0.0");
    expect(c.ok).toBe(true);
    expect(c.detail).toContain("v26.0.0");
  });

  it("fails on Node < 26 with an install fix", () => {
    const c = checkNode("24.0.0");
    expect(c.ok).toBe(false);
    expect(c.detail).toBe("v24.0.0, needs 26 or newer");
    expect(c.fix).toMatch(/install Node 26 or newer/);
  });
});

describe("checkChromium", () => {
  it("passes when the probe finds a binary", async () => {
    const c = await checkChromium(async () => ({ ok: true, detail: "/some/chromium" }));
    expect(c.ok).toBe(true);
    expect(c.detail).toBe("/some/chromium");
  });

  it("fails with the documented install hint when the probe misses", async () => {
    const c = await checkChromium(async () => ({ ok: false, detail: "no binary cached" }));
    expect(c.ok).toBe(false);
    expect(c.fix).toMatch(/npx playwright-core install chromium/);
    expect(c.fix).not.toMatch(/source checkout/);
  });

  it.skipIf(!chromiumAvailable)("real probe finds the installed Chromium", () => {
    const r = probeChromium();
    expect(r.ok).toBe(true);
    expect(existsSync(r.detail)).toBe(true);
  });
});

describe("checkWorkspace", () => {
  it("is informational when no .docsxai.json exists", async () => {
    const ws = await checkWorkspace(tmp);
    expect(ws.check.ok).toBe(true);
    expect(ws.check.info).toBe(true);
    expect(ws.present).toBe(false);
    expect(ws.check.detail).toMatch(/not a docsxai workspace/);
  });

  it("treats flows/ without a config as a workspace missing its config", async () => {
    await fs.mkdir(path.join(tmp, "flows"));
    const ws = await checkWorkspace(tmp);
    expect(ws.check.info).toBe(true);
    expect(ws.present).toBe(true);
    expect(ws.check.detail).toMatch(/docsxai init/);
  });

  it("fails on malformed JSON", async () => {
    await fs.writeFile(path.join(tmp, ".docsxai.json"), "{nope", "utf8");
    const ws = await checkWorkspace(tmp);
    expect(ws.check.ok).toBe(false);
    expect(ws.check.detail).toMatch(/not valid JSON/);
  });

  it("fails on an unexpected schema", async () => {
    await fs.writeFile(path.join(tmp, ".docsxai.json"), JSON.stringify({ schema: "nope@9" }));
    const ws = await checkWorkspace(tmp);
    expect(ws.check.ok).toBe(false);
    expect(ws.check.detail).toMatch(/docsxai\/workspace@1/);
  });

  it("passes on a valid config and surfaces app_url", async () => {
    await fs.writeFile(
      path.join(tmp, ".docsxai.json"),
      JSON.stringify({ schema: "docsxai/workspace@1", app_url: "https://app.example.com" }),
    );
    const ws = await checkWorkspace(tmp);
    expect(ws.check.ok).toBe(true);
    expect(ws.check.info).toBeUndefined();
    expect(ws.check.detail).toContain("app_url https://app.example.com");
    expect(ws.config?.app_url).toBe("https://app.example.com");
  });
});

describe("checkFlows", () => {
  it("fails when flows/ is missing", async () => {
    const c = await checkFlows(tmp);
    expect(c.ok).toBe(false);
    expect(c.detail).toMatch(/no flows\/ directory/);
  });

  it("is informational when flows/ is empty", async () => {
    await fs.mkdir(path.join(tmp, "flows"));
    const c = await checkFlows(tmp);
    expect(c.ok).toBe(true);
    expect(c.info).toBe(true);
  });

  it("counts parsing flow-files", async () => {
    await fs.mkdir(path.join(tmp, "flows"));
    await fs.writeFile(path.join(tmp, "flows", "a.flow.yaml"), CLEAN_FLOW, "utf8");
    await fs.writeFile(path.join(tmp, "flows", "b.flow.yaml"), CLEAN_FLOW, "utf8");
    const c = await checkFlows(tmp);
    expect(c.ok).toBe(true);
    expect(c.detail).toBe("2 flow-file(s) parse");
  });

  it("fails with the first parse error", async () => {
    await fs.mkdir(path.join(tmp, "flows"));
    await fs.writeFile(path.join(tmp, "flows", "bad.flow.yaml"), "name: [broken", "utf8");
    const c = await checkFlows(tmp);
    expect(c.ok).toBe(false);
    expect(c.detail).toMatch(/bad\.flow\.yaml does not parse/);
    expect(c.fix).toMatch(/docsxai lint/);
  });
});

describe("checkAuth", () => {
  async function withDescriptor(): Promise<void> {
    await fs.mkdir(path.join(tmp, "auth"), { recursive: true });
    await fs.writeFile(path.join(tmp, "auth", "strategy.yaml"), DESCRIPTOR, "utf8");
  }

  it("is informational when no descriptor exists", async () => {
    const checks = await checkAuth(tmp, NOW);
    expect(checks).toHaveLength(1);
    expect(checks[0]!.info).toBe(true);
    expect(checks[0]!.detail).toMatch(/unauthenticated/);
  });

  it("fails on an unparseable descriptor", async () => {
    await fs.mkdir(path.join(tmp, "auth"), { recursive: true });
    await fs.writeFile(path.join(tmp, "auth", "strategy.yaml"), "default_role: ghost", "utf8");
    const checks = await checkAuth(tmp, NOW);
    expect(checks).toHaveLength(1);
    expect(checks[0]!.ok).toBe(false);
    expect(checks[0]!.fix).toMatch(/auth\/strategy\.yaml/);
  });

  it("notes a missing cached session with the capture-auth hint", async () => {
    await withDescriptor();
    const checks = await checkAuth(tmp, NOW);
    expect(checks[0]!.ok).toBe(true);
    expect(checks[0]!.detail).toMatch(/default "editor", strategy manual-capture/);
    expect(checks[1]!.info).toBe(true);
    expect(checks[1]!.detail).toMatch(/docsxai capture-auth/);
  });

  it("fails on an expired cached session with the capture-auth fix", async () => {
    await withDescriptor();
    await fs.mkdir(path.join(tmp, ".auth"), { recursive: true });
    await fs.writeFile(
      path.join(tmp, ".auth", "editor.json"),
      JSON.stringify({
        storageState: { cookies: [], origins: [] },
        writtenAt: NOW - 7_200_000,
        expiresAt: NOW - 3_600_000,
      }),
      "utf8",
    );
    const checks = await checkAuth(tmp, NOW);
    expect(checks[1]!.ok).toBe(false);
    expect(checks[1]!.detail).toMatch(/expired 2026-06-12T11:00:00\.000Z/);
    expect(checks[1]!.fix).toMatch(/docsxai capture-auth/);
  });

  it("fails on a corrupt cached session", async () => {
    await withDescriptor();
    await fs.mkdir(path.join(tmp, ".auth"), { recursive: true });
    await fs.writeFile(path.join(tmp, ".auth", "editor.json"), "{nope", "utf8");
    const checks = await checkAuth(tmp, NOW);
    expect(checks[1]!.ok).toBe(false);
    expect(checks[1]!.detail).toMatch(/corrupt/);
  });

  it("resolves reserved role names with storageStateFileName instead of backend-token.json", async () => {
    await fs.mkdir(path.join(tmp, "auth"), { recursive: true });
    await fs.writeFile(
      path.join(tmp, "auth", "strategy.yaml"),
      `schema: docsxai/auth-strategy@1
default_role: backend-token
roles:
  backend-token:
    strategy: manual-capture
    options: { capture_trigger: console }
    cache: { enabled: true, store: local, ttl: 1h }
`,
      "utf8",
    );
    await fs.mkdir(path.join(tmp, ".auth"), { recursive: true });
    await fs.writeFile(path.join(tmp, ".auth", "backend-token.json"), "{}", "utf8");
    await fs.writeFile(
      path.join(tmp, ".auth", storageStateFileName("backend-token")),
      JSON.stringify({
        storageState: { cookies: [], origins: [] },
        writtenAt: NOW,
        expiresAt: NOW + 3_600_000,
      }),
      "utf8",
    );
    const checks = await checkAuth(tmp, NOW);
    expect(checks[1]!.ok).toBe(true);
    expect(checks[1]!.detail).toMatch(
      /cached session for role "backend-token" valid until 2026-06-12T13:00:00\.000Z/,
    );
  });

  it("passes on a fresh cached session", async () => {
    await withDescriptor();
    await fs.mkdir(path.join(tmp, ".auth"), { recursive: true });
    await fs.writeFile(
      path.join(tmp, ".auth", "editor.json"),
      JSON.stringify({
        storageState: { cookies: [], origins: [] },
        writtenAt: NOW,
        expiresAt: NOW + 3_600_000,
      }),
      "utf8",
    );
    const checks = await checkAuth(tmp, NOW);
    expect(checks[1]!.ok).toBe(true);
    expect(checks[1]!.detail).toMatch(/valid until 2026-06-12T13:00:00\.000Z/);
  });
});

describe("checkAuth, roles without a local session", () => {
  it.each([
    ["strategy: pat-header", "signs in on every run, so there is no session to cache"],
    [
      "strategy: manual-capture\n    cache: { store: backend }",
      "is cached on the backend, `run` checks it",
    ],
  ])("is informational for %j", async (body, text) => {
    await fs.mkdir(path.join(tmp, "auth"), { recursive: true });
    await fs.writeFile(
      path.join(tmp, "auth", "strategy.yaml"),
      `schema: docsxai/auth-strategy@1\ndefault_role: editor\nroles:\n  editor:\n    ${body}\n`,
      "utf8",
    );
    const checks = await checkAuth(tmp, NOW);
    expect(checks).toHaveLength(2);
    expect(checks[1]).toMatchObject({ ok: true, info: true });
    expect(checks[1]!.detail).toContain(text);
  });
});

describe("checkBackend", () => {
  it("is informational when no backend_url is configured", async () => {
    const c = await checkBackend(tmp, { schema: "docsxai/workspace@1" }, {}, fetch);
    expect(c.ok).toBe(true);
    expect(c.info).toBe(true);
    expect(c.detail).toMatch(/operates fully locally/);
  });

  it("passes against a live backend and notes DOCSX_TOKEN", async () => {
    const stub = createBackendStub({ token: "doctor-token" });
    const base = await stub.listen(0);
    try {
      const c = await checkBackend(
        tmp,
        { backend_url: base },
        { DOCSX_TOKEN: "doctor-token" },
        fetch,
      );
      expect(c.ok).toBe(true);
      expect(c.detail).toContain("/v1/health ok");
      expect(c.detail).toContain("token: DOCSX_TOKEN set");
    } finally {
      await stub.close();
    }
  });

  it("notes a stored OAuth token file when DOCSX_TOKEN is unset", async () => {
    const stub = createBackendStub({ token: "doctor-token" });
    const base = await stub.listen(0);
    const tokens = { access_token: "a", refresh_token: "r", expires_at: 1 };
    await saveBackendTokenFile(tmp, { ...tokens, backend_origin: base });
    try {
      const c = await checkBackend(tmp, { backend_url: base }, {}, fetch);
      expect(c.ok).toBe(true);
      expect(c.detail).toContain("OAuth tokens at .auth/backend-token.json");
      await saveBackendTokenFile(tmp, { ...tokens, backend_origin: "http://127.0.0.1:1" });
      const other = await checkBackend(tmp, { backend_url: base }, {}, fetch);
      expect(other.detail).toContain("no token, push/pull need DOCSX_TOKEN");
    } finally {
      await stub.close();
    }
  });

  it("notes a missing token without failing the health check", async () => {
    const stub = createBackendStub({ token: "doctor-token" });
    const base = await stub.listen(0);
    try {
      const c = await checkBackend(tmp, { backend_url: base }, {}, fetch);
      expect(c.ok).toBe(true);
      expect(c.detail).toMatch(/no token, push\/pull need DOCSX_TOKEN/);
    } finally {
      await stub.close();
    }
  });

  it("fails when the backend is unreachable", async () => {
    const c = await checkBackend(tmp, { backend_url: "http://127.0.0.1:1" }, {}, fetch);
    expect(c.ok).toBe(false);
    expect(c.detail).toMatch(/unreachable/);
    expect(c.fix).toMatch(/start the backend/);
  });

  it("fails on a non-2xx health response", async () => {
    const fakeFetch = (async () => new Response("nope", { status: 503 })) as typeof fetch;
    const c = await checkBackend(tmp, { backend_url: "http://x.invalid" }, {}, fakeFetch);
    expect(c.ok).toBe(false);
    expect(c.detail).toMatch(/HTTP 503/);
  });
});

describe("checkPlugins", () => {
  it("is informational when no plugins are configured", async () => {
    const ws = await makeWorkspace();
    const checks = await checkPlugins(ws);
    expect(checks).toHaveLength(1);
    expect(checks[0]!.info).toBe(true);
  });

  it("fails on an invalid plugins config", async () => {
    const ws = await makeWorkspace({ plugins: [{ bogus: true }] });
    const checks = await checkPlugins(ws);
    expect(checks[0]!.ok).toBe(false);
    expect(checks[0]!.fix).toMatch(/plugins/);
  });

  it("flags a configured set with no lock file", async () => {
    const ws = await makeWorkspace();
    const pluginDir = await writeTempPlugin(ws);
    await fs.writeFile(
      path.join(ws, ".docsxai.json"),
      JSON.stringify({
        schema: "docsxai/workspace@1",
        created_at: "2026-01-01T00:00:00.000Z",
        plugins: [{ path: pluginDir }],
      }),
      "utf8",
    );
    const checks = await checkPlugins(ws);
    expect(checks.some((c) => !c.ok && /plugins-lock\.json missing/.test(c.detail))).toBe(true);
    // The plugin row itself is healthy apart from the pin.
    expect(checks.some((c) => c.ok && /ns=temp, publisher, no lock/.test(c.detail))).toBe(true);
  });

  it("passes a pinned, capability-satisfied plugin (lock ok)", async () => {
    const ws = await makeWorkspace();
    const pluginDir = await writeTempPlugin(ws);
    const registerBytes = await fs.readFile(path.join(pluginDir, "register.mjs"));
    await fs.writeFile(
      path.join(ws, ".docsxai.json"),
      JSON.stringify({
        schema: "docsxai/workspace@1",
        created_at: "2026-01-01T00:00:00.000Z",
        plugins: [{ path: pluginDir }],
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(ws, "plugins-lock.json"),
      JSON.stringify({
        schema: PLUGINS_LOCK_SCHEMA,
        plugins: {
          temp: { source: `path:${pluginDir}`, version: "1.0.0", sha256: sha256Hex(registerBytes) },
        },
      }),
      "utf8",
    );
    const checks = await checkPlugins(ws);
    expect(checks).toHaveLength(1);
    expect(checks[0]!.ok).toBe(true);
    expect(checks[0]!.detail).toMatch(/ns=temp, publisher, lock ok/);
  });

  it("fails on a lock mismatch with the sync-after-audit fix", async () => {
    const ws = await makeWorkspace();
    const pluginDir = await writeTempPlugin(ws);
    await fs.writeFile(
      path.join(ws, ".docsxai.json"),
      JSON.stringify({
        schema: "docsxai/workspace@1",
        created_at: "2026-01-01T00:00:00.000Z",
        plugins: [{ path: pluginDir }],
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(ws, "plugins-lock.json"),
      JSON.stringify({
        schema: PLUGINS_LOCK_SCHEMA,
        plugins: {
          temp: { source: `path:${pluginDir}`, version: "1.0.0", sha256: "0".repeat(64) },
        },
      }),
      "utf8",
    );
    const checks = await checkPlugins(ws);
    expect(checks.some((c) => !c.ok && /lock mismatch/.test(c.detail))).toBe(true);
  });

  it("fails on an unresolvable source", async () => {
    const ws = await makeWorkspace({ plugins: [{ path: "./does-not-exist" }] });
    const checks = await checkPlugins(ws);
    expect(checks.some((c) => !c.ok && /does not exist/.test(c.detail))).toBe(true);
  });

  it("fails on a declared capability the workspace has not enabled", async () => {
    const ws = await makeWorkspace();
    const pluginDir = path.join(ws, "plugin-egress");
    await fs.mkdir(pluginDir, { recursive: true });
    await fs.writeFile(
      path.join(pluginDir, "package.json"),
      JSON.stringify({
        name: "docsxai-plugin-egress-temp",
        version: "1.0.0",
        type: "module",
        docsxai: {
          apiVersion: "1.0.0",
          namespace: "egress",
          register: "./register.mjs",
          kinds: ["publisher"],
          capabilities: ["egress:example.com"],
        },
      }),
      "utf8",
    );
    await fs.writeFile(path.join(pluginDir, "register.mjs"), "export function register() {}\n");
    await fs.writeFile(
      path.join(ws, ".docsxai.json"),
      JSON.stringify({
        schema: "docsxai/workspace@1",
        created_at: "2026-01-01T00:00:00.000Z",
        plugins: [{ path: pluginDir }],
      }),
      "utf8",
    );
    const checks = await checkPlugins(ws);
    expect(
      checks.some(
        (c) => !c.ok && /capability\(ies\) \[egress:example\.com\] not enabled/.test(c.detail),
      ),
    ).toBe(true);
    expect(checks.some((c) => !c.ok && /plugin_capabilities/.test(c.fix ?? ""))).toBe(true);
  });
});

describe("checkViewer", () => {
  it("names the path, not the variable, when the viewer bin variable resolves", async () => {
    const bin = path.join(tmp, "viewer.mjs");
    await fs.writeFile(bin, "export {};\n", "utf8");
    const c = await checkViewer({ DOCSX_VIEWER_BIN: bin, PATH: "" });
    expect(c).toEqual({ name: "viewer", ok: true, detail: `found at ${bin}` });
  });

  it("names layer 2 when the package is installed next to the engine", async () => {
    const pkgDir = path.join(tmp, "node_modules", "@docsxai", "viewer");
    await fs.mkdir(path.join(pkgDir, "dist"), { recursive: true });
    await fs.writeFile(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "@docsxai/viewer", bin: { "docsxai-viewer": "./dist/index.js" } }),
      "utf8",
    );
    await fs.writeFile(path.join(pkgDir, "dist", "index.js"), "", "utf8");
    const c = await checkViewer({ PATH: "" }, [tmp]);
    expect(c).toEqual({
      name: "viewer",
      ok: true,
      detail: `found at ${path.join(pkgDir, "dist", "index.js")}`,
    });
  });

  it("names layer 3 when the bin is on PATH", async () => {
    const binDir = path.join(tmp, "bin");
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(path.join(binDir, "docsxai-viewer"), "#!/bin/sh\n", { mode: 0o755 });
    const c = await checkViewer({ PATH: binDir }, [path.join(tmp, "empty")]);
    expect(c).toEqual({
      name: "viewer",
      ok: true,
      detail: `found at ${path.join(binDir, "docsxai-viewer")}`,
    });
  });

  it("fails with an install hint and no variable name when nothing resolves", async () => {
    const c = await checkViewer({ PATH: path.join(tmp, "nothing") }, [path.join(tmp, "empty")]);
    expect(c.ok).toBe(false);
    expect(c.detail).toBe("not found");
    expect(c.fix).toMatch(/npm install -g docsxai@next/);
    expect(JSON.stringify(c)).not.toContain("DOCSX_");
  });
});

describe("checkEnv", () => {
  it("is informational when nothing is set", () => {
    const checks = checkEnv({ HOME: "/home/x" });
    expect(checks).toHaveLength(1);
    expect(checks[0]!.info).toBe(true);
  });

  it("counts recognised DOCSX_* vars without naming them or echoing values", () => {
    const checks = checkEnv({ DOCSX_TOKEN: "secret-token-value" });
    expect(checks).toEqual([{ name: "env", ok: true, detail: "1 docsxai variable set" }]);
    expect(JSON.stringify(checks)).not.toContain("secret-token-value");
  });

  it("leaves out the viewer bin variable the docsxai bin sets itself", () => {
    expect(checkEnv({ DOCSX_VIEWER_BIN: "/x/viewer.js" })).toEqual([
      { name: "env", ok: true, info: true, detail: "no docsxai variables set, defaults apply" },
    ]);
  });

  it("accepts a well-formed DOCSX_CACHE_KEY", () => {
    const key = Buffer.alloc(32, 7).toString("base64");
    const checks = checkEnv({ DOCSX_CACHE_KEY: key });
    expect(checks.every((c) => c.ok)).toBe(true);
  });

  it("rejects a malformed DOCSX_CACHE_KEY", () => {
    const checks = checkEnv({ DOCSX_CACHE_KEY: "dG9vLXNob3J0" });
    const bad = checks.find((c) => !c.ok);
    expect(bad?.detail).toMatch(/exactly 32 bytes/);
    expect(bad?.fix).toMatch(/openssl rand -base64 32/);
  });

  it("flags an unrecognised DOCSX_* var as a likely typo", () => {
    const checks = checkEnv({ DOCSX_TOKN: "x" });
    const bad = checks.find((c) => !c.ok);
    expect(bad?.detail).toMatch(/DOCSX_TOKN/);
    expect(bad?.fix).toBe("unset it or fix the spelling (the CLI reference lists the names)");
    expect(bad?.fix).not.toMatch(
      /DOCSX_BACKEND_|DOCSX_DATA_DIR|DOCSX_WEBHOOK_SECRET|DOCSX_ENGINE_BIN/,
    );
  });

  it.each([
    "DOCSX_BACKEND_DENY_PRIVATE_APP_URL",
    "DOCSX_EGRESS_GUARD",
    "DOCSX_EGRESS_DENY_PRIVATE",
  ])("accepts %s as 1, true, yes and the off spellings in any case", (name) => {
    for (const v of ["1", "true", "YES", "Yes", "0", "false", "no", ""]) {
      expect(checkEnv({ [name]: v }).every((c) => c.ok)).toBe(true);
    }
  });

  it.each([
    "DOCSX_BACKEND_DENY_PRIVATE_APP_URL",
    "DOCSX_EGRESS_GUARD",
    "DOCSX_EGRESS_DENY_PRIVATE",
  ])("warns when %s holds any other value", (name) => {
    for (const v of ["on", "enabled", "2", "y", "1 1"]) {
      const bad = checkEnv({ [name]: v }).filter((c) => !c.ok);
      expect(bad).toHaveLength(1);
      if (name.startsWith("DOCSX_BACKEND_")) expect(bad[0]!.detail).not.toContain("DOCSX_BACKEND_");
      else expect(bad[0]!.detail).toContain(name);
      expect(bad[0]!.detail).toContain(JSON.stringify(v));
      expect(bad[0]!.fix).toMatch(/1, true or yes/);
    }
  });

  it("lists the egress guard variables as known, not as typos", () => {
    const checks = checkEnv({ DOCSX_EGRESS_GUARD: "1", DOCSX_EGRESS_DENY_PRIVATE: "1" });
    expect(checks).toEqual([{ name: "env", ok: true, detail: "2 docsxai variables set" }]);
  });
});

describe("checkEnv backend variables", () => {
  it("lists the backend publisher and token variables as known, not as typos", () => {
    const env = {
      DOCSX_BACKEND_PLUGIN_DIRS: "/opt/publishers",
      DOCSX_BACKEND_PUBLISHER_ORIGINS: "https://wiki.example.com",
      DOCSX_BACKEND_PUBLISHER_ENV: "CONFLUENCE_TOKEN",
      DOCSX_OAUTH_REFRESH_TTL_DAYS: "30",
      DOCSX_WEBHOOK_SECRET_ACME: "x",
    };
    expect(checkEnv(env).every((c) => c.ok)).toBe(true);
  });
});

describe("buildDoctorChecks + formatDoctorChecks", () => {
  it("assembles a fully green table for a healthy workspace", async () => {
    await fs.mkdir(path.join(tmp, "flows"), { recursive: true });
    await fs.writeFile(path.join(tmp, "flows", "clean.flow.yaml"), CLEAN_FLOW, "utf8");
    await fs.writeFile(
      path.join(tmp, ".docsxai.json"),
      JSON.stringify({ schema: "docsxai/workspace@1", created_at: "2026-01-01T00:00:00.000Z" }),
      "utf8",
    );
    const bin = path.join(tmp, "viewer.mjs");
    await fs.writeFile(bin, "export {};\n", "utf8");
    const checks = await buildDoctorChecks({
      workspaceDir: tmp,
      nodeVersion: "26.0.0",
      chromiumProbe: async () => ({ ok: true, detail: "/fake/chromium" }),
      env: { DOCSX_VIEWER_BIN: bin, PATH: "" },
      now: NOW,
    });
    expect(checks.every((c) => c.ok)).toBe(true);
    const text = formatDoctorChecks(checks, { next: "docsxai run ." });
    for (const name of ["node", "chromium", "workspace", "config", "writable", "flows", "viewer"]) {
      expect(text).toContain(`ok: ${name}: `);
    }
    expect(text).toContain("ok: auth: no auth/strategy.yaml"); // no descriptor, informational
    expect(text).toContain("ok: backend: ");
    expect(text).toContain("ok: login: ");
    expect(text).toContain("ok: plugins: ");
    expect(text).not.toContain("fail:");
    expect(text).toMatch(
      /\nok: doctor: all checks passed \(\d+ checks, \d+ informational\) next: docsxai run \.\n$/,
    );
    // every line is an ok: or fail: line, with no glyphs or ANSI escapes
    for (const line of text.trimEnd().split("\n")) expect(line).toMatch(/^(ok|fail): /);
    expect(text).not.toMatch(/[✓✗−]/);
    expect(text.includes("\u001b")).toBe(false);
  });

  it("skips workspace-scoped checks outside a workspace", async () => {
    const checks = await buildDoctorChecks({
      workspaceDir: tmp,
      nodeVersion: "26.0.0",
      chromiumProbe: async () => ({ ok: true, detail: "/fake/chromium" }),
      env: { PATH: "" },
      now: NOW,
    });
    expect(checks.map((c) => c.name)).not.toContain("flows");
    expect(checks.map((c) => c.name)).not.toContain("backend");
  });

  it("renders fail: lines with their next step and the failure summary", () => {
    const text = formatDoctorChecks([
      { name: "node", ok: true, detail: "v26.0.0" },
      { name: "chromium", ok: false, detail: "missing\nbinary", fix: "install it" },
    ]);
    expect(text).toBe(
      [
        "ok: node: v26.0.0",
        "fail: chromium: missing binary next: install it",
        "fail: doctor: 1 of 2 checks failed next: fix the fail lines above, then run docsxai doctor again",
        "",
      ].join("\n"),
    );
  });
});

describe("doctor CLI dispatch", () => {
  let out = "";
  beforeEach(() => {
    out = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      out += String(chunk);
      return true;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prints the checklist and exits 0/1 per the fail: lines", async () => {
    const code = await main(["doctor", tmp]);
    const lines = out.trimEnd().split("\n");
    for (const line of lines) expect(line).toMatch(/^(ok|fail): /);
    expect(lines.at(-1)).toMatch(/^(ok|fail): doctor: /);
    expect(code).toBe(lines.some((l) => l.startsWith("fail: ")) ? 1 : 0);
  });

  it("prints doctor's usage for --help and -h, exits 0 and runs no check", async () => {
    for (const flag of ["--help", "-h"]) {
      out = "";
      expect(await main(["doctor", flag])).toBe(0);
      expect(out).toContain(
        "usage: docsxai doctor [<workspace-dir>] [--offline] [--format text|json]\n",
      );
      expect(out).toContain("Exit 0 when no line starts with fail:, 1 otherwise.");
      expect(out).toContain("--offline");
      expect(out).not.toMatch(/^(ok|fail): doctor:/m);
    }
  });

  it("prints the help when --help follows a workspace dir", async () => {
    expect(await main(["doctor", tmp, "--help"])).toBe(0);
    expect(out).toContain("usage: docsxai doctor");
    expect(out).not.toMatch(/^(ok|fail): doctor:/m);
  });
});
