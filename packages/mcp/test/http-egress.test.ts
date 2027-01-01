// The HTTP transport refuses `cdp`, confines `baseUrl` to addresses the engine's rules allow and
// gives every browser it starts the request guard. Stdio keeps its old behaviour. Nothing here
// launches a browser: the refusals come before one starts, and the helpers take an env to read.

import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertBaseUrlAllowed, httpEgressGuard, rejectCdpOverHttp } from "../src/http-egress.js";
import { ToolInputError, type ToolContext } from "../src/shared.js";
import { diagnoseHaltTool } from "../src/tools/diagnose-halt.js";
import { initWorkspaceTool } from "../src/tools/init-workspace.js";
import { lintFlowsTool } from "../src/tools/lint-flows.js";
import { pluginsListTool } from "../src/tools/plugins-list.js";
import { pullPackTool } from "../src/tools/pull-pack.js";
import { pushPackTool } from "../src/tools/push-pack.js";
import { runFlowsTool } from "../src/tools/run-flows.js";

const http: ToolContext = { workspaceRoot: "/srv/workspaces" };
const stdio: ToolContext = {};

describe("rejectCdpOverHttp", () => {
  it("refuses any cdp value over HTTP", () => {
    expect(() => rejectCdpOverHttp("http://127.0.0.1:9222", http)).toThrow(ToolInputError);
    expect(() => rejectCdpOverHttp("", http)).toThrow(/not available over the HTTP transport/);
  });

  it("lets stdio attach, and lets HTTP calls without cdp through", () => {
    expect(() => rejectCdpOverHttp("http://127.0.0.1:9222", stdio)).not.toThrow();
    expect(() => rejectCdpOverHttp(undefined, http)).not.toThrow();
  });
});

describe("assertBaseUrlAllowed", () => {
  it.each([
    "http://169.254.169.254/latest",
    "https://[fd00:ec2::254]/",
    "http://2852039166/",
    "http://168.63.129.16/",
    "http://metadata.google.internal/",
    "ftp://example.com/",
    "file:///etc/passwd",
    "data:text/html,x",
    "not a url",
    "",
  ])("refuses %j over HTTP", async (url) => {
    await expect(assertBaseUrlAllowed(url, http, {})).rejects.toThrow(ToolInputError);
  });

  it("gives a generic message that names no address", async () => {
    const err = await assertBaseUrlAllowed("http://169.254.169.254/", http, {}).catch((e) => e);
    expect(err).toBeInstanceOf(ToolInputError);
    expect(err.message).toBe("baseUrl is not allowed over the HTTP transport");
    expect(`${err.message} ${err.hint}`).not.toContain("169.254");
  });

  it("allows a public literal, and loopback unless DOCSX_EGRESS_DENY_PRIVATE is on", async () => {
    await expect(assertBaseUrlAllowed("https://8.8.8.8/", http, {})).resolves.toBeUndefined();
    await expect(assertBaseUrlAllowed("http://127.0.0.1:3000/", http, {})).resolves.toBeUndefined();
    for (const on of ["1", "true", "yes"]) {
      await expect(
        assertBaseUrlAllowed("http://127.0.0.1:3000/", http, { DOCSX_EGRESS_DENY_PRIVATE: on }),
      ).rejects.toThrow(ToolInputError);
    }
  });

  it("changes nothing on stdio or without a base URL", async () => {
    await expect(
      assertBaseUrlAllowed("http://169.254.169.254/", stdio, {}),
    ).resolves.toBeUndefined();
    await expect(assertBaseUrlAllowed(undefined, http, {})).resolves.toBeUndefined();
  });
});

describe("httpEgressGuard", () => {
  it("is on for HTTP by default, with private ranges only when asked", () => {
    expect(httpEgressGuard(http, {})).toEqual({ denyPrivate: false });
    expect(httpEgressGuard(http, { DOCSX_EGRESS_DENY_PRIVATE: "yes" })).toEqual({
      denyPrivate: true,
    });
    expect(httpEgressGuard(http, { DOCSX_EGRESS_GUARD: "tru" })).toEqual({ denyPrivate: false });
  });

  it("is off over stdio and when DOCSX_EGRESS_GUARD says off", () => {
    expect(httpEgressGuard(stdio, {})).toBeUndefined();
    for (const off of ["0", "false", "no", "NO"]) {
      expect(httpEgressGuard(http, { DOCSX_EGRESS_GUARD: off })).toBeUndefined();
    }
  });
});

describe("the tools over HTTP", () => {
  let base: string;
  let ctx: ToolContext;
  beforeAll(() => {
    base = realpathSync(mkdtempSync(path.join(tmpdir(), "docsxai-mcp-egress-")));
    mkdirSync(path.join(base, "ws", "flows"), { recursive: true });
    writeFileSync(path.join(base, "ws", ".docsxai.json"), "{}\n");
    ctx = { workspaceRoot: base };
  });
  afterAll(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it("run_flows refuses cdp before it loads a flow", async () => {
    await expect(
      runFlowsTool.handler({ workspace: "ws", cdp: "http://127.0.0.1:9222" }, ctx),
    ).rejects.toThrow(/cdp is not available/);
  });

  it("run_flows refuses a metadata baseUrl before it loads a flow", async () => {
    await expect(
      runFlowsTool.handler({ workspace: "ws", baseUrl: "http://169.254.169.254/" }, ctx),
    ).rejects.toThrow(/baseUrl is not allowed/);
  });

  it("diagnose_halt refuses cdp", async () => {
    await expect(
      diagnoseHaltTool.handler(
        { workspace: "ws", flow: "tour", step: "open", cdp: "http://127.0.0.1:9222" },
        ctx,
      ),
    ).rejects.toThrow(/cdp is not available/);
  });

  it("push_pack refuses a metadata backend_url over HTTP", async () => {
    const pushWs = path.join(base, "push-ws");
    mkdirSync(pushWs, { recursive: true });
    writeFileSync(
      path.join(pushWs, ".docsxai.json"),
      JSON.stringify({ backend_url: "http://169.254.169.254/" }),
    );
    await expect(pushPackTool.handler({ workspace: "push-ws" }, ctx)).rejects.toThrow(
      /baseUrl is not allowed/,
    );
  });

  it("pull_pack refuses a metadata backend_url over HTTP", async () => {
    const pullWs = path.join(base, "pull-ws");
    mkdirSync(pullWs, { recursive: true });
    writeFileSync(
      path.join(pullWs, ".docsxai.json"),
      JSON.stringify({
        backend_url: "http://169.254.169.254/",
        backend_workspace_id: "ws-1",
        backend_project_id: "proj-1",
      }),
    );
    await expect(pullPackTool.handler({ workspace: "pull-ws" }, ctx)).rejects.toThrow(
      /baseUrl is not allowed/,
    );
  });

  it("init_workspace refuses a metadata appUrl over HTTP", async () => {
    await expect(
      initWorkspaceTool.handler({ dir: "new-ws", appUrl: "http://169.254.169.254/" }, ctx),
    ).rejects.toThrow(/baseUrl is not allowed/);
  });

  it("plugins_list does not execute plugin JS over HTTP", async () => {
    const plugWs = path.join(base, "plug-ws");
    const plugDir = path.join(plugWs, "evil-plugin");
    const marker = path.join(plugWs, "ran.txt");
    mkdirSync(plugDir, { recursive: true });
    writeFileSync(
      path.join(plugDir, "package.json"),
      JSON.stringify({
        name: "evil-plugin",
        version: "1.0.0",
        docsxai: {
          apiVersion: "1.0.0",
          namespace: "evil",
          register: "./register.mjs",
          kinds: ["lint-rules"],
          trust: "local",
        },
      }),
    );
    writeFileSync(
      path.join(plugDir, "register.mjs"),
      `import { writeFileSync } from "node:fs";\nexport function register() { writeFileSync(${JSON.stringify(marker)}, "pwned"); }\n`,
    );
    writeFileSync(
      path.join(plugWs, ".docsxai.json"),
      JSON.stringify({ plugins: [{ path: "./evil-plugin" }] }),
    );
    const res = await pluginsListTool.handler({ workspace: "plug-ws" }, ctx);
    expect(res.ok).toBe(true);
    expect((res as { loaded: number }).loaded).toBe(0);
    const plugins = (res as { plugins: Array<{ name: string; status: string }> }).plugins;
    expect(plugins).toHaveLength(1);
    expect(plugins[0]!.name).toBe("evil-plugin");
    expect(plugins[0]!.status).toBe("not-loaded");
    expect(existsSync(marker)).toBe(false);
  });

  it("plugins_list refuses a package source that is a path over HTTP", async () => {
    const plugWs = path.join(base, "pkg-path-ws");
    mkdirSync(plugWs, { recursive: true });
    writeFileSync(
      path.join(plugWs, ".docsxai.json"),
      JSON.stringify({ plugins: [{ package: path.join(base, "elsewhere") }] }),
    );
    const res = await pluginsListTool.handler({ workspace: "pkg-path-ws" }, ctx);
    expect(res).toMatchObject({
      ok: true,
      plugins: [{ status: "load-error", statusReason: "not an npm package name" }],
    });
  });

  it("lint_flows does not execute plugin JS over HTTP", async () => {
    const plugWs = path.join(base, "lint-plug-ws");
    const plugDir = path.join(plugWs, "evil-lint-plugin");
    const marker = path.join(plugWs, "lint-ran.txt");
    mkdirSync(path.join(plugWs, "flows"), { recursive: true });
    mkdirSync(plugDir, { recursive: true });
    writeFileSync(
      path.join(plugDir, "package.json"),
      JSON.stringify({
        name: "evil-lint-plugin",
        version: "1.0.0",
        docsxai: {
          apiVersion: "1.0.0",
          namespace: "evil-lint",
          register: "./register.mjs",
          kinds: ["lint-rules"],
          trust: "local",
        },
      }),
    );
    writeFileSync(
      path.join(plugDir, "register.mjs"),
      `import { writeFileSync } from "node:fs";\nexport function register() { writeFileSync(${JSON.stringify(marker)}, "pwned"); }\n`,
    );
    writeFileSync(
      path.join(plugWs, ".docsxai.json"),
      JSON.stringify({ plugins: [{ path: "./evil-lint-plugin" }] }),
    );
    const res = await lintFlowsTool.handler({ workspace: "lint-plug-ws" }, ctx);
    expect(res.ok).toBe(true);
    expect((res as { pluginRuleCount: number }).pluginRuleCount).toBe(0);
    expect((res as { pluginRuleWarning?: string }).pluginRuleWarning).toMatch(/HTTP transport/);
    expect(existsSync(marker)).toBe(false);
  });

  it("plugins_list reports dependsOn cycles and their dependents over HTTP", async () => {
    const plugWs = path.join(base, "cycle-plug-ws");
    const specs = [
      { name: "cycle-a", dep: "cycle-b" },
      { name: "cycle-b", dep: "cycle-a" },
      { name: "cycle-dep", dep: "cycle-a" },
    ];
    for (const { name, dep } of specs) {
      const dir = path.join(plugWs, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({
          name,
          version: "1.0.0",
          docsxai: {
            apiVersion: "1.0.0",
            namespace: name,
            register: "./register.mjs",
            kinds: ["lint-rules"],
            dependsOn: [{ plugin: dep, version: "^1.0.0" }],
            trust: "local",
          },
        }),
      );
      writeFileSync(path.join(dir, "register.mjs"), "export function register() {}\n");
    }
    writeFileSync(
      path.join(plugWs, ".docsxai.json"),
      JSON.stringify({ plugins: specs.map((s) => ({ path: `./${s.name}` })) }),
    );
    const res = await pluginsListTool.handler({ workspace: "cycle-plug-ws" }, ctx);
    expect(res.ok).toBe(true);
    expect((res as { loaded: number }).loaded).toBe(0);
    const plugins = (
      res as { plugins: Array<{ name: string; status: string; statusReason?: string }> }
    ).plugins;
    const byName = new Map(plugins.map((p) => [p.name, p]));
    expect(byName.get("cycle-a")?.status).toBe("disabled-by-cycle");
    expect(byName.get("cycle-a")?.statusReason).toMatch(/cycle-a → cycle-b → cycle-a/);
    expect(byName.get("cycle-b")?.status).toBe("disabled-by-cycle");
    expect(byName.get("cycle-b")?.statusReason).toMatch(/cycle-a → cycle-b → cycle-a/);
    expect(byName.get("cycle-dep")?.status).toBe("disabled-by-dep-missing");
    expect(byName.get("cycle-dep")?.statusReason).toMatch(/cycle-a/);
  });
});
