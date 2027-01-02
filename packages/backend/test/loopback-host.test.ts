import * as http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createBackendStub, type BackendStubOptions } from "../src/index.js";
import { isLoopbackBind, isLoopbackHostHeader } from "../src/loopback-host.js";

let stub: ReturnType<typeof createBackendStub> | undefined;
afterEach(async () => {
  await stub?.close();
  stub = undefined;
});

async function start(opts: BackendStubOptions): Promise<number> {
  stub = createBackendStub({ env: {}, ...opts });
  return Number(new URL(await stub.listen(0)).port);
}

/** `fetch` does not let a caller set Host, so this goes through node:http. */
function send(
  port: number,
  host: string,
  path = "/v1/workspaces",
  method = "GET",
): Promise<{ status: number; body: { error?: string } }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        agent: false,
        headers: { host, authorization: "Bearer any" },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (text += c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) as { error?: string } }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("isLoopbackHostHeader", () => {
  it.each(["localhost", "LOCALHOST:4477", "127.0.0.1", "127.0.0.1:1", "127.8.9.1", "[::1]:4477"])(
    "accepts %s",
    (host) => expect(isLoopbackHostHeader(host)).toBe(true),
  );

  it.each([
    undefined,
    "",
    "docs.example.com",
    "localhost.example.com",
    "127.0.0.1.example.com",
    "10.0.0.5:4477",
    "0.0.0.0",
    "[::2]",
    "user@localhost",
    "localhost/path",
    "localhost:notaport",
  ])("refuses %s", (host) => expect(isLoopbackHostHeader(host)).toBe(false));
});

describe("isLoopbackBind", () => {
  it("is true only for a loopback address", () => {
    expect(isLoopbackBind({ address: "127.0.0.1", family: "IPv4", port: 1 })).toBe(true);
    expect(isLoopbackBind({ address: "::1", family: "IPv6", port: 1 })).toBe(true);
    expect(isLoopbackBind({ address: "0.0.0.0", family: "IPv4", port: 1 })).toBe(false);
    expect(isLoopbackBind("/tmp/backend.sock")).toBe(false);
    expect(isLoopbackBind(null)).toBe(false);
  });
});

describe("the Host a server answers to", () => {
  it("is a loopback name or address, on any port, when no token is set", async () => {
    const port = await start({});
    for (const host of [`127.0.0.1:${port}`, "localhost", "localhost:1", "[::1]:4477"]) {
      expect((await send(port, host)).status).toBe(200);
    }
    for (const path of ["/v1/workspaces", "/v1/health", "/v1/oauth/authorize", "/nope"]) {
      const res = await send(port, "docs.example.com", path);
      expect(res.status).toBe(403);
      expect(res.body.error).toBe("forbidden");
    }
  });

  it("does not matter for the webhook, which checks its signature", async () => {
    const port = await start({});
    const res = await send(port, "docs.example.com", "/v1/github/webhook", "POST");
    expect(res.status).toBe(401);
  });

  it("does not matter when a token is set", async () => {
    const port = await start({ token: "any" });
    expect((await send(port, "docs.example.com")).status).toBe(200);
  });
});
