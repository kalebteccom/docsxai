// push_pack and pull_pack against a small HTTP backend: the revision a pull takes, the local flows
// it reports, and the ids a first push saves.

import { promises as fs } from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TOOL_DEFINITIONS } from "../src/index.js";

const REVISIONS: Record<string, { parent: string | null; finalized: boolean }> = {
  r1: { parent: null, finalized: true },
  r2: { parent: "r1", finalized: false },
};
let head = "r2";
let projectStatus = 201;
let workspacesCreated = 0;
let server: http.Server;
let base = "";
let tmp = "";
let ws = "";
let savedToken: string | undefined;

beforeAll(async () => {
  savedToken = process.env.DOCSX_TOKEN;
  process.env.DOCSX_TOKEN = "unit-token";
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "docsxai-mcp-pack-sync-"));
  server = http.createServer((req, res) => {
    const url = req.url ?? "";
    const send = (status: number, body: unknown) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(body));
    };
    req.resume();
    if (req.method === "POST" && url === "/v1/workspaces") {
      workspacesCreated++;
      return send(201, { id: `w${workspacesCreated}` });
    }
    if (req.method === "POST" && url.endsWith("/projects")) {
      return send(projectStatus, { id: "p1" });
    }
    const rev = /\/revisions\/([^/]+)$/.exec(url)?.[1];
    const id = rev === "head" ? head : rev;
    const found = id === undefined ? undefined : REVISIONS[id];
    if (found) {
      return send(200, {
        id,
        parent_revision_id: found.parent,
        finalized: found.finalized,
        kind: "run",
        author: "a",
        artifacts: ["flows"],
      });
    }
    if (url.endsWith("/revisions/r1/flows")) {
      return send(200, { schema: "docsxai/flows@1", files: { "f.flow.yaml": "name: f\n" } });
    }
    return send(404, { error: "not_found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  if (savedToken === undefined) delete process.env.DOCSX_TOKEN;
  else process.env.DOCSX_TOKEN = savedToken;
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(tmp, { recursive: true, force: true });
});
beforeEach(async () => {
  head = "r2";
  projectStatus = 201;
  workspacesCreated = 0;
  ws = await fs.mkdtemp(path.join(tmp, "ws-"));
  await fs.mkdir(path.join(ws, "flows"));
});

const configure = (ids: Record<string, string> = {}) =>
  fs.writeFile(
    path.join(ws, ".docsxai.json"),
    JSON.stringify({ schema: "docsxai/workspace@1", backend_url: base, ...ids }),
  );
const BOUND = { backend_workspace_id: "w", backend_project_id: "p" };

async function call(name: string, args: Record<string, unknown> = {}) {
  const def = TOOL_DEFINITIONS.find((d) => d.name === name)!;
  return (await def.handler({ workspace: ws, ...args }, {})) as unknown as Record<string, unknown>;
}

describe("pull_pack", () => {
  it("takes the newest finalized revision and lists the local flows it lacks", async () => {
    await configure(BOUND);
    await fs.writeFile(path.join(ws, "flows", "mine.flow.yaml"), "name: mine\n");
    expect(await call("pull_pack")).toMatchObject({
      ok: true,
      revision: "r1",
      skippedHead: "r2",
      filesWritten: 1,
      localOnlyFlows: ["mine"],
      localOnlyFlowCount: 1,
    });
    expect((await fs.readdir(path.join(ws, "flows"))).sort()).toEqual([
      "f.flow.yaml",
      "mine.flow.yaml",
    ]);
  });

  it("adds neither field when head is finalized and no local flow is left over", async () => {
    head = "r1";
    await configure(BOUND);
    const r = await call("pull_pack");
    expect(r).toMatchObject({ ok: true, revision: "r1" });
    expect(r).not.toHaveProperty("skippedHead");
    expect(r).not.toHaveProperty("localOnlyFlows");
  });

  it("refuses a named revision that is not finalized", async () => {
    await configure(BOUND);
    const r = await call("pull_pack", { rev: "r2" });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("revision r2 is not finalized");
    expect(r.hint).toContain("omit `rev`");
    expect(await fs.readdir(path.join(ws, "flows"))).toEqual([]);
  });
});

describe("push_pack", () => {
  it("saves the workspace id before the project exists, and reuses it", async () => {
    await configure();
    projectStatus = 503;
    expect((await call("push_pack")).ok).toBe(false);
    const saved = JSON.parse(await fs.readFile(path.join(ws, ".docsxai.json"), "utf8")) as object;
    expect(saved).toMatchObject({ backend_url: base, backend_workspace_id: "w1" });
    expect(saved).not.toHaveProperty("backend_project_id");
    await call("push_pack");
    expect(workspacesCreated).toBe(1);
  });
});
